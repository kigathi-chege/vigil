// Human names and icons for groups: from the app's .desktop entry when there is one.
import Gio from 'gi://Gio';

// GLib 2.80+ moved DesktopAppInfo to GioUnix; older GLib only has Gio.DesktopAppInfo.
let DesktopAppInfo = null;
try {
    DesktopAppInfo = (await import('gi://GioUnix?version=2.0')).default.DesktopAppInfo ?? null;
} catch {}
DesktopAppInfo ??= Gio.DesktopAppInfo ?? null;

const cache = new Map();

export const KIND_ICONS = {
    app: 'application-x-executable-symbolic',
    flatpak: 'application-x-executable-symbolic',
    snap: 'application-x-executable-symbolic',
    terminal: 'utilities-terminal-symbolic',
    container: 'package-x-generic-symbolic',
    project: 'folder-symbolic',
    service: 'system-run-symbolic',
    system: 'emblem-system-symbolic',
    session: 'computer-symbolic',
    process: 'system-run-symbolic',
    other: 'application-x-executable-symbolic',
};

export const KIND_LABELS = {
    app: 'app', flatpak: 'Flatpak', snap: 'Snap', terminal: 'terminal', container: 'container',
    project: 'project', service: 'service', system: 'system', session: 'session', other: '',
};

// {name, icon} for a desktop app ID, or null. Tries the exact ID, lower case, then a search.
export function desktopApp(appId) {
    if (!appId || !DesktopAppInfo)
        return null;
    if (cache.has(appId))
        return cache.get(appId);
    let info = null;
    for (const id of [appId, appId.toLowerCase()]) {
        try {
            info = DesktopAppInfo.new(`${id}.desktop`);
        } catch {}
        if (info)
            break;
    }
    if (!info) {
        try {
            const hit = DesktopAppInfo.search(appId)?.[0]?.[0];
            if (hit)
                info = DesktopAppInfo.new(hit);
        } catch {}
    }
    const result = info ? {name: info.get_name(), icon: info.get_icon()?.to_string() ?? null, desktopId: info.get_id()} : null;
    cache.set(appId, result);
    return result;
}

// "org.gnome.Shell@wayland" → "GNOME Shell", "org.freedesktop.impl.portal.desktop.gnome" → "portal desktop gnome",
// "pipewire-pulse" stays as it is.
export function prettyUnit(unit) {
    const bare = unit.replace(/@.*$/, '');
    const parts = bare.split('.');
    if (parts.length < 3)
        return bare;
    const vendor = parts[1];
    const rest = parts.slice(2).filter(p => !['impl', 'desktop'].includes(p) || parts.length < 5);
    const label = rest.join(' ');
    return vendor === 'gnome' ? `GNOME ${label}` : vendor === 'kde' ? `KDE ${label}` : label;
}
