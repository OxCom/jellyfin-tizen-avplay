import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from '../helpers/sandbox.js';

const KEY = 'jellyfin-tizen-playback';
const TIZEN_2 = 'Mozilla/5.0 (SMART-TV; Linux; Tizen 2.3) AppleWebKit/538.1';
const TIZEN_65 = 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.5) AppleWebKit/537.36';

function load(globals) {
    const ctx = loadScripts(['src/core/log.js', 'src/core/settings.js'], globals);
    return { ctx, ns: ctx.JellyfinTizen, storage: ctx.localStorage };
}

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

test('corrupt JSON falls back to defaults and logs one warn', () => {
    const { ns, storage } = load();
    storage.setItem(KEY, '{bad');
    assert.deepEqual(clone(ns.settings.get()), clone(ns.settings.defaults()));
    const entries = ns.log.entries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].level, 'warn');
    assert.equal(entries[0].tag, 'Settings');
});

test('defaults have the documented shape', () => {
    const { ns } = load();
    assert.deepEqual(clone(ns.settings.defaults()), {
        schema: 1, engine: 'html5', preset: 'automatic', fallback: true, debug: false
    });
    assert.equal(ns.settings.KEY, KEY);
    assert.equal(ns.settings.SCHEMA, 1);
});

test('set persists known keys only', () => {
    const { ns, storage } = load();
    const result = ns.settings.set({ engine: 'avplay', bogus: 1 });
    assert.equal(result.engine, 'avplay');
    assert.equal('bogus' in result, false);
    const stored = JSON.parse(storage.getItem(KEY));
    assert.equal(stored.engine, 'avplay');
    assert.equal('bogus' in stored, false);
});

test('set rejects an invalid value and keeps the current one', () => {
    const { ns } = load();
    assert.equal(ns.settings.set({ engine: 'vlc' }).engine, 'html5');
    assert.equal(ns.settings.set({ fallback: 'yes' }).fallback, true);
    ns.settings.set({ engine: 'mse' });
    assert.equal(ns.settings.set({ engine: 'vlc' }).engine, 'mse');
});

test('set with a non-object patch changes nothing', () => {
    const { ns } = load();
    ns.settings.set({ engine: 'avplay' });
    assert.equal(ns.settings.set(null).engine, 'avplay');
    assert.equal(ns.settings.set('x').engine, 'avplay');
});

test('schema 0 data migrates to schema 1', () => {
    const { ns, storage } = load();
    storage.setItem(KEY, JSON.stringify({ schema: 0, engine: 'avplay', debug: true }));
    const got = ns.settings.get();
    assert.equal(got.schema, 1);
    assert.equal(got.engine, 'avplay');
    assert.equal(got.debug, true);
    assert.equal(got.preset, 'automatic');
});

test('get returns a fresh object each call', () => {
    const { ns } = load();
    const a = ns.settings.get();
    a.engine = 'mse';
    assert.equal(ns.settings.get().engine, 'html5');
});

test('reset restores defaults', () => {
    const { ns } = load();
    ns.settings.set({ engine: 'avplay', debug: true });
    assert.deepEqual(clone(ns.settings.reset()), clone(ns.settings.defaults()));
    assert.equal(ns.settings.get().engine, 'html5');
});

test('get does not throw when localStorage throws', () => {
    const { ns } = load({ localStorage: { getItem() { throw new Error('denied'); }, setItem() {} } });
    assert.deepEqual(clone(ns.settings.get()), clone(ns.settings.defaults()));
});

test('set survives a write error, logs warn and returns effective settings', () => {
    const { ns } = load({ localStorage: { getItem() { return null; }, setItem() { throw new Error('quota'); } } });
    const result = ns.settings.set({ engine: 'avplay' });
    assert.equal(result.engine, 'avplay');
    const warns = ns.log.entries().filter((e) => e.level === 'warn' && e.tag === 'Settings');
    assert.equal(warns.length, 1);
});

test('fields declare owners', () => {
    const { ns } = load();
    const f = clone(ns.settings.fields);
    assert.deepEqual(f.engine, { values: ['html5', 'avplay', 'mse', 'auto'], owner: 'client' });
    assert.deepEqual(f.preset, { values: ['automatic', 'legacy', 'modern', 'compat'], owner: 'DeviceProfile' });
    assert.deepEqual(f.fallback, { type: 'boolean', owner: 'client' });
    assert.deepEqual(f.debug, { type: 'boolean', owner: 'client' });
});

test('resolvePreset maps automatic by Tizen major version', () => {
    const { ns } = load();
    assert.equal(ns.settings.resolvePreset('automatic', TIZEN_2), 'legacy');
    assert.equal(ns.settings.resolvePreset('automatic', TIZEN_65), 'modern');
    assert.equal(ns.settings.resolvePreset('automatic', 'Mozilla/5.0 Chrome'), 'modern');
    assert.equal(ns.settings.resolvePreset('automatic', undefined), 'modern');
});

test('resolvePreset passes explicit presets through and never returns automatic', () => {
    const { ns } = load();
    ['legacy', 'modern', 'compat'].forEach((p) => {
        assert.equal(ns.settings.resolvePreset(p, TIZEN_65), p);
    });
    assert.equal(ns.settings.resolvePreset('compat', TIZEN_2), 'compat');
    assert.equal(ns.settings.resolvePreset('bogus', TIZEN_2), 'legacy');
});

test('stored JSON with an own hasOwnProperty key does not throw and gives defaults', () => {
    const { ns, storage } = load();
    storage.setItem(KEY, '{"hasOwnProperty":1}');
    assert.deepEqual(clone(ns.settings.get()), clone(ns.settings.defaults()));
    const warns = ns.log.entries().filter((e) => e.level === 'warn');
    assert.equal(warns.length, 0);
});

test('stored JSON with an own hasOwnProperty key still honours known fields', () => {
    const { ns, storage } = load();
    storage.setItem(KEY, '{"hasOwnProperty":1,"engine":"avplay"}');
    assert.equal(ns.settings.get().engine, 'avplay');
});

test('set with a hasOwnProperty key or a null-prototype patch does not throw', () => {
    const { ns } = load();
    assert.doesNotThrow(() => ns.settings.set({ hasOwnProperty: 1 }));
    assert.doesNotThrow(() => ns.settings.set(Object.create(null)));
    const patch = Object.create(null);
    patch.engine = 'avplay';
    assert.equal(ns.settings.set(patch).engine, 'avplay');
});

test('a corrupt stored value warns once per distinct value, not on every get', () => {
    const { ns, storage } = load();
    storage.setItem(KEY, '{bad');
    ns.settings.get();
    ns.settings.get();
    ns.settings.get();
    assert.equal(ns.log.entries().filter((e) => e.level === 'warn').length, 1);
    storage.setItem(KEY, '{worse');
    ns.settings.get();
    ns.settings.get();
    assert.equal(ns.log.entries().filter((e) => e.level === 'warn').length, 2);
});

test('a newer stored schema warns and keeps known fields only', () => {
    const { ns, storage } = load();
    storage.setItem(KEY, JSON.stringify({ schema: 9, engine: 'avplay', future: true }));
    const got = ns.settings.get();
    assert.equal(got.engine, 'avplay');
    assert.equal(got.schema, 1);
    assert.equal('future' in got, false);
    const warns = ns.log.entries().filter((e) => e.level === 'warn');
    assert.equal(warns.length, 1);
    assert.match(warns[0].message || warns[0].msg || JSON.stringify(warns[0]), /newer/);
});

['[]', '5', 'null'].forEach((text) => {
    test('non-object stored JSON ' + text + ' falls back to defaults', () => {
        const { ns, storage } = load();
        storage.setItem(KEY, text);
        assert.deepEqual(clone(ns.settings.get()), clone(ns.settings.defaults()));
    });
});

test('resolvePreset treats Tizen 3.0 as modern and Tizen 2.4 as legacy', () => {
    const { ns } = load();
    assert.equal(ns.settings.resolvePreset('automatic', 'Mozilla/5.0 (SMART-TV; Linux; Tizen 3.0)'), 'modern');
    assert.equal(ns.settings.resolvePreset('automatic', 'Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4)'), 'legacy');
});

test('fields and their descriptors are frozen', () => {
    const { ns } = load();
    assert.equal(Object.isFrozen(ns.settings.fields), true);
    Object.keys(ns.settings.fields).forEach((name) => {
        assert.equal(Object.isFrozen(ns.settings.fields[name]), true, name);
    });
});
