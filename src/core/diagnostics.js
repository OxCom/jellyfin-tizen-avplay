(function (window) {
    'use strict';

    var ns = window.JellyfinTizen = window.JellyfinTizen || {};

    // Bounded so a long session cannot grow memory; the oldest entries go first.
    var MAX_TIMELINE = 200;
    var MAX_ERRORS = 30;

    var timeline = [];
    var errors = [];
    var attempt = 0;
    var base = null;
    var provider = null;
    var prober = null;

    function now() {
        return new Date().getTime();
    }

    function push(list, entry, max) {
        list.push(entry);
        if (list.length > max) {
            list.shift();
        }
    }

    function clean(data) {
        if (data === undefined || data === null) {
            return undefined;
        }
        if (!ns.log || typeof ns.log.redact !== 'function') {
            return undefined;
        }
        // redact returns JSON text; parsed back so tvjs shows an object. Text cut at the size
        // limit no longer parses and stays text.
        var text = ns.log.redact(data);
        if (typeof data === 'string') {
            return text;
        }
        try {
            return JSON.parse(text);
        } catch (e) {
            return text;
        }
    }

    function entry(event, data) {
        var at = now();
        if (base === null) {
            base = at;
        }
        return { attempt: attempt, ms: at - base, at: at, event: String(event), data: clean(data) };
    }

    // A new attempt restarts the relative clock, so each startup reads from +0ms.
    function begin(event, data) {
        attempt++;
        base = now();
        mark(event, data);
    }

    function mark(event, data) {
        push(timeline, entry(event, data), MAX_TIMELINE);
    }

    function error(event, data) {
        var e = entry(event, data);
        push(timeline, e, MAX_TIMELINE);
        push(errors, e, MAX_ERRORS);
    }

    function pad(ms) {
        var text = String(ms);
        while (text.length < 5) {
            text = '0' + text;
        }
        return text;
    }

    // The tvjs console prints strings best, so the timeline also comes as text lines.
    function timelineText() {
        var lines = [];
        for (var i = 0; i < timeline.length; i++) {
            var e = timeline[i];
            var line = '#' + e.attempt + ' +' + pad(e.ms) + 'ms ' + e.event;
            if (e.data !== undefined) {
                line += ' ' + JSON.stringify(e.data);
            }
            lines.push(line);
        }
        return lines.join('\n');
    }

    function snapshot() {
        var out = {
            attempt: attempt,
            sinceAttemptStartMs: base === null ? null : now() - base
        };
        if (typeof provider === 'function') {
            try {
                var p = provider();
                for (var key in p) {
                    if (Object.prototype.hasOwnProperty.call(p, key)) {
                        out[key] = p[key];
                    }
                }
            } catch (e) {
                out.providerError = e && e.name;
            }
        }
        return clean(out);
    }

    function clear() {
        timeline = [];
        errors = [];
        base = null;
    }

    function probe(options) {
        if (typeof prober !== 'function') {
            var err = new Error('no AVPlay probe is registered');
            err.name = 'NotSupportedError';
            return Promise.reject(err);
        }
        return prober(options);
    }

    ns.diagnostics = {
        begin: begin,
        mark: mark,
        error: error,
        snapshot: snapshot,
        timeline: function () {
            return timeline.slice();
        },
        timelineText: timelineText,
        errors: function () {
            return errors.slice();
        },
        clear: clear,
        probe: probe,
        setProvider: function (fn) {
            provider = fn;
        },
        setProbe: function (fn) {
            prober = fn;
        }
    };
})(window);
