// Groups from cgroup v2: systemd puts every app, terminal tab, container and service in its own
// cgroup, with exact totals for everything inside it. Nothing here knows about particular apps:
// it only follows systemd's and the container runtimes' naming conventions.
import {host, listDir, readKeyValues, readText} from './host.js';

const TERMINALS = /^(vte-spawn|ptyxis-spawn|gnome-terminal|kgx|konsole|tmux-spawn|kitty|alacritty|wezterm|foot|terminator|tilix|xterm|blackbox)-/;

export function available() {
    return readText(`${host.cgroup}/cgroup.controllers`) !== null;
}

// systemd escapes '-' and other characters in unit names as \xNN.
export function unescape(name) {
    return name.replace(/\\x([0-9a-fA-F]{2})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
}

// What a unit name says about its contents. `name` is the last path segment, still escaped.
export function classify(name, path = '') {
    const user = /\/user@\d+\.service\//.test(path);
    let m;

    if ((m = name.match(/^app-(.+)\.(scope|service)$/))) {
        // app[-<launcher>]-<ApplicationID>[-<RANDOM>].scope, or …[@<RANDOM>].service (XDG spec).
        // A literal '-' inside the ID is escaped, so raw dashes only separate the parts.
        let body = m[1];
        if (m[2] === 'scope')
            body = body.replace(/-[^-]+$/, '');
        else
            body = body.replace(/@[^@]*$/, '');
        const parts = body.split('-');
        const launcher = parts.length > 1 ? parts[0] : '';
        const appId = unescape(parts.length > 1 ? parts.slice(1).join('-') : parts[0]);
        return {kind: launcher === 'flatpak' ? 'flatpak' : 'app', appId, launcher, identity: `app:${appId}`};
    }
    if ((m = name.match(/^snap\.([^.]+)\.([^.]+?)(?:[-.][0-9a-f-]{8,})?\.(scope|service)$/)))
        return {kind: 'snap', appId: `${m[1]}_${m[2]}`, snap: m[1], identity: `snap:${m[1]}`};
    if (TERMINALS.test(name) && name.endsWith('.scope'))
        return {kind: 'terminal', terminal: name.match(TERMINALS)[1], identity: `terminal:${unescape(name)}`};
    if ((m = name.match(/^(?:docker|libpod|cri-containerd|crio)-([0-9a-f]{12,})\.scope$/)))
        return {kind: 'container', containerId: m[1], identity: `container:${m[1]}`};
    if (/^libpod-conmon-/.test(name))
        return {kind: 'service', label: 'Podman monitor', identity: `service:${name}`, hidden: true};
    if ((m = name.match(/^session-(\w+)\.scope$/)))
        return {kind: 'session', label: `Login session ${m[1]}`, identity: `session:${m[1]}`};
    if (name === 'init.scope')
        return {kind: 'system', label: 'systemd', identity: 'system:init'};
    if ((m = name.match(/^dbus-:[\d.]+-(.+?)(?:@\d+)?\.service$/)))
        return {kind: 'service', dbusId: unescape(m[1]), user, identity: `service:${unescape(m[1])}`};
    if ((m = name.match(/^(.+)\.service$/))) {
        const unit = unescape(m[1]);
        return {kind: user ? 'service' : 'system', unit, user, identity: `service:${unit}`};
    }
    if ((m = name.match(/^(.+)\.scope$/)))
        return {kind: user ? 'service' : 'system', unit: unescape(m[1]), user, identity: `scope:${unescape(m[1])}`};
    return {kind: 'other', label: unescape(name), identity: `cgroup:${path || name}`};
}

// Every unit that holds processes, below the slices that only organise them.
// Returns [{path, name}], where path is relative to the cgroup root ("/system.slice/x.service").
export function units() {
    const out = [];
    const walk = (rel, depth) => {
        if (depth > 8)
            return;
        for (const child of listDir(`${host.cgroup}${rel}`, true)) {
            const childRel = `${rel}/${child}`;
            if (child.endsWith('.slice') || /^user@\d+\.service$/.test(child)) {
                walk(childRel, depth + 1);
            } else if (rel === '' && /^(docker|podman|lxc|machine)$/.test(child)) {
                // cgroupfs-driver runtimes: /docker/<id>, one directory per container.
                for (const id of listDir(`${host.cgroup}${childRel}`, true))
                    out.push({path: `${childRel}/${id}`, name: /^[0-9a-f]{12,}$/.test(id) ? `docker-${id}.scope` : id});
            } else if (populated(childRel)) {
                out.push({path: childRel, name: child});
            }
        }
    };
    walk('', 0);
    return out;
}

function populated(rel) {
    const events = readText(`${host.cgroup}${rel}/cgroup.events`);
    if (events === null)
        return readText(`${host.cgroup}${rel}/cgroup.procs`)?.trim().length > 0;
    return /^populated 1$/m.test(events);
}

// Every process in a unit, including nested cgroups (containers often have their own inside).
export function pidsOf(rel) {
    const pids = [];
    const walk = (r, depth) => {
        for (const line of (readText(`${host.cgroup}${r}/cgroup.procs`) ?? '').split('\n')) {
            if (line)
                pids.push(Number(line));
        }
        // Most units have no nested cgroups; cgroup.stat says so without listing the directory.
        const nested = readKeyValues(`${host.cgroup}${r}/cgroup.stat`).nr_descendants;
        if (depth < 6 && nested !== 0) {
            for (const child of listDir(`${host.cgroup}${r}`, true))
                walk(`${r}/${child}`, depth + 1);
        }
    };
    walk(rel, 0);
    return pids;
}

// Totals for one unit. Memory is the working set (current minus inactive page cache), like
// `docker stats`: cache the kernel can drop at once doesn't count against anyone.
export function unitStats(rel) {
    const base = `${host.cgroup}${rel}`;
    const num = file => {
        const text = readText(`${base}/${file}`);
        return text === null ? NaN : Number(text);
    };
    const current = num('memory.current');
    const stat = readKeyValues(`${base}/memory.stat`);
    const cpu = readKeyValues(`${base}/cpu.stat`);
    const swap = num('memory.swap.current');
    // Only units we could freeze can be frozen: skip the read for system ones.
    const events = rel.includes('/user@') ? readText(`${base}/cgroup.events`) ?? '' : '';
    return {
        memBytes: Number.isFinite(current) ? Math.max(0, current - (stat.inactive_file ?? 0)) : null,
        anonBytes: stat.anon ?? null,
        swapBytes: Number.isFinite(swap) ? swap : 0,
        cpuUsec: cpu.usage_usec ?? null,
        frozen: /^frozen 1$/m.test(events),
    };
}
