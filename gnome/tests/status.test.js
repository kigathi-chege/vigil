// The top-bar status: pressure rules, sustained swap-in, the usage fallback, and the headline.
//   gjs -m gnome/tests/status.test.js
import {EXT, check, equal, fakeSystem, finish, tempDir} from './lib.js';

const {useRoots} = await import(`${EXT}/core/host.js`);
const {defaultSettings} = await import(`${EXT}/core/settings.js`);
const {StatusJudge} = await import(`${EXT}/core/status.js`);
const {SystemSampler} = await import(`${EXT}/core/system.js`);

const s = defaultSettings();
equal('defaults read from the schema XML', [s.get_string('color-by'), s.get_uint('pressure-memory-warning'), s.get_boolean('notifications')], ['combined', 10, true]);

// ---- combined (the default): the worst of pressure, usage and alerts ----
const live = {time: 0, cpu: 9, memPercent: 89.2, swapPercent: 33, swapTotal: 1, swapInRate: 4000,
    pressure: {memory: {some: {avg60: 0.04}, full: {avg60: 0.04}}, cpu: {some: {avg60: 7.3}}}};
const alerts = [
    {severity: 'warning', sentence: 'Container “devstack-postgres-1” (devstack) has used 38% of a core for 87 min.'},
    {severity: 'warning', sentence: 'Firefox Developer Edition has used 132% of a core for 2 h 20 min.'},
    {severity: 'info', sentence: 'VS Code has grown.'},
];
// 2026-10-31: the pill stayed green at 89% RAM with two warning alerts, because only pressure counted.
let c = new StatusJudge(s).judge(live, null, alerts);
equal('2026-10-31 case: amber', [c.mode, c.level], ['combined', 'warning']);
equal('reasons: usage and both warning alerts (info alerts don’t count)', c.reasons.map(r => r.kind), ['memory', 'alert', 'alert']);
equal('headline names the memory', c.headline, 'Memory in use 89%.');
equal('combined: 92% memory -> danger', new StatusJudge(s).judge({...live, memPercent: 92}).level, 'danger');
equal('combined: alerts alone -> amber', new StatusJudge(s).judge({...live, memPercent: 40}, null, alerts).level, 'warning');
equal('alert headline when it is the only reason', new StatusJudge(s).judge({...live, memPercent: 40}, null, alerts).headline,
    'Container “devstack-postgres-1” (devstack) has used 38% of a core for 87 min. (+1 more)');
equal('combined: calm machine -> green', new StatusJudge(s).judge({...live, memPercent: 40}, null, []).level, 'normal');
equal('combined: pressure danger still wins', new StatusJudge(s).judge({...live, memPercent: 40,
    pressure: {memory: {some: {avg60: 35}, full: {avg60: 0}}, cpu: {some: {avg60: 0}}}}).level, 'danger');
s.set_boolean('alert-detections', false);
equal('alerts switched off: only usage counts', new StatusJudge(s).judge({...live, memPercent: 40}, null, alerts).level, 'normal');
s.set_boolean('alert-detections', true);

// ---- pressure only ----
s.set_string('color-by', 'pressure');

const sys = (over = {}) => ({time: 0, cpu: 10, memPercent: 50, swapPercent: 0, swapTotal: 1, swapInRate: 0,
    pressure: {memory: {some: {avg60: 0}, full: {avg60: 0}}, cpu: {some: {avg60: 0}}}, ...over});
const mem = (some, full = 0) => ({memory: {some: {avg60: some}, full: {avg60: full}}, cpu: {some: {avg60: 0}}});

// Lots of page cache, no stalls: the old rule would go amber at 92% used; pressure stays green.
let j = new StatusJudge(s);
equal('high usage, no pressure -> normal', j.judge(sys({memPercent: 92})).level, 'normal');
equal('memory pressure 12% -> warning', j.judge(sys({pressure: mem(12)})).level, 'warning');
equal('memory pressure 35% -> danger', j.judge(sys({pressure: mem(35)})).level, 'danger');
equal('full stall 6% -> danger', j.judge(sys({pressure: mem(2, 6)})).level, 'danger');
equal('cpu pressure 50% -> warning', j.judge(sys({pressure: {...mem(0), cpu: {some: {avg60: 50}}}})).reasons[0].kind, 'cpu');

// Swap-in only counts once it lasts 30 s.
j = new StatusJudge(s);
equal('swap-in burst at t=0 -> normal', j.judge(sys({time: 100, swapInRate: 4e6})).level, 'normal');
equal('swap-in at t=20 -> still normal', j.judge(sys({time: 120, swapInRate: 4e6})).level, 'normal');
const swapping = j.judge(sys({time: 131, swapInRate: 4e6}));
equal('swap-in for 31 s -> warning', swapping.level, 'warning');
check('swap reason says how long', /for 31 s/.test(swapping.reasons[0].text), swapping.reasons[0].text);
equal('swap-in stops -> normal', j.judge(sys({time: 140, swapInRate: 0})).level, 'normal');

// The 2026-10-30 picture: memory pressure, Firefox big and swapped, a worker on a core.
const groups = [
    {name: 'Firefox Developer Edition', cpu: 25, memBytes: 6.1e9, swapBytes: 3.0e9},
    {name: 'devstack', cpu: 45, memBytes: 2.0e9, swapBytes: 1.8e8},
    {name: 'codex --yolo', cpu: 0, memBytes: 1.7e7, swapBytes: 4e8},
];
const incident = new StatusJudge(s).judge(sys({pressure: mem(18), swapInRate: 0}), groups);
equal('incident level', incident.level, 'warning');
equal('incident headline', incident.headline,
    'Memory pressure 18%: Firefox Developer Edition holds 5.7 GB (2.8 GB in swap).');
groups[2].swapBytes = 4e9;
equal('a different big swap holder is named too', new StatusJudge(s).judge(sys({pressure: mem(18)}), groups).headline,
    'Memory pressure 18%: Firefox Developer Edition holds 5.7 GB (2.8 GB in swap); codex --yolo has 3.7 GB in swap.');
const cpuHead = new StatusJudge(s).judge(sys({pressure: {...mem(0), cpu: {some: {avg60: 60}}}}), groups).headline;
equal('cpu headline names the top CPU user', cpuHead, 'CPU pressure 60%: devstack is using 45% of a core.');

// Usage mode, and the fallback when there's no PSI.
s.set_string('color-by', 'usage');
equal('usage mode: 92% memory -> danger', new StatusJudge(s).judge(sys({memPercent: 92})).level, 'danger');
equal('usage mode ignores pressure', new StatusJudge(s).judge(sys({memPercent: 50, pressure: mem(35)})).level, 'normal');
s.set_string('color-by', 'pressure');
const noPsi = new StatusJudge(s).judge(sys({memPercent: 80, pressure: {memory: null, cpu: null}}));
equal('no PSI falls back to usage', [noPsi.mode, noPsi.level], ['usage', 'warning']);

// SystemSampler reads PSI and turns pswpin into bytes per second.
const root = tempDir();
useRoots({proc: `${root}/proc`, cgroup: `${root}/cgroup`});
fakeSystem(root, {pswpin: 1000, memSome60: 18.5, cores: 16});
const sampler = new SystemSampler();
sampler.sample();
equal('cores counted', sampler.cores, 16);
fakeSystem(root, {pswpin: 2000, memSome60: 18.5, cores: 16});
const second = sampler.sample();
equal('memory PSI read', second.pressure.memory.some.avg60, 18.5);
check('swap-in rate measured', second.swapInRate > 0, String(second.swapInRate));

finish('status');
