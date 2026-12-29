import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {readKey, storeKey} from './core/ai.js';
import {daemonRunning, call} from './core/dbus.js';
import {formatBytes} from './core/format.js';
import {HistoryStore} from './core/store.js';

function switchRow(settings, key, title, subtitle = '') {
    const row = new Adw.SwitchRow({title, subtitle});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function spinRow(settings, key, title, min, max, subtitle = '') {
    const row = Adw.SpinRow.new_with_range(min, max, 1);
    row.title = title;
    row.subtitle = subtitle;
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function entryRow(settings, key, title) {
    const row = new Adw.EntryRow({title, text: settings.get_string(key), show_apply_button: true});
    row.connect('apply', () => settings.set_string(key, row.text.trim()));
    settings.connect(`changed::${key}`, () => {
        if (row.text !== settings.get_string(key))
            row.text = settings.get_string(key);
    });
    return row;
}

// A combo for a string-enum key: shows `labels`, stores the matching `values`.
function comboRow(settings, key, title, values, labels, subtitle = '') {
    const row = new Adw.ComboRow({title, subtitle, model: Gtk.StringList.new(labels)});
    row.selected = Math.max(0, values.indexOf(settings.get_string(key)));
    row.connect('notify::selected', () => settings.set_string(key, values[row.selected]));
    settings.connect(`changed::${key}`, () => {
        row.selected = Math.max(0, values.indexOf(settings.get_string(key)));
    });
    return row;
}

// A color picker (with transparency) for a key holding a CSS color string.
function colorRow(settings, key, title) {
    const row = new Adw.ActionRow({title});
    const button = new Gtk.ColorDialogButton({dialog: new Gtk.ColorDialog({with_alpha: true}), valign: Gtk.Align.CENTER});
    const load = () => {
        const rgba = new Gdk.RGBA();
        if (rgba.parse(settings.get_string(key)))
            button.rgba = rgba;
    };
    load();
    button.connect('notify::rgba', () => {
        const css = button.rgba.to_string();
        if (css !== settings.get_string(key))
            settings.set_string(key, css);
    });
    settings.connect(`changed::${key}`, load);
    row.add_suffix(button);
    row.activatable_widget = button;
    return row;
}

// A switch that opens up to the rule's thresholds.
function ruleRow(settings, key, title, subtitle, rows) {
    const row = new Adw.ExpanderRow({title, subtitle, show_enable_switch: true});
    settings.bind(key, row, 'enable-expansion', Gio.SettingsBindFlags.DEFAULT);
    for (const r of rows)
        row.add_row(r);
    return row;
}

function group(title, rows, description = '') {
    const g = new Adw.PreferencesGroup({title, description});
    for (const r of rows)
        g.add(r);
    return g;
}

function doc(title, text) {
    return new Adw.ActionRow({title, subtitle: text});
}

function flatButton(label, onClick, classes = []) {
    const b = new Gtk.Button({label, valign: Gtk.Align.CENTER, css_classes: classes});
    b.connect('clicked', onClick);
    return b;
}

const HISTORY_TEXT = {
    session: 'Kept in memory by vigild while you are logged in (up to 48 hours). Nothing is written to disk. ' +
        'Lost at logout or when vigild restarts, so it can’t answer “what happened overnight?”.',
    disk: 'One small file per hour in ~/.local/state/vigil/history, readable only by you, deleted after the retention period. ' +
        'Survives logout and restarts, so `vigil history --since 12h` works. Command lines are stored too: Vigil masks ' +
        'passwords, tokens and keys before writing, but anything else you type on a command line ends up on disk.',
};

export default class VigilPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const s = this.getSettings();
        window.set_default_size(620, 780);
        window.search_enabled = true;

        // ---- General ----
        const general = new Adw.PreferencesPage({title: 'General', icon_name: 'utilities-system-monitor-symbolic'});
        general.add(group('Top bar', [
            switchRow(s, 'panel-show-cpu', 'CPU usage'),
            switchRow(s, 'panel-show-memory', 'Memory usage'),
            switchRow(s, 'panel-show-swap', 'Swap usage'),
            spinRow(s, 'refresh-interval', 'Update every (seconds)', 1, 30),
        ]));

        const colorBy = comboRow(s, 'color-by', 'Color by', ['combined', 'pressure', 'usage'], ['Everything', 'Pressure', 'Usage %'],
            'Everything (recommended): the worst of pressure, usage and alerts. Pressure is the share of the last minute programs ' +
            'spent stalled on memory or a CPU; it is exact but only rises once the machine is already struggling. Usage shows ' +
            'trouble coming: memory in use (not counting cache the kernel can drop) and swap.');
        const pressure = group('Pressure levels', [
            spinRow(s, 'pressure-memory-warning', 'Warning: waiting on memory (%)', 1, 100),
            spinRow(s, 'pressure-memory-danger', 'Danger: waiting on memory (%)', 1, 100),
            spinRow(s, 'pressure-memory-full-danger', 'Danger: everything stalled on memory (%)', 1, 100),
            spinRow(s, 'pressure-cpu-warning', 'Warning: waiting for a CPU (%)', 1, 100),
            spinRow(s, 'swap-in-warning', 'Warning: reading back from swap faster than (KiB/s)', 64, 1048576),
            spinRow(s, 'swap-in-seconds', '…for at least (seconds)', 0, 600),
        ], 'Percentages are of the last minute. Without kernel pressure data (PSI), usage percentages are used instead.');
        const usage = group('Usage levels', [
            spinRow(s, 'warning-level', 'Warning at (%)', 10, 100),
            spinRow(s, 'danger-level', 'Danger at (%)', 10, 100),
            switchRow(s, 'alert-memory', 'Memory counts'),
            switchRow(s, 'alert-swap', 'Swap counts'),
            switchRow(s, 'alert-cpu', 'CPU counts', 'Averaged over about 10 seconds, so short bursts don’t trigger it'),
        ]);
        const syncMode = () => {
            const mode = s.get_string('color-by');
            pressure.visible = mode !== 'usage';
            usage.visible = mode !== 'pressure';
        };
        s.connect('changed::color-by', syncMode);
        syncMode();
        general.add(group('Status', [colorBy,
            switchRow(s, 'alert-detections', 'Alerts count', 'Long-running load or a runaway process turns the top bar amber')]));
        general.add(pressure);
        general.add(usage);

        const reset = new Gtk.Button({label: 'Reset colors', valign: Gtk.Align.CENTER, css_classes: ['flat']});
        reset.connect('clicked', () => ['color-normal', 'color-warning', 'color-danger'].forEach(k => s.reset(k)));
        const colors = group('Status colors', [
            colorRow(s, 'color-normal', 'Normal'),
            colorRow(s, 'color-warning', 'Warning'),
            colorRow(s, 'color-danger', 'Danger'),
        ], 'The top bar always has a background, so its state is visible at a glance.');
        colors.header_suffix = reset;
        general.add(colors);
        window.add(general);

        // ---- Menu ----
        const menu = new Adw.PreferencesPage({title: 'Menu', icon_name: 'view-list-symbolic'});
        menu.add(group('Apps view', [
            comboRow(s, 'menu-view', 'Open on', ['apps', 'processes'], ['Apps', 'Processes']),
            comboRow(s, 'group-sort', 'Sort by', ['auto', 'cpu', 'memory', 'swap'], ['Auto', 'CPU', 'Memory', 'Swap']),
            spinRow(s, 'menu-group-count', 'Listed before “Show all”', 3, 30),
        ], 'Auto sorts by memory when memory is the problem, by CPU otherwise. Click the arrow beside an app, container or terminal tab to see what runs inside it.'));
        menu.add(group('Processes view', [
            spinRow(s, 'menu-process-count', 'Processes listed', 3, 20),
            comboRow(s, 'process-sort', 'Sort by', ['cpu', 'memory'], ['CPU', 'Memory']),
        ], 'Only your own processes.'));
        menu.add(group('Actions', [
            switchRow(s, 'confirm-kill', 'Confirm before acting', 'Pause, End, Kill, Stop and Restart need a second click within 3 seconds'),
            switchRow(s, 'menu-show-verse', 'Show the verse in the menu'),
        ], 'Desktop essentials (GNOME Shell, audio, session services), system services and other users’ processes are never offered actions.'));
        window.add(menu);

        // ---- Alerts ----
        const alerts = new Adw.PreferencesPage({title: 'Alerts', icon_name: 'dialog-warning-symbolic'});
        alerts.add(group('Rules', [
            ruleRow(s, 'detect-sustained', 'Long-running load', 'Something busy for a long time, e.g. a worker stuck in a loop', [
                spinRow(s, 'sustained-percent', 'Average CPU (100 = one core)', 5, 1000),
                spinRow(s, 'sustained-minutes', 'For at least (minutes)', 1, 240),
            ]),
            ruleRow(s, 'detect-growth', 'Steady memory growth', 'Memory that keeps rising, the usual sign of a leak', [
                spinRow(s, 'growth-mb', 'Grown by at least (MB)', 50, 65536),
                spinRow(s, 'growth-percent', 'And by at least (%)', 5, 1000),
                spinRow(s, 'growth-minutes', 'Within (minutes)', 5, 720),
            ]),
            ruleRow(s, 'detect-runaway', 'Runaway process', 'One process on a full core', [
                spinRow(s, 'runaway-percent', 'CPU above (100 = one core)', 50, 1000),
                spinRow(s, 'runaway-minutes', 'For at least (minutes)', 1, 60),
            ]),
            switchRow(s, 'detect-swap-holders', 'Swap holders', 'Under memory pressure, name what holds the most swap'),
            switchRow(s, 'detect-new-heavy', 'New and heavy', 'Something that started in the last 5 minutes and is already among the top three'),
        ], 'Alerts need history: with vigild running they cover days, without it the last 2 hours while you are logged in.'));
        const quiet = ruleRow(s, 'quiet-hours', 'Quiet hours', 'No notifications in these hours (alerts still show in the menu)', [
            spinRow(s, 'quiet-start', 'From (hour)', 0, 23),
            spinRow(s, 'quiet-end', 'Until (hour)', 0, 23),
        ]);
        alerts.add(group('Notifications', [
            switchRow(s, 'notifications', 'Send notifications'),
            spinRow(s, 'notify-interval-minutes', 'At most one per app in (minutes)', 1, 1440),
            quiet,
        ]));
        const ignored = new Adw.PreferencesGroup({title: 'Ignored',
            description: 'Never alerted on. Add from an alert’s Ignore button, or `vigil ignore <name>`.'});
        const ignoredRows = [];
        const syncIgnored = () => {
            ignoredRows.splice(0).forEach(r => ignored.remove(r));
            const list = s.get_strv('ignored-groups');
            if (!list.length) {
                const r = new Adw.ActionRow({title: 'Nothing is ignored'});
                ignored.add(r);
                ignoredRows.push(r);
            }
            for (const identity of list) {
                const r = new Adw.ActionRow({title: identity});
                r.add_suffix(flatButton('Remove', () => s.set_strv('ignored-groups', s.get_strv('ignored-groups').filter(x => x !== identity)), ['flat']));
                ignored.add(r);
                ignoredRows.push(r);
            }
        };
        s.connect('changed::ignored-groups', syncIgnored);
        syncIgnored();
        alerts.add(ignored);
        window.add(alerts);

        // ---- History ----
        const history = new Adw.PreferencesPage({title: 'History', icon_name: 'document-open-recent-symbolic'});
        const store = new HistoryStore();
        const modeText = new Gtk.Label({wrap: true, xalign: 0, css_classes: ['dim-label'], margin_top: 6, margin_bottom: 6,
            margin_start: 12, margin_end: 12});
        const usageRow = new Adw.ActionRow({title: 'On disk'});
        const clear = flatButton('Clear history now', () => {
            if (daemonRunning())
                call('ClearHistory').catch(() => store.clear()).finally(syncHistory);
            else {
                store.clear();
                syncHistory();
            }
        }, ['destructive-action']);
        usageRow.add_suffix(clear);
        const retention = spinRow(s, 'history-retention-days', 'Keep saved history for (days)', 1, 90);
        const syncHistory = () => {
            const mode = s.get_string('history-mode');
            modeText.label = HISTORY_TEXT[mode];
            retention.sensitive = mode === 'disk';
            const u = store.usage();
            usageRow.subtitle = u.files
                ? `${formatBytes(u.bytes)} in ${u.files} hourly file${u.files === 1 ? '' : 's'}` +
                  (u.perDay ? ` · about ${formatBytes(u.perDay)} a day at the current rate` : '')
                : 'Nothing saved';
        };
        s.connect('changed::history-mode', syncHistory);
        const modeGroup = group('Where history lives', [
            comboRow(s, 'history-mode', 'History', ['session', 'disk'], ['This session only (default)', 'Saved to disk']),
        ]);
        modeGroup.add(modeText);
        history.add(modeGroup);
        history.add(group('Saved history', [retention, usageRow]));

        const daemonRow = new Adw.ActionRow({title: 'vigild'});
        const vigil = GLib.find_program_in_path('vigil');
        const syncDaemon = () => {
            const up = daemonRunning();
            daemonRow.subtitle = up ? 'Running: history and alerts continue when the menu is closed.'
                : vigil ? 'Not running. Without it, alerts only use what the extension saw since login.'
                    : 'Not installed. Run ./install.sh --all from the Vigil folder to add the CLI and vigild.';
        };
        if (vigil) {
            daemonRow.add_suffix(flatButton('Start with my session', () => {
                try {
                    Gio.Subprocess.new([vigil, 'install-service'], Gio.SubprocessFlags.NONE).wait_async(null, () => syncDaemon());
                } catch {}
            }));
        }
        syncDaemon();
        syncHistory();
        history.add(group('Background service', [daemonRow,
            switchRow(s, 'use-daemon', 'Use vigild when it runs', 'Off: the extension samples by itself, as if vigild weren’t there')]));
        window.add(history);

        // ---- Desktop ----
        const desktop = new Adw.PreferencesPage({title: 'Desktop', icon_name: 'user-desktop-symbolic'});
        desktop.add(group('Desktop card', [
            switchRow(s, 'desktop-widget', 'Show on the desktop'),
            comboRow(s, 'desktop-corner', 'Corner',
                ['top-left', 'top-right', 'bottom-left', 'bottom-right'],
                ['Top left', 'Top right', 'Bottom left', 'Bottom right']),
            spinRow(s, 'desktop-margin-x', 'Horizontal margin', 0, 4000),
            spinRow(s, 'desktop-margin-y', 'Vertical margin', 0, 4000),
            switchRow(s, 'desktop-show-system', 'System information'),
            spinRow(s, 'desktop-process-count', 'Top apps', 0, 10),
            switchRow(s, 'desktop-show-verse', 'Verse of the day'),
        ], 'Drawn behind all windows on the primary monitor.'));
        window.add(desktop);

        // ---- Verse ----
        const verse = new Adw.PreferencesPage({title: 'Verse', icon_name: 'accessories-dictionary-symbolic'});
        verse.add(group('Verse of the day', [
            comboRow(s, 'verse-source', 'Source', ['online', 'offline'],
                ['OurManna (online, falls back to bundled)', 'Bundled KJV verses only']),
        ], 'Fetched once a day and cached in ~/.cache/vigil.'));
        window.add(verse);

        // ---- Guide ----
        const guide = new Adw.PreferencesPage({title: 'Guide', icon_name: 'help-about-symbolic'});
        guide.add(group('What Vigil does', [
            doc('Apps view', 'One row per app, container, terminal tab or service with icon, CPU, memory, swap and a sparkline. Compose projects group their containers.'),
            doc('Drill down', 'Open a row to see containers, terminal commands or the process tree. Other users’ processes are read-only.'),
            doc('Actions', 'Pause/resume apps and terminal tabs, end or kill them, stop or restart containers. Desktop essentials and system services are never offered actions.'),
            doc('Alerts', 'Long-running load, memory growth, full-core processes, swap holders and new heavy hitters, shown in the menu and as notifications.'),
            doc('Processes view', 'The original per-process list is still available from the menu.'),
            doc('History', 'With vigild installed, Vigil keeps history and detections on disk; without it, alerts use only the last 2 hours.'),
            doc('Desktop card', 'A static background card with top apps and the verse of the day. It is not interactive.'),
            doc('Verse', 'A daily verse from OurManna online, or bundled KJV verses offline.'),
        ], 'Vigil reads /proc, /sys/fs/cgroup, .desktop files and optionally the Docker/Podman socket.'));
        guide.add(group('Top bar menu', [
            doc('Status pill', 'Shows the worst of pressure, usage and alerts; click it to open the menu.'),
            doc('Switch views', 'Toggle between Apps and Processes, pick sorting, expand rows and use row actions.'),
            doc('Settings', 'Opens this window. Labs stays hidden until enabled under Advanced.'),
        ], 'The menu is the main control surface; most actions ask for a second click unless disabled.'));
        guide.add(group('Command line and service', [
            doc('vigil', '`vigil` is `vigil top`; `vigil why` explains current pressure/alerts; `vigil tree NAME` shows a group’s processes.'),
            doc('vigild', 'Optional user service over D-Bus that provides history and detections. Install with `./install.sh --daemon`.'),
            doc('Completions', 'Bash and zsh completions are installed with the CLI.'),
        ], 'See README.md and docs/PLAN.md for the full design.'));
        guide.add(group('Privacy and safety', [
            doc('No background sends', 'AI explanations are off by default and only send a masked snapshot after you press Explain and accept the preview.'),
            doc('Redaction', 'Passwords, tokens and keys are masked before anything is shown or sent.'),
            doc('Permissions', 'Actions use cgroup freezer/process control for your own session; root or other users’ processes are not offered actions.'),
        ], 'Environment variables and files are not read for AI; alerts never trigger it.'));
        window.add(guide);

        // ---- Advanced, and Labs (hidden until asked for) ----
        const advanced = new Adw.PreferencesPage({title: 'Advanced', icon_name: 'preferences-other-symbolic'});
        advanced.add(group('Containers', [entryRow(s, 'container-socket', 'Docker or Podman socket (auto, off, or a path)')],
            'Used only to name containers and to stop or restart them. Without it, containers show by ID.'));
        advanced.add(group('Labs', [switchRow(s, 'labs-visible', 'Show Labs', 'Experimental features, off by default')]));
        window.add(advanced);

        const labs = this._labsPage(s);
        const syncLabs = () => {
            if (s.get_boolean('labs-visible') && !labs.get_parent())
                window.add(labs);
            else if (!s.get_boolean('labs-visible') && labs.get_parent())
                window.remove(labs);
        };
        s.connect('changed::labs-visible', syncLabs);
        syncLabs();
    }

    _labsPage(s) {
        const labs = new Adw.PreferencesPage({title: 'Labs', icon_name: 'applications-science-symbolic'});
        labs.add(group('AI explanations', [
            switchRow(s, 'ai-enabled', 'Offer “Explain what’s happening”',
                'Adds it to the menu and to `vigil explain`. Nothing is sent until you press it and accept the preview.'),
        ], 'You see exactly what would be sent, every time: a snapshot of usage with passwords, tokens and keys masked. ' +
            'Environment variables and files are never read. Nothing is sent in the background, and alerts never trigger it.'));

        const base = entryRow(s, 'ai-base-url', 'Base URL (OpenAI-compatible)');
        const model = entryRow(s, 'ai-model', 'Model');
        const key = new Adw.PasswordEntryRow({title: 'API key (stored in your keyring)', show_apply_button: true});
        readKey().then(k => {
            if (k)
                key.text = k;
        }).catch(() => {});
        const keyStatus = new Adw.ActionRow({title: 'Key', subtitle: 'Leave empty for local models that need none'});
        key.connect('apply', () => {
            storeKey(key.text.trim()).then(() => {
                keyStatus.subtitle = key.text.trim() ? 'Saved in your keyring' : 'Removed';
            }).catch(e => {
                keyStatus.subtitle = `Couldn’t save: ${e.message}`;
            });
        });
        const presets = new Adw.ActionRow({title: 'Presets', subtitle: 'Fills in the base URL; set the model yourself'});
        for (const [label, url] of [['Ollama (local)', 'http://localhost:11434/v1'], ['OpenAI', 'https://api.openai.com/v1'],
            ['OpenRouter', 'https://openrouter.ai/api/v1']])
            presets.add_suffix(flatButton(label, () => s.set_string('ai-base-url', url), ['flat']));
        const endpoint = group('Endpoint', [presets, base, model, key, keyStatus,
            switchRow(s, 'ai-keep', 'Keep explanations in saved history', 'Only applies when history is saved to disk')],
        'Any service that speaks the OpenAI chat-completions format: a local Ollama, OpenAI, Anthropic through a compatible ' +
            'gateway, or your own gateway (such as Curator).');
        const sync = () => {
            endpoint.sensitive = s.get_boolean('ai-enabled');
        };
        s.connect('changed::ai-enabled', sync);
        sync();
        labs.add(endpoint);
        return labs;
    }
}
