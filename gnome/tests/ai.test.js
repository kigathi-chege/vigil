// AI explanations against a fake OpenAI-compatible server: the request sent is exactly the one
// previewed, secrets are masked, errors are reported, and nothing is sent without a call.
//   gjs -m gnome/tests/ai.test.js
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

import {EXT, check, equal, finish} from './lib.js';

const {buildPayload, explain} = await import(`${EXT}/core/ai.js`);
const {defaultSettings} = await import(`${EXT}/core/settings.js`);

const received = [];
const server = new Soup.Server();
server.add_handler('/v1/chat/completions', (_srv, msg) => {
    const body = new TextDecoder().decode(msg.get_request_body().flatten().get_data());
    received.push({body, auth: msg.get_request_headers().get_one('Authorization')});
    const status = JSON.parse(body).model === 'broken' ? 500 : 200;
    msg.set_status(status, null);
    msg.set_response('application/json', Soup.MemoryUse.COPY,
        new TextEncoder().encode(status === 200
            ? JSON.stringify({model: 'fake-1', choices: [{message: {role: 'assistant', content: 'Firefox holds 5.7 GB. Close tabs.'}}]})
            : '{"error":"boom"}'));
});
server.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
const port = server.get_uris()[0].get_port();

const s = defaultSettings();
s.set_string('ai-base-url', `http://127.0.0.1:${port}/v1/`);
s.set_string('ai-model', 'fake-1');

const snap = {
    host: {cores: 16, memTotal: 15e9, swapTotal: 12e9, historySeconds: 3300},
    system: {cpu: 9, memUsed: 13e9, swapUsed: 6e9, swapInRate: 3e6, pressure: {memSome: 18, memFull: 1, cpuSome: 2, ioSome: 0}},
    status: {level: 'warning', headline: 'Memory pressure 18%: Firefox holds 5.7 GB.', reasons: ['memory pressure 18%']},
    detections: [{sentence: 'Container “worker” (devstack) has used 40% of a core for 55 min.'}],
    groups: [
        {name: 'Firefox', kind: 'app', detail: 'firefox', cpu: 20, memBytes: 6e9, swapBytes: 3e9, count: 40},
        {name: 'node server.js --token ghp_abcdefghijklmnopqrstuvwxyz0123', kind: 'terminal',
            detail: 'DB_PASSWORD=hunter2', cpu: 1, memBytes: 1e8, swapBytes: 0, count: 2},
    ],
};
const payload = buildPayload(snap, {Firefox: {minutes: 30}}, 'why is it slow?', s);
const preview = JSON.stringify(payload.request);
check('preview masks secrets', !preview.includes('hunter2') && !preview.includes('ghp_abcdefghijklmnopqrstuvwxyz0123'));
check('preview carries the question and the numbers', preview.includes('why is it slow?') && preview.includes('5.6 GB'));
equal('endpoint shown in preview', payload.endpoint, `http://127.0.0.1:${port}/v1/chat/completions`);
equal('nothing sent by building a preview', received.length, 0);

const answer = await explain(payload, s, 'sk-test-key');
equal('answer text', answer.text, 'Firefox holds 5.7 GB. Close tabs.');
equal('one request sent', received.length, 1);
equal('sent body is exactly the preview', received[0].body, preview);
equal('key sent as bearer token', received[0].auth, 'Bearer sk-test-key');

const noKey = await explain(payload, s, null);
check('no key, no Authorization header', noKey.text && received[1].auth === null);

const broken = await explain({request: {...payload.request, model: 'broken'}}, s, null);
check('server error reported', /answered 500/.test(broken.error ?? ''), JSON.stringify(broken));
s.set_string('ai-base-url', 'http://127.0.0.1:1/v1');
const unreachable = await explain(payload, s, null);
check('unreachable endpoint reported', /Couldn’t reach/.test(unreachable.error ?? ''), JSON.stringify(unreachable));
s.set_string('ai-base-url', '');
check('no endpoint: refused before sending', /No endpoint/.test((await explain(payload, s, null)).error ?? ''));

server.disconnect();
finish('ai');
