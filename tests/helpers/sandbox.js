import fs from 'node:fs';
import vm from 'node:vm';
import { createDocumentStub, createLocalStorage } from './mocks.js';

/**
 * Runs ES5 source files in one shared vm context, the way the browser runs plugin
 * scripts, so a file can read globals an earlier file defined. The context is its own
 * `window`; globals override the defaults.
 */
export function loadScripts(paths, globals) {
    const context = vm.createContext({
        localStorage: createLocalStorage(),
        console: console,
        setTimeout: setTimeout,
        clearTimeout: clearTimeout,
        document: createDocumentStub()
    });
    context.window = context;
    Object.assign(context, globals || {});

    paths.forEach(function (file) {
        vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
    });
    return context;
}
