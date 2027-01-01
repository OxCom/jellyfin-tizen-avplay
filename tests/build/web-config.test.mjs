import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const gulpBin = path.join(path.dirname(createRequire(import.meta.url).resolve('gulp')), 'bin/gulp.js');
const fixtureWeb = path.join(root, 'tests/fixtures/web');
const fixtureConfig = JSON.parse(fs.readFileSync(path.join(fixtureWeb, 'config.json'), 'utf8'));

// A scratch project plus a scratch jellyfin-web dist whose config.json the test controls.
// configText null leaves config.json out of the dist.
function makeWorkdir(configText) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-webcfg-'));
    try {
        ['gulpfile.babel.js', 'package.json', 'tizen.js'].forEach((name) => {
            fs.copyFileSync(path.join(root, name), path.join(dir, name));
        });
        fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
        fs.mkdirSync(path.join(dir, 'src'));
        fs.writeFileSync(path.join(dir, 'src/manifest.json'), '[]');
        const web = path.join(dir, 'web');
        fs.mkdirSync(web);
        ['index.html', 'main.jellyfin.bundle.js'].forEach((name) => {
            fs.copyFileSync(path.join(fixtureWeb, name), path.join(web, name));
        });
        if (configText !== null) {
            fs.writeFileSync(path.join(web, 'config.json'), configText);
        }
    } catch (err) {
        fs.rmSync(dir, { recursive: true, force: true });
        throw err;
    }
    return dir;
}

function build(dir) {
    execFileSync(process.execPath, [gulpBin], {
        cwd: dir,
        env: Object.assign({}, process.env, { JELLYFIN_WEB_DIR: path.join(dir, 'web') }),
        stdio: 'pipe'
    });
}

const output = (err) => String(err.stderr) + String(err.stdout) + err.message;

function withConfig(config) {
    return JSON.stringify(Object.assign({}, fixtureConfig, config), null, 2);
}

test('build removes only the syncPlay/plugin entry from www/config.json', () => {
    const dir = makeWorkdir(fs.readFileSync(path.join(fixtureWeb, 'config.json'), 'utf8'));
    try {
        build(dir);
        const built = JSON.parse(fs.readFileSync(path.join(dir, 'www/config.json'), 'utf8'));
        const expected = Object.assign({}, fixtureConfig, {
            plugins: fixtureConfig.plugins.filter((p) => p !== 'syncPlay/plugin')
        });
        assert.ok(fixtureConfig.plugins.includes('syncPlay/plugin'), 'fixture lists SyncPlay');
        assert.deepEqual(built, expected);
        assert.equal(built.plugins.length, fixtureConfig.plugins.length - 1);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('build keeps a lookalike plugin entry: the match is exact', () => {
    const plugins = fixtureConfig.plugins.concat(['syncPlay/plugin2', 'other/syncPlay/plugin']);
    const dir = makeWorkdir(withConfig({ plugins: plugins }));
    try {
        build(dir);
        const built = JSON.parse(fs.readFileSync(path.join(dir, 'www/config.json'), 'utf8'));
        assert.deepEqual(built.plugins, plugins.filter((p) => p !== 'syncPlay/plugin'));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

[
    ['plugins is not an array', withConfig({ plugins: { syncPlay: 'syncPlay/plugin' } })],
    ['plugins is missing', JSON.stringify({ themes: [] })],
    ['the config is an array', JSON.stringify(['syncPlay/plugin'])],
    ['the config is not JSON', '{ "plugins": [ '],
    ['a plugin entry is not a string', withConfig({ plugins: ['syncPlay/plugin', 7] })],
    ['the syncPlay/plugin entry is absent', withConfig({ plugins: ['htmlVideoPlayer/plugin'] })],
    ['the syncPlay/plugin entry appears twice', withConfig({ plugins: ['syncPlay/plugin', 'syncPlay/plugin'] })]
].forEach(([name, text]) => {
    test('build fails loudly when ' + name, () => {
        const dir = makeWorkdir(text);
        try {
            assert.throws(() => build(dir), (err) => /config\.json: /.test(output(err)));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

test('build fails loudly when jellyfin-web has no config.json', () => {
    const dir = makeWorkdir(null);
    try {
        assert.throws(() => build(dir), (err) => /config\.json: /.test(output(err)));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
