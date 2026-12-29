// vigild's D-Bus interface, shared by the service, the extension and the CLI. Values travel as JSON
// strings: the snapshot shape is the same everywhere, and no client needs its own type mapping.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

export const BUS_NAME = 'io.github.kigathi_chege.Vigil';
export const OBJECT_PATH = '/io/github/kigathi_chege/Vigil';
export const INTERFACE = 'io.github.kigathi_chege.Vigil1';

export const INTERFACE_XML = `
<node>
  <interface name="${INTERFACE}">
    <method name="Version"><arg type="s" direction="out" name="version"/></method>
    <method name="Snapshot"><arg type="s" direction="out" name="json"/></method>
    <method name="Drill">
      <arg type="s" direction="in" name="query"/>
      <arg type="s" direction="out" name="json"/>
    </method>
    <method name="History">
      <arg type="d" direction="in" name="since_seconds"/>
      <arg type="s" direction="in" name="query"/>
      <arg type="s" direction="out" name="json"/>
    </method>
    <method name="Action">
      <arg type="s" direction="in" name="group"/>
      <arg type="s" direction="in" name="verb"/>
      <arg type="s" direction="out" name="json"/>
    </method>
    <method name="SignalProcess">
      <arg type="i" direction="in" name="pid"/>
      <arg type="s" direction="in" name="start"/>
      <arg type="s" direction="in" name="signal"/>
      <arg type="s" direction="out" name="json"/>
    </method>
    <method name="Ignore">
      <arg type="s" direction="in" name="identity"/>
      <arg type="b" direction="in" name="ignored"/>
    </method>
    <method name="ClearHistory"/>
    <method name="ExplainPreview">
      <arg type="s" direction="in" name="question"/>
      <arg type="s" direction="out" name="json"/>
    </method>
    <method name="Explain">
      <arg type="s" direction="in" name="payload"/>
      <arg type="s" direction="out" name="json"/>
    </method>
    <signal name="DetectionsRaised"><arg type="s" name="json"/></signal>
  </interface>
</node>`;

Gio._promisify(Gio.DBusConnection.prototype, 'call');

// Calls a vigild method; resolves to the parsed JSON reply (or null for methods without one).
export async function call(method, args = null, signature = null, {timeout = 5000} = {}) {
    const params = args === null ? null : new GLib.Variant(`(${signature})`, args);
    const reply = await Gio.DBus.session.call(BUS_NAME, OBJECT_PATH, INTERFACE, method, params, null,
        Gio.DBusCallFlags.NO_AUTO_START, timeout, null);
    const [out] = reply.deepUnpack();
    if (out === undefined)
        return null;
    return typeof out === 'string' && method !== 'Version' ? JSON.parse(out) : out;
}

export function callSync(method, args = null, signature = null, {timeout = 5000} = {}) {
    const params = args === null ? null : new GLib.Variant(`(${signature})`, args);
    const reply = Gio.DBus.session.call_sync(BUS_NAME, OBJECT_PATH, INTERFACE, method, params, null,
        Gio.DBusCallFlags.NO_AUTO_START, timeout, null);
    const [out] = reply.deepUnpack();
    if (out === undefined)
        return null;
    return typeof out === 'string' && method !== 'Version' ? JSON.parse(out) : out;
}

export function daemonRunning() {
    try {
        const reply = Gio.DBus.session.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
            'NameHasOwner', new GLib.Variant('(s)', [BUS_NAME]), null, Gio.DBusCallFlags.NONE, 1000, null);
        return reply.deepUnpack()[0];
    } catch {
        return false;
    }
}
