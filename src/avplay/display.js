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

    // Samsung samples put an <object type="application/avplayer"> in the page; whether this
    // firmware needs one is an open device question, so it is an opt-in toggle, off by default.
    function wantsObject() {
        try {
            return window.localStorage.getItem(OBJECT_KEY) === '1';
        } catch (e) {
            return false;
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
        root().classList.add(ACTIVE_CLASS);
        active = true;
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
        deactivate: deactivate,
        isActive: isActive
    };
})(window);
