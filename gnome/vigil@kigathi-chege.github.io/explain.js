// "Explain what's happening" (Labs): shows exactly what would be sent, sends it only on Send, and
// shows the answer. Through vigild when it runs (with half an hour of history), otherwise directly.
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';

import {buildPayload, explain, readKey, recentSummary} from './core/ai.js';
import {call} from './core/dbus.js';
import {wallClock} from './core/host.js';

function wrapping(text, style) {
    const l = new St.Label({text, style_class: style, x_expand: true});
    l.clutter_text.line_wrap = true;
    l.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
    l.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    return l;
}

export const ExplainDialog = GObject.registerClass(
class ExplainDialog extends ModalDialog.ModalDialog {
    _init(settings, source) {
        super._init({styleClass: 'wf-explain', destroyOnClose: true});
        this._settings = settings;
        this._source = source;
        this._payload = null;

        this.contentLayout.add_child(new St.Label({text: 'Explain what’s happening', style_class: 'wf-explain-title'}));
        this._intro = wrapping(`Nothing has been sent yet. Below is exactly what will go to ${settings.get_string('ai-base-url') || '(no endpoint set)'}` +
            ` (${settings.get_string('ai-model') || 'no model set'}) if you press Send. Passwords, tokens and keys are masked.`, 'wf-explain-intro');
        this.contentLayout.add_child(this._intro);

        this._question = new St.Entry({hint_text: 'Optional question, e.g. “why is my laptop fan loud?” (Enter to update the preview)',
            style_class: 'wf-explain-question', can_focus: true, x_expand: true});
        this._question.clutter_text.connect('activate', () => this._preview());
        this.contentLayout.add_child(this._question);

        this._body = wrapping('Preparing the preview…', 'wf-explain-body');
        const scroll = new St.ScrollView({style_class: 'wf-explain-scroll', hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC, x_expand: true, y_expand: true});
        const box = new St.BoxLayout({x_expand: true});
        box.add_child(this._body);
        if (scroll.set_child)
            scroll.set_child(box);
        else
            scroll.add_actor(box);
        this.contentLayout.add_child(scroll);

        this._showPreviewButtons();
        this._preview();
    }

    _showPreviewButtons() {
        this.setButtons([
            {label: 'Cancel', action: () => this.close(), key: Clutter.KEY_Escape},
            {label: 'Send', action: () => this._send(), default: true},
        ]);
    }

    async _preview() {
        const question = this._question.get_text().trim();
        try {
            if (this._source.kind === 'daemon') {
                this._payload = await call('ExplainPreview', [question], 's');
            } else {
                const snap = this._source.snapshot();
                const history = this._source.monitor?.history;
                this._payload = buildPayload(snap, history ? recentSummary(history, snap, wallClock()) : null, question, this._settings);
            }
            if (this._payload.error)
                throw new Error(this._payload.error);
            this._body.text = this._payload.request.messages.map(m => `— ${m.role} —\n${m.content}`).join('\n\n');
        } catch (e) {
            this._payload = null;
            this._body.text = `Couldn’t prepare the preview: ${e.message}`;
        }
    }

    async _send() {
        if (!this._payload)
            return;
        this.setButtons([{label: 'Cancel', action: () => this.close(), key: Clutter.KEY_Escape}]);
        this._intro.text = 'Sent. Waiting for the answer…';
        this._question.visible = false;
        let answer;
        try {
            answer = this._source.kind === 'daemon'
                ? await call('Explain', [JSON.stringify(this._payload)], 's', {timeout: 120000})
                : await explain(this._payload, this._settings, await readKey());
        } catch (e) {
            answer = {error: e.message};
        }
        this._intro.text = answer.error ? 'It didn’t work:' : `Answer from ${answer.model ?? 'the model'} (it can be wrong; the numbers it cites came from Vigil):`;
        this._body.text = answer.error ?? answer.text;
        this.setButtons([
            {label: 'Copy', action: () => St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, this._body.text)},
            {label: 'Close', action: () => this.close(), key: Clutter.KEY_Escape, default: true},
        ]);
    }
});
