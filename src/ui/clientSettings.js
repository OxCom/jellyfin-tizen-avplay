(function (window) {
    'use strict';

    var ns = window.JellyfinTizen = window.JellyfinTizen || {};

    var KEY_ENTER = 13;
    var KEY_ESCAPE = 27;
    var KEY_LEFT = 37;
    var KEY_UP = 38;
    var KEY_RIGHT = 39;
    var KEY_DOWN = 40;
    var KEY_BACK = 10009;
    var KEY_TAB = 9;
    var CONSUMED = [KEY_ENTER, KEY_ESCAPE, KEY_LEFT, KEY_UP, KEY_RIGHT, KEY_DOWN, KEY_BACK, KEY_TAB];

    var LABELS = {
        title: 'Client settings',
        engine: 'Playback engine',
        preset: 'Compatibility preset',
        fallback: 'Automatic fallback',
        debug: 'Debug logging',
        reset: 'Reset to defaults',
        resetConfirm: 'Reset all client settings to their defaults?',
        // Plain words: the Tizen 2.3 system font may lack arrow glyphs. The back arrow is CSS-drawn.
        hint: 'Left/Right change \u00b7 Up/Down move \u00b7 Back close',
        back: 'Back',
        prev: '\u2039',
        next: '\u203a',
        descriptions: {
            engine: 'Used for video on this TV',
            preset: 'Codecs requested from the server',
            fallback: 'Switch engine if playback fails',
            debug: 'For troubleshooting only'
        },
        on: 'On',
        off: 'Off',
        automatic: 'Automatic',
        values: {
            html5: 'HTML5',
            avplay: 'AVPlay',
            mse: 'MSE',
            auto: 'Automatic',
            legacy: 'Samsung Legacy',
            modern: 'Samsung Modern',
            compat: 'Compatibility'
        }
    };

    // mse stays hidden until phase D.
    var HIDDEN_ENGINES = ['mse'];

    // The Playback preferences page of jellyfin-web release-12.z (user/playback/index.html).
    var PLAYBACK_PAGE_ID = 'languagePreferencesPage';
    var ENTRY_CLASS = 'tizenPlaybackEngine';
    var FOCUSED = 'tizenClientSettings-focused';

    var confirmFn = null;
    var state = null;
    var entrySummary = null;

    function valueLabel(value) {
        return LABELS.values[value] || String(value);
    }

    function engineValues() {
        return ns.settings.fields.engine.values.filter(function (v) {
            return HIDDEN_ENGINES.indexOf(v) < 0;
        });
    }

    function presetValues() {
        return ns.settings.fields.preset.values;
    }

    function userAgent() {
        return window.navigator && window.navigator.userAgent;
    }

    // Requested value label, plus the effective one in parentheses when it differs ('' otherwise).
    function choiceParts(requested, effective) {
        return {
            current: requested === 'automatic' ? LABELS.automatic : valueLabel(requested),
            effective: effective !== requested ? '(' + valueLabel(effective) + ')' : ''
        };
    }

    function selectText(requested, effective) {
        var parts = choiceParts(requested, effective);
        return parts.effective ? parts.current + ' ' + parts.effective : parts.current;
    }

    function rowDefs() {
        return [
            {
                id: 'engine', label: LABELS.engine, values: engineValues,
                pair: function (s) { return [s.engine, ns.engine ? ns.engine.selected() : s.engine]; }
            },
            {
                id: 'preset', label: LABELS.preset, values: presetValues,
                pair: function (s) { return [s.preset, ns.settings.resolvePreset(s.preset, userAgent())]; }
            },
            { id: 'fallback', label: LABELS.fallback, bool: true },
            { id: 'debug', label: LABELS.debug, bool: true },
            { id: 'reset', label: LABELS.reset, action: true }
        ];
    }

    function el(tag, className, text) {
        var node = window.document.createElement(tag);
        if (className) {
            node.className = className;
        }
        if (text) {
            node.textContent = text;
        }
        return node;
    }

    // className string ops: WebKit-safe and no classList needed.
    function setClass(node, cls, on) {
        var list = node.className ? node.className.split(' ') : [];
        var at = list.indexOf(cls);
        if (on && at < 0) {
            list.push(cls);
        } else if (!on && at >= 0) {
            list.splice(at, 1);
        }
        node.className = list.join(' ');
    }

    function refresh() {
        var s = ns.settings.get();
        for (var i = 0; i < state.rows.length; i++) {
            var row = state.rows[i];
            if (row.def.bool) {
                setClass(row.switchEl, 'tizenClientSettingsSwitch-on', !!s[row.def.id]);
            } else if (row.def.pair) {
                var pair = row.def.pair(s);
                var parts = choiceParts(pair[0], pair[1]);
                row.currentEl.textContent = parts.current;
                row.effectiveEl.textContent = parts.effective;
                // A class, not :empty: old WebKit may not restyle :empty after a text change.
                setClass(row.effectiveEl, 'tizenClientSettingsEffective-empty', !parts.effective);
            }
        }
    }

    function markRow(index) {
        setClass(state.rows[state.index].node, FOCUSED, false);
        state.index = index;
        setClass(state.rows[index].node, FOCUSED, true);
    }

    function focusRow(index) {
        if (index < 0 || index >= state.rows.length) {
            return;
        }
        markRow(index);
        state.rows[index].node.focus();
    }

    // A pointer can focus a row directly; keys must then act on that row.
    function onFocusIn(event) {
        if (!state) {
            return;
        }
        for (var i = 0; i < state.rows.length; i++) {
            if (state.rows[i].node === event.target) {
                markRow(i);
                return;
            }
        }
    }

    function persist(name, value) {
        var patch = {};
        patch[name] = value;
        ns.settings.set(patch);
        if (name === 'debug' && ns.log) {
            ns.log.setEnabled(value);
        }
    }

    function step(row, direction) {
        var def = row.def;
        var s = ns.settings.get();
        if (def.bool) {
            persist(def.id, !s[def.id]);
        } else if (def.values) {
            var list = def.values();
            var at = list.indexOf(s[def.id]);
            var next = at < 0 ? (direction < 0 ? list.length - 1 : 0) : (at + direction + list.length) % list.length;
            persist(def.id, list[next]);
        } else {
            return;
        }
        refresh();
    }

    // jellyfin-web confirm resolves undefined on OK and rejects on Cancel; window.confirm returns a boolean.
    function askConfirm(text) {
        return Promise.resolve().then(function () {
            return confirmFn ? confirmFn(text) : window.confirm(text);
        }).then(function (value) {
            return value !== false;
        }, function () {
            return false;
        });
    }

    function resetDefaults() {
        var current = state;
        if (current.confirming) {
            return;
        }
        current.confirming = true;
        askConfirm(LABELS.resetConfirm).then(function (ok) {
            current.confirming = false;
            if (state !== current) {
                return;
            }
            if (ok) {
                var fresh = ns.settings.reset();
                if (ns.log) {
                    ns.log.setEnabled(fresh.debug);
                }
                refresh();
            }
            focusRow(current.index);
        });
    }

    function activate(row) {
        if (row.def.action) {
            resetDefaults();
        } else {
            step(row, 1);
        }
    }

    function onKeyDown(event) {
        var code = event.keyCode;
        if (state.confirming) {
            return;
        }
        if (CONSUMED.indexOf(code) < 0) {
            return;
        }
        event.stopPropagation();
        event.preventDefault();
        if (code === KEY_BACK || code === KEY_ESCAPE) {
            close();
        } else if (code === KEY_UP) {
            focusRow(state.index - 1);
        } else if (code === KEY_DOWN) {
            focusRow(state.index + 1);
        } else if (code === KEY_TAB) {
            // Tab would leave the card for the page behind the scrim.
            focusRow(state.index + (event.shiftKey ? -1 : 1));
        } else if (window.document.activeElement === state.back) {
            // On the back control Enter closes; Left/Right must not step the row marked behind it.
            if (code === KEY_ENTER) {
                close();
            }
        } else if (code === KEY_LEFT) {
            step(state.rows[state.index], -1);
        } else if (code === KEY_RIGHT) {
            step(state.rows[state.index], 1);
        } else if (code === KEY_ENTER) {
            activate(state.rows[state.index]);
        }
    }

    function buildValue(def, row) {
        var value = el('div', 'tizenClientSettingsValue');
        if (def.bool) {
            row.switchEl = value.appendChild(el('div', 'tizenClientSettingsSwitch'));
        } else {
            value.appendChild(el('span', 'tizenClientSettingsChevron', LABELS.prev));
            row.currentEl = value.appendChild(el('span', 'tizenClientSettingsCurrent'));
            row.effectiveEl = value.appendChild(el('span', 'tizenClientSettingsEffective'));
            value.appendChild(el('span', 'tizenClientSettingsChevron', LABELS.next));
        }
        return value;
    }

    // Scrim > card > header (back control, title) / content (setting rows) / footer (hint, Reset).
    // The Reset button is the last keyboard target after the setting rows.
    function build() {
        var root = el('div', 'tizenClientSettings');
        var card = root.appendChild(el('div', 'tizenClientSettingsCard'));
        var header = card.appendChild(el('div', 'tizenClientSettingsHeader'));
        var back = header.appendChild(el('button', 'tizenClientSettingsBack'));
        back.setAttribute('type', 'button');
        back.setAttribute('aria-label', LABELS.back);
        // Pointer and Enter only: out of the tab order, like it is out of the Up/Down order.
        back.tabIndex = -1;
        back.addEventListener('click', function () { close(); });
        header.appendChild(el('span', 'tizenClientSettingsTitle', LABELS.title));
        var content = card.appendChild(el('div', 'tizenClientSettingsContent'));
        var footer = el('div', 'tizenClientSettingsFooter');
        footer.appendChild(el('span', 'tizenClientSettingsHint', LABELS.hint));

        var rows = [];
        var defs = rowDefs();
        for (var i = 0; i < defs.length; i++) {
            var def = defs[i];
            var row = { def: def };
            if (def.action) {
                row.node = footer.appendChild(el('div', 'tizenClientSettingsReset', def.label));
            } else {
                row.node = el('div', 'tizenClientSettingsRow tizenClientSettingsRow-' + (def.bool ? 'bool' : 'choice'));
                var text = row.node.appendChild(el('div', 'tizenClientSettingsText'));
                text.appendChild(el('div', 'tizenClientSettingsLabel', def.label));
                text.appendChild(el('div', 'tizenClientSettingsDesc', LABELS.descriptions[def.id]));
                row.node.appendChild(buildValue(def, row));
                content.appendChild(row.node);
            }
            row.node.tabIndex = 0;
            rows.push(row);
        }
        card.appendChild(footer);
        root.addEventListener('focusin', onFocusIn);
        return { root: root, rows: rows, back: back };
    }

    function open() {
        if (state) {
            return;
        }
        var built = build();
        state = {
            root: built.root,
            rows: built.rows,
            back: built.back,
            index: 0,
            previous: window.document.activeElement
        };
        window.document.body.appendChild(state.root);
        window.document.addEventListener('keydown', onKeyDown, true);
        refresh();
        focusRow(0);
    }

    function close() {
        if (!state) {
            return;
        }
        var closing = state;
        state = null;
        window.document.removeEventListener('keydown', onKeyDown, true);
        if (closing.root.parentNode) {
            closing.root.parentNode.removeChild(closing.root);
        }
        refreshEntry();
        var target = closing.previous;
        if (!target || typeof target.focus !== 'function' || !target.parentNode) {
            target = window.document.body;
        }
        if (target && typeof target.focus === 'function') {
            target.focus();
        }
    }

    function engineSummary() {
        var pair = rowDefs()[0].pair(ns.settings.get());
        return selectText(pair[0], pair[1]);
    }

    function refreshEntry() {
        if (entrySummary) {
            entrySummary.textContent = engineSummary();
        }
    }

    function buildEntry() {
        var section = el('div', 'verticalSection verticalSection-extrabottompadding ' + ENTRY_CLASS);
        section.appendChild(el('h2', 'sectionTitle', LABELS.title));
        // Same markup as jellyfin-web's own settings links: a bordered button around a listItem.
        var button = el('button', 'emby-button listItem-border show-focus tizenPlaybackEngineButton');
        button.setAttribute('type', 'button');
        var item = el('div', 'listItem');
        var body = el('div', 'listItemBody');
        body.appendChild(el('div', 'listItemBodyText', LABELS.engine));
        entrySummary = el('div', 'listItemBodyText secondary', engineSummary());
        body.appendChild(entrySummary);
        item.appendChild(body);
        button.appendChild(item);
        button.addEventListener('click', open);
        section.appendChild(button);
        return section;
    }

    // jellyfin-web has no hook for client rows on its Playback page, so the entry goes in
    // above the page's settings form whenever that page is shown.
    function onViewShow(e) {
        var view = e && e.target;
        if (!view || view.id !== PLAYBACK_PAGE_ID || typeof view.querySelector !== 'function') {
            return;
        }
        var container = view.querySelector('.settingsContainer');
        if (!container || !container.parentNode) {
            return;
        }
        // A re-shown view keeps its entry: viewManager restores focus before viewshow.
        if (view.querySelector('.' + ENTRY_CLASS)) {
            refreshEntry();
            return;
        }
        container.parentNode.insertBefore(buildEntry(), container);
    }

    function setConfirm(fn) {
        confirmFn = typeof fn === 'function' ? fn : null;
    }

    // viewshow bubbles from each page (jellyfin-web viewManager), and this script loads first.
    if (window.document && typeof window.document.addEventListener === 'function') {
        window.document.addEventListener('viewshow', onViewShow);
    }

    ns.clientSettings = {
        open: open,
        close: close,
        setConfirm: setConfirm
    };
})(window);
