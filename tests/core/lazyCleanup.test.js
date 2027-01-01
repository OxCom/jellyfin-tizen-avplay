import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from '../helpers/sandbox.js';

const FILES = ['src/core/log.js', 'src/core/lazyCleanup.js'];

// A fresh class per test: the plugin wraps the prototype, so a shared one would carry
// another context's wrappers. THROTTLE_TIMEOUT marks the intersection-observer polyfill.
// Like the polyfill, the target list is exposed as _observationTargets unless hideTargets.
function makeObserverClass(marker, hideTargets) {
    function FakeObserver(callback) {
        this.callback = callback;
        this.list = [];
        this.disconnects = 0;
    }
    Object.defineProperty(FakeObserver.prototype, 'observed', {
        get: function () { return this.list; },
        set: function (v) { this.list = v; }
    });
    if (!hideTargets) {
        Object.defineProperty(FakeObserver.prototype, '_observationTargets', {
            get: function () { return this.list; }
        });
    }
    FakeObserver.prototype.observe = function (target) {
        if (this.list.indexOf(target) < 0) {
            this.list.push(target);
        }
    };
    FakeObserver.prototype.unobserve = function (target) {
        const i = this.list.indexOf(target);
        if (i >= 0) {
            this.list.splice(i, 1);
        }
    };
    FakeObserver.prototype.disconnect = function () {
        this.list = [];
        this.disconnects++;
    };
    if (marker) {
        FakeObserver.prototype[marker] = marker === 'POLL_INTERVAL' ? null : 100;
    }
    return FakeObserver;
}

// Attached nodes live in a set; documentElement.contains answers from it.
function makeDocument() {
    const attached = new Set();
    const listeners = [];
    return {
        attached: attached,
        listeners: listeners,
        documentElement: { contains(node) { return attached.has(node); } },
        addEventListener(type, fn, capture) { listeners.push({ type: type, fn: fn, capture: !!capture }); }
    };
}

function setup(opts) {
    const o = opts || {};
    const document = makeDocument();
    const timers = [];
    const warnings = [];
    const globals = {
        document: document,
        setTimeout: function (fn, ms) { timers.push({ fn: fn, ms: ms }); return timers.length; }
    };
    if (o.observerClass !== null) {
        globals.IntersectionObserver = o.observerClass || makeObserverClass('THROTTLE_TIMEOUT');
    }
    const ctx = loadScripts(FILES, globals);
    const origWarn = ctx.JellyfinTizen.log.warn;
    ctx.JellyfinTizen.log.warn = function (tag, msg, data) {
        warnings.push({ tag: tag, msg: msg, data: data });
        return origWarn.apply(this, arguments);
    };

    function fire(type) {
        listeners().filter(function (l) { return l.type === type; })
            .forEach(function (l) { l.fn({ type: type, target: {} }); });
    }
    function listeners() { return document.listeners; }
    function flush() {
        while (timers.length) {
            timers.shift().fn();
        }
    }
    function node(attached) {
        const n = { id: Math.random() };
        if (attached !== false) {
            document.attached.add(n);
        }
        return n;
    }
    function detach(n) { document.attached.delete(n); }
    return { ctx: ctx, ns: ctx.JellyfinTizen, document: document, timers: timers, warnings: warnings,
        fire: fire, flush: flush, node: node, detach: detach,
        IO: function () { return ctx.IntersectionObserver; } };
}

function stats(t) {
    return t.ns.lazyCleanup.stats();
}

test('does not install before the first view event', () => {
    const t = setup();
    const before = t.IO().prototype.observe;
    assert.equal(stats(t).installed, false);
    assert.equal(t.IO().prototype.observe, before);
});

test('installs on the first viewbeforeshow when the polyfill marker is present', () => {
    const t = setup();
    const before = t.IO().prototype.observe;
    t.fire('viewbeforeshow');
    const s = stats(t);
    assert.equal(s.installed, true);
    assert.equal(s.polyfill, true);
    assert.notEqual(t.IO().prototype.observe, before);
});

test('installs on a first viewshow as well, once', () => {
    const t = setup();
    t.fire('viewshow');
    const wrapped = t.IO().prototype.observe;
    t.fire('viewbeforeshow');
    t.fire('viewshow');
    t.flush();
    assert.equal(stats(t).installed, true);
    assert.equal(t.IO().prototype.observe, wrapped);
});

test('accepts POLL_INTERVAL as the polyfill marker even when it is null', () => {
    const t = setup({ observerClass: makeObserverClass('POLL_INTERVAL') });
    t.fire('viewbeforeshow');
    assert.equal(stats(t).installed, true);
});

test('native IntersectionObserver without the marker is left alone', () => {
    const t = setup({ observerClass: makeObserverClass(null) });
    const before = t.IO().prototype.observe;
    t.fire('viewbeforeshow');
    const s = stats(t);
    assert.equal(s.installed, false);
    assert.equal(s.polyfill, false);
    assert.equal(t.IO().prototype.observe, before);
});

test('no IntersectionObserver at all is left alone', () => {
    const t = setup({ observerClass: null });
    t.fire('viewbeforeshow');
    assert.equal(stats(t).installed, false);
    assert.equal(stats(t).polyfill, false);
});

test('observe, unobserve and disconnect are tracked', () => {
    const t = setup();
    t.fire('viewbeforeshow');
    const IO = t.IO();
    const a = new IO(function () {});
    const b = new IO(function () {});
    const n1 = t.node(), n2 = t.node(), n3 = t.node();
    a.observe(n1);
    a.observe(n2);
    a.observe(n2);
    b.observe(n3);
    assert.deepEqual([stats(t).observers, stats(t).targets], [2, 3]);
    assert.deepEqual(a.observed, [n1, n2]);
    a.unobserve(n1);
    assert.deepEqual([stats(t).observers, stats(t).targets], [2, 2]);
    assert.deepEqual(a.observed, [n2]);
    b.disconnect();
    assert.deepEqual([stats(t).observers, stats(t).targets], [1, 1]);
    assert.equal(b.disconnects, 1);
});

test('sweep unobserves detached targets, keeps attached ones, disconnects empty observers', () => {
    const t = setup();
    t.fire('viewbeforeshow');
    const IO = t.IO();
    const page1 = new IO(function () {});
    const page2 = new IO(function () {});
    const gone1 = t.node(), gone2 = t.node(), kept = t.node(), hidden = t.node();
    page1.observe(gone1);
    page1.observe(gone2);
    page2.observe(kept);
    page2.observe(hidden);
    t.detach(gone1);
    t.detach(gone2);
    t.fire('viewshow');
    t.flush();
    assert.deepEqual(page1.observed, []);
    assert.equal(page1.disconnects, 1);
    assert.deepEqual(page2.observed, [kept, hidden]);
    assert.equal(page2.disconnects, 0);
    const s = stats(t);
    assert.deepEqual([s.observers, s.targets, s.swept, s.disconnected], [1, 2, 2, 1]);
});

test('an observer with some attached targets stays connected', () => {
    const t = setup();
    t.fire('viewbeforeshow');
    const io = new (t.IO())(function () {});
    const gone = t.node(), kept = t.node();
    io.observe(gone);
    io.observe(kept);
    t.detach(gone);
    t.fire('viewshow');
    t.flush();
    assert.deepEqual(io.observed, [kept]);
    assert.equal(io.disconnects, 0);
    assert.deepEqual([stats(t).swept, stats(t).disconnected], [1, 0]);
});

test('sweep runs after a tick, and pending sweeps do not stack', () => {
    const t = setup();
    t.fire('viewbeforeshow');
    const io = new (t.IO())(function () {});
    const gone = t.node();
    io.observe(gone);
    t.detach(gone);
    t.fire('viewshow');
    t.fire('viewshow');
    assert.deepEqual(io.observed, [gone]);
    assert.equal(t.timers.length, 1);
    assert.equal(t.timers[0].ms, 0);
    t.flush();
    assert.deepEqual(io.observed, []);
    assert.equal(stats(t).swept, 1);
});

test('a later page change sweeps again', () => {
    const t = setup();
    t.fire('viewbeforeshow');
    const IO = t.IO();
    t.fire('viewshow');
    t.flush();
    const io = new IO(function () {});
    const n = t.node();
    io.observe(n);
    t.detach(n);
    t.fire('viewshow');
    t.flush();
    assert.equal(stats(t).disconnected, 1);
});

test('an exception in the sweep disables the cleanup without throwing', () => {
    const t = setup();
    t.fire('viewbeforeshow');
    const IO = t.IO();
    const io = new IO(function () {});
    const gone = t.node();
    io.observe(gone);
    t.detach(gone);
    t.document.documentElement.contains = function () { throw new Error('boom'); };
    t.fire('viewshow');
    assert.doesNotThrow(function () { t.flush(); });
    assert.equal(stats(t).installed, false);
    assert.equal(t.warnings.length, 1);
    assert.equal(t.warnings[0].tag, 'lazyCleanup');
    // Disabled: no more tracking and no more sweeps, but the observer still works.
    const other = t.node();
    io.observe(other);
    assert.deepEqual(io.observed, [gone, other]);
    assert.equal(stats(t).targets, 0);
    t.fire('viewshow');
    assert.equal(t.timers.length, 0);
    t.fire('viewshow');
    assert.equal(t.warnings.length, 1);
});

test('an exception from the original observe passes through and keeps tracking intact', () => {
    const t = setup();
    t.fire('viewbeforeshow');
    const IO = t.IO();
    const io = new IO(function () {});
    IO.prototype.observe.call(io, t.node());
    const fail = t.node();
    io.observed = null;
    assert.throws(function () { io.observe(fail); });
    assert.equal(stats(t).installed, true);
    assert.equal(stats(t).targets, 1);
});

test('stats start at zero', () => {
    const t = setup();
    t.fire('viewbeforeshow');
    assert.deepEqual(JSON.parse(JSON.stringify(stats(t))),
        { installed: true, polyfill: true, observers: 0, targets: 0, swept: 0, disconnected: 0 });
});

test('listens for viewbeforeshow and viewshow in the capture phase', () => {
    const t = setup();
    const view = t.document.listeners.filter(function (l) {
        return l.type === 'viewbeforeshow' || l.type === 'viewshow';
    });
    assert.deepEqual(view.map(function (l) { return [l.type, l.capture]; }),
        [['viewbeforeshow', true], ['viewshow', true]]);
});

test('retries the install on the next view event when IntersectionObserver is missing', () => {
    const t = setup({ observerClass: null });
    t.fire('viewbeforeshow');
    assert.equal(stats(t).installed, false);
    t.ctx.IntersectionObserver = makeObserverClass('THROTTLE_TIMEOUT');
    t.fire('viewshow');
    assert.equal(stats(t).installed, true);
    assert.equal(stats(t).polyfill, true);
});

test('a native IntersectionObserver ends the install attempts', () => {
    const t = setup({ observerClass: makeObserverClass(null) });
    t.fire('viewbeforeshow');
    t.ctx.IntersectionObserver = makeObserverClass('THROTTLE_TIMEOUT');
    t.fire('viewbeforeshow');
    assert.equal(stats(t).installed, false);
    assert.equal(stats(t).polyfill, false);
});

test('an empty record is not disconnected while the polyfill still holds untracked targets', () => {
    const t = setup();
    const IO = t.IO();
    const io = new IO(function () {});
    const early = t.node();
    io.observe(early);
    t.fire('viewbeforeshow');
    const gone = t.node();
    io.observe(gone);
    t.detach(gone);
    t.fire('viewshow');
    t.flush();
    assert.deepEqual(io.observed, [early]);
    assert.equal(io.disconnects, 0);
    const s = stats(t);
    assert.deepEqual([s.observers, s.targets, s.swept, s.disconnected], [0, 0, 1, 0]);
});

test('an empty record with an empty polyfill target list is disconnected', () => {
    const t = setup();
    t.fire('viewbeforeshow');
    const io = new (t.IO())(function () {});
    const gone = t.node();
    io.observe(gone);
    t.detach(gone);
    t.fire('viewshow');
    t.flush();
    assert.equal(io.disconnects, 1);
    assert.deepEqual([stats(t).observers, stats(t).disconnected], [0, 1]);
});

test('without a readable polyfill target list the sweep only unobserves', () => {
    const t = setup({ observerClass: makeObserverClass('THROTTLE_TIMEOUT', true) });
    t.fire('viewbeforeshow');
    const io = new (t.IO())(function () {});
    const gone = t.node();
    io.observe(gone);
    t.detach(gone);
    t.fire('viewshow');
    t.flush();
    assert.deepEqual(io.observed, []);
    assert.equal(io.disconnects, 0);
    const s = stats(t);
    assert.deepEqual([s.observers, s.swept, s.disconnected], [0, 1, 0]);
});
