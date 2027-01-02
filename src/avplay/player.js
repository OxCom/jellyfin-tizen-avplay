(function (window) {
    'use strict';

    var ns = window.JellyfinTizen = window.JellyfinTizen || {};

    var TAG = 'AVPlayer';
    // About the rate of the HTML5 element's timeupdate; playbackManager reports progress on each one.
    var TIMEUPDATE_INTERVAL_MS = 250;
    // Idle budget after play(), the same as the session's prepare budget. Buffering callbacks
    // restart it, so a slow but progressing transcode is not cut off; the limit holds regardless.
    var FIRST_FRAME_TIMEOUT_MS = 20000;
    var FIRST_FRAME_LIMIT_MS = 60000;
    // Some firmware may play without calling oncurrentplaytime, so native time is also polled.
    // It counts as playback only after it rose on this many polls in a row.
    var POLL_INTERVAL_MS = 500;
    var POLL_RISES = 2;
    var MIN_RISE_MS = 100;
    // A first playtime can come seconds before the picture (a TV reported 0 for 8 s), so the
    // page turns transparent only on rising time or buffering complete, or after this backstop.
    var REVEAL_BACKSTOP_MS = 10000;
    // showVideoOsd takes about 3 s on a 2015 TV to hide the details page, so a confirmed picture
    // waits for the video page (id from playback/video/index.html:1), at most this long.
    var REVEAL_PAGE_WAIT_MS = 6000;
    var VIDEO_PAGE_ID = 'videoOsdPage';
    // A clock this far ahead is a running picture even if the buffering flag got stuck.
    var BUFFERING_RISE_MS = 1000;
    // A progressive transcode is one HTTP response; a paused reader loses it (nginx send_timeout
    // is 60 s), so a longer pause restarts the stream server-side on resume.
    var RESUME_RESTART_MS = 30000;
    // One restart after a failure per item in this window, so a broken stream still errors.
    var RESTART_INTERVAL_MS = 60000;
    // A progressive stream that ends this far before the item's run time was cut off.
    var EARLY_END_MS = 30000;
    // playbackManager's changeStream has no error path, so a restart that never plays is an error.
    var RESTART_TIMEOUT_MS = 20000;
    // Arrow-key seeks (fastForward/rewind) within this time of the last press are one seek, so a
    // progressive transcode restarts once on the server instead of once per press.
    var SEEK_COALESCE_MS = 1000;
    // A relative seek stops this far before the run time, so it never lands on the end.
    var SEEK_END_MARGIN_MS = 5000;
    // emby-slider.js shares one finish timer between sliders, so a step on another slider within
    // 1 s can leave the position slider's keyboardDragging set. It counts only this long after a
    // real step, and each step (an input event) renews it.
    var SLIDER_STEP_HOLD_MS = 1500;
    // playbackManager's transcode retry needs a PlaybackInfo round trip; past this none is coming.
    var RETRY_GAP_MS = 30000;
    // A start found only by polling is watched: frozen time for this many polls is an error.
    var STALL_POLLS = 40;
    // With no oncurrentplaytime for this many polls, the poll drives timeupdate instead.
    var SILENT_POLLS = 2;
    var PROBE_DEFAULT_S = 30;
    var PROBE_MAX_S = 120;
    var FALLBACK_TOAST = 'Samsung AVPlay failed, switching to HTML5 player';
    // getCurrentTime and getDuration are only meaningful once the stream is prepared.
    var TIME_STATES = ['READY', 'PLAYING', 'PAUSED'];
    var APPEARANCE_KEY = 'localplayersubtitleappearance3';
    var SUBTITLE_TIMEOUT_MS = 30000;
    var UNAVAILABLE = 'unavailable';

    var ERROR_TYPES = {
        PLAYER_ERROR_CONNECTION_FAILED: 'NETWORK_ERROR',
        PLAYER_ERROR_INVALID_URI: 'NETWORK_ERROR',
        PLAYER_ERROR_NOT_SUPPORTED_FILE: 'MEDIA_NOT_SUPPORTED',
        PLAYER_ERROR_NOT_SUPPORTED_FORMAT: 'MEDIA_NOT_SUPPORTED'
    };

    var NATIVE_METHODS = [
        'open', 'close', 'prepareAsync', 'play', 'pause', 'stop', 'seekTo', 'jumpForward',
        'jumpBackward', 'getState', 'getCurrentTime', 'getDuration', 'setListener',
        'setDisplayRect', 'setSelectTrack', 'getTotalTrackInfo', 'getCurrentStreamInfo',
        'setBufferingParam', 'setTimeoutForBuffering', 'suspend', 'restore', 'getSubState',
        'getVideoSize'
    ];

    // One native player exists, so every player instance shares one session and one generation
    // counter. A handler acts only while the generation it captured is still the current one.
    var session = null;
    var token = 0;
    var current = null;
    var debugApi = null;
    // Kept for the manual probe only; never logged or returned unredacted.
    var lastUrl = null;
    var probing = false;
    var fallbacks = 0;
    // The last keyboard step on an OSD position slider: { el, at } (sliderKeyDragging).
    var sliderStep = null;
    var sliderStepsHeard = false;

    var NO_DIAG = { begin: ignore, mark: ignore, error: ignore };

    function diag() {
        return ns.diagnostics || NO_DIAG;
    }

    function isAvailable() {
        return typeof webapis !== 'undefined' && !!webapis.avplay;
    }

    function getSession() {
        if (!session) {
            session = new ns.AvplaySession(webapis.avplay);
        }
        return session;
    }

    function nativeApi() {
        return isAvailable() ? webapis.avplay : null;
    }

    function inTimeState() {
        return !!session && TIME_STATES.indexOf(session.state()) >= 0;
    }

    function namedError(name, message) {
        var err = new Error(message);
        err.name = name;
        return err;
    }

    // AbortError means a newer open or close owns the session; the superseded caller must not
    // close it or report anything for it.
    function isAbort(err) {
        return !!err && err.name === 'AbortError';
    }

    function errorType(code) {
        var key = String(code);
        if (Object.prototype.hasOwnProperty.call(ERROR_TYPES, key)) {
            return ERROR_TYPES[key];
        }
        return 'MEDIA_DECODE_ERROR';
    }

    // jellyfin-web's getMediaError maps only the name NotSupportedError to MEDIA_NOT_SUPPORTED.
    function codeError(code) {
        var type = errorType(code);
        var err = namedError(type === 'MEDIA_NOT_SUPPORTED' ? 'NotSupportedError' : 'PlayerError', String(code));
        err.type = type;
        return err;
    }

    function startupError(err) {
        if (err && typeof err.name === 'string' && err.name.indexOf('PLAYER_ERROR_') === 0) {
            return codeError(err.name);
        }
        return err;
    }

    function ignore() {}

    // tizen.js's AppHost.exit posts the event and calls tizen.application; the direct call is
    // the fallback when the shell is missing.
    function exitApplication() {
        try {
            var shell = window.NativeShell;
            if (shell && shell.AppHost && typeof shell.AppHost.exit === 'function') {
                shell.AppHost.exit();
                return;
            }
            var app = window.tizen && window.tizen.application;
            if (app && typeof app.getCurrentApplication === 'function') {
                app.getCurrentApplication().exit();
            }
        } catch (e) {
            ns.log.warn(TAG, 'application exit failed', { error: e && e.name });
        }
    }

    function now() {
        return new Date().getTime();
    }

    // playbackManager's retry turns stream copy off. That changes nothing when the video was
    // already re-encoded: the URL says copy is off, or the server gave a video transcode reason.
    function videoReencoded(url) {
        var u = String(url || '').toLowerCase();
        return u.indexOf('allowvideostreamcopy=false') !== -1 || /transcodereasons=[^&]*video/.test(u);
    }

    function userAgent() {
        return window.navigator ? window.navigator.userAgent : '';
    }

    function resolvedPreset() {
        return ns.settings.resolvePreset(ns.settings.get().preset, userAgent());
    }

    // Tizen 2.x AVPlay does not finish preparing Jellyfin HLS (profile.js has the details), so
    // those TVs get progressive TS whatever the preset. An unknown version keeps HLS.
    function wantsProgressive() {
        var match = /Tizen (\d+)/.exec(String(userAgent() || ''));
        return !!match && parseInt(match[1], 10) < 3;
    }

    function findStream(source, index) {
        var list = source && source.MediaStreams;
        if (!list || typeof list.length !== 'number') {
            return null;
        }
        for (var i = 0; i < list.length; i++) {
            if (list[i] && list[i].Index === index) {
                return list[i];
            }
        }
        return null;
    }

    // Only sidecar text tracks reach the client as separate files; the overlay cannot draw images.
    function isClientSideText(stream) {
        return !!stream && stream.Type === 'Subtitle' && stream.DeliveryMethod === 'External' &&
            stream.IsTextSubtitleStream === true && typeof stream.DeliveryUrl === 'string' && !!stream.DeliveryUrl;
    }

    function stat(label, value) {
        var known = value !== null && value !== undefined && value !== '';
        return { label: label, value: known ? String(value) : UNAVAILABLE };
    }

    function pad2(n) {
        return n < 10 ? '0' + n : String(n);
    }

    function clock(ms) {
        var total = Math.floor(Math.max(0, Number(ms) || 0) / 1000);
        var h = Math.floor(total / 3600);
        return h + ':' + pad2(Math.floor((total % 3600) / 60)) + ':' + pad2(total % 60);
    }

    function startSeekMs(options) {
        var ticks = (options.playerStartPositionTicks || 0) - (options.transcodingOffsetTicks || 0);
        if (ticks > 0) {
            return ns.time.ticksToMs(ticks);
        }
        return 0;
    }

    function AvplayPlayer(deps) {
        var d = deps || {};
        this.name = 'Samsung AVPlay';
        this.type = 'mediaplayer';
        this.id = 'tizenavplay';
        this.priority = 0;
        this.isLocalPlayer = true;
        this._events = d.events;
        this._loading = d.loading;
        this._appRouter = d.appRouter;
        this._appHost = d.appHost;
        this._toast = d.toast;
        this._playbackManager = d.playbackManager;
        this._appSettings = d.appSettings;
        this._serverConnections = d.ServerConnections;
        this._volume = 100;
        this._muted = false;
        this._timeGate = null;
        this._pollTimer = null;
        this._revealTimer = null;
        // A confirmed picture waiting for the video page: generation, reason, timer, listener.
        this._pageWait = null;
        // Kept across play(): the restart itself plays the item again through changeStream.
        this._lastRestart = null;
        this._restartTimer = null;
        this._seekTimer = null;
        // The restart's play() and a pause made while waiting for it both outlive the generation.
        this._pendingRestart = null;
        this._pausePending = false;
        this._fallback = null;
        // Between a failed fullscreen start and playbackManager's transcode retry.
        this._retryGap = false;
        this._retryGapTimer = null;
        // The item whose retry the user cancelled with Back in that gap.
        this._cancelledRetry = null;
        this._profile = null;
        this._preset = null;
        this._overlay = null;
        this._subtitleRequest = null;
        this._subtitleOffset = 0;
        this._showSubtitleOffset = false;
        // Kept across a restart that keeps the offset, so re-selecting the same track keeps it too.
        this._subtitleIndex = -1;
        this._onVisibility = null;
        this._onLeave = null;
        this._retries = 0;
        this._lastError = null;
        this._reset({}, 0);
        listenSliderSteps();
        useConfirm(d.confirm);
        syncDebug();
    }

    // The settings screen asks before Reset; jellyfin-web's dialog works with the remote.
    function useConfirm(confirm) {
        var cs = ns.clientSettings;
        if (typeof confirm === 'function' && cs && typeof cs.setConfirm === 'function') {
            cs.setConfirm(confirm);
        }
    }

    AvplayPlayer.prototype._reset = function (options, gen) {
        this._token = gen;
        this._options = options;
        this._offsetMs = ns.time.ticksToMs(options.transcodingOffsetTicks || 0);
        this._active = false;
        this._paused = false;
        this._wantPaused = false;
        this._pausedAt = 0;
        this._restarting = false;
        this._restartOnResume = false;
        this._fromRestart = false;
        this._lastTime = 0;
        this._duration = null;
        this._seeking = 0;
        this._seekTarget = 0;
        // Absolute ms of a coalesced fastForward/rewind seek that has not been sent yet.
        this._seekPendingMs = null;
        // Absolute ms where the presses started; a burst that ends there sends nothing.
        this._seekBaseMs = null;
        this._playIssued = false;
        this._playingFired = false;
        this._errorFired = false;
        this._startup = null;
        this._audio = null;
        // playbackManager resolves the profile right before play() and asks again during playback
        // (setAudioStreamIndex, changeStream), so only this copy matches the stream being played.
        this._playProfile = this._profile;
        this._playPreset = this._preset;
        this._buffering = false;
        this._suspended = false;
        this._suspendJob = null;
        this._resumeOnShow = false;
        // Set once _closeAfterError closed AVPlay; hide and show then have nothing to act on.
        this._closedAfterError = false;
        this._subtitleChosen = false;
        this._phase = 'idle';
        this._prepared = false;
        this._timeAdvancing = false;
        this._lastCallback = null;
        this._bufferPercent = null;
        this._pollLast = null;
        this._pollRises = 0;
        this._pollStalls = 0;
        this._silentPolls = 0;
        this._startedByPoll = false;
        this._revealed = false;
        this._revealBase = null;
        this._endPageWait();
        this._noVideoPage = false;
        this._revealOnShow = null;
        this._destroySubtitles();
    };

    AvplayPlayer.prototype._setPhase = function (phase, data) {
        this._phase = phase;
        diag().mark(phase, data);
    };

    // HTML5 never rejects play() when it is interrupted, and playbackmanager.js:2770-2784 treats
    // a rejection as a failure and retries with a transcode, so a superseded startup resolves.
    AvplayPlayer.prototype._settleStartup = function () {
        var st = this._startup;
        if (!st) {
            return;
        }
        this._startup = null;
        window.clearTimeout(st.timer);
        window.clearTimeout(st.limit);
        st.resolve();
    };

    AvplayPlayer.prototype._readNativeTime = function () {
        var api = nativeApi();
        if (!api || typeof api.getCurrentTime !== 'function' || !inTimeState()) {
            return;
        }
        try {
            var t = api.getCurrentTime();
            if (typeof t === 'number' && t >= 0) {
                this._lastTime = t;
            }
        } catch (e) {
            ns.log.warn(TAG, 'getCurrentTime failed', { error: e && e.name });
        }
    };

    AvplayPlayer.prototype._trigger = function (name, args) {
        this._events.trigger(this, name, args || []);
    };

    AvplayPlayer.prototype._clearTimers = function () {
        window.clearTimeout(this._timeGate);
        this._timeGate = null;
        window.clearTimeout(this._pollTimer);
        this._pollTimer = null;
        window.clearTimeout(this._revealTimer);
        this._revealTimer = null;
        window.clearTimeout(this._restartTimer);
        this._restartTimer = null;
        this._endPageWait();
        this._cancelCoalescedSeek();
    };

    AvplayPlayer.prototype._cancelCoalescedSeek = function () {
        window.clearTimeout(this._seekTimer);
        this._seekTimer = null;
        this._seekPendingMs = null;
        this._seekBaseMs = null;
    };

    // playbackManager calls this unbound (playbackmanager.js maps players through it).
    AvplayPlayer.prototype.canPlayMediaType = function (mediaType) {
        return (mediaType || '').toLowerCase() === 'video';
    };

    AvplayPlayer.prototype.canPlayItem = function (item) {
        return ns.engine.shouldHandle('avplay', item ? item.Id : undefined);
    };

    AvplayPlayer.prototype.getDeviceProfile = function (item, options) {
        var self = this;
        var host = this._appHost;
        if (!host || typeof host.getDeviceProfile !== 'function') {
            return Promise.reject(new Error('appHost.getDeviceProfile is unavailable'));
        }
        // changeStream (slider seek, audio or subtitle change) starts here; a coalesced seek
        // sent after it would restart the stream a second time.
        self._cancelCoalescedSeek();
        // playbackManager asks for the profile right before each PlaybackInfo request.
        var during = current && current._active;
        diag()[during ? 'mark' : 'begin']('device profile requested', { retry: !!(options && options.isRetry) });
        return Promise.resolve(host.getDeviceProfile(item, options)).then(function (base) {
            var preset = resolvedPreset();
            var profile = ns.profile.apply(base, preset, { progressive: wantsProgressive() });
            // The audio mapping must expect the same codecs the server was told are playable.
            self._profile = profile;
            self._preset = preset;
            return profile;
        });
    };

    AvplayPlayer.prototype.play = function (options) {
        var self = this;
        var o = options || {};
        var restart = self._takeRestart(o);
        // playbackManager's changeStream plays even after the user stopped. Resolved, since a
        // rejection would start its transcode retry.
        if (restart && restart.cancelled) {
            ns.log.info(TAG, 'restart cancelled', { generation: token });
            diag().mark('restart cancelled');
            // playbackManager ignores a stop while it changes the stream (onPlaybackStopped
            // returns on isChangingStream) and keeps this player as current. It takes this resolve
            // as a start, so a stop follows; a handled stop has already removed the player.
            if (!self._active) {
                self._deferStopReport();
            }
            return Promise.resolve();
        }
        // The player's own restart play looks like a retry; a live restart is never one.
        if (!restart && self._takeCancelledRetry(o)) {
            return Promise.resolve();
        }
        self._clearRetryGap();
        // A play after a startup failure is playbackManager's transcode retry or a new item.
        var failed = self._fallback;
        var retry = !!failed && !!o.item && failed.item.Id === o.item.Id;
        self._retries = retry ? self._retries + 1 : 0;
        if (!retry) {
            self._lastError = null;
        }
        self._fallback = null;
        // Same rule as the HTML player (htmlVideoPlayer/plugin.js play): only an explicit false keeps it.
        if (o.resetSubtitleOffset !== false) {
            self._subtitleOffset = 0;
            self._showSubtitleOffset = false;
            self._subtitleIndex = -1;
        }
        if (!isAvailable()) {
            ns.avplayDisplay.unblock();
            if (self._loading) {
                self._loading.hide();
            }
            return Promise.reject(namedError('NotSupportedError', 'webapis.avplay is unavailable'));
        }
        // playbackManager retries a failed start with stream copy turned off. After a transcode
        // timed out, that asks the server for the same transcode and waits again (three FFmpeg
        // runs for one Play on a UE48JU6050), so the retry fails at once and keeps the fallback.
        if (retry && failed.playMethod === 'Transcode' && failed.kind === 'TimeoutError' && videoReencoded(failed.url)) {
            self._fallback = failed;
            ns.log.warn(TAG, 'retry skipped: the same transcode timed out', { retries: self._retries });
            diag().error('retry skipped', { reason: 'transcode timed out', retries: self._retries });
            ns.avplayDisplay.unblock();
            if (self._loading) {
                self._loading.hide();
            }
            return Promise.reject(namedError('TimeoutError', 'the transcode of this item timed out'));
        }
        var s = getSession();
        var gen = ++token;
        // playbackManager's transcode retry (changeStream) shows no indicator, and the failed
        // attempt hid its own; _firstFrame and _failStartup hide this one.
        if (retry && o.fullscreen && this._loading) {
            this._loading.show();
        }

        if (current) {
            var superseded = !!current._startup;
            current._settleStartup();
            current._unbindLeave();
            // playbackManager hides its indicator when the superseded play() resolves, after it
            // showed it for this item; show it again once that handler has run.
            if (superseded && o.fullscreen && self._loading) {
                window.setTimeout(function () {
                    var st = self._startup;
                    if (st && st.gen === gen && gen === token) {
                        self._loading.show();
                    }
                }, 0);
            }
        }
        self._clearTimers();
        self._reset(o, gen);
        self._fromRestart = !!restart;
        // A pause made during a restart belongs to that stream only.
        if (!restart) {
            self._pausePending = false;
        }
        self._active = true;
        current = self;
        self._bindVisibility();
        self._bindLeave(gen);
        syncDebug();
        ns.log.info(TAG, 'play', { url: ns.log.redactUrl(o.url), playMethod: o.playMethod, generation: gen });
        lastUrl = o.url || null;
        self._setPhase('opening', {
            url: ns.log.redactUrl(o.url),
            playMethod: o.playMethod,
            retry: self._retries,
            generation: gen
        });
        function phase(name, data) {
            if (gen === token) {
                self._setPhase(name, data);
            }
        }

        return new Promise(function (resolve, reject) {
            self._startup = { gen: gen, resolve: resolve, reject: reject, timer: null, limit: null };
            var rect = null;
            var opened = s.open(o.url, self._listener(gen));
            // Queued after open, so the session's state guard sees IDLE when the rect is set.
            try {
                ns.avplayDisplay.activate(function (x, y, w, h) {
                    rect = s.setDisplayRect(x, y, w, h);
                    return rect;
                });
            } catch (e) {
                ns.avplayDisplay.deactivate();
                opened.then(null, function () {});
                if (rect) {
                    rect.then(null, function () {});
                }
                self._failStartup(gen, e);
                return;
            }
            // Blocked only once nothing before the startup chain can throw. A fullscreen start ends
            // in _reveal, a failure, a leave or a teardown; each unblocks.
            if (!o.fullscreen) {
                ns.avplayDisplay.unblock();
            }
            if (o.fullscreen) {
                self._block();
            }
            Promise.all([opened, rect]).then(function () {
                phase('preparing');
                return s.prepare();
            }).then(function () {
                if (gen === token) {
                    self._prepared = true;
                }
                var ms = startSeekMs(o);
                if (ms <= 0) {
                    return undefined;
                }
                phase('start seek', { ms: ms });
                return self._seek(gen, ms);
            }).then(function () {
                phase('play called');
                return s.play();
            }).then(function () {
                self._armFirstFrame(gen);
            }).then(null, function (err) {
                self._failStartup(gen, err);
            });
        });
    };

    AvplayPlayer.prototype._armFirstFrame = function (gen) {
        var self = this;
        var st = self._startup;
        if (!st || st.gen !== gen) {
            return;
        }
        self._playIssued = true;
        self._setPhase('waiting for first frame');
        self._rearmFirstFrame(gen);
        st.limit = window.setTimeout(function () {
            ns.log.warn(TAG, 'no playback time after play', { ms: FIRST_FRAME_LIMIT_MS, idle: false });
            self._failStartup(gen, namedError('TimeoutError', 'playback did not start in time'));
        }, FIRST_FRAME_LIMIT_MS);
        self._startPoll(gen);
    };

    // Called at play() and on every buffering callback until the first frame.
    AvplayPlayer.prototype._rearmFirstFrame = function (gen) {
        var self = this;
        var st = self._startup;
        if (!st || st.gen !== gen || !self._playIssued) {
            return;
        }
        window.clearTimeout(st.timer);
        st.timer = window.setTimeout(function () {
            ns.log.warn(TAG, 'no playback time after play', { ms: FIRST_FRAME_TIMEOUT_MS, idle: true });
            self._failStartup(gen, namedError('TimeoutError', 'no playback time after play'));
        }, FIRST_FRAME_TIMEOUT_MS);
    };

    AvplayPlayer.prototype._startPoll = function (gen) {
        var self = this;
        window.clearTimeout(self._pollTimer);
        self._pollLast = null;
        self._pollRises = 0;
        function tick() {
            self._pollTimer = null;
            if (gen !== token || !self._active) {
                return;
            }
            self._poll(gen);
            self._checkVideoPage(gen);
            if (gen === token && self._active) {
                self._pollTimer = window.setTimeout(tick, POLL_INTERVAL_MS);
            }
        }
        self._pollTimer = window.setTimeout(tick, POLL_INTERVAL_MS);
    };

    // Only a native time that keeps rising counts; a PLAYING state alone or a single new reading
    // does not, so a stalled decoder is never reported as playing.
    AvplayPlayer.prototype._poll = function (gen) {
        var api = nativeApi();
        if (!api || typeof api.getCurrentTime !== 'function' || !session || this._seeking || this._suspended) {
            return;
        }
        this._silentPolls++;
        if (session.state() !== 'PLAYING' || this._paused) {
            this._pollRises = 0;
            this._pollStalls = 0;
            this._timeAdvancing = false;
            return;
        }
        var t;
        try {
            t = api.getCurrentTime();
        } catch (e) {
            return;
        }
        if (typeof t !== 'number' || t < 0) {
            return;
        }
        var prev = this._pollLast;
        this._pollLast = t;
        // A creep of a few ms between polls, as a pre-roll might show, is not playback.
        var rising = prev !== null && t - prev >= MIN_RISE_MS;
        this._timeAdvancing = rising;
        if (this._startup) {
            // While the device reports buffering the time may move without a picture.
            this._pollRises = rising && !this._buffering ? this._pollRises + 1 : 0;
            if (this._pollRises >= POLL_RISES) {
                ns.log.info(TAG, 'first frame detected by polling', { position: t, generation: gen });
                diag().mark('native time advancing without callback', { position: t });
                this._lastTime = t;
                this._startedByPoll = true;
                this._firstFrame(gen);
            }
            return;
        }
        this._checkReveal(gen, t);
        if (this._silentPolls >= SILENT_POLLS && rising) {
            this._lastTime = t;
            this._timeupdate();
        }
        this._watchStall(rising);
    };

    // A start detected by polling has no callback to report a later stall, so a frozen time
    // while playing and not buffering raises an error once, as a native error would.
    AvplayPlayer.prototype._watchStall = function (rising) {
        if (!this._startedByPoll || this._errorFired || this._restarting) {
            return;
        }
        this._pollStalls = rising || this._buffering ? 0 : this._pollStalls + 1;
        if (this._pollStalls < STALL_POLLS) {
            return;
        }
        if (this._restartAfterFailure('stalled')) {
            this._pollStalls = 0;
            return;
        }
        ns.log.warn(TAG, 'playback time stalled', { ms: STALL_POLLS * POLL_INTERVAL_MS });
        diag().error('playback time stalled', { ms: STALL_POLLS * POLL_INTERVAL_MS, position: this._pollLast });
        this._lastError = 'MEDIA_DECODE_ERROR';
        this._errorFired = true;
        this._trigger('error', [{ type: 'MEDIA_DECODE_ERROR' }]);
        this._closeAfterError();
    };

    // playbackManager's retry after an error can die without a stop (its changeStream has no
    // catch), which would keep AVPlay, the object and the poll alive until Back. The player stays
    // active, so a later stop() or destroy() runs its normal path on the closed session.
    AvplayPlayer.prototype._closeAfterError = function () {
        var self = this;
        var gen = self._token;
        window.clearTimeout(self._pollTimer);
        self._pollTimer = null;
        self._cancelCoalescedSeek();
        // Never from inside a native callback.
        window.setTimeout(function () {
            if (gen !== token || gen !== self._token || !self._active) {
                return;
            }
            window.clearTimeout(self._pollTimer);
            self._pollTimer = null;
            // A closed AVPlay shows no picture, so no pending reveal may mark one.
            self._endPageWait();
            window.clearTimeout(self._revealTimer);
            self._revealTimer = null;
            // A closed AVPlay has nothing to restore or resume when the page shows again.
            self._closedAfterError = true;
            self._suspended = false;
            self._suspendJob = null;
            self._resumeOnShow = false;
            self._captureTime();
            var closed = getSession().close();
            // A restart may have closed AVPlay already; only a native close is marked.
            closed.then(function (didClose) {
                if (didClose) {
                    ns.log.info(TAG, 'closed after error', { generation: gen });
                    diag().mark('closed after error', { generation: gen, position: self._lastTime + self._offsetMs });
                }
            }, ignore);
            ns.avplayDisplay.deactivate(closed);
        }, 0);
    };

    AvplayPlayer.prototype._failStartup = function (gen, err) {
        var st = this._startup;
        if (!st || st.gen !== gen) {
            return;
        }
        if (isAbort(err) || gen !== token) {
            this._settleStartup();
            return;
        }
        this._startup = null;
        window.clearTimeout(st.timer);
        window.clearTimeout(st.limit);
        var failure = startupError(err);
        ns.log.warn(TAG, 'startup failed', { error: failure && failure.name, generation: gen });
        var kind = failure && (failure.type || failure.name);
        this._lastError = kind ? String(kind) : 'UnknownError';
        // Recorded before close, so the native state at the failure stays readable.
        this._phase = 'failed';
        diag().error('startup failed', {
            error: failure && failure.name,
            message: failure && failure.message,
            phase: 'failed',
            nativeState: session ? session.state() : 'NONE',
            prepared: this._prepared,
            playCalled: this._playIssued,
            lastCallback: this._lastCallback,
            bufferingPercent: this._bufferPercent,
            retries: this._retries,
            generation: gen
        });
        var item = this._options.item;
        // Not marked failed yet: playbackManager may still retry this item with a transcode here.
        if (item) {
            // Startup never got past the start seek, so this is the last known position.
            this._fallback = {
                item: item,
                ticks: this._options.playerStartPositionTicks || 0,
                playMethod: this._options.playMethod,
                kind: failure && failure.name,
                url: this._options.url
            };
        }
        this._active = false;
        token++;
        this._clearTimers();
        this._unbindVisibility();
        this._unbindLeave();
        this._destroySubtitles();
        var closed = getSession().close();
        closed.then(null, ignore);
        ns.avplayDisplay.deactivate(closed);
        // playbackManager may retry the item after a server round trip; until then input stays
        // blocked and its spinner stays up (it hides it only when play() resolves).
        if (this._fallback && this._options.fullscreen) {
            this._startRetryGap();
            st.reject(failure);
            return;
        }
        // HTML5's play() resolves and reports errors later, so without this the spinner stays.
        if (this._loading) {
            this._loading.hide();
        }
        st.reject(failure);
    };

    AvplayPlayer.prototype._startRetryGap = function () {
        var self = this;
        self._block();
        self._retryGap = true;
        window.clearTimeout(self._retryGapTimer);
        self._retryGapTimer = window.setTimeout(function () {
            self._retryGapTimer = null;
            ns.log.warn(TAG, 'no retry arrived', { generation: token });
            diag().mark('retry gap ended', { reason: 'timeout' });
            self._endRetryGap();
        }, RETRY_GAP_MS);
    };

    // A new play takes the gap over, with its own blocker and spinner handling.
    AvplayPlayer.prototype._clearRetryGap = function () {
        this._retryGap = false;
        window.clearTimeout(this._retryGapTimer);
        this._retryGapTimer = null;
    };

    AvplayPlayer.prototype._endRetryGap = function () {
        if (!this._retryGap) {
            return;
        }
        this._clearRetryGap();
        ns.avplayDisplay.unblock();
        if (this._loading) {
            this._loading.hide();
        }
    };

    // changeStream plays the retry even after the user stopped; only it sets resetSubtitleOffset
    // false (playbackmanager.js:1766). A user play in between leaves the mark, so the late retry
    // cannot replace that play; the mark lasts as long as the retry gap could.
    AvplayPlayer.prototype._takeCancelledRetry = function (o) {
        var self = this;
        var mark = self._cancelledRetry;
        if (!mark) {
            return false;
        }
        if (now() > mark.until) {
            self._cancelledRetry = null;
            return false;
        }
        if (!o.item || o.item.Id !== mark.id || o.resetSubtitleOffset !== false) {
            return false;
        }
        self._cancelledRetry = null;
        ns.log.info(TAG, 'retry cancelled', { generation: token });
        diag().mark('retry cancelled');
        // Resolved, so playbackManager marks it started; a stop then ends its handling.
        self._deferStopReport();
        return true;
    };

    // Only while this player is idle and playbackManager still holds it: a handled stop removes
    // the player, and a user playback on it makes it active.
    AvplayPlayer.prototype._deferStopReport = function () {
        var self = this;
        window.setTimeout(function () {
            var pm = self._playbackManager;
            if (self._active || !pm || typeof pm.getCurrentPlayer !== 'function' || pm.getCurrentPlayer() !== self) {
                return;
            }
            // A new item's onPlaybackChanging clears the item but keeps this player current;
            // pm.stop keeps it.
            if (typeof pm.currentItem !== 'function' || !pm.currentItem(self)) {
                return;
            }
            self._trigger('stopped', [{ src: null }]);
        }, 0);
    };

    AvplayPlayer.prototype._firstFrame = function (gen) {
        var st = this._startup;
        this._startup = null;
        window.clearTimeout(st.timer);
        window.clearTimeout(st.limit);
        this._setPhase('playing', { position: this._lastTime });
        if (this._loading) {
            this._loading.hide();
        }
        // showVideoOsd hides the current page, which must not count as the user leaving it.
        this._unbindLeave();
        // The poll already saw time rise while not buffering, which is the reveal condition.
        if (this._startedByPoll) {
            this._reveal(gen, 'poll');
        }
        // A picture already waiting for the video page has the page backstop instead.
        if (!this._revealed && !this._pageWait) {
            this._revealBase = this._lastTime;
            this._armRevealBackstop(gen);
        }
        if (!this._playingFired) {
            this._playingFired = true;
            this._trigger('playing');
        }
        if (this._options.fullscreen && this._appRouter) {
            var self = this;
            Promise.resolve(this._appRouter.showVideoOsd()).then(null, function (e) {
                ns.log.warn(TAG, 'showVideoOsd failed', { error: e && e.name, generation: gen });
                self._videoOsdFailed(gen);
            });
        }
        st.resolve();
        this._selectDefaultSubtitle();
        this._applyDefaultAudio(gen);
        // A pause made while the stream restarted applies to the new stream.
        if (this._pausePending) {
            this._pausePending = false;
            this.pause();
        }
        // Visibility changes are ignored during startup, so a hide that happened then applies now.
        if (window.document && window.document.hidden) {
            this._hidden();
        }
    };

    AvplayPlayer.prototype._armRevealBackstop = function (gen) {
        var self = this;
        window.clearTimeout(self._revealTimer);
        self._revealTimer = window.setTimeout(function () {
            self._revealTimer = null;
            self._reveal(gen, 'backstop');
        }, REVEAL_BACKSTOP_MS);
    };

    // Native time after the first frame; a rise while not buffering means a picture is up.
    AvplayPlayer.prototype._checkReveal = function (gen, ms) {
        if (this._revealed || this._startup || !this._playingFired || typeof ms !== 'number') {
            return;
        }
        // A reading below the base means the first one was stale; rises count from the lower one.
        if (this._revealBase === null || ms < this._revealBase) {
            this._revealBase = ms;
            return;
        }
        var rise = ms - this._revealBase;
        if (rise >= BUFFERING_RISE_MS || (!this._buffering && rise >= MIN_RISE_MS)) {
            this._reveal(gen, 'time rising');
        }
    };

    // Once per generation; a torn-down or superseded generation never reveals. After showVideoOsd
    // the details page stays up for seconds, so the picture waits until the video page shows.
    AvplayPlayer.prototype._reveal = function (gen, reason, pageReady) {
        if (this._revealed || gen !== token || gen !== this._token || !this._active) {
            return;
        }
        if (!pageReady && !this._noVideoPage && this._options.fullscreen && this._appRouter && !videoPageShown()) {
            this._waitForVideoPage(gen, reason);
            return;
        }
        this._endPageWait();
        this._revealed = true;
        window.clearTimeout(this._revealTimer);
        this._revealTimer = null;
        diag().mark('picture shown', { reason: reason, position: this._lastTime });
        ns.avplayDisplay.reveal();
        ns.avplayDisplay.unblock();
    };

    // The picture is confirmed, so the 10 s picture backstop gives way to the page backstop.
    // viewshow can fire before the old page hides, so the poll ticks check again.
    AvplayPlayer.prototype._waitForVideoPage = function (gen, reason) {
        if (this._pageWait) {
            return;
        }
        var self = this;
        var doc = window.document;
        window.clearTimeout(self._revealTimer);
        self._revealTimer = null;
        function onShow() {
            self._checkVideoPage(gen);
        }
        var wait = { gen: gen, reason: reason, timer: 0, onShow: onShow };
        wait.timer = window.setTimeout(function () {
            ns.log.info(TAG, 'video page not shown in time', { ms: REVEAL_PAGE_WAIT_MS, generation: gen });
            self._reveal(gen, reason + ', page wait timed out', true);
        }, REVEAL_PAGE_WAIT_MS);
        if (doc && typeof doc.addEventListener === 'function') {
            doc.addEventListener('viewshow', onShow, true);
        }
        self._pageWait = wait;
        diag().mark('picture waits for video page', { reason: reason, position: self._lastTime });
    };

    AvplayPlayer.prototype._checkVideoPage = function (gen) {
        var wait = this._pageWait;
        if (!wait || wait.gen !== gen || !videoPageShown()) {
            return;
        }
        this._reveal(gen, wait.reason, true);
    };

    // No video page is coming, so a picture confirmed now or later shows at once.
    AvplayPlayer.prototype._videoOsdFailed = function (gen) {
        if (gen !== token || gen !== this._token) {
            return;
        }
        this._noVideoPage = true;
        var wait = this._pageWait;
        if (wait && wait.gen === gen) {
            this._reveal(gen, wait.reason + ', showVideoOsd failed', true);
        }
    };

    // A hide drops the page wait and the picture backstop; visible picks the reveal up again.
    AvplayPlayer.prototype._pauseReveal = function () {
        var wait = this._pageWait;
        if (wait) {
            this._revealOnShow = wait.reason;
        }
        this._endPageWait();
        window.clearTimeout(this._revealTimer);
        this._revealTimer = null;
    };

    // A picture confirmed before the hide re-enters the gate with a fresh page wait; otherwise
    // the picture backstop starts over, as at the first frame.
    AvplayPlayer.prototype._resumeReveal = function (gen) {
        var reason = this._revealOnShow;
        this._revealOnShow = null;
        if (this._revealed || this._startup || !this._playingFired || !this._active) {
            return;
        }
        if (reason) {
            this._reveal(gen, reason);
            return;
        }
        this._armRevealBackstop(gen);
    };

    AvplayPlayer.prototype._endPageWait = function () {
        var wait = this._pageWait;
        this._pageWait = null;
        if (!wait) {
            return;
        }
        window.clearTimeout(wait.timer);
        var doc = window.document;
        if (doc && typeof doc.removeEventListener === 'function') {
            doc.removeEventListener('viewshow', wait.onShow, true);
        }
    };

    // play(), the retry gap and _restartAt all block for the current options, so the poster is the
    // backdrop playbackManager passed with this play (the HTML5 player shows it as video.poster).
    AvplayPlayer.prototype._block = function () {
        var self = this;
        ns.avplayDisplay.block(function (kind) {
            self._blockedKey(kind);
        }, (self._options || {}).backdropUrl);
    };

    // Back and Exit are the only keys the blocker lets through, and both end the playback.
    AvplayPlayer.prototype._blockedKey = function (kind) {
        if (kind === 'exit') {
            this._exitFromKey();
            return;
        }
        this._backFromKey();
    };

    AvplayPlayer.prototype._backFromKey = function () {
        var st = this._startup;
        if (st && st.gen === token) {
            this._leftDuringStartup(st.gen);
            return;
        }
        // After the first frame, in a restart gap or in a retry gap there is no startup to abandon.
        // A pending reveal must not turn the page transparent while playbackManager's stop runs.
        this._endPageWait();
        window.clearTimeout(this._revealTimer);
        this._revealTimer = null;
        var inRetryGap = this._retryGap;
        ns.log.info(TAG, 'back while blocked', { generation: this._token, retryGap: inRetryGap });
        diag().mark('back while blocked', { generation: this._token, retryGap: inRetryGap });
        this._endRetryGap();
        ns.avplayDisplay.unblock();
        this._cancelRestart();
        if (inRetryGap) {
            // No HTML5 replay and no late transcode retry after the user stopped.
            this._fallback = null;
            var item = this._options.item;
            this._cancelledRetry = item && item.Id ? { id: item.Id, until: now() + RETRY_GAP_MS } : null;
        }
        if (!this._active && !inRetryGap) {
            return;
        }
        var pm = this._playbackManager;
        if (pm && typeof pm.stop === 'function') {
            pm.stop(this);
            return;
        }
        this.stop();
    };

    // Stops like Back, so a failed exit still leaves no spinner and a reported stop.
    AvplayPlayer.prototype._exitFromKey = function () {
        ns.log.info(TAG, 'exit while blocked', { generation: this._token });
        diag().mark('exit while blocked', { generation: this._token });
        this._backFromKey();
        // After the native close, and after the stop _leftDuringStartup defers by one tick, so
        // the stop report goes out before the application ends.
        function later() {
            window.setTimeout(exitApplication, 0);
        }
        getSession().close().then(later, later);
    };

    AvplayPlayer.prototype._timeupdate = function () {
        var self = this;
        if (self._timeGate) {
            return;
        }
        if (!sliderKeyDragging()) {
            self._trigger('timeupdate');
        }
        self._drawSubtitles();
        self._timeGate = window.setTimeout(function () {
            self._timeGate = null;
        }, TIMEUPDATE_INTERVAL_MS);
    };

    AvplayPlayer.prototype._listener = function (gen) {
        var self = this;
        function live() {
            return gen === token;
        }
        // Buffering during startup shows the stream is arriving, so the idle timers restart.
        function active() {
            if (!self._startup) {
                return;
            }
            if (self._playIssued) {
                self._rearmFirstFrame(gen);
                return;
            }
            getSession().extendPrepare();
        }
        function seen(name) {
            self._lastCallback = name;
            diag().mark(name);
            active();
        }
        return {
            oncurrentplaytime: function (ms) {
                if (!live()) {
                    return;
                }
                if (self._lastCallback !== 'oncurrentplaytime' && self._startup) {
                    diag().mark('oncurrentplaytime', { position: ms });
                }
                self._lastCallback = 'oncurrentplaytime';
                self._silentPolls = 0;
                if (typeof ms === 'number' && !self._seeking) {
                    self._lastTime = ms;
                }
                if (self._playIssued && self._startup) {
                    self._firstFrame(gen);
                }
                if (!self._seeking) {
                    self._checkReveal(gen, ms);
                }
                self._timeupdate();
            },
            onbufferingstart: function () {
                if (live()) {
                    seen('onbufferingstart');
                    self._buffering = true;
                    self._trigger('waiting');
                }
            },
            onbufferingprogress: function (percent) {
                if (!live()) {
                    return;
                }
                var step = Math.floor(Number(percent) / 25);
                var before = self._bufferPercent === null ? -1 : Math.floor(self._bufferPercent / 25);
                self._bufferPercent = Number(percent);
                self._lastCallback = 'onbufferingprogress';
                active();
                // Shown only while a startup or restart blocker is up; display ignores it otherwise.
                ns.avplayDisplay.setProgress(self._bufferPercent);
                // Every quarter, so a slow buffer leaves a trail without one line per percent.
                if (step !== before) {
                    diag().mark('buffering progress', { percent: self._bufferPercent });
                }
            },
            onbufferingcomplete: function () {
                if (live()) {
                    seen('onbufferingcomplete');
                    self._bufferPercent = 100;
                    self._buffering = false;
                    self._trigger('canplay');
                    // After the first frame only: before it there is no picture to show.
                    if (self._playingFired && !self._startup) {
                        self._reveal(gen, 'buffering complete');
                    }
                }
            },
            onevent: function (type, data) {
                if (live()) {
                    self._lastCallback = 'onevent';
                    diag().mark('native event', { type: String(type), data: data === undefined ? undefined : String(data) });
                }
            },
            onstreamcompleted: function () {
                if (live()) {
                    self._lastCallback = 'onstreamcompleted';
                    diag().mark('onstreamcompleted');
                    if (self._restarting) {
                        return;
                    }
                    self._updatePosition();
                    if (!self._mayRestart() || !self._endedEarly()) {
                        self.stop();
                        return;
                    }
                    // A cut the restart window refuses is a failure, not an end: stop would save
                    // the resume point at the cut and start the next item.
                    if (!self._restartAfterFailure('stream ended early') && !self._errorFired) {
                        self._errorFired = true;
                        self._lastError = 'NETWORK_ERROR';
                        diag().error('stream ended early', { position: self._lastTime });
                        self._trigger('error', [{ type: 'NETWORK_ERROR' }]);
                        self._closeAfterError();
                    }
                }
            },
            onerror: function (code) {
                if (!live()) {
                    return;
                }
                var type = errorType(code);
                ns.log.error(TAG, 'native error', { code: String(code), type: type, generation: gen });
                self._lastCallback = 'onerror';
                diag().error('native error', { code: String(code), type: type, phase: self._phase });
                self._lastError = type;
                if (self._startup) {
                    self._failStartup(gen, codeError(code));
                    return;
                }
                // playbackManager stops or restarts playback on the first error; more would repeat that.
                if (self._errorFired || self._restarting) {
                    return;
                }
                // A progressive stream dropped by the server resumes at the same position.
                if (self._restartAfterFailure('native error')) {
                    return;
                }
                self._errorFired = true;
                self._trigger('error', [{ type: type }]);
                self._closeAfterError();
            }
        };
    };

    AvplayPlayer.prototype._commandFailed = function (name, err) {
        if (isAbort(err)) {
            return;
        }
        ns.log.warn(TAG, name + ' failed', { error: err && err.name });
        diag().error(name + ' failed', { error: err && err.name });
    };

    // Cue times are absolute, as are the positions playbackManager reports (raw time plus offset).
    // A seek in flight draws its target, so neither a stale playtime nor a pause keeps the old cue up.
    AvplayPlayer.prototype._drawSubtitles = function () {
        if (!this._overlay) {
            return;
        }
        var ms = this._seeking ? this._seekTarget : this._lastTime;
        this._overlay.update(ns.time.msToTicks(ms + this._offsetMs));
    };

    AvplayPlayer.prototype._seek = function (gen, ms) {
        var self = this;
        self._seeking++;
        self._seekTarget = ms;
        self._drawSubtitles();
        return getSession().seek(ms).then(function () {
            if (gen === token) {
                self._seeking--;
                self._lastTime = ms;
                // A seek jump is no rise; measure from the target.
                self._revealBase = ms;
                self._drawSubtitles();
            }
        }, function (err) {
            if (gen === token) {
                self._seeking--;
            }
            throw err;
        });
    };

    // playbackManager adds transcodingOffsetTicks to the getter itself (playbackmanager.js:2277-2281)
    // and passes absolute positions to the setter, so only the setter removes the offset.
    AvplayPlayer.prototype.currentTime = function (val) {
        var self = this;
        if (val !== undefined && val !== null) {
            if (!self._active || self._startup) {
                ns.log.debug(TAG, 'seek ignored before the first frame');
                return undefined;
            }
            // An explicit position (the OSD slider) replaces arrow presses not sent yet.
            self._cancelCoalescedSeek();
            var gen = self._token;
            self._seek(gen, Math.max(0, Number(val) - self._offsetMs)).then(null, function (err) {
                self._commandFailed('seek', err);
            });
            return undefined;
        }
        // After stop the last position stays readable: playbackManager reports it from its
        // stopped handler, as HTML5 keeps its own (htmlVideoPlayer/plugin.js:1985).
        if (!self._active) {
            return self._lastTime;
        }
        // Repeated arrow presses add up from the target, in the OSD and in _seekBy.
        if (self._seekPendingMs !== null) {
            return self._seekPendingMs - self._offsetMs;
        }
        // The reference allows no other AVPlay call until a seek calls back.
        if (self._seeking) {
            return self._seekTarget;
        }
        self._readNativeTime();
        return self._lastTime;
    };

    AvplayPlayer.prototype.duration = function () {
        if (!this._active) {
            return null;
        }
        if (this._seeking) {
            return this._duration;
        }
        var api = nativeApi();
        if (!api || typeof api.getDuration !== 'function' || !inTimeState()) {
            return this._duration;
        }
        try {
            var d = api.getDuration();
            if (typeof d === 'number' && d > 0) {
                this._duration = d;
            }
        } catch (e) {
            ns.log.warn(TAG, 'getDuration failed', { error: e && e.name });
        }
        return this._duration;
    };

    AvplayPlayer.prototype.pause = function () {
        var self = this;
        var gen = self._token;
        if (!self._active || self._wantPaused || self._pausePending) {
            return;
        }
        // The old stream is gone and the new one has not started, so the pause waits for it.
        if (self._restarting || (self._startup && self._fromRestart)) {
            self._pausePending = true;
            self._trigger('pause');
            return;
        }
        // Before the first frame the native player is not PLAYING, so the state guard would refuse it.
        if (self._startup) {
            ns.log.debug(TAG, 'pause ignored before the first frame');
            return;
        }
        self._wantPaused = true;
        getSession().pause().then(function () {
            // A restart took over this pause (see _restartAfterFailure).
            if (gen !== token || self._paused || self._restarting) {
                return;
            }
            self._paused = true;
            self._pausedAt = now();
            self._trigger('pause');
            // A paused frame after the first frame is a picture.
            self._reveal(gen, 'paused');
        }, function (err) {
            if (gen === token) {
                self._wantPaused = false;
            }
            self._commandFailed('pause', err);
        });
    };

    AvplayPlayer.prototype.unpause = function () {
        var self = this;
        var gen = self._token;
        if (!self._active) {
            return;
        }
        if (self._pausePending) {
            self._pausePending = false;
            self._trigger('unpause');
            return;
        }
        if (!self._wantPaused) {
            return;
        }
        self._wantPaused = false;
        var failed = self._restartOnResume;
        if (failed || (self._paused && self._canRestart() && now() - self._pausedAt >= RESUME_RESTART_MS)) {
            self._restartOnResume = false;
            // A long pause is not the stream's fault, so only a failure counts toward the 60 s window.
            if (failed) {
                self._lastRestart = { itemId: (self._options.item || {}).Id, at: now() };
            }
            if (self._paused) {
                self._paused = false;
                self._trigger('unpause');
            }
            self._restartAt(failed ? 'failure while paused' : 'resume after pause');
            return;
        }
        getSession().play().then(function () {
            if (gen !== token || !self._paused) {
                return;
            }
            self._paused = false;
            self._trigger('unpause');
        }, function (err) {
            if (gen === token) {
                self._wantPaused = true;
            }
            self._commandFailed('unpause', err);
        });
    };

    AvplayPlayer.prototype.paused = function () {
        return this._paused || this._pausePending;
    };

    // The reference allows no other AVPlay call until a seek calls back, so a seek in flight
    // leaves its target as the last position.
    AvplayPlayer.prototype._captureTime = function () {
        if (this._seeking) {
            this._lastTime = this._seekTarget;
            return;
        }
        this._readNativeTime();
    };

    AvplayPlayer.prototype._teardown = function () {
        this._captureTime();
        if (this._restarting && this._loading) {
            this._loading.hide();
        }
        this._restarting = false;
        this._active = false;
        token++;
        this._clearTimers();
        this._settleStartup();
        this._unbindVisibility();
        this._unbindLeave();
        this._destroySubtitles();
        var closed = getSession().close();
        ns.avplayDisplay.deactivate(closed);
        syncDebug();
        return closed;
    };

    // stopped fires synchronously, like the HTML5 player, so playbackManager can start the next
    // item at once; that item's open queues behind this close.
    AvplayPlayer.prototype.stop = function () {
        // playbackManager stops the player when the user starts something else
        // (playbackmanager.js:3614); its give-up path after a failure never does.
        this._fallback = null;
        this._cancelRestart();
        // Inactive after a startup failure, yet the retry gap may still block input.
        this._endRetryGap();
        ns.avplayDisplay.unblock();
        if (!this._active) {
            return Promise.resolve();
        }
        var gen = this._token;
        // playbackManager ignores a stopped while changeStream's play() is pending
        // (playbackmanager.js onPlaybackStopped, isChangingStream) and keeps this player current.
        var changingStream = !!this._startup && (this._fromRestart || this._options.resetSubtitleOffset === false);
        var closed = this._teardown();
        ns.log.info(TAG, 'stopped', { generation: gen });
        this._phase = 'stopped';
        diag().mark('stopped', { position: this._lastTime + this._offsetMs, generation: gen });
        this._trigger('stopped', [{ src: null }]);
        if (changingStream) {
            this._deferStopReport();
        }
        return closed;
    };

    // No stopped here: playbackManager calls destroy after its own stopped handling
    // (playbackmanager.js:3586-3588), and HTML5's destroy fires none either.
    AvplayPlayer.prototype.destroy = function () {
        // A retry would have called play(), so a destroy after a startup failure means
        // playbackManager gave up on the item (playbackmanager.js:3528, destroyPlayer).
        var fallback = this._fallback;
        this._fallback = null;
        // No slider element outlives the playback.
        sliderStep = null;
        this._cancelRestart();
        // Inactive after a startup failure, yet the retry gap may still block input.
        this._endRetryGap();
        ns.avplayDisplay.unblock();
        resetPageTransparency();
        if (fallback) {
            this._scheduleFallback(fallback);
        }
        if (!this._active) {
            return Promise.resolve();
        }
        ns.log.info(TAG, 'destroyed', { generation: this._token });
        return this._teardown();
    };

    AvplayPlayer.prototype._scheduleFallback = function (failure) {
        var pm = this._playbackManager;
        var toast = this._toast;
        // Checked first, so an unusable playbackManager does not use up the item's one switch.
        if (!pm || typeof pm.play !== 'function') {
            return;
        }
        // Null with fallback off, so the manual engine choice stays in force (spec 4.2).
        var target = ns.engine.fallbackTarget('avplay', failure.item.Id);
        if (!target) {
            diag().mark('no fallback', { reason: 'fallback off, used, or no other engine' });
            return;
        }
        // Before the replay, so playbackManager's player pick already skips AVPlay for this item.
        ns.engine.markFailed('avplay', failure.item.Id);
        ns.log.info(TAG, 'falling back', { target: target });
        fallbacks++;
        diag().error('falling back', { target: target, reason: this._lastError });
        // playbackManager is still inside its stop handling; replaying now would race it.
        window.setTimeout(function () {
            if (typeof toast === 'function') {
                toast(FALLBACK_TOAST);
            }
            Promise.resolve(pm.play({
                items: [failure.item],
                startPositionTicks: failure.ticks
            })).then(null, function (e) {
                ns.log.warn(TAG, 'fallback play failed', { error: e && e.name });
            });
        }, 0);
    };

    AvplayPlayer.prototype.setVolume = function (value) {
        var v = Number(value);
        if (isNaN(v)) {
            return;
        }
        this._volume = Math.min(100, Math.max(0, v));
    };

    // AVPlay follows the TV volume, so these values are only remembered for the OSD.
    AvplayPlayer.prototype.getVolume = function () {
        return this._volume;
    };

    AvplayPlayer.prototype.setMute = function (mute) {
        this._muted = !!mute;
    };

    AvplayPlayer.prototype.isMuted = function () {
        return this._muted;
    };

    // A progressive transcode starts at the offset and cannot seek in the stream, so
    // playbackmanager canPlayerSeek must restart it server-side, as it does for HTML5.
    AvplayPlayer.prototype.seekable = function () {
        if (this._options.playMethod !== 'Transcode') {
            return true;
        }
        var path = String(this._options.url || '').split('?')[0];
        return path.toLowerCase().indexOf('.m3u8') >= 0;
    };

    // playbackManager's seek restarts a non-seekable stream server-side (changeStream).
    AvplayPlayer.prototype._canRestart = function () {
        var pm = this._playbackManager;
        return !this.seekable() && !!pm && typeof pm.seek === 'function';
    };

    // A failed or ended stream can read 0, so the position never goes back below the last one known.
    AvplayPlayer.prototype._updatePosition = function () {
        var known = this._lastTime;
        this._captureTime();
        this._lastTime = Math.max(known, this._lastTime);
    };

    // The target is absolute, as playbackManager's seek expects. Without absMs the stream
    // restarts where it stopped; a user seek passes its own target, which may lie behind it.
    AvplayPlayer.prototype._restartAt = function (reason, absMs) {
        var self = this;
        var gen = self._token;
        // Any restart replaces arrow presses not sent yet.
        self._cancelCoalescedSeek();
        // The new stream confirms its own picture; this one's page wait, also one a hide put
        // aside, must not unblock it.
        self._endPageWait();
        self._revealOnShow = null;
        var toTarget = typeof absMs === 'number';
        if (!toTarget) {
            self._updatePosition();
        }
        // Until the new stream plays, the OSD and a stop report the target.
        if (toTarget) {
            self._lastTime = absMs - self._offsetMs;
        }
        var ticks = ns.time.msToTicks(self._lastTime + self._offsetMs);
        ns.log.info(TAG, 'stream restart', { reason: reason, position: ns.time.ticksToMs(ticks), generation: gen });
        diag().mark('stream restart', { reason: reason, position: ns.time.ticksToMs(ticks) });
        // playbackManager stops the old encoding before the new play() (changeStreamToUrl), so
        // this generation's end or error callbacks are expected from here on.
        self._restarting = true;
        self._pendingRestart = { itemId: (self._options.item || {}).Id, ticks: ticks, cancelled: false };
        if (self._loading) {
            self._loading.show();
        }
        // The old stream is dead or about to be replaced, so it closes now and the next play opens
        // a closed session. The page turns opaque at once (a transparent one shows white); the
        // avplayer object goes after the close.
        var closed = getSession().close();
        closed.then(null, ignore);
        ns.avplayDisplay.deactivate(closed);
        // The new stream's _reveal or _restartFailed unblocks.
        if (self._options.fullscreen) {
            self._block();
        }
        window.clearTimeout(self._restartTimer);
        self._restartTimer = window.setTimeout(function () {
            self._restartTimer = null;
            self._restartFailed(gen, 'no new stream in time');
        }, RESTART_TIMEOUT_MS);
        try {
            self._playbackManager.seek(ticks, self);
        } catch (e) {
            self._restartFailed(gen, e && e.name);
        }
    };

    AvplayPlayer.prototype._restartFailed = function (gen, reason) {
        if (gen !== token || gen !== this._token || !this._restarting) {
            return;
        }
        window.clearTimeout(this._restartTimer);
        this._restartTimer = null;
        // The restart stays pending, with any pause made for it: playbackManager's error retry
        // plays the same item through changeStream, and that play is the restart.
        this._restarting = false;
        if (this._loading) {
            this._loading.hide();
        }
        ns.avplayDisplay.unblock();
        ns.log.warn(TAG, 'stream restart failed', { reason: reason, generation: gen });
        diag().error('stream restart failed', { reason: reason });
        this._lastError = 'NETWORK_ERROR';
        if (this._errorFired) {
            return;
        }
        this._errorFired = true;
        this._trigger('error', [{ type: 'NETWORK_ERROR' }]);
        this._closeAfterError();
    };

    // A live restart is consumed by any play of its item, since the error retry starts at
    // getCurrentTicks; a play of another item drops it. A cancelled restart stays until its late
    // changeStream play: the only play with resetSubtitleOffset false (playbackmanager.js:1766),
    // carrying the target as its start position (createStreamInfo).
    AvplayPlayer.prototype._takeRestart = function (o) {
        var pending = this._pendingRestart;
        if (!pending) {
            return null;
        }
        var sameItem = !!o.item && o.item.Id === pending.itemId;
        if (!pending.cancelled) {
            this._pendingRestart = null;
            return sameItem ? pending : null;
        }
        var late = sameItem && o.resetSubtitleOffset === false &&
            (o.playerStartPositionTicks === pending.ticks || o.transcodingOffsetTicks === pending.ticks);
        if (!late) {
            return null;
        }
        this._pendingRestart = null;
        return pending;
    };

    AvplayPlayer.prototype._cancelRestart = function () {
        this._pausePending = false;
        if (this._pendingRestart) {
            this._pendingRestart.cancelled = true;
        }
    };

    // After the first frame only; a startup failure keeps its own handling.
    AvplayPlayer.prototype._mayRestart = function () {
        return !this._startup && this._playingFired && this._canRestart();
    };

    AvplayPlayer.prototype._restartAfterFailure = function (reason) {
        if (!this._mayRestart()) {
            return false;
        }
        if (this._restartOnResume) {
            return true;
        }
        var itemId = (this._options.item || {}).Id;
        var last = this._lastRestart;
        if (last && last.itemId === itemId && now() - last.at < RESTART_INTERVAL_MS) {
            return false;
        }
        // Restarting now would start playback the user paused; unpause restarts instead.
        if (this._paused) {
            this._restartOnResume = true;
            ns.log.info(TAG, 'stream restart on resume', { reason: reason, generation: this._token });
            diag().mark('stream restart on resume', { reason: reason });
            return true;
        }
        this._lastRestart = { itemId: itemId, at: now() };
        // A pause still in flight may yet fail; it applies to the new stream instead.
        if (this._wantPaused) {
            this._wantPaused = false;
            this._pausePending = true;
            this._trigger('pause');
        }
        this._restartAt(reason);
        return true;
    };

    // AVPlay reports no duration for a progressive transcode. The media source is the version
    // playing, so its run time comes before the item's.
    AvplayPlayer.prototype._runTimeTicks = function () {
        var o = this._options;
        return (o.mediaSource && o.mediaSource.RunTimeTicks) || (o.item && o.item.RunTimeTicks) || 0;
    };

    AvplayPlayer.prototype._endedEarly = function () {
        var runTicks = this._runTimeTicks();
        if (!runTicks) {
            return false;
        }
        return this._lastTime + this._offsetMs < ns.time.ticksToMs(runTicks) - EARLY_END_MS;
    };

    // playbackManager hands the arrow keys and the OSD skip buttons to these when a player has
    // them (playbackmanager.js fastForward/rewind), with the user's skip length in ms.
    AvplayPlayer.prototype.fastForward = function (ms) {
        this._seekBy(Number(ms));
    };

    AvplayPlayer.prototype.rewind = function (ms) {
        this._seekBy(-Number(ms));
    };

    // Presses add up to one absolute target, sent SEEK_COALESCE_MS after the last press. Without
    // a stream to seek (startup, restart gap, after an error) a press does nothing.
    AvplayPlayer.prototype._seekBy = function (delta) {
        var self = this;
        if (!self._active || self._startup || self._restarting || self._errorFired || !isFinite(delta) || !delta) {
            ns.log.debug(TAG, 'relative seek ignored', { generation: self._token });
            return;
        }
        if (self._seekPendingMs === null) {
            self._seekBaseMs = self.currentTime() + self._offsetMs;
            self._seekPendingMs = self._seekBaseMs;
        }
        self._seekPendingMs = self._clampSeek(self._seekPendingMs + delta);
        var gen = self._token;
        window.clearTimeout(self._seekTimer);
        self._seekTimer = window.setTimeout(function () {
            self._seekTimer = null;
            self._sendCoalescedSeek(gen);
        }, SEEK_COALESCE_MS);
        // Gated like playback time: each timeupdate makes playbackManager post progress.
        self._timeupdate();
    };

    // Each press is clamped as the OSD shows it, so the next press starts from what the user sees.
    // AVPlay reports no duration for a progressive transcode.
    AvplayPlayer.prototype._clampSeek = function (ms) {
        var target = ms;
        var runTicks = this._runTimeTicks();
        if (runTicks) {
            // A forward press never goes back, also when the position is already past the margin.
            target = Math.min(target, Math.max(this._seekBaseMs, ns.time.ticksToMs(runTicks) - SEEK_END_MARGIN_MS));
        }
        return Math.max(0, target);
    };

    // A seekable stream seeks natively; a progressive transcode restarts once on the server at
    // the target. A user seek is no failure, so it stays out of the 60 s restart window.
    AvplayPlayer.prototype._sendCoalescedSeek = function (gen) {
        var self = this;
        if (self._seekPendingMs === null) {
            return;
        }
        var target = self._seekPendingMs;
        var base = self._seekBaseMs;
        self._seekPendingMs = null;
        self._seekBaseMs = null;
        if (target === base || gen !== token || gen !== self._token || !self._active ||
            self._startup || self._restarting || self._errorFired || self._suspended || self._resumeOnShow) {
            return;
        }
        diag().mark('coalesced seek', { position: target });
        if (self.seekable()) {
            self._seek(gen, Math.max(0, target - self._offsetMs)).then(null, function (err) {
                self._commandFailed('seek', err);
            });
            return;
        }
        if (!self._canRestart()) {
            ns.log.warn(TAG, 'seek dropped: no server restart available', { generation: gen });
            return;
        }
        // The pause applies to the new stream; a confirmed one has already fired its event.
        if (self._paused || self._wantPaused) {
            var inFlight = !self._paused;
            self._paused = false;
            self._wantPaused = false;
            self._pausePending = true;
            if (inFlight) {
                self._trigger('pause');
            }
        }
        self._restartAt('seek', target);
    };

    // AVPlay has no fractional rate, no picture-in-picture and no second subtitle surface.
    AvplayPlayer.prototype.supports = function () {
        return false;
    };

    // Built on first use after the first frame (getTotalTrackInfo needs READY, PLAYING or PAUSED).
    // Null for a transcode or when the profile names no audio codecs for the container: a guess
    // could pick the wrong track, so playbackManager asks the server (changeStream) instead.
    AvplayPlayer.prototype._audioMapping = function () {
        var o = this._options;
        if (!this._active || this._startup || this._token !== token || o.playMethod !== 'DirectPlay') {
            return null;
        }
        if (this._audio) {
            return this._audio.map;
        }
        // The reference allows no other AVPlay call until a seek calls back.
        var api = nativeApi();
        if (this._seeking || !inTimeState() || !api || typeof api.getTotalTrackInfo !== 'function') {
            return null;
        }
        var info;
        try {
            info = api.getTotalTrackInfo();
        } catch (e) {
            ns.log.warn(TAG, 'getTotalTrackInfo failed', { error: e && e.name });
            return null;
        }
        var source = o.mediaSource || {};
        var codecs = ns.avplayTracks.playableAudioCodecs(this._playProfile, source.Container);
        if (!codecs) {
            ns.log.debug(TAG, 'no playable audio codecs for the container', { container: String(source.Container || '') });
        }
        var map = codecs ? ns.avplayTracks.mapAudio(source.MediaStreams, info, codecs) : null;
        this._audio = { map: map };
        ns.log.info(TAG, 'audio mapping', { mapped: !!map, generation: this._token });
        return map;
    };

    AvplayPlayer.prototype.canSetAudioStreamIndex = function () {
        return !!this._audioMapping();
    };

    // On MEDIA_NOT_SUPPORTED playbackManager restarts as a full video transcode
    // (playbackmanager.js onPlaybackError), so playback goes on at the cost of server encoding.
    AvplayPlayer.prototype._audioSwitchFailed = function (gen) {
        if (gen !== token || this._errorFired) {
            return;
        }
        this._errorFired = true;
        this._trigger('error', [codeError('PLAYER_ERROR_NOT_SUPPORTED_FORMAT')]);
    };

    AvplayPlayer.prototype.setAudioStreamIndex = function (index) {
        var self = this;
        var gen = self._token;
        if (!self._active || self._startup || gen !== token) {
            ns.log.debug(TAG, 'audio switch ignored outside playback');
            return Promise.resolve();
        }
        var map = self._audioMapping();
        var key = String(index);
        if (!map || !Object.prototype.hasOwnProperty.call(map.byJellyfinIndex, key)) {
            ns.log.warn(TAG, 'no native audio track', { index: key, generation: gen });
            self._audioSwitchFailed(gen);
            return Promise.resolve();
        }
        var nativeIndex = map.byJellyfinIndex[key];
        return getSession().selectTrack('AUDIO', nativeIndex).then(function () {
            ns.log.info(TAG, 'audio track selected', { index: key, native: nativeIndex, generation: gen });
        }, function (err) {
            if (isAbort(err)) {
                return;
            }
            ns.log.warn(TAG, 'audio track switch failed', { error: err && err.name, generation: gen });
            self._audioSwitchFailed(gen);
        });
    };

    // AVPlay starts on its own choice of track. Pairing is by order, so the first playable
    // Jellyfin audio stream is the one it plays when nothing else is known.
    function firstPlayableAudio(source, profile) {
        var codecs = ns.avplayTracks.playableAudioCodecs(profile, source.Container);
        var list = source.MediaStreams || [];
        for (var i = 0; i < list.length; i++) {
            var stream = list[i];
            if (stream && stream.Type === 'Audio'
                && (!codecs || codecs.indexOf(String(stream.Codec || '').toLowerCase()) >= 0)) {
                return stream.Index;
            }
        }
        return null;
    }

    function currentNativeAudio(map) {
        var api = nativeApi();
        try {
            var info = api && typeof api.getCurrentStreamInfo === 'function' ? api.getCurrentStreamInfo() : null;
            for (var i = 0; info && i < info.length; i++) {
                if (info[i] && info[i].type === 'AUDIO' && typeof info[i].index === 'number') {
                    return info[i].index;
                }
            }
        } catch (e) {
            ns.log.debug(TAG, 'getCurrentStreamInfo failed', { error: e && e.name });
        }
        var first = null;
        for (var key in map.byJellyfinIndex) {
            if (Object.prototype.hasOwnProperty.call(map.byJellyfinIndex, key)
                && (first === null || map.byJellyfinIndex[key] < first)) {
                first = map.byJellyfinIndex[key];
            }
        }
        return first;
    }

    // playbackManager reports DefaultAudioStreamIndex as the playing track and HTML5 selects it
    // once playing (htmlVideoPlayer/plugin.js:626, 1083-1085), so AVPlay must play the same one.
    AvplayPlayer.prototype._applyDefaultAudio = function (gen) {
        var o = this._options;
        var source = o.mediaSource;
        var index = source ? source.DefaultAudioStreamIndex : null;
        if (o.playMethod !== 'DirectPlay' || typeof index !== 'number' || index < 0) {
            return;
        }
        var map = this._audioMapping();
        if (!map) {
            if (index !== firstPlayableAudio(source, this._playProfile)) {
                ns.log.info(TAG, 'default audio needs a server-side switch', { index: index, generation: gen });
                this._audioSwitchFailed(gen);
            }
            return;
        }
        var key = String(index);
        if (Object.prototype.hasOwnProperty.call(map.byJellyfinIndex, key)
            && map.byJellyfinIndex[key] === currentNativeAudio(map)) {
            return;
        }
        this.setAudioStreamIndex(index);
    };

    AvplayPlayer.prototype.setSubtitleStreamIndex = function (index) {
        var gen = this._token;
        if (!this._active || gen !== token) {
            ns.log.debug(TAG, 'subtitle change ignored outside playback');
            return;
        }
        this._subtitleChosen = true;
        this._cancelSubtitleRequest();
        if (this._overlay) {
            this._overlay.clear();
        }
        var i = Number(index);
        if (index === null || index === undefined || !(i >= 0)) {
            this._subtitleIndex = -1;
            return;
        }
        var stream = findStream(this._options.mediaSource, i);
        if (!isClientSideText(stream)) {
            this._subtitleIndex = -1;
            // The server burns in or muxes every other kind, as the device profile asked it to.
            ns.log.debug(TAG, 'subtitle not rendered by the player', {
                index: i,
                delivery: stream ? String(stream.DeliveryMethod) : 'missing'
            });
            return;
        }
        // An offset belongs to one track, as in htmlVideoPlayer setTrackForDisplay (plugin.js:1374-1379).
        if (i !== this._subtitleIndex) {
            this.resetSubtitleOffset();
            this._subtitleIndex = i;
        }
        if (this._subtitleOverlay()) {
            this._fetchSubtitles(gen, stream);
        }
    };

    AvplayPlayer.prototype._selectDefaultSubtitle = function () {
        if (this._subtitleChosen) {
            return;
        }
        var source = this._options.mediaSource;
        var index = source ? source.DefaultSubtitleStreamIndex : null;
        if (typeof index !== 'number' || index < 0 || !isClientSideText(findStream(source, index))) {
            return;
        }
        this.setSubtitleStreamIndex(index);
    };

    AvplayPlayer.prototype._subtitleOverlay = function () {
        if (this._overlay) {
            return this._overlay;
        }
        var body = window.document && window.document.body;
        if (typeof ns.SubtitleOverlay !== 'function' || !body) {
            ns.log.warn(TAG, 'subtitle overlay unavailable');
            return null;
        }
        // Runs from the native playtime callback; a DOM failure must cost the subtitles, not playback.
        try {
            var overlay = new ns.SubtitleOverlay(body);
            overlay.setOffsetMs(this._subtitleOffset * 1000);
            var style = this._subtitleAppearance();
            if (style) {
                overlay.setStyle(style);
            }
            this._overlay = overlay;
            return overlay;
        } catch (e) {
            ns.log.warn(TAG, 'subtitle overlay failed', { error: e && e.name });
            return null;
        }
    };

    // jellyfin-web stores the appearance per user through appSettings (userSettings.js:134, 651-653);
    // anything missing or unreadable leaves the stylesheet defaults in place.
    AvplayPlayer.prototype._subtitleAppearance = function () {
        try {
            var userId = this._serverConnections.currentApiClient().getCurrentUserId();
            var raw = this._appSettings.get(APPEARANCE_KEY, userId);
            if (!raw) {
                return null;
            }
            var parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object') {
                return null;
            }
            return ns.subtitleStyle(parsed);
        } catch (e) {
            ns.log.debug(TAG, 'subtitle appearance unavailable', { error: e && e.name });
            return null;
        }
    };

    AvplayPlayer.prototype._fetchSubtitles = function (gen, stream) {
        var self = this;
        var url;
        try {
            url = self._playbackManager.getSubtitleUrl(stream, (self._options.item || {}).ServerId);
        } catch (e) {
            ns.log.warn(TAG, 'subtitle url unavailable', { error: e && e.name });
            return;
        }
        if (typeof url !== 'string' || !url) {
            ns.log.warn(TAG, 'subtitle url unavailable', { index: stream.Index });
            return;
        }
        // With .js the server answers with JSON track events (htmlVideoPlayer/plugin.js getTextTrackUrl).
        url = url.replace('.vtt', '.js');
        var xhr = new window.XMLHttpRequest();
        self._subtitleRequest = xhr;
        function owns() {
            if (self._subtitleRequest !== xhr || gen !== token) {
                return false;
            }
            self._subtitleRequest = null;
            return true;
        }
        function failed(reason, status) {
            ns.log.warn(TAG, 'subtitle request failed', { reason: reason, status: status, index: stream.Index });
        }
        xhr.onload = function () {
            if (!owns()) {
                return;
            }
            if (!(xhr.status >= 200 && xhr.status < 300)) {
                failed('status', xhr.status);
                return;
            }
            var data = null;
            try {
                data = JSON.parse(xhr.responseText);
            } catch (e) {
                data = null;
            }
            if (!data || typeof data !== 'object') {
                failed('parse', xhr.status);
                return;
            }
            self._overlay.load(data.TrackEvents);
            // While paused no playtime arrives, so draw the current position now.
            self._drawSubtitles();
            ns.log.info(TAG, 'subtitles loaded', { index: stream.Index, generation: gen });
        };
        xhr.onerror = function () {
            if (owns()) {
                failed('network', 0);
            }
        };
        xhr.ontimeout = function () {
            if (owns()) {
                failed('timeout', 0);
            }
        };
        try {
            xhr.open('GET', url, true);
            xhr.timeout = SUBTITLE_TIMEOUT_MS;
            xhr.send();
        } catch (e) {
            if (owns()) {
                failed('send', 0);
            }
        }
    };

    AvplayPlayer.prototype._cancelSubtitleRequest = function () {
        var xhr = this._subtitleRequest;
        this._subtitleRequest = null;
        if (!xhr) {
            return;
        }
        try {
            xhr.abort();
        } catch (e) {
            ns.log.debug(TAG, 'subtitle request abort failed', { error: e && e.name });
        }
    };

    AvplayPlayer.prototype._destroySubtitles = function () {
        this._cancelSubtitleRequest();
        if (this._overlay) {
            this._overlay.destroy();
            this._overlay = null;
        }
    };

    // Defining setSubtitleOffset opts in to playbackManager's offset UI (supportSubtitleOffset),
    // which then calls the showing methods unguarded (playbackmanager.js enableShowingSubtitleOffset).
    // The value is absolute seconds, as in the HTML player; positive shows cues earlier.
    AvplayPlayer.prototype.setSubtitleOffset = function (seconds) {
        var value = parseFloat(seconds);
        if (isNaN(value)) {
            return;
        }
        this._subtitleOffset = value;
        if (this._overlay) {
            this._overlay.setOffsetMs(value * 1000);
        }
    };

    AvplayPlayer.prototype.getSubtitleOffset = function () {
        return this._subtitleOffset;
    };

    AvplayPlayer.prototype.resetSubtitleOffset = function () {
        this._subtitleOffset = 0;
        this._showSubtitleOffset = false;
        if (this._overlay) {
            this._overlay.setOffsetMs(0);
        }
    };

    AvplayPlayer.prototype.enableShowingSubtitleOffset = function () {
        this._showSubtitleOffset = true;
    };

    AvplayPlayer.prototype.disableShowingSubtitleOffset = function () {
        this._showSubtitleOffset = false;
    };

    AvplayPlayer.prototype.isShowingSubtitleOffsetEnabled = function () {
        return this._showSubtitleOffset;
    };

    AvplayPlayer.prototype._bindVisibility = function () {
        var self = this;
        var doc = window.document;
        if (!doc || typeof doc.addEventListener !== 'function') {
            return;
        }
        if (!self._onVisibility) {
            self._onVisibility = function () {
                self._visibilityChanged();
            };
        }
        doc.removeEventListener('visibilitychange', self._onVisibility);
        doc.addEventListener('visibilitychange', self._onVisibility);
    };

    AvplayPlayer.prototype._unbindVisibility = function () {
        var doc = window.document;
        if (doc && this._onVisibility && typeof doc.removeEventListener === 'function') {
            doc.removeEventListener('visibilitychange', this._onVisibility);
        }
    };

    // Until the first frame the page the user started from stays on screen, so Back leaves it
    // while AVPlay is still starting. jellyfin-web's video page stops playback on viewbeforehide
    // (playback/video/index.js:1591); this does the same for the startup phase.
    AvplayPlayer.prototype._bindLeave = function (gen) {
        var self = this;
        var doc = window.document;
        self._unbindLeave();
        if (!doc || typeof doc.addEventListener !== 'function') {
            return;
        }
        self._onLeave = function () {
            self._leftDuringStartup(gen);
        };
        // A React page hides through viewManager.hideView, which leaves no current view, so
        // leaving it fires no viewbeforehide; the next view's viewshow still does.
        doc.addEventListener('viewbeforehide', self._onLeave);
        doc.addEventListener('viewshow', self._onLeave);
    };

    AvplayPlayer.prototype._unbindLeave = function () {
        var doc = window.document;
        if (doc && this._onLeave && typeof doc.removeEventListener === 'function') {
            doc.removeEventListener('viewbeforehide', this._onLeave);
            doc.removeEventListener('viewshow', this._onLeave);
        }
        this._onLeave = null;
    };

    // A rejected play() makes playbackManager retry with a transcode, and a stop before play()
    // resolves lets its start report follow the stop. So the native player closes now, play()
    // resolves, and playbackManager stops the player after its start handling has run.
    AvplayPlayer.prototype._leftDuringStartup = function (gen) {
        var self = this;
        var st = self._startup;
        if (!st || st.gen !== gen || gen !== token) {
            return;
        }
        ns.log.info(TAG, 'page left during startup', { generation: gen });
        self._phase = 'left';
        diag().mark('page left during startup', { generation: gen });
        token++;
        // No frame has played, so the stop report must carry the start position, not 0.
        self._seeking = 0;
        self._lastTime = startSeekMs(self._options);
        // playbackManager's changeStream retry never hides the indicator this play() showed.
        if (self._loading) {
            self._loading.hide();
        }
        self._unbindLeave();
        self._unbindVisibility();
        self._clearTimers();
        self._destroySubtitles();
        var closed = getSession().close();
        closed.then(null, ignore);
        ns.avplayDisplay.deactivate(closed);
        self._settleStartup();
        var pm = self._playbackManager;
        window.setTimeout(function () {
            if (self._token !== gen || !self._active) {
                return;
            }
            if (pm && typeof pm.stop === 'function') {
                pm.stop(self);
                return;
            }
            self.stop();
        }, 0);
    };

    // Before the first frame the state guards would refuse suspend and pause alike.
    AvplayPlayer.prototype._visibilityChanged = function () {
        if (!this._active || this._startup || this._token !== token) {
            return;
        }
        if (window.document.hidden) {
            this._hidden();
            return;
        }
        this._visible();
    };

    // Samsung asks apps to suspend AVPlay while hidden so the decoder is released; restore
    // returns it to the state it had, so a paused video stays paused.
    AvplayPlayer.prototype._hidden = function () {
        var self = this;
        var gen = self._token;
        // A seek while suspended would restart a stream nobody sees.
        self._cancelCoalescedSeek();
        self._pauseReveal();
        if (self._closedAfterError || self._suspended || self._resumeOnShow) {
            return;
        }
        var api = nativeApi();
        if (api && typeof api.suspend === 'function') {
            self._suspended = true;
            // Resolves false when the suspend did not take effect, so the visible path skips restore.
            self._suspendJob = getSession().suspend().then(function () {
                return true;
            }, function (err) {
                self._commandFailed('suspend', err);
                if (isAbort(err) || gen !== token) {
                    return false;
                }
                self._suspended = false;
                // A refused suspend leaves the decoder and audio running, so pause like older firmware.
                if (window.document.hidden) {
                    self._pauseWhileHidden();
                }
                return false;
            });
            return;
        }
        self._pauseWhileHidden();
    };

    AvplayPlayer.prototype._pauseWhileHidden = function () {
        if (this._wantPaused || this._resumeOnShow) {
            return;
        }
        this._resumeOnShow = true;
        this.pause();
    };

    AvplayPlayer.prototype._visible = function () {
        var self = this;
        var gen = self._token;
        if (self._closedAfterError) {
            return;
        }
        self._resumeReveal(gen);
        if (self._suspended) {
            self._suspended = false;
            var job = self._suspendJob;
            self._suspendJob = null;
            Promise.resolve(job).then(function (suspended) {
                // A hide that came while this suspend was still queued owns the next restore.
                if (!suspended || gen !== token || self._suspended) {
                    return undefined;
                }
                return getSession().restore();
            }).then(null, function (err) {
                self._restoreFailed(gen, err);
            });
            return;
        }
        if (!self._resumeOnShow) {
            return;
        }
        self._resumeOnShow = false;
        self.unpause();
    };

    // A player that cannot restore shows a still frame forever; playbackManager stops or retries
    // on the error, as for any other native failure.
    AvplayPlayer.prototype._restoreFailed = function (gen, err) {
        this._commandFailed('restore', err);
        if (isAbort(err) || gen !== token || this._errorFired || this._restarting) {
            return;
        }
        var type = errorType(err && err.name);
        this._errorFired = true;
        this._lastError = type;
        this._trigger('error', [{ type: type }]);
        this._closeAfterError();
    };

    // Same shape as jellyfin-web's HTML player categories (playerstats.js getStats).
    AvplayPlayer.prototype.getStats = function () {
        if (!this._active) {
            return Promise.resolve({ categories: [] });
        }
        var duration = this.duration();
        var stats = [
            stat('Engine', this.name),
            stat('Preset', this._playPreset),
            stat('Play method', this._options.playMethod),
            stat('Position', this._startup ? null : clock(this.currentTime() + this._offsetMs)),
            stat('Duration', duration ? clock(duration) : null),
            stat('Buffering', this._buffering ? 'yes' : 'no'),
            stat('Startup retries', this._retries),
            stat('Last error', this._lastError || 'none'),
            // AVPlay exposes no frame counters.
            stat('Dropped frames', null)
        ];
        return Promise.resolve({ categories: [{ type: 'mediainfo', name: 'AVPlay', stats: stats }] });
    };

    AvplayPlayer.prototype.currentSrc = function () {
        if (!this._active) {
            return null;
        }
        return ns.log.redactUrl(this._options.url);
    };

    function capabilities() {
        var api = nativeApi();
        var out = {};
        for (var i = 0; i < NATIVE_METHODS.length; i++) {
            out[NATIVE_METHODS[i]] = !!api && typeof api[NATIVE_METHODS[i]] === 'function';
        }
        return out;
    }

    function tracks() {
        var api = nativeApi();
        if (!api || typeof api.getTotalTrackInfo !== 'function' || !inTimeState()) {
            return 'unavailable';
        }
        try {
            return ns.log.redact(api.getTotalTrackInfo());
        } catch (e) {
            return 'unavailable';
        }
    }

    function info() {
        var p = current;
        return {
            state: session ? session.state() : 'NONE',
            generation: session ? session.generation() : 0,
            position: p ? p.currentTime() : 0,
            duration: p ? p.duration() : null,
            src: p ? p.currentSrc() : null,
            preset: resolvedPreset()
        };
    }

    // Settings can change at runtime, so the global follows them at load, construction, play and stop.
    function syncDebug() {
        if (ns.settings.get().debug) {
            if (!debugApi) {
                debugApi = {
                    info: info,
                    events: function () {
                        return ns.log.entries();
                    },
                    capabilities: capabilities,
                    tracks: tracks,
                    setEngine: function (id) {
                        return ns.settings.set({ engine: id });
                    }
                };
            }
            window.jellyfinAVPlayDebug = debugApi;
            return;
        }
        if (window.jellyfinAVPlayDebug === debugApi) {
            delete window.jellyfinAVPlayDebug;
        }
    }

    // No native call while a seek is unfinished: the reference allows none until it calls back.
    function nativeTimeNow() {
        var api = nativeApi();
        if (!api || typeof api.getCurrentTime !== 'function' || !inTimeState() || (current && current._seeking)) {
            return null;
        }
        try {
            var t = api.getCurrentTime();
            return typeof t === 'number' ? t : null;
        } catch (e) {
            return null;
        }
    }

    function activePlayerName(p) {
        var pm = p && p._playbackManager;
        if (!pm || typeof pm.getCurrentPlayer !== 'function') {
            return UNAVAILABLE;
        }
        try {
            var cp = pm.getCurrentPlayer();
            return cp ? String(cp.name || cp.id || 'unknown') : 'none';
        } catch (e) {
            return UNAVAILABLE;
        }
    }

    function query(selector) {
        var doc = window.document;
        if (!doc || typeof doc.querySelector !== 'function') {
            return undefined;
        }
        return doc.querySelector(selector);
    }

    // On the TV layout Left/Right step the OSD slider, which sends one seek 1 s after the last
    // step (emby-slider.js keyboardDragging). The OSD rewrites the slider value on each timeupdate
    // and checks only mouse dragging (video/index.js updateTimeDisplay), so each step would be undone.
    // emby-slider.js fires input on every keyboard step; capture sees it before any page handler.
    function listenSliderSteps() {
        var doc = window.document;
        if (sliderStepsHeard || !doc || typeof doc.addEventListener !== 'function') {
            return;
        }
        sliderStepsHeard = true;
        doc.addEventListener('input', function (e) {
            var el = e && e.target;
            if (el && el.keyboardDragging === true && el.classList && el.classList.contains('osdPositionSlider')) {
                sliderStep = { el: el, at: now() };
            }
        }, true);
    }

    // Only the focused slider counts: both TV paths focus it, and a cached video page keeps its
    // own slider in the document.
    function sliderKeyDragging() {
        var stepped = sliderStep;
        if (!stepped || now() - stepped.at >= SLIDER_STEP_HOLD_MS) {
            return false;
        }
        try {
            return window.document.activeElement === stepped.el && stepped.el.keyboardDragging === true;
        } catch (e) {
            return false;
        }
    }

    function removeClass(el, name) {
        if (el && el.classList) {
            el.classList.remove(name);
        }
    }

    // viewContainer gives every page .mainAnimatedPage and hides the old one with .hide. A React
    // page unmounts before the video page is attached, so an empty container is not enough.
    // A document that cannot list its pages counts as showing it, as before this check existed.
    function videoPageShown() {
        var doc = window.document;
        if (!doc || typeof doc.querySelectorAll !== 'function') {
            return true;
        }
        var pages = doc.querySelectorAll('.mainAnimatedPage');
        var shown = false;
        for (var i = 0; i < pages.length; i++) {
            var page = pages[i];
            if (page.classList && page.classList.contains('hide')) {
                continue;
            }
            if (page.id !== VIDEO_PAGE_ID) {
                return false;
            }
            shown = true;
        }
        return shown;
    }

    // The video page sets backdrop transparency Full and never resets it; HTML5's destroy does
    // (htmlVideoPlayer plugin.js:963-970, backdrop.js:288-307). Left set, the page shows white.
    function resetPageTransparency() {
        var doc = window.document;
        if (!doc) {
            return;
        }
        try {
            removeClass(doc.documentElement, 'transparentDocument');
            removeClass(query('.backgroundContainer'), 'backgroundContainer-transparent');
            removeClass(query('.backdropContainer'), 'hide');
            removeClass(doc.body, 'hide-scroll');
        } catch (e) {
            ns.log.warn(TAG, 'page transparency reset failed', { error: e && e.name });
        }
    }

    function html5VideoActive() {
        var v = query('video.htmlvideoplayer');
        if (v === undefined) {
            return UNAVAILABLE;
        }
        return !!v && !v.paused;
    }

    function avplayerObject() {
        var el = query('object[type="application/avplayer"]');
        if (el === undefined) {
            return UNAVAILABLE;
        }
        return !!el;
    }

    function snapshot() {
        var p = current;
        var settings = ns.settings.get();
        var out = {
            configuredEngine: settings.engine,
            effectiveEngine: ns.engine.selected(),
            fallbackEnabled: !!settings.fallback,
            activePlayer: activePlayerName(p),
            html5VideoActive: html5VideoActive(),
            preset: resolvedPreset(),
            avplayAvailable: isAvailable(),
            nativeState: session ? session.state() : 'NONE',
            nativeTime: nativeTimeNow(),
            generation: token,
            fallbacks: fallbacks,
            probing: probing,
            displayActive: ns.avplayDisplay.isActive(),
            avplayerObject: avplayerObject(),
            phase: p ? p._phase : 'idle'
        };
        if (!p) {
            return out;
        }
        out.active = p._active;
        out.position = p._lastTime;
        out.duration = p._active ? p.duration() : null;
        out.paused = p._paused;
        out.prepareCompleted = p._prepared;
        out.playCalled = p._playIssued;
        out.firstFrame = p._playingFired;
        out.timeAdvancing = p._timeAdvancing;
        out.lastCallback = p._lastCallback;
        out.lastError = p._lastError;
        out.buffering = p._buffering;
        out.bufferingPercent = p._bufferPercent;
        out.retries = p._retries;
        out.stream = p._options && p._options.url
            ? { playMethod: p._options.playMethod, url: ns.log.redactUrl(p._options.url) }
            : null;
        return out;
    }

    function probeError(name, message) {
        return Promise.reject(namedError(name, message));
    }

    function probeListener(result, elapsed) {
        function count(name, data) {
            result.callbacks[name] = (result.callbacks[name] || 0) + 1;
            if (result.callbacks[name] === 1 || name === 'onerror' || name === 'onevent') {
                diag().mark('probe ' + name, data);
            }
        }
        return {
            oncurrentplaytime: function (ms) {
                count('oncurrentplaytime', { position: ms });
                if (result.firstTimeMs === null) {
                    result.firstTimeMs = elapsed();
                }
                if (typeof ms === 'number' && ms > result.maxTime) {
                    result.maxTime = ms;
                }
            },
            onbufferingstart: function () {
                count('onbufferingstart');
            },
            onbufferingprogress: function (percent) {
                count('onbufferingprogress', { percent: Number(percent) });
            },
            onbufferingcomplete: function () {
                count('onbufferingcomplete');
            },
            onstreamcompleted: function () {
                count('onstreamcompleted');
            },
            onevent: function (type, data) {
                count('onevent', { type: String(type), data: data === undefined ? undefined : String(data) });
            },
            onerror: function (code) {
                count('onerror', { code: String(code) });
                result.error = result.error || String(code);
            }
        };
    }

    // Plays a stream through AVPlay with no playbackManager involved, to tell a stream or
    // firmware problem from an integration problem. Debug only, never while a playback runs.
    // At the end it closes the native player and restores the page, unless a playback started
    // meanwhile and owns them. It does not stop the server transcode; the server's ping timeout does.
    function probe(options) {
        var o = options || {};
        if (!ns.settings.get().debug) {
            return probeError('NotAllowedError', 'turn on debug in Client settings first');
        }
        if (!isAvailable()) {
            return probeError('NotSupportedError', 'webapis.avplay is unavailable');
        }
        if (probing) {
            return probeError('InvalidStateError', 'a probe is already running');
        }
        if (current && (current._active || current._startup)) {
            return probeError('InvalidStateError', 'stop playback first');
        }
        var url = typeof o.url === 'string' && o.url ? o.url : lastUrl;
        if (!url) {
            return probeError('NotFoundError', 'start a playback once, or pass { url: ... }');
        }
        var seconds = Math.min(PROBE_MAX_S, Math.max(5, Number(o.seconds) || PROBE_DEFAULT_S));
        var s = getSession();
        var gen = ++token;
        var started = new Date().getTime();
        var result = {
            url: ns.log.redactUrl(url),
            seconds: seconds,
            opened: false,
            prepared: false,
            prepareMs: null,
            played: false,
            firstTimeMs: null,
            maxTime: 0,
            samples: [],
            callbacks: {},
            error: null
        };
        function elapsed() {
            return new Date().getTime() - started;
        }
        function owns() {
            return gen === token;
        }
        probing = true;
        diag().begin('probe started', { url: result.url, seconds: seconds });
        return new Promise(function (resolve) {
            var sampler = null;
            function finish() {
                window.clearTimeout(sampler);
                // A real playback that started meanwhile owns the session; leave it alone.
                if (owns()) {
                    token++;
                    var closed = s.close();
                    closed.then(null, ignore);
                    ns.avplayDisplay.deactivate(closed);
                }
                probing = false;
                result.advanced = result.maxTime > 0;
                if (!result.prepared && !result.error) {
                    result.error = 'NotPreparedInTime';
                }
                diag().mark('probe finished', {
                    prepared: result.prepared,
                    played: result.played,
                    firstTimeMs: result.firstTimeMs,
                    maxTime: result.maxTime,
                    error: result.error
                });
                resolve(result);
            }
            function sample() {
                sampler = null;
                if (!owns()) {
                    finish();
                    return;
                }
                var t = nativeTimeNow();
                if (typeof t === 'number' && t > result.maxTime) {
                    result.maxTime = t;
                }
                result.samples.push({ ms: elapsed(), state: s.state(), time: t });
                // One sample a second, so the count is the run time.
                if (result.samples.length >= seconds) {
                    finish();
                    return;
                }
                sampler = window.setTimeout(sample, 1000);
            }
            var opened;
            try {
                opened = s.open(url, probeListener(result, elapsed));
            } catch (e) {
                result.error = e && e.name;
                finish();
                return;
            }
            try {
                ns.avplayDisplay.activate(function (x, y, w, h) {
                    var rect = s.setDisplayRect(x, y, w, h);
                    rect.then(null, ignore);
                    return rect;
                });
                ns.avplayDisplay.reveal();
            } catch (e) {
                result.error = 'display: ' + (e && e.name);
            }
            opened.then(function () {
                result.opened = true;
                return s.prepare();
            }).then(function () {
                result.prepared = true;
                result.prepareMs = elapsed();
                diag().mark('probe prepared', { ms: result.prepareMs });
                return s.play();
            }).then(function () {
                result.played = true;
                diag().mark('probe play called');
            }, function (err) {
                result.error = result.error || (err && err.name);
                diag().error('probe failed', { error: err && err.name });
            });
            sampler = window.setTimeout(sample, 1000);
        });
    }

    if (ns.diagnostics) {
        ns.diagnostics.setProvider(snapshot);
        ns.diagnostics.setProbe(probe);
    }

    ns.engine.register({ id: 'avplay', isAvailable: isAvailable });
    syncDebug();

    window.TizenAvplayPlayer = function () {
        return Promise.resolve(AvplayPlayer);
    };
})(window);
