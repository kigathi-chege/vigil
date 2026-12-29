// Group actions on a real throwaway scope: pause (cgroup freezer), resume, end; and nothing offered
// for protected groups.   gjs -m gnome/tests/actions.test.js   (needs a systemd user session)
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {EXT, check, equal, finish, sleep} from './lib.js';

const {GroupSampler} = await import(`${EXT}/core/groups.js`);
const {allowedActions, runAction, groupProtected} = await import(`${EXT}/core/actions.js`);
const {currentUid} = await import(`${EXT}/core/proc.js`);
const {readText} = await import(`${EXT}/core/host.js`);

const unit = `app-vigiltest-${GLib.random_int_range(1000, 9999)}.scope`;
const child = Gio.Subprocess.new(['systemd-run', '--user', '--scope', '--quiet', `--unit=${unit}`, 'sleep', '300'],
    Gio.SubprocessFlags.STDERR_SILENCE);
await sleep(800);

const sampler = new GroupSampler();
const find = () => sampler.sample().find(g => g.id.endsWith(`/${unit}`));
sampler.sample();
await sleep(1100);
let g = find();
check('throwaway scope found as a group', Boolean(g), unit);
if (g) {
    equal('classified as an app', g.kind, 'app');
    const opts = {uid: currentUid(), ownPid: null};
    equal('actions offered', allowedActions(g, opts), ['pause', 'end', 'kill']);

    let r = await runAction(g, 'pause', opts);
    check('pause ok', r.ok, r.message);
    await sleep(300);
    check('frozen in the kernel', /frozen 1/.test(readText(`/sys/fs/cgroup${g.id}/cgroup.events`) ?? ''));
    await sleep(1000);
    g = find();
    check('sampler sees it frozen', g?.frozen === true);
    equal('resume offered while frozen', allowedActions(g, opts)[0], 'resume');

    r = await runAction(g, 'resume', opts);
    check('resume ok', r.ok, r.message);
    await sleep(300);
    check('thawed', /frozen 0/.test(readText(`/sys/fs/cgroup${g.id}/cgroup.events`) ?? ''));

    r = await runAction(g, 'stop', opts);
    check('stop refused for a non-container', !r.ok);
    r = await runAction(g, 'end', opts);
    check('end ok', r.ok, r.message);
    await sleep(800);
    await sleep(1000);
    check('scope gone after end', !find());
}

// Protected: GNOME Shell's service, system services, sessions.
const all = sampler.sample();
const shell = all.find(g => /org\.gnome\.Shell/.test(g.identity));
if (shell)
    check('GNOME Shell protected', groupProtected(shell) && allowedActions(shell, {uid: currentUid()}).length === 0);
const sys = all.find(g => g.kind === 'system');
check('system service gets no actions', sys && allowedActions(sys, {uid: currentUid()}).length === 0);
const own = all.find(g => g.pids.includes(new Gio.Credentials().get_unix_pid()));
equal('the group running this test gets no actions (it holds the caller)',
    own ? allowedActions(own, {uid: currentUid(), ownPid: new Gio.Credentials().get_unix_pid()}) : [], []);

child.force_exit();
finish('actions');
