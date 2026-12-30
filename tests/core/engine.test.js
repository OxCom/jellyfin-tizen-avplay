import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from '../helpers/sandbox.js';

function load(settings) {
    const ctx = loadScripts(['src/core/log.js', 'src/core/settings.js', 'src/core/engine.js']);
    const ns = ctx.JellyfinTizen;
    if (settings) {
        ns.settings.set(settings);
    }
    return ns;
}

function avplay(available) {
    return { id: 'avplay', isAvailable: () => available };
}

test('auto picks avplay when registered and available', () => {
    const ns = load({ engine: 'auto' });
    ns.engine.register(avplay(true));
    assert.equal(ns.engine.selected(), 'avplay');
});

test('auto picks html5 when avplay is unavailable or not registered', () => {
    const ns = load({ engine: 'auto' });
    assert.equal(ns.engine.selected(), 'html5');
    ns.engine.register(avplay(false));
    assert.equal(ns.engine.selected(), 'html5');
});

test('auto never chooses mse', () => {
    const ns = load({ engine: 'auto' });
    ns.engine.register({ id: 'mse', isAvailable: () => true });
    assert.equal(ns.engine.selected(), 'html5');
});

test('an unavailable selected engine resolves to html5, html5 needs no registration', () => {
    const ns = load({ engine: 'avplay' });
    assert.equal(ns.engine.selected(), 'html5');
    ns.engine.register(avplay(true));
    assert.equal(ns.engine.selected(), 'avplay');
    ns.settings.set({ engine: 'html5' });
    assert.equal(ns.engine.selected(), 'html5');
});

test('availability is evaluated on each call', () => {
    const ns = load({ engine: 'avplay' });
    let up = false;
    ns.engine.register({ id: 'avplay', isAvailable: () => up });
    assert.equal(ns.engine.selected(), 'html5');
    up = true;
    assert.equal(ns.engine.selected(), 'avplay');
});

test('a throwing isAvailable counts as unavailable', () => {
    const ns = load({ engine: 'avplay' });
    ns.engine.register({ id: 'avplay', isAvailable: () => { throw new Error('x'); } });
    assert.equal(ns.engine.selected(), 'html5');
});

test('shouldHandle follows selection and is false after markFailed', () => {
    const ns = load({ engine: 'avplay' });
    ns.engine.register(avplay(true));
    assert.equal(ns.engine.shouldHandle('avplay', 'i1'), true);
    assert.equal(ns.engine.shouldHandle('html5', 'i1'), false);
    ns.engine.markFailed('avplay', 'i1');
    assert.equal(ns.engine.shouldHandle('avplay', 'i1'), false);
    assert.equal(ns.engine.shouldHandle('avplay', 'i2'), true);
});

test('missing itemId is never failed and never stored', () => {
    const ns = load({ engine: 'avplay' });
    ns.engine.register(avplay(true));
    ns.engine.markFailed('avplay', undefined);
    ns.engine.markFailed('avplay', null);
    assert.equal(ns.engine.shouldHandle('avplay', undefined), true);
    assert.equal(ns.engine.shouldHandle('avplay', null), true);
    assert.equal(ns.engine.shouldHandle('avplay', 'undefined'), true);
    assert.equal(ns.engine.shouldHandle('avplay', 'null'), true);
});

test('fallbackTarget gives html5 once, then null', () => {
    const ns = load({ engine: 'avplay', fallback: true });
    assert.equal(ns.engine.fallbackTarget('avplay', 'i1'), 'html5');
    assert.equal(ns.engine.fallbackTarget('avplay', 'i1'), null);
    assert.equal(ns.engine.fallbackTarget('avplay', 'i2'), 'html5');
});

test('fallbackTarget skips the failing engine and picks an available one', () => {
    const ns = load({ fallback: true });
    ns.engine.register(avplay(true));
    assert.equal(ns.engine.fallbackTarget('html5', 'i1'), 'avplay');
});

test('fallbackTarget returns null when avplay is not registered, and records nothing', () => {
    const ns = load({ fallback: true });
    assert.equal(ns.engine.fallbackTarget('html5', 'i1'), null);
    ns.engine.register(avplay(true));
    assert.equal(ns.engine.fallbackTarget('html5', 'i1'), 'avplay');
});

test('fallbackTarget returns null when the candidate is unavailable, and records nothing', () => {
    const ns = load({ fallback: true });
    let up = false;
    ns.engine.register({ id: 'avplay', isAvailable: () => up });
    assert.equal(ns.engine.fallbackTarget('html5', 'i1'), null);
    up = true;
    assert.equal(ns.engine.fallbackTarget('html5', 'i1'), 'avplay');
});

test('markFailed for one engine leaves other engines on the same item unaffected', () => {
    const ns = load({ engine: 'html5' });
    ns.engine.register(avplay(true));
    ns.engine.markFailed('avplay', 'i1');
    assert.equal(ns.engine.shouldHandle('html5', 'i1'), true);
});

['hasOwnProperty', '__proto__', 'constructor', 'toString'].forEach((id) => {
    test('item id ' + id + ' is tracked like any other id', () => {
        const ns = load({ engine: 'avplay', fallback: true });
        ns.engine.register(avplay(true));
        assert.equal(ns.engine.fallbackTarget('avplay', id), 'html5');
        assert.equal(ns.engine.fallbackTarget('avplay', id), null);
        assert.equal(ns.engine.shouldHandle('avplay', id), true);
        ns.engine.markFailed('avplay', id);
        assert.equal(ns.engine.shouldHandle('avplay', id), false);
    });
});

test('an engine registered with a hostile id does not break lookups', () => {
    const ns = load({ engine: 'hasOwnProperty' });
    ns.engine.register({ id: 'hasOwnProperty', isAvailable: () => true });
    assert.doesNotThrow(() => ns.engine.selected());
    assert.doesNotThrow(() => ns.engine.fallbackTarget('avplay', 'i1'));
});

test('fallback false gives null and records nothing', () => {
    const ns = load({ engine: 'avplay', fallback: false });
    assert.equal(ns.engine.fallbackTarget('avplay', 'i1'), null);
    ns.settings.set({ fallback: true });
    assert.equal(ns.engine.fallbackTarget('avplay', 'i1'), 'html5');
});

test('fallbackTarget without itemId returns null because it cannot be bounded', () => {
    const ns = load({ fallback: true });
    assert.equal(ns.engine.fallbackTarget('avplay', undefined), null);
});

test('pluginNames lists the AVPlay plugin only when webapis.avplay exists', () => {
    const files = ['src/core/log.js', 'src/core/settings.js', 'src/core/engine.js'];
    const names = (globals) => JSON.parse(JSON.stringify(loadScripts(files, globals).JellyfinTizen.engine.pluginNames()));
    const player = function () {};
    assert.deepEqual(names({ webapis: { avplay: {} }, TizenAvplayPlayer: player }), ['TizenAvplayPlayer']);
    assert.deepEqual(names({ webapis: { avplay: {} } }), []);
    assert.deepEqual(names({ webapis: { avplay: {} }, TizenAvplayPlayer: {} }), []);
    assert.deepEqual(names({ webapis: {}, TizenAvplayPlayer: player }), []);
    assert.deepEqual(names(), []);
});

test('_reset clears failures and switches', () => {
    const ns = load({ engine: 'avplay', fallback: true });
    ns.engine.register(avplay(true));
    ns.engine.markFailed('avplay', 'i1');
    ns.engine.fallbackTarget('avplay', 'i1');
    ns.engine._reset();
    assert.equal(ns.engine.selected(), 'html5');
    ns.engine.register(avplay(true));
    assert.equal(ns.engine.shouldHandle('avplay', 'i1'), true);
    assert.equal(ns.engine.fallbackTarget('avplay', 'i1'), 'html5');
});
