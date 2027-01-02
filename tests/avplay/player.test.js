import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadScripts } from '../helpers/sandbox.js';
import { createAvplayMock, createPluginDeps, createDocumentStub, createLocalStorage } from '../helpers/mocks.js';

const SCRIPTS = [
    'src/core/log.js',
    'src/core/diagnostics.js',
    'src/core/time.js',
    'src/core/profile.js',
    'src/core/settings.js',
    'src/core/engine.js',
    'src/avplay/session.js',
    'src/avplay/display.js',
    'src/avplay/tracks.js',
    'src/avplay/subtitles.js',
    'src/avplay/player.js'
];

// Records requests; a test answers each one with respond(), fail() or nothing at all.
function createXhrFactory() {
    const requests = [];
    function FakeXhr() {
        this.aborted = false;
        this.sent = false;
        requests.push(this);
    }
    FakeXhr.prototype.open = function (method, url) { this.method = method; this.url = url; };
    FakeXhr.prototype.send = function () { this.sent = true; };
    FakeXhr.prototype.abort = function () { this.aborted = true; };
    FakeXhr.prototype.respond = function (status, body) {
        this.readyState = 4;
        this.status = status;
        this.responseText = body;
        if (this.onload) this.onload();
    };
    FakeXhr.prototype.fail = function () {
        this.readyState = 4;
        this.status = 0;
        if (this.onerror) this.onerror();
    };
    return { FakeXhr, requests };
}

const URL_SECRET = 'http://10.0.0.5:8096/Videos/abc123/stream.mkv?Static=true&api_key=SECRET&PlaySessionId=PSID';

function fakeClassList() {
    let classes = [];
    return {
        add(c) { if (classes.indexOf(c) < 0) classes.push(c); },
        remove(c) { classes = classes.filter((x) => x !== c); },
        contains(c) { return classes.indexOf(c) >= 0; }
    };
}

function documentWithRoot() {
    const doc = createDocumentStub();
    doc.documentElement = { classList: fakeClassList() };
    doc.body.classList = fakeClassList();
    doc.createTextNode = function (text) { return { nodeType: 3, textContent: String(text) }; };
    // The shared stub has no firstChild, which the overlay needs to replace its text.
    const makeElement = doc.createElement;
    doc.createElement = function (tag) {
        const el = makeElement(tag);
        Object.defineProperty(el, 'firstChild', { get() { return el.children[0] || null; } });
        return el;
    };
    // display.js puts the avplayer object first in body.
    doc.body.insertBefore = function (child) {
        doc.body.children.unshift(child);
        child.parentNode = doc.body;
        return child;
    };
    doc.hidden = false;
    doc.listeners = [];
    doc.addEventListener = function (type, fn, capture) { doc.listeners.push({ type: type, fn: fn, capture: capture }); };
    // The DOM removes a listener only for the same type, function and capture flag.
    doc.removeEventListener = function (type, fn, capture) {
        doc.listeners = doc.listeners.filter((l) => !(l.type === type && l.fn === fn && !!l.capture === !!capture));
    };
    return doc;
}

// Mock timers must be installed before the scripts load: the sandbox captures setTimeout once.
async function setup(t, opts) {
    const o = opts || {};
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const m = createAvplayMock(Object.assign({ strict: true }, o.mock || {}));
    const storage = createLocalStorage();
    storage.setItem('jellyfin-tizen-playback', JSON.stringify({
        schema: 1, engine: 'avplay', preset: 'automatic', fallback: o.fallback !== false, debug: !!o.debug
    }));
    const xhr = createXhrFactory();
    // The blocker listens on window; the sandbox context is the window.
    const windowListeners = [];
    const globals = {
        windowListeners: windowListeners,
        addEventListener(type, fn) { windowListeners.push({ type: type, fn: fn }); },
        removeEventListener(type, fn) {
            for (let i = windowListeners.length - 1; i >= 0; i--) {
                if (windowListeners[i].type === type && windowListeners[i].fn === fn) {
                    windowListeners.splice(i, 1);
                }
            }
        },
        document: documentWithRoot(),
        localStorage: storage,
        XMLHttpRequest: xhr.FakeXhr,
        navigator: { userAgent: o.userAgent || 'Mozilla/5.0 (SMART-TV; Linux; Tizen 2.3) AppleWebKit/538.1' }
    };
    if (!o.noAvplay) {
        globals.webapis = { avplay: m.api };
    }
    const ctx = loadScripts(SCRIPTS, globals);
    const deps = createPluginDeps();
    deps.osdShown = 0;
    deps.loadingHidden = 0;
    deps.appRouter.showVideoOsd = function () { deps.osdShown++; return Promise.resolve(); };
    deps.loading.hide = function () { deps.loadingHidden++; };
    deps.loadingShown = 0;
    deps.loading.show = function () { deps.loadingShown++; };
    deps.appHost = {
        getDeviceProfile() {
            return Promise.resolve(JSON.parse(fs.readFileSync('tests/fixtures/profile-12.4.json', 'utf8')));
        }
    };
    deps.subtitleUrls = [];
    deps.playbackManager.getSubtitleUrl = function (stream, serverId) {
        deps.subtitleUrls.push({ stream: stream, serverId: serverId });
        return 'http://10.0.0.5:8096' + stream.DeliveryUrl;
    };
    deps.ServerConnections.currentApiClient = function () {
        return { getCurrentUserId() { return 'user1'; } };
    };
    const Player = await ctx.TizenAvplayPlayer();
    const player = new Player(deps);
    return { m, ctx, deps, player, xhr: xhr.requests, t: t };
}

// session.js opens 500 ms after a native close, 1500 ms after one that cut off a prepare.
// Time moves only when the native open is still missing, so other timers stay where they were.
async function passCloseWait(s, opensBefore) {
    for (const ms of [500, 1000]) {
        if (s.m.calls.filter((c) => c[0] === 'open').length > opensBefore) {
            return;
        }
        s.t.mock.timers.tick(ms);
        await settle();
    }
}

function flush() {
    return new Promise((resolve) => setImmediate(resolve));
}

async function settle() {
    for (let i = 0; i < 5; i++) {
        await flush();
    }
}

function outcome(p) {
    return p.then(() => ({ ok: true }), (e) => ({ ok: false, name: e && e.name }));
}

function names(m) {
    return m.calls.map((c) => c[0]);
}

function count(m, name) {
    return names(m).filter((n) => n === name).length;
}

function fired(s, type) {
    return s.deps.events.log.filter((e) => e.target === s.player && e.type === type);
}

function seekTargets(m) {
    return m.calls.filter((c) => c[0] === 'seekTo').map((c) => c[1][0]);
}

// Drives the mock through prepare, the optional start seek and the first frame.
async function startPlayback(s, options) {
    const opens = count(s.m, 'open');
    const p = outcome(s.player.play(Object.assign({ url: URL_SECRET, playMethod: 'DirectPlay' }, options || {})));
    await settle();
    await passCloseWait(s, opens);
    s.m.resolvePrepare();
    await settle();
    if (seekTargets(s.m).length) {
        s.m.resolveSeek();
        await settle();
    }
    s.m.fire('oncurrentplaytime', s.m.api.getCurrentTime());
    const result = await p;
    assert.deepEqual(result, { ok: true });
}

test('play resolves after first playtime', async (t) => {
    const ss = await setup(t);
    const p = outcome(ss.player.play({ url: URL_SECRET, playMethod: 'DirectPlay', fullscreen: true }));
    let resolved = false;
    p.then(() => { resolved = true; });
    await settle();
    assert.deepEqual(names(ss.m), ['open', 'setListener', 'setDisplayRect', 'prepareAsync']);
    assert.deepEqual(ss.m.calls[2][1], [0, 0, 1920, 1080]);
    ss.m.resolvePrepare();
    await settle();
    assert.deepEqual(names(ss.m).slice(-1), ['play']);
    assert.equal(resolved, false);
    assert.equal(fired(ss, 'playing').length, 0);
    // The page stays opaque until there is a picture to show through it.
    assert.equal(ss.ctx.document.documentElement.classList.contains('avplay-active'), false);

    ss.m.fire('oncurrentplaytime', 40);
    assert.deepEqual(await p, { ok: true });
    assert.equal(fired(ss, 'playing').length, 1);
    assert.equal(ss.deps.loadingHidden, 1);
    assert.equal(ss.deps.osdShown, 1);
    // A first playtime is not yet a picture; the page turns transparent once time rises.
    assert.equal(ss.ctx.document.documentElement.classList.contains('avplay-active'), false);

    ss.m.fire('oncurrentplaytime', 300);
    assert.equal(fired(ss, 'playing').length, 1);
    assert.equal(ss.ctx.document.documentElement.classList.contains('avplay-active'), true);
    assert.deepEqual(ss.m.illegal, []);
});

test('prepare failure rejects play and fires no stopped', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET }));
    await settle();
    s.m.rejectPrepare({ name: 'PLAYER_ERROR_NOT_SUPPORTED_FILE' });
    const result = await p;
    // jellyfin-web's getMediaError maps only NotSupportedError to MEDIA_NOT_SUPPORTED.
    assert.deepEqual(result, { ok: false, name: 'NotSupportedError' });
    await settle();
    assert.equal(count(s.m, 'close'), 1);
    assert.equal(count(s.m, 'play'), 0);
    assert.equal(s.ctx.document.documentElement.classList.contains('avplay-active'), false);
    await s.player.stop();
    assert.equal(fired(s, 'stopped').length, 0);
    assert.deepEqual(s.m.illegal, []);
});

// playbackManager hides its loading indicator only when play() resolves
// (playbackmanager.js playAfterBitrateDetect), so a rejected startup must hide it.
test('startup failure hides the loading indicator', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET }));
    await settle();
    s.m.rejectPrepare({ name: 'PLAYER_ERROR_NOT_SUPPORTED_FILE' });
    await p;
    assert.equal(s.deps.loadingHidden, 1);
});

test('startup timeout rejects with TimeoutError', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET }));
    await settle();
    t.mock.timers.tick(20000);
    assert.deepEqual(await p, { ok: false, name: 'TimeoutError' });
    await settle();
    assert.equal(count(s.m, 'close'), 1);
    assert.equal(fired(s, 'stopped').length, 0);
    assert.deepEqual(s.m.illegal, []);
});

test('first frame timeout rejects with TimeoutError', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET }));
    await settle();
    s.m.resolvePrepare();
    await settle();
    assert.equal(count(s.m, 'play'), 1);
    t.mock.timers.tick(20000);
    assert.deepEqual(await p, { ok: false, name: 'TimeoutError' });
    await settle();
    assert.equal(count(s.m, 'close'), 1);
    assert.deepEqual(s.m.illegal, []);
});

test('pause/unpause fire events once', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    s.player.pause();
    s.player.pause();
    await settle();
    assert.equal(count(s.m, 'pause'), 1);
    assert.equal(fired(s, 'pause').length, 1);
    assert.equal(s.player.paused(), true);

    s.player.unpause();
    s.player.unpause();
    await settle();
    assert.equal(count(s.m, 'play'), 2);
    assert.equal(fired(s, 'unpause').length, 1);
    assert.equal(s.player.paused(), false);
    assert.equal(fired(s, 'playing').length, 1);
    assert.deepEqual(s.m.illegal, []);
});

test('seek forward and backward call seekTo with absolute ms', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    s.player.currentTime(60000);
    await settle();
    s.m.resolveSeek();
    await settle();
    s.player.currentTime(10000);
    await settle();
    s.m.resolveSeek();
    await settle();
    assert.deepEqual(seekTargets(s.m), [60000, 10000]);
    assert.equal(count(s.m, 'jumpForward') + count(s.m, 'jumpBackward'), 0);
    assert.equal(s.player.currentTime(), 10000);
    assert.deepEqual(s.m.illegal, []);
});

test('seek while paused keeps PAUSED', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    s.player.pause();
    await settle();
    s.player.currentTime(30000);
    await settle();
    s.m.resolveSeek();
    await settle();
    assert.equal(s.m.api.getState(), 'PAUSED');
    assert.equal(s.player.paused(), true);
    assert.deepEqual(names(s.m).slice(-2), ['pause', 'seekTo']);
    assert.deepEqual(s.m.illegal, []);
});

// playbackmanager.js:2770-2784 treats any play() rejection as a failure and retries with a
// transcode, so an interrupted startup resolves like HTML5 does.
test('stop during prepare ignores late success', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET }));
    await settle();
    const prepareCall = s.m.calls.filter((c) => c[0] === 'prepareAsync')[0];
    const stopResult = await outcome(s.player.stop());
    assert.deepEqual(stopResult, { ok: true });
    prepareCall[1][0]();
    await settle();
    t.mock.timers.tick(20000);
    await settle();
    assert.deepEqual(await p, { ok: true });
    assert.equal(count(s.m, 'play'), 0);
    assert.equal(count(s.m, 'open'), 1);
    assert.equal(count(s.m, 'close'), 1);
    assert.equal(fired(s, 'error').length, 0);
    assert.equal(fired(s, 'playing').length, 0);
    assert.equal(fired(s, 'stopped').length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(fired(s, 'stopped')[0].args)), [{ src: null }]);
    assert.equal(s.ctx.document.documentElement.classList.contains('avplay-active'), false);
    assert.deepEqual(s.m.illegal, []);
});

test('stop during buffering closes once', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    s.m.fire('onbufferingstart');
    assert.equal(fired(s, 'waiting').length, 1);
    const a = s.player.stop();
    const b = s.player.stop(true);
    await Promise.all([a, b]);
    await settle();
    s.m.fire('onbufferingcomplete');
    assert.equal(fired(s, 'canplay').length, 0);
    assert.equal(count(s.m, 'close'), 1);
    assert.equal(fired(s, 'stopped').length, 1);
    assert.deepEqual(s.m.illegal, []);
});

test('buffering complete fires canplay', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    s.m.fire('onbufferingstart');
    s.m.fire('onbufferingcomplete');
    assert.equal(fired(s, 'waiting').length, 1);
    assert.equal(fired(s, 'canplay').length, 1);
});

test('two consecutive sessions leave one open', async (t) => {
    const s = await setup(t);
    await startPlayback(s, { url: 'http://host/Videos/a/stream' });
    await startPlayback(s, { url: 'http://host/Videos/b/stream' });
    assert.equal(count(s.m, 'open'), 2);
    assert.equal(count(s.m, 'close'), 1);
    assert.equal(s.m.api.getState(), 'PLAYING');
    assert.equal(fired(s, 'playing').length, 2);
    assert.deepEqual(s.m.illegal, []);
});

test('hls resume seeks once and reports absolute time', async (t) => {
    const s = await setup(t);
    await startPlayback(s, {
        url: 'http://host/videos/1/master.m3u8',
        playMethod: 'Transcode',
        playerStartPositionTicks: 450000000,
        transcodingOffsetTicks: 0
    });
    assert.deepEqual(seekTargets(s.m), [45000]);
    const order = names(s.m);
    assert.ok(order.indexOf('seekTo') > order.indexOf('prepareAsync'));
    assert.ok(order.indexOf('seekTo') < order.indexOf('play'));
    assert.equal(s.player.seekable(), true);
    assert.equal(s.player.currentTime(), 45000);
    s.m.setCurrentTime(47250);
    assert.equal(s.player.currentTime(), 47250);
    assert.deepEqual(s.m.illegal, []);
});

// playbackManager adds transcodingOffsetTicks to currentTime() itself (playbackmanager.js:2277-2281
// on release-12.z), so the player reports stream time and the offset lands in the position once.
test('non-hls transcode offset is added once', async (t) => {
    const s = await setup(t);
    const options = {
        url: 'http://host/videos/1/stream.mkv',
        playMethod: 'Transcode',
        playerStartPositionTicks: 300000000,
        transcodingOffsetTicks: 300000000
    };
    await startPlayback(s, options);
    assert.deepEqual(seekTargets(s.m), []);
    s.m.setCurrentTime(5000);
    assert.equal(s.player.currentTime(), 5000);
    const reportedTicks = Math.floor(10000 * s.player.currentTime()) + options.transcodingOffsetTicks;
    assert.equal(reportedTicks / 10000, 35000);
    // A progressive transcode cannot seek in the stream; playbackmanager canPlayerSeek then
    // restarts it server-side instead of calling the setter.
    assert.equal(s.player.seekable(), false);

    // The setter still removes the offset if playbackManager calls it.
    s.player.currentTime(40000);
    await settle();
    assert.deepEqual(seekTargets(s.m), [10000]);
    assert.deepEqual(s.m.illegal, []);
});

test('missing webapis.avplay makes canPlayItem false', async (t) => {
    const without = await setup(t, { noAvplay: true });
    assert.equal(without.player.canPlayItem({ Id: 'item1' }), false);
});

test('canPlayItem follows the selected engine', async (t) => {
    const s = await setup(t);
    assert.equal(s.player.canPlayItem({ Id: 'item1' }), true);
    s.ctx.JellyfinTizen.settings.set({ engine: 'html5' });
    assert.equal(s.player.canPlayItem({ Id: 'item1' }), false);
});

test('canPlayMediaType works unbound', async (t) => {
    const s = await setup(t);
    const fn = s.player.canPlayMediaType;
    assert.equal(fn('Video'), true);
    assert.equal(fn('Audio'), false);
    assert.equal(fn(undefined), false);
});

test('identity matches the jellyfin-web contract', async (t) => {
    const s = await setup(t);
    assert.equal(s.player.name, 'Samsung AVPlay');
    assert.equal(s.player.type, 'mediaplayer');
    assert.equal(s.player.id, 'tizenavplay');
    assert.equal(s.player.priority, 0);
    assert.equal(s.player.isLocalPlayer, true);
    assert.equal(s.player.seekable(), true);
    assert.equal(s.player.canSetAudioStreamIndex(), false);
    ['PictureInPicture', 'AirPlay', 'PlaybackRate', 'SetBrightness', 'SetAspectRatio', 'SecondarySubtitles']
        .forEach((f) => assert.equal(s.player.supports(f), false));
    assert.equal(s.player.setSubtitleStreamIndex(2), undefined);
    assert.equal(s.player.currentTime(), 0);
    assert.equal(s.player.duration(), null);
    assert.equal(s.player.paused(), false);
});

test('engine registers avplay at load', async (t) => {
    const s = await setup(t);
    assert.equal(s.ctx.JellyfinTizen.engine.selected(), 'avplay');
});

test('getDeviceProfile applies the resolved preset to the appHost profile, progressive on Tizen 2', async (t) => {
    const s = await setup(t);
    const base = JSON.parse(fs.readFileSync('tests/fixtures/profile-12.4.json', 'utf8'));
    const expected = s.ctx.JellyfinTizen.profile.apply(base, 'legacy', { progressive: true });
    const actual = await s.player.getDeviceProfile({ Id: 'item1' }, {});
    assert.deepEqual(JSON.parse(JSON.stringify(actual)), JSON.parse(JSON.stringify(expected)));
});

function videoTranscoding(profile) {
    return JSON.parse(JSON.stringify(profile.TranscodingProfiles.filter((p) => p.Type === 'Video')));
}

test('Tizen 2 transcodes to progressive TS even with the modern preset', async (t) => {
    const s = await setup(t);
    s.ctx.JellyfinTizen.settings.set({ preset: 'modern' });
    const out = await s.player.getDeviceProfile({ Id: 'item1' }, {});
    assert.deepEqual(videoTranscoding(out).map((p) => p.Protocol), ['http']);
});

test('Tizen 3 and later keep HLS transcoding', async (t) => {
    const s = await setup(t, { userAgent: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 3.0) AppleWebKit/538.1' });
    const out = await s.player.getDeviceProfile({ Id: 'item1' }, {});
    assert.ok(videoTranscoding(out).length > 0);
    assert.ok(videoTranscoding(out).every((p) => p.Protocol === 'hls'));
});

for (const [ua, protocol] of [
    ['Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4) AppleWebKit/538.1', 'http'],
    ['Mozilla/5.0 (SMART-TV; Linux; Tizen 1.0) AppleWebKit/538.1', 'http'],
    ['Mozilla/5.0 (SMART-TV; Linux; Tizen 10.0) AppleWebKit/537.36', 'hls'],
    ['Mozilla/5.0 (SMART-TV; Linux; Tizen 6.5) AppleWebKit/537.36', 'hls']
]) {
    test('user agent "' + ua + '" transcodes with ' + protocol, async (t) => {
        const s = await setup(t, { userAgent: ua });
        s.ctx.JellyfinTizen.settings.set({ preset: 'legacy' });
        const out = await s.player.getDeviceProfile({ Id: 'item1' }, {});
        assert.deepEqual(videoTranscoding(out).map((p) => p.Protocol), [protocol]);
    });
}

test('a user agent without a Tizen version keeps HLS transcoding', async (t) => {
    const s = await setup(t, { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' });
    s.ctx.JellyfinTizen.settings.set({ preset: 'legacy' });
    const out = await s.player.getDeviceProfile({ Id: 'item1' }, {});
    assert.deepEqual(videoTranscoding(out).map((p) => p.Protocol), ['hls']);
});

test('volume and mute are stored', async (t) => {
    const s = await setup(t);
    assert.equal(s.player.getVolume(), 100);
    s.player.setVolume(40);
    assert.equal(s.player.getVolume(), 40);
    s.player.setVolume(250);
    assert.equal(s.player.getVolume(), 100);
    s.player.setMute(true);
    assert.equal(s.player.isMuted(), true);
});

test('duration comes from getDuration in ms', async (t) => {
    const s = await setup(t);
    s.m.setDuration(5400000);
    await startPlayback(s);
    assert.equal(s.player.duration(), 5400000);
});

test('unsupported native method is skipped', async (t) => {
    const s = await setup(t, { debug: true, mock: { omit: ['getDuration', 'getCurrentTime'] } });
    const p = outcome(s.player.play({ url: URL_SECRET }));
    await settle();
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 1234);
    assert.deepEqual(await p, { ok: true });
    assert.equal(s.player.duration(), null);
    assert.equal(s.player.currentTime(), 1234);
    const caps = s.ctx.jellyfinAVPlayDebug.capabilities();
    assert.equal(caps.getDuration, false);
    assert.equal(caps.getCurrentTime, false);
    assert.equal(caps.seekTo, true);
    assert.deepEqual(s.m.illegal, []);
});

test('timeupdate is throttled to 4 Hz', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    const base = fired(s, 'timeupdate').length;
    for (let i = 0; i < 10; i++) {
        s.m.fire('oncurrentplaytime', 1000 + i * 20);
    }
    assert.equal(fired(s, 'timeupdate').length, base);
    t.mock.timers.tick(250);
    s.m.fire('oncurrentplaytime', 1300);
    s.m.fire('oncurrentplaytime', 1320);
    assert.equal(fired(s, 'timeupdate').length, base + 1);
    t.mock.timers.tick(250);
    s.m.fire('oncurrentplaytime', 1600);
    assert.equal(fired(s, 'timeupdate').length, base + 2);
});

test('network error maps to NETWORK_ERROR', async (t) => {
    const s = await setup(t);
    const codes = [
        'PLAYER_ERROR_CONNECTION_FAILED',
        'PLAYER_ERROR_INVALID_URI',
        'PLAYER_ERROR_NOT_SUPPORTED_FORMAT',
        'PLAYER_ERROR_NOT_SUPPORTED_FILE',
        'PLAYER_ERROR_UNKNOWN_CODE'
    ];
    for (const code of codes) {
        await startPlayback(s, { url: 'http://host/Videos/' + code + '/stream' });
        s.m.fire('onerror', code);
        s.m.fire('onerror', code);
    }
    const types = JSON.parse(JSON.stringify(fired(s, 'error').map((e) => e.args)));
    assert.deepEqual(types, [
        [{ type: 'NETWORK_ERROR' }],
        [{ type: 'NETWORK_ERROR' }],
        [{ type: 'MEDIA_NOT_SUPPORTED' }],
        [{ type: 'MEDIA_NOT_SUPPORTED' }],
        [{ type: 'MEDIA_DECODE_ERROR' }]
    ]);
});

test('currentSrc is redacted', async (t) => {
    const s = await setup(t);
    assert.equal(s.player.currentSrc(), null);
    await startPlayback(s);
    const src = s.player.currentSrc();
    assert.equal(src, s.ctx.JellyfinTizen.log.redactUrl(URL_SECRET));
    assert.ok(src.indexOf('SECRET') < 0);
    assert.ok(src.indexOf('PSID') < 0);
    assert.ok(src.indexOf('10.0.0.5') < 0);
    await s.player.stop();
    assert.equal(s.player.currentSrc(), null);
});

test('destroy after stop is a no-op', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    await s.player.stop();
    await settle();
    s.player.destroy();
    s.player.destroy();
    await settle();
    assert.equal(count(s.m, 'close'), 1);
    assert.equal(fired(s, 'stopped').length, 1);
    assert.equal(s.ctx.document.documentElement.classList.contains('avplay-active'), false);
    assert.deepEqual(s.m.illegal, []);
});

// The state jellyfin-web's video page leaves behind: setBackdropTransparency(Full) from
// backdrop.js, plus hide-scroll on body. withContainers: false leaves both containers absent.
function seedTransparentPage(s, withContainers) {
    const doc = s.ctx.document;
    const containers = {};
    if (withContainers !== false) {
        containers['.backgroundContainer'] = { classList: fakeClassList() };
        containers['.backdropContainer'] = { classList: fakeClassList() };
        containers['.backgroundContainer'].classList.add('backgroundContainer-transparent');
        containers['.backdropContainer'].classList.add('hide');
    }
    doc.querySelector = function (selector) {
        return Object.prototype.hasOwnProperty.call(containers, selector) ? containers[selector] : null;
    };
    doc.documentElement.classList.add('transparentDocument');
    doc.body.classList.add('hide-scroll');
    return containers;
}

function assertPageOpaque(s, containers) {
    const doc = s.ctx.document;
    assert.equal(doc.documentElement.classList.contains('transparentDocument'), false);
    assert.equal(doc.body.classList.contains('hide-scroll'), false);
    if (containers['.backgroundContainer']) {
        assert.equal(containers['.backgroundContainer'].classList.contains('backgroundContainer-transparent'), false);
        assert.equal(containers['.backdropContainer'].classList.contains('hide'), false);
    }
}

// htmlVideoPlayer destroy() resets it (plugin.js:963-970); the video page never does.
test('destroy after playback resets the page transparency the video page set', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    const containers = seedTransparentPage(s);
    await s.player.destroy();
    assertPageOpaque(s, containers);
    assert.deepEqual(s.m.illegal, []);
});

// Back: playbackManager stops the player, then destroys it in onPlaybackStopped (:3588).
test('destroy on a player already stopped still resets the page transparency', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    const containers = seedTransparentPage(s);
    await s.player.stop();
    await settle();
    assert.equal(s.ctx.document.documentElement.classList.contains('transparentDocument'), true);
    s.player.destroy();
    assertPageOpaque(s, containers);
});

test('destroy resets the page transparency when the containers are missing', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    await s.player.stop();
    await settle();
    const containers = seedTransparentPage(s, false);
    assert.doesNotThrow(() => s.player.destroy());
    assertPageOpaque(s, containers);
});

test('stream completion fires stopped once', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    s.m.fire('onstreamcompleted');
    await settle();
    // The stop inside the callback closes AVPlay on the next tick.
    t.mock.timers.tick(0);
    await s.player.stop();
    assert.equal(fired(s, 'stopped').length, 1);
    assert.equal(count(s.m, 'close'), 1);
});

test('stale callbacks from an older play are ignored', async (t) => {
    const s = await setup(t);
    await startPlayback(s, { url: 'http://host/Videos/a/stream' });
    const listenerA = s.m.calls.filter((c) => c[0] === 'setListener')[0][1][0];
    await startPlayback(s, { url: 'http://host/Videos/b/stream' });
    const before = s.deps.events.log.length;
    listenerA.onerror('PLAYER_ERROR_CONNECTION_FAILED');
    listenerA.onstreamcompleted();
    await settle();
    assert.equal(s.deps.events.log.length, before);
    assert.equal(s.m.api.getState(), 'PLAYING');
});

test('debug object exists only while debug is on', async (t) => {
    const off = await setup(t);
    assert.equal(off.ctx.jellyfinAVPlayDebug, undefined);
});

test('debug object reports redacted state', async (t) => {
    const s = await setup(t, { debug: true });
    s.m.setDuration(60000);
    s.m.setTrackInfo([{ index: 0, type: 'VIDEO', extra_info: '{"url":"http://h/x?api_key=SECRET"}' }]);
    await startPlayback(s);
    const dbg = s.ctx.jellyfinAVPlayDebug;
    const info = JSON.parse(JSON.stringify(dbg.info()));
    assert.equal(info.state, 'PLAYING');
    assert.equal(typeof info.generation, 'number');
    assert.equal(info.position, 0);
    assert.equal(info.duration, 60000);
    assert.equal(info.src, s.ctx.JellyfinTizen.log.redactUrl(URL_SECRET));
    assert.equal(info.preset, 'legacy');
    assert.ok(Array.isArray(dbg.events()));
    assert.ok(JSON.stringify(dbg.tracks()).indexOf('SECRET') < 0);
    dbg.setEngine('html5');
    assert.equal(s.ctx.JellyfinTizen.settings.get().engine, 'html5');
});

test('display activation failure fails play', async (t) => {
    const s = await setup(t);
    s.ctx.document.body.insertBefore = function () { throw new Error('boom'); };
    const result = await outcome(s.player.play({ url: URL_SECRET }));
    assert.equal(result.ok, false);
    await settle();
    assert.equal(count(s.m, 'prepareAsync'), 0);
    assert.equal(count(s.m, 'close'), 1);
    assert.deepEqual(s.m.illegal, []);
});

test('stop during startup then a new play works and the old settlement triggers nothing', async (t) => {
    const s = await setup(t);
    const a = outcome(s.player.play({ url: 'http://host/Videos/a/stream' }));
    await settle();
    const prepareA = s.m.calls.filter((c) => c[0] === 'prepareAsync')[0];
    await s.player.stop();
    const b = outcome(s.player.play({ url: 'http://host/Videos/b/stream' }));
    await settle();
    // The stop cut off prepare A, so the open of B waits 1500 ms.
    await passCloseWait(s, 1);
    prepareA[1][0]();
    prepareA[1][1]({ name: 'PLAYER_ERROR_CONNECTION_FAILED' });
    await settle();
    assert.deepEqual(await a, { ok: true });
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 10);
    assert.deepEqual(await b, { ok: true });
    t.mock.timers.tick(20000);
    await settle();
    assert.equal(count(s.m, 'open'), 2);
    assert.equal(count(s.m, 'play'), 1);
    assert.equal(fired(s, 'stopped').length, 1);
    assert.equal(fired(s, 'playing').length, 1);
    assert.equal(fired(s, 'error').length, 0);
    assert.equal(s.m.api.getState(), 'PLAYING');
    assert.deepEqual(s.m.illegal, []);
});

// playbackManager hides the indicator when the superseded play() resolves, after it has
// already shown it for the new item.
test('a fullscreen play that supersedes a startup shows the indicator after the old resolve', async (t) => {
    const s = await setup(t);
    const order = [];
    s.deps.loading.hide = function () { order.push('hide'); };
    s.deps.loading.show = function () { order.push('show'); };
    const a = s.player.play({ url: 'http://host/Videos/a/stream', fullscreen: true })
        .then(function () { s.deps.loading.hide(); });
    await settle();
    const b = outcome(s.player.play({ url: 'http://host/Videos/b/stream', fullscreen: true }));
    await a;
    t.mock.timers.tick(0);
    assert.deepEqual(order, ['hide', 'show']);
    await settle();
    // B closes A, whose prepare was running, and opens 1500 ms later.
    await passCloseWait(s, 1);
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 10);
    assert.deepEqual(await b, { ok: true });
    assert.deepEqual(order, ['hide', 'show', 'hide']);
});

test('a superseding play whose startup already ended does not show the indicator', async (t) => {
    const s = await setup(t);
    s.player.play({ url: 'http://host/Videos/a/stream', fullscreen: true });
    await settle();
    // B's open waits after closing A, so only a synchronous failure ends B before the
    // indicator timer runs.
    const display = s.ctx.JellyfinTizen.avplayDisplay;
    const activate = display.activate;
    display.activate = function () {
        const e = new Error('no display');
        e.name = 'UnknownError';
        throw e;
    };
    const b = outcome(s.player.play({ url: 'http://host/Videos/b/stream', fullscreen: true }));
    display.activate = activate;
    assert.equal((await b).ok, false);
    t.mock.timers.tick(0);
    assert.equal(s.deps.loadingShown, 0);
});

test('second play during startup resolves the old one without close or stopped', async (t) => {
    const s = await setup(t);
    const a = outcome(s.player.play({ url: 'http://host/Videos/a/stream' }));
    await settle();
    s.m.resolvePrepare();
    await settle();
    assert.equal(count(s.m, 'play'), 1);
    const b = outcome(s.player.play({ url: 'http://host/Videos/b/stream' }));
    assert.deepEqual(await a, { ok: true });
    await settle();
    // The old first-frame timer must be cleared, or it would fail the new startup.
    t.mock.timers.tick(19999);
    await settle();
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 10);
    assert.deepEqual(await b, { ok: true });
    assert.equal(fired(s, 'stopped').length, 0);
    assert.equal(fired(s, 'error').length, 0);
    // One teardown of the native player, done by open for the new item; no player close.
    assert.equal(count(s.m, 'close'), 1);
    assert.deepEqual(names(s.m).slice(-7, -3), ['stop', 'close', 'open', 'setListener']);
    s.m.fire('oncurrentplaytime', 500);
    assert.equal(s.ctx.document.documentElement.classList.contains('avplay-active'), true);
    assert.deepEqual(s.m.illegal, []);
});

test('first frame timer of a superseded play does not fail the next one', async (t) => {
    const s = await setup(t);
    outcome(s.player.play({ url: 'http://host/Videos/a/stream' }));
    await settle();
    s.m.resolvePrepare();
    await settle();
    t.mock.timers.tick(15000);
    const b = outcome(s.player.play({ url: 'http://host/Videos/b/stream' }));
    await settle();
    await passCloseWait(s, 1);
    s.m.resolvePrepare();
    await settle();
    t.mock.timers.tick(6000);
    await settle();
    s.m.fire('oncurrentplaytime', 10);
    assert.deepEqual(await b, { ok: true });
});

test('stopped listener reads the last position after Back', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    s.m.setCurrentTime(123000);
    let seen = null;
    s.deps.events.on(s.player, 'stopped', () => { seen = s.player.currentTime(); });
    await s.player.stop();
    assert.equal(seen, 123000);
    assert.equal(s.player.currentTime(), 123000);
    await startPlayback(s, { url: 'http://host/Videos/next/stream' });
    s.m.setCurrentTime(0);
    assert.equal(s.player.currentTime(), 0);
});

test('stopped listener reads the last position at stream end', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    s.m.setCurrentTime(5400000);
    let seen = null;
    s.deps.events.on(s.player, 'stopped', () => { seen = s.player.currentTime(); });
    s.m.fire('onstreamcompleted');
    assert.equal(seen, 5400000);
});

test('stopped listener reads the last playtime when getCurrentTime is missing', async (t) => {
    const s = await setup(t, { mock: { omit: ['getCurrentTime'] } });
    const p = outcome(s.player.play({ url: URL_SECRET }));
    await settle();
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 10);
    await p;
    s.m.fire('oncurrentplaytime', 77000);
    let seen = null;
    s.deps.events.on(s.player, 'stopped', () => { seen = s.player.currentTime(); });
    await s.player.stop();
    assert.equal(seen, 77000);
});

// playbackmanager onPlaybackError calls onPlaybackStopped (:3528) and then destroyPlayer (:3588),
// so destroy must not fire stopped a second time.
test('error after playing runs stop handling once', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    let stopHandling = 0;
    s.deps.events.on(s.player, 'stopped', () => { stopHandling++; });
    s.deps.events.on(s.player, 'error', () => {
        stopHandling++;
        s.player.destroy();
    });
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    await settle();
    // The destroy inside the callback closes AVPlay on the next tick.
    t.mock.timers.tick(0);
    s.player.destroy();
    await s.player.stop();
    assert.equal(stopHandling, 1);
    assert.equal(fired(s, 'stopped').length, 0);
    assert.equal(count(s.m, 'close'), 1);
    assert.equal(s.ctx.document.documentElement.classList.contains('avplay-active'), false);
    assert.deepEqual(s.m.illegal, []);
});

test('destroy during startup resolves play and fires no stopped', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET }));
    await settle();
    s.player.destroy();
    assert.deepEqual(await p, { ok: true });
    await settle();
    assert.equal(fired(s, 'stopped').length, 0);
    assert.equal(count(s.m, 'close'), 1);
    assert.equal(count(s.m, 'play'), 0);
    assert.equal(s.ctx.document.documentElement.classList.contains('avplay-active'), false);
});

test('pause and seek before the first frame are ignored', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET }));
    await settle();
    s.player.pause();
    s.player.currentTime(30000);
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 10);
    assert.deepEqual(await p, { ok: true });
    await settle();
    assert.equal(count(s.m, 'pause'), 0);
    assert.equal(count(s.m, 'seekTo'), 0);
    assert.equal(s.player.paused(), false);
    // The session's state guard refuses calls before they reach the mock, so check its log too.
    const refused = s.ctx.JellyfinTizen.log.entries().filter((e) => e.msg.indexOf('call refused') >= 0);
    assert.equal(refused.length, 0);
    assert.deepEqual(s.m.illegal, []);
});

test('play without webapis returns a rejected promise', async (t) => {
    const s = await setup(t, { noAvplay: true });
    let threw = false;
    let p;
    try {
        p = s.player.play({ url: URL_SECRET });
    } catch (e) {
        threw = true;
    }
    assert.equal(threw, false);
    const result = await outcome(p);
    assert.equal(result.ok, false);
    assert.equal(s.deps.loadingHidden, 1);
    assert.equal(fired(s, 'stopped').length, 0);
    assert.equal(s.ctx.document.documentElement.classList.contains('avplay-active'), false);
});

test('seekable is false only for a progressive transcode', async (t) => {
    const s = await setup(t);
    const cases = [
        [{ playMethod: 'Transcode', url: 'http://host/videos/1/stream.mkv?x=1' }, false],
        [{ playMethod: 'Transcode', url: 'http://host/videos/1/stream.mp4?Segment=a.m3u8' }, false],
        [{ playMethod: 'Transcode', url: 'http://host/videos/1/MASTER.M3U8?api_key=k' }, true],
        [{ playMethod: 'DirectStream', url: 'http://host/videos/1/stream.mkv' }, true],
        [{ playMethod: 'DirectPlay', url: 'http://host/videos/1/stream.mkv' }, true]
    ];
    for (const [options, expected] of cases) {
        await startPlayback(s, options);
        assert.equal(s.player.seekable(), expected, options.url);
    }
});

const ITEM = { Id: 'item-1', ServerId: 'server-1' };
const OTHER = { Id: 'item-2', ServerId: 'server-1' };
const START_TICKS = 50000000;
const TRANSCODE = { playMethod: 'Transcode', url: 'http://host/videos/1/master.m3u8?api_key=k' };
const FALLBACK_TOAST = 'Samsung AVPlay failed, switching to HTML5 player';

// One playbackManager attempt whose play() rejects before the first frame.
async function failStartup(s, item, extra) {
    const opens = count(s.m, 'open');
    const p = outcome(s.player.play(Object.assign({
        url: URL_SECRET, playMethod: 'DirectPlay', item: item, playerStartPositionTicks: START_TICKS
    }, extra || {})));
    await settle();
    await passCloseWait(s, opens);
    s.m.rejectPrepare({ name: 'PLAYER_ERROR_NOT_SUPPORTED_FILE' });
    assert.equal((await p).ok, false);
    await settle();
}

// playbackManager: direct play fails, its transcode retry fails, then it stops and destroys.
async function failTwiceAndGiveUp(s, item) {
    await failStartup(s, item);
    s.t.mock.timers.tick(100);
    await failStartup(s, item, TRANSCODE);
    s.player.destroy();
}

async function setupFallback(t, opts) {
    const s = await setup(t, opts);
    s.t = t;
    return s;
}

test('destroy after playbackManager gives up on a failed startup resets the page transparency', async (t) => {
    const s = await setupFallback(t);
    const containers = seedTransparentPage(s);
    await failTwiceAndGiveUp(s, ITEM);
    assertPageOpaque(s, containers);
    t.mock.timers.tick(1);
    assert.deepEqual(s.m.illegal, []);
});

test('startup failure twice triggers exactly one replay with html5 eligible', async (t) => {
    const s = await setupFallback(t);
    const plays = s.deps.playbackManager.plays;
    await failStartup(s, ITEM);
    t.mock.timers.tick(100);
    // playbackManager's transcode retry still runs on this player, so nothing is banned yet.
    assert.equal(s.player.canPlayItem(ITEM), true);
    await failStartup(s, ITEM, TRANSCODE);
    t.mock.timers.tick(100);
    assert.equal(plays.length, 0);
    s.player.destroy();
    assert.equal(plays.length, 0);
    assert.deepEqual(s.deps.toasts, []);
    t.mock.timers.tick(1);
    assert.equal(plays.length, 1);
    assert.equal(plays[0].items.length, 1);
    assert.equal(plays[0].items[0], ITEM);
    assert.equal(plays[0].startPositionTicks, START_TICKS);
    assert.deepEqual(s.deps.toasts, [FALLBACK_TOAST]);
    assert.equal(s.player.canPlayItem(ITEM), false);
    s.player.destroy();
    t.mock.timers.tick(1);
    assert.equal(plays.length, 1);
    assert.deepEqual(s.m.illegal, []);
});

// playbackManager's changeStream retry calls play() without loading.show(). A fullscreen
// failure that may be retried keeps the indicator; giving up hides it.
test('a fullscreen retry of a failed item shows the loading indicator again', async (t) => {
    const s = await setupFallback(t);
    await failStartup(s, ITEM, { fullscreen: true });
    assert.equal(s.deps.loadingShown, 0);
    assert.equal(s.deps.loadingHidden, 0);
    await failStartup(s, ITEM, Object.assign({ fullscreen: true }, TRANSCODE));
    assert.equal(s.deps.loadingShown, 1);
    assert.equal(s.deps.loadingHidden, 0);
    s.player.destroy();
    assert.equal(s.deps.loadingHidden, 1);
});

test('a first play does not show the loading indicator itself', async (t) => {
    const s = await setupFallback(t);
    await failStartup(s, ITEM, { fullscreen: true });
    await failStartup(s, OTHER, { fullscreen: true });
    assert.equal(s.deps.loadingShown, 0);
});

test('fallback off does not replay', async (t) => {
    const s = await setupFallback(t, { fallback: false });
    await failTwiceAndGiveUp(s, ITEM);
    t.mock.timers.tick(1);
    assert.equal(s.deps.playbackManager.plays.length, 0);
    assert.deepEqual(s.deps.toasts, []);
    // Spec 4.2: with fallback off the manual engine choice stays in force.
    assert.equal(s.player.canPlayItem(ITEM), true);
});

test('failure after playing does not mark failed', async (t) => {
    const s = await setupFallback(t);
    await startPlayback(s, { item: ITEM });
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    await settle();
    s.player.destroy();
    t.mock.timers.tick(1);
    assert.equal(s.deps.playbackManager.plays.length, 0);
    assert.equal(s.player.canPlayItem(ITEM), true);
});

test('second failure of same item never replays again', async (t) => {
    const s = await setupFallback(t);
    await failTwiceAndGiveUp(s, ITEM);
    t.mock.timers.tick(1);
    assert.equal(s.deps.playbackManager.plays.length, 1);
    await failTwiceAndGiveUp(s, ITEM);
    t.mock.timers.tick(1);
    assert.equal(s.deps.playbackManager.plays.length, 1);
    assert.equal(s.deps.toasts.length, 1);
});

test('aborted or superseded startup never marks failed', async (t) => {
    const s = await setupFallback(t);
    const base = { url: URL_SECRET, playMethod: 'DirectPlay', item: ITEM };

    const stopped = outcome(s.player.play(base));
    await settle();
    await s.player.stop();
    assert.deepEqual(await stopped, { ok: true });
    assert.equal(s.player.canPlayItem(ITEM), true);

    const superseded = outcome(s.player.play(base));
    await settle();
    const next = outcome(s.player.play(Object.assign({}, base, { item: OTHER })));
    assert.deepEqual(await superseded, { ok: true });
    await settle();
    assert.equal(s.player.canPlayItem(ITEM), true);
    await s.player.stop();
    assert.deepEqual(await next, { ok: true });

    const destroyed = outcome(s.player.play(base));
    await settle();
    s.player.destroy();
    assert.deepEqual(await destroyed, { ok: true });
    t.mock.timers.tick(1);
    assert.equal(s.player.canPlayItem(ITEM), true);
    assert.equal(s.deps.playbackManager.plays.length, 0);
});

test('url item without an id is never banned or replayed', async (t) => {
    const s = await setupFallback(t);
    const urlItem = { Url: 'http://host/clip.mp4', MediaType: 'Video', Name: 'clip' };
    await failStartup(s, urlItem);
    // playbackmanager.js:2655-2668: a rejected url-item play ends in self.stop(player).
    await s.player.stop();
    s.player.destroy();
    t.mock.timers.tick(1);
    assert.equal(s.deps.playbackManager.plays.length, 0);
    assert.deepEqual(s.deps.toasts, []);
    assert.equal(s.player.canPlayItem(urlItem), true);

    await failStartup(s, urlItem);
    s.player.destroy();
    t.mock.timers.tick(1);
    assert.equal(s.deps.playbackManager.plays.length, 0);
    assert.equal(s.player.canPlayItem(urlItem), true);
});

test('give-up without a usable playbackManager does not ban the item', async (t) => {
    const s = await setupFallback(t);
    delete s.deps.playbackManager.play;
    await failTwiceAndGiveUp(s, ITEM);
    t.mock.timers.tick(1);
    assert.deepEqual(s.deps.toasts, []);
    assert.equal(s.player.canPlayItem(ITEM), true);
});

test('replay is asynchronous and runs only after destroy returns', async (t) => {
    const s = await setupFallback(t);
    const order = [];
    s.deps.playbackManager.play = function (options) {
        // playbackManager picks the player again here, so AVPlay must already decline the item.
        assert.equal(s.player.canPlayItem(options.items[0]), false);
        order.push('replay');
        return Promise.resolve();
    };
    await failStartup(s, ITEM);
    t.mock.timers.tick(100);
    await failStartup(s, ITEM, TRANSCODE);
    t.mock.timers.tick(100);
    assert.deepEqual(order, []);
    s.player.destroy();
    order.push('destroyed');
    t.mock.timers.tick(1);
    assert.deepEqual(order, ['destroyed', 'replay']);
});

test('stop after a startup failure cancels the fallback', async (t) => {
    const s = await setupFallback(t);
    await failStartup(s, ITEM);
    await s.player.stop();
    s.player.destroy();
    t.mock.timers.tick(1);
    assert.equal(s.deps.playbackManager.plays.length, 0);
});

test('a successful transcode retry cancels the fallback', async (t) => {
    const s = await setupFallback(t);
    await failStartup(s, ITEM);
    t.mock.timers.tick(100);
    await startPlayback(s, Object.assign({ item: ITEM }, TRANSCODE));
    assert.equal(s.player.canPlayItem(ITEM), true);
    s.player.destroy();
    t.mock.timers.tick(1);
    assert.equal(s.deps.playbackManager.plays.length, 0);
    assert.deepEqual(s.deps.toasts, []);
    assert.equal(s.player.canPlayItem(ITEM), true);
});

// playbackManager answers a mid-playback error with a transcode retry on this player
// (playbackmanager.js:3496-3526). When that retry cannot start and playbackManager gives up,
// the item falls back exactly as for a first-start failure.
test('mid-playback error then a failed retry start falls back once with fallback on', async (t) => {
    const s = await setupFallback(t);
    const resumeTicks = 120000000;
    await startPlayback(s, { item: ITEM });
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    await settle();
    assert.equal(fired(s, 'error').length, 1);
    t.mock.timers.tick(100);
    assert.equal(s.player.canPlayItem(ITEM), true);
    await failStartup(s, ITEM, Object.assign({ playerStartPositionTicks: resumeTicks }, TRANSCODE));
    s.player.destroy();
    t.mock.timers.tick(1);
    const plays = s.deps.playbackManager.plays;
    assert.equal(plays.length, 1);
    assert.equal(plays[0].items[0], ITEM);
    assert.equal(plays[0].startPositionTicks, resumeTicks);
    assert.equal(s.player.canPlayItem(ITEM), false);
    assert.deepEqual(s.m.illegal, []);
});

test('constructor hands the jellyfin-web confirm to client settings', async (t) => {
    const s = await setup(t);
    const got = [];
    const Player = await s.ctx.TizenAvplayPlayer();
    s.ctx.JellyfinTizen.clientSettings = { setConfirm(fn) { got.push(fn); } };
    new Player(s.deps);
    assert.equal(got.length, 1);
    assert.equal(got[0], s.deps.confirm);
    new Player(Object.assign({}, s.deps, { confirm: undefined }));
    assert.equal(got.length, 1);
    delete s.ctx.JellyfinTizen.clientSettings;
    assert.doesNotThrow(() => new Player(s.deps));
});

const MODERN_UA = 'Mozilla/5.0 (SMART-TV; Linux; Tizen 5.0) AppleWebKit/537.36';

const MKV_SOURCE = {
    Container: 'mkv',
    MediaStreams: [
        { Index: 0, Type: 'Video', Codec: 'h264' },
        { Index: 1, Type: 'Audio', Codec: 'truehd', Language: 'eng' },
        { Index: 2, Type: 'Audio', Codec: 'ac3', Language: 'eng' },
        { Index: 3, Type: 'Audio', Codec: 'aac', Language: 'ger' },
        { Index: 4, Type: 'Subtitle', Codec: 'srt', Language: 'eng' }
    ]
};

const MKV_NATIVE = [
    { index: 0, type: 'VIDEO', extra_info: '{"fourCC":"H264"}' },
    { index: 1, type: 'AUDIO', extra_info: '{"language":"eng","fourCC":"ac-3","channels":6}' },
    { index: 2, type: 'AUDIO', extra_info: '{"language":"ger","fourCC":"mp4a","channels":2}' }
];

function selectTrackCalls(m) {
    return m.calls.filter((c) => c[0] === 'setSelectTrack').map((c) => c[1]);
}

test('direct play maps audio streams and switches to the native track', async (t) => {
    const s = await setup(t, { userAgent: MODERN_UA });
    await s.player.getDeviceProfile({});
    s.m.setTrackInfo(MKV_NATIVE);
    await startPlayback(s, { mediaSource: MKV_SOURCE });
    assert.equal(s.player.canSetAudioStreamIndex(), true);

    await s.player.setAudioStreamIndex(3);
    await settle();
    await s.player.setAudioStreamIndex(2);
    await settle();
    assert.deepEqual(selectTrackCalls(s.m), [['AUDIO', 2], ['AUDIO', 1]]);
    assert.equal(fired(s, 'error').length, 0);
    assert.deepEqual(s.m.illegal, []);
});

test('a transcode never switches audio natively', async (t) => {
    const s = await setup(t, { userAgent: MODERN_UA });
    await s.player.getDeviceProfile({});
    s.m.setTrackInfo(MKV_NATIVE);
    await startPlayback(s, {
        url: 'http://10.0.0.5:8096/videos/abc/master.m3u8?api_key=SECRET',
        playMethod: 'Transcode',
        mediaSource: MKV_SOURCE
    });
    assert.equal(s.player.canSetAudioStreamIndex(), false);
});

test('no native audio switch before the first frame or after stop', async (t) => {
    const s = await setup(t, { userAgent: MODERN_UA });
    await s.player.getDeviceProfile({});
    s.m.setTrackInfo(MKV_NATIVE);
    assert.equal(s.player.canSetAudioStreamIndex(), false);
    const p = outcome(s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay', mediaSource: MKV_SOURCE }));
    await settle();
    assert.equal(s.player.canSetAudioStreamIndex(), false);
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 0);
    await p;
    assert.equal(s.player.canSetAudioStreamIndex(), true);
    s.player.stop();
    assert.equal(s.player.canSetAudioStreamIndex(), false);
});

test('a track count mismatch disables the native audio switch', async (t) => {
    const s = await setup(t, { userAgent: MODERN_UA });
    await s.player.getDeviceProfile({});
    s.m.setTrackInfo(MKV_NATIVE.slice(0, 2));
    await startPlayback(s, { mediaSource: MKV_SOURCE });
    assert.equal(s.player.canSetAudioStreamIndex(), false);
});

test('a failed native switch fires error with MEDIA_NOT_SUPPORTED', async (t) => {
    const s = await setup(t, { userAgent: MODERN_UA });
    await s.player.getDeviceProfile({});
    s.m.setTrackInfo(MKV_NATIVE);
    await startPlayback(s, { mediaSource: MKV_SOURCE });
    s.m.api.setSelectTrack = function () {
        const err = new Error('native');
        err.name = 'UnknownError';
        throw err;
    };
    await s.player.setAudioStreamIndex(3);
    await settle();
    const errors = fired(s, 'error');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].args[0].type, 'MEDIA_NOT_SUPPORTED');
    assert.equal(errors[0].args[0].name, 'NotSupportedError');
});

test('a profile that allows every audio codec disables the native audio switch', async (t) => {
    const s = await setup(t, { userAgent: MODERN_UA });
    s.deps.appHost.getDeviceProfile = function () {
        return Promise.resolve({ DirectPlayProfiles: [{ Container: 'mkv', Type: 'Video', VideoCodec: 'h264' }] });
    };
    await s.player.getDeviceProfile({});
    // A guessed codec list would pair these two tracks; without the profile's own list it must not.
    s.m.setTrackInfo(MKV_NATIVE);
    await startPlayback(s, { mediaSource: MKV_SOURCE });
    assert.equal(s.player.canSetAudioStreamIndex(), false);
    assert.deepEqual(selectTrackCalls(s.m), []);
});

test('a new play rebuilds the audio mapping', async (t) => {
    const s = await setup(t, { userAgent: MODERN_UA });
    await s.player.getDeviceProfile({});
    s.m.setTrackInfo(MKV_NATIVE);
    await startPlayback(s, { mediaSource: MKV_SOURCE });
    assert.equal(s.player.canSetAudioStreamIndex(), true);
    s.player.stop();
    await settle();
    s.m.setTrackInfo(MKV_NATIVE.slice(0, 2));
    await startPlayback(s, { mediaSource: MKV_SOURCE });
    assert.equal(s.player.canSetAudioStreamIndex(), false);
});

test('the mapping uses the profile resolved before play, not a later getDeviceProfile call', async (t) => {
    const s = await setup(t, { userAgent: MODERN_UA });
    await s.player.getDeviceProfile({});
    s.m.setTrackInfo(MKV_NATIVE);
    await startPlayback(s, { mediaSource: MKV_SOURCE });
    // playbackManager asks the active player for a profile during playback, e.g. in setAudioStreamIndex.
    s.deps.appHost.getDeviceProfile = function () {
        return Promise.resolve({ DirectPlayProfiles: [] });
    };
    await s.player.getDeviceProfile({});
    assert.equal(s.player.canSetAudioStreamIndex(), true);
    await s.player.setAudioStreamIndex(3);
    await settle();
    assert.deepEqual(selectTrackCalls(s.m), [['AUDIO', 2]]);

    s.player.stop();
    await settle();
    await startPlayback(s, { mediaSource: MKV_SOURCE });
    assert.equal(s.player.canSetAudioStreamIndex(), false);
});

const MP4_SOURCE = {
    Container: 'mp4',
    MediaStreams: [
        { Index: 0, Type: 'Video', Codec: 'h264' },
        { Index: 1, Type: 'Audio', Codec: 'ac3', Language: 'eng' },
        { Index: 2, Type: 'Audio', Codec: 'aac', Language: 'ger' }
    ]
};

const MP4_NATIVE_AAC = { index: 1, type: 'AUDIO', extra_info: '{"language":"ger","fourCC":"mp4a"}' };

test('playable codecs come from the preset-applied profile', async (t) => {
    const source = MP4_SOURCE;
    const native = [MP4_NATIVE_AAC];
    // The legacy preset keeps only aac and mp3, so the AC3 stream is not expected natively.
    const legacy = await setup(t);
    await legacy.player.getDeviceProfile({});
    legacy.m.setTrackInfo(native);
    await startPlayback(legacy, { mediaSource: source });
    assert.equal(legacy.player.canSetAudioStreamIndex(), true);
    await legacy.player.setAudioStreamIndex(2);
    await settle();
    assert.deepEqual(selectTrackCalls(legacy.m), [['AUDIO', 1]]);
});

test('without a resolved profile there is no mapping, even where the counts would agree', async (t) => {
    const source = MP4_SOURCE;
    const native = [MP4_NATIVE_AAC];
    const fallback = await setup(t);
    fallback.m.setTrackInfo([{ index: 0, type: 'AUDIO', extra_info: '{"language":"eng"}' }, native[0]]);
    await startPlayback(fallback, { mediaSource: source });
    assert.equal(fallback.player.canSetAudioStreamIndex(), false);
});

const SUB_URL = '/Videos/abc123/abc123/Subtitles/4/0/Stream.vtt?api_key=SECRET';

function subtitleSource(extra) {
    return Object.assign({
        Container: 'mkv',
        MediaStreams: [
            { Index: 0, Type: 'Video', Codec: 'h264' },
            { Index: 1, Type: 'Audio', Codec: 'aac' },
            { Index: 3, Type: 'Subtitle', Codec: 'pgssub', DeliveryMethod: 'Encode', IsTextSubtitleStream: false },
            { Index: 4, Type: 'Subtitle', Codec: 'srt', DeliveryMethod: 'External', DeliveryUrl: SUB_URL, IsTextSubtitleStream: true },
            { Index: 5, Type: 'Subtitle', Codec: 'srt', DeliveryMethod: 'Embed', IsTextSubtitleStream: true },
            { Index: 6, Type: 'Subtitle', Codec: 'ass', DeliveryMethod: 'External', DeliveryUrl: SUB_URL.replace('/4/', '/6/'), IsTextSubtitleStream: true }
        ]
    }, extra || {});
}

const SUB_ITEM = { Id: 'item1', ServerId: 'server1' };

function trackEvents(list) {
    return JSON.stringify({ TrackEvents: list });
}

const CUE_1_3 = { StartPositionTicks: 10000000, EndPositionTicks: 30000000, Text: 'hello' };

function overlays(s) {
    return s.ctx.document.body.children.filter((c) => c.className === 'avplay-subtitles');
}

function overlayText(s) {
    const list = overlays(s);
    assert.ok(list.length <= 1, 'one overlay at most');
    if (!list.length) return null;
    const inner = list[0].children[0];
    if (inner.style.display === 'none') return '';
    return inner.children.map((c) => (c.tagName === 'BR' ? '\n' : c.textContent)).join('');
}

// Lets the 4 Hz gate open so the next playtime emits a timeupdate.
function playtime(t, s, ms) {
    t.mock.timers.tick(250);
    s.m.setCurrentTime(ms);
    s.m.fire('oncurrentplaytime', ms);
}

async function startWithSubtitles(t, s, options) {
    await startPlayback(s, Object.assign({ item: SUB_ITEM, mediaSource: subtitleSource() }, options || {}));
}

test('an external subtitle is fetched as .js track events and shown on timeupdate', async (t) => {
    const s = await setup(t);
    await startWithSubtitles(t, s);
    assert.equal(overlays(s).length, 0);
    s.player.setSubtitleStreamIndex(4);
    assert.equal(s.xhr.length, 1);
    assert.equal(s.deps.subtitleUrls[0].stream.Index, 4);
    assert.equal(s.deps.subtitleUrls[0].serverId, 'server1');
    assert.equal(s.xhr[0].method, 'GET');
    assert.equal(s.xhr[0].url, 'http://10.0.0.5:8096/Videos/abc123/abc123/Subtitles/4/0/Stream.js?api_key=SECRET');
    assert.equal(s.xhr[0].sent, true);
    s.xhr[0].respond(200, trackEvents([CUE_1_3]));
    playtime(t, s, 2000);
    assert.equal(overlayText(s), 'hello');
    playtime(t, s, 4000);
    assert.equal(overlayText(s), '');
    const logs = JSON.stringify(s.ctx.JellyfinTizen.log.entries());
    assert.equal(logs.indexOf('SECRET'), -1);
});

test('subtitle time includes the transcoding offset', async (t) => {
    const s = await setup(t);
    await startWithSubtitles(t, s, {
        url: 'http://host/videos/1/stream.mkv',
        playMethod: 'Transcode',
        transcodingOffsetTicks: 300000000
    });
    s.player.setSubtitleStreamIndex(4);
    s.xhr[0].respond(200, trackEvents([{ StartPositionTicks: 310000000, EndPositionTicks: 330000000, Text: 'later' }]));
    playtime(t, s, 2000);
    assert.equal(overlayText(s), 'later');
});

test('index -1 clears the overlay and drops the request in flight', async (t) => {
    const s = await setup(t);
    await startWithSubtitles(t, s);
    s.player.setSubtitleStreamIndex(4);
    s.xhr[0].respond(200, trackEvents([CUE_1_3]));
    playtime(t, s, 2000);
    assert.equal(overlayText(s), 'hello');
    s.player.setSubtitleStreamIndex(-1);
    assert.equal(overlayText(s), '');
    s.player.setSubtitleStreamIndex(4);
    s.player.setSubtitleStreamIndex(-1);
    assert.equal(s.xhr[1].aborted, true);
    s.xhr[1].respond(200, trackEvents([CUE_1_3]));
    playtime(t, s, 2100);
    assert.equal(overlayText(s), '');
});

test('a newer selection wins over an older response', async (t) => {
    const s = await setup(t);
    await startWithSubtitles(t, s);
    s.player.setSubtitleStreamIndex(4);
    s.player.setSubtitleStreamIndex(4);
    assert.equal(s.xhr[0].aborted, true);
    s.xhr[1].respond(200, trackEvents([{ StartPositionTicks: 10000000, EndPositionTicks: 30000000, Text: 'new' }]));
    s.xhr[0].respond(200, trackEvents([CUE_1_3]));
    playtime(t, s, 2000);
    assert.equal(overlayText(s), 'new');
});

test('burned-in, embedded and unknown subtitle streams are not fetched', async (t) => {
    const s = await setup(t);
    await startWithSubtitles(t, s);
    s.player.setSubtitleStreamIndex(4);
    s.xhr[0].respond(200, trackEvents([CUE_1_3]));
    playtime(t, s, 2000);
    assert.equal(overlayText(s), 'hello');
    s.player.setSubtitleStreamIndex(3);
    s.player.setSubtitleStreamIndex(5);
    s.player.setSubtitleStreamIndex(99);
    assert.equal(s.xhr.length, 1);
    assert.equal(overlayText(s), '');
});

test('network errors and malformed responses log a warning and never throw', async (t) => {
    const s = await setup(t);
    await startWithSubtitles(t, s);
    s.player.setSubtitleStreamIndex(4);
    assert.doesNotThrow(() => s.xhr[0].fail());
    s.player.setSubtitleStreamIndex(4);
    assert.doesNotThrow(() => s.xhr[1].respond(200, '<html>not json'));
    s.player.setSubtitleStreamIndex(4);
    assert.doesNotThrow(() => s.xhr[2].respond(404, ''));
    s.player.setSubtitleStreamIndex(4);
    assert.doesNotThrow(() => s.xhr[3].respond(200, 'null'));
    playtime(t, s, 2000);
    assert.equal(overlayText(s), '');
    const warnings = s.ctx.JellyfinTizen.log.entries().filter((e) => e.level === 'warn' && /subtitle/i.test(e.msg));
    assert.ok(warnings.length >= 3);
    assert.equal(JSON.stringify(s.ctx.JellyfinTizen.log.entries()).indexOf('SECRET'), -1);
});

test('a subtitle response after stop is ignored and stop removes the overlay', async (t) => {
    const s = await setup(t);
    await startWithSubtitles(t, s);
    s.player.setSubtitleStreamIndex(4);
    assert.equal(overlays(s).length, 1);
    await s.player.stop();
    assert.equal(overlays(s).length, 0);
    assert.equal(s.xhr[0].aborted, true);
    s.xhr[0].respond(200, trackEvents([CUE_1_3]));
    assert.equal(overlays(s).length, 0);
});

test('destroy removes the overlay and a new play starts without one', async (t) => {
    const s = await setup(t);
    await startWithSubtitles(t, s);
    s.player.setSubtitleStreamIndex(4);
    s.xhr[0].respond(200, trackEvents([CUE_1_3]));
    await s.player.destroy();
    assert.equal(overlays(s).length, 0);
    await startWithSubtitles(t, s);
    assert.equal(overlays(s).length, 0);
});

test('a new play without stop replaces the previous overlay', async (t) => {
    const s = await setup(t);
    await startWithSubtitles(t, s);
    s.player.setSubtitleStreamIndex(4);
    await startWithSubtitles(t, s);
    assert.equal(overlays(s).length, 0);
    assert.equal(s.xhr[0].aborted, true);
});

test('the default external subtitle is selected on the first frame', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({
        url: URL_SECRET, playMethod: 'DirectPlay', item: SUB_ITEM,
        mediaSource: subtitleSource({ DefaultSubtitleStreamIndex: 4 })
    }));
    await settle();
    s.m.resolvePrepare();
    await settle();
    assert.equal(s.xhr.length, 0);
    s.m.fire('oncurrentplaytime', 0);
    assert.deepEqual(await p, { ok: true });
    assert.equal(s.xhr.length, 1);
    assert.match(s.xhr[0].url, /Stream\.js/);
});

test('a burned-in or missing default subtitle is not fetched', async (t) => {
    const s = await setup(t);
    await startWithSubtitles(t, s, { mediaSource: subtitleSource({ DefaultSubtitleStreamIndex: 3 }) });
    await startWithSubtitles(t, s, { mediaSource: subtitleSource({ DefaultSubtitleStreamIndex: -1 }) });
    await startWithSubtitles(t, s, { mediaSource: subtitleSource({ DefaultSubtitleStreamIndex: 42 }) });
    assert.equal(s.xhr.length, 0);
});

test('a selection made during startup is not replaced by the default', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({
        url: URL_SECRET, playMethod: 'DirectPlay', item: SUB_ITEM,
        mediaSource: subtitleSource({ DefaultSubtitleStreamIndex: 4 })
    }));
    await settle();
    s.player.setSubtitleStreamIndex(-1);
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 0);
    assert.deepEqual(await p, { ok: true });
    assert.equal(s.xhr.length, 0);
});

test('subtitle offset follows the html player contract', async (t) => {
    const s = await setup(t);
    assert.equal('setSubtitleOffset' in s.player, true);
    await startWithSubtitles(t, s);
    assert.equal(s.player.getSubtitleOffset(), 0);
    assert.equal(s.player.isShowingSubtitleOffsetEnabled(), false);
    s.player.enableShowingSubtitleOffset();
    assert.equal(s.player.isShowingSubtitleOffsetEnabled(), true);
    s.player.disableShowingSubtitleOffset();
    assert.equal(s.player.isShowingSubtitleOffsetEnabled(), false);

    s.player.setSubtitleStreamIndex(4);
    s.xhr[0].respond(200, trackEvents([CUE_1_3]));
    playtime(t, s, 500);
    assert.equal(overlayText(s), '');
    // jellyfin-web subtracts the offset from the cue times, so +1.5 s shows the cue earlier.
    s.player.setSubtitleOffset(1.5);
    assert.equal(s.player.getSubtitleOffset(), 1.5);
    assert.equal(overlayText(s), 'hello');
    s.player.setSubtitleOffset('not a number');
    assert.equal(s.player.getSubtitleOffset(), 1.5);
    s.player.enableShowingSubtitleOffset();
    s.player.resetSubtitleOffset();
    assert.equal(s.player.getSubtitleOffset(), 0);
    assert.equal(s.player.isShowingSubtitleOffsetEnabled(), false);
    assert.equal(overlayText(s), '');
});

test('an offset set before the track loads applies to it, and play keeps it only on request', async (t) => {
    const s = await setup(t);
    await startWithSubtitles(t, s);
    s.player.setSubtitleStreamIndex(4);
    s.player.setSubtitleOffset(1.5);
    s.player.enableShowingSubtitleOffset();
    await startWithSubtitles(t, s, { resetSubtitleOffset: false });
    assert.equal(s.player.getSubtitleOffset(), 1.5);
    assert.equal(s.player.isShowingSubtitleOffsetEnabled(), true);
    // The restarted stream keeps the same track, so its offset stays (htmlVideoPlayer setTrackForDisplay).
    s.player.setSubtitleStreamIndex(4);
    assert.equal(s.player.getSubtitleOffset(), 1.5);
    s.xhr[1].respond(200, trackEvents([CUE_1_3]));
    playtime(t, s, 500);
    assert.equal(overlayText(s), 'hello');

    await startWithSubtitles(t, s);
    assert.equal(s.player.getSubtitleOffset(), 0);
    assert.equal(s.player.isShowingSubtitleOffsetEnabled(), false);
});

test('the user subtitle appearance styles the overlay', async (t) => {
    const s = await setup(t);
    const asked = [];
    s.deps.appSettings.get = function (key, userId) {
        asked.push([key, userId]);
        return JSON.stringify({ textSize: 'large', textColor: '#ffff00', textBackground: 'black', dropShadow: 'none' });
    };
    await startWithSubtitles(t, s);
    s.player.setSubtitleStreamIndex(4);
    assert.deepEqual(asked, [['localplayersubtitleappearance3', 'user1']]);
    const inner = overlays(s)[0].children[0];
    assert.equal(inner.style.fontSize, '1.72em');
    assert.equal(inner.style.color, '#ffff00');
    assert.equal(inner.style.backgroundColor, 'black');
    assert.equal(inner.style.textShadow, 'none');
});

test('missing or broken appearance settings keep the stylesheet defaults', async (t) => {
    for (const variant of ['null', 'garbage', 'throws', 'noServer']) {
        const s = await setup(t);
        s.deps.appSettings.get = function () {
            if (variant === 'throws') throw new Error('boom');
            return variant === 'garbage' ? '{not json' : null;
        };
        if (variant === 'noServer') {
            s.deps.ServerConnections.currentApiClient = function () { return null; };
        }
        await startWithSubtitles(t, s);
        assert.doesNotThrow(() => s.player.setSubtitleStreamIndex(4), variant);
        const inner = overlays(s)[0].children[0];
        assert.equal(inner.style.fontSize, undefined, variant);
        assert.equal(inner.style.color, undefined, variant);
        t.mock.timers.reset();
    }
});

test('the player never writes html', () => {
    const source = fs.readFileSync('src/avplay/player.js', 'utf8');
    assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(source), false);
});

function visibilityListeners(s) {
    return s.ctx.document.listeners.filter((l) => l.type === 'visibilitychange');
}

function setHidden(s, hidden) {
    s.ctx.document.hidden = hidden;
    visibilityListeners(s).slice().forEach((l) => l.fn({ type: 'visibilitychange' }));
}

test('hidden suspends and visible restores when the native methods exist', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    setHidden(s, true);
    await settle();
    assert.equal(count(s.m, 'suspend'), 1);
    assert.equal(count(s.m, 'pause'), 0);
    setHidden(s, true);
    await settle();
    assert.equal(count(s.m, 'suspend'), 1);
    setHidden(s, false);
    await settle();
    assert.equal(count(s.m, 'restore'), 1);
    assert.equal(count(s.m, 'play'), 1);
    setHidden(s, false);
    await settle();
    assert.equal(count(s.m, 'restore'), 1);
    assert.deepEqual(s.m.illegal, []);
});

test('hidden pauses when suspend is missing', async (t) => {
    const s = await setup(t, { mock: { omit: ['suspend', 'restore'] } });
    await startPlayback(s);
    setHidden(s, true);
    await settle();
    assert.equal(count(s.m, 'pause'), 1);
    assert.equal(fired(s, 'pause').length, 1);
    setHidden(s, false);
    await settle();
    assert.equal(count(s.m, 'play'), 2);
    assert.equal(fired(s, 'unpause').length, 1);
    assert.equal(s.player.paused(), false);
    assert.deepEqual(s.m.illegal, []);
});

test('visible resumes only if it was playing', async (t) => {
    const s = await setup(t, { mock: { omit: ['suspend', 'restore'] } });
    await startPlayback(s);
    s.player.pause();
    await settle();
    setHidden(s, true);
    await settle();
    setHidden(s, false);
    await settle();
    assert.equal(count(s.m, 'pause'), 1);
    assert.equal(count(s.m, 'play'), 1);
    assert.equal(s.player.paused(), true);
    assert.equal(fired(s, 'unpause').length, 0);
});

test('visibility changes during startup or after stop are ignored', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay' }));
    await settle();
    setHidden(s, true);
    setHidden(s, false);
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 0);
    assert.deepEqual(await p, { ok: true });
    assert.equal(count(s.m, 'suspend'), 0);
    assert.equal(count(s.m, 'restore'), 0);
    assert.deepEqual(s.m.illegal, []);
});

test('listener removed after stop', async (t) => {
    const s = await setup(t);
    assert.equal(visibilityListeners(s).length, 0);
    await startPlayback(s);
    assert.equal(visibilityListeners(s).length, 1);
    await startPlayback(s);
    assert.equal(visibilityListeners(s).length, 1);
    await s.player.stop();
    assert.equal(visibilityListeners(s).length, 0);
    await startPlayback(s);
    await s.player.destroy();
    assert.equal(visibilityListeners(s).length, 0);
});

test('a failed startup removes the visibility listener', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET }));
    await settle();
    assert.equal(visibilityListeners(s).length, 1);
    s.m.rejectPrepare({ name: 'PLAYER_ERROR_NOT_SUPPORTED_FILE' });
    await p;
    assert.equal(visibilityListeners(s).length, 0);
});

test('stop while suspended closes the player and the next play starts clean', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    setHidden(s, true);
    await settle();
    await s.player.stop();
    s.ctx.document.hidden = false;
    await startPlayback(s);
    setHidden(s, false);
    await settle();
    assert.equal(count(s.m, 'restore'), 0);
    assert.deepEqual(s.m.illegal, []);
});

function statsMap(result) {
    assert.equal(result.categories.length, 1);
    assert.equal(result.categories[0].type, 'mediainfo');
    const out = {};
    result.categories[0].stats.forEach((st) => {
        assert.equal(typeof st.label, 'string');
        assert.equal(typeof st.value, 'string');
        out[st.label] = st.value;
    });
    return out;
}

test('getStats reports unavailable for dropped frames', async (t) => {
    const s = await setup(t, { userAgent: MODERN_UA });
    await s.player.getDeviceProfile({});
    s.m.setDuration(5400000);
    s.m.setCurrentTime(65000);
    await startPlayback(s, {
        url: 'http://host/videos/1/stream.mkv?api_key=SECRET',
        playMethod: 'Transcode',
        transcodingOffsetTicks: 600000000
    });
    s.m.fire('onbufferingstart');
    const stats = statsMap(await s.player.getStats());
    assert.equal(stats['Dropped frames'], 'unavailable');
    assert.equal(stats.Engine, 'Samsung AVPlay');
    assert.equal(stats.Preset, s.ctx.JellyfinTizen.settings.resolvePreset('automatic', MODERN_UA));
    assert.equal(stats['Play method'], 'Transcode');
    assert.equal(stats.Position, '0:02:05');
    assert.equal(stats.Duration, '1:30:00');
    assert.equal(stats.Buffering, 'yes');
    assert.equal(stats['Startup retries'], '0');
    assert.equal(stats['Last error'], 'none');
    s.m.fire('onbufferingcomplete');
    assert.equal(statsMap(await s.player.getStats()).Buffering, 'no');
    assert.equal(JSON.stringify(await s.player.getStats()).indexOf('SECRET'), -1);
    assert.equal(JSON.stringify(await s.player.getStats()).indexOf('http'), -1);
});

test('getStats never fabricates what the player does not know', async (t) => {
    const s = await setup(t);
    assert.deepEqual(JSON.parse(JSON.stringify(await s.player.getStats())), { categories: [] });
    s.m.setDuration(0);
    await startPlayback(s, { playMethod: undefined });
    const stats = statsMap(await s.player.getStats());
    assert.equal(stats.Preset, 'unavailable');
    assert.equal(stats['Play method'], 'unavailable');
    assert.equal(stats.Duration, 'unavailable');
    await s.player.stop();
    assert.deepEqual(JSON.parse(JSON.stringify(await s.player.getStats())), { categories: [] });
});

test('getStats counts startup retries of one item and keeps the last error', async (t) => {
    const s = await setup(t);
    const item = { Id: 'item1' };
    const p = outcome(s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay', item: item }));
    await settle();
    s.m.rejectPrepare({ name: 'PLAYER_ERROR_NOT_SUPPORTED_FILE' });
    await p;
    await startPlayback(s, { playMethod: 'Transcode', item: item });
    let stats = statsMap(await s.player.getStats());
    assert.equal(stats['Startup retries'], '1');
    assert.equal(stats['Last error'], 'MEDIA_NOT_SUPPORTED');
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    stats = statsMap(await s.player.getStats());
    assert.equal(stats['Last error'], 'NETWORK_ERROR');
    await s.player.stop();
    await startPlayback(s, { item: { Id: 'item2' } });
    stats = statsMap(await s.player.getStats());
    assert.equal(stats['Startup retries'], '0');
    assert.equal(stats['Last error'], 'none');
});

function nativeThrows(s, name, errName) {
    s.m.api[name] = function () {
        const err = new Error(name + ' refused');
        err.name = errName || 'InvalidStateError';
        throw err;
    };
}

test('a failed restore fires one error so playbackManager can recover', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    setHidden(s, true);
    await settle();
    nativeThrows(s, 'restore');
    setHidden(s, false);
    await settle();
    const errors = fired(s, 'error');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].args[0].type, 'MEDIA_DECODE_ERROR');
    setHidden(s, true);
    await settle();
    setHidden(s, false);
    await settle();
    assert.equal(fired(s, 'error').length, 1);
});

test('an error while suspended closes AVPlay and the visible page makes no native restore', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    setHidden(s, true);
    await settle();
    assert.equal(count(s.m, 'suspend'), 1);
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    t.mock.timers.tick(0);
    await settle();
    assert.equal(count(s.m, 'close'), 1);
    assert.equal(s.player._suspended, false);
    setHidden(s, false);
    await settle();
    assert.equal(count(s.m, 'restore'), 0);
    assert.equal(fired(s, 'error').length, 1);
});

test('an error while paused for hiding does not resume the closed AVPlay on visible', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    nativeThrows(s, 'suspend');
    setHidden(s, true);
    await settle();
    assert.equal(count(s.m, 'pause'), 1);
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    t.mock.timers.tick(0);
    await settle();
    const plays = count(s.m, 'play');
    setHidden(s, false);
    await settle();
    assert.equal(count(s.m, 'play'), plays);
    const errors = s.ctx.JellyfinTizen.diagnostics.errors().map((e) => e.event);
    assert.equal(errors.indexOf('unpause failed'), -1);
});

test('after the close on error, hiding and showing the page touch neither AVPlay nor the pause state', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    t.mock.timers.tick(0);
    await settle();
    const calls = s.m.calls.length;
    setHidden(s, true);
    await settle();
    setHidden(s, false);
    await settle();
    assert.equal(s.m.calls.length, calls);
    assert.equal(fired(s, 'pause').length, 0);
    assert.equal(fired(s, 'unpause').length, 0);
    const errors = s.ctx.JellyfinTizen.diagnostics.errors().map((e) => e.event);
    assert.equal(errors.filter((e) => /^(suspend|pause|unpause|restore) failed$/.test(e)).length, 0);
});

test('a failed restore closes AVPlay on the next tick', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    setHidden(s, true);
    await settle();
    nativeThrows(s, 'restore');
    setHidden(s, false);
    await settle();
    assert.equal(fired(s, 'error').length, 1);
    t.mock.timers.tick(0);
    await settle();
    assert.equal(count(s.m, 'close'), 1);
    assert.equal(avplayObjects(s).length, 0);
    await s.player.destroy();
    assert.equal(count(s.m, 'close'), 1);
});

test('a play after a stop opens AVPlay exactly 500 ms after the native close', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    await s.player.stop();
    s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay' }).then(null, () => {});
    await settle();
    assert.equal(count(s.m, 'open'), 1);
    t.mock.timers.tick(499);
    await settle();
    assert.equal(count(s.m, 'open'), 1);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(count(s.m, 'open'), 2);
    assert.deepEqual(s.m.illegal, []);
});

test('a play after a stop during prepare opens AVPlay exactly 1500 ms after the native close', async (t) => {
    const s = await setup(t);
    s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay' }).then(null, () => {});
    await settle();
    await s.player.stop();
    s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay' }).then(null, () => {});
    await settle();
    t.mock.timers.tick(1499);
    await settle();
    assert.equal(count(s.m, 'open'), 1);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(count(s.m, 'open'), 2);
    assert.deepEqual(s.m.illegal, []);
});

test('a restore dropped by stop fires no error', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    setHidden(s, true);
    await settle();
    nativeThrows(s, 'restore');
    setHidden(s, false);
    await s.player.stop();
    await settle();
    assert.equal(fired(s, 'error').length, 0);
});

test('a refused suspend pauses instead and resumes on visible', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    nativeThrows(s, 'suspend');
    setHidden(s, true);
    await settle();
    assert.equal(count(s.m, 'pause'), 1);
    assert.equal(fired(s, 'pause').length, 1);
    setHidden(s, false);
    await settle();
    assert.equal(count(s.m, 'restore'), 0);
    assert.equal(fired(s, 'unpause').length, 1);
    assert.equal(s.player.paused(), false);
    assert.equal(fired(s, 'error').length, 0);
    assert.deepEqual(s.m.illegal, []);
});

test('a refused suspend of a paused video keeps it paused', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    s.player.pause();
    await settle();
    nativeThrows(s, 'suspend');
    setHidden(s, true);
    await settle();
    setHidden(s, false);
    await settle();
    assert.equal(count(s.m, 'pause'), 1);
    assert.equal(fired(s, 'unpause').length, 0);
    assert.equal(s.player.paused(), true);
});

test('visible before a refused suspend settles neither restores nor pauses', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    nativeThrows(s, 'suspend');
    setHidden(s, true);
    setHidden(s, false);
    await settle();
    assert.equal(count(s.m, 'restore'), 0);
    assert.equal(count(s.m, 'pause'), 0);
    assert.equal(fired(s, 'error').length, 0);
});

test('hidden during startup suspends right after the first frame', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay' }));
    await settle();
    setHidden(s, true);
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 0);
    assert.deepEqual(await p, { ok: true });
    await settle();
    assert.equal(count(s.m, 'suspend'), 1);
    setHidden(s, false);
    await settle();
    assert.equal(count(s.m, 'restore'), 1);
    assert.deepEqual(s.m.illegal, []);
});

test('hidden during startup pauses after the first frame when suspend is missing', async (t) => {
    const s = await setup(t, { mock: { omit: ['suspend', 'restore'] } });
    const p = outcome(s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay' }));
    await settle();
    setHidden(s, true);
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 0);
    assert.deepEqual(await p, { ok: true });
    await settle();
    assert.equal(count(s.m, 'pause'), 1);
    setHidden(s, false);
    await settle();
    assert.equal(fired(s, 'unpause').length, 1);
});

test('a subtitle selected while paused is drawn when it loads', async (t) => {
    const s = await setup(t);
    await startWithSubtitles(t, s);
    playtime(t, s, 2000);
    s.player.pause();
    await settle();
    s.player.setSubtitleStreamIndex(4);
    s.xhr[0].respond(200, trackEvents([CUE_1_3]));
    assert.equal(overlayText(s), 'hello');
});

test('a seek redraws the overlay at the target, also while paused', async (t) => {
    const s = await setup(t);
    await startWithSubtitles(t, s);
    s.player.setSubtitleStreamIndex(4);
    s.xhr[0].respond(200, trackEvents([CUE_1_3, { StartPositionTicks: 50000000, EndPositionTicks: 60000000, Text: 'five' }]));
    playtime(t, s, 2000);
    assert.equal(overlayText(s), 'hello');
    s.player.pause();
    await settle();
    s.player.currentTime(5500);
    // The old cue must not stay up while the seek is in flight, even if a stale playtime arrives.
    assert.equal(overlayText(s), 'five');
    t.mock.timers.tick(250);
    s.m.fire('oncurrentplaytime', 2000);
    assert.equal(overlayText(s), 'five');
    s.m.resolveSeek();
    await settle();
    assert.equal(overlayText(s), 'five');
});

test('a failing overlay never keeps play from settling', async (t) => {
    const s = await setup(t);
    s.ctx.JellyfinTizen.SubtitleOverlay = function () { throw new Error('no dom'); };
    const p = outcome(s.player.play({
        url: URL_SECRET, playMethod: 'DirectPlay', item: SUB_ITEM,
        mediaSource: subtitleSource({ DefaultSubtitleStreamIndex: 4 })
    }));
    await settle();
    s.m.resolvePrepare();
    await settle();
    assert.doesNotThrow(() => s.m.fire('oncurrentplaytime', 0));
    assert.deepEqual(await p, { ok: true });
    assert.equal(fired(s, 'playing').length, 1);
    assert.equal(s.xhr.length, 0);
});

test('selecting a different subtitle track resets the offset, the same track keeps it', async (t) => {
    const s = await setup(t);
    await startWithSubtitles(t, s);
    s.player.setSubtitleStreamIndex(4);
    s.player.setSubtitleOffset(2);
    s.player.enableShowingSubtitleOffset();
    s.player.setSubtitleStreamIndex(4);
    assert.equal(s.player.getSubtitleOffset(), 2);
    s.player.setSubtitleStreamIndex(6);
    assert.equal(s.player.getSubtitleOffset(), 0);
    assert.equal(s.player.isShowingSubtitleOffsetEnabled(), false);
    s.player.setSubtitleOffset(1);
    s.player.setSubtitleStreamIndex(-1);
    s.player.setSubtitleStreamIndex(6);
    assert.equal(s.player.getSubtitleOffset(), 0);
});

test('getStats reports position unavailable until the first frame', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay' }));
    await settle();
    assert.equal(statsMap(await s.player.getStats()).Position, 'unavailable');
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 0);
    await p;
    assert.equal(statsMap(await s.player.getStats()).Position, '0:00:00');
});

test('getStats names its category so playerstats prints a header', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    const result = await s.player.getStats();
    assert.equal(result.categories[0].name, 'AVPlay');
});

test('hide, show and hide again while a suspend waits behind a seek leaves the player suspended', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    s.player.currentTime(30000);
    await settle();
    setHidden(s, true);
    setHidden(s, false);
    setHidden(s, true);
    await settle();
    s.m.resolveSeek();
    await settle();
    assert.equal(count(s.m, 'suspend'), 2);
    assert.equal(count(s.m, 'restore'), 0);
    setHidden(s, false);
    await settle();
    assert.equal(count(s.m, 'restore'), 1);
    assert.deepEqual(names(s.m).slice(-3), ['suspend', 'suspend', 'restore']);
    assert.deepEqual(s.m.illegal, []);
});

function withDefaultAudio(index) {
    return Object.assign({}, MKV_SOURCE, { DefaultAudioStreamIndex: index });
}

test('direct play selects the default audio stream on the first frame', async (t) => {
    const s = await setup(t, { userAgent: MODERN_UA });
    await s.player.getDeviceProfile({});
    s.m.setTrackInfo(MKV_NATIVE);
    await startPlayback(s, { mediaSource: withDefaultAudio(3) });
    await settle();
    assert.deepEqual(selectTrackCalls(s.m), [['AUDIO', 2]]);
    assert.equal(fired(s, 'error').length, 0);
    assert.deepEqual(s.m.illegal, []);
});

test('a default audio stream that is already playing is not selected again', async (t) => {
    const s = await setup(t, { userAgent: MODERN_UA });
    await s.player.getDeviceProfile({});
    s.m.setTrackInfo(MKV_NATIVE);
    await startPlayback(s, { mediaSource: withDefaultAudio(2) });
    await settle();
    assert.deepEqual(selectTrackCalls(s.m), []);
    assert.equal(fired(s, 'error').length, 0);
});

test('a default audio stream the native player reports as current is not selected again', async (t) => {
    const r = await setup(t, { userAgent: MODERN_UA });
    await r.player.getDeviceProfile({});
    r.m.setTrackInfo(MKV_NATIVE);
    r.m.setStreamInfo([{ index: 0, type: 'VIDEO' }, { index: 2, type: 'AUDIO' }]);
    await startPlayback(r, { mediaSource: withDefaultAudio(3) });
    await settle();
    assert.deepEqual(selectTrackCalls(r.m), []);
    assert.equal(fired(r, 'error').length, 0);
});

test('an unmapped default audio stream other than the first playable one restarts on the server', async (t) => {
    const s = await setup(t, { userAgent: MODERN_UA });
    await s.player.getDeviceProfile({});
    s.m.setTrackInfo(MKV_NATIVE.slice(0, 2));
    await startPlayback(s, { mediaSource: withDefaultAudio(3) });
    await settle();
    const errors = fired(s, 'error');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].args[0].type, 'MEDIA_NOT_SUPPORTED');
    assert.deepEqual(selectTrackCalls(s.m), []);
});

test('an unmapped default audio stream that is the first playable one plays as is', async (t) => {
    const r = await setup(t, { userAgent: MODERN_UA });
    await r.player.getDeviceProfile({});
    r.m.setTrackInfo(MKV_NATIVE.slice(0, 2));
    await startPlayback(r, { mediaSource: withDefaultAudio(2) });
    await settle();
    assert.equal(fired(r, 'error').length, 0);
});

test('a transcode never applies the default audio stream itself', async (t) => {
    const s = await setup(t, { userAgent: MODERN_UA });
    await s.player.getDeviceProfile({});
    s.m.setTrackInfo(MKV_NATIVE);
    await startPlayback(s, {
        url: 'http://10.0.0.5:8096/videos/abc/master.m3u8?api_key=SECRET',
        playMethod: 'Transcode',
        mediaSource: withDefaultAudio(3)
    });
    await settle();
    assert.deepEqual(selectTrackCalls(s.m), []);
    assert.equal(fired(s, 'error').length, 0);
});

function leaveListeners(s, type) {
    return s.ctx.document.listeners.filter((l) => l.type === (type || 'viewbeforehide'));
}

function leavePage(s, type) {
    leaveListeners(s, type).slice().forEach((l) => l.fn({}));
}

test('leaving during a resumed startup keeps the resume position for the stop report', async (t) => {
    const s = await setup(t);
    recordStops(s);
    const p = outcome(s.player.play({ url: URL_SECRET, item: ITEM, playerStartPositionTicks: START_TICKS }));
    await settle();
    leavePage(s);
    await p;
    t.mock.timers.tick(0);
    await settle();
    assert.equal(fired(s, 'stopped').length, 1);
    assert.equal(s.player.currentTime(), 5000);
});

test('leaving during startup hides the loading indicator', async (t) => {
    const s = await setup(t);
    recordStops(s);
    const p = outcome(s.player.play({ url: URL_SECRET, fullscreen: true, item: ITEM }));
    await settle();
    const before = s.deps.loadingHidden;
    leavePage(s);
    await p;
    assert.equal(s.deps.loadingHidden, before + 1);
});

test('a new view shown during startup counts as leaving, for React pages that fire no viewbeforehide', async (t) => {
    const s = await setup(t);
    const stops = recordStops(s);
    const p = outcome(s.player.play({ url: URL_SECRET, item: ITEM }));
    await settle();
    leavePage(s, 'viewshow');
    assert.deepEqual(await p, { ok: true });
    t.mock.timers.tick(0);
    await settle();
    assert.deepEqual(stops, [s.player]);
    assert.equal(leaveListeners(s, 'viewshow').length, 0);
});

function recordStops(s) {
    const stops = [];
    s.deps.playbackManager.stop = function (player) { stops.push(player); return player.stop(); };
    return stops;
}

test('leaving the page during startup closes AVPlay, resolves play, then stops through playbackManager', async (t) => {
    const s = await setup(t);
    const stops = recordStops(s);
    const p = outcome(s.player.play({ url: URL_SECRET, fullscreen: true, item: ITEM }));
    await settle();
    assert.equal(leaveListeners(s).length, 1);
    leavePage(s);
    assert.deepEqual(await p, { ok: true });
    await settle();
    assert.equal(count(s.m, 'close'), 1);
    assert.equal(leaveListeners(s).length, 0);
    // playbackManager finishes its start handling first, so its stop report follows the start.
    assert.equal(stops.length, 0);
    t.mock.timers.tick(0);
    await settle();
    assert.deepEqual(stops, [s.player]);
    assert.equal(fired(s, 'stopped').length, 1);
    assert.equal(fired(s, 'playing').length, 0);
    // The stop finds the session already closed and starts nothing native.
    assert.equal(count(s.m, 'close'), 1);
    assert.equal(count(s.m, 'play'), 0);
    assert.equal(s.deps.osdShown, 0);
    assert.equal(s.ctx.document.documentElement.classList.contains('avplay-active'), false);
    s.m.fire('oncurrentplaytime', 40);
    assert.equal(fired(s, 'playing').length, 0);
    assert.deepEqual(s.m.illegal, []);
});

test('a stop between the leave and the delayed stop fires stopped once', async (t) => {
    const s = await setup(t);
    const stops = recordStops(s);
    const p = outcome(s.player.play({ url: URL_SECRET, item: ITEM }));
    await settle();
    leavePage(s);
    leavePage(s);
    await p;
    await s.player.stop();
    t.mock.timers.tick(0);
    await settle();
    assert.equal(stops.length, 0);
    assert.equal(fired(s, 'stopped').length, 1);
    assert.equal(count(s.m, 'close'), 1);
    assert.deepEqual(s.m.illegal, []);
});

test('a late prepare success after the leave starts nothing', async (t) => {
    const s = await setup(t);
    recordStops(s);
    const p = outcome(s.player.play({ url: URL_SECRET, item: ITEM, playerStartPositionTicks: START_TICKS }));
    await settle();
    leavePage(s);
    s.m.resolvePrepare();
    await p;
    t.mock.timers.tick(0);
    await settle();
    assert.equal(count(s.m, 'play'), 0);
    assert.deepEqual(seekTargets(s.m), []);
    assert.deepEqual(s.m.illegal, []);
});

test('a stopped playback leaves no page-leave listener', async (t) => {
    const s = await setup(t);
    await startPlayback(s, { item: ITEM });
    await s.player.stop();
    assert.equal(leaveListeners(s).length, 0);
    const p = outcome(s.player.play({ url: URL_SECRET, item: ITEM }));
    await settle();
    await s.player.stop();
    await p;
    assert.equal(leaveListeners(s).length, 0);
});

test('the first frame removes the page-leave listener before the OSD opens', async (t) => {
    const s = await setup(t);
    const stops = recordStops(s);
    let listenersAtOsd = -1;
    s.deps.appRouter.showVideoOsd = function () {
        listenersAtOsd = leaveListeners(s).length;
        return Promise.resolve();
    };
    await startPlayback(s, { fullscreen: true, item: ITEM });
    assert.equal(listenersAtOsd, 0);
    leavePage(s);
    t.mock.timers.tick(0);
    await settle();
    assert.equal(stops.length, 0);
    assert.equal(fired(s, 'stopped').length, 0);
});

test('a failed startup removes the page-leave listener', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET, item: ITEM }));
    await settle();
    s.m.rejectPrepare({ name: 'PLAYER_ERROR_NOT_SUPPORTED_FILE' });
    await p;
    assert.equal(leaveListeners(s).length, 0);
});

test('a play started before the delayed stop runs keeps playing', async (t) => {
    const s = await setup(t);
    const stops = recordStops(s);
    const p = outcome(s.player.play({ url: URL_SECRET, item: ITEM }));
    await settle();
    leavePage(s);
    await p;
    s.player.play({ url: URL_SECRET, item: OTHER }).then(null, () => {});
    t.mock.timers.tick(0);
    await settle();
    assert.equal(stops.length, 0);
    assert.equal(leaveListeners(s).length, 1);
});

// Reaches PLAYING with play() issued and the first-frame timers armed.
async function reachPlaying(s, options) {
    const p = outcome(s.player.play(Object.assign({ url: URL_SECRET, item: ITEM }, options || {})));
    await settle();
    s.m.resolvePrepare();
    await settle();
    assert.equal(count(s.m, 'play'), 1);
    // Wrapped, so the caller's await does not wait for play() to settle.
    return [p];
}

async function pollTo(t, s, ms) {
    s.m.setCurrentTime(ms);
    t.mock.timers.tick(500);
    await settle();
}

test('PLAYING without oncurrentplaytime starts once native time rises on two polls', async (t) => {
    const s = await setup(t);
    const [p] = await reachPlaying(s, { fullscreen: true });
    await pollTo(t, s, 0);
    await pollTo(t, s, 400);
    assert.equal(fired(s, 'playing').length, 0);
    await pollTo(t, s, 900);
    assert.deepEqual(await p, { ok: true });
    assert.equal(fired(s, 'playing').length, 1);
    assert.equal(s.deps.osdShown, 1);
    assert.equal(s.player.currentTime(), 900);
    assert.deepEqual(s.m.illegal, []);
});

test('PLAYING with stalled native time is not reported as playing and times out', async (t) => {
    const s = await setup(t);
    const [p] = await reachPlaying(s);
    s.m.setCurrentTime(1200);
    t.mock.timers.tick(20000);
    assert.deepEqual(await p, { ok: false, name: 'TimeoutError' });
    assert.equal(fired(s, 'playing').length, 0);
});

test('one native time jump followed by a stall does not count as playback', async (t) => {
    const s = await setup(t);
    const [p] = await reachPlaying(s);
    await pollTo(t, s, 0);
    await pollTo(t, s, 500);
    await pollTo(t, s, 500);
    await pollTo(t, s, 500);
    assert.equal(fired(s, 'playing').length, 0);
    t.mock.timers.tick(20000);
    assert.deepEqual(await p, { ok: false, name: 'TimeoutError' });
});

test('buffering after play restarts the idle timer, and the 60 s limit still ends the startup', async (t) => {
    const s = await setup(t);
    const [p] = await reachPlaying(s);
    let settled = false;
    p.then(() => { settled = true; });
    for (let i = 0; i < 3; i++) {
        t.mock.timers.tick(15000);
        s.m.fire('onbufferingprogress', 20 * (i + 1));
        await settle();
    }
    assert.equal(settled, false);
    t.mock.timers.tick(15000);
    assert.deepEqual(await p, { ok: false, name: 'TimeoutError' });
});

test('buffering during prepareAsync restarts the prepare idle timer', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET, item: ITEM }));
    let settled = false;
    p.then(() => { settled = true; });
    await settle();
    t.mock.timers.tick(15000);
    s.m.fire('onbufferingstart');
    t.mock.timers.tick(15000);
    await settle();
    assert.equal(settled, false);
    assert.equal(count(s.m, 'close'), 0);
    t.mock.timers.tick(6000);
    assert.deepEqual(await p, { ok: false, name: 'TimeoutError' });
});

test('steady buffering cannot hold prepareAsync past the 60 s limit', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET, item: ITEM }));
    await settle();
    for (let i = 0; i < 4; i++) {
        t.mock.timers.tick(15000);
        s.m.fire('onbufferingprogress', 10);
    }
    assert.deepEqual(await p, { ok: false, name: 'TimeoutError' });
});

test('after the start the poll drives timeupdate when oncurrentplaytime stays silent', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    t.mock.timers.tick(300);
    const before = fired(s, 'timeupdate').length;
    await pollTo(t, s, 1000);
    await pollTo(t, s, 1500);
    assert.ok(fired(s, 'timeupdate').length > before);
    assert.equal(s.player.currentTime(), 1500);
});

const TRANSCODE_URL = 'http://10.0.0.5:8096/videos/abc/main.m3u8?VideoCodec=h264' +
    '&TranscodeReasons=VideoCodecNotSupported%2CVideoRangeTypeNotSupported&api_key=SECRET&PlaySessionId=PSID';
const REMUX_URL = 'http://10.0.0.5:8096/videos/abc/main.m3u8?VideoCodec=hevc' +
    '&TranscodeReasons=ContainerNotSupported&api_key=SECRET&PlaySessionId=PSID';

test('a retry after a transcode timed out fails at once without opening AVPlay, then falls back', async (t) => {
    const s = await setup(t);
    const [p] = await reachPlaying(s, { url: TRANSCODE_URL, playMethod: 'Transcode', fullscreen: true });
    t.mock.timers.tick(20000);
    assert.deepEqual(await p, { ok: false, name: 'TimeoutError' });
    const hiddenBefore = s.deps.loadingHidden;
    const retry = await outcome(s.player.play({
        url: TRANSCODE_URL + '&AllowVideoStreamCopy=false', item: ITEM, playMethod: 'Transcode', fullscreen: true
    }));
    assert.deepEqual(retry, { ok: false, name: 'TimeoutError' });
    assert.equal(count(s.m, 'open'), 1);
    assert.equal(s.deps.loadingHidden, hiddenBefore + 1);
    const again = await outcome(s.player.play({ url: URL_SECRET, item: ITEM, playMethod: 'Transcode', fullscreen: true }));
    assert.equal(again.ok, false);
    assert.equal(count(s.m, 'open'), 1);
    await s.player.destroy();
    t.mock.timers.tick(0);
    await settle();
    assert.equal(s.deps.playbackManager.plays.length, 1);
    const errors = s.ctx.JellyfinTizen.diagnostics.errors().map((e) => e.event);
    assert.ok(errors.indexOf('retry skipped') >= 0);
});

test('a retry after a timed-out transcode that copied the video still opens AVPlay', async (t) => {
    const s = await setup(t);
    const [p] = await reachPlaying(s, { url: REMUX_URL, playMethod: 'Transcode' });
    t.mock.timers.tick(20000);
    await p;
    s.player.play({ url: REMUX_URL + '&AllowVideoStreamCopy=false', item: ITEM, playMethod: 'Transcode' }).then(null, () => {});
    await settle();
    await passCloseWait(s, 1);
    assert.equal(count(s.m, 'open'), 2);
});

test('polling does not count time that moves while the device reports buffering', async (t) => {
    const s = await setup(t);
    const [p] = await reachPlaying(s);
    s.m.fire('onbufferingstart');
    await pollTo(t, s, 0);
    await pollTo(t, s, 500);
    await pollTo(t, s, 1000);
    await pollTo(t, s, 1500);
    assert.equal(fired(s, 'playing').length, 0);
    s.m.fire('onbufferingcomplete');
    await pollTo(t, s, 2000);
    await pollTo(t, s, 2500);
    assert.deepEqual(await p, { ok: true });
});

test('polling does not count a creep of a few milliseconds', async (t) => {
    const s = await setup(t);
    const [p] = await reachPlaying(s);
    let settled = false;
    p.then(() => { settled = true; });
    for (let i = 0; i < 6; i++) {
        await pollTo(t, s, i * 20);
    }
    assert.equal(settled, false);
    assert.equal(fired(s, 'playing').length, 0);
});

test('a start found by polling raises one error when the time then freezes for 20 s', async (t) => {
    const s = await setup(t);
    const [p] = await reachPlaying(s);
    await pollTo(t, s, 0);
    await pollTo(t, s, 500);
    await pollTo(t, s, 1000);
    assert.deepEqual(await p, { ok: true });
    for (let i = 0; i < 39; i++) {
        await pollTo(t, s, 1000);
    }
    assert.equal(fired(s, 'error').length, 0);
    await pollTo(t, s, 1000);
    assert.equal(fired(s, 'error').length, 1);
    assert.equal(fired(s, 'error')[0].args[0].type, 'MEDIA_DECODE_ERROR');
    for (let i = 0; i < 45; i++) {
        await pollTo(t, s, 1000);
    }
    assert.equal(fired(s, 'error').length, 1);
});

test('a stall found by polling closes AVPlay on the next tick and stops the poll', async (t) => {
    const s = await setup(t);
    const [p] = await reachPlaying(s);
    await pollTo(t, s, 0);
    await pollTo(t, s, 500);
    await pollTo(t, s, 1000);
    assert.deepEqual(await p, { ok: true });
    for (let i = 0; i < 40; i++) {
        await pollTo(t, s, 1000);
    }
    assert.equal(fired(s, 'error').length, 1);
    t.mock.timers.tick(0);
    await settle();
    assert.equal(count(s.m, 'close'), 1);
    assert.equal(avplayObjects(s).length, 0);
    assert.equal(s.player._pollTimer, null);
    let reads = 0;
    const real = s.m.api.getCurrentTime;
    s.m.api.getCurrentTime = function () { reads++; return real.apply(this, arguments); };
    t.mock.timers.tick(5000);
    await settle();
    assert.equal(reads, 0);
    await s.player.destroy();
    assert.equal(count(s.m, 'close'), 1);
    assert.deepEqual(s.m.illegal, []);
});

test('a paused playback found by polling is not a stall', async (t) => {
    const s = await setup(t);
    const [p] = await reachPlaying(s);
    await pollTo(t, s, 0);
    await pollTo(t, s, 500);
    await pollTo(t, s, 1000);
    await p;
    s.player.pause();
    await settle();
    for (let i = 0; i < 50; i++) {
        await pollTo(t, s, 1000);
    }
    assert.equal(fired(s, 'error').length, 0);
});

test('with oncurrentplaytime alive the poll adds no timeupdate of its own', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    let before = 0;
    for (let i = 1; i <= 6; i++) {
        t.mock.timers.tick(300);
        before = fired(s, 'timeupdate').length;
        s.m.setCurrentTime(i * 500);
        s.m.fire('oncurrentplaytime', i * 500);
        const afterCallback = fired(s, 'timeupdate').length;
        t.mock.timers.tick(200);
        await settle();
        assert.equal(fired(s, 'timeupdate').length, afterCallback, 'poll fired a timeupdate at step ' + i);
        assert.ok(afterCallback >= before);
    }
});

test('the probe reports a prepare failure and releases the native player', async (t) => {
    const s = await setup(t, { debug: true });
    const run = s.ctx.JellyfinTizen.diagnostics.probe({ url: URL_SECRET, seconds: 5 });
    await settle();
    s.m.rejectPrepare({ name: 'PLAYER_ERROR_NOT_SUPPORTED_FILE' });
    for (let i = 0; i < 5; i++) {
        t.mock.timers.tick(1000);
        await settle();
    }
    const result = await run;
    assert.equal(result.prepared, false);
    assert.equal(result.error, 'PLAYER_ERROR_NOT_SUPPORTED_FILE');
    assert.equal(count(s.m, 'close'), 1);
    const errors = s.ctx.JellyfinTizen.diagnostics.errors().map((e) => e.event);
    assert.ok(errors.indexOf('probe failed') >= 0);
    assert.equal(s.ctx.JellyfinTizen.diagnostics.timelineText().indexOf('SECRET'), -1);
});

test('a probe whose prepare outlasts it reports NotPreparedInTime', async (t) => {
    const s = await setup(t, { debug: true });
    const run = s.ctx.JellyfinTizen.diagnostics.probe({ url: URL_SECRET, seconds: 5 });
    for (let i = 0; i < 5; i++) {
        await settle();
        t.mock.timers.tick(1000);
    }
    const result = await run;
    assert.equal(result.prepared, false);
    assert.equal(result.error, 'NotPreparedInTime');
});

test('a real play during a probe keeps its session; the probe ends without closing it', async (t) => {
    const s = await setup(t, { debug: true });
    const run = s.ctx.JellyfinTizen.diagnostics.probe({ url: URL_SECRET, seconds: 5 });
    await settle();
    const p = outcome(s.player.play({ url: URL_SECRET, item: ITEM }));
    await settle();
    // The play closes the probe's stream, whose prepare was running, then opens.
    await passCloseWait(s, 1);
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 10);
    assert.deepEqual(await p, { ok: true });
    const closes = count(s.m, 'close');
    t.mock.timers.tick(1000);
    await settle();
    await run;
    assert.equal(count(s.m, 'close'), closes);
    assert.equal(s.m.api.getState(), 'PLAYING');
    assert.equal(s.ctx.document.documentElement.classList.contains('avplay-active'), true);
});

test('the probe without a URL and without a previous playback is refused; a second probe is refused', async (t) => {
    const s = await setup(t, { debug: true });
    const d = s.ctx.JellyfinTizen.diagnostics;
    assert.deepEqual(await outcome(d.probe()), { ok: false, name: 'NotFoundError' });
    const first = d.probe({ url: URL_SECRET, seconds: 5 });
    assert.deepEqual(await outcome(d.probe({ url: URL_SECRET })), { ok: false, name: 'InvalidStateError' });
    for (let i = 0; i < 5; i++) {
        await settle();
        t.mock.timers.tick(1000);
    }
    await first;
});

test('a throwing snapshot provider is reported, not thrown', async (t) => {
    const s = await setup(t);
    const d = s.ctx.JellyfinTizen.diagnostics;
    d.setProvider(function () { const e = new Error('x'); e.name = 'BoomError'; throw e; });
    assert.equal(d.snapshot().providerError, 'BoomError');
});

test('a retry after a DirectPlay timeout still opens AVPlay with the new stream', async (t) => {
    const s = await setup(t);
    const [p] = await reachPlaying(s, { playMethod: 'DirectPlay' });
    t.mock.timers.tick(20000);
    await p;
    s.player.play({ url: URL_SECRET, item: ITEM, playMethod: 'Transcode' }).then(null, () => {});
    await settle();
    await passCloseWait(s, 1);
    assert.equal(count(s.m, 'open'), 2);
});

test('a retry after a transcode error other than a timeout still opens AVPlay', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET, item: ITEM, playMethod: 'Transcode' }));
    await settle();
    s.m.rejectPrepare({ name: 'PLAYER_ERROR_CONNECTION_FAILED' });
    await p;
    s.player.play({ url: URL_SECRET, item: ITEM, playMethod: 'Transcode' }).then(null, () => {});
    await settle();
    await passCloseWait(s, 1);
    assert.equal(count(s.m, 'open'), 2);
});

test('diagnostics keep the failed startup with the native state, redacted', async (t) => {
    const s = await setup(t);
    await s.player.getDeviceProfile({});
    const [p] = await reachPlaying(s, { playMethod: 'Transcode' });
    s.m.fire('onbufferingstart');
    t.mock.timers.tick(20000);
    await p;
    const d = s.ctx.JellyfinTizen.diagnostics;
    const snap = d.snapshot();
    assert.equal(snap.phase, 'failed');
    assert.equal(snap.prepareCompleted, true);
    assert.equal(snap.playCalled, true);
    assert.equal(snap.firstFrame, false);
    assert.equal(snap.lastError, 'TimeoutError');
    assert.equal(snap.lastCallback, 'onbufferingstart');
    assert.equal(snap.configuredEngine, 'avplay');
    assert.equal(snap.effectiveEngine, 'avplay');
    assert.equal(snap.stream.playMethod, 'Transcode');
    const failure = d.errors().filter((e) => e.event === 'startup failed')[0];
    assert.equal(failure.data.nativeState, 'PLAYING');
    assert.equal(failure.data.error, 'TimeoutError');
    const text = d.timelineText();
    ['device profile', 'opening', 'preparing', 'play called', 'waiting for first frame', 'onbufferingstart', 'startup failed']
        .forEach((event) => assert.ok(text.indexOf(event) >= 0, event));
    const all = JSON.stringify([snap, d.timeline(), d.errors()]) + text;
    assert.equal(all.indexOf('SECRET'), -1);
    assert.equal(all.indexOf('PSID'), -1);
    d.clear();
    assert.equal(d.timeline().length, 0);
    assert.equal(d.errors().length, 0);
});

test('the diagnostics timeline is bounded', async (t) => {
    const s = await setup(t);
    const d = s.ctx.JellyfinTizen.diagnostics;
    for (let i = 0; i < 500; i++) {
        d.mark('x' + i);
        d.error('e' + i);
    }
    assert.equal(d.timeline().length, 200);
    assert.equal(d.errors().length, 30);
    assert.equal(d.timeline()[0].event, 'x400');
    assert.equal(d.errors()[29].event, 'e499');
});

test('the probe refuses without debug', async (t) => {
    const s = await setup(t);
    const d = s.ctx.JellyfinTizen.diagnostics;
    assert.deepEqual(await outcome(d.probe({ url: URL_SECRET })), { ok: false, name: 'NotAllowedError' });
    assert.equal(count(s.m, 'open'), 0);
});

test('the probe refuses while a playback runs', async (t) => {
    const r = await setup(t, { debug: true });
    await startPlayback(r);
    const busy = await outcome(r.ctx.JellyfinTizen.diagnostics.probe());
    assert.deepEqual(busy, { ok: false, name: 'InvalidStateError' });
});

test('the probe plays the last stream on its own, then closes AVPlay and restores the page', async (t) => {
    const s = await setup(t, { debug: true });
    await startPlayback(s);
    await s.player.stop();
    await settle();
    const opensBefore = count(s.m, 'open');
    const closesBefore = count(s.m, 'close');
    const run = s.ctx.JellyfinTizen.diagnostics.probe({ seconds: 5 });
    await settle();
    await passCloseWait(s, opensBefore);
    assert.equal(count(s.m, 'open'), opensBefore + 1);
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 100);
    for (let i = 1; i <= 5; i++) {
        s.m.setCurrentTime(i * 1000);
        t.mock.timers.tick(1000);
        await settle();
    }
    const result = await run;
    assert.equal(result.prepared, true);
    assert.equal(result.played, true);
    assert.equal(result.maxTime, 5000);
    assert.equal(result.samples.length, 5);
    assert.equal(result.callbacks.oncurrentplaytime, 1);
    assert.equal(count(s.m, 'close'), closesBefore + 1);
    assert.equal(s.ctx.document.documentElement.classList.contains('avplay-active'), false);
    assert.equal(JSON.stringify(result).indexOf('SECRET'), -1);
    assert.deepEqual(s.m.illegal, []);
});

// player.js looks reveal up at call time, so the wrapper sees every call.
function countReveals(s) {
    const display = s.ctx.JellyfinTizen.avplayDisplay;
    const real = display.reveal;
    const counter = { n: 0 };
    display.reveal = function () {
        counter.n++;
        return real.apply(this, arguments);
    };
    return counter;
}

function revealed(s) {
    return s.ctx.document.documentElement.classList.contains('avplay-active');
}

test('a first playtime at 0 while buffering keeps the page opaque', async (t) => {
    const s = await setup(t);
    const reveals = countReveals(s);
    const [p] = await reachPlaying(s, { fullscreen: true });
    s.m.fire('onbufferingstart');
    s.m.fire('oncurrentplaytime', 0);
    assert.deepEqual(await p, { ok: true });
    assert.equal(fired(s, 'playing').length, 1);
    assert.equal(s.deps.osdShown, 1);
    // Time moving while the device still buffers is no proof of a picture.
    s.m.fire('oncurrentplaytime', 500);
    await settle();
    assert.equal(revealed(s), false);
    assert.equal(reveals.n, 0);
    assert.deepEqual(s.m.illegal, []);
});

test('native time rising after the first frame reveals the page once', async (t) => {
    const s = await setup(t);
    const reveals = countReveals(s);
    await startPlayback(s);
    assert.equal(revealed(s), false);
    s.m.fire('oncurrentplaytime', 50);
    assert.equal(revealed(s), false);
    s.m.fire('oncurrentplaytime', 150);
    assert.equal(revealed(s), true);
    s.m.fire('oncurrentplaytime', 400);
    t.mock.timers.tick(10000);
    await settle();
    assert.equal(reveals.n, 1);
    assert.deepEqual(s.m.illegal, []);
});

test('buffering complete after the first frame reveals the page once', async (t) => {
    const s = await setup(t);
    const reveals = countReveals(s);
    await startPlayback(s);
    assert.equal(revealed(s), false);
    s.m.fire('onbufferingcomplete');
    assert.equal(revealed(s), true);
    s.m.fire('onbufferingcomplete');
    s.m.fire('oncurrentplaytime', 1000);
    t.mock.timers.tick(10000);
    await settle();
    assert.equal(reveals.n, 1);
});

test('a stream whose time never moves is revealed 10 s after the first frame', async (t) => {
    const s = await setup(t);
    const reveals = countReveals(s);
    await startPlayback(s);
    t.mock.timers.tick(9999);
    await settle();
    assert.equal(revealed(s), false);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(revealed(s), true);
    t.mock.timers.tick(10000);
    await settle();
    assert.equal(reveals.n, 1);
});

test('a first frame found by polling reveals the page at once', async (t) => {
    const s = await setup(t);
    const reveals = countReveals(s);
    const [p] = await reachPlaying(s);
    await pollTo(t, s, 0);
    await pollTo(t, s, 400);
    assert.equal(revealed(s), false);
    await pollTo(t, s, 900);
    assert.deepEqual(await p, { ok: true });
    assert.equal(revealed(s), true);
    t.mock.timers.tick(10000);
    await settle();
    assert.equal(reveals.n, 1);
});

test('stop before the reveal never reveals, also not from the backstop', async (t) => {
    const s = await setup(t);
    const reveals = countReveals(s);
    await startPlayback(s);
    await s.player.stop();
    t.mock.timers.tick(10000);
    await settle();
    assert.equal(revealed(s), false);
    assert.equal(reveals.n, 0);
    // A superseded generation's backstop must not reveal the next startup either.
    await startPlayback(s);
    const p = outcome(s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay' }));
    await settle();
    t.mock.timers.tick(10000);
    await settle();
    assert.equal(revealed(s), false);
    assert.equal(reveals.n, 0);
    await s.player.stop();
    await p;
    assert.deepEqual(s.m.illegal, []);
});

// jellyfin-web's pages as viewContainer keeps them: the video page is appended, the details
// page gets .hide later (3 s apart on a UE48JU6050).
function osdPages(s) {
    const details = { id: 'itemDetailPage', classList: fakeClassList() };
    const video = { id: 'videoOsdPage', classList: fakeClassList() };
    const pages = [details];
    s.ctx.document.querySelectorAll = function (selector) {
        return selector === '.mainAnimatedPage' ? pages.slice() : [];
    };
    return {
        addVideo() { pages.push(video); },
        hideDetails() { details.classList.add('hide'); }
    };
}

function pageWaitListeners(s) {
    return s.ctx.document.listeners.filter((l) => l.type === 'viewshow' && l.capture === true);
}

test('a confirmed picture keeps the blocker while the details page is still visible', async (t) => {
    const s = await setup(t);
    const reveals = countReveals(s);
    osdPages(s);
    await startPlayback(s, { fullscreen: true });
    assert.equal(s.deps.osdShown, 1);
    s.m.fire('oncurrentplaytime', 300);
    await settle();
    assert.equal(revealed(s), false);
    assert.equal(reveals.n, 0);
    assert.equal(s.ctx.JellyfinTizen.avplayDisplay.isBlocked(), true);
    await s.player.stop();
});

test('the picture shows on the viewshow that finds the video page the only visible page', async (t) => {
    const s = await setup(t);
    const reveals = countReveals(s);
    const pages = osdPages(s);
    await startPlayback(s, { fullscreen: true });
    s.m.fire('oncurrentplaytime', 300);
    assert.equal(pageWaitListeners(s).length, 1);
    pages.addVideo();
    leavePage(s, 'viewshow');
    // The details page is still visible next to the video page.
    assert.equal(revealed(s), false);
    pages.hideDetails();
    leavePage(s, 'viewshow');
    assert.equal(revealed(s), true);
    assert.equal(s.ctx.JellyfinTizen.avplayDisplay.isBlocked(), false);
    assert.equal(pageWaitListeners(s).length, 0);
    t.mock.timers.tick(10000);
    await settle();
    assert.equal(reveals.n, 1);
    await s.player.stop();
});

test('a poll tick shows the picture once the details page is hidden', async (t) => {
    const s = await setup(t);
    const pages = osdPages(s);
    await startPlayback(s, { fullscreen: true });
    s.m.fire('oncurrentplaytime', 300);
    pages.addVideo();
    pages.hideDetails();
    assert.equal(revealed(s), false);
    t.mock.timers.tick(500);
    await settle();
    assert.equal(revealed(s), true);
    assert.equal(pageWaitListeners(s).length, 0);
    await s.player.stop();
});

test('the picture shows 6 s after it was confirmed when the details page never hides', async (t) => {
    const s = await setup(t);
    const reveals = countReveals(s);
    osdPages(s);
    await startPlayback(s, { fullscreen: true });
    s.m.fire('oncurrentplaytime', 300);
    t.mock.timers.tick(5999);
    await settle();
    assert.equal(revealed(s), false);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(revealed(s), true);
    assert.equal(s.ctx.JellyfinTizen.avplayDisplay.isBlocked(), false);
    assert.equal(pageWaitListeners(s).length, 0);
    t.mock.timers.tick(10000);
    await settle();
    assert.equal(reveals.n, 1);
    await s.player.stop();
});

test('a play without showVideoOsd reveals at once while the details page is visible', async (t) => {
    const s = await setup(t);
    osdPages(s);
    await startPlayback(s);
    assert.equal(s.deps.osdShown, 0);
    s.m.fire('oncurrentplaytime', 300);
    assert.equal(revealed(s), true);
    assert.equal(pageWaitListeners(s).length, 0);
    await s.player.stop();
});

test('stop while the picture waits for the video page leaves no listener and never reveals', async (t) => {
    const s = await setup(t);
    const reveals = countReveals(s);
    const pages = osdPages(s);
    await startPlayback(s, { fullscreen: true });
    s.m.fire('oncurrentplaytime', 300);
    assert.equal(pageWaitListeners(s).length, 1);
    await s.player.stop();
    assert.equal(pageWaitListeners(s).length, 0);
    pages.addVideo();
    pages.hideDetails();
    t.mock.timers.tick(10000);
    await settle();
    assert.equal(revealed(s), false);
    assert.equal(reveals.n, 0);
    assert.deepEqual(s.m.illegal, []);
});

test('a new play while the picture waits for the video page drops the old wait', async (t) => {
    const s = await setup(t);
    const reveals = countReveals(s);
    osdPages(s);
    await startPlayback(s, { fullscreen: true });
    s.m.fire('oncurrentplaytime', 300);
    assert.equal(pageWaitListeners(s).length, 1);
    const p = outcome(s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay' }));
    await settle();
    assert.equal(pageWaitListeners(s).length, 0);
    t.mock.timers.tick(6000);
    await settle();
    assert.equal(reveals.n, 0);
    await s.player.stop();
    await p;
});

// The player reads wall time through the context's Date at call time.
function fakeClock(s) {
    const RealDate = Date;
    const clock = { now: 1700000000000 };
    function FakeDate() {
        return new RealDate(clock.now);
    }
    FakeDate.now = function () { return clock.now; };
    s.ctx.Date = FakeDate;
    return clock;
}

const RUNTIME_TICKS = 72000000000;
const PROGRESSIVE = {
    url: 'http://host/videos/1/stream.ts?api_key=k',
    playMethod: 'Transcode',
    playerStartPositionTicks: 300000000,
    transcodingOffsetTicks: 300000000,
    item: { Id: 'item-1', ServerId: 'server-1', RunTimeTicks: RUNTIME_TICKS }
};

async function setupRestart(t) {
    const s = await setup(t);
    s.clock = fakeClock(s);
    s.seeks = [];
    s.deps.playbackManager.seek = function (ticks, player) { s.seeks.push([ticks, player]); };
    return s;
}

async function pauseFor(s, ms) {
    s.player.pause();
    await settle();
    assert.equal(s.player.paused(), true);
    s.clock.now += ms;
    s.player.unpause();
    await settle();
}

test('resume after a pause over 30 s restarts a progressive transcode at the same position', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.m.setCurrentTime(5000);
    await pauseFor(s, 31000);
    // 5 s into a stream that starts 30 s into the item.
    assert.equal(s.seeks.length, 1);
    assert.equal(s.seeks[0][0], 350000000);
    assert.equal(s.seeks[0][1], s.player);
    assert.equal(count(s.m, 'play'), 1);
    assert.equal(fired(s, 'unpause').length, 1);
    assert.equal(s.player.paused(), false);
    assert.deepEqual(s.m.illegal, []);
});

function avplayObjects(s) {
    return s.ctx.document.body.children.filter((el) => el.tagName === 'OBJECT');
}

// How many avplayer objects the page holds at each native close.
function objectsAtClose(s) {
    const seen = [];
    const real = s.m.api.close;
    s.m.api.close = function () {
        seen.push(avplayObjects(s).length);
        return real.apply(this, arguments);
    };
    return seen;
}

test('a stop during prepare keeps the avplayer object until the native close ran', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay' }));
    await settle();
    const atClose = objectsAtClose(s);
    s.player.stop();
    assert.equal(avplayObjects(s).length, 1);
    await settle();
    assert.deepEqual(atClose, [1]);
    assert.equal(avplayObjects(s).length, 0);
    await p;
});

test('a new play keeps its avplayer object when the stopped one is released late', async (t) => {
    const s = await setup(t);
    const a = outcome(s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay' }));
    await settle();
    s.player.stop();
    const b = outcome(s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay' }));
    await settle();
    await a;
    assert.equal(avplayObjects(s).length, 1);
    await passCloseWait(s, 1);
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 10);
    assert.deepEqual(await b, { ok: true });
    assert.equal(avplayObjects(s).length, 1);
    assert.deepEqual(s.m.illegal, []);
});

test('a restart closes the old stream at once and removes the avplayer object after that close', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, Object.assign({ fullscreen: true }, PROGRESSIVE));
    s.m.setCurrentTime(5000);
    const atClose = objectsAtClose(s);
    await pauseFor(s, 31000);
    assert.equal(s.seeks.length, 1);
    assert.deepEqual(atClose, [1]);
    assert.equal(s.m.api.getState(), 'NONE');
    assert.equal(avplayObjects(s).length, 0);
    assert.equal(revealed(s), false);
    assert.equal(isBlocked(s), true);
    // playbackManager's changeStream plays the new stream, which opens on a closed session.
    const opens = count(s.m, 'open');
    s.player.play(Object.assign({}, PROGRESSIVE, {
        fullscreen: true, playerStartPositionTicks: 350000000, transcodingOffsetTicks: 350000000
    })).then(null, () => {});
    await settle();
    await passCloseWait(s, opens);
    assert.equal(count(s.m, 'open'), opens + 1);
    assert.equal(count(s.m, 'close'), 1);
    assert.deepEqual(s.m.illegal, []);
});

test('a native error after the first frame closes AVPlay on the next tick and removes the object after it', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    s.m.setCurrentTime(7000);
    let stoppedAt = null;
    s.deps.events.on(s.player, 'stopped', () => { stoppedAt = s.player.currentTime(); });
    const atClose = objectsAtClose(s);
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    assert.equal(fired(s, 'error').length, 1);
    // Never from inside the native callback.
    assert.equal(count(s.m, 'close'), 0);
    t.mock.timers.tick(0);
    await settle();
    assert.equal(count(s.m, 'close'), 1);
    assert.deepEqual(atClose, [1]);
    assert.equal(avplayObjects(s).length, 0);
    assert.equal(s.player._pollTimer, null);
    const events = s.ctx.JellyfinTizen.diagnostics.timeline().map((e) => e.event);
    assert.ok(events.indexOf('closed after error') >= 0);
    await s.player.stop();
    assert.equal(fired(s, 'stopped').length, 1);
    // The position read just before the close is the one the stop reports.
    assert.equal(stoppedAt, 7000);
    await s.player.destroy();
    assert.equal(count(s.m, 'close'), 1);
    assert.equal(fired(s, 'stopped').length, 1);
    assert.deepEqual(s.m.illegal, []);
});

test('a destroy after the close on error makes no second native close', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    t.mock.timers.tick(0);
    await settle();
    assert.deepEqual(await outcome(s.player.destroy()), { ok: true });
    assert.equal(count(s.m, 'close'), 1);
    assert.equal(fired(s, 'stopped').length, 0);
});

test('a stop inside the error event leaves nothing for the deferred close', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    s.deps.events.on(s.player, 'error', () => { s.player.stop(); });
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    t.mock.timers.tick(0);
    await settle();
    assert.equal(count(s.m, 'close'), 1);
    assert.equal(fired(s, 'stopped').length, 1);
    const events = s.ctx.JellyfinTizen.diagnostics.timeline().map((e) => e.event);
    assert.equal(events.indexOf('closed after error'), -1);
});

test('a failed restart marks no close after error, since the restart already closed AVPlay', async (t) => {
    const s = await setupRestart(t);
    await restartOnError(s);
    const closes = count(s.m, 'close');
    t.mock.timers.tick(20000);
    await settle();
    assert.equal(fired(s, 'error').length, 1);
    t.mock.timers.tick(0);
    await settle();
    assert.equal(count(s.m, 'close'), closes);
    const events = s.ctx.JellyfinTizen.diagnostics.timeline().map((e) => e.event);
    assert.equal(events.indexOf('closed after error'), -1);
});

test('resume after a short pause plays natively', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    await pauseFor(s, 10000);
    assert.equal(s.seeks.length, 0);
    assert.equal(count(s.m, 'play'), 2);
    assert.equal(fired(s, 'unpause').length, 1);
    assert.deepEqual(s.m.illegal, []);
});

test('resume after a long pause of a seekable stream plays natively', async (t) => {
    const s = await setupRestart(t);
    const cases = [
        { playMethod: 'Transcode', url: 'http://host/videos/1/master.m3u8?api_key=k', item: PROGRESSIVE.item },
        { playMethod: 'DirectPlay', url: 'http://host/videos/1/stream.mkv', item: PROGRESSIVE.item }
    ];
    for (const options of cases) {
        await startPlayback(s, options);
        const plays = count(s.m, 'play');
        await pauseFor(s, 31000);
        assert.equal(count(s.m, 'play'), plays + 1, options.url);
    }
    assert.equal(s.seeks.length, 0);
    assert.deepEqual(s.m.illegal, []);
});

test('resume after a long pause without playbackManager.seek plays natively', async (t) => {
    const s = await setupRestart(t);
    delete s.deps.playbackManager.seek;
    await startPlayback(s, PROGRESSIVE);
    await pauseFor(s, 31000);
    assert.equal(count(s.m, 'play'), 2);
    assert.equal(fired(s, 'unpause').length, 1);
});

test('a native error after the first frame of a progressive transcode restarts the stream', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.m.setCurrentTime(5000);
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    await settle();
    assert.equal(fired(s, 'error').length, 0);
    assert.equal(s.seeks.length, 1);
    assert.equal(s.seeks[0][0], 350000000);
    assert.deepEqual(s.m.illegal, []);
});

test('a second native error within 60 s of a restart is reported, also after the new play', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    await settle();
    assert.equal(s.seeks.length, 1);
    // playbackManager's changeStream plays the same item again at the new offset.
    await startPlayback(s, PROGRESSIVE);
    s.clock.now += 30000;
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    await settle();
    assert.equal(s.seeks.length, 1);
    assert.equal(fired(s, 'error').length, 1);
    assert.deepEqual(s.m.illegal, []);
});

test('an early end of a progressive transcode restarts the stream', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.m.setCurrentTime(5000);
    s.m.fire('onstreamcompleted');
    await settle();
    assert.equal(fired(s, 'stopped').length, 0);
    assert.equal(s.seeks.length, 1);
    assert.equal(s.seeks[0][0], 350000000);
});

test('the end of a progressive transcode near the run time stops as before', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    // 10 s before the end of the item.
    s.m.setCurrentTime(RUNTIME_TICKS / 10000 - 30000 - 10000);
    s.m.fire('onstreamcompleted');
    await settle();
    assert.equal(fired(s, 'stopped').length, 1);
    assert.equal(s.seeks.length, 0);
});

// playbackManager stops the old encoding before it plays the new stream (changeStreamToUrl),
// so the old stream may end or fail while the restart is pending.
test('the old stream ending or failing after a resume restart changes nothing', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    await pauseFor(s, 31000);
    s.m.fire('onstreamcompleted');
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    await settle();
    assert.equal(s.seeks.length, 1);
    assert.equal(fired(s, 'stopped').length, 0);
    assert.equal(fired(s, 'error').length, 0);
});

test('the old stream ending after an error restart changes nothing', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    s.m.fire('onstreamcompleted');
    await settle();
    assert.equal(s.seeks.length, 1);
    assert.equal(fired(s, 'stopped').length, 0);
    assert.equal(fired(s, 'error').length, 0);
});

test('a native error during the startup of a progressive transcode still fails the startup', async (t) => {
    const s = await setupRestart(t);
    const p = outcome(s.player.play(Object.assign({}, PROGRESSIVE)));
    await settle();
    s.m.resolvePrepare();
    await settle();
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    assert.deepEqual(await p, { ok: false, name: 'PlayerError' });
    assert.equal(s.seeks.length, 0);
    assert.equal(fired(s, 'error').length, 0);
});

// What changeStream plays after a restart at 35 s (createStreamInfo in playbackmanager.js).
const RESTART_TICKS = 350000000;
// Only changeStream sets resetSubtitleOffset to false (playbackmanager.js:1766).
const RESTARTED = Object.assign({}, PROGRESSIVE, {
    playerStartPositionTicks: RESTART_TICKS,
    transcodingOffsetTicks: RESTART_TICKS,
    resetSubtitleOffset: false
});

async function restartOnError(s) {
    await startPlayback(s, PROGRESSIVE);
    s.m.setCurrentTime(5000);
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    await settle();
    // A close from inside a native callback runs on the next tick.
    s.t.mock.timers.tick(0);
    await settle();
    assert.equal(s.seeks.length, 1);
    assert.equal(s.seeks[0][0], RESTART_TICKS);
}

test('a restart that never plays the new stream raises one network error after 20 s', async (t) => {
    const s = await setupRestart(t);
    await restartOnError(s);
    const hidden = s.deps.loadingHidden;
    t.mock.timers.tick(19999);
    await settle();
    assert.equal(fired(s, 'error').length, 0);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(fired(s, 'error').length, 1);
    assert.equal(fired(s, 'error')[0].args[0].type, 'NETWORK_ERROR');
    assert.equal(s.deps.loadingHidden, hidden + 1);
    // playbackManager handles the error; a late end of the old stream adds nothing.
    s.m.fire('onstreamcompleted');
    await settle();
    assert.equal(fired(s, 'error').length, 1);
    assert.equal(fired(s, 'stopped').length, 0);
});

// onPlaybackError retries through changeStream, starting at getCurrentTicks (playbackmanager.js).
test('a retry after the 20 s restart error opens the new stream', async (t) => {
    const s = await setupRestart(t);
    await restartOnError(s);
    t.mock.timers.tick(20000);
    await settle();
    assert.equal(fired(s, 'error').length, 1);
    const opens = count(s.m, 'open');
    await startPlayback(s, RESTARTED);
    assert.equal(count(s.m, 'open'), opens + 1);
    assert.equal(fired(s, 'playing').length, 2);
});

test('a pause made before the 20 s restart error applies to the retry', async (t) => {
    const s = await setupRestart(t);
    await restartOnError(s);
    s.player.pause();
    t.mock.timers.tick(20000);
    await settle();
    assert.equal(fired(s, 'error').length, 1);
    assert.equal(s.player.paused(), true);
    // The retry starts where the native clock reads, not at the restart target.
    await startPlayback(s, Object.assign({}, PROGRESSIVE, { playerStartPositionTicks: 340000000, transcodingOffsetTicks: 340000000, resetSubtitleOffset: false }));
    await settle();
    assert.equal(count(s.m, 'pause'), 1);
    assert.equal(s.player.paused(), true);
    assert.deepEqual(s.m.illegal, []);
});

test('a native error while a pause is in flight restarts at once and pauses the new stream', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.m.setCurrentTime(5000);
    s.player.pause();
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    await settle();
    assert.equal(s.seeks.length, 1);
    // The late pause confirmation from the old stream fires nothing more.
    assert.equal(fired(s, 'pause').length, 1);
    assert.equal(s.player.paused(), true);
    await startPlayback(s, RESTARTED);
    await settle();
    assert.equal(count(s.m, 'pause'), 2);
    assert.equal(s.player.paused(), true);
    assert.deepEqual(s.m.illegal, []);
});

test('a second early end within 60 s raises a network error instead of stopping', async (t) => {
    const s = await setupRestart(t);
    await restartOnError(s);
    await startPlayback(s, RESTARTED);
    s.clock.now += 10000;
    s.m.setCurrentTime(5000);
    s.m.fire('onstreamcompleted');
    await settle();
    assert.equal(s.seeks.length, 1);
    assert.equal(fired(s, 'stopped').length, 0);
    assert.equal(fired(s, 'error').length, 1);
    assert.equal(fired(s, 'error')[0].args[0].type, 'NETWORK_ERROR');
});

test('a failed restore during a restart raises no error', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    setHidden(s, true);
    await settle();
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    await settle();
    assert.equal(s.seeks.length, 1);
    nativeThrows(s, 'restore');
    setHidden(s, false);
    await settle();
    assert.equal(fired(s, 'error').length, 0);
});

test('a restart whose playbackManager.seek throws raises the network error at once', async (t) => {
    const s = await setupRestart(t);
    s.deps.playbackManager.seek = function () { throw new Error('no current item'); };
    await startPlayback(s, PROGRESSIVE);
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    await settle();
    assert.equal(fired(s, 'error').length, 1);
    assert.equal(fired(s, 'error')[0].args[0].type, 'NETWORK_ERROR');
});

test('a native error while paused restarts only on resume', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.m.setCurrentTime(5000);
    s.player.pause();
    await settle();
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    await settle();
    assert.equal(s.seeks.length, 0);
    assert.equal(fired(s, 'error').length, 0);
    s.clock.now += 1000;
    s.player.unpause();
    await settle();
    assert.equal(s.seeks.length, 1);
    assert.equal(s.seeks[0][0], RESTART_TICKS);
    assert.equal(count(s.m, 'play'), 1);
    assert.equal(fired(s, 'unpause').length, 1);
});

test('a pause during the restart gap is applied after the new stream starts', async (t) => {
    const s = await setupRestart(t);
    await restartOnError(s);
    s.player.pause();
    await settle();
    assert.equal(fired(s, 'pause').length, 1);
    assert.equal(count(s.m, 'pause'), 0);
    assert.equal(s.player.paused(), true);
    await startPlayback(s, RESTARTED);
    await settle();
    assert.equal(count(s.m, 'pause'), 1);
    assert.equal(s.player.paused(), true);
    assert.deepEqual(s.m.illegal, []);
});

test('an unpause during the restart gap drops the pending pause', async (t) => {
    const s = await setupRestart(t);
    await restartOnError(s);
    s.player.pause();
    s.player.unpause();
    await settle();
    assert.equal(fired(s, 'unpause').length, 1);
    assert.equal(s.player.paused(), false);
    await startPlayback(s, RESTARTED);
    await settle();
    assert.equal(count(s.m, 'pause'), 0);
    assert.equal(s.player.paused(), false);
});

test('a pause during the restart gap does not carry over to a different stream', async (t) => {
    const s = await setupRestart(t);
    await restartOnError(s);
    s.player.pause();
    await startPlayback(s, { url: 'http://host/videos/2/stream.mkv', playMethod: 'DirectPlay', item: { Id: 'item-2' } });
    await settle();
    assert.equal(count(s.m, 'pause'), 0);
    assert.equal(s.player.paused(), false);
});

test('stop during the restart gap keeps the late restart from playing', async (t) => {
    const s = await setupRestart(t);
    await restartOnError(s);
    await s.player.stop();
    const opens = count(s.m, 'open');
    // Resolved, not rejected: a rejection would start playbackManager's transcode retry.
    assert.deepEqual(await outcome(s.player.play(Object.assign({}, RESTARTED))), { ok: true });
    await settle();
    assert.equal(count(s.m, 'open'), opens);
    assert.equal(fired(s, 'playing').length, 1);
    // A later play of the item works as usual.
    await startPlayback(s, PROGRESSIVE);
    assert.equal(count(s.m, 'open'), opens + 1);
});

const OTHER_STREAM = { url: 'http://host/videos/2/stream.mkv', playMethod: 'DirectPlay', item: { Id: 'item-2' } };

test('a late restart after stop and a different item does not replace that item', async (t) => {
    const s = await setupRestart(t);
    await restartOnError(s);
    await s.player.stop();
    await startPlayback(s, OTHER_STREAM);
    const opens = count(s.m, 'open');
    assert.deepEqual(await outcome(s.player.play(Object.assign({}, RESTARTED))), { ok: true });
    await settle();
    assert.equal(count(s.m, 'open'), opens);
    assert.equal(s.m.api.getState(), 'PLAYING');
    assert.equal(fired(s, 'playing').length, 2);
    assert.equal(fired(s, 'stopped').length, 1);
});

test('a late restart after stop and a replay of the item does not replace the replay', async (t) => {
    const s = await setupRestart(t);
    await restartOnError(s);
    await s.player.stop();
    await startPlayback(s, PROGRESSIVE);
    const opens = count(s.m, 'open');
    assert.deepEqual(await outcome(s.player.play(Object.assign({}, RESTARTED))), { ok: true });
    await settle();
    assert.equal(count(s.m, 'open'), opens);
    assert.equal(fired(s, 'playing').length, 2);
});

test('a user play at the restart position after stop plays', async (t) => {
    const s = await setupRestart(t);
    await restartOnError(s);
    await s.player.stop();
    const opens = count(s.m, 'open');
    await startPlayback(s, Object.assign({}, RESTARTED, { resetSubtitleOffset: undefined }));
    assert.equal(count(s.m, 'open'), opens + 1);
});

// After the 20 s error playbackManager gives up, so the late restart never comes; a later
// stream change of the same item must still play.
test('a stream change of a later playback is not taken for a cancelled restart', async (t) => {
    const s = await setupRestart(t);
    await restartOnError(s);
    t.mock.timers.tick(20000);
    await settle();
    s.player.destroy();
    await startPlayback(s, PROGRESSIVE);
    const opens = count(s.m, 'open');
    await startPlayback(s, Object.assign({}, PROGRESSIVE, {
        playerStartPositionTicks: 400000000, transcodingOffsetTicks: 400000000, resetSubtitleOffset: false
    }));
    assert.equal(count(s.m, 'open'), opens + 1);
});

test('an early end is judged against the media source run time first', async (t) => {
    const s = await setupRestart(t);
    // The playing version is 60 s long, the item says 2 h.
    await startPlayback(s, Object.assign({}, PROGRESSIVE, { mediaSource: { Id: 'ms-1', RunTimeTicks: 600000000 } }));
    s.m.setCurrentTime(25000);
    s.m.fire('onstreamcompleted');
    await settle();
    assert.equal(s.seeks.length, 0);
    assert.equal(fired(s, 'stopped').length, 1);
});

test('an end near the run time stops even when the native time reads 0', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.m.fire('oncurrentplaytime', RUNTIME_TICKS / 10000 - 30000 - 10000);
    s.m.setCurrentTime(0);
    s.m.fire('onstreamcompleted');
    await settle();
    assert.equal(s.seeks.length, 0);
    assert.equal(fired(s, 'stopped').length, 1);
});

test('a restart shows the spinner and keeps the page opaque until the new stream shows', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.m.fire('oncurrentplaytime', 500);
    assert.equal(revealed(s), true);
    const shown = s.deps.loadingShown;
    await restartOnError(s);
    assert.equal(s.deps.loadingShown, shown + 1);
    assert.equal(revealed(s), false);
    const hidden = s.deps.loadingHidden;
    await startPlayback(s, RESTARTED);
    assert.equal(s.deps.loadingHidden, hidden + 1);
    assert.equal(revealed(s), false);
    s.m.fire('oncurrentplaytime', s.m.api.getCurrentTime() + 500);
    assert.equal(revealed(s), true);
});

test('a stall found by polling on a progressive transcode restarts the stream', async (t) => {
    const s = await setupRestart(t);
    const [p] = await reachPlaying(s, PROGRESSIVE);
    await pollTo(t, s, 0);
    await pollTo(t, s, 500);
    await pollTo(t, s, 1000);
    assert.deepEqual(await p, { ok: true });
    for (let i = 0; i < 40; i++) {
        await pollTo(t, s, 1000);
    }
    assert.equal(s.seeks.length, 1);
    assert.equal(fired(s, 'error').length, 0);
});

test('a confirmed pause after playing reveals the page', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    assert.equal(revealed(s), false);
    s.player.pause();
    await settle();
    assert.equal(revealed(s), true);
});

test('a rise of 1 s reveals the page even while the device still reports buffering', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    s.m.fire('onbufferingstart');
    s.m.fire('oncurrentplaytime', 500);
    assert.equal(revealed(s), false);
    s.m.fire('oncurrentplaytime', 1000);
    assert.equal(revealed(s), true);
});

test('a time reading below the reveal base becomes the new base', async (t) => {
    const s = await setup(t);
    const [p] = await reachPlaying(s);
    s.m.fire('oncurrentplaytime', 5000);
    assert.deepEqual(await p, { ok: true });
    s.m.fire('oncurrentplaytime', 0);
    assert.equal(revealed(s), false);
    s.m.fire('oncurrentplaytime', 150);
    assert.equal(revealed(s), true);
});

const KEY_EVENTS = ['keydown', 'keyup', 'keypress'];
const POINTER_EVENTS = ['click', 'dblclick', 'mousedown', 'mouseup', 'mousemove', 'pointerdown', 'pointermove',
    'pointerup', 'touchstart', 'touchmove', 'touchend', 'wheel', 'contextmenu'];
const FS_PROGRESSIVE = Object.assign({ fullscreen: true }, PROGRESSIVE);
const FS_RESTARTED = Object.assign({ fullscreen: true }, RESTARTED);

function blockerCount(s) {
    return s.ctx.document.body.children.filter((el) => el.className === 'avplay-blocker').length;
}

function listenerCount(s, types) {
    assert.equal(s.ctx.document.listeners.filter((l) => types.indexOf(l.type) >= 0).length, 0);
    return s.ctx.windowListeners.filter((l) => types.indexOf(l.type) >= 0).length;
}

function isBlocked(s) {
    return blockerCount(s) === 1 && listenerCount(s, KEY_EVENTS) === KEY_EVENTS.length &&
        listenerCount(s, POINTER_EVENTS) === POINTER_EVENTS.length;
}

function isUnblocked(s) {
    return blockerCount(s) === 0 && listenerCount(s, KEY_EVENTS) === 0 && listenerCount(s, POINTER_EVENTS) === 0;
}

// After a handled Back or Exit: layer and pointer listeners gone, keys still swallowed.
function isGuarded(s) {
    return blockerCount(s) === 0 && listenerCount(s, POINTER_EVENTS) === 0 &&
        listenerCount(s, KEY_EVENTS) === KEY_EVENTS.length;
}

function sendKey(s, type, keyCode, key) {
    const ev = { type: type, keyCode: keyCode, key: key || '', stopped: false, prevented: false,
        stopPropagation() { ev.stopped = true; }, preventDefault() { ev.prevented = true; },
        stopImmediatePropagation() {} };
    s.ctx.windowListeners.filter((l) => l.type === type).slice().forEach((l) => l.fn(ev));
    return ev;
}

function pressKey(s, keyCode, key) {
    return sendKey(s, 'keydown', keyCode, key);
}

function releaseKey(s, keyCode, key) {
    return sendKey(s, 'keyup', keyCode, key);
}

// A fullscreen restart driven up to the point where playbackManager must play the new stream.
async function restartFullscreen(s, options) {
    await startPlayback(s, options || FS_PROGRESSIVE);
    s.m.fire('oncurrentplaytime', s.m.api.getCurrentTime() + 500);
    assert.equal(revealed(s), true);
    assert.equal(isUnblocked(s), true);
    s.m.setCurrentTime(5000);
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    await settle();
    // A close from inside a native callback runs on the next tick.
    s.t.mock.timers.tick(0);
    await settle();
    assert.equal(s.seeks.length, 1);
}

test('a fullscreen play blocks input from play() until the picture shows', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay', fullscreen: true }));
    assert.equal(isBlocked(s), true);
    await settle();
    s.m.resolvePrepare();
    await settle();
    assert.equal(isBlocked(s), true);
    s.m.fire('oncurrentplaytime', 40);
    assert.deepEqual(await p, { ok: true });
    // The first frame is not yet a picture, so the page stays opaque and blocked.
    assert.equal(isBlocked(s), true);
    s.m.fire('oncurrentplaytime', 300);
    assert.equal(revealed(s), true);
    assert.equal(isUnblocked(s), true);
});

test('pointer input is swallowed during startup and passes after the picture shows', async (t) => {
    const s = await setup(t);
    s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay', fullscreen: true });
    POINTER_EVENTS.forEach((type) => {
        const ev = sendKey(s, type, 0);
        assert.equal(ev.stopped, true, type);
        assert.equal(ev.prevented, true, type);
    });
    await settle();
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 40);
    s.m.fire('oncurrentplaytime', 300);
    POINTER_EVENTS.forEach((type) => {
        assert.equal(sendKey(s, type, 0).stopped, false, type);
    });
});

test('a play that is not fullscreen never blocks input', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay' }));
    assert.equal(isUnblocked(s), true);
    await settle();
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 40);
    assert.deepEqual(await p, { ok: true });
    assert.equal(isUnblocked(s), true);
    s.m.fire('oncurrentplaytime', 300);
    assert.equal(isUnblocked(s), true);
});

test('a play that is not fullscreen removes the blocker of the startup it supersedes', async (t) => {
    const s = await setup(t);
    s.player.play({ url: 'http://host/Videos/a/stream', fullscreen: true });
    await settle();
    assert.equal(isBlocked(s), true);
    s.player.play({ url: 'http://host/Videos/b/stream' });
    assert.equal(isUnblocked(s), true);
});

test('a display activation failure on a fullscreen play leaves no blocker', async (t) => {
    const s = await setup(t);
    s.ctx.document.body.insertBefore = function () { throw new Error('boom'); };
    const result = await outcome(s.player.play({ url: URL_SECRET, fullscreen: true }));
    assert.equal(result.ok, false);
    assert.equal(isUnblocked(s), true);
});

test('a startup failure without a possible retry removes the blocker and the spinner', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET, fullscreen: true }));
    await settle();
    assert.equal(isBlocked(s), true);
    s.m.rejectPrepare({ name: 'PLAYER_ERROR_NOT_SUPPORTED_FILE' });
    assert.deepEqual(await p, { ok: false, name: 'NotSupportedError' });
    assert.equal(isUnblocked(s), true);
    assert.equal(s.deps.loadingHidden, 1);
});

test('a startup timeout without a possible retry removes the blocker', async (t) => {
    const s = await setup(t);
    const p = outcome(s.player.play({ url: URL_SECRET, fullscreen: true }));
    await settle();
    t.mock.timers.tick(600000);
    assert.equal((await p).ok, false);
    assert.equal(isUnblocked(s), true);
});

test('leaving the page during startup removes the blocker', async (t) => {
    const s = await setup(t);
    recordStops(s);
    const p = outcome(s.player.play({ url: URL_SECRET, fullscreen: true, item: ITEM }));
    await settle();
    assert.equal(isBlocked(s), true);
    leavePage(s);
    assert.deepEqual(await p, { ok: true });
    assert.equal(isUnblocked(s), true);
});

test('stop and destroy during startup remove the blocker', async (t) => {
    const s = await setup(t);
    let p = outcome(s.player.play({ url: URL_SECRET, fullscreen: true }));
    await settle();
    await s.player.stop();
    assert.deepEqual(await p, { ok: true });
    assert.equal(isUnblocked(s), true);
    p = outcome(s.player.play({ url: URL_SECRET, fullscreen: true }));
    await settle();
    assert.equal(isBlocked(s), true);
    await s.player.destroy();
    assert.deepEqual(await p, { ok: true });
    assert.equal(isUnblocked(s), true);
});

test('a superseding fullscreen play keeps one blocker that the stale startup cannot remove', async (t) => {
    const s = await setup(t);
    const a = outcome(s.player.play({ url: 'http://host/Videos/a/stream', fullscreen: true, item: ITEM }));
    await settle();
    const b = outcome(s.player.play({ url: 'http://host/Videos/b/stream', fullscreen: true, item: OTHER }));
    assert.deepEqual(await a, { ok: true });
    await settle();
    t.mock.timers.tick(0);
    await settle();
    assert.equal(isBlocked(s), true);
    // The old generation's leave, first-frame and startup timers must not touch the new blocker.
    t.mock.timers.tick(5000);
    await settle();
    assert.equal(isBlocked(s), true);
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 40);
    assert.deepEqual(await b, { ok: true });
    assert.equal(isBlocked(s), true);
    s.m.fire('oncurrentplaytime', 300);
    assert.equal(isUnblocked(s), true);
});

test('keys other than Back, Stop and Exit are swallowed during startup and change nothing', async (t) => {
    const s = await setup(t);
    const stops = recordStops(s);
    s.player.play({ url: URL_SECRET, fullscreen: true, item: ITEM });
    await settle();
    [13, 37, 38, 39, 40, 415, 19, 10252, 412, 417, 10232, 10233].forEach((code) => {
        const ev = pressKey(s, code);
        assert.equal(ev.stopped, true, String(code));
        assert.equal(ev.prevented, true, String(code));
    });
    t.mock.timers.tick(0);
    await settle();
    assert.deepEqual(stops, []);
    assert.equal(count(s.m, 'close'), 0);
    assert.equal(isBlocked(s), true);
});

[[10009, ''], [27, 'Escape'], [8, 'Backspace'], [413, 'MediaStop']].forEach(([code, key]) => {
    test('Back (' + code + ') during startup closes AVPlay, hides the spinner and stops playback', async (t) => {
        const s = await setup(t);
        const stops = recordStops(s);
        const p = outcome(s.player.play({ url: URL_SECRET, fullscreen: true, item: ITEM }));
        await settle();
        const hidden = s.deps.loadingHidden;
        const ev = pressKey(s, code, key);
        assert.equal(ev.stopped, true);
        assert.equal(ev.prevented, true);
        assert.equal(isGuarded(s), true);
        assert.equal(s.deps.loadingHidden, hidden + 1);
        // A repeat of the key is swallowed and starts nothing.
        assert.equal(pressKey(s, code, key).stopped, true);
        assert.deepEqual(await p, { ok: true });
        await settle();
        assert.equal(count(s.m, 'close'), 1);
        t.mock.timers.tick(0);
        await settle();
        assert.deepEqual(stops, [s.player]);
        assert.equal(fired(s, 'stopped').length, 1);
        assert.equal(count(s.m, 'play'), 0);
        assert.equal(revealed(s), false);
        assert.equal(releaseKey(s, code, key).stopped, true);
        assert.equal(isUnblocked(s), true);
        assert.deepEqual(s.m.illegal, []);
    });
});

test('the key guard after Back ends after 1500 ms without a keyup', async (t) => {
    const s = await setup(t);
    recordStops(s);
    s.player.play({ url: URL_SECRET, fullscreen: true, item: ITEM });
    await settle();
    pressKey(s, 10009);
    assert.equal(isGuarded(s), true);
    t.mock.timers.tick(1499);
    assert.equal(isGuarded(s), true);
    t.mock.timers.tick(1);
    assert.equal(isUnblocked(s), true);
});

test('Back after the first frame but before the picture stops playback', async (t) => {
    const s = await setup(t);
    const stops = recordStops(s);
    await startPlayback(s, { fullscreen: true, item: ITEM });
    assert.equal(isBlocked(s), true);
    const ev = pressKey(s, 10009);
    assert.equal(ev.stopped, true);
    assert.equal(isGuarded(s), true);
    await settle();
    assert.deepEqual(stops, [s.player]);
    assert.equal(fired(s, 'stopped').length, 1);
    assert.equal(count(s.m, 'close'), 1);
    releaseKey(s, 10009);
    assert.equal(isUnblocked(s), true);
});

test('a restart blocks input until the new stream shows', async (t) => {
    const s = await setupRestart(t);
    await restartFullscreen(s);
    assert.equal(isBlocked(s), true);
    await startPlayback(s, FS_RESTARTED);
    assert.equal(isBlocked(s), true);
    s.m.fire('oncurrentplaytime', s.m.api.getCurrentTime() + 500);
    assert.equal(revealed(s), true);
    assert.equal(isUnblocked(s), true);
});

const POSTER = 'http://host/Items/item-1/Images/Backdrop/0?maxWidth=1920';

function blockerView(s) {
    const el = s.ctx.document.body.children.filter((c) => c.className === 'avplay-blocker')[0];
    return el && { poster: el.children[0].style.backgroundImage, label: el.children[2].children[1].textContent };
}

function loadingClass(s) {
    return s.ctx.document.documentElement.classList.contains('avplay-loading');
}

test('a fullscreen play shows its backdropUrl as the blocker poster until the picture shows', async (t) => {
    const s = await setup(t);
    s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay', fullscreen: true, backdropUrl: POSTER });
    assert.deepEqual(blockerView(s), { poster: 'url("' + POSTER + '")', label: 'Loading' });
    assert.equal(loadingClass(s), true);
    await settle();
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 40);
    s.m.fire('oncurrentplaytime', 300);
    assert.equal(isUnblocked(s), true);
    assert.equal(loadingClass(s), false);
});

test('a fullscreen play without backdropUrl shows a black poster', async (t) => {
    const s = await setup(t);
    s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay', fullscreen: true });
    assert.deepEqual(blockerView(s), { poster: '', label: 'Loading' });
});

test('buffering progress during startup shows in the loader label and stops with the blocker', async (t) => {
    const s = await setup(t);
    s.player.play({ url: URL_SECRET, playMethod: 'DirectPlay', fullscreen: true, backdropUrl: POSTER });
    await settle();
    s.m.fire('onbufferingprogress', 45);
    assert.equal(blockerView(s).label, 'Loading 45%');
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', 40);
    s.m.fire('oncurrentplaytime', 300);
    assert.equal(isUnblocked(s), true);
    s.m.fire('onbufferingprogress', 60);
    assert.equal(blockerView(s), undefined);
});

test('a restart blocks with the poster of the play it restarts', async (t) => {
    const s = await setupRestart(t);
    await restartFullscreen(s, Object.assign({ backdropUrl: POSTER }, FS_PROGRESSIVE));
    assert.equal(isBlocked(s), true);
    assert.deepEqual(blockerView(s), { poster: 'url("' + POSTER + '")', label: 'Loading' });
    assert.equal(loadingClass(s), true);
});

test('a restart of a playback that is not fullscreen does not block', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.m.setCurrentTime(5000);
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    await settle();
    assert.equal(s.seeks.length, 1);
    assert.equal(isUnblocked(s), true);
});

test('the 20 s restart error removes the blocker', async (t) => {
    const s = await setupRestart(t);
    await restartFullscreen(s);
    assert.equal(isBlocked(s), true);
    t.mock.timers.tick(20000);
    await settle();
    assert.equal(fired(s, 'error').length, 1);
    assert.equal(isUnblocked(s), true);
});

test('stop during the restart gap removes the blocker', async (t) => {
    const s = await setupRestart(t);
    await restartFullscreen(s);
    await s.player.stop();
    assert.equal(isUnblocked(s), true);
});

// The restart already closed AVPlay, so the stop path adds no native close; it clears the
// 20 s restart timer and keeps the late restart out.
async function assertRestartGapStopped(s, t, closes) {
    assert.equal(count(s.m, 'close'), closes);
    assert.equal(s.m.api.getState(), 'NONE');
    assert.equal(fired(s, 'stopped').length, 1);
    const opens = count(s.m, 'open');
    assert.deepEqual(await outcome(s.player.play(Object.assign({}, FS_RESTARTED))), { ok: true });
    await settle();
    assert.equal(count(s.m, 'open'), opens);
    t.mock.timers.tick(20000);
    await settle();
    assert.equal(fired(s, 'error').length, 0);
}

test('Back during the restart gap stops playback through playbackManager and drops the late restart', async (t) => {
    const s = await setupRestart(t);
    const stops = recordStops(s);
    await restartFullscreen(s);
    const hidden = s.deps.loadingHidden;
    const closes = count(s.m, 'close');
    const ev = pressKey(s, 10009);
    assert.equal(ev.stopped, true);
    assert.equal(isGuarded(s), true);
    await settle();
    assert.deepEqual(stops, [s.player]);
    assert.equal(s.deps.loadingHidden, hidden + 1);
    await assertRestartGapStopped(s, t, closes);
    releaseKey(s, 10009);
    assert.equal(isUnblocked(s), true);
});

test('Back during the restart gap without playbackManager.stop stops the player itself', async (t) => {
    const s = await setupRestart(t);
    await restartFullscreen(s);
    const closes = count(s.m, 'close');
    pressKey(s, 10009);
    await settle();
    await assertRestartGapStopped(s, t, closes);
});

// playbackManager's transcode retry comes through changeStream after a server round trip.
const RETRY = Object.assign({ fullscreen: true, item: ITEM, resetSubtitleOffset: false }, TRANSCODE);

test('a fullscreen startup failure that may be retried keeps the blocker and the spinner', async (t) => {
    const s = await setupFallback(t);
    await failStartup(s, ITEM, { fullscreen: true });
    assert.equal(isBlocked(s), true);
    assert.equal(s.deps.loadingHidden, 0);
    assert.equal(revealed(s), false);
    await startPlayback(s, RETRY);
    assert.equal(isBlocked(s), true);
    s.m.fire('oncurrentplaytime', s.m.api.getCurrentTime() + 500);
    assert.equal(isUnblocked(s), true);
});

test('the retry gap keeps the poster of the play that failed', async (t) => {
    const s = await setupFallback(t);
    await failStartup(s, ITEM, { fullscreen: true, backdropUrl: POSTER });
    assert.equal(isBlocked(s), true);
    assert.equal(blockerView(s).poster, 'url("' + POSTER + '")');
});

test('the retry gap ends after 30 s without a play', async (t) => {
    const s = await setupFallback(t);
    await failStartup(s, ITEM, { fullscreen: true });
    t.mock.timers.tick(29999);
    assert.equal(isBlocked(s), true);
    t.mock.timers.tick(1);
    assert.equal(isUnblocked(s), true);
    assert.equal(s.deps.loadingHidden, 1);
});

test('stop and destroy in the retry gap remove the blocker and the spinner', async (t) => {
    const s = await setupFallback(t);
    await failStartup(s, ITEM, { fullscreen: true });
    await s.player.stop();
    assert.equal(isUnblocked(s), true);
    assert.equal(s.deps.loadingHidden, 1);
    await failStartup(s, ITEM, { fullscreen: true });
    assert.equal(isBlocked(s), true);
    await s.player.destroy();
    assert.equal(isUnblocked(s), true);
    assert.equal(s.deps.loadingHidden, 2);
    t.mock.timers.tick(30000);
    assert.equal(s.deps.loadingHidden, 2);
});

test('giving up after the retry failed removes the blocker before the HTML5 replay', async (t) => {
    const s = await setupFallback(t);
    await failStartup(s, ITEM, { fullscreen: true });
    t.mock.timers.tick(100);
    await failStartup(s, ITEM, Object.assign({ fullscreen: true, resetSubtitleOffset: false }, TRANSCODE));
    assert.equal(isBlocked(s), true);
    s.player.destroy();
    assert.equal(isUnblocked(s), true);
    t.mock.timers.tick(1);
    assert.equal(s.deps.playbackManager.plays.length, 1);
});

test('Back in the retry gap stops playback, drops the late retry and reports the stop after it', async (t) => {
    const s = await setupFallback(t);
    const stops = recordStops(s);
    holdCurrentPlayer(s, { player: s.player });
    await failStartup(s, ITEM, { fullscreen: true });
    const ev = pressKey(s, 10009);
    assert.equal(ev.stopped, true);
    assert.equal(isGuarded(s), true);
    assert.equal(s.deps.loadingHidden, 1);
    assert.deepEqual(stops, [s.player]);
    const opens = count(s.m, 'open');
    assert.deepEqual(await outcome(s.player.play(RETRY)), { ok: true });
    await settle();
    assert.equal(count(s.m, 'open'), opens);
    assert.equal(fired(s, 'stopped').length, 0);
    // playbackManager marks the resolved retry started, so the stop report must follow it.
    t.mock.timers.tick(0);
    assert.equal(fired(s, 'stopped').length, 1);
    releaseKey(s, 10009);
    assert.equal(isUnblocked(s), true);
    // No HTML5 replay after the user stopped, and a user play of the item works.
    s.player.destroy();
    t.mock.timers.tick(1);
    assert.equal(s.deps.playbackManager.plays.length, 0);
    await startPlayback(s, { fullscreen: true, item: ITEM });
    assert.equal(count(s.m, 'open'), opens + 1);
});

function installTizen(s, order) {
    const exits = order || [];
    s.ctx.tizen = { application: { getCurrentApplication() { return { exit() { exits.push('exit'); } }; } } };
    return exits;
}

function recordStopsInto(s, order) {
    s.deps.playbackManager.stop = function (player) { order.push('stop'); return player.stop(); };
}

test('Exit during startup closes AVPlay and stops playback before the application exits', async (t) => {
    const s = await setup(t);
    const order = [];
    installTizen(s, order);
    recordStopsInto(s, order);
    const p = outcome(s.player.play({ url: URL_SECRET, fullscreen: true, item: ITEM }));
    await settle();
    const ev = pressKey(s, 10182, 'Exit');
    assert.equal(ev.stopped, true);
    assert.equal(isGuarded(s), true);
    assert.deepEqual(await p, { ok: true });
    await settle();
    assert.equal(count(s.m, 'close'), 1);
    assert.deepEqual(order, []);
    t.mock.timers.tick(0);
    await settle();
    assert.deepEqual(order, ['stop', 'exit']);
    assert.equal(fired(s, 'stopped').length, 1);
});

test('Exit prefers the app shell exit, which tizen.js implements', async (t) => {
    const s = await setup(t);
    const exits = installTizen(s);
    s.ctx.NativeShell = { AppHost: { exit() { exits.push('shell'); } } };
    await startPlayback(s, { fullscreen: true, item: ITEM });
    pressKey(s, 0, 'Exit');
    await settle();
    t.mock.timers.tick(0);
    assert.equal(count(s.m, 'close'), 1);
    assert.deepEqual(exits, ['shell']);
});

test('Exit without any exit API still closes AVPlay, hides the spinner and reports the stop', async (t) => {
    const s = await setup(t);
    s.ctx.tizen = { application: { getCurrentApplication() { throw new Error('denied'); } } };
    const stops = recordStops(s);
    const p = outcome(s.player.play({ url: URL_SECRET, fullscreen: true, item: ITEM }));
    await settle();
    const hidden = s.deps.loadingHidden;
    pressKey(s, 10182);
    assert.deepEqual(await p, { ok: true });
    await settle();
    t.mock.timers.tick(0);
    await settle();
    assert.equal(count(s.m, 'close'), 1);
    assert.equal(s.deps.loadingHidden, hidden + 1);
    assert.deepEqual(stops, [s.player]);
    assert.equal(fired(s, 'stopped').length, 1);
    releaseKey(s, 10182);
    assert.equal(isUnblocked(s), true);
});

test('Exit during the restart gap stops playback before the application exits', async (t) => {
    const s = await setupRestart(t);
    const order = [];
    installTizen(s, order);
    recordStopsInto(s, order);
    await restartFullscreen(s);
    const closes = count(s.m, 'close');
    pressKey(s, 10182, 'Exit');
    await settle();
    t.mock.timers.tick(0);
    assert.deepEqual(order, ['stop', 'exit']);
    await assertRestartGapStopped(s, t, closes);
});

test('Exit is not handled when nothing is blocked', async (t) => {
    const s = await setup(t);
    const exits = installTizen(s);
    await startPlayback(s, { item: ITEM });
    const ev = pressKey(s, 10182, 'Exit');
    assert.equal(ev.stopped, false);
    await settle();
    t.mock.timers.tick(0);
    assert.deepEqual(exits, []);
    assert.equal(count(s.m, 'close'), 0);
});

// Back in the retry gap, then the user plays on; playbackManager's changeStream retry is still in flight.
async function backInRetryGap(s) {
    recordStops(s);
    await failStartup(s, ITEM, { fullscreen: true });
    pressKey(s, 10009);
    releaseKey(s, 10009);
    assert.equal(isUnblocked(s), true);
}

async function assertLateRetrySwallowed(s, t) {
    const opens = count(s.m, 'open');
    const closes = count(s.m, 'close');
    const playing = fired(s, 'playing').length;
    const stopped = fired(s, 'stopped').length;
    // Not awaited: a retry that wrongly opens AVPlay would never settle.
    let result = null;
    outcome(s.player.play(RETRY)).then((r) => { result = r; });
    await settle();
    assert.deepEqual(result, { ok: true });
    t.mock.timers.tick(0);
    await settle();
    assert.equal(count(s.m, 'open'), opens);
    assert.equal(count(s.m, 'close'), closes);
    assert.equal(fired(s, 'playing').length, playing);
    // The user's playback is active, so no stop is reported for the dropped retry.
    assert.equal(fired(s, 'stopped').length, stopped);
    assert.equal(s.player.paused(), false);
}

test('after Back in the retry gap a replay of the item plays and the late retry cannot replace it', async (t) => {
    const s = await setupFallback(t);
    await backInRetryGap(s);
    const opens = count(s.m, 'open');
    await startPlayback(s, { fullscreen: true, item: ITEM });
    assert.equal(count(s.m, 'open'), opens + 1);
    await assertLateRetrySwallowed(s, t);
});

test('after Back in the retry gap the next item plays and the late retry cannot replace it', async (t) => {
    const s = await setupFallback(t);
    await backInRetryGap(s);
    await startPlayback(s, { fullscreen: true, item: OTHER });
    await assertLateRetrySwallowed(s, t);
});

test('a restart of the replayed item within 30 s of Back in the retry gap still plays', async (t) => {
    const s = await setupFallback(t);
    s.seeks = [];
    s.deps.playbackManager.seek = function (ticks, player) { s.seeks.push([ticks, player]); };
    await backInRetryGap(s);
    // PROGRESSIVE is the same item; its restart play carries resetSubtitleOffset false.
    await restartFullscreen(s);
    const opens = count(s.m, 'open');
    await startPlayback(s, FS_RESTARTED);
    assert.equal(count(s.m, 'open'), opens + 1);
    t.mock.timers.tick(20000);
    await settle();
    assert.equal(fired(s, 'error').length, 0);
});

test('a dropped late retry reports no stop when playbackManager no longer holds the player', async (t) => {
    const s = await setupFallback(t);
    holdCurrentPlayer(s, { player: null });
    await backInRetryGap(s);
    const stopped = fired(s, 'stopped').length;
    let result = null;
    outcome(s.player.play(RETRY)).then((r) => { result = r; });
    await settle();
    assert.deepEqual(result, { ok: true });
    t.mock.timers.tick(0);
    assert.equal(fired(s, 'stopped').length, stopped);
});

test('the cancelled retry mark expires after 30 s', async (t) => {
    const s = await setupFallback(t);
    const clock = fakeClock(s);
    await backInRetryGap(s);
    clock.now += 30001;
    const opens = count(s.m, 'open');
    s.player.play(RETRY);
    await settle();
    await passCloseWait(s, opens);
    assert.equal(count(s.m, 'open'), opens + 1);
});

test('the cancelled retry mark still holds just before 30 s', async (t) => {
    const s = await setupFallback(t);
    const clock = fakeClock(s);
    await backInRetryGap(s);
    clock.now += 29999;
    const opens = count(s.m, 'open');
    let result = null;
    outcome(s.player.play(RETRY)).then((r) => { result = r; });
    await settle();
    assert.deepEqual(result, { ok: true });
    assert.equal(count(s.m, 'open'), opens);
});

// playbackManager ignores a stop while it changes the stream (onPlaybackStopped returns on
// isChangingStream) and keeps the player as current; a handled stop removes it.
// pm.stop keeps the current item; a new item's onPlaybackChanging clears it (holds.item = null).
function holdCurrentPlayer(s, holds) {
    s.deps.playbackManager.getCurrentPlayer = function () { return holds.player; };
    s.deps.playbackManager.currentItem = function (player) {
        if (!player || player !== holds.player || holds.item === null) {
            return null;
        }
        return holds.item || { Id: 'item-1' };
    };
}

test('Back in the restart gap while playbackManager ignores the stop reports one stop after the late play', async (t) => {
    const s = await setupRestart(t);
    const holds = { player: s.player };
    holdCurrentPlayer(s, holds);
    recordStops(s);
    await restartFullscreen(s);
    pressKey(s, 10009);
    await settle();
    assert.equal(fired(s, 'stopped').length, 1);
    assert.deepEqual(await outcome(s.player.play(Object.assign({}, FS_RESTARTED))), { ok: true });
    assert.equal(fired(s, 'stopped').length, 1);
    t.mock.timers.tick(0);
    assert.equal(fired(s, 'stopped').length, 2);
    t.mock.timers.tick(1000);
    assert.equal(fired(s, 'stopped').length, 2);
});

test('a cancelled late restart reports no second stop when playbackManager already removed the player', async (t) => {
    const s = await setupRestart(t);
    const holds = { player: s.player };
    holdCurrentPlayer(s, holds);
    recordStops(s);
    await restartFullscreen(s);
    pressKey(s, 10009);
    await settle();
    holds.player = null;
    assert.deepEqual(await outcome(s.player.play(Object.assign({}, FS_RESTARTED))), { ok: true });
    t.mock.timers.tick(0);
    assert.equal(fired(s, 'stopped').length, 1);
});

test('a cancelled late restart reports no stop once a new playback is active', async (t) => {
    const s = await setupRestart(t);
    const holds = { player: s.player };
    holdCurrentPlayer(s, holds);
    recordStops(s);
    await restartFullscreen(s);
    pressKey(s, 10009);
    await settle();
    assert.deepEqual(await outcome(s.player.play(Object.assign({}, FS_RESTARTED))), { ok: true });
    s.player.play(Object.assign({}, OTHER_STREAM, { fullscreen: true }));
    t.mock.timers.tick(0);
    assert.equal(fired(s, 'stopped').length, 1);
});

// The OSD skip buttons and media keys call fastForward/rewind (playbackmanager.js
// fastForward/rewind); presses within 1 s are one seek.
const SEEKABLE_ITEM = { url: URL_SECRET, playMethod: 'DirectPlay', item: { Id: 'item-1', RunTimeTicks: RUNTIME_TICKS } };

function timeupdates(s) {
    return fired(s, 'timeupdate').length;
}

test('five quick fastForward presses on a progressive transcode restart the stream once at the sum', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.m.setCurrentTime(5000);
    for (let i = 0; i < 5; i++) {
        s.player.fastForward(30000);
        s.t.mock.timers.tick(200);
    }
    await settle();
    assert.equal(s.seeks.length, 0);
    // playbackManager adds the 30 s offset to the getter: 35 s + 150 s absolute.
    assert.equal(s.player.currentTime(), 155000);
    s.t.mock.timers.tick(1000);
    await settle();
    assert.equal(s.seeks.length, 1);
    assert.equal(s.seeks[0][0], 1850000000);
    assert.equal(s.seeks[0][1], s.player);
    assert.deepEqual(seekTargets(s.m), []);
    assert.deepEqual(s.m.illegal, []);
});

test('quick presses fire timeupdate at most once per 250 ms', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.t.mock.timers.tick(1000);
    const before = timeupdates(s);
    for (let i = 0; i < 10; i++) {
        s.player.fastForward(30000);
        s.t.mock.timers.tick(50);
    }
    // 10 presses in 500 ms.
    assert.ok(timeupdates(s) - before <= 2, 'timeupdates: ' + (timeupdates(s) - before));
    assert.equal(s.player.currentTime(), 300000);
});

test('a coalesced seek waits 1 s after the last press', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.player.fastForward(30000);
    s.t.mock.timers.tick(900);
    s.player.fastForward(30000);
    s.t.mock.timers.tick(900);
    await settle();
    assert.equal(s.seeks.length, 0);
    s.t.mock.timers.tick(100);
    await settle();
    assert.equal(s.seeks.length, 1);
});

test('rewind below the start of the item seeks to 0', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.m.setCurrentTime(5000);
    s.player.rewind(60000);
    s.t.mock.timers.tick(1000);
    await settle();
    assert.equal(s.seeks.length, 1);
    assert.equal(s.seeks[0][0], 0);
});

test('fastForward past the end stops 5 s before the run time', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    const runMs = RUNTIME_TICKS / 10000;
    // 50 s before the end of the item; the stream starts 30 s in.
    s.m.setCurrentTime(runMs - 50000 - 30000);
    s.player.fastForward(30000);
    // 20 s before the end: short of the 5 s margin, so not clamped.
    assert.equal(s.player.currentTime(), runMs - 20000 - 30000);
    s.player.fastForward(30000);
    assert.equal(s.player.currentTime(), runMs - 5000 - 30000);
    s.t.mock.timers.tick(1000);
    await settle();
    assert.equal(s.seeks.length, 1);
    assert.equal(s.seeks[0][0], RUNTIME_TICKS - 50000000);
});

test('quick fastForward presses on a seekable stream make one native seek to the sum', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, SEEKABLE_ITEM);
    s.m.setCurrentTime(5000);
    s.player.fastForward(30000);
    s.player.fastForward(30000);
    s.player.rewind(10000);
    await settle();
    assert.deepEqual(seekTargets(s.m), []);
    assert.equal(s.player.currentTime(), 55000);
    s.t.mock.timers.tick(1000);
    await settle();
    assert.deepEqual(seekTargets(s.m), [55000]);
    s.m.resolveSeek();
    await settle();
    assert.equal(s.seeks.length, 0);
    assert.equal(s.player.currentTime(), 55000);
    assert.deepEqual(s.m.illegal, []);
});

test('presses that add up to no move send no seek', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.m.setCurrentTime(5000);
    s.player.fastForward(30000);
    s.player.rewind(30000);
    s.t.mock.timers.tick(1000);
    await settle();
    assert.equal(s.seeks.length, 0);
    assert.equal(s.player.currentTime(), 5000);
});

test('stop before the coalesced seek fires drops the pending target', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.m.setCurrentTime(5000);
    s.player.fastForward(30000);
    assert.equal(s.player.currentTime(), 35000);
    s.player.stop();
    // The last played position, not the unsent target.
    assert.equal(s.player.currentTime(), 5000);
    s.t.mock.timers.tick(1000);
    await settle();
    assert.equal(s.seeks.length, 0);
    assert.deepEqual(seekTargets(s.m), []);
});

test('a new play drops a pending coalesced seek', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.player.fastForward(30000);
    await startPlayback(s, { url: 'http://host/videos/2/stream.mkv', playMethod: 'DirectPlay', item: { Id: 'item-2' } });
    s.m.setCurrentTime(1000);
    assert.equal(s.player.currentTime(), 1000);
    s.t.mock.timers.tick(1000);
    await settle();
    assert.equal(s.seeks.length, 0);
    assert.deepEqual(seekTargets(s.m), []);
});

test('a native error drops a pending coalesced seek', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, SEEKABLE_ITEM);
    s.m.setCurrentTime(5000);
    s.player.fastForward(30000);
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    await settle();
    assert.equal(fired(s, 'error').length, 1);
    assert.equal(s.player.currentTime(), 5000);
    s.t.mock.timers.tick(1000);
    await settle();
    assert.deepEqual(seekTargets(s.m), []);
});

test('a stream change by playbackManager drops a pending coalesced seek', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.m.setCurrentTime(5000);
    s.player.fastForward(30000);
    // changeStream asks for the profile before its PlaybackInfo request (audio change, slider seek).
    await s.player.getDeviceProfile(PROGRESSIVE.item);
    assert.equal(s.player.currentTime(), 5000);
    s.t.mock.timers.tick(1000);
    await settle();
    assert.equal(s.seeks.length, 0);
});

test('hiding the app drops a pending coalesced seek, and a press while hidden sends nothing', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.m.setCurrentTime(5000);
    s.player.fastForward(30000);
    setHidden(s, true);
    await settle();
    assert.equal(s.player.currentTime(), 5000);
    s.player.fastForward(30000);
    s.t.mock.timers.tick(1000);
    await settle();
    assert.equal(s.seeks.length, 0);
});

test('fastForward during startup is ignored without throwing', async (t) => {
    const s = await setupRestart(t);
    const p = outcome(s.player.play(Object.assign({}, PROGRESSIVE)));
    await settle();
    await passCloseWait(s, 0);
    assert.doesNotThrow(() => s.player.fastForward(30000));
    assert.doesNotThrow(() => s.player.rewind(30000));
    s.m.resolvePrepare();
    await settle();
    s.m.fire('oncurrentplaytime', s.m.api.getCurrentTime());
    assert.deepEqual(await p, { ok: true });
    s.t.mock.timers.tick(1000);
    await settle();
    assert.equal(s.seeks.length, 0);
    assert.deepEqual(seekTargets(s.m), []);
});

test('fastForward during the restart gap is ignored', async (t) => {
    const s = await setupRestart(t);
    await restartOnError(s);
    const position = s.player.currentTime();
    s.player.fastForward(30000);
    assert.equal(s.player.currentTime(), position);
    s.t.mock.timers.tick(1000);
    await settle();
    assert.equal(s.seeks.length, 1);
});

test('a coalesced seek while paused restarts the stream and pauses the new one', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.m.setCurrentTime(5000);
    s.player.pause();
    await settle();
    s.player.fastForward(30000);
    s.t.mock.timers.tick(1000);
    await settle();
    assert.equal(s.seeks.length, 1);
    assert.equal(s.seeks[0][0], 650000000);
    assert.equal(s.player.paused(), true);
    assert.equal(fired(s, 'pause').length, 1);
    assert.equal(fired(s, 'unpause').length, 0);
    await startPlayback(s, RESTARTED);
    await settle();
    assert.equal(count(s.m, 'pause'), 2);
    assert.equal(s.player.paused(), true);
    assert.deepEqual(s.m.illegal, []);
});

test('a coalesced seek does not count toward the 60 s failure restart window', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    s.player.fastForward(30000);
    s.t.mock.timers.tick(1000);
    await settle();
    assert.equal(s.seeks.length, 1);
    await startPlayback(s, RESTARTED);
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    await settle();
    assert.equal(s.seeks.length, 2);
    assert.equal(fired(s, 'error').length, 0);
});

test('an absolute seek replaces a pending coalesced seek', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, SEEKABLE_ITEM);
    s.m.setCurrentTime(5000);
    s.player.fastForward(30000);
    s.player.currentTime(10000);
    assert.equal(s.player.currentTime(), 10000);
    await settle();
    assert.deepEqual(seekTargets(s.m), [10000]);
    s.m.resolveSeek();
    await settle();
    s.t.mock.timers.tick(1000);
    await settle();
    assert.deepEqual(seekTargets(s.m), [10000]);
    assert.equal(s.player.currentTime(), 10000);
});

test('an arrow key during the restart of a coalesced seek is swallowed and seeks nothing more', async (t) => {
    const s = await setupRestart(t);
    const stops = recordStops(s);
    await startPlayback(s, FS_PROGRESSIVE);
    s.m.fire('oncurrentplaytime', s.m.api.getCurrentTime() + 500);
    assert.equal(isUnblocked(s), true);
    s.player.fastForward(30000);
    s.t.mock.timers.tick(1000);
    await settle();
    assert.equal(s.seeks.length, 1);
    assert.equal(isBlocked(s), true);
    const ev = pressKey(s, 39, 'ArrowRight');
    assert.equal(ev.stopped, true);
    s.t.mock.timers.tick(1000);
    await settle();
    assert.equal(s.seeks.length, 1);
    assert.equal(stops.length, 0);
    assert.equal(isBlocked(s), true);
});

test('a rewind at the start of the item sends no seek', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, Object.assign({}, PROGRESSIVE, { playerStartPositionTicks: 0, transcodingOffsetTicks: 0 }));
    s.m.setCurrentTime(0);
    s.player.rewind(10000);
    s.t.mock.timers.tick(1000);
    await settle();
    assert.equal(s.seeks.length, 0);
});

// jellyfin-web's OSD slider collects arrow steps itself (emby-slider.js keyboardDragging), but
// the OSD rewrites the slider value on each timeupdate (video/index.js updateTimeDisplay).
// Both TV paths focus the slider (showOsd(nowPlayingPositionSlider)); each step fires input.
function osdSlider(dragging) {
    const el = { keyboardDragging: dragging, classList: fakeClassList() };
    el.classList.add('osdPositionSlider');
    return el;
}

function focus(s, el) {
    s.ctx.document.activeElement = el;
}

// A keyboard step as emby-slider.js makes it: keyboardDragging set, then an input event.
function step(s, el) {
    el.keyboardDragging = true;
    const ev = { type: 'input', target: el };
    s.ctx.document.listeners.filter((l) => l.type === 'input').forEach((l) => l.fn(ev));
}

async function sliderSetup(t) {
    const s = await setup(t);
    s.clock = fakeClock(s);
    await startPlayback(s);
    s.t.mock.timers.tick(1000);
    return s;
}

// One playtime every 300 ms, past the 250 ms gate; returns the timeupdates they fired.
function playtimes(s, n, each) {
    const before = timeupdates(s);
    for (let i = 0; i < n; i++) {
        if (each) {
            each();
        }
        s.m.fire('oncurrentplaytime', s.clock.now % 100000);
        s.clock.now += 300;
        s.t.mock.timers.tick(300);
    }
    return timeupdates(s) - before;
}

test('no timeupdate while the focused OSD slider takes keyboard steps, also for 3 s', async (t) => {
    const s = await sliderSetup(t);
    const slider = osdSlider(false);
    focus(s, slider);
    assert.equal(playtimes(s, 10, () => step(s, slider)), 0);
    slider.keyboardDragging = false;
    assert.equal(playtimes(s, 4), 4);
});

// emby-slider.js shares one finish timer between sliders, so a volume step can leave the flag set.
test('a stale keyboard-dragging flag stops holding back timeupdate 1.5 s after the last step', async (t) => {
    const s = await sliderSetup(t);
    const slider = osdSlider(false);
    focus(s, slider);
    step(s, slider);
    // Held back at 0-1200 ms after the step, flowing from 1500 ms.
    assert.equal(playtimes(s, 10), 5);
    // A new real drag holds it back again.
    assert.equal(playtimes(s, 4, () => step(s, slider)), 0);
});

test('a keyboard-dragging OSD slider without focus does not hold back timeupdate', async (t) => {
    const s = await sliderSetup(t);
    const slider = osdSlider(false);
    focus(s, null);
    assert.equal(playtimes(s, 4, () => step(s, slider)), 4);
});

test('a cached OSD slider that is not focused does not hold back timeupdate', async (t) => {
    const s = await sliderSetup(t);
    const cached = osdSlider(false);
    focus(s, osdSlider(false));
    assert.equal(playtimes(s, 4, () => step(s, cached)), 4);
});

test('input from an element that is not the OSD position slider is ignored', async (t) => {
    const s = await sliderSetup(t);
    const volume = { keyboardDragging: false, classList: fakeClassList() };
    volume.classList.add('osdVolumeSlider');
    focus(s, volume);
    assert.equal(playtimes(s, 4, () => step(s, volume)), 4);
});

test('timeupdate fires when no slider exists or the focus lookup throws', async (t) => {
    const s = await sliderSetup(t);
    focus(s, null);
    assert.equal(playtimes(s, 1), 1);
    step(s, osdSlider(false));
    Object.defineProperty(s.ctx.document, 'activeElement', { get() { throw new Error('detached'); }, configurable: true });
    assert.equal(playtimes(s, 1), 1);
});

test('destroy forgets the last slider step', async (t) => {
    const s = await sliderSetup(t);
    const slider = osdSlider(false);
    focus(s, slider);
    step(s, slider);
    await s.player.destroy();
    await startPlayback(s);
    s.t.mock.timers.tick(1000);
    assert.equal(playtimes(s, 1), 1);
});

// Each press is clamped as the OSD shows it, so the next press starts from the shown position.
test('a rewind clamped at 0 then a forward press seeks from 0', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, Object.assign({}, PROGRESSIVE, { playerStartPositionTicks: 0, transcodingOffsetTicks: 0 }));
    s.m.setCurrentTime(3000);
    s.player.rewind(15000);
    assert.equal(s.player.currentTime(), 0);
    s.player.fastForward(15000);
    assert.equal(s.player.currentTime(), 15000);
    s.t.mock.timers.tick(1000);
    await settle();
    assert.equal(s.seeks.length, 1);
    assert.equal(s.seeks[0][0], 150000000);
});

test('a fastForward clamped at the end then a rewind seeks back from the clamp', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, PROGRESSIVE);
    const runMs = RUNTIME_TICKS / 10000;
    // 8 s before the end; the stream starts 30 s in.
    s.m.setCurrentTime(runMs - 8000 - 30000);
    s.player.fastForward(15000);
    assert.equal(s.player.currentTime(), runMs - 5000 - 30000);
    s.player.rewind(15000);
    assert.equal(s.player.currentTime(), runMs - 20000 - 30000);
    s.t.mock.timers.tick(1000);
    await settle();
    assert.equal(s.seeks.length, 1);
    assert.equal(s.seeks[0][0], RUNTIME_TICKS - 200000000);
});

test('a burst clamped at 0 on the way seeks from the clamp', async (t) => {
    const s = await setupRestart(t);
    await startPlayback(s, Object.assign({}, PROGRESSIVE, { playerStartPositionTicks: 0, transcodingOffsetTicks: 0 }));
    s.m.setCurrentTime(3000);
    s.player.rewind(15000);
    s.player.fastForward(30000);
    s.t.mock.timers.tick(1000);
    await settle();
    assert.equal(s.seeks.length, 1);
    assert.equal(s.seeks[0][0], 300000000);
});

test('a restart keeps the poster of the play it restarts, though the new play names another', async (t) => {
    const s = await setupRestart(t);
    await restartFullscreen(s, Object.assign({ backdropUrl: POSTER }, FS_PROGRESSIVE));
    const p = outcome(s.player.play(Object.assign({ backdropUrl: 'http://host/other.jpg' }, FS_RESTARTED)));
    await settle();
    assert.equal(blockerView(s).poster, 'url("' + POSTER + '")');
    s.player.stop();
    await p;
});

// playbackManager clears isChangingStream only after the restart's play() resolves and ignores a
// stopped before that (playbackmanager.js onPlaybackStopped), keeping the dead player current.
test('stop during the startup of a restart reports the stop again once playbackManager can take it', async (t) => {
    const s = await setupRestart(t);
    const holds = { player: s.player };
    holdCurrentPlayer(s, holds);
    await restartOnError(s);
    const p = outcome(s.player.play(Object.assign({}, RESTARTED)));
    await settle();
    const containers = seedTransparentPage(s);
    s.player.stop();
    assert.equal(fired(s, 'stopped').length, 1);
    assert.deepEqual(await p, { ok: true });
    s.t.mock.timers.tick(0);
    assert.equal(fired(s, 'stopped').length, 2);
    s.t.mock.timers.tick(1000);
    assert.equal(fired(s, 'stopped').length, 2);
    await s.player.destroy();
    assertPageOpaque(s, containers);
});

test('stop during the startup of a restart reports one stop when playbackManager took the first', async (t) => {
    const s = await setupRestart(t);
    const holds = { player: s.player };
    holdCurrentPlayer(s, holds);
    await restartOnError(s);
    const p = outcome(s.player.play(Object.assign({}, RESTARTED)));
    await settle();
    s.player.stop();
    holds.player = null;
    await p;
    s.t.mock.timers.tick(0);
    assert.equal(fired(s, 'stopped').length, 1);
});

test('stop during the startup of a restart reports no second stop once another item is starting', async (t) => {
    const s = await setupRestart(t);
    const holds = { player: s.player };
    holdCurrentPlayer(s, holds);
    await restartOnError(s);
    const p = outcome(s.player.play(Object.assign({}, RESTARTED)));
    await settle();
    s.player.stop();
    // onPlaybackChanging cleared the stream info but kept this player current.
    holds.item = null;
    await p;
    s.t.mock.timers.tick(0);
    assert.equal(fired(s, 'stopped').length, 1);
});

// A React home or library page unmounts before viewContainer attaches the video page.
test('an empty page container is not the video page; the attached video page is', async (t) => {
    const s = await setup(t);
    const pages = osdPages(s);
    pages.hideDetails();
    await startPlayback(s, { fullscreen: true });
    s.m.fire('oncurrentplaytime', 300);
    assert.equal(revealed(s), false);
    assert.equal(pageWaitListeners(s).length, 1);
    pages.addVideo();
    leavePage(s, 'viewshow');
    assert.equal(revealed(s), true);
    await s.player.stop();
});

test('Back during the video page wait never reveals, also not when the 6 s wait would end', async (t) => {
    const s = await setup(t);
    const reveals = countReveals(s);
    osdPages(s);
    // playbackManager's stop is still in flight.
    const stops = [];
    s.deps.playbackManager.stop = function (player) { stops.push(player); };
    await startPlayback(s, { fullscreen: true, item: ITEM });
    s.m.fire('oncurrentplaytime', 300);
    assert.equal(pageWaitListeners(s).length, 1);
    pressKey(s, 10009);
    await settle();
    assert.deepEqual(stops, [s.player]);
    assert.equal(pageWaitListeners(s).length, 0);
    s.t.mock.timers.tick(10000);
    await settle();
    assert.equal(revealed(s), false);
    assert.equal(reveals.n, 0);
    releaseKey(s, 10009);
    await s.player.stop();
});

test('a failed showVideoOsd shows a confirmed picture without waiting for the video page', async (t) => {
    const s = await setup(t);
    osdPages(s);
    s.deps.appRouter.showVideoOsd = function () { s.deps.osdShown++; return Promise.reject(new Error('router')); };
    await startPlayback(s, { fullscreen: true });
    s.m.fire('oncurrentplaytime', 300);
    await settle();
    assert.equal(s.deps.osdShown, 1);
    assert.equal(revealed(s), true);
    assert.equal(pageWaitListeners(s).length, 0);
    await s.player.stop();
});

test('a failed showVideoOsd ends a page wait already running', async (t) => {
    const s = await setup(t);
    osdPages(s);
    let rejectOsd;
    s.deps.appRouter.showVideoOsd = function () {
        return new Promise(function (resolve, reject) { rejectOsd = reject; });
    };
    await startPlayback(s, { fullscreen: true });
    s.m.fire('oncurrentplaytime', 300);
    assert.equal(revealed(s), false);
    rejectOsd(new Error('router'));
    await settle();
    assert.equal(revealed(s), true);
    assert.equal(pageWaitListeners(s).length, 0);
    await s.player.stop();
});

test('a hide during the video page wait reveals nothing while hidden; visible shows the picture', async (t) => {
    const s = await setup(t);
    const pages = osdPages(s);
    await startPlayback(s, { fullscreen: true });
    s.m.fire('oncurrentplaytime', 300);
    setHidden(s, true);
    await settle();
    assert.equal(pageWaitListeners(s).length, 0);
    pages.addVideo();
    pages.hideDetails();
    s.t.mock.timers.tick(10000);
    await settle();
    assert.equal(revealed(s), false);
    setHidden(s, false);
    await settle();
    assert.equal(revealed(s), true);
    await s.player.stop();
});

test('a hide during the video page wait re-enters the wait on visible while the details page stays', async (t) => {
    const s = await setup(t);
    osdPages(s);
    await startPlayback(s, { fullscreen: true });
    s.m.fire('oncurrentplaytime', 300);
    setHidden(s, true);
    await settle();
    setHidden(s, false);
    await settle();
    assert.equal(revealed(s), false);
    assert.equal(pageWaitListeners(s).length, 1);
    s.t.mock.timers.tick(6000);
    await settle();
    assert.equal(revealed(s), true);
    await s.player.stop();
});

test('a hide before the picture is confirmed re-arms the 10 s picture backstop on visible', async (t) => {
    const s = await setup(t);
    await startPlayback(s);
    setHidden(s, true);
    await settle();
    s.t.mock.timers.tick(10000);
    await settle();
    assert.equal(revealed(s), false);
    setHidden(s, false);
    await settle();
    s.t.mock.timers.tick(10000);
    await settle();
    assert.equal(revealed(s), true);
    await s.player.stop();
});

test('a first frame found by polling that enters the page wait arms no 10 s picture backstop', async (t) => {
    const s = await setup(t);
    osdPages(s);
    const [p] = await reachPlaying(s, { fullscreen: true });
    await pollTo(t, s, 0);
    await pollTo(t, s, 400);
    await pollTo(t, s, 900);
    assert.deepEqual(await p, { ok: true });
    assert.equal(revealed(s), false);
    assert.equal(pageWaitListeners(s).length, 1);
    assert.equal(s.player._revealTimer, null);
    await s.player.stop();
});

test('a pause during the video page wait is revealed by a poll tick once the video page shows', async (t) => {
    const s = await setup(t);
    const pages = osdPages(s);
    await startPlayback(s, { fullscreen: true });
    s.player.pause();
    await settle();
    assert.equal(s.player.paused(), true);
    assert.equal(revealed(s), false);
    assert.equal(pageWaitListeners(s).length, 1);
    pages.addVideo();
    pages.hideDetails();
    s.t.mock.timers.tick(500);
    await settle();
    assert.equal(revealed(s), true);
    await s.player.stop();
});

test('a restart during the video page wait ends the wait and its new stream still reveals', async (t) => {
    const s = await setupRestart(t);
    const pages = osdPages(s);
    await startPlayback(s, FS_PROGRESSIVE);
    s.m.fire('oncurrentplaytime', s.m.api.getCurrentTime() + 500);
    assert.equal(pageWaitListeners(s).length, 1);
    s.m.setCurrentTime(5000);
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    await settle();
    s.t.mock.timers.tick(0);
    await settle();
    assert.equal(s.seeks.length, 1);
    assert.equal(pageWaitListeners(s).length, 0);
    // The old wait's 6 s would have ended here; the restart keeps its blocker.
    s.t.mock.timers.tick(6000);
    await settle();
    assert.equal(isBlocked(s), true);
    assert.equal(revealed(s), false);
    pages.addVideo();
    pages.hideDetails();
    await startPlayback(s, FS_RESTARTED);
    s.m.fire('oncurrentplaytime', s.m.api.getCurrentTime() + 500);
    assert.equal(revealed(s), true);
    assert.equal(isUnblocked(s), true);
    await s.player.stop();
});

test('a restart while hidden during the page wait keeps its blocker up on visible', async (t) => {
    const s = await setupRestart(t);
    const pages = osdPages(s);
    await startPlayback(s, FS_PROGRESSIVE);
    s.m.fire('oncurrentplaytime', s.m.api.getCurrentTime() + 500);
    assert.equal(pageWaitListeners(s).length, 1);
    setHidden(s, true);
    await settle();
    s.m.setCurrentTime(5000);
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    await settle();
    s.t.mock.timers.tick(0);
    await settle();
    assert.equal(s.seeks.length, 1);
    pages.addVideo();
    pages.hideDetails();
    setHidden(s, false);
    await settle();
    assert.equal(isBlocked(s), true);
    assert.equal(revealed(s), false);
    await startPlayback(s, FS_RESTARTED);
    s.m.fire('oncurrentplaytime', s.m.api.getCurrentTime() + 500);
    assert.equal(revealed(s), true);
    assert.equal(isUnblocked(s), true);
    await s.player.stop();
});

test('a close after error during the page wait ends it, with no picture shown afterwards', async (t) => {
    const s = await setup(t);
    osdPages(s);
    await startPlayback(s, { fullscreen: true });
    s.m.fire('oncurrentplaytime', 300);
    assert.equal(pageWaitListeners(s).length, 1);
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    s.t.mock.timers.tick(0);
    await settle();
    assert.equal(count(s.m, 'close'), 1);
    assert.equal(pageWaitListeners(s).length, 0);
    s.t.mock.timers.tick(10000);
    await settle();
    const events = s.ctx.JellyfinTizen.diagnostics.timeline().map((e) => e.event);
    assert.equal(events.indexOf('picture shown'), -1);
    assert.equal(revealed(s), false);
    await s.player.stop();
});
