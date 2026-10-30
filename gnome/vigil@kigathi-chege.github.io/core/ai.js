// Optional AI explanations (Labs). Off and hidden by default. Nothing is sent unless the user presses
// Explain and accepts the preview; what is sent is a masked snapshot, never environment variables or
// files. Any OpenAI-compatible endpoint works: a local Ollama, OpenAI, a gateway such as Curator.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';

import {formatBytes, formatCores, formatDuration} from './format.js';
import {redactDeep} from './redact.js';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async');

// libsecret is loaded when first needed (not at import: no top-level await in core/).
let Secret = null, SECRET_SCHEMA = null;
async function secret() {
    if (Secret)
        return Secret;
    try {
        Secret = (await import('gi://Secret?version=1')).default;
    } catch {
        return null;
    }
    SECRET_SCHEMA = new Secret.Schema('io.github.kigathi_chege.Vigil.ApiKey', Secret.SchemaFlags.NONE,
        {service: Secret.SchemaAttributeType.STRING});
    Gio._promisify(Secret, 'password_lookup', 'password_lookup_finish');
    Gio._promisify(Secret, 'password_store', 'password_store_finish');
    Gio._promisify(Secret, 'password_clear', 'password_clear_finish');
    return Secret;
}

export async function keyringAvailable() {
    return Boolean(await secret());
}

// The API key lives in the GNOME keyring, never in settings or files.
export async function readKey() {
    if (!await secret())
        return null;
    try {
        return await Secret.password_lookup(SECRET_SCHEMA, {service: 'vigil-ai'}, null);
    } catch {
        return null;
    }
}

export async function storeKey(key) {
    if (!await secret())
        throw new Error('The keyring (libsecret) isn’t available on this system.');
    if (!key)
        return Secret.password_clear(SECRET_SCHEMA, {service: 'vigil-ai'}, null);
    return Secret.password_store(SECRET_SCHEMA, {service: 'vigil-ai'}, Secret.COLLECTION_DEFAULT, 'Vigil: AI explanations API key', key, null);
}

const SYSTEM_PROMPT = `You explain what is using a Linux desktop's CPU and memory to the person sitting at it, usually a developer.
Use only the numbers in the data. Cite them (e.g. "Firefox holds 5.7 GB, 2.8 GB of it in swap").
Say plainly when you are guessing. Groups are apps, containers, terminal tabs or services; "pressure" is the share of
the last minute programs spent stalled waiting for memory or CPU. Give the likely cause first, then two or three
concrete next steps (close, restart or check something specific). Under 180 words, plain text, no markdown headings.`;

function groupLine(g) {
    return {name: g.name, kind: g.kind, detail: g.detail ?? '', cpu: g.cpu === null ? null : Math.round(g.cpu),
        memory: formatBytes(g.memBytes), swap: formatBytes(g.swapBytes), processes: g.count,
        ...(g.children ? {containers: g.children.slice(0, 8).map(c => `${c.name}: ${formatCores(c.cpu)}, ${formatBytes(c.memBytes)}`)} : {})};
}

// What will be sent: built from a snapshot (and, from vigild, half an hour of history). The preview
// shows `request` exactly as it will go over the wire.
export function buildPayload(snap, recent = null, question = '', settings = null) {
    const s = snap.system;
    const data = redactDeep({
        machine: {cores: snap.host.cores, memory: formatBytes(snap.host.memTotal), swap: formatBytes(snap.host.swapTotal)},
        now: {
            cpuPercent: s.cpu === null ? null : Math.round(s.cpu), memoryUsed: formatBytes(s.memUsed),
            swapUsed: formatBytes(s.swapUsed), swapInPerSecond: s.swapInRate === null ? null : formatBytes(s.swapInRate),
            pressure: s.pressure,
        },
        status: {level: snap.status.level, headline: snap.status.headline, reasons: snap.status.reasons},
        alerts: (snap.detections ?? []).map(d => d.sentence),
        groups: snap.groups.slice(0, 12).map(groupLine),
        lastHalfHour: recent,
        watchedFor: formatDuration(snap.host.historySeconds ?? 0),
    }, ['cmd', 'name', 'detail', 'headline', 'containers']);
    const user = `${question ? `Question: ${question}\n\n` : 'What is using this machine, and is anything wrong?\n\n'}Data:\n${JSON.stringify(data, null, 1)}`;
    return {
        endpoint: settings ? `${settings.get_string('ai-base-url').replace(/\/+$/, '')}/chat/completions` : null,
        request: {
            model: settings?.get_string('ai-model') ?? '',
            temperature: 0.2,
            messages: [{role: 'system', content: SYSTEM_PROMPT}, {role: 'user', content: user}],
        },
    };
}

// Sends exactly `payload.request`. Returns {text} or {error}.
export async function explain(payload, settings, key, {timeoutSeconds = 90} = {}) {
    const base = settings.get_string('ai-base-url').replace(/\/+$/, '');
    if (!base)
        return {error: 'No endpoint set. Add one in Settings → Labs.'};
    const request = {...payload.request, model: payload.request.model || settings.get_string('ai-model')};
    if (!request.model)
        return {error: 'No model set. Add one in Settings → Labs.'};
    const session = new Soup.Session({timeout: timeoutSeconds});
    const msg = Soup.Message.new('POST', `${base}/chat/completions`);
    if (!msg)
        return {error: `Not a valid URL: ${base}`};
    if (key)
        msg.request_headers.append('Authorization', `Bearer ${key}`);
    msg.set_request_body_from_bytes('application/json', new GLib.Bytes(new TextEncoder().encode(JSON.stringify(request))));
    try {
        const bytes = await session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null);
        const body = new TextDecoder().decode(bytes.toArray());
        if (msg.get_status() !== 200)
            return {error: `The endpoint answered ${msg.get_status()}: ${body.slice(0, 300)}`};
        const reply = JSON.parse(body);
        const text = reply.choices?.[0]?.message?.content ?? reply.message?.content ?? '';
        return text ? {text: text.trim(), model: reply.model ?? request.model} : {error: 'The endpoint returned no text.'};
    } catch (e) {
        return {error: `Couldn’t reach ${base}: ${e.message}`};
    }
}

// Half an hour of history for the busiest groups, as short summaries (from vigild).
export function recentSummary(history, snap, t) {
    const since = t - 1800;
    const out = {};
    for (const g of snap.groups.slice(0, 8)) {
        const cpu = history.minutes(g.identity, since, 'cpu');
        const mem = history.minutes(g.identity, since, 'mem');
        if (!cpu.length)
            continue;
        out[g.name] = {
            minutes: cpu.length,
            averageCpu: formatCores(cpu.reduce((a, m) => a + m.v, 0) / cpu.length),
            memoryFrom: formatBytes(mem[0]?.v ?? 0), memoryTo: formatBytes(mem.at(-1)?.v ?? 0),
        };
    }
    return out;
}
