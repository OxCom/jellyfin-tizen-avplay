import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createTizenMock, createAvplayMock, createDocumentStub, createLocalStorage } from './helpers/mocks.js';

const manifestScripts = JSON.parse(fs.readFileSync('src/manifest.json', 'utf8'))
    .filter((file) => file.slice(-3) === '.js')
    .map((file) => 'src/' + file);

// tizen.js runs first and the plugin scripts after it, as on the device.
function boot(options) {
    const opts = options || {};
    const tizen = createTizenMock();
    tizen.application.getCurrentApplication = () => ({ appInfo: { version: '1.0' }, exit() {} });
    const listeners = {};
    const context = vm.createContext({
        console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
        localStorage: createLocalStorage(),
        document: createDocumentStub(),
        navigator: { userAgent: 'Tizen 6.5' },
        location: { hash: '' },
        btoa: (s) => Buffer.from(s).toString('base64'),
        setTimeout: setTimeout,
        clearTimeout: clearTimeout,
        tizen: tizen
    });
    context.window = context;
    context.addEventListener = (type, fn) => { listeners[type] = (listeners[type] || []).concat(fn); };
    if (opts.avplay !== false) {
        context.webapis = { avplay: createAvplayMock().api };
    }
    const files = opts.pluginScripts === false ? [] : manifestScripts;
    ['tizen.js'].concat(files).forEach((file) => {
        vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
    });
    return {
        context: context,
        tizen: tizen,
        shell: context.NativeShell,
        fireLoad() { (listeners.load || []).forEach((fn) => fn({ type: 'load' })); }
    };
}

function plain(value) {
    return JSON.parse(JSON.stringify(value));
}

test('appVersion marks the AVPlay build', () => {
    const app = boot();
    assert.equal(app.shell.AppHost.appVersion(), '1.0-avplay');
});

test('getPlugins lists the AVPlay plugin when webapis.avplay exists', () => {
    const app = boot();
    assert.deepEqual(plain(app.shell.getPlugins()), ['TizenAvplayPlayer']);
});

test('getPlugins is empty without webapis.avplay', () => {
    const app = boot({ avplay: false });
    assert.deepEqual(plain(app.shell.getPlugins()), []);
});

test('getPlugins is empty when the plugin scripts are missing', () => {
    const app = boot({ pluginScripts: false });
    assert.deepEqual(plain(app.shell.getPlugins()), []);
});

test('clientsettings is advertised, upstream features are kept', () => {
    const app = boot();
    const supports = (name) => app.shell.AppHost.supports(name);
    assert.equal(supports('ClientSettings'), true);
    assert.equal(supports('exit'), true);
    assert.equal(supports('physicalvolumecontrol'), true);
    assert.equal(supports('subtitleburnsettings'), true);
    assert.equal(!!supports('nonsense'), false);
});

test('openClientSettings opens the settings screen', () => {
    const app = boot();
    let opened = 0;
    app.context.JellyfinTizen.clientSettings.open = () => { opened++; };
    app.shell.openClientSettings();
    assert.equal(opened, 1);
});

test('openClientSettings does not throw when the module is missing', () => {
    const app = boot({ pluginScripts: false });
    assert.doesNotThrow(() => app.shell.openClientSettings());
});

test('load enables the log when settings.debug is true', () => {
    const app = boot();
    app.context.JellyfinTizen.settings.set({ debug: true });
    app.fireLoad();
    assert.equal(app.context.JellyfinTizen.log.isEnabled(), true);
});

test('load keeps the log off when settings.debug is false', () => {
    const app = boot();
    app.fireLoad();
    assert.equal(app.context.JellyfinTizen.log.isEnabled(), false);
});

test('getPlugins is empty when the engine module lacks pluginNames', () => {
    const app = boot();
    app.context.JellyfinTizen.engine = {};
    assert.deepEqual(plain(app.shell.getPlugins()), []);
});

test('load registers the media keys even when the debug-log init throws', () => {
    const app = boot();
    app.context.JellyfinTizen.settings.get = () => { throw new Error('boom'); };
    assert.doesNotThrow(() => app.fireLoad());
    assert.ok(app.tizen.registeredKeys.indexOf('MediaFastForward') >= 0);
});

test('load still registers the media keys, also without the plugin scripts', () => {
    const app = boot({ pluginScripts: false });
    assert.doesNotThrow(() => app.fireLoad());
    assert.ok(app.tizen.registeredKeys.indexOf('MediaPlay') >= 0);
});
