// Where the extension gets its data: vigild over D-Bus when it is running (history, alerts and
// sampling all happen there), or a Monitor of its own when it isn't. Both look the same to the UI.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {BUS_NAME, INTERFACE, OBJECT_PATH, call} from './dbus.js';
import {Monitor, systemJson} from './monitor.js';
import {NotifyGate} from './detect.js';

const IDLE_GROUP_SECONDS = 10;

class BaseSource {
    constructor(settings, handlers) {
        this.settings = settings;
        this.handlers = handlers;     // {update(source), detections(fresh, all, source)}
        this.status = null;           // {level, mode, reasons, kinds, headline}
        this.system = null;
        this.active = false;
        this._timer = 0;
    }

    setActive(active) {
        this.active = active;
    }

    async ignore(identity, ignored = true) {
        const list = new Set(this.settings.get_strv('ignored-groups'));
        if (ignored)
            list.add(identity);
        else
            list.delete(identity);
        this.settings.set_strv('ignored-groups', [...list]);
    }

    _schedule(fn) {
        this.stop();
        const interval = Math.max(1, this.settings.get_uint('refresh-interval'));
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, interval, () => {
            fn();
            return GLib.SOURCE_CONTINUE;
        });
    }

    stop() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
    }
}

export class LocalSource extends BaseSource {
    constructor(settings, handlers) {
        super(settings, handlers);
        this.kind = 'local';
        this.gate = new NotifyGate(settings);
        this.monitor = new Monitor(settings, {coarseHours: 2, onDetections: (fresh, all) => {
            const hour = GLib.DateTime.new_now_local().get_hour();
            const notify = this.gate.filter(fresh, this.monitor.last?.t ?? 0, hour);
            this.handlers.detections?.(fresh, all, notify, this);
        }});
        this._lastGroups = 0;
    }

    start() {
        this._tick(true);
        this._schedule(() => this._tick(false));
    }

    // Groups cost ~30 ms: every tick while someone is looking, every 10 s otherwise (for history
    // and alerts). The top bar only needs the cheap system numbers.
    _tick(force) {
        const t = GLib.get_monotonic_time() / 1e6;
        const groups = force || this.active || t - this._lastGroups >= IDLE_GROUP_SECONDS;
        if (groups)
            this._lastGroups = t;
        const last = this.monitor.tick({groups});
        this.system = systemJson(last.system);
        this.status = {...last.status, kinds: last.status.reasons.map(r => r.kind), reasons: last.status.reasons.map(r => r.text)};
        this.handlers.update?.(this);
    }

    refresh() {
        this._tick(true);
    }

    snapshot() {
        return this.monitor.snapshot();
    }

    get detections() {
        return this.monitor.detections;
    }

    async drill(query) {
        return this.monitor.drill(query);
    }

    async action(id, verb) {
        const result = await this.monitor.action(id, verb);
        this._tick(true);
        return result;
    }

    async signalProcess(pid, start, signal) {
        return this.monitor.signalProcess(pid, start, signal);
    }

    destroy() {
        this.stop();
    }
}

export class DaemonSource extends BaseSource {
    constructor(settings, handlers) {
        super(settings, handlers);
        this.kind = 'daemon';
        this._snapshot = null;
        this._busy = false;
        this._signalId = Gio.DBus.session.signal_subscribe(BUS_NAME, INTERFACE, 'DetectionsRaised', OBJECT_PATH, null,
            Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _n, params) => {
                try {
                    const {fresh, all} = JSON.parse(params.deepUnpack()[0]);
                    this._snapshot = this._snapshot ? {...this._snapshot, detections: all} : null;
                    // vigild sends its own notifications; the extension only shows them in the menu.
                    this.handlers.detections?.(fresh, all, [], this);
                } catch {}
            });
    }

    start() {
        this._poll();
        this._schedule(() => this._poll());
    }

    async _poll() {
        if (this._busy)
            return;
        this._busy = true;
        try {
            this._snapshot = await call('Snapshot');
            this.system = this._snapshot.system;
            this.status = this._snapshot.status;
            this.handlers.update?.(this);
        } catch (e) {
            this.handlers.error?.(e, this);
        } finally {
            this._busy = false;
        }
    }

    refresh() {
        this._poll();
    }

    snapshot() {
        return this._snapshot;
    }

    get detections() {
        return this._snapshot?.detections ?? [];
    }

    drill(query) {
        return call('Drill', [query], 's');
    }

    action(id, verb) {
        return call('Action', [id, verb], 'ss', {timeout: 35000}).finally(() => this._poll());
    }

    signalProcess(pid, start, signal) {
        return call('SignalProcess', [pid, start, signal], 'iss');
    }

    async ignore(identity, ignored = true) {
        await call('Ignore', [identity, ignored], 'sb').catch(() => super.ignore(identity, ignored));
    }

    destroy() {
        this.stop();
        Gio.DBus.session.signal_unsubscribe(this._signalId);
    }
}

// Follows vigild coming and going, and the "use vigild" setting.
export class SourceManager {
    constructor(settings, handlers) {
        this.settings = settings;
        this.handlers = handlers;
        this.source = null;
        this._daemonUp = false;
        this._watch = Gio.bus_watch_name(Gio.BusType.SESSION, BUS_NAME, Gio.BusNameWatcherFlags.NONE,
            () => this._set(true), () => this._set(false));
        this._settingId = settings.connect('changed::use-daemon', () => this._pick());
        this._intervalId = settings.connect('changed::refresh-interval', () => this.source?.start());
        this._pick();
    }

    _set(up) {
        this._daemonUp = up;
        this._pick();
    }

    _pick() {
        const wantDaemon = this._daemonUp && this.settings.get_boolean('use-daemon');
        const kind = wantDaemon ? 'daemon' : 'local';
        if (this.source?.kind === kind)
            return;
        const active = this.source?.active ?? false;
        this.source?.destroy();
        this.source = wantDaemon ? new DaemonSource(this.settings, this.handlers) : new LocalSource(this.settings, this.handlers);
        this.source.setActive(active);
        this.source.start();
        this.handlers.switched?.(this.source);
    }

    get daemonRunning() {
        return this._daemonUp;
    }

    destroy() {
        Gio.bus_unwatch_name(this._watch);
        this.settings.disconnect(this._settingId);
        this.settings.disconnect(this._intervalId);
        this.source?.destroy();
        this.source = null;
    }
}
