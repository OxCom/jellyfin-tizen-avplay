import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadScripts } from '../helpers/sandbox.js';
import { createDocumentStub, createLocalStorage } from '../helpers/mocks.js';

function load(initialClass, globals) {
    const doc = createDocumentStub();
    const body = doc.body;
    Object.defineProperty(body, 'firstChild', { get() { return body.children[0] || null; } });
    body.insertBefore = function (child, ref) {
        const i = ref ? body.children.indexOf(ref) : -1;
        body.children.splice(i < 0 ? body.children.length : i, 0, child);
        child.parentNode = body;
        return child;
    };
    let className = initialClass || '';
    function tokens() { return className.split(/\s+/).filter(Boolean); }
    doc.documentElement = {
        get className() { return className; },
        set className(v) { className = v; },
        classList: {
            add(c) { if (tokens().indexOf(c) < 0) className = tokens().concat(c).join(' '); },
            remove(c) { className = tokens().filter((t) => t !== c).join(' '); },
            contains(c) { return tokens().indexOf(c) >= 0; }
        }
    };
    const ctx = loadScripts(['src/avplay/display.js'], Object.assign({ document: doc }, globals || {}));
    return { display: ctx.JellyfinTizen.avplayDisplay, root: doc.documentElement, body: body };
}

function objects(body) {
    return body.children.filter((el) => el.tagName === 'OBJECT');
}

test('the avplayer object is on by default', () => {
    const storage = createLocalStorage();
    const { display, body } = load('', { localStorage: storage });
    display.activate();
    assert.equal(objects(body).length, 1);
    display.deactivate();
    assert.equal(objects(body).length, 0);
});

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

function flushMicro() {
    return new Promise((resolve) => setImmediate(resolve));
}

test('the avplayer object is transparent and stays below the page', () => {
    const { display, body } = load('', { localStorage: createLocalStorage() });
    display.activate();
    const el = objects(body)[0];
    assert.equal(el.style.zIndex, '-1');
    assert.equal(el.style.background, 'transparent');
    display.deactivate();
});

test('deactivate with a close keeps the object until that close settles, the page part at once', async () => {
    const { display, body, root } = load('', { localStorage: createLocalStorage() });
    display.activate();
    display.reveal();
    const closed = deferred();
    display.deactivate(closed.promise);
    assert.equal(display.isActive(), false);
    assert.equal(root.classList.contains('avplay-active'), false);
    assert.equal(objects(body).length, 1);
    closed.resolve();
    await flushMicro();
    assert.equal(objects(body).length, 0);
});

test('a rejected close still removes the object', async () => {
    const { display, body } = load('', { localStorage: createLocalStorage() });
    display.activate();
    const closed = deferred();
    display.deactivate(closed.promise);
    closed.reject(new Error('close failed'));
    await flushMicro();
    assert.equal(objects(body).length, 0);
});

test('a late release of the old object never removes the object of a new play', async () => {
    const { display, body } = load('', { localStorage: createLocalStorage() });
    display.activate();
    const closedA = deferred();
    display.deactivate(closedA.promise);
    display.activate();
    closedA.resolve();
    await flushMicro();
    assert.equal(objects(body).length, 1);
    assert.equal(display.isActive(), true);
    const closedB = deferred();
    display.deactivate(closedB.promise);
    closedB.resolve();
    await flushMicro();
    assert.equal(objects(body).length, 0);
});

test('a failed activate over an object still awaiting its close leaves that object to the close', async () => {
    const { display, body } = load('', { localStorage: createLocalStorage() });
    display.activate();
    const closedA = deferred();
    display.deactivate(closedA.promise);
    assert.throws(() => display.activate(() => { throw new Error('rect'); }));
    assert.equal(objects(body).length, 1);
    // deactivate() without a close promise, as play() calls it when activation fails.
    display.deactivate();
    assert.equal(objects(body).length, 1);
    closedA.resolve();
    await flushMicro();
    assert.equal(objects(body).length, 0);
});

test('the toggle set to 0 keeps the avplayer object off', () => {
    const storage = createLocalStorage();
    storage.setItem('jellyfin-tizen-avplay-object', '0');
    const { display, body } = load('', { localStorage: storage });
    display.activate();
    assert.equal(objects(body).length, 0);
    assert.equal(display.isActive(), true);
    display.deactivate();
});

test('the toggle adds one full-screen avplayer object as the first body child and deactivate removes it', () => {
    const storage = createLocalStorage();
    storage.setItem('jellyfin-tizen-avplay-object', '1');
    const { display, body } = load('', { localStorage: storage });
    const page = { tagName: 'DIV' };
    body.appendChild(page);
    const order = [];
    display.activate(() => { order.push(objects(body).length); });
    display.activate();
    assert.equal(objects(body).length, 1);
    const el = body.children[0];
    assert.equal(el.tagName, 'OBJECT');
    assert.equal(el.getAttribute('type'), 'application/avplayer');
    assert.equal(el.style.position, 'fixed');
    assert.equal(el.style.width, '100%');
    assert.equal(el.style.height, '100%');
    // The object exists before the display rect is set.
    assert.deepEqual(order, [1]);
    display.deactivate();
    assert.equal(objects(body).length, 0);
    assert.equal(body.children[0], page);
    display.deactivate();
    display.activate();
    assert.equal(objects(body).length, 1);
    display.deactivate();
});

test('a throwing setRect removes the avplayer object again', () => {
    const storage = createLocalStorage();
    storage.setItem('jellyfin-tizen-avplay-object', '1');
    const { display, body } = load('', { localStorage: storage });
    assert.throws(() => display.activate(() => { throw new Error('boom'); }), /boom/);
    assert.equal(objects(body).length, 0);
});

test('unreadable storage keeps the default: the avplayer object is added', () => {
    const storage = { getItem() { throw new Error('denied'); } };
    const { display, body } = load('', { localStorage: storage });
    display.activate();
    assert.equal(objects(body).length, 1);
    assert.equal(display.isActive(), true);
});

test('activate keeps the page opaque; reveal makes it transparent', () => {
    const { display, root } = load('layout-tv theme-dark');
    display.activate();
    assert.equal(display.isActive(), true);
    assert.equal(root.className, 'layout-tv theme-dark');
    display.reveal();
    assert.ok(root.className.split(' ').indexOf('avplay-active') >= 0);
    display.deactivate();
    assert.equal(root.className, 'layout-tv theme-dark');
});

test('reveal without activate does nothing', () => {
    const { display, root } = load('x');
    display.reveal();
    assert.equal(root.className, 'x');
    display.activate();
    display.deactivate();
    display.reveal();
    assert.equal(root.className, 'x');
});

test('deactivate twice does not throw and is a no-op when inactive', () => {
    const { display, root } = load('x');
    display.deactivate();
    display.activate();
    display.reveal();
    display.deactivate();
    display.deactivate();
    assert.equal(root.className, 'x');
    assert.equal(display.isActive(), false);
});

test('reveal twice adds the class once', () => {
    const { display, root } = load('');
    display.activate();
    display.reveal();
    display.reveal();
    assert.equal(root.className, 'avplay-active');
    assert.equal(display.isActive(), true);
});

test('activate passes the full-screen rect to the setRect callback', () => {
    const { display } = load('');
    const calls = [];
    display.activate(function () { calls.push(Array.prototype.slice.call(arguments)); });
    assert.equal(JSON.stringify(calls), '[[0,0,1920,1080]]');
});

test('activate without a callback marks the display active', () => {
    const { display } = load('');
    display.activate();
    assert.equal(display.isActive(), true);
});

test('a throwing setRect fails closed: no class, not active', () => {
    const { display, root } = load('layout-tv');
    assert.throws(() => display.activate(() => { throw new Error('boom'); }), /boom/);
    assert.equal(display.isActive(), false);
    assert.equal(root.className, 'layout-tv');
});

const EXPECTED_SELECTORS = [
    'html.avplay-active',
    '.avplay-active body',
    '.avplay-active .backgroundContainer',
    '.avplay-active .backdropContainer',
    '.avplay-active .mainAnimatedPages',
    '.avplay-active .page',
    '.avplay-active .skinBody'
];

function parseCss(css) {
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m;
    while ((m = re.exec(stripped)) !== null) {
        rules.push({
            selectors: m[1].split(',').map((x) => x.trim()),
            body: m[2].trim()
        });
    }
    return rules;
}

function checkCss(css) {
    const rules = parseCss(css);
    const selectors = [];
    rules.forEach((r) => {
        assert.equal(r.body, 'background: transparent !important;');
        r.selectors.forEach((sel) => selectors.push(sel));
    });
    assert.deepEqual(selectors.slice().sort(), EXPECTED_SELECTORS.slice().sort());
    assert.ok(!/display\s*:/.test(css));
}

test('css makes exactly the listed layers transparent and hides nothing', () => {
    checkCss(fs.readFileSync('src/avplay/avplay.css', 'utf8'));
});

test('the css check fails when a selector is dropped, a rule is added or display appears', () => {
    const css = fs.readFileSync('src/avplay/avplay.css', 'utf8');
    assert.throws(() => checkCss(css.replace('.avplay-active .skinBody', '')));
    assert.throws(() => checkCss(css + '\n.avplay-active .extra { background: transparent !important; }'));
    assert.throws(() => checkCss(css.replace('background: transparent !important;', 'background: transparent !important; display: none;')));
});

// Mock timers, when a test wants them, must be on before the script loads.
function loadBlocking() {
    const doc = createDocumentStub();
    const listeners = [];
    const docListeners = [];
    doc.addEventListener = function (type) { docListeners.push(type); };
    // The blocker listens on window in the capture phase, ahead of every document listener.
    const win = {};
    win.addEventListener = function (type, fn, options) {
        listeners.push({ type: type, fn: fn, capture: !!options, options: options });
    };
    win.removeEventListener = function (type, fn, options) {
        const capture = !!(options && typeof options === 'object' ? options.capture : options);
        for (let i = listeners.length - 1; i >= 0; i--) {
            if (listeners[i].type === type && listeners[i].fn === fn && listeners[i].capture === capture) {
                listeners.splice(i, 1);
            }
        }
    };
    doc.body.insertBefore = function (child) {
        doc.body.children.unshift(child);
        child.parentNode = doc.body;
        return child;
    };
    let classes = [];
    doc.documentElement = {
        classList: {
            add(c) { if (classes.indexOf(c) < 0) classes.push(c); },
            remove(c) { classes = classes.filter((x) => x !== c); },
            contains(c) { return classes.indexOf(c) >= 0; }
        }
    };
    const ctx = loadScripts(['src/avplay/display.js'], {
        document: doc,
        localStorage: createLocalStorage(),
        addEventListener: win.addEventListener,
        removeEventListener: win.removeEventListener
    });
    function send(type, keyCode, key) {
        const ev = { type: type, keyCode: keyCode, key: key || '', stopped: false, prevented: false, immediate: false,
            stopPropagation() { ev.stopped = true; }, preventDefault() { ev.prevented = true; },
            stopImmediatePropagation() { ev.immediate = true; } };
        listeners.filter((l) => l.type === type).slice().forEach((l) => l.fn(ev));
        return ev;
    }
    function blockers() {
        return doc.body.children.filter((el) => el.className === 'avplay-blocker');
    }
    function ofTypes(types) {
        return listeners.filter((l) => types.indexOf(l.type) >= 0);
    }
    return { display: ctx.JellyfinTizen.avplayDisplay, listeners: listeners, docListeners: docListeners,
        send: send, blockers: blockers, ofTypes: ofTypes, ctxRoot: doc.documentElement };
}

const KEY_TYPES = ['keydown', 'keyup', 'keypress'];
const POINTER_TYPES = ['click', 'dblclick', 'mousedown', 'mouseup', 'mousemove', 'pointerdown', 'pointermove',
    'pointerup', 'touchstart', 'touchmove', 'touchend', 'wheel', 'contextmenu'];
const NON_PASSIVE = ['touchstart', 'touchmove', 'touchend', 'wheel'];
const BLOCKED_KEYS = [13, 37, 38, 39, 40, 19, 412, 415, 417, 10232, 10233, 10252, 48, 403];
const BACK_KEYS = [[10009, ''], [27, 'Escape'], [8, 'Backspace'], [0, 'Back'], [413, ''], [0, 'MediaStop']];

test('block adds one full-screen layer above the page and below the spinner, with no dim', () => {
    const b = loadBlocking();
    b.display.block();
    b.display.block();
    assert.equal(b.blockers().length, 1);
    const el = b.blockers()[0];
    assert.equal(el.style.position, 'fixed');
    assert.equal(el.style.left, '0');
    assert.equal(el.style.top, '0');
    assert.equal(el.style.width, '100%');
    assert.equal(el.style.height, '100%');
    assert.equal(el.style.background, undefined);
    assert.equal(el.style.pointerEvents, 'auto');
    // jellyfin-web's .docspinner sits at 9999999 (components/loading/loading.scss).
    assert.ok(Number(el.style.zIndex) < 9999999);
    assert.ok(Number(el.style.zIndex) > 999999);
    assert.equal(b.display.isBlocked(), true);
});

test('block installs capture-phase key and pointer listeners on window once, none on document', () => {
    const b = loadBlocking();
    b.display.block();
    b.display.block();
    assert.deepEqual(b.docListeners, []);
    assert.deepEqual(b.ofTypes(KEY_TYPES).map((l) => l.type).sort(), KEY_TYPES.slice().sort());
    assert.deepEqual(b.ofTypes(POINTER_TYPES).map((l) => l.type).sort(), POINTER_TYPES.slice().sort());
    assert.equal(b.listeners.length, KEY_TYPES.length + POINTER_TYPES.length);
    assert.ok(b.listeners.every((l) => l.capture));
    // Old WebKit reads an options object as capture true; newer ones honour passive false.
    b.ofTypes(NON_PASSIVE).forEach((l) => {
        assert.equal(l.options.capture, true, l.type);
        assert.equal(l.options.passive, false, l.type);
    });
});

test('while blocked, every pointer event is stopped; after unblock they pass', () => {
    const b = loadBlocking();
    b.display.block(function () {});
    POINTER_TYPES.forEach((type) => {
        const ev = b.send(type, 0);
        assert.equal(ev.stopped, true, type);
        assert.equal(ev.immediate, true, type);
        assert.equal(ev.prevented, true, type);
    });
    b.display.unblock();
    POINTER_TYPES.forEach((type) => {
        const ev = b.send(type, 0);
        assert.equal(ev.stopped, false, type);
        assert.equal(ev.prevented, false, type);
    });
});

test('an event without stopImmediatePropagation is still stopped', () => {
    const b = loadBlocking();
    b.display.block(function () {});
    const ev = { type: 'keydown', keyCode: 40, stopped: false, prevented: false,
        stopPropagation() { ev.stopped = true; }, preventDefault() { ev.prevented = true; } };
    b.listeners.filter((l) => l.type === 'keydown').forEach((l) => l.fn(ev));
    assert.equal(ev.stopped, true);
    assert.equal(ev.prevented, true);
});

test('while blocked, navigation, Enter and media keys other than Stop are stopped', () => {
    const b = loadBlocking();
    b.display.block(function () {});
    BLOCKED_KEYS.forEach((code) => {
        KEY_TYPES.forEach((type) => {
            const ev = b.send(type, code);
            assert.equal(ev.stopped, true, type + ' ' + code);
            assert.equal(ev.immediate, true, type + ' ' + code);
            assert.equal(ev.prevented, true, type + ' ' + code);
        });
    });
    ['MediaPlayPause', 'MediaTrackNext', 'ArrowDown', 'Enter'].forEach((key) => {
        assert.equal(b.send('keydown', 0, key).stopped, true, key);
    });
});

test('without a handler Back, Stop and Exit pass through the blocker', () => {
    const b = loadBlocking();
    b.display.block();
    BACK_KEYS.concat([[10182, 'Exit']]).forEach((k) => {
        const ev = b.send('keydown', k[0], k[1]);
        assert.equal(ev.stopped, false, String(k));
        assert.equal(ev.prevented, false, String(k));
    });
});

test('with a handler Back, Stop and Exit are consumed and reported once per keydown', () => {
    const b = loadBlocking();
    const seen = [];
    b.display.block(function (kind) { seen.push(kind); });
    BACK_KEYS.forEach((k) => {
        const ev = b.send('keydown', k[0], k[1]);
        assert.equal(ev.stopped, true, String(k));
        assert.equal(ev.prevented, true, String(k));
    });
    assert.equal(b.send('keyup', 10009).stopped, true);
    assert.equal(b.send('keydown', 10182, 'Exit').stopped, true);
    assert.deepEqual(seen, ['back', 'back', 'back', 'back', 'back', 'back', 'exit']);
});

test('unblock removes the layer and every listener, and is idempotent', () => {
    const b = loadBlocking();
    const seen = [];
    b.display.block(function (kind) { seen.push(kind); });
    b.display.unblock();
    b.display.unblock();
    assert.equal(b.blockers().length, 0);
    assert.equal(b.listeners.length, 0);
    assert.equal(b.display.isBlocked(), false);
    assert.equal(b.send('keydown', 10009).stopped, false);
    assert.deepEqual(seen, []);
    b.display.block();
    assert.equal(b.blockers().length, 1);
});

test('deactivate also removes the blocker', () => {
    const b = loadBlocking();
    b.display.activate();
    b.display.block();
    b.display.deactivate();
    assert.equal(b.blockers().length, 0);
    assert.equal(b.listeners.length, 0);
    assert.equal(b.display.isBlocked(), false);
});

test('a second block replaces the key handler', () => {
    const b = loadBlocking();
    const seen = [];
    b.display.block(function () { seen.push('first'); });
    b.display.block(function () { seen.push('second'); });
    b.send('keydown', 10009);
    assert.deepEqual(seen, ['second']);
});

// The handler unblocks at once, as the player does; a held or repeated key must not reach the app.
function handledBackThenUnblock(b, code, key) {
    const seen = [];
    b.display.block(function (kind) {
        seen.push(kind);
        b.display.unblock();
    });
    const ev = b.send('keydown', code, key);
    assert.equal(ev.stopped, true);
    return seen;
}

test('after a handled Back, a key guard swallows every key until that key is released', () => {
    const b = loadBlocking();
    const seen = handledBackThenUnblock(b, 10009);
    assert.equal(b.blockers().length, 0);
    assert.equal(b.ofTypes(POINTER_TYPES).length, 0);
    assert.equal(b.ofTypes(KEY_TYPES).length, KEY_TYPES.length);
    assert.equal(b.display.isBlocked(), false);
    // Auto-repeat and a second press are swallowed and never reach the handler.
    assert.equal(b.send('keydown', 10009).stopped, true);
    assert.equal(b.send('keydown', 10182, 'Exit').stopped, true);
    assert.equal(b.send('keydown', 40).stopped, true);
    assert.equal(b.send('keyup', 40).stopped, true);
    assert.equal(b.ofTypes(KEY_TYPES).length, KEY_TYPES.length);
    const up = b.send('keyup', 10009);
    assert.equal(up.stopped, true);
    assert.equal(b.listeners.length, 0);
    assert.equal(b.send('keydown', 10009).stopped, false);
    assert.deepEqual(seen, ['back']);
});

test('a key guard keyed by name ends on the keyup of that name', () => {
    const b = loadBlocking();
    handledBackThenUnblock(b, 0, 'Back');
    assert.equal(b.send('keyup', 0, 'Escape').stopped, true);
    assert.equal(b.ofTypes(KEY_TYPES).length, KEY_TYPES.length);
    b.send('keyup', 0, 'Back');
    assert.equal(b.listeners.length, 0);
});

test('the key guard ends after 1500 ms without a keyup', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const b = loadBlocking();
    handledBackThenUnblock(b, 10182, 'Exit');
    t.mock.timers.tick(1499);
    assert.equal(b.ofTypes(KEY_TYPES).length, KEY_TYPES.length);
    t.mock.timers.tick(1);
    assert.equal(b.listeners.length, 0);
    assert.equal(b.send('keydown', 40).stopped, false);
});

test('a new block replaces the key guard', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const b = loadBlocking();
    handledBackThenUnblock(b, 10009);
    const seen = [];
    b.display.block(function (kind) { seen.push(kind); });
    assert.equal(b.blockers().length, 1);
    b.send('keyup', 10009);
    t.mock.timers.tick(1500);
    assert.equal(b.display.isBlocked(), true);
    assert.equal(b.ofTypes(KEY_TYPES).length, KEY_TYPES.length);
    assert.equal(b.ofTypes(POINTER_TYPES).length, POINTER_TYPES.length);
    b.send('keydown', 10009);
    assert.deepEqual(seen, ['back']);
    b.display.unblock();
});

function layers(b) {
    const el = b.blockers()[0];
    return { el: el, poster: el.children[0], gradient: el.children[1], loader: el.children[2] };
}

function label(b) {
    return layers(b).loader.children[1].textContent;
}

test('the blocker is its own composited layer and its inner layers carry no transform', () => {
    const b = loadBlocking();
    b.display.block();
    const l = layers(b);
    // Old WebKit draws composited page layers above a non-composited fixed element.
    assert.equal(l.el.style.webkitTransform, 'translateZ(0)');
    assert.equal(l.el.style.transform, 'translateZ(0)');
    [l.poster, l.gradient, l.loader].forEach((c) => {
        assert.equal(c.style.webkitTransform, undefined, c.className);
        assert.equal(c.style.transform, undefined, c.className);
    });
});

test('the blocker holds a poster, a gradient and a loader, in that order', () => {
    const b = loadBlocking();
    b.display.block();
    const l = layers(b);
    assert.deepEqual(l.el.children.map((c) => c.className), ['avplay-poster', 'avplay-gradient', 'avplay-loader']);
    [l.poster, l.gradient].forEach((c) => {
        assert.equal(c.style.position, 'absolute', c.className);
        assert.equal(c.style.left, '0', c.className);
        assert.equal(c.style.top, '0', c.className);
        assert.equal(c.style.width, '100%', c.className);
        assert.equal(c.style.height, '100%', c.className);
    });
    assert.equal(l.poster.style.backgroundColor, '#000');
    assert.equal(l.poster.style.backgroundSize, 'cover');
    assert.equal(l.poster.style.backgroundPosition, 'center');
    assert.equal(l.poster.style.backgroundImage, '');
    // The gradient itself is a class rule in loading.css, so the prefixed and unprefixed forms both exist.
    assert.equal(l.loader.style.position, 'absolute');
    assert.equal(l.loader.style.left, '0');
    assert.equal(l.loader.style.width, '100%');
    assert.equal(l.loader.style.bottom, '8%');
    assert.equal(l.loader.style.textAlign, 'center');
    assert.deepEqual(l.loader.children.map((c) => c.className), ['avplay-loader-ring', 'avplay-loader-label']);
    assert.equal(label(b), 'Loading');
});

test('a poster URL becomes the poster layer background', () => {
    const b = loadBlocking();
    b.display.block(null, 'http://host/Items/1/Images/Backdrop/0?maxWidth=1920');
    assert.equal(layers(b).poster.style.backgroundImage, 'url("http://host/Items/1/Images/Backdrop/0?maxWidth=1920")');
});

test('the poster URL is escaped for a CSS string', () => {
    const b = loadBlocking();
    b.display.block(null, 'http://h/a"b(c)d\\e\'f\ng\rh\fi');
    assert.equal(layers(b).poster.style.backgroundImage, 'url("http://h/a\\"b\\(c\\)d\\\\e\\\'fghi")');
});

test('an empty or non-string poster URL leaves a plain black poster layer', () => {
    [undefined, null, '', 42, {}].forEach((url) => {
        const b = loadBlocking();
        b.display.block(null, url);
        assert.equal(layers(b).poster.style.backgroundImage, '', String(url));
        assert.equal(layers(b).poster.style.backgroundColor, '#000');
    });
});

// playbackManager picks a random backdrop for each stream (a restart too), so the image would
// switch mid-load.
test('a second block keeps the poster in place and restarts the label', () => {
    const b = loadBlocking();
    b.display.block(null, 'http://h/a.jpg');
    const first = b.blockers()[0];
    b.display.setProgress(50);
    b.display.block(null, 'http://h/b.jpg');
    assert.equal(b.blockers().length, 1);
    assert.equal(b.blockers()[0], first);
    assert.equal(layers(b).poster.style.backgroundImage, 'url("http://h/a.jpg")');
    assert.equal(label(b), 'Loading');
    b.display.block(null);
    assert.equal(layers(b).poster.style.backgroundImage, 'url("http://h/a.jpg")');
});

test('a second block sets a poster when the first had none', () => {
    const b = loadBlocking();
    b.display.block(null);
    b.display.block(null, 'http://h/b.jpg');
    assert.equal(layers(b).poster.style.backgroundImage, 'url("http://h/b.jpg")');
});

test('the html carries avplay-loading only while blocked', () => {
    const b = loadBlocking();
    const html = () => b.ctxRoot.classList.contains('avplay-loading');
    assert.equal(html(), false);
    b.display.block();
    assert.equal(html(), true);
    b.display.unblock();
    assert.equal(html(), false);
    b.display.activate();
    b.display.block();
    b.display.deactivate();
    assert.equal(html(), false);
});

test('a handled Back drops avplay-loading while the key guard still runs', () => {
    const b = loadBlocking();
    let during = null;
    b.display.block(function () {
        during = b.ctxRoot.classList.contains('avplay-loading');
        b.display.unblock();
    });
    b.send('keydown', 10009);
    assert.equal(during, true);
    assert.equal(b.ofTypes(KEY_TYPES).length, KEY_TYPES.length);
    assert.equal(b.ctxRoot.classList.contains('avplay-loading'), false);
    b.send('keyup', 10009);
    assert.equal(b.ctxRoot.classList.contains('avplay-loading'), false);
});

test('setProgress shows a rounded, bounded percent and null goes back to Loading', () => {
    const b = loadBlocking();
    b.display.block();
    b.display.setProgress(45);
    assert.equal(label(b), 'Loading 45%');
    b.display.setProgress(44.6);
    assert.equal(label(b), 'Loading 45%');
    // A full buffer still waits for the picture (up to the 10 s reveal backstop).
    b.display.setProgress(100);
    assert.equal(label(b), 'Loading');
    b.display.setProgress(99.6);
    assert.equal(label(b), 'Loading');
    b.display.setProgress(99.4);
    assert.equal(label(b), 'Loading 99%');
    b.display.setProgress(150);
    assert.equal(label(b), 'Loading');
    b.display.setProgress(-3);
    assert.equal(label(b), 'Loading 0%');
    b.display.setProgress(null);
    assert.equal(label(b), 'Loading');
    b.display.setProgress('x');
    assert.equal(label(b), 'Loading');
});

test('setProgress without a blocker does nothing, and unblock clears the progress', () => {
    const b = loadBlocking();
    b.display.setProgress(30);
    b.display.block();
    assert.equal(label(b), 'Loading');
    b.display.setProgress(60);
    b.display.unblock();
    b.display.setProgress(70);
    b.display.block();
    assert.equal(label(b), 'Loading');
});

// Keyframes nest braces, so they are checked as text and stripped before the rule parse.
const KEYFRAMES = /@(-webkit-)?keyframes\s+[\w-]+\s*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g;

function loadingRules(css) {
    const rules = {};
    parseCss(css.replace(/\/\*[\s\S]*?\*\//g, '').replace(KEYFRAMES, '')).forEach((r) => {
        r.selectors.forEach((sel) => { rules[sel] = r.body.replace(/\s+/g, ' '); });
    });
    return rules;
}

test('loading.css hides the jellyfin-web spinner while avplay-loading is set and styles only our layers', () => {
    const css = fs.readFileSync('src/avplay/loading.css', 'utf8');
    const rules = loadingRules(css);
    assert.equal(rules['.avplay-loading .docspinner'], 'display: none !important;');
    Object.keys(rules).forEach((sel) => {
        assert.ok(sel === '.avplay-loading .docspinner' || /^\.avplay-(gradient|loader-ring|loader-label)$/.test(sel), sel);
    });
    // WebKit 538 may need the prefixed form; each browser keeps the last declaration it can parse.
    const g = rules['.avplay-gradient'];
    const prefixed = g.indexOf('background: -webkit-linear-gradient(bottom,');
    const plain = g.indexOf('background: linear-gradient(to top,');
    assert.ok(prefixed >= 0 && plain > prefixed, g);
    const ring = rules['.avplay-loader-ring'];
    assert.ok(/-webkit-animation: avplay-loader-spin /.test(ring), ring);
    assert.ok(/(^|; )animation: avplay-loader-spin /.test(ring), ring);
    assert.equal((css.match(KEYFRAMES) || []).map((k) => k.split('{')[0].trim()).sort().join('|'),
        '@-webkit-keyframes avplay-loader-spin|@keyframes avplay-loader-spin');
});

test('the manifest loads loading.css right after avplay.css', () => {
    const manifest = JSON.parse(fs.readFileSync('src/manifest.json', 'utf8'));
    assert.equal(manifest.indexOf('avplay/loading.css'), manifest.indexOf('avplay/avplay.css') + 1);
});
