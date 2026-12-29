// Alerts worth a sentence: load that has gone on for a long time, memory that keeps growing, swap
// held under pressure, a process on a full core, and something new among the heaviest. Rules see
// only numbers and names; nothing here knows what any particular app is.
import {formatBytes, formatCores, formatDuration} from './format.js';

const MB = 1024 * 1024;

function inPlainWords(g) {
    const kind = {container: 'Container', terminal: 'Terminal tab', service: 'Service', system: 'System service',
        project: 'Project', session: 'Session'}[g.kind] ?? '';
    const where = g.kind === 'container' && g.project ? ` (${g.project})` : '';
    return kind ? `${kind} “${g.name}”${where}` : g.name;
}

// "Container “x”" → "container “x”" mid-sentence; app names keep their capitals.
function lowerFirst(text) {
    return /^(Container|Terminal|Service|System|Project|Session) /.test(text) ? text[0].toLowerCase() + text.slice(1) : text;
}

export class Detector {
    constructor(settings) {
        this._settings = settings;
    }

    // `groups`: the latest flat groups. `status`: from StatusJudge. `t`: wall-clock seconds.
    // `topProcess(group)` optionally names the busiest process in a group (for runaway alerts).
    evaluate(history, groups, status, t, {topProcess = null} = {}) {
        const s = this._settings;
        const ignored = new Set(s.get_strv('ignored-groups'));
        const live = groups.filter(g => !ignored.has(g.identity) && !(g.project && ignored.has(`project:${g.project}`)));
        const out = [];
        if (s.get_boolean('detect-sustained'))
            out.push(...this._sustained(history, live, t));
        if (s.get_boolean('detect-runaway'))
            out.push(...this._runaway(history, live, t, topProcess));
        if (s.get_boolean('detect-growth'))
            out.push(...this._growth(history, live, t));
        if (s.get_boolean('detect-swap-holders') && status?.level && status.level !== 'normal')
            out.push(...this._swapHolders(live, status));
        if (s.get_boolean('detect-new-heavy'))
            out.push(...this._newHeavy(history, live, t));
        // One alert per group: the most serious rule wins.
        const rank = {runaway: 0, sustained: 1, growth: 2, swap: 3, new: 4};
        const best = new Map();
        for (const d of out.sort((a, b) => rank[a.rule] - rank[b.rule])) {
            if (!best.has(d.identity))
                best.set(d.identity, d);
        }
        return [...best.values()];
    }

    // Average CPU over the window at or above the threshold, every minute of it above half the
    // threshold (so one burst doesn't count), and the group present for the whole window.
    _sustained(history, groups, t) {
        const s = this._settings;
        const limit = s.get_uint('sustained-percent');
        const window = s.get_uint('sustained-minutes') * 60;
        const out = [];
        for (const g of groups) {
            const h = history.group(g.identity);
            if (!h || t - h.firstSeen < window - 30)
                continue;
            const mins = history.minutes(g.identity, t - window, 'cpu');
            if (mins.length < Math.max(2, window / 60 - 1))
                continue;
            const avg = mins.reduce((a, m) => a + m.v, 0) / mins.length;
            if (avg < limit || mins.some(m => m.v < limit / 2))
                continue;
            // How long has it really been going? Walk back through all history.
            const all = history.minutes(g.identity, 0, 'cpu');
            let since = all.at(-1).t;
            for (let i = all.length - 1; i >= 0 && all[i].v >= limit * 0.6; i--)
                since = all[i].t;
            const duration = Math.max(window, t - since);
            const partner = this._alsoBusy(history, groups, g, t - window);
            out.push({
                rule: 'sustained', identity: g.identity, groupId: g.id, name: g.name, kind: g.kind, since: t - duration,
                value: avg, severity: 'warning',
                sentence: `${inPlainWords(g)} has used ${formatCores(avg)} for ${formatDuration(duration)}` +
                    (partner ? `, while ${lowerFirst(inPlainWords(partner.g))} was also busy (${formatCores(partner.avg)})` : '') + '.',
            });
        }
        return out;
    }

    // Another group busy over the same window: in the same Compose project first, else anything.
    _alsoBusy(history, groups, g, since) {
        let best = null;
        for (const o of groups) {
            if (o.identity === g.identity)
                continue;
            const mins = history.minutes(o.identity, since, 'cpu');
            if (mins.length < 2)
                continue;
            const avg = mins.reduce((a, m) => a + m.v, 0) / mins.length;
            if (avg < 10 || mins.some(m => m.v < 5))
                continue;
            const score = avg + (g.project && o.project === g.project ? 1000 : 0);
            if (!best || score > best.score)
                best = {g: o, avg, score};
        }
        return best;
    }

    _runaway(history, groups, t, topProcess) {
        const s = this._settings;
        const limit = s.get_uint('runaway-percent');
        const window = s.get_uint('runaway-minutes') * 60;
        const out = [];
        for (const g of groups) {
            const pts = history.series(g.identity, t - window);
            if (pts.length < 3 || t - pts[0].t < window * 0.8 || pts.some(p => p.cpu < limit))
                continue;
            const proc = topProcess?.(g);
            if (proc && proc.cpu !== null && proc.cpu < limit)
                continue;
            const who = proc ? `“${proc.name}” in ${lowerFirst(inPlainWords(g))}` : inPlainWords(g);
            out.push({
                rule: 'runaway', identity: g.identity, groupId: g.id, name: g.name, kind: g.kind, since: pts[0].t,
                value: proc?.cpu ?? g.cpu, severity: 'warning', pid: proc?.pid ?? null,
                sentence: `${who} is using a full core and has for ${formatDuration(t - pts[0].t)}.`,
            });
        }
        return out;
    }

    // Up by at least N MB and P% over the window, and rising in most of it (not one jump).
    _growth(history, groups, t) {
        const s = this._settings;
        const window = s.get_uint('growth-minutes') * 60;
        const minBytes = s.get_uint('growth-mb') * MB;
        const minPct = s.get_uint('growth-percent');
        const out = [];
        for (const g of groups) {
            const h = history.group(g.identity);
            if (!h || t - h.firstSeen < window - 60)
                continue;
            const mins = history.minutes(g.identity, t - window, 'mem');
            if (mins.length < 6)
                continue;
            const slices = 6, size = Math.floor(mins.length / slices);
            const means = Array.from({length: slices}, (_, i) => {
                const part = mins.slice(i * size, i === slices - 1 ? mins.length : (i + 1) * size);
                return part.reduce((a, m) => a + m.v, 0) / part.length;
            });
            const from = means[0], to = means.at(-1);
            const rising = means.slice(1).filter((m, i) => m > means[i] * 1.01).length;
            if (to - from < minBytes || (to - from) / Math.max(from, 1) * 100 < minPct || rising < slices - 2)
                continue;
            out.push({
                rule: 'growth', identity: g.identity, groupId: g.id, name: g.name, kind: g.kind, since: t - window,
                value: to - from, severity: 'info',
                sentence: `${inPlainWords(g)} has grown from ${formatBytes(from)} to ${formatBytes(to)} in the last ${formatDuration(window)}.`,
            });
        }
        return out;
    }

    _swapHolders(groups, status) {
        const memoryTrouble = status.reasons.some(r => r.kind === 'memory' || r.kind === 'swap');
        if (!memoryTrouble)
            return [];
        const top = [...groups].filter(g => (g.swapBytes ?? 0) >= 256 * MB)
            .sort((a, b) => b.swapBytes - a.swapBytes).slice(0, 2);
        return top.map((g, i) => ({
            rule: 'swap', identity: g.identity, groupId: g.id, name: g.name, kind: g.kind, since: null,
            value: g.swapBytes, severity: 'info',
            sentence: `${inPlainWords(g)} has ${formatBytes(g.swapBytes)} in swap` +
                (i === 0 ? '; closing or restarting it would free the most memory.' : '.'),
        }));
    }

    // Appeared in the last 5 minutes and is already among the top three, by CPU or memory.
    // Not in the first 10 minutes of history, when everything is "new".
    _newHeavy(history, groups, t) {
        if (history.started === null || t - history.started < 600)
            return [];
        const top = key => [...groups].sort((a, b) => (b[key] ?? 0) - (a[key] ?? 0)).slice(0, 3);
        const out = [];
        for (const g of new Set([...top('cpu'), ...top('memBytes')])) {
            const h = history.group(g.identity);
            if (!h || t - h.firstSeen > 300 || ((g.cpu ?? 0) < 25 && (g.memBytes ?? 0) < 500 * MB))
                continue;
            const what = (g.cpu ?? 0) >= 25 ? `is using ${formatCores(g.cpu)}` : `holds ${formatBytes(g.memBytes)}`;
            out.push({
                rule: 'new', identity: g.identity, groupId: g.id, name: g.name, kind: g.kind, since: h.firstSeen,
                value: g.cpu, severity: 'info',
                sentence: `${inPlainWords(g)} started ${formatDuration(t - h.firstSeen)} ago and already ${what}.`,
            });
        }
        return out;
    }
}

// Which detections deserve a notification now: new ones, at most one per group per interval,
// never in quiet hours. Remembers what it has sent.
export class NotifyGate {
    constructor(settings) {
        this._settings = settings;
        this._sent = new Map();
    }

    filter(detections, t, hour) {
        const s = this._settings;
        if (!s.get_boolean('notifications'))
            return [];
        if (s.get_boolean('quiet-hours')) {
            const a = s.get_uint('quiet-start'), b = s.get_uint('quiet-end');
            if (a <= b ? hour >= a && hour < b : hour >= a || hour < b)
                return [];
        }
        const gap = s.get_uint('notify-interval-minutes') * 60;
        const out = [];
        for (const d of detections) {
            if (d.severity === 'info' && d.rule === 'swap')
                continue;
            const last = this._sent.get(d.identity);
            if (last !== undefined && t - last < gap)
                continue;
            this._sent.set(d.identity, t);
            out.push(d);
        }
        return out;
    }
}
