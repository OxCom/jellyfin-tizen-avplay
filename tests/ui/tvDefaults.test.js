import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadScripts } from '../helpers/sandbox.js';
import { createLocalStorage } from '../helpers/mocks.js';

function setup(opts) {
    const o = opts || {};
    const listeners = {};
    const document = {
        addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
        removeEventListener() {}
    };
    const storage = o.localStorage || createLocalStorage();
    const globals = { document: document, localStorage: storage };
    if (o.userId !== undefined) {
        globals.ApiClient = { getCurrentUserId() { return o.userId; } };
    }
    const ctx = loadScripts(['src/ui/tvDefaults.js'], globals);
    function fire(type) {
        (listeners[type] || []).forEach((fn) => fn({ type: type, target: {} }));
    }
    return { ctx, storage, listeners, fire };
}

test('seeds <userId>-blurhash to false on viewshow when the key is absent', () => {
    const t = setup({ userId: 'u1' });
    t.fire('viewshow');
    assert.equal(t.storage.getItem('u1-blurhash'), 'false');
});

test('seeds on viewbeforeshow too, before the first page renders its cards', () => {
    const t = setup({ userId: 'u1' });
    t.fire('viewbeforeshow');
    assert.equal(t.storage.getItem('u1-blurhash'), 'false');
});

test('seeds once: a later user choice of true survives further view events', () => {
    const t = setup({ userId: 'u1' });
    t.fire('viewshow');
    t.storage.setItem('u1-blurhash', 'true');
    t.fire('viewbeforeshow');
    t.fire('viewshow');
    assert.equal(t.storage.getItem('u1-blurhash'), 'true');
});

['true', 'false', ''].forEach((value) => {
    test('never overwrites an existing value ' + JSON.stringify(value), () => {
        const storage = createLocalStorage();
        storage.setItem('u1-blurhash', value);
        const writes = [];
        const setItem = storage.setItem;
        storage.setItem = function (k, v) { writes.push([k, v]); setItem(k, v); };
        const t = setup({ userId: 'u1', localStorage: storage });
        t.fire('viewshow');
        assert.equal(t.storage.getItem('u1-blurhash'), value);
        assert.deepEqual(writes, []);
    });
});

test('seeds each signed-in user separately', () => {
    const storage = createLocalStorage();
    storage.setItem('u1-blurhash', 'true');
    const t = setup({ userId: 'u2', localStorage: storage });
    t.fire('viewshow');
    assert.equal(storage.getItem('u1-blurhash'), 'true');
    assert.equal(storage.getItem('u2-blurhash'), 'false');
});

[
    ['no ApiClient', undefined],
    ['no signed-in user (null)', null],
    ['no signed-in user (empty)', '']
].forEach(([name, userId]) => {
    test('writes nothing with ' + name, () => {
        const storage = createLocalStorage();
        const writes = [];
        storage.setItem = function (k, v) { writes.push([k, v]); };
        const t = setup({ userId: userId, localStorage: storage });
        t.fire('viewshow');
        assert.deepEqual(writes, []);
    });
});

test('a throwing localStorage raises no exception', () => {
    const storage = {
        getItem() { throw new Error('SecurityError'); },
        setItem() { throw new Error('QuotaExceededError'); }
    };
    const t = setup({ userId: 'u1', localStorage: storage });
    assert.doesNotThrow(() => t.fire('viewshow'));
});

test('a throwing setItem after an absent read raises no exception', () => {
    const storage = {
        getItem() { return null; },
        setItem() { throw new Error('QuotaExceededError'); }
    };
    const t = setup({ userId: 'u1', localStorage: storage });
    assert.doesNotThrow(() => t.fire('viewshow'));
});

test('a throwing getCurrentUserId raises no exception', () => {
    const storage = createLocalStorage();
    const t = setup({ localStorage: storage });
    t.ctx.ApiClient = { getCurrentUserId() { throw new Error('no server'); } };
    assert.doesNotThrow(() => t.fire('viewshow'));
    assert.equal(storage.getItem('undefined-blurhash'), null);
});

test('listens for viewbeforeshow and viewshow on document', () => {
    const t = setup({ userId: 'u1' });
    assert.equal((t.listeners.viewshow || []).length, 1);
    assert.equal((t.listeners.viewbeforeshow || []).length, 1);
});
