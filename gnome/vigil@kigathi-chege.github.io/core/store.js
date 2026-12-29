// Saved history: one JSON object per minute, one file per hour, under ~/.local/state/vigil/history.
// Plain files need nothing installed, are easy to inspect, and retention is just deleting old ones.
// Everything written goes through the secret masking first.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {listDir, readText} from './host.js';
import {redactDeep} from './redact.js';

const encoder = new TextEncoder();
const KEEP_GROUPS = 20;

export function defaultDir() {
    return GLib.build_filenamev([GLib.get_user_state_dir(), 'vigil', 'history']);
}

function hourName(t) {
    return `${GLib.DateTime.new_from_unix_utc(Math.floor(t)).format('%Y-%m-%dT%H')}.jsonl`;
}

function hourStart(name) {
    const m = name.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2})\.jsonl$/);
    if (!m)
        return null;
    return GLib.DateTime.new_utc(+m[1], +m[2], +m[3], +m[4], 0, 0).to_unix();
}

export class HistoryStore {
    constructor(dir = defaultDir()) {
        this.dir = dir;
    }

    // Keeps the groups that mattered that minute: the busiest and the biggest, not every idle service.
    trim(record) {
        const groups = [...record.groups]
            .filter(g => g.cpu >= 1 || g.mem >= 50 * 1024 * 1024 || g.swap >= 100 * 1024 * 1024)
            .sort((a, b) => (b.cpu * 1e7 + b.mem / 100) - (a.cpu * 1e7 + a.mem / 100))
            .slice(0, KEEP_GROUPS)
            .map(g => ({identity: g.identity, name: g.name, kind: g.kind, cmd: g.cmd ?? '',
                cpu: round(g.cpu, 1), mem: Math.round(g.mem), swap: Math.round(g.swap)}));
        return redactDeep({t: Math.round(record.t), system: roundAll(record.system), groups});
    }

    append(record) {
        GLib.mkdir_with_parents(this.dir, 0o700);
        const line = `${JSON.stringify(this.trim(record))}\n`;
        const file = Gio.File.new_for_path(`${this.dir}/${hourName(record.t)}`);
        const stream = file.append_to(Gio.FileCreateFlags.PRIVATE, null);
        stream.write_all(encoder.encode(line), null);
        stream.close(null);
    }

    files() {
        return listDir(this.dir).filter(n => hourStart(n) !== null).sort();
    }

    // Records from `since` (unix seconds) on, oldest first.
    load(since = 0) {
        const out = [];
        for (const name of this.files()) {
            if (hourStart(name) + 3600 < since)
                continue;
            for (const line of (readText(`${this.dir}/${name}`) ?? '').split('\n')) {
                if (!line)
                    continue;
                try {
                    const r = JSON.parse(line);
                    if (r.t >= since)
                        out.push(r);
                } catch {}
            }
        }
        return out;
    }

    prune(retentionDays, now = GLib.get_real_time() / 1e6) {
        const cut = now - retentionDays * 86400;
        let removed = 0;
        for (const name of this.files()) {
            if (hourStart(name) + 3600 < cut) {
                try {
                    Gio.File.new_for_path(`${this.dir}/${name}`).delete(null);
                    removed++;
                } catch {}
            }
        }
        return removed;
    }

    // {bytes, files, perDay, days}: what is on disk, and what a day costs at the current rate.
    usage() {
        let bytes = 0, oldest = null, newest = null;
        const files = this.files();
        for (const name of files) {
            try {
                bytes += Gio.File.new_for_path(`${this.dir}/${name}`).query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null).get_size();
            } catch {}
            const h = hourStart(name);
            oldest = Math.min(oldest ?? h, h);
            newest = Math.max(newest ?? h, h);
        }
        const hours = files.length ? (newest - oldest) / 3600 + 1 : 0;
        return {bytes, files: files.length, days: hours / 24, perDay: hours ? bytes / hours * 24 : null};
    }

    clear() {
        for (const name of this.files()) {
            try {
                Gio.File.new_for_path(`${this.dir}/${name}`).delete(null);
            } catch {}
        }
    }
}

function round(v, digits = 0) {
    const f = 10 ** digits;
    return Math.round((v ?? 0) * f) / f;
}

function roundAll(obj) {
    const out = {};
    for (const [k, v] of Object.entries(obj ?? {}))
        out[k] = typeof v === 'number' ? round(v, k === 'cpu' || k === 'memSome' ? 1 : 0) : v;
    return out;
}
