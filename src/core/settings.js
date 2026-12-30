(function (window) {
    'use strict';

    var ns = window.JellyfinTizen = window.JellyfinTizen || {};

    var KEY = 'jellyfin-tizen-playback';
    var SCHEMA = 1;
    var TAG = 'Settings';
    var KNOWN = ['engine', 'preset', 'fallback', 'debug'];

    var READ_FAILED = '\u0000read-failed';

    var fields = Object.freeze({
        engine: Object.freeze({ values: Object.freeze(['html5', 'avplay', 'mse', 'auto']), owner: 'client' }),
        preset: Object.freeze({ values: Object.freeze(['automatic', 'legacy', 'modern', 'compat']), owner: 'DeviceProfile' }),
        fallback: Object.freeze({ type: 'boolean', owner: 'client' }),
        debug: Object.freeze({ type: 'boolean', owner: 'client' })
    });

    // get() runs on every engine decision, so a persistent corrupt value must not flood the log ring.
    var lastWarned = null;

    function has(obj, name) {
        return Object.prototype.hasOwnProperty.call(obj, name);
    }

    function warnOnce(token, msg) {
        if (lastWarned === token) {
            return;
        }
        lastWarned = token;
        warn(msg);
    }

    function warn(msg) {
        if (ns.log) {
            ns.log.warn(TAG, msg);
        }
    }

    function defaults() {
        return { schema: SCHEMA, engine: 'html5', preset: 'automatic', fallback: true, debug: false };
    }

    function isValid(name, value) {
        var spec = fields[name];
        if (spec.type === 'boolean') {
            return typeof value === 'boolean';
        }
        return spec.values.indexOf(value) >= 0;
    }

    function isObject(value) {
        return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    // Starts from defaults, so an unknown or invalid stored field never survives a read.
    function sanitize(raw) {
        var out = defaults();
        for (var i = 0; i < KNOWN.length; i++) {
            var name = KNOWN[i];
            if (has(raw, name) && isValid(name, raw[name])) {
                out[name] = raw[name];
            }
        }
        return out;
    }

    function migrate(raw, text) {
        var version = typeof raw.schema === 'number' ? raw.schema : 0;
        if (version > SCHEMA) {
            warnOnce(text, 'stored schema ' + version + ' is newer than ' + SCHEMA + ', using known fields only');
        } else {
            lastWarned = null;
        }
        return sanitize(raw);
    }

    function read() {
        var text;
        try {
            text = window.localStorage.getItem(KEY);
        } catch (e) {
            warnOnce(READ_FAILED, 'storage read failed');
            return defaults();
        }
        if (text === null || text === undefined) {
            lastWarned = null;
            return defaults();
        }
        var parsed;
        try {
            parsed = JSON.parse(text);
        } catch (e) {
            warnOnce(text, 'stored settings are not valid JSON, using defaults');
            return defaults();
        }
        if (!isObject(parsed)) {
            warnOnce(text, 'stored settings are not an object, using defaults');
            return defaults();
        }
        return migrate(parsed, text);
    }

    function write(settings) {
        try {
            window.localStorage.setItem(KEY, JSON.stringify(settings));
        } catch (e) {
            warn('storage write failed');
        }
    }

    function get() {
        return read();
    }

    function set(patch) {
        var current = read();
        if (!isObject(patch)) {
            return current;
        }
        for (var i = 0; i < KNOWN.length; i++) {
            var name = KNOWN[i];
            if (has(patch, name) && isValid(name, patch[name])) {
                current[name] = patch[name];
            }
        }
        current.schema = SCHEMA;
        write(current);
        return current;
    }

    function reset() {
        var fresh = defaults();
        write(fresh);
        return fresh;
    }

    // profile.apply throws for anything outside these three, so 'automatic' and unknown
    // values must never leave this function.
    function resolvePreset(preset, userAgent) {
        if (preset === 'legacy' || preset === 'modern' || preset === 'compat') {
            return preset;
        }
        var match = /Tizen (\d+)/.exec(String(userAgent || ''));
        return match && parseInt(match[1], 10) < 3 ? 'legacy' : 'modern';
    }

    ns.settings = {
        KEY: KEY,
        SCHEMA: SCHEMA,
        fields: fields,
        defaults: defaults,
        get: get,
        set: set,
        reset: reset,
        resolvePreset: resolvePreset
    };
})(window);
