// The desktop card: the Conky look (rounded translucent cards), drawn by GNOME Shell itself,
// so it works on Wayland. It sits in the window group just above DING's desktop windows and
// below app windows, so it can be dragged and resized without being covered by icons or apps.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {formatBytes, formatPercent, formatUptime} from './core/format.js';
import {KIND_ICONS} from './core/naming.js';

const MIN_WIDTH = 220;
const MIN_HEIGHT = 140;
const MAX_WIDTH = 1600;
const MAX_HEIGHT = 1200;

function label(text, style) {
    const l = new St.Label({text, style_class: style});
    l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return l;
}

function row(name, value, iconName = null, kind = null) {
    const box = new St.BoxLayout({style_class: 'wf-row'});
    if (iconName !== null || kind) {
        let gicon = null;
        try {
            gicon = iconName ? Gio.Icon.new_for_string(iconName) : null;
        } catch {}
        gicon ??= Gio.ThemedIcon.new(KIND_ICONS[kind] ?? KIND_ICONS.other);
        box.add_child(new St.Icon({gicon, style_class: 'wf-desk-icon', y_align: Clutter.ActorAlign.CENTER}));
    }
    box.add_child(label(name, 'wf-key'));
    const v = label(value, 'wf-value');
    v.x_expand = true;
    v.x_align = Clutter.ActorAlign.END;
    box.add_child(v);
    return box;
}

// GNOME 48 replaced St.BoxLayout:vertical with :orientation; 46 and 47 only have :vertical.
function vertical(box) {
    if ('orientation' in box)
        box.orientation = Clutter.Orientation.VERTICAL;
    else
        box.vertical = true;
    return box;
}

function isDesktopWindow(w) {
    let type = null;
    if (typeof w.get_window_type === 'function')
        type = w.get_window_type();
    else if (w.windowType !== undefined)
        type = w.windowType;
    else if (w.window_type !== undefined)
        type = w.window_type;
    if (type === Meta.WindowType.DESKTOP)
        return true;
    const title = (typeof w.get_title === 'function' ? w.get_title() : (w.title ?? '')) ?? '';
    const m = title.match(/@![^;]*;([^@]*)/);
    return !!m && m[1].includes('B');
}

function actorWindow(actor) {
    if (typeof actor.get_meta_window === 'function')
        return actor.get_meta_window();
    return actor.metaWindow ?? actor.window ?? actor._window ?? null;
}

export const DesktopWidget = GObject.registerClass(
class DesktopWidget extends St.BoxLayout {
    _init(settings) {
        super._init({style_class: 'wf-desktop', reactive: true});
        vertical(this);
        this._settings = settings;
        this._drag = null;
        this._saved = null;
        this._stageMotionId = 0;
        this._stageReleaseId = 0;
        this._grabBrokenId = 0;

        this._system = vertical(new St.BoxLayout({style_class: 'wf-card'}));
        this._verse = vertical(new St.BoxLayout({style_class: 'wf-card'}));
        this._verseText = new St.Label({style_class: 'wf-verse-text'});
        this._verseText.clutter_text.line_wrap = true;
        this._verseText.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        this._verseText.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._verseRef = new St.Label({style_class: 'wf-verse-ref', x_align: Clutter.ActorAlign.END});
        this._verse.add_child(this._verseText);
        this._verse.add_child(this._verseRef);
        this.add_child(this._system);
        this.add_child(this._verse);

        const handle = new St.Icon({
            icon_name: 'go-bottom-right-symbolic',
            style_class: 'wf-resize-handle',
            reactive: true,
            can_focus: false,
        });
        handle.connect('button-press-event', (_a, event) => this._startDrag('resize', event));
        const grip = new St.Bin({
            style_class: 'wf-resize-grip',
            child: handle,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(grip);

        this.connect('button-press-event', (_a, event) => {
            if (event.get_button() === Clutter.BUTTON_PRIMARY)
                this._startDrag('move', event);
        });

        global.window_group.add_child(this);
        this._restack();
        this._restackId = global.display.connect('restacked', () => this._restack());
        this._monitorsId = Main.layoutManager.connect('monitors-changed', () => {
            this._restack();
            this._place();
        });
        this._workareaId = global.display.connect('workareas-changed', () => this._place());
        this._settingsId = settings.connect('changed', (_s, key) => {
            if (key === 'desktop-geometry')
                this._saved = null;
            if (key.startsWith('desktop-'))
                this._place();
        });
    }

    updateSystem(s, groups) {
        this._system.visible = this._settings.get_boolean('desktop-show-system');
        if (!this._system.visible)
            return;
        this._system.destroy_all_children();
        this._system.add_child(label('System', 'wf-title'));
        const rows = [
            ['CPU', formatPercent(s.cpu)],
            ['Memory', `${formatBytes(s.memUsed)} / ${formatBytes(s.memTotal)}  ${s.memPercent.toFixed(0)}%`],
            ['Swap', s.swapTotal ? `${formatBytes(s.swapUsed)} / ${formatBytes(s.swapTotal)}  ${s.swapPercent.toFixed(0)}%` : 'off'],
            ['Disk /', `${formatBytes(s.diskUsed)} / ${formatBytes(s.diskSize)}`],
            ['Network', s.rxRate === null ? '…' : `↓ ${formatBytes(s.rxRate)}/s  ↑ ${formatBytes(s.txRate)}/s`],
            ['Uptime', formatUptime(s.uptime)],
        ];
        if (s.pressure?.memSome !== null && s.pressure?.memSome !== undefined)
            rows.splice(3, 0, ['Pressure', `memory ${s.pressure.memSome.toFixed(0)}%  CPU ${(s.pressure.cpuSome ?? 0).toFixed(0)}%`]);
        for (const [k, v] of rows)
            this._system.add_child(row(k, v));
        if (groups.length) {
            this._system.add_child(label('Using the most', 'wf-subtitle'));
            for (const g of groups)
                this._system.add_child(row(g.name, `${formatPercent(g.cpu)}  ${formatBytes(g.memBytes)}`, g.icon, g.kind));
        }
        this._place();
    }

    updateVerse(verse) {
        this._verse.visible = this._settings.get_boolean('desktop-show-verse');
        this._verseText.text = verse.text;
        this._verseRef.text = `— ${verse.reference}${verse.version ? ` (${verse.version})` : ''}`;
        this._place();
    }

    _restack() {
        if (!this.visible || !global.window_group.contains(this))
            return;
        const children = global.window_group.get_children();
        let firstNormal = null;
        let lastDesktop = null;
        for (const c of children) {
            if (c === this || !(c instanceof Meta.WindowActor))
                continue;
            const w = actorWindow(c);
            if (!w)
                continue;
            if (isDesktopWindow(w))
                lastDesktop = c;
            else if (!firstNormal)
                firstNormal = c;
        }
        if (firstNormal)
            global.window_group.set_child_below_sibling(this, firstNormal);
        else if (lastDesktop)
            global.window_group.set_child_above_sibling(this, lastDesktop);
    }

    _areaForPoint(x, y) {
        try {
            const idx = global.display.get_monitor_index_for_point(x, y);
            return Main.layoutManager.getWorkAreaForMonitor(idx);
        } catch {
            return Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex);
        }
    }

    _clampToArea(area) {
        const w = Math.min(this.width, area.width);
        const h = Math.min(this.height, area.height);
        const x = Math.max(area.x, Math.min(area.x + area.width - w, this.x));
        const y = Math.max(area.y, Math.min(area.y + area.height - h, this.y));
        this.set_position(Math.round(x), Math.round(y));
    }

    _startDrag(kind, event) {
        if (event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        if (this._drag)
            return Clutter.EVENT_STOP;
        const [x, y] = event.get_coords();
        this._drag = {
            kind,
            x0: x,
            y0: y,
            px: this.x,
            py: this.y,
            w: this.width,
            h: this.height,
        };
        this.add_style_class_name('wf-active');
        const stage = global.get_stage();
        this._stageMotionId = stage.connect('motion-event', (_a, ev) => this._onDragMotion(ev));
        this._stageReleaseId = stage.connect('button-release-event', (_a, ev) => this._onDragRelease(ev));
        this._grabBrokenId = global.display.connect('grab-broken', () => this._endDrag());
        return Clutter.EVENT_STOP;
    }

    _onDragMotion(event) {
        if (!this._drag)
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        const [sx, sy] = global.get_stage().get_pointer();
        const area = this._areaForPoint(sx, sy);
        if (this._drag.kind === 'move') {
            const nx = Math.max(area.x, Math.min(area.x + area.width - this.width, this._drag.px + (x - this._drag.x0)));
            const ny = Math.max(area.y, Math.min(area.y + area.height - this.height, this._drag.py + (y - this._drag.y0)));
            this.set_position(Math.round(nx), Math.round(ny));
        } else {
            const w = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, this._drag.w + (x - this._drag.x0)));
            const h = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, this._drag.h + (y - this._drag.y0)));
            this.set_size(Math.round(w), Math.round(h));
            this._clampToArea(area);
        }
        return Clutter.EVENT_STOP;
    }

    _onDragRelease(event) {
        if (!this._drag)
            return Clutter.EVENT_PROPAGATE;
        this._endDrag();
        return Clutter.EVENT_STOP;
    }

    _endDrag() {
        if (!this._drag)
            return;
        this._drag = null;
        this.remove_style_class_name('wf-active');
        this._saveGeometry();
        const stage = global.get_stage();
        if (this._stageMotionId)
            stage.disconnect(this._stageMotionId);
        if (this._stageReleaseId)
            stage.disconnect(this._stageReleaseId);
        if (this._grabBrokenId)
            global.display.disconnect(this._grabBrokenId);
        this._stageMotionId = this._stageReleaseId = this._grabBrokenId = 0;
    }

    _saveGeometry() {
        const json = JSON.stringify({x: Math.round(this.x), y: Math.round(this.y), w: Math.round(this.width), h: Math.round(this.height)});
        this._settings.set_string('desktop-geometry', json);
    }

    _savedGeometry() {
        if (this._saved)
            return this._saved;
        const raw = this._settings.get_string('desktop-geometry');
        if (!raw)
            return null;
        try {
            const o = JSON.parse(raw);
            if (typeof o.x === 'number' && typeof o.y === 'number' && typeof o.w === 'number' && typeof o.h === 'number')
                this._saved = o;
        } catch {}
        return this._saved;
    }

    _place() {
        if (this._drag)
            return;
        const monitor = Main.layoutManager.primaryIndex;
        if (monitor < 0)
            return;
        const area = Main.layoutManager.getWorkAreaForMonitor(monitor);
        const saved = this._savedGeometry();
        if (saved) {
            const w = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, saved.w));
            const h = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, saved.h));
            const x = Math.max(area.x, Math.min(area.x + area.width - w, saved.x));
            const y = Math.max(area.y, Math.min(area.y + area.height - h, saved.y));
            this.set_size(Math.round(w), Math.round(h));
            this.set_position(Math.round(x), Math.round(y));
            return;
        }
        const corner = this._settings.get_string('desktop-corner');
        const mx = this._settings.get_int('desktop-margin-x');
        const my = this._settings.get_int('desktop-margin-y');
        const [, w] = this.get_preferred_width(-1);
        const [, h] = this.get_preferred_height(w);
        const x = corner.endsWith('right') ? area.x + area.width - w - mx : area.x + mx;
        const y = corner.startsWith('bottom') ? area.y + area.height - h - my : area.y + my;
        if (this.x !== x || this.y !== y)
            this.set_position(Math.round(x), Math.round(y));
    }

    destroy() {
        this._endDrag();
        global.display.disconnect(this._restackId);
        Main.layoutManager.disconnect(this._monitorsId);
        global.display.disconnect(this._workareaId);
        this._settings.disconnect(this._settingsId);
        super.destroy();
    }
});
