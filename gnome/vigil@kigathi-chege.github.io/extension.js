// Vigil for GNOME Shell: what is using the machine, by app, container, terminal tab and service,
// with drill-down to processes, pressure-based status, alerts, a verse of the day, and an optional
// desktop card. Data comes from vigild when it runs, or from an in-process monitor when it doesn't.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {DesktopWidget} from './desktop.js';
import {formatBytes, formatPercent, sparkline} from './core/format.js';
import {autoSort} from './core/monitor.js';
import {KIND_ICONS, KIND_LABELS} from './core/naming.js';
import {ProcessSampler, commandLine, isProtected, readStat, sendSignal} from './core/proc.js';
import {SourceManager} from './core/source.js';
import {VerseProvider} from './verse.js';
import {ExplainDialog} from './explain.js';

const MONITOR_APPS = ['net.nokyan.Resources.desktop', 'org.gnome.SystemMonitor.desktop', 'gnome-system-monitor.desktop'];
const ACTION_LABELS = {pause: 'Pause', resume: 'Resume', end: 'End', kill: 'Kill', stop: 'Stop', restart: 'Restart'};
const CONFIRMED = new Set(['pause', 'end', 'kill', 'stop', 'restart']);

function parseColor(css) {
    const hex = css.trim().match(/^#([0-9a-f]{6})$/i);
    if (hex)
        return [0, 2, 4].map(i => parseInt(hex[1].slice(i, i + 2), 16));
    const rgb = css.match(/rgba?\(([^)]+)\)/);
    return rgb ? rgb[1].split(',').slice(0, 3).map(Number) : [0, 0, 0];
}

// Black or white text, whichever reads better on the chosen background.
function readableTextOn(css) {
    const [r, g, b] = parseColor(css).map(c => {
        c /= 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.35 ? '#1a1a1a' : '#ffffff';
}

function button(text, style = 'wf-button') {
    return new St.Button({label: text, style_class: style, can_focus: true, y_align: Clutter.ActorAlign.CENTER});
}

// GNOME 48 replaced St.BoxLayout:vertical with :orientation; 46 and 47 only have :vertical.
function vbox(params = {}) {
    const box = new St.BoxLayout(params);
    if ('orientation' in box)
        box.orientation = Clutter.Orientation.VERTICAL;
    else
        box.vertical = true;
    return box;
}

function label(text, style, ellipsize = Pango.EllipsizeMode.END) {
    const l = new St.Label({text, style_class: style, y_align: Clutter.ActorAlign.CENTER});
    l.clutter_text.ellipsize = ellipsize;
    return l;
}

function icon(name, kind) {
    let gicon = null;
    try {
        gicon = name ? Gio.Icon.new_for_string(name) : null;
    } catch {}
    gicon ??= Gio.ThemedIcon.new(KIND_ICONS[kind] ?? KIND_ICONS.other);
    return new St.Icon({gicon, style_class: 'wf-row-icon', y_align: Clutter.ActorAlign.CENTER});
}

function usageText(item, sortKey) {
    const parts = [formatPercent(item.cpu ?? item.totalCpu ?? null), formatBytes(item.memBytes ?? item.rssBytes ?? 0)];
    const swap = item.swapBytes ?? 0;
    if (swap >= 1024 * 1024 || sortKey === 'swap')
        parts.push(`swap ${formatBytes(swap)}`);
    return parts.join('  ');
}

// Two-click confirmation on a button, shared by group and process actions.
function armable(btn, text, run, settings, timeouts) {
    btn.connect('clicked', () => {
        if (!settings.get_boolean('confirm-kill') || btn._armed) {
            run();
            return;
        }
        btn._armed = true;
        btn.label = 'Sure?';
        btn.add_style_class_name('wf-button-armed');
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
            timeouts.delete(id);
            btn._armed = false;
            btn.label = text;
            btn.remove_style_class_name('wf-button-armed');
            return GLib.SOURCE_REMOVE;
        });
        timeouts.add(id);
    });
}

// One row in the Apps view: a group, a sub-group, or a process, indented by depth. Bound to the id
// it was created for, so the list never shifts under the pointer while the menu is open.
const TreeRow = GObject.registerClass(
class TreeRow extends PopupMenu.PopupBaseMenuItem {
    _init(item, {type, depth, expandable, indicator}) {
        super._init({reactive: false, can_focus: false, style_class: `wf-proc wf-tree wf-depth-${Math.min(depth, 4)}`});
        this.item = item;
        this.type = type;               // 'group' | 'process'
        this.depth = depth;
        this.key = type === 'process' ? `pid:${item.pid}:${item.start}` : item.id;
        this._indicator = indicator;
        this._timeouts = new Set();

        this.add_child(new St.Widget({style: `width: ${depth * 14}px;`}));
        this._expander = new St.Button({style_class: 'wf-expander', can_focus: expandable, reactive: expandable,
            label: expandable ? '▸' : ' ', y_align: Clutter.ActorAlign.CENTER});
        this._expander.connect('clicked', () => indicator.toggle(this));
        this.add_child(this._expander);
        this.add_child(type === 'process' ? icon(null, 'process') : icon(item.icon, item.kind));

        const text = vbox({x_expand: true, style_class: 'wf-proc-text'});
        const kind = type === 'group' ? KIND_LABELS[item.kind] ?? '' : '';
        this._name = label(item.name, 'wf-proc-name');
        const detail = type === 'process' ? (item.cmd || item.name).replace(/^\S*\//, '')
            : [kind, item.count > 1 ? `${item.count} processes` : '', item.detail].filter(Boolean).join(' · ');
        this._detail = label(detail, 'wf-proc-cmd', Pango.EllipsizeMode.MIDDLE);
        text.add_child(this._name);
        text.add_child(this._detail);
        this.add_child(text);

        this._spark = label('', 'wf-spark');
        this.add_child(this._spark);
        this._usage = label('', 'wf-proc-usage');
        this.add_child(this._usage);

        this._buttons = new St.BoxLayout({style_class: 'wf-proc-buttons'});
        this.add_child(this._buttons);
        this._buildButtons();
        this.update(item);
    }

    _buildButtons() {
        this._buttons.destroy_all_children();
        const settings = this._indicator.settings;
        if (this.type === 'process') {
            if (this.item.readOnly) {
                this._buttons.add_child(label('read-only', 'wf-proc-locked'));
                return;
            }
            const paused = this.item.state === 'T';
            const pause = button(paused ? 'Resume' : 'Pause');
            pause.connect('clicked', () => this._indicator.signalProcess(this, this.item.state === 'T' ? 'CONT' : 'STOP'));
            const end = button('End');
            armable(end, 'End', () => this._indicator.signalProcess(this, 'TERM'), settings, this._timeouts);
            const kill = button('Kill', 'wf-button wf-button-danger');
            armable(kill, 'Kill', () => this._indicator.signalProcess(this, 'KILL'), settings, this._timeouts);
            [pause, end, kill].forEach(b => this._buttons.add_child(b));
            return;
        }
        const actions = this.item.actions ?? [];
        if (!actions.length && this.item.kind !== 'command') {
            this._buttons.add_child(label(['system', 'session'].includes(this.item.kind) ? 'system' : '', 'wf-proc-locked'));
            return;
        }
        for (const verb of actions) {
            const text = ACTION_LABELS[verb];
            const b = button(text, verb === 'kill' ? 'wf-button wf-button-danger' : 'wf-button');
            const run = () => this._indicator.groupAction(this, verb);
            if (CONFIRMED.has(verb))
                armable(b, text, run, settings, this._timeouts);
            else
                b.connect('clicked', run);
            this._buttons.add_child(b);
        }
    }

    setExpanded(expanded) {
        this.expanded = expanded;
        if (this._expander.reactive)
            this._expander.label = expanded ? '▾' : '▸';
    }

    update(item) {
        if (!item) {
            this._usage.text = 'gone';
            this._buttons.visible = false;
            this.add_style_class_name('wf-proc-gone');
            return;
        }
        const actionsChanged = JSON.stringify(item.actions) !== JSON.stringify(this.item.actions) ||
            item.state !== this.item.state || item.frozen !== this.item.frozen;
        this.item = {...this.item, ...item};
        const sortKey = this._indicator.sortKey;
        this._usage.text = (item.frozen ? 'paused  ' : item.state === 'T' ? 'paused  ' : '') +
            (this.type === 'process' && item.children?.length
                ? `${formatPercent(item.totalCpu)}  ${formatBytes(item.totalRssBytes)}`
                : usageText(item, sortKey));
        const series = sortKey === 'cpu' ? item.cpuSpark : item.memSpark;
        this._spark.text = series?.length > 2 ? sparkline(series, 14) : '';
        if (actionsChanged)
            this._buildButtons();
    }

    destroy() {
        for (const id of this._timeouts)
            GLib.source_remove(id);
        this._timeouts.clear();
        super.destroy();
    }
});

// One of the user's own processes, in the Processes view (the original Vigil list).
const ProcessRow = GObject.registerClass(
class ProcessRow extends PopupMenu.PopupBaseMenuItem {
    _init(proc, indicator) {
        super._init({reactive: false, can_focus: false, style_class: 'wf-proc'});
        this._proc = proc;
        this._indicator = indicator;
        this._timeouts = new Set();

        const text = vbox({x_expand: true, style_class: 'wf-proc-text'});
        this._name = new St.Label({text: proc.name, style_class: 'wf-proc-name'});
        const cmd = commandLine(proc.pid).replace(/^\S*\//, '');
        this._cmd = new St.Label({text: cmd || proc.name, style_class: 'wf-proc-cmd'});
        this._cmd.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
        text.add_child(this._name);
        text.add_child(this._cmd);
        this.add_child(text);

        this._usage = new St.Label({style_class: 'wf-proc-usage', y_align: Clutter.ActorAlign.CENTER});
        this.add_child(this._usage);

        this._buttons = new St.BoxLayout({style_class: 'wf-proc-buttons'});
        if (isProtected(proc, indicator.processes.shellPid)) {
            this._buttons.add_child(new St.Label({text: 'system', style_class: 'wf-proc-locked', y_align: Clutter.ActorAlign.CENTER}));
        } else {
            this._pause = button('Pause');
            this._pause.connect('clicked', () => this._signal(this._proc.state === 'T' ? 'CONT' : 'STOP'));
            const end = button('End');
            armable(end, 'End', () => this._signal('TERM'), indicator.settings, this._timeouts);
            const kill = button('Kill', 'wf-button wf-button-danger');
            armable(kill, 'Kill', () => this._signal('KILL'), indicator.settings, this._timeouts);
            for (const b of [this._pause, end, kill])
                this._buttons.add_child(b);
        }
        this.add_child(this._buttons);
        this.update(proc);
    }

    update(latest) {
        if (!latest) {
            this._usage.text = 'exited';
            this._buttons.visible = false;
            this.add_style_class_name('wf-proc-gone');
            return;
        }
        this._proc = {...this._proc, state: latest.state, cpu: latest.cpu, rssKb: latest.rssKb};
        const paused = latest.state === 'T';
        this._usage.text = `${paused ? 'paused  ' : ''}${latest.cpu === null ? '…' : `${latest.cpu.toFixed(0)}%`}  ${formatBytes(latest.rssKb * 1024)}`;
        if (this._pause)
            this._pause.label = paused ? 'Resume' : 'Pause';
    }

    _signal(signal) {
        if (!sendSignal(this._proc, signal)) {
            this.update(null);
            return;
        }
        // Show the new state (paused, resumed, gone) without waiting for the next tick.
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._timeouts.delete(id);
            const now = readStat(this._proc.pid);
            this.update(now && now.start === this._proc.start ? {...now, cpu: this._proc.cpu} : null);
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(id);
    }

    get pid() {
        return this._proc.pid;
    }

    destroy() {
        for (const id of this._timeouts)
            GLib.source_remove(id);
        this._timeouts.clear();
        super.destroy();
    }
});

// An alert in the menu: the sentence, then Show and Ignore.
const AlertRow = GObject.registerClass(
class AlertRow extends PopupMenu.PopupBaseMenuItem {
    _init(detection, indicator) {
        super._init({reactive: false, can_focus: false, style_class: `wf-alert wf-alert-${detection.severity}`});
        const text = new St.Label({text: detection.sentence, style_class: 'wf-alert-text', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        text.clutter_text.line_wrap = true;
        text.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        text.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this.add_child(new St.Icon({icon_name: detection.severity === 'warning' ? 'dialog-warning-symbolic' : 'dialog-information-symbolic',
            style_class: 'wf-alert-icon', y_align: Clutter.ActorAlign.CENTER}));
        this.add_child(text);
        const show = button('Show');
        show.connect('clicked', () => indicator.reveal(detection.identity, detection.groupId));
        const ignore = button('Ignore');
        ignore.connect('clicked', () => indicator.source?.ignore(detection.identity, true).then(() => indicator.source.refresh()));
        this.add_child(show);
        this.add_child(ignore);
    }
});

const Indicator = GObject.registerClass(
class Indicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.5, 'Vigil');
        this.add_style_class_name('wf-indicator');
        this._extension = extension;
        this.settings = extension.getSettings();
        this.processes = new ProcessSampler();
        this._rows = [];        // Processes view rows
        this._tree = [];        // Apps view rows, in display order
        this._sources = new Set();
        this._showAll = false;
        this._expanded = new Set();

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box wf-pill', y_align: Clutter.ActorAlign.CENTER});
        this._pill = box;
        box.add_child(new St.Icon({icon_name: 'utilities-system-monitor-symbolic', style_class: 'system-status-icon'}));
        this._label = new St.Label({text: '…', y_align: Clutter.ActorAlign.CENTER, style_class: 'wf-panel-label'});
        box.add_child(this._label);
        this.add_child(box);

        this._buildMenu();
        this.verse = new VerseProvider(extension.path, this.settings, () => this._showVerse());
        this._showVerse();

        this._settingsId = this.settings.connect('changed', (_s, key) => this._onSetting(key));
        this._syncDesktop();
        this._manager = new SourceManager(this.settings, {
            update: source => this._onUpdate(source),
            detections: (fresh, all, notify) => this._onDetections(fresh, all, notify),
            switched: source => this._syncFooter(source),
            error: (_e, source) => this._syncFooter(source),
        });
    }

    get source() {
        return this._manager?.source ?? null;
    }

    get sortKey() {
        if (this.settings.get_string('menu-view') === 'processes')
            return this.settings.get_string('process-sort') === 'memory' ? 'memory' : 'cpu';
        return autoSort(this.settings.get_string('group-sort'), this.source?.status);
    }

    _buildMenu() {
        this._summary = new St.Label({style_class: 'wf-summary'});
        const summaryItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        summaryItem.add_child(this._summary);
        this.menu.addMenuItem(summaryItem);

        this._headline = new St.Label({style_class: 'wf-headline', x_expand: true});
        this._headline.clutter_text.line_wrap = true;
        this._headline.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._headlineItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this._headlineItem.add_child(this._headline);
        this.menu.addMenuItem(this._headlineItem);

        this._alerts = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._alerts);

        const header = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false, style_class: 'wf-header'});
        this._viewApps = button('Apps', 'wf-button wf-toggle');
        this._viewProcs = button('Processes', 'wf-button wf-toggle');
        this._viewApps.connect('clicked', () => this.settings.set_string('menu-view', 'apps'));
        this._viewProcs.connect('clicked', () => this.settings.set_string('menu-view', 'processes'));
        header.add_child(this._viewApps);
        header.add_child(this._viewProcs);
        header.add_child(new St.Widget({x_expand: true}));
        this._sortButtons = {};
        for (const [key, text] of [['auto', 'Auto'], ['cpu', 'CPU'], ['memory', 'Memory'], ['swap', 'Swap']]) {
            const b = button(text, 'wf-button wf-toggle');
            b.connect('clicked', () => {
                if (this.settings.get_string('menu-view') === 'processes')
                    this.settings.set_string('process-sort', key === 'memory' ? 'memory' : 'cpu');
                else
                    this.settings.set_string('group-sort', key);
            });
            this._sortButtons[key] = b;
            header.add_child(b);
        }
        const refresh = button('Refresh');
        refresh.connect('clicked', () => this._snapshot());
        header.add_child(refresh);
        this.menu.addMenuItem(header);

        // The list scrolls on its own, so a long drill-down never pushes the menu off screen.
        this._list = new PopupMenu.PopupMenuSection();
        const scroll = new St.ScrollView({style_class: 'wf-scroll', overlay_scrollbars: true,
            hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC});
        if (scroll.set_child)
            scroll.set_child(this._list.actor);
        else
            scroll.add_actor(this._list.actor);
        this._scroll = scroll;
        const holder = new PopupMenu.PopupMenuSection();
        holder.actor.add_child(scroll);
        this.menu.addMenuItem(holder);
        this._list._getTopMenu = () => this.menu;

        this._message = new St.Label({style_class: 'wf-message', x_expand: true});
        this._messageItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this._messageItem.add_child(this._message);
        this._messageItem.visible = false;
        this.menu.addMenuItem(this._messageItem);

        this._verseSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this.menu.addMenuItem(this._verseSeparator);
        this._verseItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false, style_class: 'wf-verse'});
        const verseBox = vbox({x_expand: true});
        this._verseText = new St.Label({style_class: 'wf-verse-text'});
        this._verseText.clutter_text.line_wrap = true;
        this._verseText.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        this._verseText.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        const verseFooter = new St.BoxLayout();
        this._verseRef = new St.Label({style_class: 'wf-verse-ref', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        const copy = button('Copy');
        copy.connect('clicked', () => {
            const v = this.verse.verse;
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, `${v.text}\n— ${v.reference}`);
        });
        const another = button('Another verse');
        another.connect('clicked', () => this.verse.refresh(true));
        verseFooter.add_child(this._verseRef);
        verseFooter.add_child(copy);
        verseFooter.add_child(another);
        verseBox.add_child(this._verseText);
        verseBox.add_child(verseFooter);
        this._verseItem.add_child(verseBox);
        this.menu.addMenuItem(this._verseItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._footer = new St.Label({style_class: 'wf-footer', x_expand: true});
        const footerItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        footerItem.add_child(this._footer);
        this.menu.addMenuItem(footerItem);
        this._explainItem = this.menu.addAction('Explain what’s happening…', () => this._explain());
        const app = MONITOR_APPS.map(id => Shell.AppSystem.get_default().lookup_app(id)).find(Boolean);
        if (app)
            this.menu.addAction(`Open ${app.get_name()}`, () => app.activate());
        this.menu.addAction('Settings', () => this._extension.openPreferences());

        this.menu.connect('open-state-changed', (_m, open) => {
            this.source?.setActive(open);
            if (open) {
                this._snapshot();
            } else {
                this._clearList();
                this._expanded.clear();
                this._showAll = false;
            }
        });
        this._syncVerseVisibility();
        this._syncViewButtons();
        this._syncExplain();
    }

    // ---- data in ----

    _onUpdate(source) {
        const sys = source.system;
        const status = source.status;
        if (!sys || !status)
            return;
        const parts = [];
        if (this.settings.get_boolean('panel-show-cpu'))
            parts.push(formatPercent(sys.cpu));
        if (this.settings.get_boolean('panel-show-memory'))
            parts.push(`${sys.memPercent.toFixed(0)}% RAM`);
        if (this.settings.get_boolean('panel-show-swap') && sys.swapTotal)
            parts.push(`${sys.swapPercent.toFixed(0)}% swap`);
        this._label.text = parts.join('  ');
        this._label.visible = parts.length > 0;
        this._paintPill(status.level);

        const p = sys.pressure ?? {};
        this._summary.text = [
            `CPU ${formatPercent(sys.cpu)}`,
            `Memory ${formatBytes(sys.memUsed)} / ${formatBytes(sys.memTotal)}`,
            sys.swapTotal ? `Swap ${formatBytes(sys.swapUsed)} / ${formatBytes(sys.swapTotal)}` : 'Swap off',
        ].join('   ·   ') + (p.memSome !== null && p.memSome !== undefined
            ? `\nPressure: memory ${p.memSome.toFixed(0)}%  ·  CPU ${(p.cpuSome ?? 0).toFixed(0)}%  ·  I/O ${(p.ioSome ?? 0).toFixed(0)}%` : '');
        this._headline.text = status.headline ?? '';
        this._headlineItem.visible = Boolean(status.headline);
        this._headline.style_class = `wf-headline wf-headline-${status.level}`;

        // The desktop card and an open Apps view need the groups; the snapshot is cheap once sampled.
        const deskCount = this._desktop && this.settings.get_boolean('desktop-show-system')
            ? this.settings.get_uint('desktop-process-count') : 0;
        const needGroups = deskCount || (this.menu.isOpen && this._view() === 'apps');
        const snap = needGroups ? source.snapshot() : null;
        if (deskCount)
            this._desktop?.updateSystem(sys, snap?.groups?.slice(0, deskCount) ?? []);
        else
            this._desktop?.updateSystem(sys, []);

        if (this.menu.isOpen) {
            this._renderAlerts(source.detections);
            if (this._view() === 'apps')
                this._refreshTree(snap);
            else
                this._refreshProcesses();
        }
        this.verse.ensureToday();
    }

    _onDetections(fresh, all, notify) {
        if (this.menu.isOpen)
            this._renderAlerts(all);
        for (const d of notify)
            this._notify(d);
    }

    _notify(detection) {
        try {
            if (!this._notifySource) {
                this._notifySource = new MessageTray.Source({title: 'Vigil', iconName: 'utilities-system-monitor-symbolic'});
                this._notifySource.connect('destroy', () => {
                    this._notifySource = null;
                });
                Main.messageTray.add(this._notifySource);
            }
            const n = new MessageTray.Notification({source: this._notifySource, title: 'Vigil', body: detection.sentence,
                urgency: detection.severity === 'warning' ? MessageTray.Urgency.HIGH : MessageTray.Urgency.NORMAL});
            n.addAction('Show', () => this.reveal(detection.identity, detection.groupId));
            n.addAction('Ignore', () => this.source?.ignore(detection.identity, true));
            this._notifySource.addNotification(n);
        } catch (e) {
            console.log(`Vigil: notification failed: ${e}`);
        }
    }

    // ---- the list ----

    _view() {
        return this.settings.get_string('menu-view');
    }

    _snapshot() {
        this._clearList();
        this._renderAlerts(this.source?.detections ?? []);
        if (this._view() === 'apps') {
            this.source?.refresh();
            const snap = this.source?.snapshot();
            if (snap)
                this._buildTree(snap);
            else
                this._list.addMenuItem(new PopupMenu.PopupMenuItem('Measuring…', {reactive: false}));
        } else {
            this.processes.sample();
            this._list.addMenuItem(new PopupMenu.PopupMenuItem('Measuring…', {reactive: false}));
            this._snapshotId = this._later(700, () => {
                this._snapshotId = null;
                this._list.removeAll();
                const list = this.processes.sample();
                const top = this.processes.top(list, this.settings.get_string('process-sort'),
                    this.settings.get_uint('menu-process-count'));
                for (const proc of top) {
                    const row = new ProcessRow(proc, this);
                    this._rows.push(row);
                    this._list.addMenuItem(row);
                }
            });
        }
    }

    _clearList() {
        if (this._snapshotId) {
            GLib.source_remove(this._snapshotId);
            this._sources.delete(this._snapshotId);
            this._snapshotId = null;
        }
        this._list.removeAll();
        this._rows = [];
        this._tree = [];
        this._order = null;
    }

    _sorted(groups) {
        const key = {cpu: g => g.cpu ?? 0, memory: g => g.memBytes ?? 0, swap: g => g.swapBytes ?? 0}[this.sortKey];
        return [...groups].sort((a, b) => key(b) - key(a));
    }

    _buildTree(snap) {
        this._list.removeAll();
        this._tree = [];
        const all = this._sorted(snap.groups.filter(g => g.kind !== 'other'));
        const count = this._showAll ? all.length : this.settings.get_uint('menu-group-count');
        for (const g of all.slice(0, count))
            this._insert(g, 'group', 0, this._tree.length);
        if (all.length > count) {
            const more = new PopupMenu.PopupMenuItem(`Show all (${all.length - count} more)`);
            more.connect('activate', () => {
                this._showAll = true;
                this._buildTree(this.source.snapshot());
                return Clutter.EVENT_STOP;
            });
            this._list.addMenuItem(more);
        }
        this._order = snap;
        // Re-open what was open (a Show from an alert, or a rebuild after Show all).
        for (const row of [...this._tree]) {
            if (this._expanded.has(row.key))
                this._expand(row);
        }
    }

    _insert(item, type, depth, index) {
        const expandable = type === 'process' ? item.children?.length > 0
            : item.kind === 'project' || (item.count ?? 0) > 0 || item.processes?.length > 0;
        const row = new TreeRow(item, {type, depth, expandable, indicator: this});
        this._list.addMenuItem(row, index);
        this._tree.splice(index, 0, row);
        return row;
    }

    toggle(row) {
        if (row.expanded)
            this._collapse(row);
        else
            this._expand(row);
    }

    async _expand(row) {
        this._expanded.add(row.key);
        row.setExpanded(true);
        let at = this._tree.indexOf(row) + 1;
        if (row.type === 'process') {
            for (const child of row.item.children ?? [])
                this._insert(child, 'process', row.depth + 1, at++);
            return;
        }
        if (row.item.kind === 'project') {
            for (const c of this._sorted(row.item.children ?? []))
                this._insert(c, 'group', row.depth + 1, at++);
            return;
        }
        if (row.item.processes) {           // a terminal command: its processes are already here
            for (const p of row.item.processes)
                this._insert(p, 'process', row.depth + 1, at++);
            return;
        }
        let opened;
        try {
            opened = await this.source.drill(row.item.id);
        } catch {
            opened = null;
        }
        if (!opened || !row.expanded || !this._tree.includes(row))
            return;
        at = this._tree.indexOf(row) + 1;
        for (const sg of opened.subgroups)
            this._insert(sg, 'group', row.depth + 1, at++);
        // A terminal's shell is just the container for its commands; skip it when they're listed.
        if (!opened.subgroups.length) {
            for (const p of opened.processes)
                this._insert(p, 'process', row.depth + 1, at++);
        }
    }

    _collapse(row) {
        this._expanded.delete(row.key);
        row.setExpanded(false);
        const i = this._tree.indexOf(row);
        let j = i + 1;
        while (j < this._tree.length && this._tree[j].depth > row.depth)
            j++;
        for (const r of this._tree.splice(i + 1, j - i - 1)) {
            this._expanded.delete(r.key);
            r.destroy();
        }
    }

    // New numbers for the rows already shown; the order stays as it was when the menu opened.
    async _refreshTree(snap) {
        if (!snap)
            return;
        if (!this._order) {
            this._buildTree(snap);
            return;
        }
        const byId = new Map();
        const walk = list => list.forEach(g => {
            byId.set(g.id, g);
            walk(g.children ?? []);
        });
        walk(snap.groups);
        for (const row of this._tree) {
            if (row.type === 'group' && row.item.kind !== 'command')
                row.update(byId.get(row.key) ?? null);
        }
        // Expanded groups: fresh process numbers.
        for (const row of this._tree.filter(r => r.expanded && r.type === 'group' && !['project', 'command'].includes(r.item.kind))) {
            let opened;
            try {
                opened = await this.source.drill(row.item.id);
            } catch {
                continue;
            }
            if (!opened)
                continue;
            const procs = new Map();
            const walkP = list => list.forEach(p => {
                procs.set(`pid:${p.pid}:${p.start}`, p);
                walkP(p.children ?? []);
            });
            walkP(opened.processes);
            opened.subgroups.forEach(sg => walkP(sg.processes ?? []));
            const subs = new Map(opened.subgroups.map(sg => [sg.id, sg]));
            for (const r of this._tree) {
                if (r.type === 'process' && procs.has(r.key))
                    r.update(procs.get(r.key));
                else if (r.item.kind === 'command' && subs.has(r.key))
                    r.update(subs.get(r.key));
            }
        }
    }

    _refreshProcesses() {
        if (!this._rows.length)
            return;
        const list = this.processes.sample();
        const byPid = new Map(list.map(p => [p.pid, p]));
        for (const row of this._rows)
            row.update(byPid.get(row.pid) ?? null);
    }

    _renderAlerts(detections) {
        this._alerts.removeAll();
        for (const d of (detections ?? []).filter(x => x.rule !== 'swap' || this.source?.status?.level !== 'normal').slice(0, 3))
            this._alerts.addMenuItem(new AlertRow(d, this));
    }

    // Opens the menu on the Apps view with the group expanded (from an alert or notification).
    reveal(identity, groupId) {
        this.settings.set_string('menu-view', 'apps');
        if (!this.menu.isOpen)
            this.menu.open();
        const snap = this.source?.snapshot();
        if (!snap)
            return;
        const project = snap.groups.find(g => g.children?.some(c => c.identity === identity || c.id === groupId));
        if (project)
            this._expanded.add(project.id);
        this._expanded.add(groupId);
        this._showAll = true;
        this._buildTree(snap);
        const row = this._tree.find(r => r.key === groupId || r.item.identity === identity);
        if (row) {
            row.add_style_class_name('wf-revealed');
            this._later(400, () => {
                const adj = this._scroll.get_vscroll_bar?.()?.get_adjustment?.() ?? this._scroll.vadjustment;
                const [, y] = row.get_transformed_position();
                const [, top] = this._list.actor.get_transformed_position();
                adj?.set_value?.(Math.max(0, y - top - 40));
            });
        }
    }

    // ---- actions ----

    async groupAction(row, verb) {
        let result;
        try {
            result = await this.source.action(row.item.id, verb);
        } catch (e) {
            result = {ok: false, message: String(e.message ?? e)};
        }
        this._say(result.message);
        this._later(400, () => this.source?.refresh());
    }

    async signalProcess(row, signal) {
        let result;
        try {
            result = await this.source.signalProcess(row.item.pid, row.item.start, signal);
        } catch (e) {
            result = {ok: false, message: String(e.message ?? e)};
        }
        if (!result.ok && result.message)
            this._say(result.message);
        if (signal === 'TERM' || signal === 'KILL')
            this._later(400, () => row.update(readStat(row.item.pid)?.start === row.item.start ? row.item : null));
        else
            row.update({...row.item, state: signal === 'STOP' ? 'T' : 'S'});
    }

    _say(text) {
        if (!text)
            return;
        this._message.text = text;
        this._messageItem.visible = true;
        if (this._sayId) {
            GLib.source_remove(this._sayId);
            this._sources.delete(this._sayId);
        }
        this._sayId = this._later(6000, () => {
            this._sayId = null;
            this._messageItem.visible = false;
        });
    }

    _explain() {
        if (!this.settings.get_boolean('ai-enabled'))
            return;
        this.menu.close();
        new ExplainDialog(this.settings, this.source).open();
    }

    // ---- settings and chrome ----

    _paintPill(level) {
        const background = this.settings.get_string(`color-${level}`);
        const style = `background-color: ${background}; color: ${readableTextOn(background)};`;
        if (this._pill.style !== style)
            this._pill.style = style;
        for (const l of ['normal', 'warning', 'danger'])
            this._pill[l === level ? 'add_style_class_name' : 'remove_style_class_name'](`wf-${l}`);
    }

    _syncFooter(src = this.source) {
        if (!src)
            return;
        const history = this.settings.get_string('history-mode') === 'disk' ? 'saved to disk' : 'this session only';
        this._footer.text = src.kind === 'daemon'
            ? `vigild is running · history: ${history}`
            : `vigild isn’t running: alerts use the last 2 hours only · run “vigil install-service” for history`;
    }

    _syncExplain() {
        this._explainItem.visible = this.settings.get_boolean('ai-enabled') && this.settings.get_boolean('labs-visible');
    }

    _showVerse() {
        const v = this.verse.verse;
        this._verseText.text = v.text;
        this._verseRef.text = `— ${v.reference}${v.version ? ` (${v.version})` : ''}`;
        this._desktop?.updateVerse(v);
    }

    _onSetting(key) {
        if (key === 'process-sort' || key === 'group-sort' || key === 'menu-view') {
            this._syncViewButtons();
            if (this.menu.isOpen)
                this._snapshot();
        } else if (key === 'menu-show-verse') {
            this._syncVerseVisibility();
        } else if (key === 'desktop-widget') {
            this._syncDesktop();
        } else if (key === 'verse-source') {
            this.verse.refresh(false);
        } else if (key === 'history-mode') {
            this._syncFooter();
        } else if (key === 'ai-enabled' || key === 'labs-visible') {
            this._syncExplain();
        }
        if (key.startsWith('desktop-'))
            this._showVerse();
        if (this.source)
            this._onUpdate(this.source);
    }

    _syncViewButtons() {
        const procs = this._view() === 'processes';
        this._viewApps.checked = !procs;
        this._viewProcs.checked = procs;
        const setting = procs ? this.settings.get_string('process-sort') : this.settings.get_string('group-sort');
        for (const [key, b] of Object.entries(this._sortButtons)) {
            b.visible = !procs || key === 'cpu' || key === 'memory';
            b.checked = key === setting;
        }
    }

    _syncVerseVisibility() {
        const show = this.settings.get_boolean('menu-show-verse');
        this._verseItem.visible = show;
        this._verseSeparator.visible = show;
    }

    _syncDesktop() {
        if (this.settings.get_boolean('desktop-widget') && !this._desktop) {
            this._desktop = new DesktopWidget(this.settings);
            if (this.verse)
                this._desktop.updateVerse(this.verse.verse);
        } else if (!this.settings.get_boolean('desktop-widget') && this._desktop) {
            this._desktop.destroy();
            this._desktop = null;
        }
    }

    _later(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._sources.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        this._sources.add(id);
        return id;
    }

    destroy() {
        for (const id of this._sources)
            GLib.source_remove(id);
        this._sources.clear();
        this._manager?.destroy();
        this._manager = null;
        this.settings.disconnect(this._settingsId);
        this.verse.destroy();
        this._desktop?.destroy();
        this._desktop = null;
        this._notifySource?.destroy();
        super.destroy();
    }
});

export default class VigilExtension extends Extension {
    enable() {
        this._indicator = new Indicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
