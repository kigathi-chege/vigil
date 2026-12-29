// What is using the machine, by the things a person recognises: apps, terminal tabs, containers,
// services. One sample is a flat list of groups; tree() nests containers under their Compose
// project, and drill() opens one group into sub-groups and process trees.
import * as cgroups from './cgroups.js';
import {now} from './host.js';
import {KIND_ICONS, desktopApp, prettyUnit} from './naming.js';
import {SHELLS, allPids, commandLine, processTree, readStat, readStatus, shortCommand, CLK_TCK} from './proc.js';

// Parents that only launch things: in the fallback grouping, climbing stops below them.
const LAUNCHERS = new Set(['systemd', 'init', 'gnome-shell', 'gnome-session-b', 'sshd', 'login', 'kthreadd',
    'containerd-shim', 'containerd-shim-runc-v2', 'conmon', 'tmux: server', 'screen', ...SHELLS]);

function topCommand(pids) {
    const procs = pids.map(readStat).filter(Boolean);
    if (!procs.length)
        return null;
    const inSet = new Set(procs.map(p => p.pid));
    const roots = procs.filter(p => !inSet.has(p.ppid));
    // Terminal tabs: the shell itself isn't interesting, what it runs is.
    const shell = roots.find(p => SHELLS.has(p.name));
    const candidates = shell ? procs.filter(p => p.ppid === shell.pid) : roots;
    if (!candidates.length)
        return shell ? {cmd: null, idle: true} : null;
    const biggest = candidates.sort((a, b) => b.rssKb - a.rssKb)[0];
    return {cmd: shortCommand(commandLine(biggest.pid), biggest.name), idle: false, pid: biggest.pid};
}

export class GroupSampler {
    constructor({containers = null} = {}) {
        this.containers = containers;
        this.cgroupV2 = cgroups.available();
        this._prev = new Map();
        this._time = 0;
        this._labels = new Map();
    }

    // Two samples a moment apart would make CPU% mostly noise: within a second of the last one,
    // the previous result is returned as it was (the same array, so callers can tell).
    sample() {
        const t = now();
        const dt = t - this._time;
        if (this._last && dt < 1)
            return this._last;
        const groups = this.cgroupV2 ? this._fromCgroups(t, dt) : this._fromProcesses(dt);
        this._time = t;
        this._last = groups;
        return groups;
    }

    _fromCgroups(t, dt) {
        const next = new Map();
        const groups = [];
        for (const unit of cgroups.units()) {
            const info = cgroups.classify(unit.name, unit.path);
            const stats = cgroups.unitStats(unit.path);
            const pids = cgroups.pidsOf(unit.path);
            if (!pids.length)
                continue;
            const prev = this._prev.get(unit.path);
            const cpu = prev !== undefined && stats.cpuUsec !== null && dt > 0
                ? Math.max(0, (stats.cpuUsec - prev) / 1e4 / dt) : null;
            if (stats.cpuUsec !== null)
                next.set(unit.path, stats.cpuUsec);
            groups.push({
                id: unit.path,
                ...info,
                ...this._label(unit.path, info, pids),
                cpu,
                memBytes: stats.memBytes,
                swapBytes: stats.swapBytes,
                frozen: stats.frozen,
                pids,
                count: pids.length,
            });
        }
        this._prev = next;
        return groups;
    }

    // Name, icon and detail for a group. App names are cached; terminal and container labels are
    // refreshed, since what runs in a tab changes and container names arrive asynchronously.
    _label(path, info, pids) {
        const cached = this._labels.get(path);
        if (cached && !cached.volatile)
            return cached;
        let out;
        switch (info.kind) {
        case 'app':
        case 'flatpak':
        case 'snap': {
            const app = desktopApp(info.appId);
            out = {name: app?.name ?? info.appId.replace(/^.*\./, ''), icon: app?.icon ?? KIND_ICONS[info.kind],
                detail: info.appId, desktopId: app?.desktopId ?? null};
            break;
        }
        case 'terminal': {
            const top = topCommand(pids);
            out = {name: top?.cmd ?? 'Terminal', icon: KIND_ICONS.terminal,
                detail: top?.idle ? 'idle shell' : `in ${info.terminal.replace(/-spawn$/, '')}`, volatile: true};
            break;
        }
        case 'container': {
            const c = this.containers?.lookup(info.containerId);
            if (c) {
                out = {name: c.name, icon: KIND_ICONS.container, detail: c.image, project: c.project,
                    service: c.service, identity: `container:${c.project ? `${c.project}/${c.service ?? c.name}` : c.name}`};
            } else {
                const top = topCommand(pids);
                out = {name: `container ${info.containerId.slice(0, 12)}`, icon: KIND_ICONS.container,
                    detail: top?.cmd ?? '', volatile: true};
            }
            break;
        }
        case 'service': {
            const app = info.dbusId ? desktopApp(info.dbusId) : null;
            out = app ? {name: app.name, icon: app.icon ?? KIND_ICONS.app, kind: 'app', detail: info.dbusId}
                : {name: info.label ?? prettyUnit(info.unit ?? info.dbusId ?? path), icon: KIND_ICONS.service,
                    detail: info.unit ?? info.dbusId ?? ''};
            break;
        }
        default:
            out = {name: info.label ?? prettyUnit(info.unit ?? path.replace(/^.*\//, '')), icon: KIND_ICONS[info.kind] ?? KIND_ICONS.other,
                detail: info.unit ?? ''};
        }
        this._labels.set(path, out);
        return out;
    }

    // Without cgroup v2: each process joins its topmost ancestor below a launcher (a shell,
    // systemd, the session), so an app's helper processes still add up to one entry.
    _fromProcesses(dt) {
        const procs = new Map(allPids().map(readStat).filter(Boolean).map(p => [p.pid, p]));
        const next = new Map();
        const byRoot = new Map();
        for (const p of procs.values()) {
            if (p.pid <= 2 || p.ppid === 2)
                continue;
            let root = p;
            for (let i = 0; i < 64; i++) {
                const parent = procs.get(root.ppid);
                if (!parent || parent.pid <= 1 || LAUNCHERS.has(parent.name))
                    break;
                root = parent;
            }
            const prev = this._prev.get(p.pid);
            const cpu = prev && prev.start === p.start && dt > 0 ? Math.max(0, (p.ticks - prev.ticks) / CLK_TCK / dt * 100) : 0;
            next.set(p.pid, {start: p.start, ticks: p.ticks});
            const key = `${root.pid}:${root.start}`;
            if (!byRoot.has(key)) {
                byRoot.set(key, {id: `proc:${key}`, kind: 'process', identity: `process:${root.name}`,
                    name: shortCommand(commandLine(root.pid), root.name), icon: KIND_ICONS.process,
                    detail: root.name, cpu: this._time ? 0 : null, memBytes: 0, swapBytes: 0, pids: []});
            }
            const g = byRoot.get(key);
            if (g.cpu !== null)
                g.cpu += cpu;
            g.memBytes += p.rssKb * 1024;
            g.pids.push(p.pid);
        }
        this._prev = next;
        return [...byRoot.values()].map(g => ({...g, count: g.pids.length}));
    }
}

// Containers from the same Compose project become one entry with the containers inside.
export function tree(groups) {
    const out = [];
    const projects = new Map();
    for (const g of groups) {
        if (g.kind === 'container' && g.project) {
            if (!projects.has(g.project)) {
                const p = {id: `project:${g.project}`, identity: `project:${g.project}`, kind: 'project',
                    name: g.project, icon: KIND_ICONS.project, detail: 'Compose project', cpu: 0, memBytes: 0,
                    swapBytes: 0, pids: [], count: 0, children: []};
                projects.set(g.project, p);
                out.push(p);
            }
            const p = projects.get(g.project);
            p.children.push(g);
            p.cpu = g.cpu === null || p.cpu === null ? null : p.cpu + g.cpu;
            p.memBytes += g.memBytes ?? 0;
            p.swapBytes += g.swapBytes ?? 0;
            p.pids = p.pids.concat(g.pids);
            p.count += g.count;
        } else {
            out.push(g);
        }
    }
    for (const p of projects.values())
        p.detail = `Compose project · ${p.children.length} container${p.children.length === 1 ? '' : 's'}`;
    return out;
}

export function sortGroups(groups, by = 'cpu') {
    const key = {
        cpu: g => g.cpu ?? 0,
        memory: g => g.memBytes ?? 0,
        swap: g => g.swapBytes ?? 0,
    }[by] ?? (g => g.cpu ?? 0);
    return [...groups].sort((a, b) => key(b) - key(a) || (b.memBytes ?? 0) - (a.memBytes ?? 0));
}

// One group, opened up: sub-groups (a project's containers, or each command in a terminal tab)
// and the process tree. `procSampler` supplies per-process CPU, measured between calls.
export function drill(group, procSampler) {
    if (group.kind === 'project')
        return {subgroups: group.children, processes: []};
    const procs = procSampler.sample(group.pids).map(p => {
        const status = readStatus(p.pid);
        return {...p, uid: status.uid, swapKb: status.swapKb, cmd: commandLine(p.pid)};
    });
    const roots = processTree(procs);
    // A terminal tab: one sub-group per command its shell started.
    if (group.kind === 'terminal' && roots.length === 1 && SHELLS.has(roots[0].name) && roots[0].children.length) {
        return {
            subgroups: roots[0].children.map(child => ({
                id: `${group.id}#${child.pid}`, kind: 'command', identity: `${group.identity}#${child.name}`,
                name: shortCommand(child.cmd, child.name), icon: KIND_ICONS.process, detail: `pid ${child.pid}`,
                cpu: child.totalCpu, memBytes: child.totalRssKb * 1024, swapBytes: sumSwap(child) * 1024,
                processes: [child],
            })),
            processes: [roots[0]],
        };
    }
    return {subgroups: [], processes: roots};
}

function sumSwap(node) {
    return (node.swapKb ?? 0) + node.children.reduce((a, c) => a + sumSwap(c), 0);
}

// Find a group by what a person would type: its name, identity, cgroup path, or a pid in it.
export function findGroup(groups, query) {
    const q = String(query).toLowerCase();
    // Most specific first: a container before the project that holds it.
    const flat = groups.flatMap(g => [...(g.children ?? []), g]);
    if (/^\d+$/.test(q))
        return flat.find(g => g.pids?.includes(Number(q))) ?? null;
    return flat.find(g => g.identity?.toLowerCase() === q || g.id.toLowerCase() === q) ??
        flat.find(g => g.name.toLowerCase() === q) ??
        flat.find(g => g.name.toLowerCase().includes(q) || g.detail?.toLowerCase().includes(q)) ?? null;
}
