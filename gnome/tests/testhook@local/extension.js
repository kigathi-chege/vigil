import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
Gio._promisify(Shell.Screenshot.prototype, 'screenshot');
const OUT = GLib.getenv('WF_TEST_OUT');
const UUID = 'vigil@kigathi-chege.github.io';
const wait = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { r(); return GLib.SOURCE_REMOVE; }));
async function shotArea(name, x, y, w, h) {
    const stream = Gio.File.new_for_path(`${OUT}/${name}.png`).replace(null, false, Gio.FileCreateFlags.NONE, null);
    await new Shell.Screenshot().screenshot_area(x, y, w, h, stream);
    stream.close(null);
}
async function shot(name) {
    const stream = Gio.File.new_for_path(`${OUT}/${name}.png`).replace(null, false, Gio.FileCreateFlags.NONE, null);
    await new Shell.Screenshot().screenshot(false, stream);
    stream.close(null);
}
const rowText = r => `${'  '.repeat(r.depth)}${r._name.text} | ${r._usage.text} | ${r._detail.text.slice(0, 40)} | ${r._buttons.get_children().map(b => b.label ?? b.text).join(',')}`;
export default class T extends Extension {
    // GNOME re-enables later extensions after a disable, so guard against running twice.
    enable() { if (global._vigilTestRan) return; global._vigilTestRan = true; this.run().catch(e => console.log('TESTHOOK FAIL ' + e + '\n' + e.stack)); }
    async run() {
        console.log('TESTHOOK start');
        const r = {};
        await wait(5000);
        Main.overview.hide();
        await wait(1500);
        const ext = Main.extensionManager.lookup(UUID);
        r.state = ext?.state; r.error = String(ext?.error ?? '');
        const ind = () => Main.panel.statusArea[UUID];
        const settings = ext.stateObj.getSettings();
        r.label = ind()._label.text;
        r.source = ind().source?.kind;
        await shot('desktop');

        // Apps view: groups, then one opened up.
        settings.set_string('menu-view', 'apps');
        ind().menu.open();
        await wait(2500);
        r.footer = ind()._footer.text;
        r.apps = ind()._tree.map(rowText);
        await shot('menu-apps');
        const target = ind()._tree.find(x => x.item.kind === 'app' || x.item.kind === 'terminal' || x.item.kind === 'service');
        r.expanded = target?._name.text;
        if (target) {
            ind().toggle(target);
            await wait(2500);
            r.appsExpanded = ind()._tree.map(rowText);
            await shot('menu-expanded');
            ind().toggle(target);
            await wait(300);
            r.collapsedCount = ind()._tree.length;
        }
        // Processes view.
        settings.set_string('menu-view', 'processes');
        await wait(1500);
        r.processes = ind()._rows.map(x => x._name.text + ' | ' + x._usage.text);
        await shot('menu-processes');
        settings.set_string('menu-view', 'apps');
        r.verse = ind()._verseText.text + ' ' + ind()._verseRef.text;
        ind().menu.close();

        // An alert, shown in the menu and as a notification.
        const fake = {rule: 'sustained', identity: 'test:x', groupId: 'x', name: 'x', kind: 'container', severity: 'warning',
            sentence: 'Container “tasks-identity-worker” (devstack) has used 40% of a core for 55 min.'};
        // Through the real path: the rule engine reports it, the source notifies, the menu shows it.
        const notified = [];
        const realNotify = ind()._notify.bind(ind());
        ind()._notify = d => { notified.push(d.sentence); realNotify(d); };
        if (ind().source.kind === 'local') {
            ind().source.monitor.detector = {evaluate: () => [fake]};
            ind().source.refresh();
            await wait(1500);
            r.notified = notified;
            await shot('notification');
            ind().menu.open();
            await wait(2500);
        } else {
            // vigild sends its own notifications; the menu shows what it reports.
            ind().menu.open();
            await wait(1500);
            ind()._renderAlerts([fake]);
        }
        r.alerts = ind()._alerts._getMenuItems().length;
        await shot('menu-alert');
        ind().menu.close();

        Main.extensionManager.disableExtension(UUID);
        await wait(500);
        r.afterDisable = Main.extensionManager.lookup(UUID).state + ' indicator=' + !!Main.panel.statusArea[UUID];
        Main.extensionManager.enableExtension(UUID);
        await wait(2500);
        r.afterEnable = Main.extensionManager.lookup(UUID).state + ' err=' + Main.extensionManager.lookup(UUID).error;

        // Each status color, forced through usage thresholds, cropped to the top-right corner.
        settings.set_string('color-by', 'usage');
        const box = ind().get_transformed_extents();
        const crop = n => shotArea(n, Math.max(0, box.origin.x - 20), 0, box.size.width + 140, Main.panel.height);
        for (const [name, warn, danger] of [['normal', 100, 100], ['warning', 10, 100], ['danger', 10, 10]]) {
            settings.set_uint('warning-level', warn);
            settings.set_uint('danger-level', danger);
            await wait(2500);
            r[name] = ind()._pill.style;
            await crop(`pill-${name}`);
        }
        settings.reset('warning-level');
        settings.reset('danger-level');
        settings.reset('color-by');
        await wait(2500);
        r.pressureLevel = ind().source?.status?.level + '/' + ind().source?.status?.mode;
        Main.extensionManager.lookup(UUID).stateObj.openPreferences();
        await wait(4000);
        await shot('prefs');
        GLib.file_set_contents(`${OUT}/result.json`, JSON.stringify(r, null, 2));
        console.log('TESTHOOK done');
    }
    disable() {}
}
