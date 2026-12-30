import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const script = path.join(root, 'scripts/set-app-id.mjs');

const goodEnv = {
    TIZEN_PACKAGE_ID: 'AbCdE12345',
    TIZEN_APP_NAME: 'JellyfinAVP',
    TIZEN_DISPLAY_NAME: 'Jellyfin AVPlay'
};

function run(env) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-appid-'));
    const file = path.join(dir, 'config.xml');
    fs.copyFileSync(path.join(root, 'config.xml'), file);
    // Drop the caller's own TIZEN_* values so the test controls every input.
    const base = Object.assign({}, process.env);
    Object.keys(base).forEach((k) => { if (k.indexOf('TIZEN_') === 0) delete base[k]; });
    const result = spawnSync(process.execPath, [script, file], {
        env: Object.assign(base, env),
        encoding: 'utf8'
    });
    const xml = fs.readFileSync(file, 'utf8');
    fs.rmSync(dir, { recursive: true, force: true });
    return { result, xml };
}

test('rewrites application id, package and name', () => {
    const { result, xml } = run(goodEnv);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(xml.includes('id="AbCdE12345.JellyfinAVP" package="AbCdE12345"'));
    assert.ok(xml.includes('<name>Jellyfin AVPlay</name>'));
});

test('rejects a package id that is not 10 alphanumerics', () => {
    const { result } = run(Object.assign({}, goodEnv, { TIZEN_PACKAGE_ID: 'short' }));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /TIZEN_PACKAGE_ID/);
});

test('rejects a missing app name', () => {
    const env = Object.assign({}, goodEnv);
    delete env.TIZEN_APP_NAME;
    const { result } = run(env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /TIZEN_APP_NAME/);
});

test('rejects an app name with punctuation', () => {
    const { result } = run(Object.assign({}, goodEnv, { TIZEN_APP_NAME: 'Jelly-fin' }));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /TIZEN_APP_NAME/);
});

test('rejects a missing display name', () => {
    const env = Object.assign({}, goodEnv);
    delete env.TIZEN_DISPLAY_NAME;
    const { result } = run(env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /TIZEN_DISPLAY_NAME/);
});

test('does not touch the file when validation fails', () => {
    const { xml } = run(Object.assign({}, goodEnv, { TIZEN_PACKAGE_ID: 'short' }));
    assert.equal(xml, fs.readFileSync(path.join(root, 'config.xml'), 'utf8'));
});

test('rejects an unset package id', () => {
    const env = Object.assign({}, goodEnv);
    delete env.TIZEN_PACKAGE_ID;
    const { result } = run(env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /TIZEN_PACKAGE_ID/);
});

test('sets the widget version when TIZEN_APP_VERSION is given', () => {
    const { result, xml } = run(Object.assign({}, goodEnv, { TIZEN_APP_VERSION: '1.2.3' }));
    assert.equal(result.status, 0, result.stderr);
    assert.match(xml, /<widget\b[^>]*\bversion="1\.2\.3"/);
});

test('keeps the widget version when TIZEN_APP_VERSION is unset', () => {
    const { result, xml } = run(goodEnv);
    assert.equal(result.status, 0, result.stderr);
    assert.match(xml, /<widget\b[^>]*\bversion="0\.1\.0"/);
});

test('keeps the widget version when TIZEN_APP_VERSION is empty', () => {
    const { result, xml } = run(Object.assign({}, goodEnv, { TIZEN_APP_VERSION: '' }));
    assert.equal(result.status, 0, result.stderr);
    assert.match(xml, /<widget\b[^>]*\bversion="0\.1\.0"/);
});

for (const bad of ['v1.2.3', '1.2', '1.2.3.4', '1.2.x', '1.2.3-rc1', ' 1.2.3']) {
    test('rejects TIZEN_APP_VERSION ' + JSON.stringify(bad), () => {
        const { result, xml } = run(Object.assign({}, goodEnv, { TIZEN_APP_VERSION: bad }));
        assert.equal(result.status, 1);
        assert.match(result.stderr, /TIZEN_APP_VERSION/);
        assert.equal(xml, fs.readFileSync(path.join(root, 'config.xml'), 'utf8'));
    });
}

test('inserts replacement patterns in the display name literally', () => {
    const display = 'Jelly $1 $& $` $\' $$ x';
    const { result, xml } = run(Object.assign({}, goodEnv, { TIZEN_DISPLAY_NAME: display }));
    assert.equal(result.status, 0, result.stderr);
    // & is XML-escaped; every $ pattern must survive untouched.
    const escaped = display.replace(/&/g, '&amp;');
    assert.ok(xml.includes('<name>' + escaped + '</name>'));
    const expected = fs.readFileSync(path.join(root, 'config.xml'), 'utf8')
        .replace(/(<tizen:application\b[^>]*?\bid=")[^"]*(")/, (m, a, b) => a + 'AbCdE12345.JellyfinAVP' + b)
        .replace(/(<tizen:application\b[^>]*?\bpackage=")[^"]*(")/, (m, a, b) => a + 'AbCdE12345' + b)
        .replace(/(<name>)[^<]*(<\/name>)/, (m, a, b) => a + escaped + b);
    assert.equal(xml, expected);
});
