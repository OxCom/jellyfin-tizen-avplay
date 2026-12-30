import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAvplayMock, createTizenMock, createPluginDeps } from './mocks.js';
import { loadScripts } from './sandbox.js';

test('state follows Samsung semantics', () => {
    const m = createAvplayMock();
    assert.equal(m.api.getState(), 'NONE');
    m.api.open('url');
    assert.equal(m.api.getState(), 'IDLE');
    m.api.prepareAsync(() => {}, () => {});
    assert.equal(m.api.getState(), 'IDLE');
    m.resolvePrepare();
    assert.equal(m.api.getState(), 'READY');
    m.api.play();
    assert.equal(m.api.getState(), 'PLAYING');
    m.api.pause();
    assert.equal(m.api.getState(), 'PAUSED');
    m.api.stop();
    assert.equal(m.api.getState(), 'IDLE');
    m.api.close();
    assert.equal(m.api.getState(), 'NONE');
});

test('async callbacks fire only when the test triggers them', () => {
    const m = createAvplayMock();
    let ok = 0;
    let failed = null;
    m.api.open('url');
    m.api.prepareAsync(() => { ok++; }, (e) => { failed = e; });
    assert.equal(ok, 0);
    m.rejectPrepare('boom');
    assert.equal(failed, 'boom');
    assert.equal(m.api.getState(), 'IDLE');
    assert.throws(() => m.resolvePrepare(), /no prepareAsync pending/);

    let seeked = 0;
    m.api.seekTo(5000, () => { seeked++; }, () => {});
    assert.equal(seeked, 0);
    m.resolveSeek();
    assert.equal(seeked, 1);
    assert.equal(m.api.getCurrentTime(), 5000);
});

test('calls records name and arguments in order', () => {
    const m = createAvplayMock();
    m.api.open('u');
    m.api.setDisplayRect(0, 0, 1920, 1080);
    m.api.play();
    assert.deepEqual(m.calls.map((c) => c[0]), ['open', 'setDisplayRect', 'play']);
    assert.deepEqual(m.calls[1][1], [0, 0, 1920, 1080]);
});

test('fire invokes the registered listener callback with its arguments', () => {
    const m = createAvplayMock();
    const seen = [];
    m.api.setListener({ oncurrentplaytime(ms) { seen.push(ms); } });
    m.fire('oncurrentplaytime', 1234);
    assert.deepEqual(seen, [1234]);
    assert.throws(() => m.fire('onerror'), /no listener/);
});

test('omit removes methods to simulate older firmware', () => {
    const m = createAvplayMock({ omit: ['prepareAsync', 'suspend'] });
    assert.equal(typeof m.api.prepareAsync, 'undefined');
    assert.equal(typeof m.api.suspend, 'undefined');
    assert.equal(typeof m.api.prepare, 'function');
});

test('setState overrides the state directly', () => {
    const m = createAvplayMock();
    m.setState('PAUSED');
    assert.equal(m.api.getState(), 'PAUSED');
});

test('plugin deps events record triggers and deliver to handlers', () => {
    const deps = createPluginDeps();
    const got = [];
    const target = {};
    deps.events.on(target, 'pause', (e) => got.push(e.type));
    deps.events.trigger(target, 'pause');
    deps.events.off(target, 'pause');
    deps.events.trigger(target, 'pause');
    assert.deepEqual(got, ['pause']);
    assert.equal(deps.events.log.length, 2);
});

test('tizen mock records registered keys', () => {
    const t = createTizenMock();
    t.tvinputdevice.registerKey('MediaPlay');
    assert.deepEqual(t.registeredKeys, ['MediaPlay']);
});

test('sandbox shares one context across files and window is the context', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-sandbox-'));
    try {
        const a = path.join(dir, 'a.js');
        const b = path.join(dir, 'b.js');
        fs.writeFileSync(a, 'window.shared = 41; var viaVar = 1;');
        fs.writeFileSync(b, 'window.result = shared + 1 + viaVar + (window === this ? 0 : 100); localStorage.setItem("k", extra);');
        const ctx = loadScripts([a, b], { extra: 'v' });
        assert.equal(ctx.result, 43);
        assert.equal(ctx.localStorage.getItem('k'), 'v');
        assert.equal(typeof ctx.document.createElement, 'function');
        assert.equal(typeof ctx.setTimeout, 'function');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('strict mode throws InvalidStateError for disallowed states and records them', () => {
    const m = createAvplayMock({ strict: true });
    assert.throws(() => m.api.pause(), { name: 'InvalidStateError' });
    assert.throws(() => m.api.play(), { name: 'InvalidStateError' });
    assert.deepEqual(m.illegal, [['pause', 'NONE'], ['play', 'NONE']]);
    assert.equal(m.calls.length, 0);
    assert.equal(m.api.getState(), 'NONE');

    m.api.open('u');
    m.api.setListener({});
    m.api.prepareAsync(() => {}, () => {});
    m.resolvePrepare();
    m.api.play();
    m.api.seekTo(1000, () => {}, () => {});
    assert.throws(() => m.api.pause(), { name: 'InvalidStateError' });
    assert.deepEqual(m.illegal[2], ['pause', 'SEEKING']);
    m.resolveSeek();
    m.api.pause();
    m.api.stop();
    m.api.close();
    assert.equal(m.illegal.length, 3);
});

test('non-strict mode allows any call', () => {
    const m = createAvplayMock();
    m.api.pause();
    assert.deepEqual(m.illegal, []);
});

test('strict mode allows close during an unfinished seek and close discards the seek', () => {
    const m = createAvplayMock({ strict: true });
    m.api.open('u');
    m.api.prepareAsync(() => {}, () => {});
    m.resolvePrepare();
    m.api.seekTo(1000, () => {}, () => {});
    m.api.close();
    assert.equal(m.api.getState(), 'NONE');
    assert.deepEqual(m.illegal, []);
    assert.throws(() => m.resolveSeek(), /no seekTo pending/);
    m.api.open('u');
    assert.deepEqual(m.illegal, []);
});
