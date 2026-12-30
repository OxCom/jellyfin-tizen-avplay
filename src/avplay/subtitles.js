(function (window) {
    'use strict';

    var ns = window.JellyfinTizen = window.JellyfinTizen || {};

    var TICKS_PER_MS = 10000;
    var MAX_TEXT_LENGTH = 2000;

    // Same values as jellyfin-web's subtitleappearancehelper, so the overlay matches the HTML player.
    var TEXT_SIZES = {
        smaller: '.8em',
        small: 'inherit',
        medium: '1.36em',
        large: '1.72em',
        larger: '2em',
        extralarge: '2.2em'
    };
    var SHADOWS = {
        raised: '-0.04em -0.04em #fff, 0px -0.04em #fff, -0.04em 0px #fff, 0.04em 0.04em #000, 0px 0.04em #000, 0.04em 0px #000',
        depressed: '0.04em 0.04em #fff, 0px 0.04em #fff, 0.04em 0px #fff, -0.04em -0.04em #000, 0px -0.04em #000, -0.04em 0px #000',
        uniform: '#000 0px 0.03em, #000 0px -0.03em, #000 0px 0.05em, #000 0px -0.05em, #000 0.03em 0px, #000 -0.03em 0px, #000 0.03em 0.03em, #000 -0.03em 0.03em, #000 0.03em -0.03em, #000 -0.03em -0.03em, #000 0.03em 0.05em, #000 -0.03em 0.05em, #000 0.03em -0.05em, #000 -0.03em -0.05em, #000 0.05em 0px, #000 -0.05em 0px, #000 0.05em 0.03em, #000 -0.05em 0.03em, #000 0.05em -0.03em, #000 -0.05em -0.03em',
        none: 'none',
        dropshadow: '#000000 0px 0px 7px'
    };

    function has(map, key) {
        return typeof key === 'string' && Object.prototype.hasOwnProperty.call(map, key);
    }

    function subtitleStyle(appearance) {
        var a = appearance && typeof appearance === 'object' ? appearance : {};
        return {
            fontSize: TEXT_SIZES[has(TEXT_SIZES, a.textSize) ? a.textSize : 'medium'],
            color: typeof a.textColor === 'string' && a.textColor ? a.textColor : '#ffffff',
            backgroundColor: typeof a.textBackground === 'string' && a.textBackground ? a.textBackground : 'transparent',
            textShadow: SHADOWS[has(SHADOWS, a.dropShadow) ? a.dropShadow : 'dropshadow']
        };
    }

    // Mirrors jellyfin-web's normalizeTrackEventText, plus plain-text removal of SRT/VTT tags because
    // the overlay never parses markup.
    function normalizeText(text) {
        // The cap bounds regex work on hostile input; real cues are far shorter.
        return String(text).slice(0, MAX_TEXT_LENGTH)
            .replace(/\r/g, '')
            .replace(/\{\\[^{}]*\}/g, '')
            .replace(/\\n/gi, '\n')
            .replace(/<\/?[a-zA-Z][^<>]*>/g, '');
    }

    function normalize(trackEvents) {
        var list = [];
        if (!trackEvents || typeof trackEvents.length !== 'number') {
            return list;
        }
        for (var i = 0; i < trackEvents.length; i++) {
            var e = trackEvents[i];
            if (!e || typeof e.Text !== 'string') {
                continue;
            }
            var start = Number(e.StartPositionTicks);
            var end = Number(e.EndPositionTicks);
            if (isNaN(start) || isNaN(end)) {
                continue;
            }
            var text = normalizeText(e.Text);
            if (!text) {
                continue;
            }
            list.push({ start: start, end: end, text: text });
        }
        return list;
    }

    function SubtitleOverlay(container) {
        // Outer keeps the base font size; the em sizes from the user's settings apply to the inner
        // element, as in jellyfin-web's .videoSubtitles / .videoSubtitlesInner.
        var outer = window.document.createElement('div');
        outer.className = 'avplay-subtitles';
        var el = window.document.createElement('div');
        el.className = 'avplay-subtitles-text';
        el.style.display = 'none';
        outer.appendChild(el);
        container.appendChild(outer);

        var events = [];
        var offsetTicks = 0;
        var lastPosition = null;
        var shownText = '';
        var destroyed = false;

        function render(text) {
            if (text === shownText) {
                return;
            }
            shownText = text;
            while (el.firstChild) {
                el.removeChild(el.firstChild);
            }
            if (!text) {
                el.style.display = 'none';
                return;
            }
            var lines = text.split(/\r?\n/);
            for (var i = 0; i < lines.length; i++) {
                if (i > 0) {
                    el.appendChild(window.document.createElement('br'));
                }
                el.appendChild(window.document.createTextNode(lines[i]));
            }
            el.style.display = '';
        }

        function textAt(position) {
            // jellyfin-web subtracts the offset from each event's times: a positive offset shows text earlier.
            var shifted = position + offsetTicks;
            var parts = [];
            for (var i = 0; i < events.length; i++) {
                if (shifted >= events[i].start && shifted < events[i].end) {
                    parts.push(events[i].text);
                }
            }
            return parts.join('\n');
        }

        function refresh() {
            if (destroyed) {
                return;
            }
            render(lastPosition === null ? '' : textAt(lastPosition));
        }

        this.load = function (trackEvents) {
            events = normalize(trackEvents);
            refresh();
        };

        this.update = function (positionTicks) {
            var p = Number(positionTicks);
            if (isNaN(p)) {
                return;
            }
            lastPosition = p;
            refresh();
        };

        this.setOffsetMs = function (ms) {
            var n = Number(ms);
            offsetTicks = isNaN(n) ? 0 : n * TICKS_PER_MS;
            refresh();
        };

        this.setStyle = function (style) {
            if (destroyed || !style) {
                return;
            }
            var keys = ['fontSize', 'color', 'backgroundColor', 'textShadow'];
            for (var i = 0; i < keys.length; i++) {
                if (typeof style[keys[i]] === 'string') {
                    el.style[keys[i]] = style[keys[i]];
                }
            }
        };

        this.clear = function () {
            events = [];
            lastPosition = null;
            if (!destroyed) {
                render('');
            }
        };

        this.destroy = function () {
            if (destroyed) {
                return;
            }
            events = [];
            destroyed = true;
            if (outer.parentNode) {
                outer.parentNode.removeChild(outer);
            }
        };
    }

    ns.SubtitleOverlay = SubtitleOverlay;
    ns.subtitleStyle = subtitleStyle;
})(window);
