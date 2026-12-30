import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// Run gulp through node itself: node_modules/.bin holds a POSIX shim on Linux and a .cmd on Windows.
const gulpBin = path.join(path.dirname(createRequire(import.meta.url).resolve('gulp')), 'bin/gulp.js');

// Build in a scratch copy so a developer's real www/ and src/manifest.json stay untouched.
function makeWorkdir(manifest, files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-inject-'));
    try {
        populate(dir, manifest, files);
    } catch (err) {
        fs.rmSync(dir, { recursive: true, force: true });
        throw err;
    }
    return dir;
}

function populate(dir, manifest, files) {
    fs.copyFileSync(path.join(root, 'gulpfile.babel.js'), path.join(dir, 'gulpfile.babel.js'));
    fs.copyFileSync(path.join(root, 'package.json'), path.join(dir, 'package.json'));
    fs.copyFileSync(path.join(root, 'tizen.js'), path.join(dir, 'tizen.js'));
    // A junction needs no admin rights on Windows.
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src/manifest.json'), JSON.stringify(manifest));
    Object.keys(files).forEach((name) => {
        const target = path.join(dir, 'src', name);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, files[name]);
    });
}

function build(dir) {
    execFileSync(process.execPath, [gulpBin], {
        cwd: dir,
        env: Object.assign({}, process.env, {
            JELLYFIN_WEB_DIR: path.join(root, 'tests/fixtures/web')
        }),
        stdio: 'pipe'
    });
}

test('injects manifest scripts after tizen.js in manifest order and copies them', () => {
    const manifest = ['a.js', 'lib/b.js', 'style.css'];
    const dir = makeWorkdir(manifest, {
        'a.js': 'var a = 1;',
        'lib/b.js': 'var b = 2;',
        'style.css': 'body {}'
    });
    try {
        build(dir);
        const html = fs.readFileSync(path.join(dir, 'www/index.html'), 'utf8');
        const tizenAt = html.indexOf('../tizen.js');
        const aAt = html.indexOf('src="src/a.js"');
        const bAt = html.indexOf('src="src/lib/b.js"');
        const mainAt = html.indexOf('main.jellyfin.bundle.js');
        assert.ok(tizenAt >= 0, 'tizen.js injected');
        assert.ok(aAt > tizenAt, 'a.js after tizen.js');
        assert.ok(bAt > aAt, 'b.js after a.js');
        assert.ok(mainAt > bAt, 'main bundle still last');
        const linkAt = html.indexOf('<link rel="stylesheet" href="src/style.css">');
        assert.ok(linkAt > html.indexOf('<head'), 'css link injected');
        assert.ok(linkAt < html.indexOf('</head>'), 'css link inside head');
        assert.ok(fs.existsSync(path.join(dir, 'www/src/style.css')));
        assert.ok(fs.existsSync(path.join(dir, 'www/src/a.js')));
        assert.ok(fs.existsSync(path.join(dir, 'www/src/lib/b.js')));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('css links keep manifest order', () => {
    const dir = makeWorkdir(['x/b.css', 'a.css'], { 'x/b.css': 'b{}', 'a.css': 'a{}' });
    try {
        build(dir);
        const html = fs.readFileSync(path.join(dir, 'www/index.html'), 'utf8');
        const bAt = html.indexOf('href="src/x/b.css"');
        assert.ok(bAt >= 0);
        assert.ok(html.indexOf('href="src/a.css"') > bAt);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

const output = (err) => String(err.stderr) + String(err.stdout) + err.message;

['../evil.js', '/abs.js', 'sub/../x.js', 'sub\\..\\x.js', 'C:\\abs.js', 'a\\b.js', '\\\\host\\share.js'].forEach((entry) => {
    test('rejects manifest entry ' + JSON.stringify(entry), () => {
        const dir = makeWorkdir([entry], {});
        try {
            assert.throws(() => build(dir), (err) => /manifest\.json: invalid entry/.test(output(err)));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

test('accepts a file name that merely contains two dots', () => {
    const dir = makeWorkdir(['a..b.js'], { 'a..b.js': 'var a;' });
    try {
        build(dir);
        assert.ok(fs.readFileSync(path.join(dir, 'www/index.html'), 'utf8').includes('src="src/a..b.js"'));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('rejects a manifest that is not an array', () => {
    const dir = makeWorkdir({ not: 'an array' }, {});
    try {
        assert.throws(() => build(dir), (err) => /manifest\.json: .*array/.test(output(err)));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('rejects unknown manifest extension', () => {
    const dir = makeWorkdir(['a.txt'], { 'a.txt': 'x' });
    try {
        assert.throws(() => build(dir), (err) => /manifest\.json: unsupported extension/.test(output(err)));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('empty manifest builds and injects nothing extra', () => {
    const dir = makeWorkdir([], {});
    try {
        build(dir);
        const html = fs.readFileSync(path.join(dir, 'www/index.html'), 'utf8');
        assert.ok(html.includes('../tizen.js'));
        assert.ok(!html.includes('src="src/'));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('the repo manifest is a JSON array of strings', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));
    assert.ok(Array.isArray(manifest));
    manifest.forEach((entry) => assert.equal(typeof entry, 'string'));
});
