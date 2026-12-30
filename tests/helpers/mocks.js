const STATES = { NONE: 'NONE', IDLE: 'IDLE', READY: 'READY', PLAYING: 'PLAYING', PAUSED: 'PAUSED' };

const AVPLAY_METHODS = [
    'open', 'close', 'prepare', 'prepareAsync', 'play', 'pause', 'stop', 'seekTo',
    'jumpForward', 'jumpBackward', 'getState', 'getDuration', 'getCurrentTime',
    'setListener', 'setDisplayRect', 'setDisplayMethod', 'getTotalTrackInfo',
    'getCurrentStreamInfo', 'setSelectTrack', 'setTimeoutForBuffering',
    'setBufferingParam', 'suspend', 'restore'
];

const ALL = ['NONE', 'IDLE', 'READY', 'PLAYING', 'PAUSED'];

// Allowed native states per method, from the Samsung AVPlay reference "Constraint" blocks.
const ALLOWED_STATES = {
    open: ['NONE', 'IDLE'],
    close: ALL,
    prepare: ['IDLE', 'READY'],
    prepareAsync: ['IDLE', 'READY'],
    play: ['READY', 'PLAYING', 'PAUSED'],
    pause: ['PLAYING', 'PAUSED'],
    stop: ALL,
    seekTo: ['IDLE', 'READY', 'PLAYING', 'PAUSED'],
    jumpForward: ['READY', 'PLAYING', 'PAUSED'],
    jumpBackward: ['READY', 'PLAYING', 'PAUSED'],
    setDisplayRect: ['IDLE', 'READY', 'PLAYING', 'PAUSED'],
    setListener: ALL
};

/**
 * Fake of Samsung webapis.avplay.
 *
 * Async operations (prepareAsync, seekTo) never call their callbacks on their own, so a
 * test decides when and whether they complete: resolvePrepare(), rejectPrepare(err),
 * resolveSeek(), rejectSeek(err). fire(name, ...args) invokes a callback registered with
 * setListener. options.omit lists method names to delete, simulating older firmware.
 *
 * options.strict makes a call from a state the reference disallows throw
 * {name: 'InvalidStateError'}, as the device does, and records it in `illegal` as
 * [name, state]. A call made while a seekTo has not called back is recorded with the
 * state 'SEEKING'; close is exempt and discards any unfinished prepare or seek.
 * Illegal calls are not added to `calls` and change no state.
 */
export function createAvplayMock(options) {
    const opts = options || {};
    const calls = [];
    const illegal = [];
    const pending = { prepare: null, seek: null };
    let state = STATES.NONE;
    let listener = {};
    let duration = 0;
    let currentTime = 0;
    let trackInfo = [];
    let streamInfo = [];

    function illegalState(name) {
        // The reference allows close in every state, including while a seek is unfinished.
        if (pending.seek && name !== 'close') {
            return 'SEEKING';
        }
        if (ALLOWED_STATES[name] && ALLOWED_STATES[name].indexOf(state) < 0) {
            return state;
        }
        return null;
    }

    function record(name, args) {
        const bad = opts.strict ? illegalState(name) : null;
        if (bad) {
            illegal.push([name, bad]);
            const err = new Error(name + ' is not allowed in ' + bad);
            err.name = 'InvalidStateError';
            throw err;
        }
        calls.push([name, Array.prototype.slice.call(args)]);
    }

    const api = {
        open(url) { record('open', arguments); state = STATES.IDLE; },
        close() {
            record('close', arguments);
            state = STATES.NONE;
            pending.prepare = null;
            pending.seek = null;
        },
        prepare() { record('prepare', arguments); state = STATES.READY; },
        prepareAsync(success, error) {
            record('prepareAsync', arguments);
            pending.prepare = { success: success, error: error };
        },
        play() { record('play', arguments); state = STATES.PLAYING; },
        pause() { record('pause', arguments); state = STATES.PAUSED; },
        stop() { record('stop', arguments); state = STATES.IDLE; },
        seekTo(ms, success, error) {
            record('seekTo', arguments);
            pending.seek = { ms: ms, success: success, error: error };
        },
        jumpForward(ms) { record('jumpForward', arguments); },
        jumpBackward(ms) { record('jumpBackward', arguments); },
        getState() { return state; },
        getDuration() { return duration; },
        getCurrentTime() { return currentTime; },
        setListener(cb) { record('setListener', arguments); listener = cb || {}; },
        setDisplayRect() { record('setDisplayRect', arguments); },
        setDisplayMethod() { record('setDisplayMethod', arguments); },
        getTotalTrackInfo() { return trackInfo; },
        getCurrentStreamInfo() { return streamInfo; },
        setSelectTrack() { record('setSelectTrack', arguments); },
        setTimeoutForBuffering() { record('setTimeoutForBuffering', arguments); },
        setBufferingParam() { record('setBufferingParam', arguments); },
        suspend() { record('suspend', arguments); },
        restore() { record('restore', arguments); }
    };

    (opts.omit || []).forEach(function (name) { delete api[name]; });

    return {
        api: api,
        calls: calls,
        illegal: illegal,
        STATES: STATES,
        fire(name) {
            const cb = listener[name];
            if (typeof cb !== 'function') throw new Error('no listener registered for ' + name);
            return cb.apply(listener, Array.prototype.slice.call(arguments, 1));
        },
        setState(s) { state = s; },
        setDuration(ms) { duration = ms; },
        setCurrentTime(ms) { currentTime = ms; },
        setTrackInfo(list) { trackInfo = list; },
        setStreamInfo(list) { streamInfo = list; },
        resolvePrepare() {
            const p = pending.prepare;
            if (!p) throw new Error('no prepareAsync pending');
            pending.prepare = null;
            state = STATES.READY;
            if (p.success) p.success();
        },
        rejectPrepare(err) {
            const p = pending.prepare;
            if (!p) throw new Error('no prepareAsync pending');
            pending.prepare = null;
            if (p.error) p.error(err);
        },
        resolveSeek() {
            const p = pending.seek;
            if (!p) throw new Error('no seekTo pending');
            pending.seek = null;
            currentTime = p.ms;
            if (p.success) p.success();
        },
        rejectSeek(err) {
            const p = pending.seek;
            if (!p) throw new Error('no seekTo pending');
            pending.seek = null;
            if (p.error) p.error(err);
        }
    };
}

export function createTizenMock() {
    const keys = [];
    const registered = {};
    return {
        tvinputdevice: {
            registerKey(name) { keys.push(name); registered[name] = true; },
            unregisterKey(name) { delete registered[name]; },
            getSupportedKeys() {
                return [{ name: 'MediaPlay', code: 415 }, { name: 'MediaPause', code: 19 }];
            }
        },
        application: {
            getCurrentApplication() {
                return { exit() {}, hide() {} };
            }
        },
        registeredKeys: keys
    };
}

export function createEvents() {
    const handlers = [];
    const events = {
        log: [],
        on(target, type, fn) { handlers.push({ target: target, type: type, fn: fn }); },
        off(target, type, fn) {
            for (let i = handlers.length - 1; i >= 0; i--) {
                const h = handlers[i];
                if (h.target === target && h.type === type && (!fn || h.fn === fn)) handlers.splice(i, 1);
            }
        },
        trigger(target, type, args) {
            events.log.push({ target: target, type: type, args: args });
            handlers.slice().forEach(function (h) {
                if (h.target === target && h.type === type) h.fn.apply(null, [{ type: type }].concat(args || []));
            });
        }
    };
    return events;
}

export function createDocumentStub() {
    const elements = [];
    function makeElement(tag) {
        const el = {
            tagName: String(tag).toUpperCase(),
            style: {},
            children: [],
            attributes: {},
            appendChild(child) { el.children.push(child); child.parentNode = el; return child; },
            removeChild(child) {
                const i = el.children.indexOf(child);
                if (i >= 0) el.children.splice(i, 1);
                child.parentNode = null;
                return child;
            },
            setAttribute(k, v) { el.attributes[k] = String(v); },
            getAttribute(k) { return k in el.attributes ? el.attributes[k] : null; },
            addEventListener() {},
            removeEventListener() {},
            getBoundingClientRect() { return { left: 0, top: 0, width: 1920, height: 1080 }; }
        };
        elements.push(el);
        return el;
    }
    const body = makeElement('body');
    return {
        body: body,
        createdElements: elements,
        createElement: makeElement,
        getElementById() { return null; },
        querySelector() { return null; },
        addEventListener() {},
        removeEventListener() {}
    };
}

export function createLocalStorage() {
    const store = {};
    return {
        getItem(k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
        setItem(k, v) { store[k] = String(v); },
        removeItem(k) { delete store[k]; },
        clear() { Object.keys(store).forEach(function (k) { delete store[k]; }); }
    };
}

export function createPluginDeps() {
    const events = createEvents();
    const settings = {};
    const toasts = [];
    const plays = [];
    return {
        events: events,
        toasts: toasts,
        toast(text) { toasts.push(text); },
        confirm() { return Promise.resolve(); },
        appSettings: {
            get(k) { return k in settings ? settings[k] : null; },
            set(k, v) { settings[k] = v; }
        },
        playbackManager: {
            plays: plays,
            play(options) { plays.push(options); return Promise.resolve(); },
            currentItem() { return null; },
            getPlayerState() { return {}; }
        },
        appRouter: {
            showVideoOsd() { return Promise.resolve(); }
        },
        loading: { show() {}, hide() {} },
        globalize: {
            translate(key) { return key; }
        },
        ServerConnections: {
            getApiClient() { return null; }
        }
    };
}
