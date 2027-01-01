(function (window) {
    'use strict';

    var ns = window.JellyfinTizen = window.JellyfinTizen || {};

    // App-side image size limits, so the server proxy does not have to rescale.
    // Cap boxes follow the jellyfin-web release-12.z call sites:
    //   fillWidth/fillHeight given (cards, lists)      480x480,   quality <= 75
    //   Backdrop without fill* (backdrop, details)    1280x720,  quality <= 75
    //   any other type without fill* (details banner  1920x1080, quality <= 85
    //     fallback, slideshow, OSD, logos, chapters)
    // All given dimensions scale by one factor, so the aspect ratio holds; a 0 counts as
    // absent. A request without dimensions gets maxWidth/maxHeight of its box: the slideshow
    // and the details logo ask for the original file. Logo, Art and Disc keep their format
    // (transparency); every other type gets format=jpg unless a format is given.
    var CARD = { w: 480, h: 480, q: 75 };
    var BACKDROP = { w: 1280, h: 720, q: 75 };
    var VIEW = { w: 1920, h: 1080, q: 85 };
    var KEEP_FORMAT = { logo: true, art: true, disc: true };
    var WIDTHS = { fillwidth: true, maxwidth: true, width: true };
    var HEIGHTS = { fillheight: true, maxheight: true, height: true };
    var FILLS = { fillwidth: true, fillheight: true };
    var CLIENT_METHODS = ['getScaledImageUrl', 'getImageUrl'];

    var IMAGE_HINT = /\/(?:Images\/|Download)/i;
    var IMAGE_PATH = /^\/Items\/[^\/?#]+\/Images\/([A-Za-z]+)(?:\/\d+)?$/i;
    var DOWNLOAD_PATH = /^(\/Items\/[^\/?#]+\/)Download$/i;
    var NUMBER = /^\d+(?:\.\d+)?$/;
    var IMG_TAG = /<img\b[^>]*>/gi;
    var IMG_URL_ATTRIBUTE = /(\s(?:src|data-src)\s*=\s*)(["'])([^"']*)\2/gi;

    var servers = [];
    var client = window.ApiClient;
    var originalGet = null;
    var originalSet = null;
    var lastLimited = null;
    var hooks = {
        apiClient: false,
        setAttribute: false,
        getAttribute: false,
        innerHTML: false,
        insertAdjacentHTML: false,
        observer: false
    };
    var api;

    // Every runtime hook runs its work through here. A failure hands back the untouched
    // value, so a limiter bug costs image size, never a broken page.
    function safe(work, value, a, b) {
        try {
            return work(value, a, b);
        } catch (e) {
            return value;
        }
    }

    // Late-bound through the exported object, so a test can replace the limiter.
    function limit(url, asImage) {
        return api.limitImageUrl(url, asImage);
    }

    function num(value) {
        return NUMBER.test(value) ? parseFloat(value) : NaN;
    }

    function remember(apiClient) {
        if (!apiClient || typeof apiClient.serverAddress !== 'function') {
            return;
        }
        var address;
        try {
            address = apiClient.serverAddress();
        } catch (e) {
            return;
        }
        if (!address) {
            return;
        }
        address = String(address).replace(/\/+$/, '').toLowerCase();
        if (servers.indexOf(address) === -1) {
            servers.push(address);
        }
    }

    // Length of the longest known server address the URL starts with, or -1.
    function serverBase(url) {
        var lower = url.toLowerCase();
        var best = -1;
        for (var i = 0; i < servers.length; i++) {
            if (servers[i].length > best && lower.indexOf(servers[i] + '/') === 0) {
                best = servers[i].length;
            }
        }
        return best;
    }

    function parseQuery(query) {
        var out = [];
        var parts = query ? query.split('&') : [];
        for (var i = 0; i < parts.length; i++) {
            if (!parts[i]) {
                continue;
            }
            var eq = parts[i].indexOf('=');
            var name = eq < 0 ? parts[i] : parts[i].slice(0, eq);
            out.push({ name: name, key: name.toLowerCase(), value: eq < 0 ? null : parts[i].slice(eq + 1) });
        }
        return out;
    }

    function serialize(params) {
        var out = [];
        for (var i = 0; i < params.length; i++) {
            out.push(params[i].value === null ? params[i].name : params[i].name + '=' + params[i].value);
        }
        return out.join('&');
    }

    function param(name, value) {
        return { name: name, key: name.toLowerCase(), value: String(value) };
    }

    function pickBox(params, type) {
        for (var i = 0; i < params.length; i++) {
            if (FILLS[params[i].key] && num(params[i].value) !== 0) {
                return CARD;
            }
        }
        return type === 'backdrop' ? BACKDROP : VIEW;
    }

    function isDimension(key) {
        return WIDTHS[key] || HEIGHTS[key];
    }

    function isZeroDimension(p) {
        return isDimension(p.key) && num(p.value) === 0;
    }

    function limitParams(params, type) {
        var box = pickBox(params, type);
        var factor = 1;
        var hasDimension = false;
        var hasQuality = false;
        var hasFormat = false;
        var out = [];
        var i;
        for (i = 0; i < params.length; i++) {
            var key = params[i].key;
            var n = num(params[i].value);
            if (isZeroDimension(params[i])) {
                continue;
            }
            out.push(params[i]);
            hasDimension = hasDimension || !!isDimension(key);
            hasQuality = hasQuality || key === 'quality';
            hasFormat = hasFormat || key === 'format';
            if (isDimension(key) && n > 0) {
                factor = Math.min(factor, (WIDTHS[key] ? box.w : box.h) / n);
            }
        }
        for (i = 0; i < out.length; i++) {
            out[i] = limitParam(out[i], box, factor);
        }
        if (!hasDimension) {
            out.push(param('maxWidth', box.w), param('maxHeight', box.h));
        }
        if (!hasQuality) {
            out.push(param('quality', box.q));
        }
        if (!hasFormat && !KEEP_FORMAT[type]) {
            out.push(param('format', 'jpg'));
        }
        return out;
    }

    function limitParam(p, box, factor) {
        var n = num(p.value);
        if (isDimension(p.key) && n > 0) {
            return param(p.name, Math.max(1, Math.round(n * factor)));
        }
        if (p.key !== 'quality') {
            return p;
        }
        return param(p.name, isNaN(n) ? box.q : Math.min(n, box.q));
    }

    /**
     * Caps an item image URL of a known Jellyfin server to its box (see the table above).
     * With asImage, an /Items/{id}/Download URL becomes a screen-sized Primary image without
     * its query: image GETs are anonymous, so no token reaches URLs, cache keys or logs.
     * Callers pass asImage only for image sources, never for links.
     * Every other URL comes back unchanged, and limitImageUrl(limitImageUrl(x)) === limitImageUrl(x).
     */
    function limitImageUrl(url, asImage) {
        if (typeof url !== 'string' || !IMAGE_HINT.test(url) || url.indexOf('#') !== -1) {
            return url;
        }
        var base = serverBase(url);
        if (base < 0) {
            return url;
        }
        var rest = url.slice(base);
        var q = rest.indexOf('?');
        var path = q < 0 ? rest : rest.slice(0, q);
        var download = DOWNLOAD_PATH.exec(path);
        if (download) {
            return asImage ? url.slice(0, base) + download[1] + 'Images/Primary?' + serialize(limitParams([], 'primary')) : url;
        }
        var image = IMAGE_PATH.exec(path);
        if (!image) {
            return url;
        }
        var params = parseQuery(q < 0 ? '' : rest.slice(q + 1));
        return url.slice(0, base) + path + '?' + serialize(limitParams(params, image[1].toLowerCase()));
    }

    function limitFromClient(url, apiClient) {
        remember(apiClient);
        return limit(url);
    }

    function wrapMethod(owner, name) {
        var original = owner[name];
        if (typeof original !== 'function' || original.jtLimited) {
            return;
        }
        var wrapped = function () {
            return safe(limitFromClient, original.apply(this, arguments), this);
        };
        wrapped.jtLimited = true;
        owner[name] = wrapped;
    }

    // The ApiClient class is bundled inside jellyfin-web; an instance is the only handle.
    // Wrapping its prototype also covers clients of other servers that never become window.ApiClient.
    function wrapClient(apiClient) {
        if (!apiClient || typeof apiClient !== 'object') {
            return;
        }
        remember(apiClient);
        var proto = Object.getPrototypeOf(apiClient);
        for (var i = 0; i < CLIENT_METHODS.length; i++) {
            var name = CLIENT_METHODS[i];
            wrapMethod(Object.prototype.hasOwnProperty.call(apiClient, name) || !proto ? apiClient : proto, name);
        }
    }

    // ServerConnections.setLocalApiClient assigns window.ApiClient before any page renders.
    function hookApiClient() {
        safe(wrapClient, client);
        try {
            Object.defineProperty(window, 'ApiClient', {
                configurable: true,
                enumerable: true,
                get: function () {
                    return client;
                },
                set: function (value) {
                    client = value;
                    safe(wrapClient, value);
                }
            });
            return true;
        } catch (e) {
            warn('ApiClient hook unavailable', e);
            return false;
        }
    }

    // Only 'src' and 'data-src' matter; the length test skips toLowerCase for other names.
    function attributeKey(name) {
        return typeof name === 'string' && (name.length === 3 || name.length === 8) ? name.toLowerCase() : '';
    }

    function limitAttributeValue(value) {
        var text = String(value);
        var limited = limit(text, true);
        return limited === text ? value : limited;
    }

    function limitStored(value, el, name) {
        if (value === lastLimited) {
            return value;
        }
        var limited = limit(value, true);
        lastLimited = limited;
        if (limited !== value) {
            originalSet.call(el, name, limited);
        }
        return limited;
    }

    // setAttribute runs before imageLoader.setLazyImage reads data-src back and before React
    // sets an img src. getAttribute covers data-src written as markup: the image loader reads
    // it right before the fetch, whatever the IntersectionObserver timing is.
    function hookAttributes(proto) {
        var set = proto.setAttribute;
        var get = proto.getAttribute;
        if (typeof set !== 'function' || typeof get !== 'function') {
            return false;
        }
        originalSet = set;
        originalGet = get;
        proto.setAttribute = function (name, value) {
            var key = attributeKey(name);
            if (key === 'data-src' || (key === 'src' && this.tagName === 'IMG')) {
                return set.call(this, name, safe(limitAttributeValue, value));
            }
            return set.call(this, name, value);
        };
        proto.getAttribute = function (name) {
            var value = get.call(this, name);
            if (!value || attributeKey(name) !== 'data-src') {
                return value;
            }
            return safe(limitStored, value, this, name);
        };
        return true;
    }

    function rewriteImgAttribute(all, head, quote, raw) {
        var url = raw.replace(/&amp;/gi, '&');
        var limited = limit(url, true);
        if (limited === url) {
            return all;
        }
        return head + quote + limited.replace(/&/g, '&amp;') + quote;
    }

    function rewriteImgTag(tag) {
        return tag.replace(IMG_URL_ATTRIBUTE, rewriteImgAttribute);
    }

    // Only markup that mentions /Download is parsed, and only inside <img> tags: the
    // slideshow renders its photo as <img src=".../Download"> and the browser fetches it
    // while parsing, before any observer runs.
    function rewriteHtml(html) {
        if (typeof html !== 'string' || html.indexOf('/Download') === -1) {
            return html;
        }
        return html.replace(IMG_TAG, rewriteImgTag);
    }

    // Older WebKit keeps DOM attributes off the prototype; then the setter cannot be wrapped,
    // a /Download photo stays with the server, and the observer fixes /Images/ img src late.
    // Returns the prototype's name or false.
    function hookInnerHtml(protos) {
        for (var i = 0; i < protos.length; i++) {
            var proto = protos[i][1];
            var d = proto && Object.getOwnPropertyDescriptor(proto, 'innerHTML');
            if (d && typeof d.set === 'function' && d.configurable) {
                defineHtmlSetter(proto, d);
                return protos[i][0];
            }
        }
        return false;
    }

    function defineHtmlSetter(proto, d) {
        Object.defineProperty(proto, 'innerHTML', {
            configurable: true,
            enumerable: d.enumerable,
            get: d.get,
            set: function (value) {
                d.set.call(this, safe(rewriteHtml, value));
            }
        });
    }

    function hookInsertHtml(protos) {
        for (var i = 0; i < protos.length; i++) {
            var proto = protos[i][1];
            var original = proto && proto.insertAdjacentHTML;
            if (typeof original === 'function' && Object.prototype.hasOwnProperty.call(proto, 'insertAdjacentHTML')) {
                proto.insertAdjacentHTML = insertHtmlWrapper(original);
                return protos[i][0];
            }
        }
        return false;
    }

    function insertHtmlWrapper(original) {
        return function (position, html) {
            return original.call(this, position, safe(rewriteHtml, html));
        };
    }

    // Reads and writes go to the original methods: the observer never runs the data-src hook.
    // A /Download src is left alone: its fetch started while parsing, and the server-side
    // rewrite serves it; a late change would only add a second request.
    function fixImage(img) {
        var src = originalGet.call(img, 'src');
        if (!src || src.indexOf('/Images/') === -1) {
            return;
        }
        var limited = limit(src, true);
        if (limited !== src) {
            originalSet.call(img, 'src', limited);
        }
    }

    function fixTree(node) {
        if (!node || node.nodeType !== 1) {
            return;
        }
        if (node.tagName === 'IMG') {
            fixImage(node);
            return;
        }
        if (typeof node.querySelectorAll !== 'function') {
            return;
        }
        var list = node.querySelectorAll('img[src]');
        for (var i = 0; i < list.length; i++) {
            fixImage(list[i]);
        }
    }

    function fixRecord(record) {
        if (!record || record.type !== 'childList') {
            return record;
        }
        for (var i = 0; i < record.addedNodes.length; i++) {
            fixTree(record.addedNodes[i]);
        }
        return record;
    }

    function syncClient() {
        if (window.ApiClient !== client) {
            client = window.ApiClient;
            wrapClient(client);
        }
    }

    // Writes happen only when limitImageUrl changes a value, and its result is a fixed
    // point, so the observer's own writes change nothing on the next pass.
    function onMutations(records) {
        safe(syncClient);
        for (var i = 0; i < records.length; i++) {
            safe(fixRecord, records[i]);
        }
    }

    function observe() {
        var Observer = window.MutationObserver || window.WebKitMutationObserver;
        var doc = window.document;
        if (typeof Observer !== 'function' || !doc) {
            return false;
        }
        var start = function () {
            new Observer(onMutations).observe(doc.body, { childList: true, subtree: true });
        };
        if (doc.body) {
            start();
            return true;
        }
        doc.addEventListener('DOMContentLoaded', start);
        return true;
    }

    function warn(msg, data) {
        if (ns.log) {
            ns.log.warn('images', msg, data);
        }
    }

    // tizen.js enables the debug log in its own load listener, registered before this one.
    function reportHooks() {
        if (ns.log) {
            ns.log.info('images', 'hooks', hooks);
        }
    }

    function install() {
        hooks.apiClient = hookApiClient();
        var element = window.Element && window.Element.prototype;
        if (!element) {
            return;
        }
        var protos = [['Element', element], ['HTMLElement', window.HTMLElement && window.HTMLElement.prototype]];
        hooks.setAttribute = hookAttributes(element);
        hooks.getAttribute = hooks.setAttribute;
        hooks.innerHTML = hookInnerHtml(protos);
        hooks.insertAdjacentHTML = hookInsertHtml(protos);
        // Only where markup cannot be rewritten before parsing: a fallback for <img src>.
        hooks.observer = hooks.getAttribute && !hooks.innerHTML && observe();
    }

    api = ns.images = {
        limitImageUrl: limitImageUrl,
        rewriteHtml: rewriteHtml,
        hooks: hooks
    };

    try {
        install();
    } catch (e) {
        warn('image hooks failed', e);
    }
    if (typeof window.addEventListener === 'function') {
        window.addEventListener('load', reportHooks);
    }
})(window);
