import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from '../helpers/sandbox.js';
import { createAvplayMock } from '../helpers/mocks.js';

function setup(mockOptions, sessionOpts) {
    const m = createAvplayMock(Object.assign({ strict: true }, mockOptions || {}));
    const ctx = loadScripts(['src/core/log.js', 'src/avplay/session.js']);
    const session = new ctx.JellyfinTizen.AvplaySession(m.api, sessionOpts);
    return { m, ctx, session };
}

// Promises come from the sandbox realm; reduce outcomes to primitives before asserting.
function outcome(p) {
    return p.then(() => ({ ok: true }), (e) => ({ ok: false, name: e && e.name }));
}

function flush() {
    return new Promise((resolve) => setImmediate(resolve));
}

function names(m) {
    return m.calls.map((c) => c[0]);
}

async function openAndPrepare(s, listener) {
    s.session.open('http://host/Videos/1/stream?api_key=secret', listener || {});
    const p = s.session.prepare();
    await flush();
    s.m.resolvePrepare();
    await p;
}

test('drops callbacks from an older generation', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    const seenA = [];
    const seenB = [];
    await s.session.open('http://host/a', { oncurrentplaytime(ms) { seenA.push(ms); } });
    const listenerA = s.m.calls.filter((c) => c[0] === 'setListener')[0][1][0];
    const genA = s.session.generation();
    const openedB = s.session.open('http://host/b', { oncurrentplaytime(ms) { seenB.push(ms); } });
    await flush();
    t.mock.timers.tick(500);
    await openedB;
    assert.ok(s.session.generation() > genA);

    listenerA.oncurrentplaytime(1000);
    assert.deepEqual(seenA, []);
    assert.deepEqual(seenB, []);

    s.m.fire('oncurrentplaytime', 2000);
    assert.deepEqual(seenB, [2000]);
    assert.deepEqual(s.m.illegal, []);
});

test('open sets the listener in IDLE, right after open', async () => {
    const s = setup();
    await s.session.open('http://host/a', {});
    assert.deepEqual(names(s.m), ['open', 'setListener']);
    assert.equal(s.session.state(), 'IDLE');
});

test('open over a playing session stops and closes it first, then waits before the native open', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    await openAndPrepare(s);
    await s.session.play();
    const opened = s.session.open('http://host/b', {});
    await flush();
    assert.deepEqual(names(s.m).slice(-3), ['play', 'stop', 'close']);
    t.mock.timers.tick(500);
    await opened;
    assert.deepEqual(names(s.m).slice(-5), ['play', 'stop', 'close', 'open', 'setListener']);
    assert.deepEqual(s.m.illegal, []);
});

test('coalesces seeks while one is in flight', async () => {
    const s = setup();
    await openAndPrepare(s);
    await s.session.play();

    const p1 = outcome(s.session.seek(10000));
    const p2 = outcome(s.session.seek(20000));
    const p3 = outcome(s.session.seek(30000));
    const seeks = () => s.m.calls.filter((c) => c[0] === 'seekTo').map((c) => c[1][0]);
    assert.deepEqual(seeks(), [10000]);

    s.m.resolveSeek();
    await flush();
    assert.deepEqual(seeks(), [10000, 30000]);

    let p2Settled = false;
    p2.then(() => { p2Settled = true; });
    await flush();
    assert.equal(p2Settled, false);

    s.m.resolveSeek();
    assert.deepEqual(await Promise.all([p1, p2, p3]), [{ ok: true }, { ok: true }, { ok: true }]);
    assert.deepEqual(s.m.illegal, []);
});

test('a seek that never calls back times out and lets the queue continue', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    await openAndPrepare(s);
    await s.session.play();

    const seek = outcome(s.session.seek(5000));
    const pause = outcome(s.session.pause());
    t.mock.timers.tick(10000);
    assert.deepEqual(await seek, { ok: false, name: 'TimeoutError' });
    // The fake never left SEEKING, so strict mode rejects the queued pause like a device would.
    assert.deepEqual(await pause, { ok: false, name: 'InvalidStateError' });
});

test('prepare timeout rejects', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    await s.session.open('http://host/a', {});
    let settled = null;
    outcome(s.session.prepare()).then((o) => { settled = o; });

    t.mock.timers.tick(19999);
    await flush();
    assert.equal(settled, null);

    t.mock.timers.tick(1);
    await flush();
    assert.deepEqual(settled, { ok: false, name: 'TimeoutError' });

    s.m.resolvePrepare();
    await flush();
    assert.deepEqual(settled, { ok: false, name: 'TimeoutError' });
});

test('extendPrepare restarts the idle timer, the limit still ends the prepare', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup(null, { prepareTimeoutMs: 1000, prepareLimitMs: 2500 });
    s.session.extendPrepare();
    await s.session.open('http://host/a', {});
    let settled = null;
    let message = null;
    s.session.prepare().then(() => { settled = { ok: true }; }, (e) => {
        settled = { ok: false, name: e.name };
        message = e.message;
    });
    await flush();
    t.mock.timers.tick(900);
    s.session.extendPrepare();
    t.mock.timers.tick(900);
    s.session.extendPrepare();
    await flush();
    assert.equal(settled, null);
    t.mock.timers.tick(700);
    await flush();
    assert.deepEqual(settled, { ok: false, name: 'TimeoutError' });
    assert.equal(message, 'prepareAsync did not finish in time');
    s.session.extendPrepare();
});

test('without extendPrepare the idle timeout ends the prepare', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup(null, { prepareTimeoutMs: 1000, prepareLimitMs: 2500 });
    await s.session.open('http://host/a', {});
    let message = null;
    s.session.prepare().then(null, (e) => { message = e.message; });
    await flush();
    t.mock.timers.tick(1000);
    await flush();
    assert.equal(message, 'prepareAsync did not call back');
});

test('close twice calls native close once', async () => {
    const s = setup();
    await openAndPrepare(s);
    await s.session.play();
    await Promise.all([s.session.close(), s.session.close()]);
    await s.session.close();
    assert.equal(names(s.m).filter((n) => n === 'close').length, 1);
    assert.equal(names(s.m).filter((n) => n === 'stop').length, 1);
    assert.equal(s.session.state(), 'NONE');
    assert.deepEqual(s.m.illegal, []);
});

test('close after open calls native stop and close even when the native state reads NONE', async () => {
    const s = setup();
    await s.session.open('http://host/a', {});
    // AVPlay can report NONE while it still holds a stream, e.g. after a native error.
    s.m.setState('NONE');
    await s.session.close();
    assert.deepEqual(names(s.m).slice(-2), ['stop', 'close']);
    assert.deepEqual(s.m.illegal, []);
});

test('a close after a completed close makes no native call', async () => {
    const s = setup();
    await s.session.open('http://host/a', {});
    await s.session.close();
    const before = s.m.calls.length;
    await s.session.close();
    assert.equal(s.m.calls.length, before);
});

test('a first open never waits', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    s.session.open('http://host/a', {});
    assert.deepEqual(names(s.m), ['open', 'setListener']);
});

test('an open right after a close waits 500 ms before the native open', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    const opens = () => names(s.m).filter((n) => n === 'open').length;
    await s.session.open('http://host/a', {});
    await s.session.close();
    let done = false;
    s.session.open('http://host/b', {}).then(() => { done = true; });
    await flush();
    assert.equal(opens(), 1);
    t.mock.timers.tick(499);
    await flush();
    assert.equal(opens(), 1);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(opens(), 2);
    assert.equal(done, true);
    assert.deepEqual(s.m.illegal, []);
});

test('an open after a close that aborted a running prepare waits 1500 ms', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    const opens = () => names(s.m).filter((n) => n === 'open').length;
    await s.session.open('http://host/a', {});
    const prep = outcome(s.session.prepare());
    await flush();
    await s.session.close();
    assert.deepEqual(await prep, { ok: false, name: 'AbortError' });
    s.session.open('http://host/b', {});
    t.mock.timers.tick(1499);
    await flush();
    assert.equal(opens(), 1);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(opens(), 2);
});

test('an open after a close that followed a timed-out prepare waits 1500 ms', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup(null, { prepareTimeoutMs: 1000, prepareLimitMs: 5000 });
    const opens = () => names(s.m).filter((n) => n === 'open').length;
    await s.session.open('http://host/a', {});
    const prep = outcome(s.session.prepare());
    await flush();
    t.mock.timers.tick(1000);
    assert.deepEqual(await prep, { ok: false, name: 'TimeoutError' });
    await s.session.close();
    s.session.open('http://host/b', {});
    t.mock.timers.tick(1499);
    await flush();
    assert.equal(opens(), 1);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(opens(), 2);
});

test('a close during the wait after a close drops the waiting open', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    await s.session.open('http://host/a', {});
    await s.session.close();
    const waiting = outcome(s.session.open('http://host/b', {}));
    await flush();
    await s.session.close();
    assert.deepEqual(await waiting, { ok: false, name: 'AbortError' });
    t.mock.timers.tick(1500);
    await flush();
    assert.equal(names(s.m).filter((n) => n === 'open').length, 1);
    assert.equal(names(s.m).filter((n) => n === 'close').length, 1);
});

test('an open over a session with a running prepare closes at once and opens 1500 ms later', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    const opens = () => names(s.m).filter((n) => n === 'open').length;
    await s.session.open('http://host/a', {});
    const prep = outcome(s.session.prepare());
    await flush();
    s.session.open('http://host/b', {});
    assert.deepEqual(await prep, { ok: false, name: 'AbortError' });
    await flush();
    assert.deepEqual(names(s.m).slice(-2), ['stop', 'close']);
    assert.equal(opens(), 1);
    t.mock.timers.tick(1499);
    await flush();
    assert.equal(opens(), 1);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(opens(), 2);
    assert.deepEqual(s.m.illegal, []);
});

test('an open over a playing session closes at once and opens 500 ms later', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    const opens = () => names(s.m).filter((n) => n === 'open').length;
    await openAndPrepare(s);
    await s.session.play();
    s.session.open('http://host/b', {});
    await flush();
    assert.deepEqual(names(s.m).slice(-2), ['stop', 'close']);
    t.mock.timers.tick(499);
    await flush();
    assert.equal(opens(), 1);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(opens(), 2);
});

test('a failed native close keeps the session open, so a later close tries again', async () => {
    const s = setup();
    await s.session.open('http://host/a', {});
    const real = s.m.api.close;
    let throwsLeft = 1;
    s.m.api.close = function () {
        if (throwsLeft > 0) {
            throwsLeft--;
            const e = new Error('close failed');
            e.name = 'UnknownError';
            throw e;
        }
        return real.apply(this, arguments);
    };
    assert.equal(await s.session.close(), false);
    assert.equal(await s.session.close(), true);
    assert.equal(names(s.m).filter((n) => n === 'close').length, 1);
    assert.equal(s.session.state(), 'NONE');
});

test('restore on a closed session resolves false without a native call', async () => {
    const s = setup();
    await openAndPrepare(s);
    await s.session.play();
    await s.session.suspend();
    await s.session.close();
    assert.equal(await s.session.restore(), false);
    assert.equal(names(s.m).indexOf('restore'), -1);
});

test('a close from inside a listener callback runs the native close on the next tick', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    let closed = null;
    await s.session.open('http://host/a', {
        onerror() { closed = s.session.close(); }
    });
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    await flush();
    assert.equal(names(s.m).indexOf('close'), -1);
    t.mock.timers.tick(0);
    assert.equal(await closed, true);
    assert.deepEqual(names(s.m).slice(-2), ['stop', 'close']);
});

test('a native open that throws is followed by a best-effort close and leaves the session closed', async () => {
    const s = setup();
    s.m.api.open = function () {
        s.m.calls.push(['open', []]);
        const e = new Error('open failed');
        e.name = 'UnknownError';
        throw e;
    };
    assert.deepEqual(await outcome(s.session.open('http://host/a', {})), { ok: false, name: 'UnknownError' });
    assert.deepEqual(names(s.m), ['open', 'close']);
    assert.equal(await s.session.close(), false);
    assert.deepEqual(names(s.m), ['open', 'close']);
});

test('a failed open whose best-effort close also fails leaves the session open for a later close', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    await s.session.open('http://host/a', {});
    let closeAttempts = 0;
    s.m.api.close = function () {
        closeAttempts++;
        const e = new Error('close failed');
        e.name = 'UnknownError';
        throw e;
    };
    s.m.api.open = function () {
        const e = new Error('open refused');
        e.name = 'UnknownError';
        throw e;
    };
    const b = outcome(s.session.open('http://host/b', {}));
    await flush();
    assert.equal(closeAttempts, 1);
    t.mock.timers.tick(500);
    assert.deepEqual(await b, { ok: false, name: 'UnknownError' });
    assert.equal(closeAttempts, 2);
    assert.equal(await s.session.close(), false);
    assert.equal(closeAttempts, 3);
});

test('an open after a failed open waits 500 ms', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    const realOpen = s.m.api.open;
    let fail = true;
    s.m.api.open = function () {
        if (fail) {
            fail = false;
            const e = new Error('open refused');
            e.name = 'UnknownError';
            throw e;
        }
        return realOpen.apply(this, arguments);
    };
    assert.deepEqual(await outcome(s.session.open('http://host/a', {})), { ok: false, name: 'UnknownError' });
    const opens = () => names(s.m).filter((n) => n === 'open').length;
    s.session.open('http://host/b', {});
    await flush();
    assert.equal(opens(), 0);
    t.mock.timers.tick(499);
    await flush();
    assert.equal(opens(), 0);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(opens(), 1);
});

test('a deferred close that throws rejects and leaves the queue running', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    let closed = null;
    await s.session.open('http://host/a', {
        onerror() { closed = outcome(s.session.close()); }
    });
    const real = s.session._closeNative;
    let once = true;
    s.session._closeNative = function () {
        if (once) {
            once = false;
            throw new Error('boom');
        }
        return real.apply(this, arguments);
    };
    s.m.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    t.mock.timers.tick(0);
    assert.equal((await closed).ok, false);
    assert.deepEqual(await outcome(s.session.close()), { ok: true });
    assert.deepEqual(names(s.m).slice(-2), ['stop', 'close']);
});

test('close does not wait for an unfinished prepare', async () => {
    const s = setup();
    await s.session.open('http://host/a', {});
    const prep = outcome(s.session.prepare());
    await s.session.close();
    assert.deepEqual(await prep, { ok: false, name: 'AbortError' });
    // The fake's close discards the pending prepare, so deliver the late callback directly.
    s.m.calls.find((c) => c[0] === 'prepareAsync')[1][0]();
    await flush();
    assert.equal(names(s.m).filter((n) => n === 'stop').length, 1);
    assert.equal(names(s.m).filter((n) => n === 'close').length, 1);
    assert.deepEqual(names(s.m).slice(-2), ['stop', 'close']);
    assert.equal(s.session.state(), 'NONE');
    assert.deepEqual(s.m.illegal, []);
});

test('pause in IDLE never reaches api', async () => {
    const s = setup();
    await s.session.open('http://host/a', {});
    assert.deepEqual(await outcome(s.session.pause()), { ok: false, name: 'InvalidStateError' });
    assert.equal(names(s.m).indexOf('pause'), -1);
    assert.deepEqual(s.m.illegal, []);
});

test('a synchronous native throw becomes a rejection that keeps its name', async () => {
    const s = setup();
    await openAndPrepare(s);
    s.m.api.play = function () {
        const e = new Error('device said no');
        e.name = 'UnknownError';
        throw e;
    };
    assert.deepEqual(await outcome(s.session.play()), { ok: false, name: 'UnknownError' });
    await s.session.close();
});

test('state falls back to tracked state when getState is missing', async () => {
    const s = setup({ omit: ['getState'], strict: false });
    assert.equal(s.session.state(), 'NONE');
    await openAndPrepare(s);
    assert.equal(s.session.state(), 'READY');
    await s.session.play();
    assert.equal(s.session.state(), 'PLAYING');
    await s.session.close();
    assert.equal(s.session.state(), 'NONE');
});

test('the media url is never logged in full', async () => {
    const s = setup();
    s.ctx.JellyfinTizen.log.setEnabled(true);
    await s.session.open('http://host/Videos/1/stream?api_key=secret', {});
    const text = JSON.stringify(s.ctx.JellyfinTizen.log.entries());
    assert.equal(text.indexOf('secret'), -1);
    assert.equal(text.indexOf('http://host'), -1);
});

test('close after a timed-out seek still closes and the session stays usable', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    await openAndPrepare(s);
    await s.session.play();
    const seek = outcome(s.session.seek(5000));
    t.mock.timers.tick(10000);
    assert.deepEqual(await seek, { ok: false, name: 'TimeoutError' });

    await s.session.close();
    assert.deepEqual(s.m.illegal, [['stop', 'SEEKING']]);
    assert.equal(names(s.m).slice(-1)[0], 'close');
    assert.equal(s.session.state(), 'NONE');

    // The next open waits OPEN_AFTER_CLOSE_MS after a native close.
    t.mock.timers.tick(500);
    await openAndPrepare(s);
    assert.equal(s.session.state(), 'READY');
});

test('close still calls native close when stop throws, and open works afterwards', async () => {
    const s = setup();
    await openAndPrepare(s);
    await s.session.play();
    const realStop = s.m.api.stop;
    s.m.api.stop = function () {
        const e = new Error('stop failed');
        e.name = 'UnknownError';
        throw e;
    };
    await s.session.close();
    assert.equal(names(s.m).slice(-1)[0], 'close');
    assert.equal(s.session.state(), 'NONE');
    s.m.api.stop = realStop;

    await s.session.open('http://host/b', {});
    assert.equal(s.session.state(), 'IDLE');
});

test('close in the same tick as open and prepare never starts prepare', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    s.session.open('http://host/a', {});
    const prep = outcome(s.session.prepare());
    let closed = false;
    s.session.close().then(() => { closed = true; });
    await flush();
    assert.equal(closed, true);
    assert.deepEqual(await prep, { ok: false, name: 'AbortError' });
    assert.equal(names(s.m).indexOf('prepareAsync'), -1);
    assert.equal(s.session.state(), 'NONE');
    assert.deepEqual(s.m.illegal, []);
});

test('a second open in the same tick prepares only the new item', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    s.session.open('http://host/a', {});
    const prepA = outcome(s.session.prepare());
    s.session.open('http://host/b', {});
    const prepB = outcome(s.session.prepare());
    await flush();
    // Opening B closes A first, so B opens OPEN_AFTER_CLOSE_MS later.
    t.mock.timers.tick(500);
    await flush();
    assert.deepEqual(await prepA, { ok: false, name: 'AbortError' });
    assert.equal(names(s.m).filter((n) => n === 'prepareAsync').length, 1);
    const opened = s.m.calls.filter((c) => c[0] === 'open').map((c) => c[1][0]);
    assert.deepEqual(opened, ['http://host/a', 'http://host/b']);
    s.m.resolvePrepare();
    assert.deepEqual(await prepB, { ok: true });
    assert.deepEqual(s.m.illegal, []);
});

test('a callback arriving between open() and its job start is dropped', async () => {
    const s = setup();
    const seenA = [];
    await s.session.open('http://host/a', { onstreamcompleted() { seenA.push(1); } });
    s.session.pause().catch(() => {});
    s.session.open('http://host/b', {});
    assert.equal(names(s.m).filter((n) => n === 'open').length, 1);
    s.m.fire('onstreamcompleted');
    assert.deepEqual(seenA, []);
});

test('close drops the pending seek target and settles its callers with AbortError', async () => {
    const s = setup();
    await openAndPrepare(s);
    await s.session.play();
    const p1 = outcome(s.session.seek(10000));
    const p2 = outcome(s.session.seek(20000));
    const p3 = outcome(s.session.seek(30000));
    const closed = s.session.close();
    assert.deepEqual(await p2, { ok: false, name: 'AbortError' });
    assert.deepEqual(await p3, { ok: false, name: 'AbortError' });
    // The running seek is aborted too, so close does not wait for its callback (T7-b).
    assert.deepEqual(await p1, { ok: false, name: 'AbortError' });
    await closed;
    assert.deepEqual(s.m.calls.filter((c) => c[0] === 'seekTo').map((c) => c[1][0]), [10000]);
    assert.equal(s.session.state(), 'NONE');
    assert.deepEqual(s.m.illegal, [['stop', 'SEEKING']]);
});

test('setDisplayRect is queued and state-guarded', async () => {
    const s = setup();
    assert.deepEqual(await outcome(s.session.setDisplayRect(0, 0, 1920, 1080)), { ok: false, name: 'InvalidStateError' });
    assert.equal(names(s.m).indexOf('setDisplayRect'), -1);
    await s.session.open('http://host/a', {});
    await s.session.setDisplayRect(0, 0, 1920, 1080);
    const call = s.m.calls.filter((c) => c[0] === 'setDisplayRect')[0];
    assert.deepEqual(call[1], [0, 0, 1920, 1080]);
    assert.deepEqual(s.m.illegal, []);
});

test('a native method missing from the allowed-state table is refused', async () => {
    const s = setup();
    await s.session.open('http://host/a', {});
    // _call is the single gate every queued method goes through; probe it with an unlisted name.
    assert.throws(() => s.session._call('setBufferingParam'), { name: 'InvalidStateError' });
    assert.equal(names(s.m).indexOf('setBufferingParam'), -1);
});

test('suspend is allowed in READY, PLAYING and PAUSED only', async () => {
    const s = setup();
    assert.deepEqual(await outcome(s.session.suspend()), { ok: false, name: 'InvalidStateError' });
    await s.session.open('http://host/a', {});
    assert.deepEqual(await outcome(s.session.suspend()), { ok: false, name: 'InvalidStateError' });
    assert.equal(names(s.m).indexOf('suspend'), -1);
    s.session.prepare();
    await flush();
    s.m.resolvePrepare();
    await flush();
    await s.session.suspend();
    await s.session.play();
    await s.session.suspend();
    await s.session.pause();
    await s.session.suspend();
    assert.equal(names(s.m).filter((n) => n === 'suspend').length, 3);
    assert.deepEqual(s.m.illegal, []);
});

test('restore is allowed in NONE, PLAYING and PAUSED only, and never on a closed session', async () => {
    const s = setup();
    assert.equal(await s.session.restore(), false);
    assert.equal(names(s.m).indexOf('restore'), -1);
    await s.session.open('http://host/a', {});
    assert.deepEqual(await outcome(s.session.restore()), { ok: false, name: 'InvalidStateError' });
    s.session.prepare();
    await flush();
    s.m.resolvePrepare();
    await flush();
    assert.deepEqual(await outcome(s.session.restore()), { ok: false, name: 'InvalidStateError' });
    await s.session.play();
    await s.session.restore();
    await s.session.pause();
    await s.session.restore();
    // A suspended player may read NONE natively while the session still holds it.
    await s.session.suspend();
    s.m.setState('NONE');
    assert.equal(await s.session.restore(), true);
    assert.equal(names(s.m).filter((n) => n === 'restore').length, 3);
    assert.deepEqual(s.m.illegal, []);
});

test('suspend and restore wait for a seek in flight', async () => {
    const s = setup();
    await openAndPrepare(s);
    await s.session.play();
    const seek = s.session.seek(5000);
    const suspended = s.session.suspend();
    const restored = s.session.restore();
    await flush();
    assert.equal(names(s.m).indexOf('suspend'), -1);
    s.m.resolveSeek();
    await seek;
    await suspended;
    await restored;
    assert.deepEqual(names(s.m).slice(-3), ['seekTo', 'suspend', 'restore']);
    assert.deepEqual(s.m.illegal, []);
});

test('suspend and restore queued before a new open are dropped with AbortError', async () => {
    const s = setup();
    await openAndPrepare(s);
    await s.session.play();
    const seek = outcome(s.session.seek(5000));
    const suspended = outcome(s.session.suspend());
    const restored = outcome(s.session.restore());
    s.session.open('http://host/b', {});
    s.m.resolveSeek();
    await seek;
    assert.deepEqual(await suspended, { ok: false, name: 'AbortError' });
    assert.deepEqual(await restored, { ok: false, name: 'AbortError' });
    assert.equal(names(s.m).indexOf('suspend'), -1);
    assert.equal(names(s.m).indexOf('restore'), -1);
});

test('a seek requested after close and reopen runs on the new item, never on the old one', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    await openAndPrepare(s);
    await s.session.play();
    const p1 = outcome(s.session.seek(10000));
    const p2 = outcome(s.session.seek(20000));
    const closed = s.session.close();
    s.session.open('http://host/b', {});
    const prepB = s.session.prepare();
    const p3 = outcome(s.session.seek(5000));
    assert.deepEqual(await p2, { ok: false, name: 'AbortError' });
    assert.deepEqual(await p1, { ok: false, name: 'AbortError' });
    await closed;
    // The reopen waits OPEN_AFTER_CLOSE_MS after the native close.
    t.mock.timers.tick(500);
    await flush();
    s.m.resolvePrepare();
    await prepB;
    await flush();
    s.m.resolveSeek();
    assert.deepEqual(await p3, { ok: true });

    const tail = s.m.calls.slice(s.m.calls.findIndex((c) => c[0] === 'seekTo'))
        .map((c) => (c[0] === 'seekTo' ? 'seekTo ' + c[1][0] : c[0]));
    assert.deepEqual(tail, ['seekTo 10000', 'close', 'open', 'setListener', 'prepareAsync', 'seekTo 5000']);
    assert.deepEqual(s.m.illegal, [['stop', 'SEEKING']]);
});

test('selectTrack is refused before PLAYING and reaches setSelectTrack in PLAYING and PAUSED', async () => {
    const s = setup();
    await s.session.open('http://host/a', {});
    assert.deepEqual(await outcome(s.session.selectTrack('AUDIO', 1)), { ok: false, name: 'InvalidStateError' });
    s.session.prepare();
    await flush();
    s.m.resolvePrepare();
    await flush();
    assert.deepEqual(await outcome(s.session.selectTrack('AUDIO', 1)), { ok: false, name: 'InvalidStateError' });
    assert.equal(names(s.m).indexOf('setSelectTrack'), -1);

    await s.session.play();
    await s.session.selectTrack('AUDIO', 1);
    await s.session.pause();
    await s.session.selectTrack('AUDIO', 0);
    const calls = s.m.calls.filter((c) => c[0] === 'setSelectTrack').map((c) => c[1]);
    assert.deepEqual(calls, [['AUDIO', 1], ['AUDIO', 0]]);
    assert.deepEqual(s.m.illegal, []);
});

test('selectTrack waits for a seek in flight and rejects with the native error', async () => {
    const s = setup();
    await openAndPrepare(s);
    await s.session.play();
    s.session.seek(10000);
    const selected = outcome(s.session.selectTrack('AUDIO', 2));
    await flush();
    assert.equal(names(s.m).indexOf('setSelectTrack'), -1);
    s.m.resolveSeek();
    assert.deepEqual(await selected, { ok: true });
    assert.deepEqual(s.m.illegal, []);

    s.m.api.setSelectTrack = function () {
        const err = new Error('native');
        err.name = 'NotSupportedError';
        throw err;
    };
    assert.deepEqual(await outcome(s.session.selectTrack('AUDIO', 0)), { ok: false, name: 'NotSupportedError' });
});

test('selectTrack queued before a new open is dropped with AbortError', async () => {
    const s = setup();
    await openAndPrepare(s);
    await s.session.play();
    const seek = outcome(s.session.seek(10000));
    const selected = outcome(s.session.selectTrack('AUDIO', 1));
    s.session.open('http://host/b', {});
    s.m.resolveSeek();
    assert.deepEqual(await selected, { ok: false, name: 'AbortError' });
    assert.deepEqual(await seek, { ok: false, name: 'AbortError' });
    assert.equal(names(s.m).indexOf('setSelectTrack'), -1);
});

test('close aborts a running seek and closes at once; the late seek callback is ignored', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    await openAndPrepare(s);
    await s.session.play();
    const seek = outcome(s.session.seek(5000));
    const seekCall = s.m.calls.filter((c) => c[0] === 'seekTo')[0];
    let closed = false;
    s.session.close().then(() => { closed = true; });
    await flush();
    assert.equal(closed, true);
    assert.equal(names(s.m).slice(-1)[0], 'close');
    assert.deepEqual(await seek, { ok: false, name: 'AbortError' });
    // stop is refused while the seek is unfinished; close is allowed in every state (T7-b).
    assert.deepEqual(s.m.illegal, [['stop', 'SEEKING']]);

    seekCall[1][1]();
    await flush();
    assert.equal(s.session.state(), 'NONE');
    t.mock.timers.tick(500);
    await openAndPrepare(s);
    assert.equal(s.session.state(), 'READY');
});

test('open aborts a running seek of the previous item without waiting for its timeout', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setup();
    await openAndPrepare(s);
    await s.session.play();
    const seek = outcome(s.session.seek(5000));
    let opened = false;
    s.session.open('http://host/b', {}).then(() => { opened = true; });
    await flush();
    assert.equal(names(s.m).slice(-1)[0], 'close');
    assert.equal(opened, false);
    t.mock.timers.tick(500);
    await flush();
    assert.equal(opened, true);
    assert.deepEqual(await seek, { ok: false, name: 'AbortError' });
    assert.deepEqual(names(s.m).slice(-3), ['close', 'open', 'setListener']);
});
