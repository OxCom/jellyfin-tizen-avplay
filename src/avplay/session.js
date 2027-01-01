(function (window) {
    'use strict';

    var ns = window.JellyfinTizen = window.JellyfinTizen || {};

    var TAG = 'AVPlay';
    var ANY = ['NONE', 'IDLE', 'READY', 'PLAYING', 'PAUSED'];

    // Samsung AVPlay reference "Constraint" blocks; a call outside these throws on the device.
    // A method missing here is refused, so a new wrapper cannot skip the guard by accident.
    var ALLOWED = {
        open: ['NONE', 'IDLE'],
        close: ANY,
        prepare: ['IDLE', 'READY'],
        prepareAsync: ['IDLE', 'READY'],
        play: ['READY', 'PLAYING', 'PAUSED'],
        pause: ['PLAYING', 'PAUSED'],
        stop: ANY,
        seekTo: ['IDLE', 'READY', 'PLAYING', 'PAUSED'],
        jumpForward: ['READY', 'PLAYING', 'PAUSED'],
        jumpBackward: ['READY', 'PLAYING', 'PAUSED'],
        setDisplayRect: ['IDLE', 'READY', 'PLAYING', 'PAUSED'],
        // setSelectTrack in READY is documented for Smooth Streaming; HLS behaviour not confirmed on a TV.
        setSelectTrack: ['PLAYING', 'PAUSED'],
        suspend: ['READY', 'PLAYING', 'PAUSED'],
        restore: ['NONE', 'PLAYING', 'PAUSED'],
        setListener: ANY
    };

    // Device-tuning values, not yet measured on a TV: how long open() waits after the last native
    // close. A close that cut off an unfinished prepareAsync gets the longer wait.
    var OPEN_AFTER_CLOSE_MS = 500;
    var OPEN_AFTER_ABORTED_PREPARE_MS = 1500;

    var STATE_AFTER = {
        open: 'IDLE',
        close: 'NONE',
        prepare: 'READY',
        play: 'PLAYING',
        pause: 'PAUSED',
        stop: 'IDLE'
    };

    function log() {
        return ns.log;
    }

    function namedError(name, message) {
        var err = new Error(message);
        err.name = name;
        return err;
    }

    function toError(e) {
        if (e && typeof e === 'object' && e.name) {
            return e;
        }
        return namedError('UnknownError', String(e));
    }

    function AvplaySession(api, opts) {
        var o = opts || {};
        this._api = api;
        // Idle budget: extendPrepare() restarts it while the device reports buffering, so a slow
        // but progressing transcode is not cut off. The limit holds whatever the activity.
        this._prepareTimeoutMs = o.prepareTimeoutMs || 20000;
        this._prepareLimitMs = o.prepareLimitMs || 60000;
        this._extendPrepare = null;
        this._seekTimeoutMs = o.seekTimeoutMs || 10000;
        this._gen = 0;
        this._tracked = 'NONE';
        this._jobs = [];
        this._busy = false;
        this._pendingSeek = null;
        this._abortPrepare = null;
        this._abortSeek = null;
        // Set while a native prepareAsync has not called back, whatever the JS side decided.
        this._prepareRunning = null;
        // The wait after the last native close; open() runs its native open only after it ends.
        this._cooldown = null;
        this._abortWait = null;
        // Depth of native listener callbacks running now; close() defers its native call then.
        this._inCallback = 0;
    }

    AvplaySession.prototype.generation = function () {
        return this._gen;
    };

    AvplaySession.prototype.state = function () {
        if (typeof this._api.getState !== 'function') {
            return this._tracked;
        }
        try {
            return this._api.getState();
        } catch (e) {
            return this._tracked;
        }
    };

    // A job remembers the generation it was queued in. open() and close() bump the generation
    // at call time, so work queued for the old item is skipped instead of reaching the API.
    // Teardown jobs run regardless. An idle queue starts a job synchronously, so the first of
    // several same-tick seeks is issued at once and only the later ones coalesce.
    AvplaySession.prototype._enqueue = function (run, always) {
        var self = this;
        return new Promise(function (resolve, reject) {
            self._jobs.push({ run: run, gen: self._gen, always: !!always, resolve: resolve, reject: reject });
            self._pump();
        });
    };

    AvplaySession.prototype._pump = function () {
        var self = this;
        while (!self._busy && self._jobs.length) {
            var job = self._jobs.shift();
            if (!job.always && job.gen !== self._gen) {
                job.reject(namedError('AbortError', 'superseded by open or close'));
                continue;
            }
            self._start(job);
        }
    };

    AvplaySession.prototype._start = function (job) {
        var self = this;
        var result;
        self._busy = true;
        try {
            result = Promise.resolve(job.run());
        } catch (e) {
            result = Promise.reject(toError(e));
        }
        result.then(function (value) {
            self._busy = false;
            job.resolve(value);
            self._pump();
        }, function (err) {
            self._busy = false;
            job.reject(err);
            self._pump();
        });
    };

    AvplaySession.prototype._call = function (name, args) {
        var state = this.state();
        var allowed = ALLOWED[name];
        if (!allowed || allowed.indexOf(state) < 0) {
            log().warn(TAG, 'call refused', { method: name, state: state });
            throw namedError('InvalidStateError', name + ' is not allowed in ' + state);
        }
        var result = this._api[name].apply(this._api, args || []);
        if (STATE_AFTER[name]) {
            this._tracked = STATE_AFTER[name];
        }
        return result;
    };

    AvplaySession.prototype._tryCall = function (name) {
        try {
            this._call(name);
            return true;
        } catch (e) {
            log().warn(TAG, name + ' failed during teardown', { error: e && e.name });
            return false;
        }
    };

    // Best effort: a failed stop must not keep the decoder running, so close is always tried
    // and the session always ends usable for the next open.
    // The native state is not trusted here: AVPlay can read NONE while it still holds a stream
    // (after suspend or a native error). Only a session closed since its last open skips.
    // A failed close leaves the session tracked open, so the next teardown tries again.
    AvplaySession.prototype._teardown = function () {
        this._prepareRunning = null;
        if (this._tracked === 'NONE') {
            return false;
        }
        this._tryCall('stop');
        if (!this._tryCall('close')) {
            return false;
        }
        this._tracked = 'NONE';
        return true;
    };

    // Resolves whether a native close succeeded. Any attempt starts the wait before the next
    // open, longer when it cut off an unfinished prepareAsync.
    AvplaySession.prototype._closeNative = function () {
        if (this._tracked === 'NONE') {
            this._prepareRunning = null;
            return false;
        }
        var aborted = !!this._prepareRunning;
        var closed = this._teardown();
        this._startCooldown(aborted ? OPEN_AFTER_ABORTED_PREPARE_MS : OPEN_AFTER_CLOSE_MS);
        log().info(TAG, closed ? 'closed' : 'close failed', { generation: this._gen, abortedPrepare: aborted });
        return closed;
    };

    AvplaySession.prototype._startCooldown = function (ms) {
        var self = this;
        var cd = { timer: null, release: null };
        if (self._cooldown) {
            window.clearTimeout(self._cooldown.timer);
        }
        self._cooldown = cd;
        cd.timer = window.setTimeout(function () {
            if (self._cooldown === cd) {
                self._cooldown = null;
            }
            if (cd.release) {
                cd.release();
            }
        }, ms);
    };

    // Runs now when no wait is due. A newer open or close ends the wait with AbortError.
    AvplaySession.prototype._afterCooldown = function (run) {
        var self = this;
        var cd = self._cooldown;
        if (!cd) {
            run();
            return undefined;
        }
        log().info(TAG, 'open waits after close');
        return new Promise(function (resolve, reject) {
            var finished = false;
            function done(err) {
                if (finished) {
                    return;
                }
                finished = true;
                cd.release = null;
                self._abortWait = null;
                if (err) {
                    reject(err);
                    return;
                }
                try {
                    run();
                    resolve();
                } catch (e) {
                    reject(toError(e));
                }
            }
            cd.release = function () {
                done(null);
            };
            self._abortWait = function () {
                done(namedError('AbortError', 'open superseded while waiting after close'));
            };
        });
    };

    AvplaySession.prototype._invalidate = function () {
        this._gen++;
        if (this._abortWait) {
            this._abortWait();
        }
        if (this._abortPrepare) {
            this._abortPrepare();
        }
        if (this._abortSeek) {
            this._abortSeek();
        }
        var pending = this._pendingSeek;
        if (!pending) {
            return;
        }
        this._pendingSeek = null;
        var err = namedError('AbortError', 'seek target dropped by open or close');
        pending.superseded.forEach(function (waiter) {
            waiter.reject(err);
        });
        pending.reject(err);
    };

    // Callbacks are looked up on the listener when they fire, so a replaced function is used.
    // Only names present at open are registered with the device.
    AvplaySession.prototype._wrapListener = function (listener, gen) {
        var self = this;
        var wrapped = {};
        function wrap(key) {
            return function () {
                if (self._gen !== gen) {
                    log().debug(TAG, 'stale callback dropped', { callback: key, generation: gen });
                    return undefined;
                }
                if (typeof listener[key] !== 'function') {
                    return undefined;
                }
                self._inCallback++;
                try {
                    return listener[key].apply(listener, arguments);
                } finally {
                    self._inCallback--;
                }
            };
        }
        for (var key in listener) {
            if (typeof listener[key] === 'function') {
                wrapped[key] = wrap(key);
            }
        }
        return wrapped;
    };

    AvplaySession.prototype.open = function (url, listener) {
        var self = this;
        self._invalidate();
        var gen = self._gen;
        return self._enqueue(function () {
            // An open over a session still open (playbackManager's changeStream plays without a
            // stop) closes it here and then waits like any open after a close.
            self._closeNative();
            return self._afterCooldown(function () {
                log().info(TAG, 'open', { url: log().redactUrl(url), generation: gen });
                try {
                    self._call('open', [url]);
                } catch (e) {
                    // Best effort: a partly allocated native player must not survive a failed open.
                    // A close that fails too leaves the session tracked open, so a later close
                    // tries again; a close that works sets NONE itself.
                    if (!self._tryCall('close')) {
                        self._tracked = 'IDLE';
                    }
                    self._startCooldown(OPEN_AFTER_CLOSE_MS);
                    throw e;
                }
                self._call('setListener', [self._wrapListener(listener || {}, gen)]);
            });
        });
    };

    AvplaySession.prototype.prepare = function () {
        var self = this;
        return self._enqueue(function () {
            if (typeof self._api.prepareAsync !== 'function') {
                self._call('prepare');
                return undefined;
            }
            return new Promise(function (resolve, reject) {
                var settled = false;
                var timer = null;
                var limit = null;
                function finish(err) {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    self._abortPrepare = null;
                    self._extendPrepare = null;
                    window.clearTimeout(timer);
                    window.clearTimeout(limit);
                    if (err) {
                        reject(err);
                        return;
                    }
                    self._tracked = 'READY';
                    resolve();
                }
                function arm() {
                    window.clearTimeout(timer);
                    timer = window.setTimeout(function () {
                        log().warn(TAG, 'prepare timed out', { ms: self._prepareTimeoutMs, idle: true });
                        finish(namedError('TimeoutError', 'prepareAsync did not call back'));
                    }, self._prepareTimeoutMs);
                }
                var running = {};
                function nativeDone() {
                    if (self._prepareRunning === running) {
                        self._prepareRunning = null;
                    }
                }
                self._prepareRunning = running;
                try {
                    self._call('prepareAsync', [function () {
                        nativeDone();
                        finish(null);
                    }, function (e) {
                        nativeDone();
                        finish(toError(e));
                    }]);
                } catch (e) {
                    nativeDone();
                    throw e;
                }
                if (settled) {
                    return;
                }
                arm();
                limit = window.setTimeout(function () {
                    log().warn(TAG, 'prepare timed out', { ms: self._prepareLimitMs, idle: false });
                    finish(namedError('TimeoutError', 'prepareAsync did not finish in time'));
                }, self._prepareLimitMs);
                self._extendPrepare = arm;
                // close is allowed in every state, so an unfinished prepare must not hold it up.
                self._abortPrepare = function () {
                    finish(namedError('AbortError', 'prepare superseded'));
                };
            });
        });
    };

    // Buffering callbacks during prepareAsync show the stream is arriving; each one restarts
    // the idle timer. A no-op when no prepare is running.
    AvplaySession.prototype.extendPrepare = function () {
        if (this._extendPrepare) {
            this._extendPrepare();
        }
    };

    AvplaySession.prototype.play = function () {
        var self = this;
        return self._enqueue(function () {
            self._call('play');
        });
    };

    AvplaySession.prototype.pause = function () {
        var self = this;
        return self._enqueue(function () {
            self._call('pause');
        });
    };

    AvplaySession.prototype.setDisplayRect = function (x, y, width, height) {
        var self = this;
        return self._enqueue(function () {
            self._call('setDisplayRect', [x, y, width, height]);
        });
    };

    AvplaySession.prototype.selectTrack = function (type, index) {
        var self = this;
        return self._enqueue(function () {
            self._call('setSelectTrack', [type, index]);
        });
    };

    // The native player keeps its own state across suspend, so the tracked state is left alone.
    AvplaySession.prototype.suspend = function () {
        var self = this;
        return self._enqueue(function () {
            self._call('suspend');
        });
    };

    // A session closed meanwhile (after an error) has nothing to restore; NONE alone is no proof,
    // since the device may report it for a suspended player.
    AvplaySession.prototype.restore = function () {
        var self = this;
        return self._enqueue(function () {
            if (self._tracked === 'NONE') {
                return false;
            }
            self._call('restore');
            return true;
        });
    };

    AvplaySession.prototype._seekNative = function (ms) {
        var self = this;
        return new Promise(function (resolve, reject) {
            var settled = false;
            var timer = null;
            function finish(err) {
                if (settled) {
                    return;
                }
                settled = true;
                self._abortSeek = null;
                window.clearTimeout(timer);
                if (err) {
                    reject(err);
                    return;
                }
                resolve();
            }
            self._call('seekTo', [ms, function () {
                finish(null);
            }, function (e) {
                finish(toError(e));
            }]);
            if (settled) {
                return;
            }
            timer = window.setTimeout(function () {
                log().warn(TAG, 'seek timed out', { ms: self._seekTimeoutMs });
                finish(namedError('TimeoutError', 'seekTo did not call back'));
            }, self._seekTimeoutMs);
            // close is allowed while a seek is unfinished, so teardown must not wait for it;
            // the native callback that arrives later finds the seek settled and is ignored.
            self._abortSeek = function () {
                finish(namedError('AbortError', 'seek superseded'));
            };
        });
    };

    // One pending target at most: a newer seek replaces it, and the replaced callers resolve
    // when the seek that finally runs settles. open() and close() drop the target.
    AvplaySession.prototype.seek = function (ms) {
        var self = this;
        return new Promise(function (resolve, reject) {
            var pending = self._pendingSeek;
            if (pending) {
                pending.superseded.push({ resolve: pending.resolve, reject: pending.reject });
                pending.ms = ms;
                pending.resolve = resolve;
                pending.reject = reject;
                return;
            }
            pending = { ms: ms, resolve: resolve, reject: reject, superseded: [] };
            self._pendingSeek = pending;
            self._enqueue(function () {
                self._pendingSeek = null;
                return self._seekNative(pending.ms);
            }).then(function () {
                pending.superseded.forEach(function (waiter) {
                    waiter.resolve();
                });
                pending.resolve();
            }, function (err) {
                pending.superseded.forEach(function (waiter) {
                    waiter.resolve();
                });
                pending.reject(err);
            });
        });
    };

    // Resolves true when a native close ran. Called from inside a native listener callback, the
    // close runs on the next tick: AVPlay must not be closed from its own callback.
    AvplaySession.prototype.close = function () {
        var self = this;
        self._invalidate();
        if (self._inCallback > 0) {
            return self._enqueue(function () {
                return new Promise(function (resolve, reject) {
                    // A throw here must settle the job, or the queue behind it never runs.
                    window.setTimeout(function () {
                        try {
                            resolve(self._closeNative());
                        } catch (e) {
                            reject(toError(e));
                        }
                    }, 0);
                });
            }, true);
        }
        return self._enqueue(function () {
            return self._closeNative();
        }, true);
    };

    ns.AvplaySession = AvplaySession;
})(window);
