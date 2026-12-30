(function (window) {
    'use strict';

    var ns = window.JellyfinTizen = window.JellyfinTizen || {};

    var TAG = 'AVPlayTracks';

    // Jellyfin codec names and AVPlay fourCC values are different vocabularies. Only these pairs
    // are known to match, so any other pair is no evidence either way.
    var FOURCC = {
        aac: ['mp4a', 'aac'],
        ac3: ['ac-3', 'ac3'],
        eac3: ['ec-3', 'eac3'],
        mp3: ['mp3', '.mp3']
    };

    function debug(message, data) {
        if (ns.log) {
            ns.log.debug(TAG, message, data);
        }
    }

    function lower(value) {
        return typeof value === 'string' ? value.toLowerCase().trim() : '';
    }

    function isIndex(value) {
        return typeof value === 'number' && value >= 0 && Math.floor(value) === value;
    }

    function splitList(value) {
        var parts = lower(value).split(',');
        var out = [];
        for (var i = 0; i < parts.length; i++) {
            if (parts[i]) {
                out.push(parts[i]);
            }
        }
        return out;
    }

    function overlaps(a, b) {
        for (var i = 0; i < a.length; i++) {
            if (b.indexOf(a[i]) >= 0) {
                return true;
            }
        }
        return false;
    }

    // Same rule as jellyfin-web's includesAny: an empty list matches anything and a leading
    // '-' inverts it, so the player agrees with playbackManager's own profile check.
    function profileMatches(list, search) {
        var raw = lower(list);
        var inverse = raw.charAt(0) === '-';
        var items = splitList(inverse ? raw.substring(1) : raw);
        if (!items.length) {
            return true;
        }
        return overlaps(items, search) !== inverse;
    }

    function playableAudioCodecs(profile, container) {
        var containers = splitList(container);
        var list = profile && profile.DirectPlayProfiles;
        if (!containers.length || !list || typeof list.length !== 'number') {
            return null;
        }
        var out = [];
        for (var i = 0; i < list.length; i++) {
            var entry = list[i];
            if (!entry || entry.Type !== 'Video' || !profileMatches(entry.Container, containers)) {
                continue;
            }
            var codecs = splitList(entry.AudioCodec);
            // An empty AudioCodec allows every codec, which says nothing about AVPlay's track list.
            if (!codecs.length) {
                return null;
            }
            for (var j = 0; j < codecs.length; j++) {
                if (out.indexOf(codecs[j]) < 0) {
                    out.push(codecs[j]);
                }
            }
        }
        return out.length ? out : null;
    }

    function parseExtra(raw) {
        if (typeof raw !== 'string') {
            return null;
        }
        try {
            var parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' ? parsed : null;
        } catch (e) {
            return null;
        }
    }

    // Jellyfin reports ISO 639-2; a TV may report ISO 639-1 or the other 639-2 variant (B/T).
    // Each group is one language; its first code is the one compared.
    var LANGUAGES = [
        ['eng', 'en'], ['ger', 'de', 'deu'], ['fre', 'fr', 'fra'], ['spa', 'es'], ['ita', 'it'],
        ['rus', 'ru'], ['ukr', 'uk'], ['pol', 'pl'], ['dut', 'nl', 'nld'], ['cze', 'cs', 'ces'],
        ['gre', 'el', 'ell'], ['chi', 'zh', 'zho'], ['jpn', 'ja'], ['kor', 'ko'], ['por', 'pt'],
        ['swe', 'sv'], ['dan', 'da'], ['nor', 'no', 'nob', 'nno'], ['fin', 'fi'], ['hun', 'hu'], ['tur', 'tr'],
        ['ara', 'ar'], ['heb', 'he'], ['hin', 'hi'], ['rum', 'ro', 'ron'], ['bul', 'bg'],
        ['hrv', 'hr'], ['srp', 'sr'], ['slo', 'sk', 'slk'], ['slv', 'sl'], ['lit', 'lt'],
        ['lav', 'lv'], ['est', 'et'], ['ice', 'is', 'isl'],
        ['per', 'fa', 'fas'], ['wel', 'cy', 'cym'], ['baq', 'eu', 'eus'], ['alb', 'sq', 'sqi'],
        ['arm', 'hy', 'hye'], ['geo', 'ka', 'kat'], ['mac', 'mk', 'mkd'], ['mao', 'mi', 'mri'],
        ['may', 'ms', 'msa'], ['bur', 'my', 'mya'], ['tib', 'bo', 'bod']
    ];
    // ISO 639-2 codes that name no single spoken language.
    var NO_LANGUAGE = ['und', 'zxx', 'mis'];
    // Never equal to a code, so a value that is not a language makes the pair conflict.
    var INVALID = {};
    var CANONICAL = {};
    (function () {
        for (var i = 0; i < LANGUAGES.length; i++) {
            for (var j = 0; j < LANGUAGES[i].length; j++) {
                CANONICAL[LANGUAGES[i][j]] = LANGUAGES[i][0];
            }
        }
    })();

    function canonical(code) {
        return Object.prototype.hasOwnProperty.call(CANONICAL, code) ? CANONICAL[code] : '';
    }

    // Returns '' for no language, a canonical code, the cleaned string when the table cannot
    // resolve it, or INVALID for a value that is no string at all.
    function language(value) {
        if (value === null || value === undefined) {
            return '';
        }
        if (typeof value !== 'string') {
            return INVALID;
        }
        var cleaned = lower(value);
        if (!cleaned || NO_LANGUAGE.indexOf(cleaned) >= 0) {
            return '';
        }
        return canonical(cleaned) || canonical(cleaned.split(/[-_]/)[0]) || cleaned;
    }

    // Values the table cannot resolve to one language are compared as written, so anything
    // other than an identical string conflicts: a wrong audio language is worse than
    // playbackManager asking the server for the stream.
    function languagesConflict(a, b) {
        if (!a || !b) {
            return false;
        }
        return a === INVALID || b === INVALID || a !== b;
    }

    function codecsConflict(codec, fourCC) {
        var known = FOURCC[codec];
        if (!known || !fourCC) {
            return false;
        }
        var allKnown = [];
        for (var key in FOURCC) {
            if (Object.prototype.hasOwnProperty.call(FOURCC, key)) {
                allKnown = allKnown.concat(FOURCC[key]);
            }
        }
        return allKnown.indexOf(fourCC) >= 0 && known.indexOf(fourCC) < 0;
    }

    function isArray(value) {
        return Object.prototype.toString.call(value) === '[object Array]';
    }

    // AVPlay may leave out streams it cannot decode (jellyfin-tizen#214), so only Jellyfin
    // streams in playable codecs take part in the pairing by order.
    function mapAudio(mediaStreams, nativeTracks, playableCodecs) {
        if (!isArray(mediaStreams) || !isArray(nativeTracks) || !isArray(playableCodecs)) {
            return null;
        }
        var playable = [];
        var i;
        for (i = 0; i < playableCodecs.length; i++) {
            playable.push(lower(playableCodecs[i]));
        }
        var jellyfin = [];
        for (i = 0; i < mediaStreams.length; i++) {
            var stream = mediaStreams[i];
            if (stream && stream.Type === 'Audio' && playable.indexOf(lower(stream.Codec)) >= 0) {
                jellyfin.push(stream);
            }
        }
        var native = [];
        for (i = 0; i < nativeTracks.length; i++) {
            if (nativeTracks[i] && nativeTracks[i].type === 'AUDIO') {
                native.push(nativeTracks[i]);
            }
        }
        if (!jellyfin.length || jellyfin.length !== native.length) {
            debug('audio track count mismatch', { jellyfin: jellyfin.length, native: native.length });
            return null;
        }
        var byJellyfinIndex = {};
        for (i = 0; i < jellyfin.length; i++) {
            var extra = parseExtra(native[i].extra_info);
            if (!extra || !isIndex(jellyfin[i].Index) || !isIndex(native[i].index)) {
                debug('audio track unreadable', { position: i });
                return null;
            }
            var codec = lower(jellyfin[i].Codec);
            if (languagesConflict(language(jellyfin[i].Language), language(extra.language))
                || codecsConflict(codec, lower(extra.fourCC))) {
                debug('audio track mismatch', { position: i, codec: codec });
                return null;
            }
            byJellyfinIndex[jellyfin[i].Index] = native[i].index;
        }
        return { byJellyfinIndex: byJellyfinIndex };
    }

    ns.avplayTracks = {
        mapAudio: mapAudio,
        playableAudioCodecs: playableAudioCodecs
    };
})(window);
