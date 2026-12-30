(function (window) {
    'use strict';

    var ns = window.JellyfinTizen = window.JellyfinTizen || {};

    var ORDER = ['avplay', 'html5'];

    var engines = {};
    var failed = {};
    var switched = {};

    function has(obj, name) {
        return Object.prototype.hasOwnProperty.call(obj, name);
    }

    // The prefix keeps server-supplied ids such as '__proto__' from hitting object internals.
    function slot(id) {
        return 'k:' + id;
    }

    function isAvailable(id) {
        if (id === 'html5') {
            return true;
        }
        var engine = has(engines, slot(id)) ? engines[slot(id)] : null;
        if (!engine) {
            return false;
        }
        try {
            return !!engine.isAvailable();
        } catch (e) {
            return false;
        }
    }

    function register(engine) {
        if (!engine || typeof engine.id !== 'string' || typeof engine.isAvailable !== 'function') {
            return;
        }
        engines[slot(engine.id)] = engine;
    }

    // Resolved on every call: settings can change at runtime, and an engine's availability
    // can change after registration.
    function selected() {
        var want = ns.settings.get().engine;
        if (want === 'auto') {
            return isAvailable('avplay') ? 'avplay' : 'html5';
        }
        return isAvailable(want) ? want : 'html5';
    }

    function hasItem(itemId) {
        return itemId !== undefined && itemId !== null;
    }

    function key(engineId, itemId) {
        return engineId + '|' + itemId;
    }

    function shouldHandle(engineId, itemId) {
        if (selected() !== engineId) {
            return false;
        }
        return !hasItem(itemId) || !has(failed, key(engineId, itemId));
    }

    function markFailed(engineId, itemId) {
        if (hasItem(itemId)) {
            failed[key(engineId, itemId)] = true;
        }
    }

    // An item without an id cannot be tracked, so it never gets a second switch.
    function fallbackTarget(engineId, itemId) {
        if (!ns.settings.get().fallback || !hasItem(itemId)) {
            return null;
        }
        var id = slot(itemId);
        if (has(switched, id)) {
            return null;
        }
        // A candidate that is not available would change playback for a user who never chose it.
        for (var i = 0; i < ORDER.length; i++) {
            if (ORDER[i] !== engineId && isAvailable(ORDER[i])) {
                switched[id] = true;
                return ORDER[i];
            }
        }
        return null;
    }

    // The names jellyfin-web loads through NativeShell.getPlugins().
    function pluginNames() {
        var hasAvplay = typeof webapis !== 'undefined' && !!webapis.avplay;
        return hasAvplay && typeof window.TizenAvplayPlayer === 'function' ? ['TizenAvplayPlayer'] : [];
    }

    // Test-only: clears the per-session state.
    function _reset() {
        engines = {};
        failed = {};
        switched = {};
    }

    ns.engine = {
        register: register,
        selected: selected,
        shouldHandle: shouldHandle,
        markFailed: markFailed,
        fallbackTarget: fallbackTarget,
        pluginNames: pluginNames,
        _reset: _reset
    };
})(window);
