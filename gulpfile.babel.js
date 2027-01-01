import fs from 'fs';
import gulp from 'gulp';
import gulpif from 'gulp-if';
import { deleteAsync as del } from 'del';
import dom from 'gulp-dom';
import path from 'path';
import scan from 'gulp-scan';

// Allow overriding of jellyfin-web directory
let WEB_DIR = process.env.JELLYFIN_WEB_DIR || 'node_modules/jellyfin-web/dist';
WEB_DIR = path.resolve(WEB_DIR);
console.info('Using jellyfin-web from', WEB_DIR);

const DISCARD_UNUSED_FONTS = !!process.env.DISCARD_UNUSED_FONTS;

const paths = {
    assets: {
        src: [
            WEB_DIR + '/**/*',
            '!' + WEB_DIR + '/index.html'
        ],
        dest: 'www/'
    },
    index: {
        src: WEB_DIR + '/index.html',
        dest: 'www/'
    },
    plugin: {
        base: 'src',
        manifest: 'src/manifest.json',
        dest: 'www/src/'
    }
};

// Manifest entries are .js (injected as scripts) or .css (injected as stylesheets); anything else is a typo.
function readPluginEntries() {
    const manifestName = path.basename(paths.plugin.manifest);
    const entries = JSON.parse(fs.readFileSync(paths.plugin.manifest, 'utf8'));
    if (!Array.isArray(entries)) {
        throw new Error(`${manifestName}: must be a JSON array of file paths`);
    }
    return entries.map(entry => {
        if (typeof entry !== 'string' || entry.includes('\\') || entry.split(/[\\/]/).indexOf('..') !== -1 ||
            path.isAbsolute(entry) || path.win32.isAbsolute(entry)) {
            throw new Error(`${manifestName}: invalid entry ${JSON.stringify(entry)}`);
        }
        const ext = path.extname(entry);
        if (ext !== '.js' && ext !== '.css') {
            throw new Error(`${manifestName}: unsupported extension in entry ${JSON.stringify(entry)}`);
        }
        return entry;
    });
}

// Clean the www directory
function clean() {
    return del([
        'www'
    ]);
}

// Search for used fonts and add them to assets
function searchFonts() {
    if (!DISCARD_UNUSED_FONTS) return Promise.resolve('skipped');

    const assets = paths.assets.src;

    assets.push('!' + WEB_DIR + '/*.woff2');

    return gulp.src(WEB_DIR + '/main*.js')
        .pipe(scan({
            term: /[a-z0-9._-]*\.woff2/gi,
            fn: function (match) {
                const font = WEB_DIR + '/' + match;
                if (!assets.includes(font) && fs.existsSync(font)) {
                    console.debug(`Found font ${match}`);
                    assets.push(font);
                }
            }
        }));
}

// Copy unmodified assets
function copy() {
    return gulp.src(paths.assets.src, { encoding: false })
        .pipe(gulp.dest(paths.assets.dest));
}

// Copy the hand-written ES5 plugin files listed in src/manifest.json
function copySrc() {
    const entries = readPluginEntries();

    // gulp.src rejects an empty glob list.
    if (!entries.length) return Promise.resolve('skipped');

    return gulp.src(entries.map(entry => paths.plugin.base + '/' + entry), { base: paths.plugin.base })
        .pipe(gulp.dest(paths.plugin.dest));
}

// Add required tags to index.html
function modifyIndex() {
    return gulp.src(paths.index.src)
        .pipe(dom(function() {
            // inject CSP meta tag
            const meta = this.createElement('meta');
            meta.setAttribute('http-equiv', 'Content-Security-Policy');
            meta.setAttribute('content', 'default-src * \'self\' \'unsafe-inline\' \'unsafe-eval\' blob: data: gap: file: filesystem: ws: wss:;');
            this.head.appendChild(meta);

            // Search for injected main.bundle
            let apploader = this.querySelector('script[src^=main]');

            if (apploader) {
                console.debug('Found injected main.bundle');
                apploader.setAttribute('defer', '');
            } else {
                // Search for injected apploader
                apploader = this.body.querySelector('script[src*="apploader"]');

                if (apploader) {
                    console.debug('Found injected apploader');
                    apploader.setAttribute('defer', '');
                } else {
                    console.debug('Inject apploader');

                    // inject apploader.js
                    apploader = this.createElement('script');
                    apploader.setAttribute('src', 'scripts/apploader.js');
                    apploader.setAttribute('defer', '');
                    this.body.appendChild(apploader);
                }
            }

            const injectTarget = apploader.parentNode;

            // inject webapis.js
            const webapis = this.createElement('script');
            webapis.setAttribute('src', '$WEBAPIS/webapis/webapis.js');
            injectTarget.insertBefore(webapis, apploader);

            // inject appMode script
            const appMode = this.createElement('script');
            appMode.text = 'window.appMode=\'cordova\';';
            injectTarget.insertBefore(appMode, apploader);

            // inject tizen.js
            const tizen = this.createElement('script');
            tizen.setAttribute('src', '../tizen.js');
            tizen.setAttribute('defer', '');
            injectTarget.insertBefore(tizen, apploader);

            // inject plugin scripts after tizen.js; manifest order is load order
            const pluginEntries = readPluginEntries();
            pluginEntries.filter(entry => path.extname(entry) === '.js').forEach(entry => {
                const plugin = this.createElement('script');
                plugin.setAttribute('src', 'src/' + entry);
                plugin.setAttribute('defer', '');
                injectTarget.insertBefore(plugin, apploader);
            });

            pluginEntries.filter(entry => path.extname(entry) === '.css').forEach(entry => {
                const link = this.createElement('link');
                link.setAttribute('rel', 'stylesheet');
                link.setAttribute('href', 'src/' + entry);
                this.head.appendChild(link);
            });

            return this;
        }))
        .pipe(gulp.dest(paths.index.dest))
}

// SyncPlay stays out of the TV build: the legacy video page adds SyncPlay.Manager listeners
// per page and never removes them, so each play leaks the previous OSD page.
const SYNCPLAY_PLUGIN = 'syncPlay/plugin';

function removeSyncPlay(text) {
    let config;
    try {
        config = JSON.parse(text);
    } catch (err) {
        throw new Error(`config.json: not valid JSON (${err.message})`);
    }
    if (!config || typeof config !== 'object' || Array.isArray(config) || !Array.isArray(config.plugins) ||
        !config.plugins.every(entry => typeof entry === 'string')) {
        throw new Error('config.json: expected an object with a "plugins" array of strings');
    }
    const found = config.plugins.filter(entry => entry === SYNCPLAY_PLUGIN).length;
    if (found !== 1) {
        throw new Error(`config.json: expected exactly one "${SYNCPLAY_PLUGIN}" plugin entry, found ${found}`);
    }
    config.plugins = config.plugins.filter(entry => entry !== SYNCPLAY_PLUGIN);
    return JSON.stringify(config, null, 2) + '\n';
}

// Rewrite the copied www/config.json, which webSettings.getPlugins reads at runtime.
function patchWebConfig(done) {
    const file = path.join(paths.assets.dest, 'config.json');
    if (!fs.existsSync(file)) {
        return done(new Error(`config.json: ${file} missing; jellyfin-web dist has no config.json`));
    }
    fs.writeFileSync(file, removeSyncPlay(fs.readFileSync(file, 'utf8')));
    done();
}

// Default build task
const build = gulp.series(
    clean,
    searchFonts,
    gulp.parallel(copy, copySrc, modifyIndex),
    patchWebConfig
);

// Export tasks so they can be run individually
export {
    clean,
    copy,
    copySrc,
    modifyIndex,
    patchWebConfig
};
// Export default task
export default build;
