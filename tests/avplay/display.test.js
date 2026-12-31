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
