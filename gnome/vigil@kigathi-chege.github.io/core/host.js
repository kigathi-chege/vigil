// Where Vigil reads the machine from. Tests point these at fixture folders, so the samplers can be
// checked against saved /proc and /sys/fs/cgroup trees from other machines.
import GLib from 'gi://GLib';
import GLibUnix from 'gi://GLibUnix?version=2.0';
import Gio from 'gi://Gio';

const decoder = new TextDecoder();

export const host = {
    proc: '/proc',
    cgroup: '/sys/fs/cgroup',
};

export function useRoots({proc, cgroup} = {}) {
    if (proc)
        host.proc = proc;
    if (cgroup)
        host.cgroup = cgroup;
}

export function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? decoder.decode(bytes) : null;
    } catch {
        return null;
    }
}

// Child names of a directory; [] if it can't be read. Directories only when `dirsOnly`.
export function listDir(path, dirsOnly = false) {
    const out = [];
    let iter;
    try {
        iter = Gio.File.new_for_path(path).enumerate_children('standard::name,standard::type',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    } catch {
        return out;
    }
    let info;
    try {
        while ((info = iter.next_file(null))) {
            if (!dirsOnly || info.get_file_type() === Gio.FileType.DIRECTORY)
                out.push(info.get_name());
        }
    } catch {}
    iter.close(null);
    return out;
}

// "key value" lines (cpu.stat, memory.stat) as numbers.
export function readKeyValues(path) {
    const out = {};
    for (const line of (readText(path) ?? '').split('\n')) {
        const [k, v] = line.split(' ');
        if (k && v !== undefined)
            out[k] = Number(v);
    }
    return out;
}

// PSI files: "some avg10=0.00 avg60=0.07 avg300=0.27 total=250025102".
export function readPressure(path) {
    const text = readText(path);
    if (!text)
        return null;
    const out = {};
    for (const line of text.split('\n')) {
        const [kind, ...fields] = line.trim().split(' ');
        if (!kind)
            continue;
        out[kind] = {};
        for (const f of fields) {
            const [k, v] = f.split('=');
            out[kind][k] = Number(v);
        }
    }
    return out;
}

export function now() {
    return GLib.get_monotonic_time() / 1e6;
}

export function wallClock() {
    return GLib.get_real_time() / 1e6;
}

// Unix signal handler (GLibUnix since GLib 2.80; GLib.unix_signal_add is deprecated there).
export function onUnixSignal(signum, fn) {
    const handler = () => {
        fn();
        return GLib.SOURCE_REMOVE;
    };
    return GLibUnix.signal_add(GLib.PRIORITY_HIGH, signum, handler);
}
