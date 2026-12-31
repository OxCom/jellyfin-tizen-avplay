import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from '../helpers/sandbox.js';

function createFakeDocument() {
    const listeners = [];
    const doc = {
        activeElement: null,
        listeners: listeners,
        addEventListener(type, fn, capture) { listeners.push({ type: type, fn: fn, capture: !!capture }); },
        removeEventListener(type, fn, capture) {
            for (let i = listeners.length - 1; i >= 0; i--) {
                if (listeners[i].type === type && listeners[i].fn === fn && listeners[i].capture === !!capture) {
                    listeners.splice(i, 1);
                }
            }
        },
        createElement(tag) {
            const el = {
                tagName: String(tag).toUpperCase(),
                children: [],
                attributes: {},
                className: '',
                textContent: '',
                tabIndex: -1,
                parentNode: null,
                appendChild(child) { el.children.push(child); child.parentNode = el; return child; },
                removeChild(child) {
                    const i = el.children.indexOf(child);
                    if (i >= 0) el.children.splice(i, 1);
                    child.parentNode = null;
                    return child;
                },
                listeners: {},
                setAttribute(k, v) { el.attributes[k] = String(v); },
                addEventListener(type, fn) { el.listeners[type] = (el.listeners[type] || []).concat(fn); },
                insertBefore(child, ref) {
                    const i = el.children.indexOf(ref);
                    el.children.splice(i < 0 ? el.children.length : i, 0, child);
                    child.parentNode = el;
                    return child;
                },
                querySelector(sel) {
                    const cls = sel.charAt(0) === '.' ? sel.slice(1) : null;
                    return walk(el).filter(function (e) {
                        return e !== el && cls && (' ' + e.className + ' ').indexOf(' ' + cls + ' ') >= 0;
                    })[0] || null;
                },
                focus() { doc.activeElement = el; }
            };
            return el;
        }
    };
    doc.body = doc.createElement('body');
    return doc;
}

function walk(el, out) {
    out = out || [];
    out.push(el);
    el.children.forEach(function (c) { walk(c, out); });
    return out;
}

function setup(opts) {
    const document = createFakeDocument();
    const o = opts || {};
    const ctx = loadScripts(
        ['src/core/log.js', 'src/core/settings.js', 'src/core/engine.js', 'src/ui/clientSettings.js'],
        { document: document, navigator: { userAgent: o.userAgent || 'Mozilla/5.0 (SMART-TV; Tizen 5.5)' },
          confirm: function () { return o.windowConfirm !== false; } }
    );
    const ns = ctx.JellyfinTizen;
    const prev = document.createElement('button');
    document.body.appendChild(prev);
    prev.focus();

    function press(keyCode) {
        const ev = { type: 'keydown', keyCode: keyCode, stopped: false, prevented: false,
            stopPropagation() { ev.stopped = true; }, preventDefault() { ev.prevented = true; } };
        document.listeners.filter(function (l) { return l.type === 'keydown'; })
            .forEach(function (l) { l.fn(ev); });
        return ev;
    }
    function rows() {
        const root = document.body.children.filter(function (c) { return c.className.indexOf('tizenClientSettings') >= 0; })[0];
        return root ? walk(root).filter(function (e) { return e.tabIndex === 0; }) : [];
    }
    function keyListeners() {
        return document.listeners.filter(function (l) { return l.type === 'keydown'; });
    }
    // The Playback preferences page of jellyfin-web release-12.z (user/playback/index.html).
    function playbackView(id) {
        const view = document.createElement('div');
        view.id = id || 'languagePreferencesPage';
        const container = document.createElement('div');
        container.className = 'settingsContainer';
        view.appendChild(container);
        return view;
    }
    function showView(view) {
        document.listeners.filter(function (l) { return l.type === 'viewshow'; })
            .forEach(function (l) { l.fn({ type: 'viewshow', target: view }); });
    }
    return { ns: ns, document: document, prev: prev, press: press, rows: rows,
        keyListeners: keyListeners, playbackView: playbackView, showView: showView };
}

const DOWN = 40, RIGHT = 39, ENTER = 13, BACK = 10009;

test('open focuses the first row', () => {
    const t = setup();
    t.ns.clientSettings.open();
    const rows = t.rows();
    assert.equal(rows.length, 5);
    assert.equal(t.document.activeElement, rows[0]);
});

test('Down then Right on the engine row selects the next engine value', () => {
    const t = setup();
    t.ns.clientSettings.open();
    t.press(RIGHT);
    assert.equal(t.ns.settings.get().engine, 'avplay');
    t.press(DOWN);
    assert.equal(t.document.activeElement, t.rows()[1]);
    t.press(RIGHT);
    assert.equal(t.ns.settings.get().preset, 'legacy');
});

test('engine values skip mse and wrap around', () => {
    const t = setup();
    t.ns.clientSettings.open();
    t.press(RIGHT);
    t.press(RIGHT);
    assert.equal(t.ns.settings.get().engine, 'auto');
    t.press(RIGHT);
    assert.equal(t.ns.settings.get().engine, 'html5');
});

test('auto shows the effective engine', () => {
    const t = setup();
    t.ns.clientSettings.open();
    t.press(RIGHT);
    t.press(RIGHT);
    assert.match(walk(t.rows()[0]).map(function (e) { return e.textContent; }).join('|'), /Automatic \(HTML5\)/);
});

test('automatic preset shows the resolved preset', () => {
    const t = setup({ userAgent: 'Mozilla/5.0 (SMART-TV; Tizen 2.4)' });
    t.ns.clientSettings.open();
    const text = walk(t.rows()[1]).map(function (e) { return e.textContent; }).join('|');
    assert.match(text, /Automatic \(Samsung Legacy\)/);
});

test('Enter toggles the fallback boolean', () => {
    const t = setup();
    t.ns.clientSettings.open();
    t.press(DOWN);
    t.press(DOWN);
    t.press(ENTER);
    assert.equal(t.ns.settings.get().fallback, false);
});

test('toggling debug applies log.setEnabled immediately', () => {
    const t = setup();
    const seen = [];
    const orig = t.ns.log.setEnabled;
    t.ns.log.setEnabled = function (v) { seen.push(v); return orig.apply(this, arguments); };
    t.ns.clientSettings.open();
    t.press(DOWN); t.press(DOWN); t.press(DOWN);
    t.press(ENTER);
    assert.equal(t.ns.settings.get().debug, true);
    assert.deepEqual(JSON.parse(JSON.stringify(seen)), [true]);
});

test('Back closes and restores focus to the previous element', () => {
    const t = setup();
    t.ns.clientSettings.open();
    const ev = t.press(BACK);
    assert.equal(ev.stopped && ev.prevented, true);
    assert.equal(t.document.activeElement, t.prev);
    assert.equal(t.rows().length, 0);
});

test('Escape closes', () => {
    const t = setup();
    t.ns.clientSettings.open();
    t.press(27);
    assert.equal(t.rows().length, 0);
});

const UP = 38, LEFT = 37, ESC = 27;
const tick = function () { return new Promise(function (r) { setTimeout(r, 0); }); };

function pressReset(t) {
    for (let i = 0; i < 4; i++) t.press(DOWN);
    t.press(ENTER);
}

// jellyfin-web confirm: resolves undefined on OK, rejects on Cancel.
test('reset with a confirm that resolves undefined (OK) restores defaults', async () => {
    const t = setup();
    t.ns.clientSettings.setConfirm(function () { return Promise.resolve(); });
    t.ns.settings.set({ engine: 'avplay', fallback: false });
    t.ns.clientSettings.open();
    pressReset(t);
    await tick();
    const s = t.ns.settings.get();
    assert.equal(s.engine, 'html5');
    assert.equal(s.fallback, true);
});

test('reset with a confirm that rejects (Cancel) changes nothing and leaks no rejection', async () => {
    const t = setup();
    let unhandled = 0;
    const onUnhandled = function () { unhandled++; };
    process.on('unhandledRejection', onUnhandled);
    t.ns.clientSettings.setConfirm(function () { return Promise.reject(new Error('Confirm dialog rejected')); });
    t.ns.settings.set({ engine: 'avplay' });
    t.ns.clientSettings.open();
    pressReset(t);
    await tick();
    await tick();
    process.off('unhandledRejection', onUnhandled);
    assert.equal(t.ns.settings.get().engine, 'avplay');
    assert.equal(unhandled, 0);
});

test('a synchronously throwing confirm counts as cancel', async () => {
    const t = setup();
    t.ns.clientSettings.setConfirm(function () { throw new Error('boom'); });
    t.ns.settings.set({ engine: 'avplay' });
    t.ns.clientSettings.open();
    pressReset(t);
    await tick();
    assert.equal(t.ns.settings.get().engine, 'avplay');
});

test('window.confirm false changes nothing', async () => {
    const t = setup({ windowConfirm: false });
    t.ns.settings.set({ engine: 'avplay' });
    t.ns.clientSettings.open();
    pressReset(t);
    await tick();
    assert.equal(t.ns.settings.get().engine, 'avplay');
});

test('reset falls back to window.confirm true when no confirm is injected', async () => {
    const t = setup({ windowConfirm: true });
    t.ns.settings.set({ engine: 'avplay' });
    t.ns.clientSettings.open();
    pressReset(t);
    await tick();
    assert.equal(t.ns.settings.get().engine, 'html5');
});

test('keys pass through while a confirm is pending, and a second Enter opens no second confirm', async () => {
    const t = setup();
    let calls = 0;
    let finish;
    t.ns.clientSettings.setConfirm(function () {
        calls++;
        return new Promise(function (r) { finish = r; });
    });
    t.ns.clientSettings.open();
    pressReset(t);
    await tick();
    assert.equal(calls, 1);
    const down = t.press(DOWN);
    const back = t.press(BACK);
    const enter = t.press(ENTER);
    assert.equal(down.stopped || down.prevented || back.stopped || back.prevented || enter.stopped || enter.prevented, false);
    await tick();
    assert.equal(calls, 1);
    assert.equal(t.rows().length, 5);
    finish();
    await tick();
    assert.equal(t.document.activeElement, t.rows()[4]);
    const after = t.press(UP);
    assert.equal(after.stopped && after.prevented, true);
});

test('Up moves focus back and Left wraps to the last engine value', () => {
    const t = setup();
    t.ns.clientSettings.open();
    t.press(DOWN);
    t.press(UP);
    assert.equal(t.document.activeElement, t.rows()[0]);
    t.press(LEFT);
    assert.equal(t.ns.settings.get().engine, 'auto');
});

test('a stored hidden engine value goes to the first visible on Right and the last on Left', () => {
    const t = setup();
    t.ns.settings.set({ engine: 'mse' });
    t.ns.clientSettings.open();
    t.press(RIGHT);
    assert.equal(t.ns.settings.get().engine, 'html5');
    t.ns.settings.set({ engine: 'mse' });
    t.press(LEFT);
    assert.equal(t.ns.settings.get().engine, 'auto');
});

test('close tolerates a previous element that is gone or cannot focus', () => {
    const t = setup();
    t.document.activeElement = {};
    t.ns.clientSettings.open();
    t.press(BACK);
    assert.equal(t.rows().length, 0);
});

test('keys are consumed while open and not after close', () => {
    const t = setup();
    t.ns.clientSettings.open();
    const down = t.press(DOWN);
    assert.equal(down.stopped && down.prevented, true);
    const other = t.press(65);
    assert.equal(other.stopped || other.prevented, false);
    t.ns.clientSettings.close();
    assert.equal(t.keyListeners().length, 0);
    const after = t.press(DOWN);
    assert.equal(after.stopped || after.prevented, false);
});

test('the key listener is registered in the capture phase', () => {
    const t = setup();
    t.ns.clientSettings.open();
    assert.equal(t.keyListeners()[0].capture, true);
});

test('the Playback page gets an engine entry above its settings', () => {
    const t = setup();
    const view = t.playbackView();
    t.showView(view);
    const entry = view.children[0];
    assert.match(entry.className, /tizenPlaybackEngine/);
    assert.equal(view.children[1].className, 'settingsContainer');
    const text = walk(entry).map(function (e) { return e.textContent; }).join('|');
    assert.match(text, /Playback engine/);
    assert.match(text, /HTML5/);
});

test('showing the Playback page again keeps one entry', () => {
    const t = setup();
    const view = t.playbackView();
    t.showView(view);
    t.showView(view);
    const entries = view.children.filter(function (c) { return /tizenPlaybackEngine/.test(c.className); });
    assert.equal(entries.length, 1);
    // Kept in place: viewManager restores focus before viewshow, so a swap would drop it.
    const first = entries[0];
    t.showView(view);
    assert.equal(view.children[0], first);
});

test('other pages get no entry', () => {
    const t = setup();
    const view = t.playbackView('subtitlePreferencesPage');
    t.showView(view);
    assert.equal(view.children.length, 1);
});

test('the entry opens the settings screen and shows the new engine after close', () => {
    const t = setup();
    const view = t.playbackView();
    t.showView(view);
    const button = walk(view.children[0]).filter(function (e) { return e.tagName === 'BUTTON'; })[0];
    button.listeners.click[0]();
    assert.equal(t.rows().length > 0, true);
    t.press(RIGHT);
    t.press(BACK);
    const text = walk(view.children[0]).map(function (e) { return e.textContent; }).join('|');
    assert.match(text, /AVPlay/);
});

test('open twice does not stack screens or listeners', () => {
    const t = setup();
    t.ns.clientSettings.open();
    t.ns.clientSettings.open();
    assert.equal(t.keyListeners().length, 1);
});
