(function (window) {
    'use strict';

    var ns = window.JellyfinTizen = window.JellyfinTizen || {};

    var ACTIVE_CLASS = 'avplay-active';
    var OBJECT_KEY = 'jellyfin-tizen-avplay-object';
    var active = false;
    var objectEl = null;
    // Bumped by every activate, so a release queued by an older deactivate can tell it lost the object.
    var owner = 0;
    // The owner whose object waits for an AVPlay close to settle; -1 when none does.
    var pendingOwner = -1;

    var BLOCKER_CLASS = 'avplay-blocker';
    var BLOCKER_Z = '9999990';
    var KEY_EVENTS = ['keydown', 'keyup', 'keypress'];
    var POINTER_EVENTS = ['click', 'dblclick', 'mousedown', 'mouseup', 'mousemove', 'pointerdown',
        'pointermove', 'pointerup', 'contextmenu'];
    // Old WebKit reads an options object as capture true; newer ones honour passive false.
    var NON_PASSIVE_EVENTS = ['touchstart', 'touchmove', 'touchend', 'wheel'];
    var NON_PASSIVE = { capture: true, passive: false };
    // What jellyfin-web's keyboardNavigation.js treats as Back, plus Backspace and MediaStop (413),
    // which the owner wants to stop the playback too.
    var BACK_CODES = [8, 27, 413, 461, 10009];
    var BACK_NAMES = ['Backspace', 'Escape', 'Back', 'GoBack', 'MediaStop'];
    var EXIT_CODE = 10182;
    var GUARD_MS = 1500;
    var blocked = false;
    var blockerEl = null;
    var posterEl = null;
    var labelEl = null;
    var LOADING_CLASS = 'avplay-loading';
    // jellyfin-web has no "Loading" string and no global translate function on release-12.z.
    var LOADING_TEXT = 'Loading';
    var blockHandler = null;
    var keysOn = false;
    var guard = null;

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
        // The object paints white on a 2015 TV; behind the page and see-through it shows nothing.
        el.style.zIndex = '-1';
        el.style.background = 'transparent';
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
        var before = owner;
        owner++;
        // An object still waiting for the old close is reused; the new owner keeps it.
        addObject();
        if (typeof setRect === 'function') {
            try {
                setRect(0, 0, 1920, 1080);
            } catch (e) {
                // Ownership goes back, so an older close still pending removes its object itself.
                owner = before;
                if (pendingOwner !== owner) {
                    removeObject();
                }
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

    function keyKind(e) {
        var code = e.keyCode;
        var key = e.key;
        if (BACK_CODES.indexOf(code) >= 0 || BACK_NAMES.indexOf(key) >= 0) {
            return 'back';
        }
        if (code === EXIT_CODE || key === 'Exit') {
            return 'exit';
        }
        return null;
    }

    function swallow(e) {
        e.stopPropagation();
        if (typeof e.stopImmediatePropagation === 'function') {
            e.stopImmediatePropagation();
        }
        e.preventDefault();
    }

    function sameKey(e, g) {
        if (g.code) {
            return e.keyCode === g.code;
        }
        return e.key === g.key;
    }

    // A key pressed while AVPlay starts can start a second action and crash the app, so every
    // key is swallowed. Back and Exit go to the owner's handler, or on to the app without one.
    function onBlockedKey(e) {
        if (!blocked) {
            onGuardKey(e);
            return;
        }
        var kind = keyKind(e);
        var handler = blockHandler;
        if (kind && typeof handler !== 'function') {
            return;
        }
        swallow(e);
        if (kind && e.type === 'keydown') {
            startGuard(e);
            handler(kind);
        }
    }

    // The handler unblocks at once, so the guard keeps auto-repeat and a second press of the key
    // from reaching jellyfin-web's Back or Exit until the key is released.
    function onGuardKey(e) {
        swallow(e);
        if (guard && e.type === 'keyup' && sameKey(e, guard)) {
            endGuard();
        }
    }

    function startGuard(e) {
        endGuard();
        guard = {
            code: e.keyCode || 0,
            key: e.key || '',
            timer: window.setTimeout(endGuard, GUARD_MS)
        };
    }

    function endGuard() {
        if (guard) {
            window.clearTimeout(guard.timer);
        }
        guard = null;
        if (!blocked) {
            setKeyListeners(false);
        }
    }

    // Window capture runs before every document and element listener, jellyfin-web's included.
    function setKeyListeners(on) {
        if (on === keysOn) {
            return;
        }
        keysOn = on;
        for (var i = 0; i < KEY_EVENTS.length; i++) {
            if (on) {
                window.addEventListener(KEY_EVENTS[i], onBlockedKey, true);
                continue;
            }
            window.removeEventListener(KEY_EVENTS[i], onBlockedKey, true);
        }
    }

    function setPointerListeners(on) {
        var method = on ? 'addEventListener' : 'removeEventListener';
        var i;
        for (i = 0; i < POINTER_EVENTS.length; i++) {
            window[method](POINTER_EVENTS[i], swallow, true);
        }
        for (i = 0; i < NON_PASSIVE_EVENTS.length; i++) {
            window[method](NON_PASSIVE_EVENTS[i], swallow, on ? NON_PASSIVE : true);
        }
    }

    // A CSS string needs its quotes, parentheses and backslashes escaped; a raw line break ends it.
    function cssUrl(url) {
        return 'url("' + url.replace(/[\r\n\f]/g, '').replace(/[\\"'()]/g, '\\$&') + '")';
    }

    function setPoster(url) {
        if (!posterEl) {
            return;
        }
        posterEl.style.backgroundImage = typeof url === 'string' && url ? cssUrl(url) : '';
    }

    function setProgress(percent) {
        if (!labelEl) {
            return;
        }
        var p = percent === null || percent === undefined || percent === '' ? NaN : Number(percent);
        if (!isFinite(p)) {
            labelEl.textContent = LOADING_TEXT;
            return;
        }
        var shown = Math.round(Math.max(0, p));
        // A full buffer still waits for the picture: up to the player's 10 s picture backstop,
        // then up to 6 s more for the video page on a fullscreen play.
        if (shown >= 100) {
            labelEl.textContent = LOADING_TEXT;
            return;
        }
        labelEl.textContent = LOADING_TEXT + ' ' + shown + '%';
    }

    function makeLayer(doc, className, full) {
        var el = doc.createElement('div');
        el.className = className;
        el.style.position = 'absolute';
        el.style.left = '0';
        el.style.width = '100%';
        if (full) {
            el.style.top = '0';
            el.style.height = '100%';
        }
        return el;
    }

    // Poster, then the bottom gradient, then our loader; loading.css hides jellyfin-web's spinner
    // meanwhile. Removing the element frees the poster bitmap; no Image object is kept.
    function buildBlocker(doc) {
        var el = doc.createElement('div');
        el.className = BLOCKER_CLASS;
        el.style.position = 'fixed';
        el.style.left = '0';
        el.style.top = '0';
        el.style.width = '100%';
        el.style.height = '100%';
        el.style.zIndex = BLOCKER_Z;
        // Old WebKit draws composited page layers (focus scale, fade-in animations) above a
        // non-composited fixed element whatever its z-index, so the blocker gets its own layer.
        el.style.webkitTransform = 'translateZ(0)';
        el.style.transform = 'translateZ(0)';
        el.style.pointerEvents = 'auto';
        var poster = makeLayer(doc, 'avplay-poster', true);
        poster.style.backgroundColor = '#000';
        poster.style.backgroundSize = 'cover';
        poster.style.backgroundPosition = 'center';
        poster.style.backgroundRepeat = 'no-repeat';
        el.appendChild(poster);
        el.appendChild(makeLayer(doc, 'avplay-gradient', true));
        var loader = makeLayer(doc, 'avplay-loader', false);
        loader.style.bottom = '8%';
        loader.style.textAlign = 'center';
        var ring = doc.createElement('div');
        ring.className = 'avplay-loader-ring';
        var text = doc.createElement('div');
        text.className = 'avplay-loader-label';
        loader.appendChild(ring);
        loader.appendChild(text);
        el.appendChild(loader);
        posterEl = poster;
        labelEl = text;
        return el;
    }

    // Below jellyfin-web's loading spinner (.docspinner, z-index 9999999) and above its dialogs.
    // A block while blocked keeps the element and its poster image.
    function block(handler, posterUrl) {
        var doc = window.document;
        blockHandler = handler || null;
        if (guard) {
            window.clearTimeout(guard.timer);
            guard = null;
        }
        // playbackManager picks a random backdrop for each stream, a restart's too, so the image
        // set first stays; only a poster left black takes the new one.
        if (blocked) {
            if (posterEl && !posterEl.style.backgroundImage) {
                setPoster(posterUrl);
            }
            setProgress(null);
            return;
        }
        blocked = true;
        if (doc.body) {
            blockerEl = buildBlocker(doc);
            setPoster(posterUrl);
            setProgress(null);
            doc.body.appendChild(blockerEl);
        }
        root().classList.add(LOADING_CLASS);
        setKeyListeners(true);
        setPointerListeners(true);
    }

    // A running key guard keeps the key listeners until it ends.
    function unblock() {
        blockHandler = null;
        if (!blocked) {
            return;
        }
        blocked = false;
        setPointerListeners(false);
        if (!guard) {
            setKeyListeners(false);
        }
        root().classList.remove(LOADING_CLASS);
        if (blockerEl && blockerEl.parentNode) {
            blockerEl.parentNode.removeChild(blockerEl);
        }
        blockerEl = null;
        posterEl = null;
        labelEl = null;
    }

    function isBlocked() {
        return blocked;
    }

    // The page turns opaque and input is released at once. With the AVPlay close promise the
    // object stays until that close settles, so the native player never loses its surface while
    // it still runs; a play activated meanwhile owns the object and keeps it.
    function deactivate(closed) {
        unblock();
        root().classList.remove(ACTIVE_CLASS);
        active = false;
        if (!closed || typeof closed.then !== 'function') {
            // A close still pending for this owner removes the object when it settles.
            if (pendingOwner !== owner) {
                removeObject();
            }
            return;
        }
        var mine = owner;
        pendingOwner = mine;
        function release() {
            if (pendingOwner === mine) {
                pendingOwner = -1;
            }
            if (mine === owner && !active) {
                removeObject();
            }
        }
        closed.then(release, release);
    }

    function isActive() {
        return active;
    }

    ns.avplayDisplay = {
        activate: activate,
        reveal: reveal,
        deactivate: deactivate,
        isActive: isActive,
        block: block,
        unblock: unblock,
        isBlocked: isBlocked,
        setProgress: setProgress
    };
})(window);
