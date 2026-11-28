// vigil: what is using this machine, and why it is slow. Reads from vigild when it runs (history,
// alerts), otherwise samples directly (live numbers only).   Run `vigil help`.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {call, daemonRunning} from '../gnome/vigil@kigathi-chege.github.io/core/dbus.js';
import {formatBytes, formatCores, formatDuration, formatPercent, sparkline} from '../gnome/vigil@kigathi-chege.github.io/core/format.js';
import {onUnixSignal} from '../gnome/vigil@kigathi-chege.github.io/core/host.js';
import {Monitor, autoSort} from '../gnome/vigil@kigathi-chege.github.io/core/monitor.js';
import {KIND_LABELS} from '../gnome/vigil@kigathi-chege.github.io/core/naming.js';
import {loadSettings} from '../gnome/vigil@kigathi-chege.github.io/core/settings.js';
import {buildPayload, explain, readKey} from '../gnome/vigil@kigathi-chege.github.io/core/ai.js';

// No top-level await in this module or core/: promises must run inside the main loop below.
const ROOT = GLib.path_get_dirname(GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]));

const VERSION = '2.0.0';
let exitCode = 0;

// ---- arguments ----------------------------------------------------------------------------

function parseArgs(argv) {
    const out = {_: []};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--') {
            out._.push(...argv.slice(i + 1));
            break;
        }
        const m = a.match(/^--([\w-]+)(?:=(.*))?$/);
        if (m) {
            const key = m[1];
            const takesValue = ['by', 'since', 'group', 'kind', 'n', 'interval'].includes(key);
            out[key] = m[2] ?? (takesValue ? argv[++i] : true);
        } else if (a === '-n') {
            out.n = argv[++i];
        } else if (a === '-h') {
            out.help = true;
        } else if (a === '-y') {
            out.yes = true;
        } else {
            out._.push(a);
        }
    }
    return out;
}

// ---- output -------------------------------------------------------------------------------

const useColor = !GLib.getenv('NO_COLOR') && GLib.log_writer_supports_color(1);
const C = useColor
    ? {bold: '\x1b[1m', dim: '\x1b[2m', red: '\x1b[31m', yellow: '\x1b[33m', green: '\x1b[32m', blue: '\x1b[34m', cyan: '\x1b[36m', off: '\x1b[0m'}
    : {bold: '', dim: '', red: '', yellow: '', green: '', blue: '', cyan: '', off: ''};
const levelColor = {normal: C.green, warning: C.yellow, danger: C.red};

function width() {
    const cols = Number(GLib.getenv('COLUMNS'));
    return Number.isFinite(cols) && cols >= 60 ? cols : 80;
}

function pad(s, n, right = false) {
    s = String(s ?? '');
    if (s.length > n)
        s = `${s.slice(0, Math.max(0, n - 1))}…`;
    return right ? s.padStart(n) : s.padEnd(n);
}

function cut(s, n) {
    s = String(s ?? '');
    return s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s;
}

function out(text = '') {
    print(text);
}

function err(text) {
    printerr(`vigil: ${text}`);
}

function json(value) {
    out(JSON.stringify(value, null, 2));
}

// ---- data ---------------------------------------------------------------------------------

const settings = loadSettings();
let monitor = null;

function useDaemon(args) {
    return !args['no-daemon'] && daemonRunning();
}

const wait = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    r();
    return GLib.SOURCE_REMOVE;
}));

// A snapshot from vigild, or from two direct samples a second apart (CPU needs an interval).
async function snapshot(args) {
    if (useDaemon(args))
        return call('Snapshot');
    if (!monitor) {
        monitor = new Monitor(settings, {coarseHours: 1});
        await monitor.containers.refresh();
        monitor.tick();
        await wait(1000);
    }
    monitor.tick();
    const snap = monitor.snapshot();
    snap.source = 'direct';
    return snap;
}

async function drill(args, query) {
    if (useDaemon(args)) {
        // Per-process CPU needs two readings: ask again a moment later if this was the first.
        const first = await call('Drill', [query], 's');
        if (!first || !JSON.stringify(first.processes).includes('"cpu":null'))
            return first;
        await wait(700);
        return call('Drill', [query], 's');
    }
    await snapshot(args);
    monitor.drill(query);
    await wait(700);
    return monitor.drill(query);
}

function flatten(groups) {
    return groups.flatMap(g => [g, ...(g.children ?? [])]);
}

function sortBy(groups, key) {
    const k = {cpu: g => g.cpu ?? 0, memory: g => g.memBytes ?? 0, mem: g => g.memBytes ?? 0, swap: g => g.swapBytes ?? 0}[key] ?? (g => g.cpu ?? 0);
    return [...groups].sort((a, b) => k(b) - k(a));
}

// ---- commands -----------------------------------------------------------------------------

function header(snap) {
    const s = snap.system, st = snap.status;
    const p = s.pressure ?? {};
    const lines = [];
    const color = levelColor[st.level] ?? '';
    lines.push(`${color}${C.bold}${st.level.toUpperCase()}${C.off}  CPU ${formatPercent(s.cpu)} (${snap.host.cores} cores) · ` +
        `memory ${formatBytes(s.memUsed)}/${formatBytes(snap.host.memTotal)} · swap ${formatBytes(s.swapUsed)}/${formatBytes(snap.host.swapTotal)}`);
    if (p.memSome !== null && p.memSome !== undefined) {
        lines.push(`${C.dim}pressure: memory ${p.memSome.toFixed(0)}% · CPU ${(p.cpuSome ?? 0).toFixed(0)}% · I/O ${(p.ioSome ?? 0).toFixed(0)}%` +
            `${s.swapInRate ? ` · swap-in ${formatBytes(s.swapInRate)}/s` : ''}${C.off}`);
    }
    if (st.headline)
        lines.push(`${color}${st.headline}${C.off}`);
    return lines.join('\n');
}

function table(groups, sortKey, {indentChildren = true, limit = Infinity} = {}) {
    const w = width();
    const nameW = Math.max(18, Math.min(34, w - 52));
    const lines = [`${C.dim}${pad('NAME', nameW)} ${pad('KIND', 9)} ${pad('CPU', 6, true)} ${pad('MEMORY', 9, true)} ${pad('SWAP', 9, true)} ${pad('PROCS', 5, true)}  TREND${C.off}`];
    const row = (g, depth) => {
        const series = sortKey === 'cpu' ? g.cpuSpark ?? [] : g.memSpark ?? [];
        const spark = series.length >= 5 ? sparkline(series, Math.max(0, w - nameW - 50)) : '';
        lines.push(`${pad(`${'  '.repeat(depth)}${g.name}`, nameW)} ${pad(KIND_LABELS[g.kind] || g.kind, 9)} ` +
            `${pad(formatPercent(g.cpu), 6, true)} ${pad(formatBytes(g.memBytes), 9, true)} ${pad(g.swapBytes ? formatBytes(g.swapBytes) : '-', 9, true)} ` +
            `${pad(g.count, 5, true)}  ${C.blue}${spark}${C.off}`);
    };
    for (const g of sortBy(groups, sortKey).slice(0, limit)) {
        row(g, 0);
        if (indentChildren && g.children)
            sortBy(g.children, sortKey).forEach(c => row(c, 1));
    }
    return lines.join('\n');
}

async function cmdTop(args) {
    const n = Number(args.n ?? 15);
    const render = snap => {
        const key = autoSort(args.by ?? settings.get_string('group-sort'), snap.status);
        const groups = snap.groups.filter(g => g.kind !== 'other');
        return `${header(snap)}\n\n${table(groups, key, {limit: args.all ? Infinity : n, indentChildren: Boolean(args.expand)})}` +
            `\n${C.dim}sorted by ${key}${snap.source === 'direct' ? ' · sampled directly (vigild not running)' : ''}${C.off}`;
    };
    if (args.json) {
        json(await snapshot(args));
        return;
    }
    if (args.once || !GLib.log_writer_supports_color(1)) {
        out(render(await snapshot(args)));
        return;
    }
    const interval = Math.max(1, Number(args.interval ?? settings.get_uint('refresh-interval')));
    print('\x1b[?25l');
    onUnixSignal(2, () => {
        print('\x1b[?25h');
        imports.system.exit(0);
    });
    for (;;) {
        const snap = await snapshot(args);
        print(`\x1b[H\x1b[2J${render(snap)}\n${C.dim}refreshing every ${interval} s · Ctrl-C to quit${C.off}`);
        await wait(interval * 1000);
    }
}

async function cmdGroups(args) {
    const snap = await snapshot(args);
    let groups = flatten(snap.groups);
    if (args.kind)
        groups = groups.filter(g => g.kind === args.kind || (args.kind === 'app' && ['flatpak', 'snap'].includes(g.kind)));
    if (args.json) {
        json(groups.map(({cpuSpark, memSpark, children, ...g}) => g));
        return;
    }
    out(table(groups.filter(g => g.kind !== 'project' || args.kind === 'project'), args.by ?? 'memory', {indentChildren: false}));
}

function procLine(p, prefix, last) {
    const branch = prefix + (last ? '└─ ' : '├─ ');
    const usage = p.children?.length
        ? `${formatPercent(p.cpu)} ${formatBytes(p.rssBytes)} (with children ${formatPercent(p.totalCpu)} ${formatBytes(p.totalRssBytes)})`
        : `${formatPercent(p.cpu)} ${formatBytes(p.rssBytes)}`;
    const ro = p.readOnly ? `${C.dim} read-only${C.off}` : '';
    const cmd = (p.cmd || p.name).replace(/^\S*\//, '');
    return `${branch}${C.bold}${p.name}${C.off} ${C.dim}[${p.pid}]${C.off} ${usage}${ro}\n${prefix}${last ? '   ' : '│  '}${C.dim}${cut(cmd, width() - prefix.length - 4)}${C.off}`;
}

function procTree(list, prefix = '') {
    const lines = [];
    list.forEach((p, i) => {
        const last = i === list.length - 1;
        lines.push(procLine(p, prefix, last));
        if (p.children?.length)
            lines.push(procTree(p.children, prefix + (last ? '   ' : '│  ')));
    });
    return lines.filter(Boolean).join('\n');
}

async function cmdTree(args) {
    const query = args._.slice(1).join(' ');
    if (!query) {
        err('which group? e.g. `vigil tree firefox`, `vigil tree 1234` (a pid), `vigil tree devstack`');
        exitCode = 2;
        return;
    }
    const opened = await drill(args, query);
    if (!opened) {
        err(`no group matches “${query}”. Try \`vigil groups\`.`);
        exitCode = 1;
        return;
    }
    if (args.json) {
        json(opened);
        return;
    }
    const g = opened.group;
    out(`${C.bold}${g.name}${C.off} ${C.dim}${KIND_LABELS[g.kind] || g.kind} · ${g.detail}${C.off}`);
    out(`${formatPercent(g.cpu)} CPU · ${formatBytes(g.memBytes)} memory · ${formatBytes(g.swapBytes)} swap · ${g.count} processes` +
        `${g.actions?.length ? ` · can: ${g.actions.join(', ')}` : ''}`);
    for (const sg of opened.subgroups) {
        out(`\n${C.cyan}▸ ${sg.name}${C.off} ${C.dim}${sg.detail ?? ''}${C.off}  ${formatPercent(sg.cpu)} ${formatBytes(sg.memBytes)}`);
        if (sg.processes?.length)
            out(procTree(sg.processes, '  '));
    }
    if (!opened.subgroups.length || g.kind !== 'terminal')
        out(procTree(opened.processes));
}

async function cmdWhy(args) {
    const snap = await snapshot(args);
    if (args.json) {
        json({status: snap.status, detections: snap.detections, top: snap.groups.slice(0, 5), source: snap.source});
        return;
    }
    out(header(snap));
    const det = snap.detections ?? [];
    for (const d of det)
        out(`${d.severity === 'warning' ? C.yellow : C.cyan}•${C.off} ${d.sentence}`);
    if (snap.status.level === 'normal' && !det.length) {
        const minutes = Math.round((snap.host.historySeconds ?? 0) / 60);
        out(`${C.green}All calm${C.off}: no pressure${minutes ? `, and nothing unusual in the last ${formatDuration(minutes * 60)}` : ''}.`);
    }
    const byMem = sortBy(snap.groups, 'memory').slice(0, 3).map(g => `${g.name} ${formatBytes(g.memBytes)}`);
    const byCpu = sortBy(flatten(snap.groups).filter(g => g.kind !== 'project'), 'cpu').slice(0, 3).map(g => `${g.name} ${formatCores(g.cpu)}`);
    out(`${C.dim}Most memory: ${byMem.join(' · ')}${C.off}`);
    out(`${C.dim}Most CPU:    ${byCpu.join(' · ')}${C.off}`);
    if (snap.source === 'direct')
        out(`${C.dim}vigild isn’t running, so this is a live look without history. \`vigil install-service\` keeps watch.${C.off}`);
}

function parseSince(text) {
    const m = String(text ?? '1h').match(/^(\d+(?:\.\d+)?)\s*([smhd]?)$/);
    if (!m)
        return 3600;
    return Number(m[1]) * {s: 1, m: 60, h: 3600, d: 86400, '': 60}[m[2]];
}

async function cmdHistory(args) {
    if (!useDaemon(args)) {
        err('history needs vigild, the background service. Start it with `vigil install-service`.');
        exitCode = 1;
        return;
    }
    const since = parseSince(args.since);
    const query = args.group ?? args._.slice(1).join(' ');
    const h = await call('History', [since, query ?? ''], 'ds');
    if (args.json) {
        json(h);
        return;
    }
    if (h.error) {
        err(h.error);
        exitCode = 1;
        return;
    }
    const pts = h.points;
    if (!pts.length) {
        out(`No history for that period yet (vigild has been watching for ${formatDuration(h.span ?? 0)}).`);
        return;
    }
    // Buckets that fit the screen: about 20 rows whatever the period.
    const step = Math.max(60, Math.ceil(since / 20 / 60) * 60);
    const buckets = new Map();
    for (const p of pts) {
        const b = Math.floor(p.t / step) * step;
        const e = buckets.get(b) ?? {t: b, cpu: 0, mem: 0, swap: 0, n: 0, top: new Map()};
        e.cpu += p.cpu;
        e.mem += p.mem;
        e.swap += p.swap;
        e.n++;
        for (const [name, v] of Object.entries(p.top ?? {}))
            e.top.set(name, (e.top.get(name) ?? 0) + v);
        buckets.set(b, e);
    }
    out(`${C.bold}${h.name ?? 'Whole machine'}${C.off} ${C.dim}· last ${formatDuration(since)} · ${h.mode === 'disk' ? 'saved history' : 'this session'}${C.off}`);
    out(`${C.dim}${pad('TIME', 6)} ${pad('CPU', 7, true)} ${pad('MEMORY', 9, true)} ${pad('SWAP', 9, true)}  ${h.group ? '' : 'BUSIEST'}${C.off}`);
    const cpuLabel = v => h.group ? formatPercent(v) : formatPercent(v);
    for (const e of [...buckets.values()].sort((a, b) => a.t - b.t)) {
        const time = GLib.DateTime.new_from_unix_local(e.t).format('%H:%M');
        const top = [...e.top.entries()].sort((a, b) => b[1] - a[1])[0];
        out(`${pad(time, 6)} ${pad(cpuLabel(e.cpu / e.n), 7, true)} ${pad(formatBytes(e.mem / e.n), 9, true)} ${pad(formatBytes(e.swap / e.n), 9, true)}  ` +
            `${top ? `${C.dim}${top[0]}${C.off}` : ''}`);
    }
    out(`${C.blue}${sparkline(pts.map(p => p.cpu), Math.min(width() - 10, 60))}${C.off} ${C.dim}CPU${C.off}`);
    out(`${C.blue}${sparkline(pts.map(p => p.mem), Math.min(width() - 10, 60))}${C.off} ${C.dim}memory${C.off}`);
}

async function cmdWatch(args) {
    if (!useDaemon(args)) {
        err('watch needs vigild, the background service. Start it with `vigil install-service`.');
        exitCode = 1;
        return;
    }
    out(`${C.dim}Watching for alerts · Ctrl-C to stop${C.off}`);
    Gio.DBus.session.signal_subscribe('io.github.kigathi_chege.Vigil', 'io.github.kigathi_chege.Vigil1', 'DetectionsRaised',
        '/io/github/kigathi_chege/Vigil', null, Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _n, params) => {
            const {fresh} = JSON.parse(params.deepUnpack()[0]);
            for (const d of fresh) {
                if (args.json)
                    out(JSON.stringify(d));
                else
                    out(`${GLib.DateTime.new_now_local().format('%H:%M:%S')} ${d.severity === 'warning' ? C.yellow : C.cyan}${d.sentence}${C.off}`);
            }
        });
    const snap = await call('Snapshot');
    for (const d of snap.detections ?? [])
        out(args.json ? JSON.stringify(d) : `${C.dim}(active)${C.off} ${d.sentence}`);
    onUnixSignal(2, () => imports.system.exit(0));
    await new Promise(() => {});
}

async function ask(question) {
    const stdin = new Gio.DataInputStream({base_stream: new Gio.UnixInputStream({fd: 0, close_fd: false})});
    print(`${question} [y/N] `);
    const [line] = stdin.read_line_utf8(null);
    return /^y(es)?$/i.test((line ?? '').trim());
}

async function cmdAct(args) {
    const [, query, verb] = args._;
    const verbs = ['pause', 'resume', 'end', 'kill', 'stop', 'restart'];
    if (!query || !verbs.includes(verb)) {
        err(`usage: vigil act <group> <${verbs.join('|')}>`);
        exitCode = 2;
        return;
    }
    const opened = await drill(args, query);
    if (!opened) {
        err(`no group matches “${query}”.`);
        exitCode = 1;
        return;
    }
    const g = opened.group;
    if (!(g.actions ?? []).includes(verb)) {
        err(`“${verb}” isn’t available for ${g.name} (${g.actions?.length ? `available: ${g.actions.join(', ')}` : 'it is protected or not yours'}).`);
        exitCode = 1;
        return;
    }
    if (!args.yes && !(await ask(`${verb} ${g.name} (${g.count} processes)?`)))
        return;
    const result = useDaemon(args) ? await call('Action', [g.id, verb], 'ss', {timeout: 35000}) : await monitor.action(g.id, verb);
    (result.ok ? out : err)(result.message);
    exitCode = result.ok ? 0 : 1;
}

async function cmdIgnore(args, ignored) {
    const query = args._.slice(1).join(' ');
    if (!query) {
        const list = settings.get_strv('ignored-groups');
        out(list.length ? list.join('\n') : 'Nothing is ignored.');
        return;
    }
    let identity = query;
    if (!/^[a-z]+:/.test(query)) {
        const opened = await drill(args, query);
        if (!opened) {
            err(`no group matches “${query}”.`);
            exitCode = 1;
            return;
        }
        identity = opened.group.identity;
    }
    if (useDaemon(args)) {
        await call('Ignore', [identity, ignored], 'sb');
    } else if (settings.readOnly) {
        err('settings aren’t installed (run the installer), so this can’t be saved.');
        exitCode = 1;
        return;
    } else {
        const set = new Set(settings.get_strv('ignored-groups'));
        if (ignored)
            set.add(identity);
        else
            set.delete(identity);
        settings.set_strv('ignored-groups', [...set]);
        Gio.Settings.sync();
    }
    out(`${ignored ? 'Ignoring' : 'No longer ignoring'} ${identity}.`);
}

async function cmdStatus(args) {
    const snap = await snapshot(args);
    if (args.json) {
        json({level: snap.status.level, headline: snap.status.headline, cpu: snap.system.cpu, memPercent: snap.system.memPercent,
            swapPercent: snap.system.swapPercent, pressure: snap.system.pressure, alerts: (snap.detections ?? []).length});
        return;
    }
    const s = snap.system;
    out(`${levelColor[snap.status.level]}${snap.status.level}${C.off} cpu ${formatPercent(s.cpu)} mem ${s.memPercent.toFixed(0)}% swap ${s.swapPercent.toFixed(0)}%` +
        `${s.pressure?.memSome !== null ? ` psi ${s.pressure.memSome.toFixed(0)}%` : ''}${snap.detections?.length ? ` · ${snap.detections.length} alert(s)` : ''}`);
    exitCode = {normal: 0, warning: 1, danger: 2}[snap.status.level] ?? 0;
}

async function cmdExplain(args) {
    if (!settings.get_boolean('ai-enabled')) {
        err('AI explanations are off. Turn them on in Settings → Advanced → Labs.');
        exitCode = 1;
        return;
    }
    const question = args._.slice(1).join(' ');
    let payload;
    if (useDaemon(args)) {
        payload = await call('ExplainPreview', [question], 's');
    } else {
        const snap = await snapshot(args);
        payload = buildPayload(snap, null, question, settings);
    }
    if (!args.yes) {
        out(`${C.bold}This is exactly what will be sent to ${settings.get_string('ai-base-url')} (${settings.get_string('ai-model')}):${C.off}`);
        out(JSON.stringify(payload.request, null, 2));
        if (!(await ask('Send it?')))
            return;
    }
    out(`${C.dim}Asking…${C.off}`);
    const answer = useDaemon(args)
        ? await call('Explain', [JSON.stringify(payload)], 's', {timeout: 120000})
        : await explain(payload, settings, await readKey());
    if (answer.error) {
        err(answer.error);
        exitCode = 1;
        return;
    }
    out(answer.text);
}

const UNIT = 'vigild.service';
function unitPath() {
    return GLib.build_filenamev([GLib.get_user_config_dir(), 'systemd', 'user', UNIT]);
}

function run(argv) {
    try {
        const p = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE);
        const [, stdout] = p.communicate_utf8(null, null);
        return {ok: p.get_successful(), output: stdout ?? ''};
    } catch (e) {
        return {ok: false, output: String(e.message)};
    }
}

async function cmdInstallService() {
    const gjs = GLib.find_program_in_path('gjs');
    const daemon = `${ROOT}/daemon/vigild.js`;
    const unit = `[Unit]
Description=Vigil: keeps watch over what uses this machine
Documentation=https://github.com/kigathi-chege/vigil
PartOf=graphical-session.target
After=graphical-session.target

[Service]
Type=dbus
BusName=io.github.kigathi_chege.Vigil
ExecStart=${gjs} -m ${daemon}
Restart=on-failure
RestartSec=10
Nice=10
MemoryHigh=256M
MemoryMax=384M
CPUQuota=20%

[Install]
WantedBy=graphical-session.target
`;
    GLib.mkdir_with_parents(GLib.path_get_dirname(unitPath()), 0o755);
    GLib.file_set_contents(unitPath(), unit);
    run(['systemctl', '--user', 'daemon-reload']);
    const r = run(['systemctl', '--user', 'enable', '--now', UNIT]);
    if (!r.ok) {
        err(`systemd refused: ${r.output.trim()}`);
        exitCode = 1;
        return;
    }
    out(`vigild is running and will start with your session (${unitPath()}).`);
    out('It uses at most 20% of one core and 384 MB; `vigil remove-service` undoes this.');
}

async function cmdRemoveService() {
    run(['systemctl', '--user', 'disable', '--now', UNIT]);
    try {
        Gio.File.new_for_path(unitPath()).delete(null);
    } catch {}
    run(['systemctl', '--user', 'daemon-reload']);
    out('vigild stopped and removed. Saved history (if any) stays in ~/.local/state/vigil until you delete it.');
}

function help(args) {
    const labs = settings.get_boolean('ai-enabled');
    out(`${C.bold}vigil${C.off} ${VERSION}: what is using this machine, and why it is slow.

  vigil                       same as \`vigil top\`
  vigil top [--by cpu|memory|swap] [-n 15] [--all] [--expand] [--once]
                              apps, containers, terminal tabs and services, live
  vigil why                   plain-language summary: pressure, alerts, top holders
  vigil tree <group>          one group's sub-groups and process tree
                              (<group> is a name, part of one, or a pid in it)
  vigil groups [--kind app|container|terminal|service|system]
  vigil history [--since 2h] [<group>]   needs vigild
  vigil watch                 print alerts as they happen (needs vigild)
  vigil act <group> <pause|resume|end|kill|stop|restart> [--yes]
  vigil ignore [<group>]      never alert on it (no argument: list)
  vigil unignore <group>
  vigil status                one line, exit code 0/1/2 for normal/warning/danger${labs ? `
  vigil explain [question] [--yes]   AI explanation of a masked snapshot (Labs)` : ''}
  vigil install-service       run vigild (history and alerts) with your session
  vigil remove-service

  Every command takes --json. --no-daemon samples directly even if vigild runs.
  Colors follow NO_COLOR and whether output is a terminal.`);
}

const COMMANDS = {
    top: cmdTop, why: cmdWhy, tree: cmdTree, groups: cmdGroups, history: cmdHistory, watch: cmdWatch,
    act: cmdAct, ignore: a => cmdIgnore(a, true), unignore: a => cmdIgnore(a, false), status: cmdStatus,
    explain: cmdExplain, 'install-service': cmdInstallService, 'remove-service': cmdRemoveService,
    help, version: () => out(VERSION),
};

const args = parseArgs(ARGV);
const name = args._[0] ?? 'top';
const command = args.help || args['h'] ? help : COMMANDS[name];
if (!command) {
    err(`unknown command “${name}”. Try \`vigil help\`.`);
    imports.system.exit(2);
}
const loop = new GLib.MainLoop(null, false);
Promise.resolve().then(() => command(args)).catch(e => {
    err(e.message ?? String(e));
    if (GLib.getenv('VIGIL_DEBUG'))
        printerr(e.stack);
    exitCode = 1;
}).finally(() => loop.quit());
loop.run();
imports.system.exit(exitCode);
