// Alert rules replayed against recorded-style histories: the 2026-10-30 incident, a slow leak, a
// compile spike that must stay quiet, a runaway process, something new and heavy, and the
// notification gate.   gjs -m gnome/tests/detect.test.js
import {EXT, check, equal, finish} from './lib.js';

const {defaultSettings} = await import(`${EXT}/core/settings.js`);
const {History} = await import(`${EXT}/core/history.js`);
const {Detector, NotifyGate} = await import(`${EXT}/core/detect.js`);

const GB = 1024 ** 3, MB = 1024 ** 2;
const T0 = 1_800_000_000;
const sys = {cpu: 20, memUsed: 8 * GB, swapUsed: 0, swapInRate: 0, pressure: {memory: {some: {avg10: 0}}}};

// Replays `minutes` of 2-second samples; `at(min)` returns the groups at that moment.
function replay(minutes, at, {history = new History(), from = 0} = {}) {
    for (let s = from * 60; s < (from + minutes) * 60; s += 2)
        history.add(T0 + s, sys, at(s / 60));
    return history;
}
const tEnd = (h, min) => T0 + min * 60;

const worker = {identity: 'container:devstack/tasks-identity-worker', id: 'w', name: 'tasks-identity-worker', kind: 'container', project: 'devstack'};
const postgres = {identity: 'container:devstack/postgres', id: 'p', name: 'postgres', kind: 'container', project: 'devstack'};
const firefox = {identity: 'app:firefox', id: 'f', name: 'Firefox', kind: 'app'};
const with_ = (g, cpu, mem = 300 * MB, swap = 0) => ({...g, cpu, memBytes: mem, swapBytes: swap});

const s = defaultSettings();
const det = new Detector(s);
const quiet = {level: 'normal', reasons: []};

// 1. The incident: the worker loops at ~40% of a core, Postgres busy alongside, Firefox idle-ish.
const incident = m => [with_(worker, 38 + (m % 3)), with_(postgres, 20 + (m % 2) * 4), with_(firefox, 4, 6 * GB, 3 * GB)];
let h = replay(9, incident);
equal('incident: nothing before 10 minutes', det.evaluate(h, incident(9), quiet, tEnd(h, 9)).length, 0);
h = replay(2, incident, {history: h, from: 9});
let found = det.evaluate(h, incident(11), quiet, tEnd(h, 11));
equal('incident: flagged at ~10 minutes', found.map(d => [d.rule, d.name]), [['sustained', 'tasks-identity-worker']]);
check('incident: names the busy partner in the same project', /while container “postgres” \(devstack\) was also busy/.test(found[0]?.sentence), found[0]?.sentence);
h = replay(44, incident, {history: h, from: 11});
found = det.evaluate(h, incident(55), quiet, tEnd(h, 55));
check('incident: duration grows to 55 min', /for 55 min/.test(found[0]?.sentence), found[0]?.sentence);
print(`  incident sentence: ${found[0]?.sentence}`);

// Under memory pressure, the biggest swap holder is named too.
const pressured = {level: 'warning', reasons: [{kind: 'memory', text: 'memory pressure 18%'}]};
found = det.evaluate(h, incident(55), pressured, tEnd(h, 55));
check('incident: swap holder named under pressure', found.some(d => d.rule === 'swap' && d.name === 'Firefox'), JSON.stringify(found.map(d => d.rule)));

// Ignored groups never alert; ignoring the project covers its containers.
s.set_strv('ignored-groups', ['project:devstack']);
equal('ignored project silences its containers', det.evaluate(h, incident(55), quiet, tEnd(h, 55)).length, 0);
s.set_strv('ignored-groups', []);

// 2. A slow leak: VS Code grows steadily from 1.2 to 2.4 GB over 30 minutes.
const code = {identity: 'app:code', id: 'c', name: 'Visual Studio Code', kind: 'app'};
const leak = m => [with_(code, 3, (1.2 + Math.min(m, 30) / 30 * 1.2) * GB)];
h = replay(31, leak);
found = det.evaluate(h, leak(31), quiet, tEnd(h, 31));
equal('leak: growth flagged', found.map(d => d.rule), ['growth']);
print(`  leak sentence: ${found[0]?.sentence}`);
// One jump (a tab opened) isn't a leak.
const jump = m => [with_(code, 3, (m < 15 ? 1.2 : 2.4) * GB)];
h = replay(31, jump);
equal('one jump: not growth', det.evaluate(h, jump(31), quiet, tEnd(h, 31)).length, 0);

// 3. A compile: 5 minutes at four cores, then idle. Must stay quiet.
const cc = {identity: 'terminal:make', id: 't', name: 'make -j8', kind: 'terminal'};
const compile = m => [with_(cc, m < 5 ? 400 : 1)];
h = replay(12, compile);
equal('compile spike: no alert', det.evaluate(h, compile(12), quiet, tEnd(h, 12)).length, 0);

// 4. Runaway: one process pinned at 100% for 3 minutes.
const esb = {identity: 'terminal:pnpm', id: 'r', name: 'pnpm dev', kind: 'terminal'};
const pinned = m => [with_(esb, 101)];
h = replay(3, pinned);
found = det.evaluate(h, pinned(3), quiet, tEnd(h, 3), {topProcess: () => ({pid: 42, name: 'esbuild', cpu: 99})});
equal('runaway flagged with the process name', found.map(d => [d.rule, d.pid]), [['runaway', 42]]);
check('runaway sentence', /“esbuild” in terminal tab “pnpm dev” is using a full core/.test(found[0]?.sentence), found[0]?.sentence);

// 5. Something new and heavy, after the first 10 minutes of history.
const steady = m => [with_(firefox, 5, 2 * GB)];
h = replay(15, steady);
const vite = {identity: 'terminal:vite', id: 'v', name: 'node vite dev', kind: 'terminal'};
const withVite = m => [...steady(m), with_(vite, 80, 600 * MB)];
h = replay(3, withVite, {history: h, from: 15});
found = det.evaluate(h, withVite(18), quiet, tEnd(h, 18));
equal('new heavy group flagged', found.map(d => [d.rule, d.name]), [['new', 'node vite dev']]);
equal('nothing is "new" in the first 10 minutes', det.evaluate(replay(3, withVite), withVite(3), quiet, T0 + 180).filter(d => d.rule === 'new').length, 0);

// History keeps minute averages for old data and reports them to the disk store.
const minutes = [];
const hm = new History({fineSeconds: 120, onMinute: r => minutes.push(r)});
replay(5, m => [with_(firefox, 10 + m, GB)], {history: hm});
equal('minute records emitted', minutes.length, 4);
equal('minute record content', [minutes[0].groups[0].identity, Math.round(minutes[0].groups[0].cpu)], ['app:firefox', 10]);
const series = hm.series('app:firefox', 0);
check('old samples kept as minute averages', series.length < 150 && series.length > 60, String(series.length));
const restored = new History();
restored.load(minutes);
equal('history restored from records', restored.series('app:firefox', 0).length, 4);

// Notifications: once per group per 30 minutes, none in quiet hours.
const gate = new NotifyGate(s);
const d1 = {identity: 'a', rule: 'sustained', severity: 'warning'};
equal('first alert notifies', gate.filter([d1], 1000, 12).length, 1);
equal('again within 30 min: silent', gate.filter([d1], 1000 + 600, 12).length, 0);
equal('after 30 min: notifies', gate.filter([d1], 1000 + 1801, 12).length, 1);
s.set_boolean('quiet-hours', true);
equal('quiet hours across midnight', gate.filter([{...d1, identity: 'b'}], 5000, 23).length, 0);
s.set_boolean('quiet-hours', false);
s.set_boolean('notifications', false);
equal('notifications off', gate.filter([{...d1, identity: 'c'}], 5000, 12).length, 0);

finish('detect');
