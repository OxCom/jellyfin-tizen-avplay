import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadScripts } from '../helpers/sandbox.js';
import { createDocumentStub } from '../helpers/mocks.js';

const SEC = 10000000;

function setup() {
    const doc = createDocumentStub();
    const baseCreate = doc.createElement;
    const writes = { count: 0 };
    function decorate(el) {
        const append = el.appendChild;
        const remove = el.removeChild;
        el.appendChild = function (c) { writes.count++; return append(c); };
        el.removeChild = function (c) { writes.count++; return remove(c); };
        Object.defineProperty(el, 'firstChild', { get() { return el.children[0] || null; } });
        let text = '';
        Object.defineProperty(el, 'textContent', {
            get() { return text; },
            set(v) { writes.count++; text = v; el.children.length = 0; }
        });
        return el;
    }
    doc.createElement = function (tag) { return decorate(baseCreate(tag)); };
    doc.createTextNode = function (t) { return { nodeType: 3, data: String(t) }; };
    const ctx = loadScripts(['src/avplay/subtitles.js'], { document: doc });
    const container = doc.createElement('div');
    const ns = ctx.JellyfinTizen;
    const overlay = new ns.SubtitleOverlay(container);
    const outer = container.children[0];
    const el = outer.children[0];
    writes.count = 0;
    // Visible text with <br> as newline, read from the DOM the overlay builds.
    function shown() {
        return el.children.map((c) => (c.tagName === 'BR' ? '\n' : c.data)).join('');
    }
    return { ns, overlay, el, outer, shown, writes, doc };
}

const EVENTS = [{ StartPositionTicks: 1 * SEC, EndPositionTicks: 3 * SEC, Text: 'hello' }];

test('shows an event inside its window and clears outside it', () => {
    const { overlay, shown } = setup();
    overlay.load(EVENTS);
    overlay.update(2 * SEC);
    assert.equal(shown(), 'hello');
    overlay.update(4 * SEC);
    assert.equal(shown(), '');
});

test('end of the window is exclusive and start inclusive', () => {
    const { overlay, shown } = setup();
    overlay.load(EVENTS);
    overlay.update(1 * SEC);
    assert.equal(shown(), 'hello');
    overlay.update(3 * SEC);
    assert.equal(shown(), '');
});

test('setOffsetMs(500) moves the 1-3 s window to [0.5 s, 2.5 s), as jellyfin-web does', () => {
    const { overlay, shown } = setup();
    overlay.load(EVENTS);
    overlay.setOffsetMs(500);
    overlay.update(5000000 - 1);
    assert.equal(shown(), '');
    overlay.update(5000000);
    assert.equal(shown(), 'hello');
    overlay.update(25000000 - 1);
    assert.equal(shown(), 'hello');
    overlay.update(25000000);
    assert.equal(shown(), '');
});

test('setOffsetMs re-evaluates at the last position', () => {
    const { overlay, shown } = setup();
    overlay.load(EVENTS);
    overlay.update(2 * SEC);
    overlay.setOffsetMs(5000);
    assert.equal(shown(), '');
});

test('markup tags are stripped and no element is created for them', () => {
    const { overlay, shown, el, doc } = setup();
    overlay.load([{ StartPositionTicks: 0, EndPositionTicks: SEC, Text: '<b>x</b> <i>y</i> <font color="red">z</font>' }]);
    overlay.update(1);
    assert.equal(shown(), 'x y z');
    assert.equal(el.children.length, 1);
    assert.equal(el.children[0].nodeType, 3);
    assert.equal(doc.createdElements.filter((e) => e.tagName === 'B' || e.tagName === 'I' || e.tagName === 'FONT').length, 0);
});

test('override tags and \\N are normalised like jellyfin-web', () => {
    const { overlay, shown, el } = setup();
    overlay.load([{ StartPositionTicks: 0, EndPositionTicks: SEC, Text: '{\\an8}Hello\\Nworld\\nagain\r' }]);
    overlay.update(1);
    assert.equal(shown(), 'Hello\nworld\nagain');
    assert.equal(el.children.filter((c) => c.tagName === 'BR').length, 2);
});

test('comparison operators and partial markup stay text-only', () => {
    const { overlay, shown, el } = setup();
    overlay.load([
        { StartPositionTicks: 0, EndPositionTicks: SEC, Text: '1 < 2 and 3 > 2' },
        { StartPositionTicks: SEC, EndPositionTicks: 2 * SEC, Text: 'a<b<c>d' },
        { StartPositionTicks: 2 * SEC, EndPositionTicks: 3 * SEC, Text: 'x <b' }
    ]);
    overlay.update(1);
    assert.equal(shown(), '1 < 2 and 3 > 2');
    overlay.update(SEC);
    assert.equal(shown(), 'a<bd');
    overlay.update(2 * SEC);
    assert.equal(shown(), 'x <b');
    assert.ok(el.children.every((c) => c.nodeType === 3));
});

test('pathological text loads fast and is capped at 2000 characters', () => {
    const { overlay, shown } = setup();
    ['<', '{\\', '<a'].forEach((unit) => {
        const text = unit.repeat(100000);
        const t0 = Date.now();
        overlay.load([{ StartPositionTicks: 0, EndPositionTicks: SEC, Text: text }]);
        assert.ok(Date.now() - t0 < 200, 'load took ' + (Date.now() - t0) + ' ms for ' + unit);
    });
    overlay.load([{ StartPositionTicks: 0, EndPositionTicks: SEC, Text: 'a'.repeat(5000) }]);
    overlay.update(1);
    assert.equal(shown().length, 2000);
});

test('text that is empty after normalisation shows nothing', () => {
    const { overlay, el } = setup();
    overlay.load([{ StartPositionTicks: 0, EndPositionTicks: SEC, Text: '{\\an8}' }]);
    overlay.update(1);
    assert.equal(el.children.length, 0);
});

test('newlines become br elements between text nodes', () => {
    const { overlay, shown, el } = setup();
    overlay.load([{ StartPositionTicks: 0, EndPositionTicks: SEC, Text: 'a\r\nb\nc' }]);
    overlay.update(1);
    assert.equal(shown(), 'a\nb\nc');
    assert.equal(el.children.filter((c) => c.tagName === 'BR').length, 2);
});

test('clear empties the overlay and forgets the events', () => {
    const { overlay, shown } = setup();
    overlay.load(EVENTS);
    overlay.update(2 * SEC);
    overlay.clear();
    assert.equal(shown(), '');
    overlay.update(2 * SEC);
    assert.equal(shown(), '');
});

test('load with a non-array or malformed events shows nothing and does not throw', () => {
    const { overlay, shown } = setup();
    overlay.load(null);
    overlay.update(1);
    overlay.load([null, { Text: 'x' }, { StartPositionTicks: 0, EndPositionTicks: SEC }]);
    overlay.update(1);
    assert.equal(shown(), '');
});

test('no DOM write while the shown text is unchanged', () => {
    const { overlay, writes } = setup();
    overlay.load(EVENTS);
    overlay.update(1 * SEC);
    const after = writes.count;
    assert.ok(after > 0);
    overlay.update(1 * SEC + 1);
    overlay.update(2 * SEC);
    assert.equal(writes.count, after);
    overlay.update(5 * SEC);
    overlay.update(6 * SEC);
    const cleared = writes.count;
    overlay.update(7 * SEC);
    assert.equal(writes.count, cleared);
});

test('destroy removes the element and later calls do not throw', () => {
    const { overlay, outer } = setup();
    overlay.load(EVENTS);
    overlay.destroy();
    assert.equal(outer.parentNode, null);
    overlay.update(2 * SEC);
    overlay.clear();
    overlay.destroy();
});

test('setStyle applies inline styles to the inner text element, not the sized outer one', () => {
    const { overlay, el, outer } = setup();
    overlay.setStyle({ fontSize: '2em' });
    assert.equal(outer.style.fontSize, undefined);
    assert.equal(el.style.fontSize, '2em');
});

test('setStyle applies known inline style properties', () => {
    const { overlay, el } = setup();
    overlay.setStyle({ fontSize: '2em', color: '#fff', backgroundColor: 'rgba(0,0,0,.5)', textShadow: 'none' });
    assert.equal(el.style.fontSize, '2em');
    assert.equal(el.style.color, '#fff');
    assert.equal(el.style.backgroundColor, 'rgba(0,0,0,.5)');
    assert.equal(el.style.textShadow, 'none');
});

test('subtitleStyle maps jellyfin-web appearance settings', () => {
    const { ns } = setup();
    const s = ns.subtitleStyle({ textSize: 'large', textColor: '#ffff00', textBackground: '#000000', dropShadow: 'none' });
    assert.equal(JSON.stringify(s), JSON.stringify({
        fontSize: '1.72em', color: '#ffff00', backgroundColor: '#000000', textShadow: 'none'
    }));
    assert.equal(ns.subtitleStyle({ textSize: 'smaller' }).fontSize, '.8em');
    assert.equal(ns.subtitleStyle({ textSize: 'extralarge' }).fontSize, '2.2em');
    assert.equal(ns.subtitleStyle({ dropShadow: 'dropshadow' }).textShadow, '#000000 0px 0px 7px');
    assert.ok(/#fff/.test(ns.subtitleStyle({ dropShadow: 'raised' }).textShadow));
});

test('subtitleStyle falls back to jellyfin-web defaults for missing or unknown values', () => {
    const { ns } = setup();
    const defaults = JSON.stringify({
        fontSize: '1.36em', color: '#ffffff', backgroundColor: 'transparent', textShadow: '#000000 0px 0px 7px'
    });
    assert.equal(JSON.stringify(ns.subtitleStyle({})), defaults);
    assert.equal(JSON.stringify(ns.subtitleStyle(null)), defaults);
    assert.equal(JSON.stringify(ns.subtitleStyle('x')), defaults);
    assert.equal(JSON.stringify(ns.subtitleStyle({ textSize: 'huge', dropShadow: 'glow', textColor: 5, textBackground: '' })), defaults);
});

test('subtitles.css positions the overlay above the video and ignores pointer input', () => {
    const css = fs.readFileSync('src/avplay/subtitles.css', 'utf8');
    assert.ok(/\.avplay-subtitles\s*\{/.test(css));
    assert.ok(/pointer-events\s*:\s*none/.test(css));
    assert.ok(/font-size\s*:\s*170%/.test(css));
});
