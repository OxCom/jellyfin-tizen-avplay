(function (window) {
    'use strict';

    var ns = window.JellyfinTizen = window.JellyfinTizen || {};

    var ACTIVE_CLASS = 'avplay-active';
    var OBJECT_KEY = 'jellyfin-tizen-avplay-object';
    var active = false;
    var objectEl = null;

    function root() {
        return window.document.documentElement;
    }

    // Samsung's AVPlay samples put an <object type="application/avplayer"> in the page. Build 7 had
    // none and showed a white screen on a 2015 TV, so it is on by default until a device test
    // settles it; '0' turns it off.
    function wantsObject() {
        try {
            return window.localStorage.getItem(OBJECT_KEY) !== '0';
        } catch (e) {
            return true;
        }
    }

    function addObject() {
        var body = window.document.body;
        if (objectEl || !body || !wantsObject()) {
            return;
        }
        var el = window.document.createElement('object');
        el.setAttribute('type', 'application/avplayer');
        el.style.position = 'fixed';
        el.style.left = '0';
        el.style.top = '0';
        el.style.width = '100%';
        el.style.height = '100%';
        body.insertBefore(el, body.firstChild);
        objectEl = el;
    }

    function removeObject() {
        if (!objectEl) {
            return;
        }
        if (objectEl.parentNode) {
            objectEl.parentNode.removeChild(objectEl);
        }
        objectEl = null;
    }

    // The caller owns the AVPlay session, so it supplies the call that sets the display rect.
    // The page stays opaque until reveal: before the first frame there is no picture behind it.
    function activate(setRect) {
        addObject();
        if (typeof setRect === 'function') {
            try {
                setRect(0, 0, 1920, 1080);
            } catch (e) {
                removeObject();
                throw e;
            }
        }
        active = true;
    }

    function reveal() {
        if (active) {
            root().classList.add(ACTIVE_CLASS);
        }
    }

    function deactivate() {
        removeObject();
        root().classList.remove(ACTIVE_CLASS);
        active = false;
    }

    function isActive() {
        return active;
    }

    ns.avplayDisplay = {
        activate: activate,
        reveal: reveal,
        deactivate: deactivate,
        isActive: isActive
    };
})(window);
