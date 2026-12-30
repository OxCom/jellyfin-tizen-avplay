(function (window) {
    'use strict';

    var ns = window.JellyfinTizen = window.JellyfinTizen || {};
    var TICKS_PER_MS = 10000;

    ns.time = {
        TICKS_PER_MS: TICKS_PER_MS,
        msToTicks: function (ms) {
            return Math.round(ms * TICKS_PER_MS);
        },
        ticksToMs: function (ticks) {
            return Math.floor(ticks / TICKS_PER_MS);
        },
        ticksToSeconds: function (ticks) {
            return ticks / (TICKS_PER_MS * 1000);
        },
        secondsToMs: function (s) {
            return Math.round(s * 1000);
        }
    };
})(window);
