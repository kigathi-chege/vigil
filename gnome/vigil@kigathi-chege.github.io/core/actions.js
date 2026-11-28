// Doing something about a group: pause or resume it whole (the cgroup freezer), end or kill every
// process in it, or stop, restart, pause a container through its runtime. Desktop essentials,
// system services and login sessions are never offered.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {host} from './host.js';
import {isProtected, readStat, sendSignal} from './proc.js';

const NEVER = new Set(['system', 'session', 'other']);

// True when the group must not be touched: system kinds, or anything holding a desktop essential.
export function groupProtected(group, ownPid = null) {
    if (NEVER.has(group.kind))
        return true;
    if (group.kind === 'service' && /org\.gnome\.Shell|gnome-session|dbus|pipewire|wireplumber/.test(group.identity ?? ''))
        return true;
    for (const pid of group.pids ?? []) {
        if (pid === ownPid)
            return true;
        const p = readStat(pid);
        if (p && isProtected(p, ownPid))
            return true;
    }
    return false;
}

function canWrite(path) {
    try {
        const info = Gio.File.new_for_path(path).query_info('access::can-write', Gio.FileQueryInfoFlags.NONE, null);
        return info.get_attribute_boolean('access::can-write');
    } catch {
        return false;
    }
}

// What may be done to a group, by whom it would be done: ['pause'|'resume', 'end', 'kill', 'stop', 'restart'].
export function allowedActions(group, {containersAvailable = false, ownPid = null, uid = null} = {}) {
    if (group.kind === 'project')
        return containersAvailable ? ['stop', 'restart'] : [];
    if (group.kind === 'container')
        return containersAvailable ? [group.frozen ? 'resume' : 'pause', 'stop', 'restart'] : [];
    if (groupProtected(group, ownPid))
        return [];
    const out = [];
    if (group.id?.startsWith('/') && canWrite(`${host.cgroup}${group.id}/cgroup.freeze`))
        out.push(group.frozen ? 'resume' : 'pause');
    // Signals only make sense if the processes are ours.
    if (uid !== null && (group.pids ?? []).some(pid => ownedBy(pid, uid)))
        out.push('end', 'kill');
    return out;
}

function ownedBy(pid, uid) {
    try {
        const info = Gio.File.new_for_path(`${host.proc}/${pid}`).query_info('unix::uid', Gio.FileQueryInfoFlags.NONE, null);
        return info.get_attribute_uint32('unix::uid') === uid;
    } catch {
        return false;
    }
}

// Writes straight to the cgroup file: an atomic write (temp file + rename) isn't possible in cgroupfs.
export function setFrozen(group, frozen) {
    try {
        return GLib.file_set_contents_full(`${host.cgroup}${group.id}/cgroup.freeze`, frozen ? '1' : '0',
            GLib.FileSetContentsFlags.NONE, 0o644);
    } catch {
        return false;
    }
}

// Signals every process in the group that is ours and not protected. Returns how many.
export function signalGroup(group, signal, ownPid = null, uid = null) {
    let n = 0;
    for (const pid of group.pids ?? []) {
        const p = readStat(pid);
        if (!p || isProtected(p, ownPid) || (uid !== null && !ownedBy(pid, uid)))
            continue;
        if (sendSignal(p, signal))
            n++;
    }
    return n;
}

// Runs one action. `containers` is a ContainerDirectory. Returns {ok, message}.
export async function runAction(group, verb, {containers = null, ownPid = null, uid = null} = {}) {
    const allowed = allowedActions(group, {containersAvailable: Boolean(containers?.available), ownPid, uid});
    if (!allowed.includes(verb))
        return {ok: false, message: `“${verb}” isn’t available for ${group.name}.`};
    const isContainer = group.kind === 'container' || group.kind === 'project';
    if (isContainer) {
        const ids = group.kind === 'project' ? group.children.map(c => c.containerId) : [group.containerId];
        const apiVerb = {pause: 'pause', resume: 'unpause', stop: 'stop', restart: 'restart'}[verb];
        const results = await Promise.all(ids.map(id => containers.action(id, apiVerb).catch(() => false)));
        const ok = results.every(Boolean);
        return {ok, message: ok ? `${cap(verb)} sent to ${group.name}.` : `The container runtime refused to ${verb} ${group.name}.`};
    }
    if (verb === 'pause' || verb === 'resume') {
        const ok = setFrozen(group, verb === 'pause');
        return {ok, message: ok ? `${group.name} is ${verb === 'pause' ? 'paused. Its windows won’t redraw until you resume it' : 'running again'}.`
            : `Couldn’t ${verb} ${group.name}.`};
    }
    const n = signalGroup(group, verb === 'kill' ? 'KILL' : 'TERM', ownPid, uid);
    return {ok: n > 0, message: n ? `${verb === 'kill' ? 'Killed' : 'Asked to end'}: ${n} process${n === 1 ? '' : 'es'} in ${group.name}.`
        : `No processes of yours to ${verb} in ${group.name}.`};
}

function cap(s) {
    return s.charAt(0).toUpperCase() + s.slice(1);
}
