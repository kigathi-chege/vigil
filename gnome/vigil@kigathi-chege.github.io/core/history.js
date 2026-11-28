// What each group did over time. Recent samples are kept as they came (the last `fineSeconds`),
// older ones as one-minute averages (the last `coarseHours`). Groups are keyed by their stable
// identity, so an app restarted with a new cgroup keeps its history.

const FINE_SECONDS = 600;

export class History {
    constructor({coarseHours = 24, fineSeconds = FINE_SECONDS, onMinute = null} = {}) {
        this.coarseSeconds = coarseHours * 3600;
        this.fineSeconds = fineSeconds;
        this.onMinute = onMinute;
        this._groups = new Map();   // identity -> {name, kind, firstSeen, lastSeen, fine: [], coarse: []}
        this._system = {fine: [], coarse: []};
        this._minute = null;        // the minute being accumulated: {start, system: [], groups: Map}
        this.started = null;
    }

    // `t` is wall-clock seconds. `groups` are flat groups (containers, not projects).
    add(t, system, groups) {
        this.started ??= t;
        const sys = {t, cpu: system.cpu ?? 0, mem: system.memUsed ?? 0, swap: system.swapUsed ?? 0,
            memSome: system.pressure?.memory?.some?.avg10 ?? null, swapIn: system.swapInRate ?? 0};
        this._system.fine.push(sys);
        for (const g of groups) {
            let h = this._groups.get(g.identity);
            if (!h) {
                h = {identity: g.identity, firstSeen: t, fine: [], coarse: []};
                this._groups.set(g.identity, h);
            }
            Object.assign(h, {name: g.name, kind: g.kind, id: g.id, project: g.project ?? null, lastSeen: t});
            h.fine.push({t, cpu: g.cpu ?? 0, mem: g.memBytes ?? 0, swap: g.swapBytes ?? 0});
        }
        this._accumulate(t, sys, groups);
        this._prune(t);
    }

    _accumulate(t, sys, groups) {
        const start = Math.floor(t / 60) * 60;
        if (this._minute && this._minute.start !== start)
            this._closeMinute();
        this._minute ??= {start, system: [], groups: new Map()};
        this._minute.system.push(sys);
        for (const g of groups) {
            const m = this._minute.groups.get(g.identity) ?? {name: g.name, kind: g.kind, cmd: g.cmd ?? g.detail ?? '', points: []};
            m.points.push({cpu: g.cpu ?? 0, mem: g.memBytes ?? 0, swap: g.swapBytes ?? 0});
            this._minute.groups.set(g.identity, m);
        }
    }

    _closeMinute() {
        const m = this._minute;
        this._minute = null;
        const avg = (list, k) => list.reduce((a, p) => a + p[k], 0) / list.length;
        const t = m.start + 30;
        const sys = {t, cpu: avg(m.system, 'cpu'), mem: avg(m.system, 'mem'), swap: avg(m.system, 'swap'),
            swapIn: avg(m.system, 'swapIn'), memSome: Math.max(...m.system.map(p => p.memSome ?? 0))};
        this._system.coarse.push(sys);
        const groups = [];
        for (const [identity, g] of m.groups) {
            const point = {t, cpu: avg(g.points, 'cpu'), mem: avg(g.points, 'mem'), swap: avg(g.points, 'swap')};
            this._groups.get(identity)?.coarse.push(point);
            groups.push({identity, name: g.name, kind: g.kind, cmd: g.cmd, ...point});
        }
        this.onMinute?.({t, system: sys, groups});
    }

    _prune(t) {
        const fineCut = t - this.fineSeconds, coarseCut = t - this.coarseSeconds;
        const trim = (list, cut) => {
            let i = 0;
            while (i < list.length && list[i].t < cut)
                i++;
            if (i)
                list.splice(0, i);
        };
        trim(this._system.fine, fineCut);
        trim(this._system.coarse, coarseCut);
        for (const [identity, h] of this._groups) {
            trim(h.fine, fineCut);
            trim(h.coarse, coarseCut);
            if (!h.fine.length && !h.coarse.length)
                this._groups.delete(identity);
        }
    }

    // Restores minute records (from disk) so detection and `vigil history` see the past.
    load(records) {
        for (const r of records) {
            this.started = Math.min(this.started ?? r.t, r.t);
            this._system.coarse.push({...r.system, t: r.t});
            for (const g of r.groups) {
                let h = this._groups.get(g.identity);
                if (!h) {
                    h = {identity: g.identity, firstSeen: r.t, fine: [], coarse: []};
                    this._groups.set(g.identity, h);
                }
                Object.assign(h, {name: g.name, kind: g.kind, lastSeen: Math.max(h.lastSeen ?? 0, r.t)});
                h.coarse.push({t: r.t, cpu: g.cpu, mem: g.mem, swap: g.swap});
            }
        }
        this._system.coarse.sort((a, b) => a.t - b.t);
        for (const h of this._groups.values())
            h.coarse.sort((a, b) => a.t - b.t);
    }

    // Points since `since` (wall-clock seconds): minute averages where fine samples have expired.
    series(identity, since = 0) {
        const h = identity === null ? this._system : this._groups.get(identity);
        if (!h)
            return [];
        const fineStart = h.fine.length ? h.fine[0].t : Infinity;
        return [...h.coarse.filter(p => p.t >= since && p.t < fineStart), ...h.fine.filter(p => p.t >= since)];
    }

    // Average of `key` per minute, newest last: smooths 2-second samples for the rules.
    minutes(identity, since, key) {
        const buckets = new Map();
        for (const p of this.series(identity, since)) {
            const b = Math.floor(p.t / 60);
            const e = buckets.get(b) ?? {sum: 0, n: 0, t: b * 60};
            e.sum += p[key];
            e.n++;
            buckets.set(b, e);
        }
        return [...buckets.values()].sort((a, b) => a.t - b.t).map(e => ({t: e.t, v: e.sum / e.n}));
    }

    group(identity) {
        return this._groups.get(identity) ?? null;
    }

    identities() {
        return [...this._groups.keys()];
    }

    // For sparklines: the last `count` CPU or memory values of a group.
    recent(identity, key, count = 30) {
        return this.series(identity, 0).slice(-count).map(p => p[key]);
    }

    get span() {
        return this.started === null ? 0 : (this._system.fine.at(-1)?.t ?? this.started) - this.started;
    }

    clear() {
        this._groups.clear();
        this._system = {fine: [], coarse: []};
        this._minute = null;
        this.started = null;
    }
}
