(function (window) {
    'use strict';

    var ns = window.JellyfinTizen = window.JellyfinTizen || {};

    var TAG = 'AVPlayer';
    // About the rate of the HTML5 element's timeupdate; playbackManager reports progress on each one.
    var TIMEUPDATE_INTERVAL_MS = 250;
    // Matches the session's default prepare timeout, so both startup phases get the same budget.
    var FIRST_FRAME_TIMEOUT_MS = 20000;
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

    function userAgent() {
        return window.navigator ? window.navigator.userAgent : '';
    }

    function resolvedPreset() {
        return ns.settings.resolvePreset(ns.settings.get().preset, userAgent());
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
        this._fallback = null;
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
        this._lastTime = 0;
        this._duration = null;
        this._seeking = 0;
        this._seekTarget = 0;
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
        this._subtitleChosen = false;
        this._destroySubtitles();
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
        return Promise.resolve(host.getDeviceProfile(item, options)).then(function (base) {
            var preset = resolvedPreset();
            var profile = ns.profile.apply(base, preset);
            // The audio mapping must expect the same codecs the server was told are playable.
            self._profile = profile;
            self._preset = preset;
            return profile;
        });
    };

    AvplayPlayer.prototype.play = function (options) {
        var self = this;
        var o = options || {};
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
            if (self._loading) {
                self._loading.hide();
            }
            return Promise.reject(namedError('NotSupportedError', 'webapis.avplay is unavailable'));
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
        self._active = true;
        current = self;
        self._bindVisibility();
        self._bindLeave(gen);
        syncDebug();
        ns.log.info(TAG, 'play', { url: ns.log.redactUrl(o.url), playMethod: o.playMethod, generation: gen });

        return new Promise(function (resolve, reject) {
            self._startup = { gen: gen, resolve: resolve, reject: reject, timer: null };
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
            Promise.all([opened, rect]).then(function () {
                return s.prepare();
            }).then(function () {
                var ms = startSeekMs(o);
                if (ms <= 0) {
                    return undefined;
                }
                return self._seek(gen, ms);
            }).then(function () {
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
        st.timer = window.setTimeout(function () {
            ns.log.warn(TAG, 'no playback time after play', { ms: FIRST_FRAME_TIMEOUT_MS });
            self._failStartup(gen, namedError('TimeoutError', 'no oncurrentplaytime after play'));
        }, FIRST_FRAME_TIMEOUT_MS);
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
        var failure = startupError(err);
        ns.log.warn(TAG, 'startup failed', { error: failure && failure.name, generation: gen });
        var kind = failure && (failure.type || failure.name);
        this._lastError = kind ? String(kind) : 'UnknownError';
        var item = this._options.item;
        // Not marked failed yet: playbackManager may still retry this item with a transcode here.
        if (item) {
            // Startup never got past the start seek, so this is the last known position.
            this._fallback = { item: item, ticks: this._options.playerStartPositionTicks || 0 };
        }
        this._active = false;
        token++;
        this._clearTimers();
        this._unbindVisibility();
        this._unbindLeave();
        this._destroySubtitles();
        getSession().close().then(null, ignore);
        ns.avplayDisplay.deactivate();
        // playbackManager hides its loading indicator only when play() resolves; HTML5's
        // play() resolves and reports errors later, so without this the spinner stays.
        if (this._loading) {
            this._loading.hide();
        }
        st.reject(failure);
    };

    AvplayPlayer.prototype._firstFrame = function (gen) {
        var st = this._startup;
        this._startup = null;
        window.clearTimeout(st.timer);
        if (this._loading) {
            this._loading.hide();
        }
        // showVideoOsd hides the current page, which must not count as the user leaving it.
        this._unbindLeave();
        ns.avplayDisplay.reveal();
        if (!this._playingFired) {
            this._playingFired = true;
            this._trigger('playing');
        }
        if (this._options.fullscreen && this._appRouter) {
            Promise.resolve(this._appRouter.showVideoOsd()).then(null, function (e) {
                ns.log.warn(TAG, 'showVideoOsd failed', { error: e && e.name, generation: gen });
            });
        }
        st.resolve();
        this._selectDefaultSubtitle();
        this._applyDefaultAudio(gen);
        // Visibility changes are ignored during startup, so a hide that happened then applies now.
        if (window.document && window.document.hidden) {
            this._hidden();
        }
    };

    AvplayPlayer.prototype._timeupdate = function () {
        var self = this;
        if (self._timeGate) {
            return;
        }
        self._trigger('timeupdate');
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
        return {
            oncurrentplaytime: function (ms) {
                if (!live()) {
                    return;
                }
                if (typeof ms === 'number' && !self._seeking) {
                    self._lastTime = ms;
                }
                if (self._playIssued && self._startup) {
                    self._firstFrame(gen);
                }
                self._timeupdate();
            },
            onbufferingstart: function () {
                if (live()) {
                    self._buffering = true;
                    self._trigger('waiting');
                }
            },
            onbufferingcomplete: function () {
                if (live()) {
                    self._buffering = false;
                    self._trigger('canplay');
                }
            },
            onstreamcompleted: function () {
                if (live()) {
                    self.stop();
                }
            },
            onerror: function (code) {
                if (!live()) {
                    return;
                }
                var type = errorType(code);
                ns.log.error(TAG, 'native error', { code: String(code), type: type, generation: gen });
                self._lastError = type;
                if (self._startup) {
                    self._failStartup(gen, codeError(code));
                    return;
                }
                // playbackManager stops or restarts playback on the first error; more would repeat that.
                if (self._errorFired) {
                    return;
                }
                self._errorFired = true;
                self._trigger('error', [{ type: type }]);
            }
        };
    };

    AvplayPlayer.prototype._commandFailed = function (name, err) {
        if (isAbort(err)) {
            return;
        }
        ns.log.warn(TAG, name + ' failed', { error: err && err.name });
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
        if (!self._active || self._wantPaused) {
            return;
        }
        // Before the first frame the native player is not PLAYING, so the state guard would refuse it.
        if (self._startup) {
            ns.log.debug(TAG, 'pause ignored before the first frame');
            return;
        }
        self._wantPaused = true;
        getSession().pause().then(function () {
            if (gen !== token || self._paused) {
                return;
            }
            self._paused = true;
            self._trigger('pause');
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
        if (!self._active || !self._wantPaused) {
            return;
        }
        self._wantPaused = false;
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
        return this._paused;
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
        this._active = false;
        token++;
        this._clearTimers();
        this._settleStartup();
        this._unbindVisibility();
        this._unbindLeave();
        this._destroySubtitles();
        var closed = getSession().close();
        ns.avplayDisplay.deactivate();
        syncDebug();
        return closed;
    };

    // stopped fires synchronously, like the HTML5 player, so playbackManager can start the next
    // item at once; that item's open queues behind this close.
    AvplayPlayer.prototype.stop = function () {
        // playbackManager stops the player when the user starts something else
        // (playbackmanager.js:3614); its give-up path after a failure never does.
        this._fallback = null;
        if (!this._active) {
            return Promise.resolve();
        }
        var gen = this._token;
        var closed = this._teardown();
        ns.log.info(TAG, 'stopped', { generation: gen });
        this._trigger('stopped', [{ src: null }]);
        return closed;
    };

    // No stopped here: playbackManager calls destroy after its own stopped handling
    // (playbackmanager.js:3586-3588), and HTML5's destroy fires none either.
    AvplayPlayer.prototype.destroy = function () {
        // A retry would have called play(), so a destroy after a startup failure means
        // playbackManager gave up on the item (playbackmanager.js:3528, destroyPlayer).
        var fallback = this._fallback;
        this._fallback = null;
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
            return;
        }
        // Before the replay, so playbackManager's player pick already skips AVPlay for this item.
        ns.engine.markFailed('avplay', failure.item.Id);
        ns.log.info(TAG, 'falling back', { target: target });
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
        getSession().close().then(null, ignore);
        ns.avplayDisplay.deactivate();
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
        if (self._suspended || self._resumeOnShow) {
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
        if (isAbort(err) || gen !== token || this._errorFired) {
            return;
        }
        var type = errorType(err && err.name);
        this._errorFired = true;
        this._lastError = type;
        this._trigger('error', [{ type: type }]);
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

    ns.engine.register({ id: 'avplay', isAvailable: isAvailable });
    syncDebug();

    window.TizenAvplayPlayer = function () {
        return Promise.resolve(AvplayPlayer);
    };
})(window);
