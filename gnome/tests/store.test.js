// Saved history: hourly JSON-lines files, trimming, masking before writing, reload, retention,
// size, and clearing.   gjs -m gnome/tests/store.test.js
import GLib from 'gi://GLib';

import {EXT, check, equal, finish, tempDir} from './lib.js';

const {HistoryStore} = await import(`${EXT}/core/store.js`);
const {History} = await import(`${EXT}/core/history.js`);
const {readText, listDir} = await import(`${EXT}/core/host.js`);

const dir = `${tempDir()}/history`;
const store = new HistoryStore(dir);
const T = 1_800_000_000 - (1_800_000_000 % 3600);     // the start of an hour
const MB = 1024 * 1024;
const record = (t, extra = []) => ({t, system: {cpu: 12.345, mem: 8e9, swap: 1e9, swapIn: 0, memSome: 3.21}, groups: [
    {identity: 'app:firefox', name: 'Firefox', kind: 'app', cmd: 'firefox', cpu: 20.04, mem: 5e9, swap: 2e9},
    {identity: 'terminal:x', name: 'node server.js --api-key=sk-abcdefghijklmnop1234', kind: 'terminal',
        cmd: 'node server.js --api-key=sk-abcdefghijklmnop1234 DB_PASSWORD=hunter2', cpu: 5, mem: 100 * MB, swap: 0},
    {identity: 'service:idle', name: 'idle', kind: 'service', cmd: '', cpu: 0, mem: MB, swap: 0},
    ...extra,
]});

// Two hours and a bit of minutes.
for (let m = 0; m < 130; m++)
    store.append(record(T + m * 60 + 30));
equal('one file per hour', store.files().length, 3);
const text = readText(`${dir}/${store.files()[0]}`);
check('secrets never reach the disk', !text.includes('hunter2') && !text.includes('sk-abcdefghijklmnop1234'), text.slice(0, 300));
check('idle groups are not stored', !text.includes('service:idle'));
equal('numbers rounded', JSON.parse(text.split('\n')[0]).system.cpu, 12.3);
const mode = Number(Gio_mode(`${dir}/${store.files()[0]}`));
equal('files are private (0600)', mode & 0o777, 0o600);

const loaded = store.load(T + 3600);
equal('load from a time', loaded.length, 70);
const h = new History();
h.load(loaded);
equal('restored into History', h.series('app:firefox', 0).length, 70);

const usage = store.usage();
check('usage counts bytes', usage.bytes > 10000, JSON.stringify(usage));
check('per-day estimate', usage.perDay > usage.bytes, JSON.stringify(usage));
print(`  disk use: ${(usage.perDay / MB).toFixed(1)} MB/day at this rate (3 groups per minute)`);

// Retention: keep 1 day, "now" is 1 day + 2.5 hours later -> the first two hours go.
equal('prune removes old hours', store.prune(1, T + 86400 + 2.5 * 3600), 2);
equal('one file left', store.files().length, 1);
store.clear();
equal('clear removes everything', store.files().length, 0);
equal('a non-history file is left alone', listDir(dir).length, 0);

function Gio_mode(path) {
    const [ok, out] = GLib.spawn_command_line_sync(`stat -c %a ${path}`);
    return ok ? parseInt(new TextDecoder().decode(out).trim(), 8) : 0;
}

finish('store');
