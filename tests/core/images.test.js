import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from '../helpers/sandbox.js';

const S = 'http://srv:8096';
const FILES = ['src/core/log.js', 'src/core/images.js'];

// A fresh class per test: a shared prototype would already carry another context's wrapper.
function makeClient() {
    function Client(address) {
        this.address = address;
        this.calls = 0;
    }
    Client.prototype.serverAddress = function () {
        return this.address;
    };
    Client.prototype.getScaledImageUrl = function (id, options) {
        this.calls++;
        return this.address + '/Items/' + id + '/Images/' + options.type + '?maxWidth=' + options.maxWidth + '&quality=90';
    };
    Client.prototype.getImageUrl = function (id, options) {
        return this.address + '/Items/' + id + '/Images/' + options.type + '?tag=' + options.tag;
    };
    return Client;
}

// Minimal DOM: attributes stored by the name given, children for querySelectorAll.
function makeDom(options) {
    const opts = options || {};
    function FakeElement(tag) {
        this.tagName = tag;
        this.attrs = {};
        this.kids = [];
        this.sets = 0;
        this.gets = 0;
        this.html = '';
    }
    FakeElement.prototype.setAttribute = function (k, v) {
        this.sets++;
        this.attrs[k] = String(v);
    };
    FakeElement.prototype.getAttribute = function (k) {
        this.gets++;
        return k in this.attrs ? this.attrs[k] : null;
    };
    FakeElement.prototype.querySelectorAll = function () {
        return this.kids;
    };
    FakeElement.prototype.insertAdjacentHTML = function (pos, html) {
        this.html += html;
    };
    if (!opts.noInnerHtml) {
        Object.defineProperty(FakeElement.prototype, 'innerHTML', {
            get: function () { return this.html; },
            set: function (v) { this.html = v; },
            configurable: true,
            enumerable: true
        });
    }
    FakeElement.prototype.nodeType = 1;

    const observers = [];
    function FakeMutationObserver(cb) {
        this.cb = cb;
        observers.push(this);
    }
    FakeMutationObserver.prototype.observe = function (target, observeOptions) {
        this.target = target;
        this.options = observeOptions;
    };

    const listeners = {};
    const body = new FakeElement('BODY');
    return {
        FakeElement: FakeElement,
        observers: observers,
        listeners: listeners,
        globals: {
            Element: FakeElement,
            MutationObserver: FakeMutationObserver,
            document: { body: body, addEventListener() {} },
            addEventListener(type, fn) { listeners[type] = (listeners[type] || []).concat(fn); }
        }
    };
}

function boot(globals, Client) {
    const ctx = loadScripts(FILES, globals);
    ctx.ApiClient = new (Client || makeClient())(S);
    return ctx;
}

function encode(url) {
    return url.replace(/&/g, '&amp;');
}

const images = boot().JellyfinTizen.images;
const limit = images.limitImageUrl;

const CASES = [
    ['card fill scales both sides by one factor and lowers quality',
        S + '/Items/a/Images/Primary?fillHeight=900&fillWidth=600&quality=96&tag=t',
        S + '/Items/a/Images/Primary?fillHeight=480&fillWidth=320&quality=75&tag=t&format=jpg'],
    ['card fill below the box keeps its size',
        S + '/Items/a/Images/Thumb?fillHeight=180&fillWidth=320&quality=96',
        S + '/Items/a/Images/Thumb?fillHeight=180&fillWidth=320&quality=75&format=jpg'],
    ['card Backdrop uses the card box',
        S + '/Items/a/Images/Backdrop?fillHeight=338&fillWidth=600&quality=96',
        S + '/Items/a/Images/Backdrop?fillHeight=270&fillWidth=480&quality=75&format=jpg'],
    ['fractional dimensions become integers',
        S + '/Items/a/Images/Primary?fillHeight=200.4&fillWidth=341.5',
        S + '/Items/a/Images/Primary?fillHeight=200&fillWidth=342&quality=75&format=jpg'],
    ['existing lower quality is kept',
        S + '/Items/a/Images/Primary?fillWidth=300&quality=60',
        S + '/Items/a/Images/Primary?fillWidth=300&quality=60&format=jpg'],
    ['a given format is kept',
        S + '/Items/a/Images/Primary?maxWidth=400&format=png',
        S + '/Items/a/Images/Primary?maxWidth=400&format=png&quality=85'],
    ['backdrop view is capped to 1280x720',
        S + '/Items/a/Images/Backdrop/0?maxWidth=1920&tag=t&quality=90',
        S + '/Items/a/Images/Backdrop/0?maxWidth=1280&tag=t&quality=75&format=jpg'],
    ['big view keeps aspect ratio',
        S + '/Items/a/Images/Primary?maxWidth=3840&maxHeight=2160',
        S + '/Items/a/Images/Primary?maxWidth=1920&maxHeight=1080&quality=85&format=jpg'],
    ['width and height are scaled like the max variants',
        S + '/Items/a/Images/Primary?width=2400&height=1600',
        S + '/Items/a/Images/Primary?width=1620&height=1080&quality=85&format=jpg'],
    ['small guide logo keeps its size',
        S + '/Items/c/Images/Primary?maxHeight=220&tag=t&quality=90',
        S + '/Items/c/Images/Primary?maxHeight=220&tag=t&quality=85&format=jpg'],
    ['no dimensions get the view box',
        S + '/Items/a/Images/Primary?tag=t',
        S + '/Items/a/Images/Primary?tag=t&maxWidth=1920&maxHeight=1080&quality=85&format=jpg'],
    ['zero dimensions count as absent',
        S + '/Items/a/Images/Primary?maxWidth=0&maxHeight=0&tag=t',
        S + '/Items/a/Images/Primary?tag=t&maxWidth=1920&maxHeight=1080&quality=85&format=jpg'],
    ['a zero next to a real dimension is dropped',
        S + '/Items/a/Images/Primary?maxWidth=3840&maxHeight=0',
        S + '/Items/a/Images/Primary?maxWidth=1920&quality=85&format=jpg'],
    ['slideshow backdrop without dimensions loses quality=100',
        S + '/Items/a/Images/Backdrop/1?quality=100&tag=t',
        S + '/Items/a/Images/Backdrop/1?quality=75&tag=t&maxWidth=1280&maxHeight=720&format=jpg'],
    ['transparent types get no jpg format',
        S + '/Items/a/Images/Logo?maxWidth=400&tag=t',
        S + '/Items/a/Images/Logo?maxWidth=400&tag=t&quality=85'],
    ['parameter names match case-insensitively',
        S + '/Items/a/Images/Primary?MaxWidth=4000&Quality=90&Format=Png',
        S + '/Items/a/Images/Primary?MaxWidth=1920&Quality=85&Format=Png'],
    ['a single dimension is capped by its own box edge',
        S + '/Items/a/Images/Primary?maxWidth=3840',
        S + '/Items/a/Images/Primary?maxWidth=1920&quality=85&format=jpg']
];

CASES.forEach(function (c) {
    test('limitImageUrl: ' + c[0], () => {
        assert.equal(limit(c[1]), c[2]);
        assert.equal(limit(c[2]), c[2], 'idempotent');
    });
});

const DOWNLOAD = S + '/Items/p1/Download?api_key=tok';
const DOWNLOAD_AS_IMAGE = S + '/Items/p1/Images/Primary?maxWidth=1920&maxHeight=1080&quality=85&format=jpg';

test('limitImageUrl: Download becomes a screen-sized Primary without the token, only as an image', () => {
    assert.equal(limit(DOWNLOAD, true), DOWNLOAD_AS_IMAGE);
    assert.equal(limit(DOWNLOAD_AS_IMAGE, true), DOWNLOAD_AS_IMAGE, 'idempotent');
    assert.equal(limit(DOWNLOAD), DOWNLOAD);
    assert.equal(limit(S + '/Items/p1/Download?ApiKey=tok&other=1', true), DOWNLOAD_AS_IMAGE);
    assert.equal(limit(S + '/Items/p1/Download', true), DOWNLOAD_AS_IMAGE);
});

test('limitImageUrl: leaves other URLs untouched', () => {
    [
        'https://image.tmdb.org/t/p/original/x.jpg',
        'http://other:8096/Items/a/Images/Primary?fillWidth=900',
        'http://other:8096/Items/p1/Download',
        S + '/Users/u/Images/Primary?height=300&tag=t',
        S + '/Videos/v/x/Subtitles/0/0/Stream.vtt',
        S + '/Videos/v/x/Attachments/1',
        S + '/Items/a/Images/Primary?maxWidth=3840#frag',
        S + '/Items/a/PlaybackInfo',
        'data:image/png;base64,AAAA',
        ''
    ].forEach(function (url) {
        assert.equal(limit(url, true), url, url);
    });
    assert.equal(limit(null), null);
    assert.equal(limit(undefined), undefined);
});

test('limitImageUrl: a URL without an image path is returned before any server lookup', () => {
    const ctx = loadScripts(FILES);
    let asked = 0;
    const client = new (makeClient())(S);
    client.serverAddress = function () { asked++; return S; };
    ctx.ApiClient = client;
    const before = asked;
    const lim = ctx.JellyfinTizen.images.limitImageUrl;
    assert.equal(lim(S + '/Items/a/PlaybackInfo?x=1'), S + '/Items/a/PlaybackInfo?x=1');
    assert.equal(lim(S + '/Items/a/Images/Primary?fillWidth=960'), S + '/Items/a/Images/Primary?fillWidth=480&quality=75&format=jpg');
    assert.equal(asked, before, 'the server list is filled by the ApiClient hook, not per URL');
});

test('limitImageUrl: a server with a base path', () => {
    const ctx = boot();
    ctx.ApiClient = new (makeClient())('http://h/jellyfin/');
    const lim = ctx.JellyfinTizen.images.limitImageUrl;
    assert.equal(lim('http://h/jellyfin/Items/a/Images/Primary?fillWidth=960'),
        'http://h/jellyfin/Items/a/Images/Primary?fillWidth=480&quality=75&format=jpg');
    assert.equal(lim('http://h/Items/a/Images/Primary?fillWidth=960'), 'http://h/Items/a/Images/Primary?fillWidth=960');
});

test('ApiClient: methods return limited URLs, once wrapped, for every instance', () => {
    const Client = makeClient();
    const original = Client.prototype.getScaledImageUrl;
    const ctx = boot(undefined, Client);
    const client = ctx.ApiClient;
    assert.ok(client instanceof Client, 'getter returns the assigned client');
    assert.equal(client.getScaledImageUrl('a', { type: 'Backdrop', maxWidth: 1920 }),
        S + '/Items/a/Images/Backdrop?maxWidth=1280&quality=75&format=jpg');
    assert.equal(client.getImageUrl('a', { type: 'Primary', tag: 't' }),
        S + '/Items/a/Images/Primary?tag=t&maxWidth=1920&maxHeight=1080&quality=85&format=jpg');
    // A second server's client shares the prototype and is never window.ApiClient.
    const other = new Client('http://second:8096');
    assert.equal(other.getScaledImageUrl('b', { type: 'Primary', maxWidth: 4000 }),
        'http://second:8096/Items/b/Images/Primary?maxWidth=1920&quality=85&format=jpg');
    const wrapped = Client.prototype.getScaledImageUrl;
    assert.notEqual(wrapped, original, 'the prototype method is wrapped');
    ctx.ApiClient = new Client(S);
    assert.equal(Client.prototype.getScaledImageUrl, wrapped, 'reassignment adds no wrapper around the wrapper');
    ctx.ApiClient.getScaledImageUrl('a', { type: 'Primary', maxWidth: 10 });
    assert.equal(ctx.ApiClient.calls, 1);
});

test('ApiClient: an assignment made before the plugin loads is wrapped too', () => {
    const Client = makeClient();
    const ctx = loadScripts(FILES, { ApiClient: new Client(S) });
    assert.equal(ctx.ApiClient.getScaledImageUrl('a', { type: 'Primary', maxWidth: 4000 }),
        S + '/Items/a/Images/Primary?maxWidth=1920&quality=85&format=jpg');
});

const CARD = S + '/Items/a/Images/Primary?fillHeight=900&fillWidth=600&quality=96';
const CARD_LIMITED = S + '/Items/a/Images/Primary?fillHeight=480&fillWidth=320&quality=75&format=jpg';

test('setAttribute: data-src and img src are limited before the page can read them', () => {
    const dom = makeDom();
    boot(dom.globals);
    const div = new dom.FakeElement('DIV');
    div.setAttribute('data-src', CARD);
    assert.equal(div.attrs['data-src'], CARD_LIMITED);
    const img = new dom.FakeElement('IMG');
    img.setAttribute('src', DOWNLOAD);
    assert.equal(img.attrs.src, DOWNLOAD_AS_IMAGE);
    const link = new dom.FakeElement('A');
    link.setAttribute('href', DOWNLOAD);
    assert.equal(link.attrs.href, DOWNLOAD);
    div.setAttribute('data-original', DOWNLOAD);
    assert.equal(div.attrs['data-original'], DOWNLOAD);
    const frame = new dom.FakeElement('IFRAME');
    frame.setAttribute('src', DOWNLOAD);
    assert.equal(frame.attrs.src, DOWNLOAD);
});

test('setAttribute and getAttribute: attribute names match case-insensitively', () => {
    const dom = makeDom();
    boot(dom.globals);
    const div = new dom.FakeElement('DIV');
    div.setAttribute('DATA-SRC', CARD);
    assert.equal(div.attrs['DATA-SRC'], CARD_LIMITED);
    const img = new dom.FakeElement('IMG');
    img.setAttribute('SRC', DOWNLOAD);
    assert.equal(img.attrs.SRC, DOWNLOAD_AS_IMAGE);
    const other = new dom.FakeElement('DIV');
    other.attrs['Data-Src'] = CARD;
    assert.equal(other.getAttribute('Data-Src'), CARD_LIMITED);
});

test('getAttribute: markup data-src is limited when the image loader reads it', () => {
    const dom = makeDom();
    boot(dom.globals);
    const div = new dom.FakeElement('DIV');
    div.attrs['data-src'] = CARD;
    assert.equal(div.getAttribute('data-src'), CARD_LIMITED);
    assert.equal(div.attrs['data-src'], CARD_LIMITED, 'written back');
    const sets = div.sets;
    assert.equal(div.getAttribute('data-src'), CARD_LIMITED);
    assert.equal(div.sets, sets, 'an already limited value is not written again');
    div.attrs['data-itemid'] = 'x';
    assert.equal(div.getAttribute('data-itemid'), 'x');
    assert.equal(div.getAttribute('missing'), null);
});

test('innerHTML: slideshow img src is limited, the download URL and non-img tags stay', () => {
    const dom = makeDom();
    boot(dom.globals);
    const temp = new dom.FakeElement('DIV');
    temp.innerHTML = '<div class="swiper-slide" data-original="' + DOWNLOAD + '" data-itemid="p1">' +
        '<div class="swiper-zoom-container"><img src="' + DOWNLOAD + '" class="swiper-slide-img"></div></div>';
    assert.equal(temp.innerHTML,
        '<div class="swiper-slide" data-original="' + DOWNLOAD + '" data-itemid="p1">' +
        '<div class="swiper-zoom-container"><img src="' + encode(DOWNLOAD_AS_IMAGE) + '" class="swiper-slide-img"></div></div>');
    const others = '<video src="' + DOWNLOAD + '"></video><source src="' + DOWNLOAD + '">' +
        '<iframe src="' + DOWNLOAD + '"></iframe><script src="' + DOWNLOAD + '"></script>' +
        '<a href="' + DOWNLOAD + '">x</a><div style="background-image: url(\'' + DOWNLOAD + '\')"></div>';
    temp.innerHTML = others;
    assert.equal(temp.innerHTML, others);
    const cards = '<div class="lazy" data-src="' + CARD + '"></div>';
    temp.innerHTML = cards;
    assert.equal(temp.innerHTML, cards, 'markup without /Download is passed through unparsed');
});

test('innerHTML: &amp; in img attributes is decoded before limiting and encoded again', () => {
    const dom = makeDom();
    boot(dom.globals);
    const temp = new dom.FakeElement('DIV');
    temp.innerHTML = '<img src="' + encode(DOWNLOAD + '&x=1') + '">' +
        '<img src=\'' + encode(CARD) + '\' data-src="' + encode(CARD) + '" alt="/Download">';
    assert.equal(temp.innerHTML, '<img src="' + encode(DOWNLOAD_AS_IMAGE) + '">' +
        '<img src=\'' + encode(CARD_LIMITED) + '\' data-src="' + encode(CARD_LIMITED) + '" alt="/Download">');
    const kept = '<img src="' + encode(S + '/Items/a/Images/Primary?fillWidth=100&quality=75&format=jpg') + '" alt="/Download">';
    temp.innerHTML = kept;
    assert.equal(temp.innerHTML, kept, 'an already limited value keeps its original text');
});

test('insertAdjacentHTML: img markup is limited', () => {
    const dom = makeDom();
    boot(dom.globals);
    const adj = new dom.FakeElement('DIV');
    adj.insertAdjacentHTML('beforeend', '<img src="' + DOWNLOAD + '">');
    assert.equal(adj.html, '<img src="' + encode(DOWNLOAD_AS_IMAGE) + '">');
});

test('MutationObserver: not started when the innerHTML hook installed', () => {
    const dom = makeDom();
    const ctx = boot(dom.globals);
    assert.equal(dom.observers.length, 0);
    assert.equal(ctx.JellyfinTizen.images.hooks.observer, false);
});

test('MutationObserver: without the innerHTML hook, observes body for inserted nodes only', () => {
    const dom = makeDom({ noInnerHtml: true });
    boot(dom.globals);
    assert.equal(dom.observers.length, 1);
    const o = dom.observers[0];
    assert.equal(o.target, dom.globals.document.body);
    assert.equal(o.options.childList, true);
    assert.equal(o.options.subtree, true);
    assert.notEqual(o.options.attributes, true);
    assert.equal(o.options.attributeFilter, undefined);
});

test('MutationObserver: limits inserted img src of item images, leaves Download and data-src, no loops', () => {
    const dom = makeDom({ noInnerHtml: true });
    boot(dom.globals);
    const cb = dom.observers[0].cb;
    const root = new dom.FakeElement('DIV');
    root.attrs['data-src'] = CARD;
    const photo = new dom.FakeElement('IMG');
    photo.attrs.src = DOWNLOAD;
    const card = new dom.FakeElement('IMG');
    card.attrs.src = CARD;
    const foreign = new dom.FakeElement('IMG');
    foreign.attrs.src = 'https://image.tmdb.org/t/p/original/x.jpg';
    root.kids = [photo, card, foreign];
    cb([{ type: 'childList', addedNodes: [root, { nodeType: 3 }] }]);
    assert.equal(photo.attrs.src, DOWNLOAD, 'a late rewrite would only add a second fetch');
    assert.equal(card.attrs.src, CARD_LIMITED);
    assert.equal(foreign.attrs.src, 'https://image.tmdb.org/t/p/original/x.jpg');
    assert.equal(root.attrs['data-src'], CARD, 'data-src is left to the getAttribute hook');
    assert.equal(root.gets, 0, 'the observer does not read attributes of non-img nodes');

    const sets = photo.sets + card.sets + foreign.sets;
    cb([{ type: 'childList', addedNodes: [root] }, { type: 'attributes', target: card, attributeName: 'src' }]);
    assert.equal(photo.sets + card.sets + foreign.sets, sets, 'already limited values are not written again');

    const direct = new dom.FakeElement('IMG');
    direct.attrs.src = CARD;
    cb([{ type: 'childList', addedNodes: [direct] }]);
    assert.equal(direct.attrs.src, CARD_LIMITED);
});

test('a throwing limiter leaves every hook result untouched and nothing escapes', () => {
    const dom = makeDom();
    const ctx = boot(dom.globals);
    ctx.JellyfinTizen.images.limitImageUrl = function () {
        throw new Error('boom');
    };
    const div = new dom.FakeElement('DIV');
    div.setAttribute('data-src', CARD);
    assert.equal(div.attrs['data-src'], CARD);
    assert.equal(div.getAttribute('data-src'), CARD);
    const img = new dom.FakeElement('IMG');
    img.setAttribute('src', DOWNLOAD);
    assert.equal(img.attrs.src, DOWNLOAD);
    const slide = '<img src="' + DOWNLOAD + '">';
    div.innerHTML = slide;
    assert.equal(div.innerHTML, slide);
    div.html = '';
    div.insertAdjacentHTML('beforeend', slide);
    assert.equal(div.html, slide);
    assert.equal(ctx.ApiClient.getScaledImageUrl('a', { type: 'Primary', maxWidth: 4000 }),
        S + '/Items/a/Images/Primary?maxWidth=4000&quality=90');
});

test('a throwing limiter leaves observed img src untouched and nothing escapes', () => {
    const dom = makeDom({ noInnerHtml: true });
    const ctx = boot(dom.globals);
    ctx.JellyfinTizen.images.limitImageUrl = function () {
        throw new Error('boom');
    };
    const img = new dom.FakeElement('IMG');
    img.attrs.src = CARD;
    const root = new dom.FakeElement('DIV');
    root.kids = [img];
    dom.observers[0].cb([{ type: 'childList', addedNodes: [root] }, null]);
    assert.equal(img.attrs.src, CARD);
});

test('hooks: reports what installed and logs it once the page has loaded', () => {
    const dom = makeDom();
    const ctx = boot(dom.globals);
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.JellyfinTizen.images.hooks)), {
        apiClient: true,
        setAttribute: true,
        getAttribute: true,
        innerHTML: 'Element',
        insertAdjacentHTML: 'Element',
        observer: false
    });
    ctx.JellyfinTizen.log.setEnabled(true);
    dom.listeners.load.forEach(function (fn) { fn({ type: 'load' }); });
    const line = ctx.JellyfinTizen.log.entries().filter(function (e) { return e.tag === 'images'; })[0];
    assert.equal(line.level, 'info');
    assert.match(line.msg, /innerHTML/);
});

test('hooks: a platform without an innerHTML accessor reports it missing', () => {
    const dom = makeDom({ noInnerHtml: true });
    const ctx = boot(dom.globals);
    assert.equal(ctx.JellyfinTizen.images.hooks.innerHTML, false);
    assert.equal(ctx.JellyfinTizen.images.hooks.observer, true);
});

test('loads without DOM hooks where the platform lacks them', () => {
    const ctx = loadScripts(FILES);
    assert.equal(typeof ctx.JellyfinTizen.images.limitImageUrl, 'function');
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.JellyfinTizen.images.hooks)), {
        apiClient: true,
        setAttribute: false,
        getAttribute: false,
        innerHTML: false,
        insertAdjacentHTML: false,
        observer: false
    });
});
