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
    var CONSUMED = [KEY_ENTER, KEY_ESCAPE, KEY_LEFT, KEY_UP, KEY_RIGHT, KEY_DOWN, KEY_BACK];

    var LABELS = {
        title: 'Client settings',
        engine: 'Playback engine',
        preset: 'Compatibility preset',
        fallback: 'Automatic fallback',
        debug: 'Debug logging',
        reset: 'Reset to defaults',
        resetConfirm: 'Reset all client settings to their defaults?',
        footer: 'Changes apply immediately and take effect on the next playback.',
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

    function selectText(requested, effective) {
        var text = requested === 'automatic' ? LABELS.automatic : valueLabel(requested);
        if (effective !== requested) {
            text += ' (' + valueLabel(effective) + ')';
        }
        return text;
    }

    function rowDefs() {
        return [
            {
                id: 'engine', label: LABELS.engine, values: engineValues,
                text: function (s) {
                    var effective = ns.engine ? ns.engine.selected() : s.engine;
                    return selectText(s.engine, effective);
                }
            },
            {
                id: 'preset', label: LABELS.preset, values: presetValues,
                text: function (s) {
                    return selectText(s.preset, ns.settings.resolvePreset(s.preset, userAgent()));
                }
            },
            {
                id: 'fallback', label: LABELS.fallback, bool: true,
                text: function (s) { return s.fallback ? LABELS.on : LABELS.off; }
            },
            {
                id: 'debug', label: LABELS.debug, bool: true,
                text: function (s) { return s.debug ? LABELS.on : LABELS.off; }
            },
            { id: 'reset', label: LABELS.reset, action: true, text: function () { return ''; } }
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

    function refresh() {
        var s = ns.settings.get();
        for (var i = 0; i < state.rows.length; i++) {
            state.rows[i].valueEl.textContent = state.rows[i].def.text(s);
        }
    }

    function focusRow(index) {
        if (index < 0 || index >= state.rows.length) {
            return;
        }
        state.index = index;
        state.rows[index].node.focus();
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
        } else if (code === KEY_LEFT) {
            step(state.rows[state.index], -1);
        } else if (code === KEY_RIGHT) {
            step(state.rows[state.index], 1);
        } else if (code === KEY_ENTER) {
            activate(state.rows[state.index]);
        }
    }

    function build() {
        var root = el('div', 'tizenClientSettings dialog');
        root.appendChild(el('div', 'formDialogHeader', LABELS.title));
        var content = el('div', 'formDialogContent');
        root.appendChild(content);

        var rows = [];
        var defs = rowDefs();
        for (var i = 0; i < defs.length; i++) {
            var node = el('div', 'listItem listItem-border tizenClientSettingsRow');
            node.tabIndex = 0;
            var body = el('div', 'listItemBody');
            body.appendChild(el('div', 'listItemBodyText', defs[i].label));
            var valueEl = el('div', defs[i].action ? 'button-submit' : 'selectContainer');
            if (defs[i].action) {
                valueEl.textContent = defs[i].label;
            }
            body.appendChild(valueEl);
            node.appendChild(body);
            content.appendChild(node);
            rows.push({ def: defs[i], node: node, valueEl: valueEl });
        }
        root.appendChild(el('div', 'tizenClientSettingsFooter', LABELS.footer));
        return { root: root, rows: rows };
    }

    function open() {
        if (state) {
            return;
        }
        var built = build();
        state = {
            root: built.root,
            rows: built.rows,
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
        return rowDefs()[0].text(ns.settings.get());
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
