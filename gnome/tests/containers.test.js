// The Docker/Podman client against a fake API socket: plain and chunked replies, the lookup cache,
// actions, and no socket at all.   gjs -m gnome/tests/containers.test.js
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {EXT, check, equal, finish, tempDir} from './lib.js';

const {ContainerDirectory, findSocket, parseContainers, request} = await import(`${EXT}/core/containers.js`);

const LIST = JSON.stringify([
    {Id: 'aaaa'.repeat(16), Names: ['/devstack-postgres-1'], Image: 'postgres:17',
        Labels: {'com.docker.compose.project': 'devstack', 'com.docker.compose.service': 'postgres'}},
    {Id: 'bbbb'.repeat(16), Names: ['/lonely-ñandú-☕'], Image: 'alpine', Labels: {}},
]);

// A fake API server: GET /containers/json answers chunked when ?chunked is asked for.
const dir = tempDir();
const socketPath = `${dir}/docker.sock`;
const seen = [];
const service = new Gio.SocketService();
service.add_address(new Gio.UnixSocketAddress({path: socketPath}), Gio.SocketType.STREAM, Gio.SocketProtocol.DEFAULT, null);
Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async', 'read_line_finish_utf8');
service.connect('incoming', (_s, conn) => {
    reply(conn).catch(e => print(`server error ${e}`));
    return true;
});
async function reply(conn) {
    const input = new Gio.DataInputStream({base_stream: conn.get_input_stream()});
    const [line] = await input.read_line_async(GLib.PRIORITY_DEFAULT, null);
    seen.push(line);
    let body = '', head = 'HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n';
    if (line.startsWith('GET /containers/json?chunked')) {
        // Split inside the multi-byte name, and count bytes as real servers do.
        const half = LIST.indexOf('ñ') + 1;
        const part = s => `${new TextEncoder().encode(s).length.toString(16)}\r\n${s}\r\n`;
        body = part(LIST.slice(0, half)) + part(LIST.slice(half)) + '0\r\n\r\n';
        head = 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n';
    } else if (line.startsWith('GET /containers/json')) {
        body = LIST;
    } else if (line.startsWith('POST /containers/aaaa')) {
        head = 'HTTP/1.0 204 No Content\r\n';
    } else {
        head = 'HTTP/1.0 404 Not Found\r\n';
    }
    conn.get_output_stream().write_all(new TextEncoder().encode(`${head}\r\n${body}`), null);
    conn.close(null);
}
service.start();

const parsed = parseContainers(LIST);
equal('parse names', parsed.map(c => c.name), ['devstack-postgres-1', 'lonely-ñandú-☕']);
equal('parse compose labels', [parsed[0].project, parsed[0].service], ['devstack', 'postgres']);
equal('no labels -> no project', parsed[1].project, null);
equal('bad json -> empty', parseContainers('not json'), []);

equal('socket off', findSocket('off'), null);
equal('explicit socket path', findSocket(socketPath), socketPath);
equal('missing socket', findSocket(`${dir}/nope.sock`), null);

const plain = await request(socketPath, 'GET', '/containers/json');
equal('plain reply status', plain.status, 200);
equal('plain body', JSON.parse(plain.body).length, 2);
const chunked = await request(socketPath, 'GET', '/containers/json?chunked=1');
equal('chunked reply decoded', JSON.parse(chunked.body).length, 2);

const directory = new ContainerDirectory(socketPath);
check('directory available', directory.available);
equal('unknown before refresh', directory.lookup('aaaa'), null);
await directory.refresh();
equal('lookup by short id', directory.lookup('aaaaaaaaaaaa')?.name, 'devstack-postgres-1');
equal('lookup by full id', directory.lookup('bbbb'.repeat(16))?.name, 'lonely-ñandú-☕');
check('stop action ok', await directory.action('aaaa'.repeat(16), 'stop'));
check('unknown verb refused', !(await directory.action('aaaa', 'rm')));
check('POST sent', seen.some(l => l.startsWith('POST /containers/aaaa')));

const none = new ContainerDirectory('off');
check('no socket: not available', !none.available);
equal('no socket: lookup is null, no error', none.lookup('aaaa'), null);
check('no socket: refresh resolves false', (await none.refresh()) === false);

service.stop();
GLib.unlink(socketPath);
finish('containers');
