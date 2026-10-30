// vigild: keeps watch in the background. Samples every couple of seconds, keeps history (in memory,
// or on disk if the user chose that), runs the alert rules, sends notifications, and answers the
// extension and the CLI over D-Bus. Runs as the user, from systemd (`vigil install-service`).
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {buildPayload, explain, readKey, recentSummary} from '../gnome/vigil@kigathi-chege.github.io/core/ai.js';
import {BUS_NAME, INTERFACE_XML, OBJECT_PATH} from '../gnome/vigil@kigathi-chege.github.io/core/dbus.js';
import {NotifyGate} from '../gnome/vigil@kigathi-chege.github.io/core/detect.js';
import {onUnixSignal, wallClock} from '../gnome/vigil@kigathi-chege.github.io/core/host.js';
import {Monitor} from '../gnome/vigil@kigathi-chege.github.io/core/monitor.js';
import {loadSettings} from '../gnome/vigil@kigathi-chege.github.io/core/settings.js';
import {HistoryStore} from '../gnome/vigil@kigathi-chege.github.io/core/store.js';

// No top-level await in this module or core/: promises must run inside the main loop below.

const VERSION = '2.0.0';
const IN_MEMORY_HOURS = 48;
// Groups cost ~30 ms a sample: every 5 s in the background, fresher when someone is looking.
const IDLE_GROUP_SECONDS = 5;
const FRESH_SECONDS = 1.8;
let lastGroups = 0;

function tick(force = false) {
    const t = GLib.get_monotonic_time() / 1e6;
    const groups = force || t - lastGroups >= IDLE_GROUP_SECONDS;
    if (groups)
        lastGroups = t;
    try {
        monitor.tick({groups});
    } catch (e) {
        console.warn(`vigild: sample failed: ${e.message}`);
    }
}

// A client is asking: make sure the groups are recent.
function fresh() {
    if (GLib.get_monotonic_time() / 1e6 - lastGroups > FRESH_SECONDS)
        tick(true);
}

const settings = loadSettings();
const store = new HistoryStore(GLib.getenv('VIGIL_HISTORY_DIR') || undefined);
const gate = new NotifyGate(settings);
const diskMode = () => settings.get_string('history-mode') === 'disk';
let exported = null;

const monitor = new Monitor(settings, {
    coarseHours: IN_MEMORY_HOURS,
    onMinute: record => {
        if (!diskMode())
            return;
        try {
            store.append(record);
        } catch (e) {
            console.warn(`vigild: couldn’t save history: ${e.message}`);
        }
    },
    onDetections: (fresh, all) => {
        exported?.emit_signal('DetectionsRaised', new GLib.Variant('(s)', [JSON.stringify({fresh, all})]));
        const t = wallClock();
        for (const d of gate.filter(fresh, t, GLib.DateTime.new_now_local().get_hour()))
            notify(d);
    },
});

if (diskMode()) {
    store.prune(settings.get_uint('history-retention-days'));
    monitor.history.load(store.load(wallClock() - IN_MEMORY_HOURS * 3600));
}

// ---- notifications (org.freedesktop.Notifications, so this works on any desktop) -------------

const notified = new Map();     // notification id -> identity
function notify(d) {
    try {
        const reply = Gio.DBus.session.call_sync('org.freedesktop.Notifications', '/org/freedesktop/Notifications',
            'org.freedesktop.Notifications', 'Notify',
            new GLib.Variant('(susssasa{sv}i)', ['Vigil', 0, 'utilities-system-monitor-symbolic', 'Vigil', d.sentence,
                ['ignore', 'Ignore this', 'default', 'Show'],
                {'urgency': new GLib.Variant('y', d.severity === 'warning' ? 2 : 1), 'desktop-entry': new GLib.Variant('s', 'vigil')}, -1]),
            null, Gio.DBusCallFlags.NONE, 3000, null);
        notified.set(reply.deepUnpack()[0], d.identity);
    } catch (e) {
        console.warn(`vigild: notification failed: ${e.message}`);
    }
}
Gio.DBus.session.signal_subscribe('org.freedesktop.Notifications', 'org.freedesktop.Notifications', 'ActionInvoked',
    '/org/freedesktop/Notifications', null, Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _n, params) => {
        const [id, action] = params.deepUnpack();
        const identity = notified.get(id);
        if (identity && action === 'ignore')
            setIgnored(identity, true);
        notified.delete(id);
    });

function setIgnored(identity, ignored) {
    const set = new Set(settings.get_strv('ignored-groups'));
    if (ignored)
        set.add(identity);
    else
        set.delete(identity);
    settings.set_strv('ignored-groups', [...set]);
}

// ---- D-Bus service ------------------------------------------------------------------------

const service = {
    Version: () => VERSION,

    Snapshot() {
        fresh();
        const snap = monitor.snapshot();
        snap.source = 'vigild';
        snap.historyMode = settings.get_string('history-mode');
        return JSON.stringify(snap);
    },

    Drill(query) {
        fresh();
        return JSON.stringify(monitor.drill(query));
    },

    // Points for the whole machine (empty query) or one group, plus the busiest groups per point.
    History(sinceSeconds, query) {
        const t = wallClock();
        const since = t - Math.max(60, sinceSeconds);
        let identity = null, name = null;
        if (query) {
            const g = monitor.find(query);
            if (!g)
                return JSON.stringify({error: `no group matches “${query}”`});
            identity = g.identity;
            name = g.name;
        }
        let points;
        if (since < t - IN_MEMORY_HOURS * 3600 && diskMode()) {
            points = store.load(since).map(r => identity
                ? (g => g ? {t: r.t, cpu: g.cpu, mem: g.mem, swap: g.swap} : null)(r.groups.find(x => x.identity === identity))
                : {t: r.t, cpu: r.system.cpu, mem: r.system.mem, swap: r.system.swap, top: topOf(r.groups)}).filter(Boolean);
        } else {
            points = monitor.history.series(identity, since).map(p => ({t: p.t, cpu: p.cpu, mem: p.mem, swap: p.swap}));
            if (!identity) {
                // The busiest group per minute, for the BUSIEST column.
                const tops = new Map();
                for (const id of monitor.history.identities()) {
                    const h = monitor.history.group(id);
                    for (const m of monitor.history.minutes(id, since, 'cpu')) {
                        const cur = tops.get(m.t);
                        if (!cur || m.v > cur.v)
                            tops.set(m.t, {name: h.name, v: m.v});
                    }
                }
                for (const p of points) {
                    const top = tops.get(Math.floor(p.t / 60) * 60);
                    if (top)
                        p.top = {[top.name]: top.v};
                }
            }
        }
        return JSON.stringify({name, group: identity, mode: settings.get_string('history-mode'), span: monitor.history.span, points});
    },

    ActionAsync([group, verb], invocation) {
        monitor.action(group, verb).then(result => {
            invocation.return_value(new GLib.Variant('(s)', [JSON.stringify(result)]));
        }).catch(e => invocation.return_value(new GLib.Variant('(s)', [JSON.stringify({ok: false, message: e.message})])));
    },

    SignalProcess(pid, start, signal) {
        return JSON.stringify(monitor.signalProcess(pid, start, signal));
    },

    Ignore(identity, ignored) {
        setIgnored(identity, ignored);
    },

    ClearHistory() {
        monitor.history.clear();
        store.clear();
    },

    ExplainPreview(question) {
        if (!settings.get_boolean('ai-enabled'))
            return JSON.stringify({error: 'AI explanations are off.'});
        const snap = monitor.snapshot();
        return JSON.stringify(buildPayload(snap, recentSummary(monitor.history, snap, wallClock()), question, settings));
    },

    ExplainAsync([payloadJson], invocation) {
        const reply = r => invocation.return_value(new GLib.Variant('(s)', [JSON.stringify(r)]));
        if (!settings.get_boolean('ai-enabled')) {
            reply({error: 'AI explanations are off.'});
            return;
        }
        let payload;
        try {
            payload = JSON.parse(payloadJson);
        } catch {
            reply({error: 'Bad request.'});
            return;
        }
        readKey().then(key => explain(payload, settings, key)).then(reply).catch(e => reply({error: e.message}));
    },
};

function onBus(connection) {
    exported = Gio.DBusExportedObject.wrapJSObject(INTERFACE_XML, service);
    exported.export(connection, OBJECT_PATH);
}

let tickTimer = 0;
function schedule() {
    if (tickTimer)
        GLib.source_remove(tickTimer);
    const interval = Math.max(2, settings.get_uint('refresh-interval'));
    tickTimer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, interval, () => {
        tick();
        return GLib.SOURCE_CONTINUE;
    });
}

const loop = new GLib.MainLoop(null, false);
let exitCode = 0;
const stop = code => {
    exitCode = code;
    loop.quit();
};
Gio.bus_own_name(Gio.BusType.SESSION, BUS_NAME, Gio.BusNameOwnerFlags.DO_NOT_QUEUE,
    onBus, null, () => {
        console.warn('vigild: another vigild already owns the bus name; exiting.');
        stop(1);
    });
settings.connect('changed::refresh-interval', schedule);
settings.connect('changed::container-socket', () => {
    monitor.containers.setting = settings.get_string('container-socket');
});
settings.connect('changed::history-mode', () => {
    if (diskMode())
        store.prune(settings.get_uint('history-retention-days'));
});
// Retention: once an hour.
GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 3600, () => {
    if (diskMode())
        store.prune(settings.get_uint('history-retention-days'));
    monitor.containers.refresh().catch(() => {});
    return GLib.SOURCE_CONTINUE;
});
for (const sig of [2, 15])
    onUnixSignal(sig, () => stop(0));

monitor.containers.refresh().catch(() => {}).finally(() => tick(true));
schedule();
console.log(`vigild ${VERSION}: watching (history: ${settings.get_string('history-mode')}, interval ${Math.max(2, settings.get_uint('refresh-interval'))} s)`);
loop.run();
imports.system.exit(exitCode);
