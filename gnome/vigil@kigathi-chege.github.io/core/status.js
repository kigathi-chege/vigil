// The top-bar color, and one line saying why. By default it follows pressure (PSI): how much of the
// time programs were actually stalled waiting for memory or CPU, which is what "slow" means. Usage
// percentages are kept as an option, and as the fallback where the kernel has no PSI.
import {formatBytes, formatCores, formatDuration} from './format.js';
import {now} from './host.js';

export class StatusJudge {
    constructor(settings) {
        this._settings = settings;
        this._swapSince = null;
        this._cpuHistory = [];
    }

    judge(system, groups = null) {
        const s = this._settings;
        const psi = system.pressure?.memory;
        const mode = s.get_string('color-by') === 'usage' || !psi ? 'usage' : 'pressure';
        const result = mode === 'pressure' ? this._pressure(system) : this._usage(system);
        result.mode = mode;
        result.headline = result.level === 'normal' ? null : headline(result, system, groups);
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
            danger.push({kind: 'memory', text: `everything stalled on memory ${memFull.toFixed(0)}% of the time`});
        if (memSome >= s.get_uint('pressure-memory-danger'))
            danger.push({kind: 'memory', text: `memory pressure ${memSome.toFixed(0)}%`});
        else if (memSome >= s.get_uint('pressure-memory-warning'))
            warning.push({kind: 'memory', text: `memory pressure ${memSome.toFixed(0)}%`});
        if (swapping)
            warning.push({kind: 'swap', text: `reading back from swap at ${formatBytes(swapIn)}/s for ${formatDuration(swapFor)}`});
        if (cpuSome >= s.get_uint('pressure-cpu-warning'))
            warning.push({kind: 'cpu', text: `CPU pressure ${cpuSome.toFixed(0)}%`});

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
        const over = limit => metrics.filter(([, , v]) => v >= limit).map(([kind, n, v]) => ({kind, text: `${n} ${v.toFixed(0)}%`}));
        const dangerous = over(s.get_uint('danger-level'));
        if (dangerous.length)
            return {level: 'danger', reasons: dangerous};
        const warn = over(s.get_uint('warning-level'));
        return warn.length ? {level: 'warning', reasons: warn} : {level: 'normal', reasons: []};
    }
}

// "Memory pressure 18%: Firefox holds 6.1 GB (3.0 GB in swap)."
function headline(result, system, groups) {
    const first = result.reasons[0];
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
