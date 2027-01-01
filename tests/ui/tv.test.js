import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// jellyfin-web release-12.z: src/components/images/style.scss:11,16 and
// src/elements/emby-button/emby-button.scss:1,86; layoutManager.js:11 adds 'layout-tv'.
const EXPECTED = [
    {
        selectors: ['.layout-tv .lazy-image-fadein-fast', '.layout-tv .lazy-image-fadein'],
        body: '-webkit-animation-duration: 1ms !important; animation-duration: 1ms !important;'
    },
    {
        selectors: ['.layout-tv .emby-button', '.layout-tv .paper-icon-button-light'],
        body: '-webkit-transition: none !important; transition: none !important;'
    }
];

function parseCss(css) {
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m;
    while ((m = re.exec(stripped)) !== null) {
        rules.push({
            selectors: m[1].split(',').map((x) => x.trim()),
            body: m[2].trim().split(/\s*;\s*/).filter(Boolean).map((d) => d.replace(/\s*:\s*/, ': ') + ';').join(' ')
        });
    }
    return { rules, rest: stripped.replace(re, '').trim() };
}

function checkCss(css) {
    const parsed = parseCss(css);
    assert.equal(parsed.rest, '', 'nothing outside the rules');
    assert.deepEqual(parsed.rules, EXPECTED);
    // imageLoader hides the blurhash canvas on animationend, so the animation must still run.
    const code = css.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/animation\s*:\s*none/.test(code));
    assert.ok(!/animation-name/.test(code));
    // The focus zoom (transform: scale) stays; only its transition goes.
    assert.ok(!/transform/.test(code));
}

test('tv.css shortens image fade-in to 1 ms and drops button transitions, nothing else', () => {
    checkCss(fs.readFileSync('src/ui/tv.css', 'utf8'));
});

test('the tv.css check fails on animation:none, a dropped selector, an extra rule or a transform', () => {
    const css = fs.readFileSync('src/ui/tv.css', 'utf8');
    assert.throws(() => checkCss(css.replace('.layout-tv .lazy-image-fadein-fast,', '')));
    assert.throws(() => checkCss(css + '\n.layout-tv .card { animation: none !important; }'));
    assert.throws(() => checkCss(css.replace('animation-duration: 1ms !important;', 'animation: none !important;')));
    assert.throws(() => checkCss(css + '\n.layout-tv .emby-button:focus { transform: none !important; }'));
});

test('the manifest loads tvDefaults.js and tv.css', () => {
    const manifest = JSON.parse(fs.readFileSync('src/manifest.json', 'utf8'));
    assert.ok(manifest.includes('ui/tvDefaults.js'));
    assert.ok(manifest.includes('ui/tv.css'));
});
