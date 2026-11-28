// Everything together: samples the machine and its groups, keeps history, judges the status, runs
// the alert rules, and produces plain JSON snapshots. Used by the extension (when vigild isn't
// running), by vigild, and by the CLI's live commands.
import {allowedActions, runAction} from './actions.js';
import {ContainerDirectory} from './containers.js';
import {Detector} from './detect.js';
import {drill, findGroup, GroupSampler, sortGroups, tree} from './groups.js';
import {History} from './history.js';
import {wallClock} from './host.js';
import {ProcessSampler, isProtected, readStat, sendSignal} from './proc.js';
import {StatusJudge} from './status.js';
import {SystemSampler} from './system.js';

export const SNAPSHOT_VERSION = 1;

export class Monitor {
    constructor(settings, {coarseHours = 24, onMinute = null, onDetections = null} = {}) {
        this.settings = settings;
        this.containers = new ContainerDirectory(settings.get_string('container-socket') || 'auto');
        this.containers.refresh().catch(() => {});
        this.system = new SystemSampler();
        this.groups = new GroupSampler({containers: this.containers});
        this.processes = new ProcessSampler();
        this.history = new History({coarseHours, onMinute});
        this.judge = new StatusJudge(settings);
        this.detector = new Detector(settings);
        this.onDetections = onDetections;
        this.flat = [];
        this.detections = [];
        this.last = null;
        this._active = new Set();
        this._actionCache = new Map();
    }

    // One step. Groups are the expensive part: pass `groups: false` to only refresh the system line.
    tick({groups = true} = {}) {
        const system = this.system.sample();
        const t = wallClock();
        let sampled = false;
        if (groups || !this.last) {
            const flat = this.groups.sample();
            sampled = flat !== this.flat;
            this.flat = flat;
            if (sampled)
                this.history.add(t, system, this.flat);
        }
        const nested = tree(this.flat);
        // Alerts from the previous sample (at most one tick old) feed the color.
        const status = this.judge.judge(system, nested, this.detections);
        if (sampled) {
            this.detections = this.detector.evaluate(this.history, this.flat, status, t,
                {topProcess: g => this._topProcess(g)});
            const keys = new Set(this.detections.map(d => `${d.rule}:${d.identity}`));
            const fresh = this.detections.filter(d => !this._active.has(`${d.rule}:${d.identity}`));
            this._active = keys;
            if (fresh.length)
                this.onDetections?.(fresh, this.detections);
        }
        this.last = {t, system, status, nested};
        return this.last;
    }

    _topProcess(group) {
        const procs = this.processes.sample(group.pids);
        const top = procs.sort((a, b) => (b.cpu ?? -1) - (a.cpu ?? -1))[0];
        return top ? {pid: top.pid, name: top.name, cpu: top.cpu} : null;
    }

    find(query) {
        return findGroup(this.last?.nested ?? tree(this.flat), query);
    }

    // One group, opened: sub-groups and process trees, with what the user may do to each process.
    drill(query) {
        const group = this.find(query);
        if (!group)
            return null;
        const opened = drill(group, this.processes);
        const uid = this.processes._uid;
        // The kernel cuts process names at 15 characters; the command line has the whole one.
        const fullName = node => {
            const argv0 = (node.cmd ?? '').split(' ')[0].replace(/^.*\//, '');
            return node.name.length >= 15 && argv0.startsWith(node.name) ? argv0 : node.name;
        };
        const mark = node => ({
            pid: node.pid, name: fullName(node), cmd: node.cmd ?? '', state: node.state, start: node.start,
            cpu: node.cpu, rssBytes: node.rssKb * 1024, swapBytes: (node.swapKb ?? 0) * 1024,
            totalCpu: node.totalCpu, totalRssBytes: node.totalRssKb * 1024,
            readOnly: node.uid !== uid || isProtected(node, this.processes.shellPid),
            children: node.children.map(mark),
        });
        return {
            group: groupJson(group, this.history, x => this.actionsFor(x)),
            subgroups: opened.subgroups.map(sg => ({...groupJson(sg, this.history, x => this.actionsFor(x)), processes: (sg.processes ?? []).map(mark)})),
            processes: opened.processes.map(mark),
        };
    }

    // Allowed actions for a group, cached for a minute (they need a few file checks).
    actionsFor(group) {
        const hit = this._actionCache.get(group.id);
        const t = wallClock();
        if (hit && t - hit.t < 60 && hit.frozen === group.frozen)
            return hit.actions;
        const actions = allowedActions(group, {containersAvailable: this.containers.available,
            ownPid: this.processes.shellPid, uid: this.processes._uid});
        this._actionCache.set(group.id, {t, actions, frozen: group.frozen});
        return actions;
    }

    async action(id, verb) {
        const group = this.find(id);
        if (!group)
            return {ok: false, message: 'That group has gone.'};
        this._actionCache.delete(group.id);
        return runAction(group, verb, {containers: this.containers, ownPid: this.processes.shellPid, uid: this.processes._uid});
    }

    // One process, guarded by its start time so a reused pid is never hit.
    signalProcess(pid, start, signal) {
        if (!['STOP', 'CONT', 'TERM', 'KILL'].includes(signal))
            return {ok: false, message: 'Unknown signal.'};
        const p = readStat(pid);
        if (!p || p.start !== start)
            return {ok: false, message: 'That process has exited.'};
        if (isProtected(p, this.processes.shellPid))
            return {ok: false, message: `${p.name} is protected.`};
        return {ok: sendSignal(p, signal), message: ''};
    }

    snapshot() {
        if (!this.last)
            this.tick();
        const {t, system, status, nested} = this.last;
        return {
            version: SNAPSHOT_VERSION,
            time: t,
            source: 'live',
            host: {cores: system.cores, memTotal: system.memTotal, swapTotal: system.swapTotal,
                cgroupV2: this.groups.cgroupV2, containers: this.containers.available, historySeconds: this.history.span},
            system: systemJson(system),
            status: {level: status.level, mode: status.mode, reasons: status.reasons.map(r => r.text),
                kinds: status.reasons.map(r => r.kind), headline: status.headline},
            groups: sortGroups(nested, 'memory').map(g => groupJson(g, this.history, x => this.actionsFor(x))),
            detections: this.detections.map(d => ({...d})),
        };
    }
}

export function systemJson(system) {
    return {
        cpu: system.cpu, memUsed: system.memUsed, memTotal: system.memTotal, memPercent: system.memPercent,
        swapUsed: system.swapUsed, swapTotal: system.swapTotal, swapPercent: system.swapPercent,
        swapInRate: system.swapInRate, swapOutRate: system.swapOutRate,
        diskUsed: system.diskUsed, diskSize: system.diskSize, rxRate: system.rxRate, txRate: system.txRate,
        uptime: system.uptime, cores: system.cores,
        pressure: {
            memSome: system.pressure.memory?.some?.avg60 ?? null,
            memFull: system.pressure.memory?.full?.avg60 ?? null,
            cpuSome: system.pressure.cpu?.some?.avg60 ?? null,
            ioSome: system.pressure.io?.some?.avg60 ?? null,
        },
    };
}

export function groupJson(g, history = null, actionsFor = null) {
    const out = {
        id: g.id, identity: g.identity, kind: g.kind, name: g.name, icon: g.icon ?? null, detail: g.detail ?? '',
        cpu: g.cpu ?? null, memBytes: g.memBytes ?? null, swapBytes: g.swapBytes ?? 0, count: g.count ?? g.pids?.length ?? 0,
        frozen: Boolean(g.frozen), project: g.project ?? null, service: g.service ?? null,
        containerId: g.containerId ?? null, desktopId: g.desktopId ?? null,
    };
    if (actionsFor && g.kind !== 'command')
        out.actions = actionsFor(g);
    if (history && g.identity) {
        out.cpuSpark = history.recent(g.identity, 'cpu', 30);
        out.memSpark = history.recent(g.identity, 'mem', 30);
    }
    if (g.children)
        out.children = sortGroups(g.children, 'memory').map(c => groupJson(c, history, actionsFor));
    return out;
}

// Sort key that follows the trouble: memory or swap when that is the problem, CPU otherwise.
export function autoSort(setting, status) {
    if (setting !== 'auto')
        return setting;
    const kinds = status?.kinds ?? (status?.reasons ?? []).map(r => r.kind);
    if (kinds.includes('memory') || kinds.includes('swap'))
        return 'memory';
    return 'cpu';
}
