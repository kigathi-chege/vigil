// Container names from the Docker or Podman API, over its Unix socket. Optional: without a
// reachable socket, containers are still shown, by short ID and top command.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

Gio._promisify(Gio.SocketClient.prototype, 'connect_async');
Gio._promisify(Gio.OutputStream.prototype, 'write_all_async');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async');

const decoder = new TextDecoder();
const encoder = new TextEncoder();

// The first socket that exists and that we may write to. `setting` is 'auto', 'off' or a path.
export function findSocket(setting = 'auto') {
    if (setting === 'off')
        return null;
    const runtime = GLib.get_user_runtime_dir();
    const fromEnv = (GLib.getenv('DOCKER_HOST') ?? '').match(/^unix:\/\/(.+)$/)?.[1];
    const candidates = setting && setting !== 'auto' ? [setting]
        : [fromEnv, '/var/run/docker.sock', `${runtime}/docker.sock`, `${runtime}/podman/podman.sock`, '/run/podman/podman.sock'];
    for (const path of candidates.filter(Boolean)) {
        try {
            const info = Gio.File.new_for_path(path).query_info('access::can-write', Gio.FileQueryInfoFlags.NONE, null);
            if (info.get_attribute_boolean('access::can-write'))
                return path;
        } catch {}
    }
    return null;
}

// Chunk sizes count bytes, so this works on bytes, not on decoded text.
function decodeChunked(bytes) {
    const parts = [];
    let at = 0;
    for (;;) {
        let nl = at;
        while (nl < bytes.length - 1 && !(bytes[nl] === 13 && bytes[nl + 1] === 10))
            nl++;
        if (nl >= bytes.length - 1)
            break;
        const size = parseInt(decoder.decode(bytes.subarray(at, nl)), 16);
        if (!size)
            break;
        parts.push(bytes.subarray(nl + 2, nl + 2 + size));
        at = nl + 2 + size + 2;
    }
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let pos = 0;
    for (const p of parts) {
        out.set(p, pos);
        pos += p.length;
    }
    return decoder.decode(out);
}

// Minimal HTTP/1.0 over the socket: one request per connection, read until the server closes.
export async function request(socketPath, method, path, {timeoutSeconds = 3} = {}) {
    const client = new Gio.SocketClient({timeout: timeoutSeconds});
    const conn = await client.connect_async(new Gio.UnixSocketAddress({path: socketPath}), null);
    try {
        const req = `${method} ${path} HTTP/1.0\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`;
        await conn.get_output_stream().write_all_async(encoder.encode(req), GLib.PRIORITY_DEFAULT, null);
        const input = conn.get_input_stream();
        const chunks = [];
        for (;;) {
            const bytes = await input.read_bytes_async(65536, GLib.PRIORITY_DEFAULT, null);
            if (!bytes.get_size())
                break;
            chunks.push(bytes.toArray());
        }
        const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
        let at = 0;
        for (const c of chunks) {
            all.set(c, at);
            at += c.length;
        }
        let split = 0;
        while (split < all.length - 3 && !(all[split] === 13 && all[split + 1] === 10 && all[split + 2] === 13 && all[split + 3] === 10))
            split++;
        const head = decoder.decode(all.subarray(0, split));
        const rawBody = all.subarray(split + 4);
        const body = /^transfer-encoding:\s*chunked/im.test(head) ? decodeChunked(rawBody) : decoder.decode(rawBody);
        return {status: Number(head.split(' ')[1]), body};
    } finally {
        conn.close(null);
    }
}

// Container ID → {id, name, image, project, service}. Refreshed when an unknown ID shows up.
export class ContainerDirectory {
    constructor(setting = 'auto') {
        this.setting = setting;
        this._byId = new Map();
        this._lastRefresh = 0;
        this._pending = null;
        this.socket = findSocket(setting);
    }

    get available() {
        return this.socket !== null;
    }

    lookup(id) {
        for (const [full, info] of this._byId) {
            if (full.startsWith(id) || id.startsWith(full))
                return info;
        }
        if (this.socket && GLib.get_monotonic_time() / 1e6 - this._lastRefresh > 5)
            this.refresh().catch(() => {});
        return null;
    }

    refresh() {
        if (!this.socket)
            return Promise.resolve(false);
        if (this._pending)
            return this._pending;
        this._lastRefresh = GLib.get_monotonic_time() / 1e6;
        this._pending = request(this.socket, 'GET', '/containers/json').then(res => {
            if (res.status !== 200)
                return false;
            this._byId = new Map(parseContainers(res.body).map(c => [c.id, c]));
            return true;
        }).catch(() => false).finally(() => {
            this._pending = null;
        });
        return this._pending;
    }

    async action(id, verb) {
        if (!this.socket || !['stop', 'restart', 'start'].includes(verb))
            return false;
        const res = await request(this.socket, 'POST', `/containers/${id}/${verb}`, {timeoutSeconds: 30});
        return res.status >= 200 && res.status < 300;
    }
}

export function parseContainers(json) {
    let list;
    try {
        list = JSON.parse(json);
    } catch {
        return [];
    }
    return (Array.isArray(list) ? list : []).map(c => {
        const labels = c.Labels ?? {};
        return {
            id: c.Id,
            name: (c.Names?.[0] ?? c.Id.slice(0, 12)).replace(/^\//, ''),
            image: c.Image ?? '',
            project: labels['com.docker.compose.project'] ?? labels['io.podman.compose.project'] ?? null,
            service: labels['com.docker.compose.service'] ?? labels['io.podman.compose.service'] ?? null,
        };
    });
}
