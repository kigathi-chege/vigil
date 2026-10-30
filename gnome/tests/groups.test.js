// Grouping and naming against fake /proc and /sys/fs/cgroup trees: every kind of group, escaped
// names, nested container cgroups, vanished processes, and a machine without cgroup v2.
//   gjs -m gnome/tests/groups.test.js
import {EXT, check, equal, fakeProc, fakeUnit, finish, sleep, tempDir, write} from './lib.js';

const {useRoots} = await import(`${EXT}/core/host.js`);
const cg = await import(`${EXT}/core/cgroups.js`);
const {GroupSampler, tree, drill, findGroup, sortGroups} = await import(`${EXT}/core/groups.js`);
const {ProcessSampler, shortCommand, processTree} = await import(`${EXT}/core/proc.js`);
const {prettyUnit} = await import(`${EXT}/core/naming.js`);

// --- classify: names only -------------------------------------------------------------------
const U = '/user.slice/user-1000.slice/user@1000.service/app.slice/';
const cases = [
    ['app-gnome-firefox\\x2ddevedition-745449.scope', U, {kind: 'app', appId: 'firefox-devedition', launcher: 'gnome'}],
    ['app-gnome-org.gnome.Nautilus-1234.scope', U, {kind: 'app', appId: 'org.gnome.Nautilus'}],
    ['app-org.gnome.Calculator@a1b2c3.service', U, {kind: 'app', appId: 'org.gnome.Calculator', launcher: ''}],
    ['app-flatpak-com.spotify.Client-4711.scope', U, {kind: 'flatpak', appId: 'com.spotify.Client'}],
    ['snap.firefox.firefox-0b1c2d3e-aaaa-bbbb-cccc-1234567890ab.scope', U, {kind: 'snap', snap: 'firefox'}],
    ['ptyxis-spawn-0f764db9-1497-4950-ba59-42e74cab30a0.scope', U, {kind: 'terminal', terminal: 'ptyxis-spawn'}],
    ['vte-spawn-11111111-2222-3333-4444-555555555555.scope', U, {kind: 'terminal', terminal: 'vte-spawn'}],
    ['tmux-spawn-abcdef12-3456.scope', U, {kind: 'terminal'}],
    ['docker-2752a63f47209b3b357a62d7ce8d855e488fd229e0f7a3ce5372182ed3e25b5f.scope', '/system.slice/', {kind: 'container'}],
    ['libpod-9e2897ff883d4cbc2c7170be0f31e7decadaf7666be5713bbe1818e42374bbda.scope', U, {kind: 'container'}],
    ['session-3.scope', '/user.slice/user-1000.slice/', {kind: 'session', identity: 'session:3'}],
    ['init.scope', '/', {kind: 'system'}],
    ['dbus-:1.2-org.gnome.Nautilus@0.service', U, {kind: 'service', dbusId: 'org.gnome.Nautilus'}],
    ['pipewire.service', '/user.slice/user-1000.slice/user@1000.service/session.slice/', {kind: 'service', unit: 'pipewire', user: true}],
    ['docker.service', '/system.slice/', {kind: 'system', unit: 'docker', user: false}],
    ['something-odd', '/', {kind: 'other'}],
];
for (const [name, dir, expected] of cases) {
    const got = cg.classify(name, dir + name);
    for (const [k, v] of Object.entries(expected))
        equal(`classify ${name} ${k}`, got[k], v);
}
equal('unescape', cg.unescape('a\\x2db\\x20c'), 'a-b c');
equal('prettyUnit gnome', prettyUnit('org.gnome.Shell@wayland'), 'GNOME Shell');
equal('prettyUnit plain', prettyUnit('pipewire-pulse'), 'pipewire-pulse');
equal('shortCommand node', shortCommand('/usr/bin/node /home/x/node_modules/.bin/../vite/bin/vite.js dev --host 0.0.0.0'), 'node vite dev 0.0.0.0');
equal('shortCommand plain', shortCommand('', 'kworker'), 'kworker');

// --- a whole fake machine with cgroup v2 ----------------------------------------------------
const root = tempDir();
useRoots({proc: `${root}/proc`, cgroup: `${root}/cgroup`});
write(`${root}/cgroup/cgroup.controllers`, 'cpu memory pids\n');
const FF = `${U}app-gnome-firefox\\x2ddevedition-500.scope`;
const TAB = `${U}ptyxis-spawn-aaaa.scope`;
const IDLE = `${U}ptyxis-spawn-bbbb.scope`;
const C1 = '/system.slice/docker-1111111111111111111111111111111111111111111111111111111111111111.scope';
const C2 = '/system.slice/docker-2222222222222222222222222222222222222222222222222222222222222222.scope';
const SVC = '/system.slice/docker.service';
const EMPTY = `${U}app-gnome-gone-1.scope`;

fakeProc(root, {pid: 500, name: 'firefox-bin', cmd: '/usr/lib/firefox/firefox-bin', rssPages: 100000});
for (let i = 0; i < 3; i++)
    fakeProc(root, {pid: 501 + i, ppid: 500, name: 'Isolated Web Co', cmd: '/usr/lib/firefox/firefox-bin -contentproc', rssPages: 50000});
fakeUnit(root, FF, {pids: [500, 501, 502, 503], memory: 2e9, inactiveFile: 2e8, swap: 5e8, usec: 1e6});

fakeProc(root, {pid: 600, name: 'bash', cmd: 'bash'});
fakeProc(root, {pid: 601, ppid: 600, name: 'node', cmd: '/usr/bin/node /p/node_modules/.bin/pnpm dev', rssPages: 30000});
fakeProc(root, {pid: 602, ppid: 601, name: 'node', cmd: '/usr/bin/node /p/node_modules/vite/bin/vite.js dev', rssPages: 60000});
fakeProc(root, {pid: 603, ppid: 600, name: 'python3', cmd: 'python3 train.py', rssPages: 10000});
fakeUnit(root, TAB, {pids: [600, 601, 602, 603], memory: 5e8, usec: 0});

fakeProc(root, {pid: 700, name: 'zsh', cmd: '-zsh'});
fakeUnit(root, IDLE, {pids: [700], memory: 1e6});

// Container 1 has a nested cgroup (its own init.scope), container 2 lists a pid that has exited.
fakeProc(root, {pid: 800, name: 'node', cmd: 'node scripts/worker.ts', uid: 1000});
fakeProc(root, {pid: 801, name: 'postgres', cmd: 'postgres: devstack tasks UPDATE', uid: 70});
fakeUnit(root, C1, {pids: [], memory: 3e8, usec: 0});
write(`${root}/cgroup${C1}/cgroup.events`, 'populated 1\nfrozen 0\n');
write(`${root}/cgroup${C1}/cgroup.stat`, 'nr_descendants 1\n');
fakeUnit(root, `${C1}/init.scope`, {pids: [800], memory: 3e8});
fakeUnit(root, C2, {pids: [801, 99999], memory: 1e8, usec: 0});
fakeProc(root, {pid: 900, name: 'dockerd', cmd: '/usr/bin/dockerd -H fd://', uid: 0});
fakeUnit(root, SVC, {pids: [900], memory: 2e8});
fakeUnit(root, EMPTY, {pids: [], memory: 0});

const containers = {
    lookup: id => ({
        '1111': {name: 'tasks-worker', image: 'node:22', project: 'devstack', service: 'tasks-worker'},
        '2222': {name: 'postgres', image: 'postgres:17', project: 'devstack', service: 'postgres'},
    })[id.slice(0, 4)] ?? null,
};

const sampler = new GroupSampler({containers});
check('cgroup v2 detected', sampler.cgroupV2);
sampler.sample();
// Some CPU time passes: firefox +0.5 s, the worker container +0.4 s.
await sleep(1000);
write(`${root}/cgroup${FF}/cpu.stat`, 'usage_usec 1500000\n');
write(`${root}/cgroup${C1}/cpu.stat`, 'usage_usec 400000\n');
const groups = sampler.sample();
const byName = n => groups.find(g => g.name === n);

equal('group count (empty unit skipped)', groups.length, 6);
const ff = groups.find(g => g.kind === 'app');
equal('firefox: one group for all processes', ff?.count, 4);
equal('firefox memory = current - inactive_file', ff?.memBytes, 1.8e9);
equal('firefox swap', ff?.swapBytes, 5e8);
check('firefox cpu ~50% of a core', ff && Math.abs(ff.cpu - 50) < 8, `cpu=${ff?.cpu}`);
equal('firefox identity', ff?.identity, 'app:firefox-devedition');

const tab = byName('node pnpm dev');
check('terminal tab named after its biggest command', !!tab, groups.map(g => g.name).join(', '));
equal('idle terminal', byName('Terminal')?.detail, 'idle shell');

const worker = byName('tasks-worker');
equal('nested container pids found', worker?.pids, [800]);
equal('container identity uses compose project', worker?.identity, 'container:devstack/tasks-worker');
check('container cpu ~40%', worker && Math.abs(worker.cpu - 40) < 8, `cpu=${worker?.cpu}`);
equal('system service', groups.find(g => g.unit === 'docker')?.kind, 'system');

const top = tree(groups);
const project = top.find(g => g.kind === 'project');
equal('compose project groups containers', project?.children.map(c => c.name).sort(), ['postgres', 'tasks-worker']);
equal('project memory summed', project?.memBytes, 4e8);
equal('top level after tree', top.length, 5);
equal('sort by memory', sortGroups(top, 'memory')[0].name, ff.name);
equal('find by pid', findGroup(top, '801')?.name, 'postgres');
equal('find by name', findGroup(top, 'worker')?.name, 'tasks-worker');

// Drill-down: the terminal tab splits into one sub-group per command its shell started.
const ps = new ProcessSampler();
drill(tab, ps);
const opened = drill(tab, ps);
equal('terminal sub-groups', opened.subgroups.map(s => s.name), ['node pnpm dev', 'python3 train.py']);
equal('sub-group holds its process tree', opened.subgroups[0].processes[0].children.map(c => c.pid), [602]);
const pgOpen = drill(byName('postgres'), ps);
equal('vanished pid skipped in drill', pgOpen.processes.map(p => p.pid), [801]);
equal('other users\' processes carry their uid', pgOpen.processes[0].uid, 70);
equal('project drill lists containers', drill(project, ps).subgroups.length, 2);

const roots = processTree([{pid: 1, ppid: 0, rssKb: 10, cpu: 1}, {pid: 2, ppid: 1, rssKb: 5, cpu: 2}]);
equal('process tree totals', [roots[0].totalRssKb, roots[0].totalCpu], [15, 3]);

// --- without cgroup v2: processes join their topmost non-launcher ancestor -----------------------
const v1 = tempDir();
useRoots({proc: `${v1}/proc`, cgroup: `${v1}/cgroup`});
fakeProc(v1, {pid: 1, ppid: 0, name: 'systemd'});
fakeProc(v1, {pid: 10, ppid: 1, name: 'firefox-bin', cmd: '/usr/lib/firefox/firefox-bin', rssPages: 1000});
fakeProc(v1, {pid: 11, ppid: 10, name: 'Isolated Web Co', rssPages: 500});
fakeProc(v1, {pid: 12, ppid: 10, name: 'Isolated Web Co', rssPages: 500});
fakeProc(v1, {pid: 20, ppid: 1, name: 'bash'});
fakeProc(v1, {pid: 21, ppid: 20, name: 'vim', cmd: 'vim notes.md', rssPages: 100});
const v1s = new GroupSampler();
check('no cgroup v2 detected', !v1s.cgroupV2);
const fallback = v1s.sample();
const ffFallback = fallback.find(g => g.detail === 'firefox-bin');
equal('fallback merges firefox helpers', ffFallback?.count, 3);
equal('fallback memory', ffFallback?.memBytes, 2000 * 4096);
check('fallback keeps shell children separate', fallback.some(g => g.name === 'vim notes.md'));

finish('groups');
