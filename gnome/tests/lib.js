// Tiny test helpers: assertions, and fake /proc + /sys/fs/cgroup trees built in a temp folder.
import GLib from 'gi://GLib';

export const HERE = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
export const EXT_PATH = `${HERE}/../vigil@kigathi-chege.github.io`;
export const EXT = `file://${EXT_PATH}`;

let failures = 0, passes = 0;
export function check(name, ok, detail = '') {
    if (ok) {
        passes++;
    } else {
        failures++;
        print(`FAIL ${name}${detail ? `: ${detail}` : ''}`);
    }
}
export function equal(name, actual, expected) {
    const a = JSON.stringify(actual), e = JSON.stringify(expected);
    check(name, a === e, `got ${a}, expected ${e}`);
}
export function finish(label) {
    print(`${label}: ${passes} passed, ${failures} failed`);
    if (failures)
        imports.system.exit(1);
}

export function tempDir() {
    return GLib.dir_make_tmp('vigil-test-XXXXXX');
}

export function write(path, text) {
    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
    GLib.file_set_contents(path, text);
}

// A fake process: /proc/<pid>/{stat,status,cmdline}.
export function fakeProc(root, {pid, ppid = 1, name, cmd = name, ticks = 0, rssPages = 1000, uid = 1000, swapKb = 0, state = 'S', start = 100}) {
    const rest = [state, ppid, 0, 0, 0, 0, 0, 0, 0, 0, 0, ticks, 0, 0, 0, 20, 0, 1, 0, start, 0, rssPages];
    write(`${root}/proc/${pid}/stat`, `${pid} (${name}) ${rest.join(' ')} 0 0 0\n`);
    write(`${root}/proc/${pid}/status`, `Name:\t${name}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\nVmSwap:\t${swapKb} kB\n`);
    write(`${root}/proc/${pid}/cmdline`, cmd.split(' ').join('\0') + '\0');
}

// A fake cgroup v2 unit with its stats and members.
export function fakeUnit(root, path, {pids = [], memory = 0, inactiveFile = 0, swap = 0, usec = 0, frozen = false} = {}) {
    const base = `${root}/cgroup${path}`;
    write(`${base}/cgroup.procs`, pids.map(p => `${p}\n`).join(''));
    write(`${base}/cgroup.events`, `populated ${pids.length ? 1 : 0}\nfrozen ${frozen ? 1 : 0}\n`);
    write(`${base}/cgroup.stat`, 'nr_descendants 0\nnr_dying_descendants 0\n');
    write(`${base}/memory.current`, `${memory}\n`);
    write(`${base}/memory.stat`, `anon ${memory - inactiveFile}\ninactive_file ${inactiveFile}\n`);
    write(`${base}/memory.swap.current`, `${swap}\n`);
    write(`${base}/cpu.stat`, `usage_usec ${usec}\nuser_usec 0\nsystem_usec 0\n`);
    write(`${base}/cgroup.freeze`, frozen ? '1\n' : '0\n');
}

export function fakeSystem(root, {memTotalKb = 16e6, memAvailableKb = 8e6, swapTotalKb = 8e6, swapFreeKb = 8e6,
    pswpin = 0, pswpout = 0, memSome60 = 0, memFull60 = 0, cpuSome60 = 0, cores = 4, cpuTicks = [100, 0, 100, 1000, 0, 0, 0, 0]} = {}) {
    write(`${root}/proc/meminfo`, `MemTotal: ${memTotalKb} kB\nMemAvailable: ${memAvailableKb} kB\nSwapTotal: ${swapTotalKb} kB\nSwapFree: ${swapFreeKb} kB\n`);
    write(`${root}/proc/vmstat`, `pswpin ${pswpin}\npswpout ${pswpout}\n`);
    write(`${root}/proc/stat`, `cpu ${cpuTicks.join(' ')}\n${Array.from({length: cores}, (_, i) => `cpu${i} 1 1 1 1 0 0 0 0\n`).join('')}`);
    write(`${root}/proc/uptime`, '1000.0 2000.0\n');
    write(`${root}/proc/net/dev`, 'h1\nh2\n');
    write(`${root}/proc/pressure/memory`, `some avg10=0.00 avg60=${memSome60} avg300=0.00 total=0\nfull avg10=0.00 avg60=${memFull60} avg300=0.00 total=0\n`);
    write(`${root}/proc/pressure/cpu`, `some avg10=0.00 avg60=${cpuSome60} avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`);
    write(`${root}/proc/pressure/io`, 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n');
}

export const sleep = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    r();
    return GLib.SOURCE_REMOVE;
}));
