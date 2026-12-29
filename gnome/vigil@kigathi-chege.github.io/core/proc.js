// Single processes, straight from /proc: stat, status, command line, parent, and signals.
import Gio from 'gi://Gio';

import {host, listDir, now, readText} from './host.js';

export const CLK_TCK = 100;
const PAGE_KB = 4;

// Processes the desktop can't live without: shown, but never offered pause/end/kill.
const PROTECTED = new Set([
    'gnome-shell', 'gnome-session-b', 'gnome-session-c', 'systemd', 'dbus-daemon', 'dbus-broker',
    'dbus-broker-lau', 'pipewire', 'pipewire-pulse', 'wireplumber', 'Xwayland', 'gnome-keyring-d',
    'mutter-x11-fram', 'ibus-daemon', 'gvfsd', 'evolution-sourc',
]);
const PROTECTED_PREFIX = ['gsd-', 'xdg-', 'at-spi', 'ibus-', 'gvfs'];

export const SHELLS = new Set(['bash', 'zsh', 'fish', 'sh', 'dash', 'ksh', 'tcsh', 'csh', 'nu', 'elvish', 'xonsh']);

// /proc/<pid>/stat: the name sits in parentheses and may contain spaces, so split after the last ')'.
export function readStat(pid) {
    const raw = readText(`${host.proc}/${pid}/stat`);
    if (!raw)
        return null;
    const close = raw.lastIndexOf(')');
    const rest = raw.slice(close + 2).split(' ');
    return {
        pid: Number(pid),
        name: raw.slice(raw.indexOf('(') + 1, close),
        state: rest[0],
        ppid: Number(rest[1]),
        ticks: Number(rest[11]) + Number(rest[12]),
        start: rest[19],
        rssKb: Number(rest[21]) * PAGE_KB,
    };
}

// Owner and swapped-out memory, from /proc/<pid>/status.
export function readStatus(pid) {
    const out = {uid: null, swapKb: 0};
    for (const line of (readText(`${host.proc}/${pid}/status`) ?? '').split('\n')) {
        if (line.startsWith('Uid:'))
            out.uid = Number(line.split(/\s+/)[1]);
        else if (line.startsWith('VmSwap:'))
            out.swapKb = Number(line.split(/\s+/)[1]);
    }
    return out;
}

export function commandLine(pid) {
    const raw = readText(`${host.proc}/${pid}/cmdline`);
    return raw ? raw.split('\0').filter(Boolean).join(' ') : '';
}

// The command line as a person would say it: "node vite dev", not "/usr/bin/node /x/y/vite.js dev".
export function shortCommand(cmd, name = '') {
    if (!cmd)
        return name;
    const words = cmd.split(' ');
    const base = w => w.replace(/^.*\//, '');
    const out = [base(words[0])];
    for (const w of words.slice(1)) {
        if (out.length >= 4)
            break;
        if (w.startsWith('-') && out.length > 1)
            continue;
        out.push(w.includes('/') && !w.startsWith('-') ? base(w).replace(/\.(m?js|ts|cjs|py|rb)$/, '') : w);
    }
    return out.join(' ');
}

export function allPids() {
    return listDir(host.proc).filter(n => /^\d+$/.test(n)).map(Number);
}

export function isProtected(proc, shellPid) {
    return proc.pid === shellPid || PROTECTED.has(proc.name) ||
        PROTECTED_PREFIX.some(p => proc.name.startsWith(p));
}

// Signals only the exact process that was listed: if the pid has since been reused, do nothing.
export function sendSignal(proc, signal) {
    const current = readStat(proc.pid);
    if (!current || current.start !== proc.start)
        return false;
    try {
        Gio.Subprocess.new(['kill', `-${signal}`, String(proc.pid)], Gio.SubprocessFlags.STDERR_SILENCE);
        return true;
    } catch {
        return false;
    }
}

export function currentUid() {
    return new Gio.Credentials().get_unix_user();
}

// CPU% per process (100 = one core), measured between calls. Keeps only the processes asked about.
export class ProcessSampler {
    constructor() {
        const creds = new Gio.Credentials();
        this._uid = creds.get_unix_user();
        this.shellPid = creds.get_unix_pid();
        this._prev = new Map();
        this._time = 0;
    }

    // `pids` limits the scan (a group's members); without it, the user's own processes.
    sample(pids = null) {
        const t = now();
        const dt = t - this._time;
        const next = new Map();
        const list = [];
        for (const pid of pids ?? this._ownPids()) {
            const proc = readStat(pid);
            if (!proc)
                continue;
            const prev = this._prev.get(pid);
            proc.cpu = prev && prev.start === proc.start && dt > 0
                ? Math.max(0, (proc.ticks - prev.ticks) / CLK_TCK / dt * 100) : null;
            next.set(pid, proc);
            list.push(proc);
        }
        // Keep earlier readings for processes outside this scan, so switching groups doesn't reset them.
        if (pids) {
            for (const [pid, p] of this._prev) {
                if (!next.has(pid) && readStat(pid))
                    next.set(pid, p);
            }
        }
        this._prev = next;
        this._time = t;
        return list;
    }

    _ownPids() {
        let iter;
        const out = [];
        try {
            iter = Gio.File.new_for_path(host.proc).enumerate_children('standard::name,unix::uid',
                Gio.FileQueryInfoFlags.NONE, null);
        } catch {
            return out;
        }
        let info;
        while ((info = iter.next_file(null))) {
            const pid = Number(info.get_name());
            if (pid && info.get_attribute_uint32('unix::uid') === this._uid)
                out.push(pid);
        }
        iter.close(null);
        return out;
    }

    top(list, sort, count) {
        const key = sort === 'memory' ? p => p.rssKb : p => p.cpu ?? 0;
        return [...list].sort((a, b) => key(b) - key(a)).slice(0, count);
    }
}

// Parent/child tree of a set of processes. Roots are those whose parent is outside the set.
export function processTree(procs) {
    const byPid = new Map(procs.map(p => [p.pid, {...p, children: []}]));
    const roots = [];
    for (const node of byPid.values()) {
        const parent = byPid.get(node.ppid);
        if (parent)
            parent.children.push(node);
        else
            roots.push(node);
    }
    const total = node => {
        node.totalCpu = (node.cpu ?? 0) + node.children.reduce((a, c) => a + total(c).totalCpu, 0);
        node.totalRssKb = node.rssKb + node.children.reduce((a, c) => a + c.totalRssKb, 0);
        node.children.sort((a, b) => b.totalRssKb - a.totalRssKb);
        return node;
    };
    roots.forEach(total);
    roots.sort((a, b) => b.totalRssKb - a.totalRssKb);
    return roots;
}
