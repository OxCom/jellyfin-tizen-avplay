import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
                // A real <button> is in the tab order by default; other elements are not.
                tabIndex: String(tag).toUpperCase() === 'BUTTON' ? 0 : -1,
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

function hasClass(el, cls) {
    return (' ' + el.className + ' ').indexOf(' ' + cls + ' ') >= 0;
}

function byClass(root, cls) {
    return walk(root).filter(function (e) { return hasClass(e, cls); });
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

    function press(keyCode, extra) {
        const ev = Object.assign({ type: 'keydown', keyCode: keyCode, stopped: false, prevented: false,
            stopPropagation() { ev.stopped = true; }, preventDefault() { ev.prevented = true; } }, extra);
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
    assert.equal(byClass(t.rows()[0], 'tizenClientSettingsCurrent')[0].textContent, 'Automatic');
    assert.equal(byClass(t.rows()[0], 'tizenClientSettingsEffective')[0].textContent, '(HTML5)');
});

test('automatic preset shows the resolved preset', () => {
    const t = setup({ userAgent: 'Mozilla/5.0 (SMART-TV; Tizen 2.4)' });
    t.ns.clientSettings.open();
    assert.equal(byClass(t.rows()[1], 'tizenClientSettingsCurrent')[0].textContent, 'Automatic');
    assert.equal(byClass(t.rows()[1], 'tizenClientSettingsEffective')[0].textContent, '(Samsung Legacy)');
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

function dialogRoot(t) {
    return t.document.body.children.filter(function (c) { return hasClass(c, 'tizenClientSettings'); })[0];
}

test('the dialog is a scrim holding a card with header, rows and footer', () => {
    const t = setup();
    t.ns.clientSettings.open();
    const root = dialogRoot(t);
    assert.equal(root.children.length, 1);
    const card = root.children[0];
    assert.ok(hasClass(card, 'tizenClientSettingsCard'));
    const parts = card.children.map(function (c) { return c.className; });
    assert.deepEqual(parts, ['tizenClientSettingsHeader', 'tizenClientSettingsContent', 'tizenClientSettingsFooter']);
    const header = card.children[0];
    const back = byClass(header, 'tizenClientSettingsBack')[0];
    assert.equal(back.tagName, 'BUTTON');
    assert.equal(back.attributes.type, 'button');
    assert.equal(byClass(header, 'tizenClientSettingsTitle')[0].textContent, 'Client settings');
    assert.equal(byClass(card.children[1], 'tizenClientSettingsRow').length, 4);
});

test('each setting row has a label and a one-line description', () => {
    const t = setup();
    t.ns.clientSettings.open();
    const rows = t.rows().slice(0, 4);
    assert.deepEqual(rows.map(function (r) { return byClass(r, 'tizenClientSettingsLabel')[0].textContent; }),
        ['Playback engine', 'Compatibility preset', 'Automatic fallback', 'Debug logging']);
    assert.deepEqual(rows.map(function (r) { return byClass(r, 'tizenClientSettingsDesc')[0].textContent; }),
        ['Used for video on this TV', 'Codecs requested from the server',
            'Switch engine if playback fails', 'For troubleshooting only']);
});

test('choice rows show chevrons around the current value and an effective value only when it differs', () => {
    const t = setup();
    t.ns.clientSettings.open();
    const engine = t.rows()[0];
    assert.ok(hasClass(engine, 'tizenClientSettingsRow-choice'));
    const chevrons = byClass(engine, 'tizenClientSettingsChevron').map(function (e) { return e.textContent; });
    assert.deepEqual(chevrons, ['‹', '›']);
    const value = byClass(engine, 'tizenClientSettingsValue')[0];
    assert.equal(value.children[0].textContent, '‹');
    assert.equal(value.children[value.children.length - 1].textContent, '›');
    assert.equal(byClass(engine, 'tizenClientSettingsCurrent')[0].textContent, 'HTML5');
    assert.equal(byClass(engine, 'tizenClientSettingsEffective')[0].textContent, '');
    assert.ok(hasClass(t.rows()[1], 'tizenClientSettingsRow-choice'));
});

test('boolean rows show a switch whose on class follows the value', () => {
    const t = setup();
    t.ns.clientSettings.open();
    const fallback = byClass(t.rows()[2], 'tizenClientSettingsSwitch')[0];
    const debug = byClass(t.rows()[3], 'tizenClientSettingsSwitch')[0];
    assert.ok(hasClass(t.rows()[2], 'tizenClientSettingsRow-bool'));
    assert.ok(hasClass(fallback, 'tizenClientSettingsSwitch-on'));
    assert.ok(!hasClass(debug, 'tizenClientSettingsSwitch-on'));
    t.press(DOWN); t.press(DOWN);
    t.press(LEFT);
    assert.ok(!hasClass(fallback, 'tizenClientSettingsSwitch-on'));
    t.press(DOWN);
    t.press(RIGHT);
    assert.ok(hasClass(debug, 'tizenClientSettingsSwitch-on'));
});

test('only the focused row carries the focused class', () => {
    const t = setup();
    t.ns.clientSettings.open();
    const focused = function () {
        return t.rows().filter(function (r) { return hasClass(r, 'tizenClientSettings-focused'); });
    };
    assert.deepEqual(focused(), [t.rows()[0]]);
    t.press(DOWN);
    assert.deepEqual(focused(), [t.rows()[1]]);
    t.press(UP);
    assert.deepEqual(focused(), [t.rows()[0]]);
});

test('the footer holds the key hint and the Reset button, which Down reaches from the last setting', () => {
    const t = setup();
    t.ns.clientSettings.open();
    const footer = byClass(dialogRoot(t), 'tizenClientSettingsFooter')[0];
    assert.match(byClass(footer, 'tizenClientSettingsHint')[0].textContent, /change .* move .* Back close/);
    const reset = byClass(footer, 'tizenClientSettingsReset')[0];
    assert.equal(reset.textContent, 'Reset to defaults');
    for (let i = 0; i < 3; i++) t.press(DOWN);
    assert.equal(t.document.activeElement, t.rows()[3]);
    t.press(DOWN);
    assert.equal(t.document.activeElement, reset);
    assert.ok(hasClass(reset, 'tizenClientSettings-focused'));
    t.press(DOWN);
    assert.equal(t.document.activeElement, reset);
});

test('Enter on the Reset button asks to confirm', async () => {
    const t = setup();
    const asked = [];
    t.ns.clientSettings.setConfirm(function (text) { asked.push(text); return Promise.resolve(); });
    t.ns.clientSettings.open();
    pressReset(t);
    await tick();
    assert.deepEqual(asked, ['Reset all client settings to their defaults?']);
});

test('clicking the back control closes and restores focus', () => {
    const t = setup();
    t.ns.clientSettings.open();
    const back = byClass(dialogRoot(t), 'tizenClientSettingsBack')[0];
    back.listeners.click[0]();
    assert.equal(dialogRoot(t), undefined);
    assert.equal(t.keyListeners().length, 0);
    assert.equal(t.document.activeElement, t.prev);
});

test('Enter on the focused back control closes without touching the current row', () => {
    const t = setup();
    t.ns.clientSettings.open();
    const back = byClass(dialogRoot(t), 'tizenClientSettingsBack')[0];
    back.focus();
    const ev = t.press(ENTER);
    assert.equal(ev.stopped && ev.prevented, true);
    assert.equal(dialogRoot(t), undefined);
    assert.equal(t.ns.settings.get().engine, 'html5');
    assert.equal(t.document.activeElement, t.prev);
});

test('the back control is not an Up/Down target and its arrow is drawn by CSS', () => {
    const t = setup();
    t.ns.clientSettings.open();
    const back = byClass(dialogRoot(t), 'tizenClientSettingsBack')[0];
    assert.notEqual(back.tabIndex, 0);
    assert.equal(back.textContent, '');
    assert.equal(back.attributes['aria-label'], 'Back');
    t.press(UP);
    assert.equal(t.document.activeElement, t.rows()[0]);
});

test('Left and Right do nothing while the back control is focused', () => {
    const t = setup();
    t.ns.clientSettings.open();
    const back = byClass(dialogRoot(t), 'tizenClientSettingsBack')[0];
    back.focus();
    // Checked after each key: Left then Right would wrap the engine back to html5.
    const left = t.press(LEFT);
    assert.equal(t.ns.settings.get().engine, 'html5');
    const right = t.press(RIGHT);
    assert.equal(t.ns.settings.get().engine, 'html5');
    assert.equal(left.stopped && left.prevented && right.stopped && right.prevented, true);
    assert.equal(dialogRoot(t).className, 'tizenClientSettings');
});

test('Tab and Shift+Tab are consumed and move like Down and Up', () => {
    const t = setup();
    t.ns.clientSettings.open();
    const tab = t.press(9);
    assert.equal(tab.stopped && tab.prevented, true);
    assert.equal(t.document.activeElement, t.rows()[1]);
    t.press(9, { shiftKey: true });
    assert.equal(t.document.activeElement, t.rows()[0]);
    t.press(9, { shiftKey: true });
    assert.equal(t.document.activeElement, t.rows()[0]);
});

test('focusin on a row makes it the current row', () => {
    const t = setup();
    t.ns.clientSettings.open();
    const root = dialogRoot(t);
    const fallbackRow = t.rows()[2];
    fallbackRow.focus();
    root.listeners.focusin.forEach(function (fn) { fn({ type: 'focusin', target: fallbackRow }); });
    assert.ok(hasClass(fallbackRow, 'tizenClientSettings-focused'));
    assert.ok(!hasClass(t.rows()[0], 'tizenClientSettings-focused'));
    t.press(RIGHT);
    assert.equal(t.ns.settings.get().fallback, false);
    assert.equal(t.ns.settings.get().engine, 'html5');
    t.press(DOWN);
    assert.equal(t.document.activeElement, t.rows()[3]);
});

test('the effective value carries an empty class exactly when it has no text', () => {
    const t = setup();
    t.ns.clientSettings.open();
    const eff = byClass(t.rows()[0], 'tizenClientSettingsEffective')[0];
    assert.ok(hasClass(eff, 'tizenClientSettingsEffective-empty'));
    t.press(LEFT);
    assert.equal(eff.textContent, '(HTML5)');
    assert.ok(!hasClass(eff, 'tizenClientSettingsEffective-empty'));
    t.press(RIGHT);
    assert.ok(hasClass(eff, 'tizenClientSettingsEffective-empty'));
});

test('dialog text stays in Latin-1 plus the single guillemets, and the hint is plain words', () => {
    const t = setup();
    t.ns.clientSettings.open();
    const footer = byClass(dialogRoot(t), 'tizenClientSettingsFooter')[0];
    assert.equal(byClass(footer, 'tizenClientSettingsHint')[0].textContent,
        'Left/Right change · Up/Down move · Back close');
    walk(dialogRoot(t)).forEach(function (e) {
        assert.match(e.textContent, /^[\u0000-ÿ‹›]*$/, e.className);
    });
});

function ruleBody(css, selector) {
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m;
    while ((m = re.exec(stripped)) !== null) {
        if (m[1].trim() === selector) return m[2];
    }
    return null;
}

test('descriptions and the effective value are 22px, the hint 24px', () => {
    const css = fs.readFileSync('src/ui/clientSettings.css', 'utf8');
    assert.match(ruleBody(css, '.tizenClientSettingsDesc'), /font-size:\s*22px/);
    assert.match(ruleBody(css, '.tizenClientSettingsEffective'), /font-size:\s*22px/);
    assert.match(ruleBody(css, '.tizenClientSettingsHint'), /font-size:\s*24px/);
    assert.match(ruleBody(css, '.tizenClientSettingsChevron'), /font-family:[^;]*,\s*sans-serif\s*(;|$)/);
    assert.match(ruleBody(css, '.tizenClientSettingsEffective-empty'), /display:\s*none/);
    assert.ok(!/:empty/.test(css));
});

// jellyfin-web release-12.z src/themes/_base/_palette.scss:2-17. action-disabled is not in that
// file: MUI generates it (src/themes/index.ts:12-17); its dark default is rgba(255, 255, 255, 0.3).
const PALETTE = {
    'background-default': '#101010',
    'background-paper': '#202020',
    'primary-main': '#00a4dc',
    'primary-contrastText': 'rgba(0, 0, 0, 0.87)',
    'text-primary': '#fff',
    'text-secondary': 'rgba(255, 255, 255, 0.7)',
    'action-focus': 'rgba(255, 255, 255, 0.12)',
    'action-disabled': 'rgba(255, 255, 255, 0.3)',
    'divider': 'rgba(255, 255, 255, 0.12)'
};

function cssDeclarations(css) {
    return css.replace(/\/\*[\s\S]*?\*\//g, '').split(/[{};]/)
        .map(function (d) { return d.trim(); })
        .filter(function (d) { return /^[-a-z]+\s*:/.test(d); })
        .map(function (d) {
            const i = d.indexOf(':');
            return { prop: d.slice(0, i).trim(), value: d.slice(i + 1).trim() };
        });
}

function checkPaletteCss(css) {
    const decls = cssDeclarations(css);
    const used = {};
    decls.forEach(function (d, i) {
        const m = /^var\(--jf-palette-([a-zA-Z-]+),\s*(.+)\)$/.exec(d.value);
        if (d.value.indexOf('var(') < 0) return;
        assert.ok(m, 'var() only for palette colors: ' + d.prop + ': ' + d.value);
        assert.equal(m[2], PALETTE[m[1]], 'fallback of --jf-palette-' + m[1]);
        const prev = decls[i - 1];
        assert.deepEqual(prev, { prop: d.prop, value: m[2] }, 'plain value before ' + d.prop + ': ' + d.value);
        used[m[1]] = true;
    });
    assert.deepEqual(Object.keys(used).sort(), Object.keys(PALETTE).sort());
    decls.forEach(function (d, i) {
        assert.ok(!/grid/.test(d.value), 'no grid: ' + d.value);
        assert.ok(!/sticky/.test(d.value), 'no sticky: ' + d.value);
        assert.ok(['gap', 'inset', 'row-gap', 'column-gap', 'flex-wrap', '-webkit-flex-wrap'].indexOf(d.prop) < 0,
            'no ' + d.prop);
        if (d.prop === 'display' && d.value === 'flex') {
            assert.deepEqual(decls.slice(i - 2, i), [
                { prop: 'display', value: '-webkit-box' },
                { prop: 'display', value: '-webkit-flex' }
            ], 'display: flex needs -webkit-box and -webkit-flex before it');
        }
    });
}

test('clientSettings.css writes each palette color as a fallback followed by the jellyfin var()', () => {
    checkPaletteCss(fs.readFileSync('src/ui/clientSettings.css', 'utf8'));
});

test('the palette CSS check fails on a missing fallback, a wrong fallback or a gap', () => {
    const rule = function (body) {
        let css = '';
        Object.keys(PALETTE).forEach(function (k) {
            css += '.x' + k + ' { color: ' + PALETTE[k] + '; color: var(--jf-palette-' + k + ', ' + PALETTE[k] + '); }\n';
        });
        return css + '.y { ' + body + ' }';
    };
    checkPaletteCss(rule('margin: 0;'));
    assert.throws(() => checkPaletteCss(rule('color: var(--jf-palette-divider, rgba(255, 255, 255, 0.12));')));
    assert.throws(() => checkPaletteCss(rule('color: #000; color: var(--jf-palette-primary-main, #000);')));
    assert.throws(() => checkPaletteCss(rule('gap: 18px;')));
    checkPaletteCss(rule('display: -webkit-box; display: -webkit-flex; display: flex;'));
    assert.throws(() => checkPaletteCss(rule('display: flex;')));
    assert.throws(() => checkPaletteCss(rule('display: -webkit-flex; display: flex;')));
    assert.throws(() => checkPaletteCss(rule('position: sticky;')));
    assert.throws(() => checkPaletteCss(rule('flex-wrap: wrap;')));
});
