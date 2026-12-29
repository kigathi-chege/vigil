// Numbers as people read them.

export function formatBytes(bytes) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    bytes = Math.max(0, bytes ?? 0);
    while (bytes >= 1024 && i < units.length - 1) {
        bytes /= 1024;
        i++;
    }
    return `${bytes.toFixed(i >= 3 ? 1 : 0)} ${units[i]}`;
}

export function formatUptime(seconds) {
    const d = Math.floor(seconds / 86400), h = Math.floor(seconds % 86400 / 3600), m = Math.floor(seconds % 3600 / 60);
    return d ? `${d}d ${h}h ${m}m` : h ? `${h}h ${m}m` : `${m}m`;
}

// "55 min", "2 h 10 min", "40 s".
export function formatDuration(seconds) {
    seconds = Math.round(seconds);
    if (seconds < 90)
        return `${seconds} s`;
    const m = Math.round(seconds / 60);
    if (m < 90)
        return `${m} min`;
    const h = Math.floor(m / 60);
    return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

// CPU where 100 = one core, as "40% of a core" or "2.3 cores".
export function formatCores(percent) {
    if (percent === null || percent === undefined)
        return '…';
    return percent >= 150 ? `${(percent / 100).toFixed(1)} cores` : `${percent.toFixed(0)}% of a core`;
}

export function formatPercent(v) {
    return v === null || v === undefined ? '…' : `${v.toFixed(0)}%`;
}

// Eight-step text sparkline for a series of numbers.
export function sparkline(values, width = 20) {
    const bars = '▁▂▃▄▅▆▇█';
    const v = values.filter(x => Number.isFinite(x)).slice(-width);
    if (!v.length)
        return '';
    const max = Math.max(...v), min = Math.min(0, ...v);
    return v.map(x => bars[max === min ? 0 : Math.min(7, Math.floor((x - min) / (max - min) * 7.999))]).join('');
}
