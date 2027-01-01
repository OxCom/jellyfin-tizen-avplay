(function (window) {
    'use strict';

    var ns = window.JellyfinTizen = window.JellyfinTizen || {};

    var TAG = 'lazyCleanup';
    // Prototype properties of the intersection-observer polyfill; POLL_INTERVAL defaults to null.
    var MARKERS = ['THROTTLE_TIMEOUT', 'POLL_INTERVAL'];

    // jellyfin-web's lazy loader creates one IntersectionObserver per lazyChildren() call and
    // never disconnects it. Under the polyfill every observer keeps its targets, detached
    // card trees included, and re-checks them on scroll, resize and DOM changes.
    var attempted = false;
    var installed = false;
    var polyfill = false;
    var failed = false;
    var pending = false;
    var records = [];
    var counts = { swept: 0, disconnected: 0 };
    var original = null;

    function fail(err) {
        if (failed) {
            return;
        }
        failed = true;
        installed = false;
        records = [];
        if (ns.log) {
            ns.log.warn(TAG, 'disabled after an error', { error: String(err && err.message || err) });
        }
    }

    function active() {
        return installed && !failed;
    }

    function recordOf(observer) {
        for (var i = 0; i < records.length; i++) {
            if (records[i].observer === observer) {
                return i;
            }
        }
        return -1;
    }

    function track(observer, target) {
        var at = recordOf(observer);
        if (at < 0) {
            records.push({ observer: observer, targets: [target] });
        } else if (records[at].targets.indexOf(target) < 0) {
            records[at].targets.push(target);
        }
    }

    function untrack(observer, target) {
        var at = recordOf(observer);
        if (at < 0) {
            return;
        }
        var targets = records[at].targets;
        var i = targets.indexOf(target);
        if (i >= 0) {
            targets.splice(i, 1);
        }
    }

    function forget(observer) {
        var at = recordOf(observer);
        if (at >= 0) {
            records.splice(at, 1);
        }
    }

    // The original runs first and its errors are jellyfin-web's own; only tracking is guarded.
    function wrap(fn, after) {
        return function () {
            var result = fn.apply(this, arguments);
            if (active()) {
                try {
                    after(this, arguments[0]);
                } catch (err) {
                    fail(err);
                }
            }
            return result;
        };
    }

    function hasMarker(proto) {
        for (var i = 0; i < MARKERS.length; i++) {
            if (MARKERS[i] in proto) {
                return true;
            }
        }
        return false;
    }

    // Without any IntersectionObserver yet, the next view event tries again.
    function install() {
        if (attempted || failed) {
            return;
        }
        try {
            var IO = window.IntersectionObserver;
            var proto = IO && IO.prototype;
            if (!proto) {
                return;
            }
            attempted = true;
            polyfill = hasMarker(proto);
            if (polyfill) {
                original = {
                    observe: proto.observe,
                    unobserve: proto.unobserve,
                    disconnect: proto.disconnect
                };
                proto.observe = wrap(original.observe, track);
                proto.unobserve = wrap(original.unobserve, untrack);
                proto.disconnect = wrap(original.disconnect, forget);
                installed = true;
            }
            if (ns.log) {
                ns.log.info(TAG, 'install', { installed: installed, polyfill: polyfill });
            }
        } catch (err) {
            fail(err);
        }
    }

    // An observer created before install may hold targets this plugin never saw. Disconnect
    // only when the polyfill's own list is readable and empty; unobserving the last target
    // already unregisters the observer in the polyfill, so this is a backstop.
    function polyfillEmpty(observer) {
        var list = observer._observationTargets;
        return Array.isArray(list) && list.length === 0;
    }

    // Targets of hidden cached pages are still in the document and stay observed, so the
    // lazy loader can still empty and refill their images.
    function sweep() {
        pending = false;
        if (!active()) {
            return;
        }
        try {
            var root = window.document.documentElement;
            for (var i = records.length - 1; i >= 0; i--) {
                var record = records[i];
                var targets = record.targets.slice();
                for (var j = 0; j < targets.length; j++) {
                    if (!root.contains(targets[j])) {
                        original.unobserve.call(record.observer, targets[j]);
                        untrack(record.observer, targets[j]);
                        counts.swept++;
                    }
                }
                if (!record.targets.length) {
                    records.splice(i, 1);
                    if (polyfillEmpty(record.observer)) {
                        original.disconnect.call(record.observer);
                        counts.disconnected++;
                    }
                }
            }
        } catch (err) {
            fail(err);
        }
    }

    function onViewBeforeShow() {
        install();
    }

    // Deferred so it runs after the new page rendered and the old one left the document.
    function onViewShow() {
        if (!attempted) {
            install();
            return;
        }
        if (!active() || pending) {
            return;
        }
        try {
            pending = true;
            window.setTimeout(sweep, 0);
        } catch (err) {
            fail(err);
        }
    }

    function stats() {
        var targets = 0;
        for (var i = 0; i < records.length; i++) {
            targets += records[i].targets.length;
        }
        return {
            installed: active(),
            polyfill: polyfill,
            observers: records.length,
            targets: targets,
            swept: counts.swept,
            disconnected: counts.disconnected
        };
    }

    // viewbeforeshow and viewshow bubble from each page (jellyfin-web viewManager). This script
    // runs before jellyfin-web's bundle installs the polyfill, so wrapping waits for the first page.
    // Capture phase: install before the first page's own handlers call lazyChildren().
    if (window.document && typeof window.document.addEventListener === 'function') {
        window.document.addEventListener('viewbeforeshow', onViewBeforeShow, true);
        window.document.addEventListener('viewshow', onViewShow, true);
    }

    ns.lazyCleanup = {
        stats: stats
    };
})(window);
