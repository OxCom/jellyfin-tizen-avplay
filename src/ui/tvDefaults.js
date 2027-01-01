(function (window) {
    'use strict';

    var ns = window.JellyfinTizen = window.JellyfinTizen || {};

    // jellyfin-web keeps per-user settings under '<userId>-<name>' (appSettings.js) and reads
    // blurhash locally only (userSettings.enableBlurhash passes enableOnServer=false).
    var BLURHASH_SUFFIX = '-blurhash';

    function currentUserId() {
        var client = window.ApiClient;
        if (!client || typeof client.getCurrentUserId !== 'function') {
            return null;
        }
        try {
            return client.getCurrentUserId() || null;
        } catch (e) {
            return null;
        }
    }

    // Blurhash decodes every card image in a worker and paints a canvas; too slow on a TV.
    // An existing value is the user's choice (Display settings), so it is never overwritten.
    function seedBlurhash() {
        var userId = currentUserId();
        if (!userId) {
            return;
        }
        try {
            var storage = window.localStorage;
            var key = userId + BLURHASH_SUFFIX;
            if (storage && storage.getItem(key) === null) {
                storage.setItem(key, 'false');
            }
        } catch (e) {
            // Storage disabled or full: keep jellyfin-web's default.
        }
    }

    // Both bubble from each page (jellyfin-web viewManager); viewbeforeshow runs before cards render.
    if (window.document && typeof window.document.addEventListener === 'function') {
        window.document.addEventListener('viewbeforeshow', seedBlurhash);
        window.document.addEventListener('viewshow', seedBlurhash);
    }

    ns.tvDefaults = {
        seedBlurhash: seedBlurhash
    };
})(window);
