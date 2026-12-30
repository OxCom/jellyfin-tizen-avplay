(function (window) {
    'use strict';

    var ns = window.JellyfinTizen = window.JellyfinTizen || {};

    var MAX_ENTRIES = 500;
    var MASK = '***';
    var SUFFIX = /(?:token|key|secret|password|sessionid|deviceid)$/i;
    var EXACT = /^(?:pw|cookie|set-cookie)$/i;
    var KEY_ONLY = /^(?:authorization|x-emby-authorization)$/i;
    var SEP = '(?:["\']?\\s*(?:=|:|%3d)\\s*)';
    // A name may only start after a non-name character. Without that anchor the engine
    // retries the name from every inner position and long input costs O(n^2).
    var PARAM_SOURCE = '(^|[^\\w.-])([\\w.-]+)(' + SEP + ')';
    // Only scanned for a sensitive name, and the scan then jumps past the value, so no
    // character is read twice.
    var VALUE_SOURCE = '"(?:\\\\.|[^"\\\\])*(?:"|$)|\'(?:\\\\.|[^\'\\\\])*(?:\'|$)|(?:(?!%26)[^&\\s,;"\'}\\]])*';
    var MAX_LENGTH = 4096;
    var AUTH = new RegExp('(authorization["\']?\\s*(?:=|:|%3d)\\s*["\']?)([\\w-]+)([ \\t]+)?([^\\r\\n]*)', 'gi');
    var COOKIE = new RegExp('((?:set-)?cookie["\']?\\s*(?:=|:|%3d)\\s*)[^\\r\\n]*', 'gi');
    var BARE = /\b(bearer|basic)(\s+)[A-Za-z0-9._~+\/=-]+/gi;

    var enabled = false;
    var buffer = [];

    function isSensitiveName(name) {
        return SUFFIX.test(name) || EXACT.test(name);
    }

    function maskParams(text) {
        var re = new RegExp(PARAM_SOURCE, 'gi');
        var valueRe = new RegExp(VALUE_SOURCE, 'g');
        var out = '';
        var last = 0;
        var m;
        while ((m = re.exec(text)) !== null) {
            var valueStart = m.index + m[1].length + m[2].length + m[3].length;
            re.lastIndex = valueStart;
            if (!isSensitiveName(m[2])) {
                continue;
            }
            valueRe.lastIndex = valueStart;
            var value = valueRe.exec(text)[0];
            var quote = value.charAt(0);
            var masked = quote === '"' || quote === '\'' ? quote + MASK + quote : MASK;
            out += text.slice(last, valueStart) + masked;
            last = valueStart + value.length;
            re.lastIndex = last;
        }
        return out + text.slice(last);
    }

    function cap(text) {
        return text.length > MAX_LENGTH ? text.slice(0, MAX_LENGTH) : text;
    }

    function marker(text) {
        return text.length > MAX_LENGTH ? '…[+' + (text.length - MAX_LENGTH) + ' chars]' : '';
    }

    function maskString(text) {
        return maskParams(text.replace(AUTH, function (all, head, scheme, space, rest) {
            if (/^(mediabrowser|emby)$/i.test(scheme)) {
                return all;
            }
            return rest ? head + scheme + ' ' + MASK : head + MASK;
        }).replace(COOKIE, function (all, head) {
            return head + MASK;
        }).replace(BARE, function (all, scheme, space) {
            return scheme + space + MASK;
        }));
    }

    function isError(value) {
        return Object.prototype.toString.call(value) === '[object Error]';
    }

    function replacer(key, value) {
        if (key && (isSensitiveName(key) || KEY_ONLY.test(key)) && value !== null && value !== undefined) {
            return MASK;
        }
        if (typeof value === 'string') {
            return maskString(value);
        }
        if (isError(value)) {
            return { name: value.name, message: maskString(String(value.message)) };
        }
        if (typeof value === 'function') {
            return '[function]';
        }
        return value;
    }

    function finish(text, limit) {
        return limit ? cap(text) + marker(text) : text;
    }

    function redactWith(value, limit) {
        try {
            if (typeof value === 'string') {
                // Masking runs on the truncated text; a cut secret is handled as unterminated.
                var head = limit ? cap(value) : value;
                return maskString(head) + (limit ? marker(value) : '');
            }
            if (value === undefined) {
                return 'undefined';
            }
            var json = JSON.stringify(value, replacer);
            return finish(json === undefined ? String(value) : json, limit);
        } catch (e) {
            return '[unserializable]';
        }
    }

    function redactUrlWith(url, limit) {
        if (typeof url !== 'string') {
            return '';
        }
        var rest = (limit ? cap(url) : url).split('#')[0];
        var q = rest.indexOf('?');
        var query = q < 0 ? '' : rest.slice(q + 1);
        var path = (q < 0 ? rest : rest.slice(0, q)).replace(/^[a-z][a-z0-9+.-]*:\/\/[^\/]*/i, '');
        var segments = path.split('/');
        return '.../' + maskString(segments[segments.length - 1]) + (query ? '?' + maskString(query) : '') +
            (limit ? marker(url) : '');
    }

    function redact(value) {
        return redactWith(value, true);
    }

    function redactUrl(url) {
        return redactUrlWith(url, true);
    }

    function write(level, tag, msg, data) {
        var text = redact(msg);
        if (data !== undefined) {
            text += ' ' + redact(data);
        }
        var safeTag = redactWith(String(tag), true);
        var line = '[' + safeTag + '] ' + text;

        buffer.push({ t: new Date().getTime(), level: level, tag: safeTag, msg: text });
        if (buffer.length > MAX_ENTRIES) {
            buffer.shift();
        }

        var c = window.console;
        if (c) {
            var fn = c[level] || c.log;
            if (fn) {
                fn.call(c, line);
            }
        }
    }

    function make(level, always) {
        return function (tag, msg, data) {
            if (!enabled && !always) {
                return;
            }
            write(level, tag, msg, data);
        };
    }

    ns.log = {
        setEnabled: function (value) {
            enabled = !!value;
        },
        isEnabled: function () {
            return enabled;
        },
        debug: make('debug', false),
        info: make('info', false),
        warn: make('warn', true),
        error: make('error', true),
        entries: function () {
            return buffer.slice();
        },
        redact: redact,
        redactUrl: redactUrl,
        // Uncapped variants exist so tests can measure the masking cost itself.
        redactUncapped: function (value) {
            return redactWith(value, false);
        },
        redactUrlUncapped: function (url) {
            return redactUrlWith(url, false);
        }
    };
})(window);
