// The extension's settings, for the CLI and vigild too. The schema sits next to core/, so this works
// wherever the extension folder (or the copy the installer makes) lives. If the schema isn't compiled,
// its defaults are read from the XML instead, read-only.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {readText} from './host.js';

export const SCHEMA_ID = 'org.gnome.shell.extensions.vigil';
const SCHEMA_DIR = GLib.build_filenamev([
    GLib.path_get_dirname(GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0])), 'schemas']);

export function loadSettings() {
    try {
        const source = Gio.SettingsSchemaSource.new_from_directory(SCHEMA_DIR,
            Gio.SettingsSchemaSource.get_default(), false);
        const schema = source.lookup(SCHEMA_ID, false);
        // A schema compiled by an older version would be missing keys: use the XML defaults instead.
        const wanted = [...(readText(`${SCHEMA_DIR}/${SCHEMA_ID}.gschema.xml`) ?? '').matchAll(/<key name="([^"]+)"/g)].map(m => m[1]);
        if (schema && wanted.every(k => schema.has_key(k)))
            return new Gio.Settings({settings_schema: schema});
    } catch {}
    return new DefaultSettings(readText(`${SCHEMA_DIR}/${SCHEMA_ID}.gschema.xml`) ?? '');
}

// Same getters as Gio.Settings, answering with the schema's defaults.
class DefaultSettings {
    constructor(xml) {
        this._values = {};
        for (const m of xml.matchAll(/<key name="([^"]+)"[^>]*>([\s\S]*?)<\/key>/g)) {
            const d = m[2].match(/<default>([\s\S]*?)<\/default>/)?.[1]?.trim();
            if (d === undefined)
                continue;
            let v = d;
            if (d === 'true' || d === 'false')
                v = d === 'true';
            else if (/^-?\d+(\.\d+)?$/.test(d))
                v = Number(d);
            else if (d.startsWith('['))
                v = [...d.matchAll(/'([^']*)'/g)].map(x => x[1]);
            else
                v = d.replace(/^'|'$/g, '');
            this._values[m[1]] = v;
        }
        this.readOnly = true;
    }

    get_boolean(k) {
        return Boolean(this._values[k]);
    }

    get_uint(k) {
        return Number(this._values[k] ?? 0);
    }

    get_int(k) {
        return Number(this._values[k] ?? 0);
    }

    get_double(k) {
        return Number(this._values[k] ?? 0);
    }

    get_string(k) {
        return String(this._values[k] ?? '');
    }

    get_strv(k) {
        return [...(this._values[k] ?? [])];
    }

    set_strv(k, v) {
        this._values[k] = [...v];
    }

    set_boolean(k, v) {
        this._values[k] = v;
    }

    set_string(k, v) {
        this._values[k] = v;
    }

    connect() {
        return 0;
    }

    disconnect() {}
}

// Defaults only, ignoring anything the user changed: for tests.
export function defaultSettings() {
    return new DefaultSettings(readText(`${SCHEMA_DIR}/${SCHEMA_ID}.gschema.xml`) ?? '');
}
