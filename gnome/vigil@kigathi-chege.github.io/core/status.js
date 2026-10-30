// The top-bar color, and one line saying why. By default the worst of three signals wins:
//  - pressure (PSI): the share of the last minute programs spent stalled on memory or a CPU. It is
//    precise, but it only rises once the machine is already thrashing;
//  - usage: memory in use (not counting reclaimable cache) and swap, against the warning and danger
//    levels, which shows trouble coming;
//  - alerts: something has been busy, or stuck on a core, for a long time.
// Pressure-only and usage-only are options; without PSI, pressure is left out.
import {formatBytes, formatCores, formatDuration} from './format.js';
import {now} from './host.js';

export class StatusJudge {
    constructor(settings) {
        this._settings = settings;
        this._swapSince = null;
        this._cpuHistory = [];
    }

    // `detections` are the active alerts; warning-level ones turn the pill amber (a setting).
    judge(system, groups = null, detections = []) {
        const s = this._settings;
        const psi = Boolean(system.pressure?.memory);
        let mode = s.get_string('color-by');
        if (!['combined', 'pressure', 'usage'].includes(mode))
            mode = 'combined';
        if (mode === 'pressure' && !psi)
            mode = 'usage';
        // Both are evaluated every time, so sustained swap-in and the CPU average keep their history.
        const parts = [];
        const pressure = psi ? this._pressure(system) : null;
        const usage = this._usage(system);
        if (pressure && mode !== 'usage')
            parts.push(pressure);
        if (mode !== 'pressure')
            parts.push(usage);
        if (s.get_boolean('alert-detections'))
            parts.push(alertsPart(detections));
        const rank = {normal: 0, warning: 1, danger: 2};
        const level = parts.reduce((worst, p) => rank[p.level] > rank[worst] ? p.level : worst, 'normal');
        const reasons = [
            ...parts.flatMap(p => p.reasons.filter(r => r.level === 'danger')),
            ...parts.flatMap(p => p.reasons.filter(r => r.level !== 'danger')),
        ];
        const result = {level, reasons, mode};
        result.headline = level === 'normal' ? null : headline(result, system, groups);
        return result;
    }

    _pressure(system) {
        const s = this._settings;
        const memSome = system.pressure.memory?.some?.avg60 ?? 0;
        const memFull = system.pressure.memory?.full?.avg60 ?? 0;
        const cpuSome = system.pressure.cpu?.some?.avg60 ?? 0;

        // Swap-in has to last before it counts: one burst while switching apps is normal.
        const t = system.time ?? now();
        const swapIn = system.swapInRate ?? 0;
        if (swapIn >= s.get_uint('swap-in-warning') * 1024)
            this._swapSince ??= t;
        else
            this._swapSince = null;
        const swapFor = this._swapSince === null ? 0 : t - this._swapSince;
        const swapping = this._swapSince !== null && swapFor >= s.get_uint('swap-in-seconds');

        const danger = [], warning = [];
        if (memFull >= s.get_uint('pressure-memory-full-danger'))
            danger.push({kind: 'memory', level: 'danger', text: `everything stalled on memory ${memFull.toFixed(0)}% of the time`});
        if (memSome >= s.get_uint('pressure-memory-danger'))
            danger.push({kind: 'memory', level: 'danger', text: `memory pressure ${memSome.toFixed(0)}%`});
        else if (memSome >= s.get_uint('pressure-memory-warning'))
            warning.push({kind: 'memory', level: 'warning', text: `memory pressure ${memSome.toFixed(0)}%`});
        if (swapping)
            warning.push({kind: 'swap', level: 'warning', text: `reading back from swap at ${formatBytes(swapIn)}/s for ${formatDuration(swapFor)}`});
        if (cpuSome >= s.get_uint('pressure-cpu-warning'))
            warning.push({kind: 'cpu', level: 'warning', text: `CPU pressure ${cpuSome.toFixed(0)}%`});

        if (danger.length)
            return {level: 'danger', reasons: [...danger, ...warning]};
        return warning.length ? {level: 'warning', reasons: warning} : {level: 'normal', reasons: []};
    }

    // The original rule: the worst of the chosen percentages against the warning and danger levels.
    // CPU is averaged over about 10 seconds so a single busy moment doesn't flash the bar.
    _usage(system) {
        const s = this._settings;
        if (system.cpu !== null && system.cpu !== undefined)
            this._cpuHistory.push(system.cpu);
        const keep = Math.max(1, Math.round(10 / Math.max(1, s.get_uint('refresh-interval'))));
        this._cpuHistory.splice(0, Math.max(0, this._cpuHistory.length - keep));
        const cpuAvg = this._cpuHistory.length ? this._cpuHistory.reduce((a, b) => a + b, 0) / this._cpuHistory.length : 0;

        const metrics = [];
        if (s.get_boolean('alert-memory'))
            metrics.push(['memory', 'memory', system.memPercent]);
        if (s.get_boolean('alert-swap') && system.swapTotal)
            metrics.push(['swap', 'swap', system.swapPercent]);
        if (s.get_boolean('alert-cpu'))
            metrics.push(['cpu', 'CPU', cpuAvg]);
        const label = {memory: 'memory in use', swap: 'swap in use', cpu: 'CPU'};
        const over = (limit, level) => metrics.filter(([, , v]) => v >= limit)
            .map(([kind, , v]) => ({kind, level, text: `${label[kind]} ${v.toFixed(0)}%`}));
        const dangerous = over(s.get_uint('danger-level'), 'danger');
        if (dangerous.length)
            return {level: 'danger', reasons: dangerous};
        const warn = over(s.get_uint('warning-level'), 'warning');
        return warn.length ? {level: 'warning', reasons: warn} : {level: 'normal', reasons: []};
    }
}

// Warning-level alerts (long-running load, a runaway process) count as a warning.
function alertsPart(detections) {
    const warn = (detections ?? []).filter(d => d.severity === 'warning');
    if (!warn.length)
        return {level: 'normal', reasons: []};
    return {level: 'warning', reasons: warn.map(d => ({kind: 'alert', level: 'warning', text: d.sentence}))};
}

// "Memory pressure 18%: Firefox holds 6.1 GB (3.0 GB in swap)." An alert speaks for itself.
function headline(result, system, groups) {
    const first = result.reasons[0];
    if (first.kind === 'alert') {
        const more = result.reasons.length - 1;
        return `${first.text}${more ? ` (+${more} more)` : ''}`;
    }
    const what = first.text.charAt(0).toUpperCase() + first.text.slice(1);
    if (!groups?.length)
        return `${what}.`;
    if (first.kind === 'cpu') {
        const top = [...groups].sort((a, b) => (b.cpu ?? 0) - (a.cpu ?? 0))[0];
        return `${what}: ${top.name} is using ${formatCores(top.cpu)}.`;
    }
    const byMem = [...groups].sort((a, b) => (b.memBytes ?? 0) - (a.memBytes ?? 0))[0];
    const bySwap = [...groups].sort((a, b) => (b.swapBytes ?? 0) - (a.swapBytes ?? 0))[0];
    let text = `${what}: ${byMem.name} holds ${formatBytes(byMem.memBytes)}`;
    if (byMem.swapBytes > 64 * 1024 * 1024)
        text += ` (${formatBytes(byMem.swapBytes)} in swap)`;
    if (bySwap !== byMem && bySwap.swapBytes > 256 * 1024 * 1024)
        text += `; ${bySwap.name} has ${formatBytes(bySwap.swapBytes)} in swap`;
    return `${text}.`;
}
