// A small Microsoft Graph look-alike for tests: one drive, path addressing, small uploads and upload sessions,
// holding to the rules Graph enforces (no sign-in token on upload URLs, fragments in whole 320 KiB units under
// 60 MiB, sent in order) and reporting each file's QuickXorHash.

import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { QuickXorHash } from '../src/index.js';

interface Node {
  id: string;
  name: string;
  folder: boolean;
  parent: string;
  data?: Buffer;
  lag?: number;
}

interface Session {
  parent: string;
  name: string;
  size: number | null;
  data: Buffer[];
  received: number;
}

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

export class FakeGraph {
  server!: Server;
  base = '';
  token = 'm-1';
  nodes = new Map<string, Node>([
    ['root', { id: 'root', name: 'root', folder: true, parent: '' }],
    ['F1', { id: 'F1', name: 'Deliveries', folder: true, parent: 'root' }]
  ]);
  sessions = new Map<string, Session>();
  remaining = 1e12;
  fragmentFailures: number[] = [];
  /** Store this fragment PUT (counting from 1), then fail with 503 as if the reply was lost. */
  loseReplyOnPut = 0;
  hashLag = 0;
  fragmentPuts = 0;
  statusQueries = 0;
  private seq = 1;

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      this.handle(req)
        .then(({ status, body, headers }) => {
          res.writeHead(status, { 'content-type': 'application/json', ...(headers ?? {}) });
          res.end(body === undefined ? '' : JSON.stringify(body));
        })
        .catch((err) => {
          res.writeHead(500);
          res.end(String(err));
        });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', () => r()));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise((r) => this.server.close(r));
  }

  files(): Node[] {
    return [...this.nodes.values()].filter((n) => !n.folder);
  }

  pathOf(n: Node): string {
    const parts = [n.name];
    let p = this.nodes.get(n.parent);
    while (p && p.id !== 'F1' && p.id !== 'root') {
      parts.unshift(p.name);
      p = this.nodes.get(p.parent);
    }
    return parts.join('/');
  }

  private json(n: Node, countLag = false) {
    const base = { id: n.id, name: n.name, webUrl: `https://contoso.sharepoint.com/item/${n.id}` };
    if (n.folder) return { ...base, folder: { childCount: 0 } };
    const lagging = (n.lag ?? 0) > 0;
    if (countLag && lagging) n.lag!--;
    const q = new QuickXorHash();
    q.update(n.data!);
    return { ...base, size: n.data!.length, file: { mimeType: 'application/octet-stream', hashes: lagging ? {} : { quickXorHash: q.digestBase64() } } };
  }

  private find(parent: string, name: string): Node | undefined {
    return [...this.nodes.values()].find((n) => n.parent === parent && n.name.toLowerCase() === name.toLowerCase());
  }

  private put(parent: string, name: string, data: Buffer): Node {
    const old = this.find(parent, name);
    if (old) {
      old.data = data;
      return old;
    }
    const n: Node = { id: `i${this.seq++}`, name, folder: false, parent, data, lag: this.hashLag };
    this.nodes.set(n.id, n);
    return n;
  }

  private err(status: number, code: string, message = code): Reply {
    return { status, body: { error: { code, message } } };
  }

  private async body(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  private async handle(req: IncomingMessage): Promise<Reply> {
    const url = new URL(req.url!, this.base);
    const p = url.pathname;
    const raw = await this.body(req);
    if (p === '/token') {
      this.token = `m-${Number(this.token.slice(2)) + 1}`;
      return { status: 200, body: { access_token: this.token, refresh_token: 'mrt-next', expires_in: 3600 } };
    }

    let m: RegExpExecArray | null;
    if ((m = /^\/up\/(\w+)$/.exec(p))) {
      // Upload URLs carry their own authorisation; Graph rejects a bearer token on them.
      if (req.headers.authorization) return this.err(401, 'unauthenticated', 'Do not send Authorization to the upload URL');
      const s = this.sessions.get(m[1]);
      if (!s) return this.err(404, 'itemNotFound', 'The upload session was not found');
      const wanted = () => ({ expirationDateTime: new Date(Date.now() + 864e5).toISOString(), nextExpectedRanges: [`${s.received}-`] });
      if (req.method === 'DELETE') {
        this.sessions.delete(m[1]);
        return { status: 204 };
      }
      if (req.method === 'GET') {
        this.statusQueries++;
        return { status: 200, body: wanted() };
      }
      this.fragmentPuts++;
      const fail = this.fragmentFailures.shift();
      if (fail) return this.err(fail, 'serviceNotAvailable');
      const r = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(req.headers['content-range']))!;
      const [start, end, total] = [Number(r[1]), Number(r[2]), Number(r[3])];
      if (start !== s.received) return this.err(416, 'invalidRange', `expected ${s.received}`);
      if (raw.length !== end - start + 1) return this.err(400, 'invalidRequest', 'length');
      if (raw.length >= 60 * 1024 * 1024) return this.err(413, 'requestTooLarge');
      const last = end + 1 === total;
      if (!last && raw.length % (320 * 1024)) return this.err(400, 'invalidRequest', 'fragment not a multiple of 320 KiB');
      s.size = total;
      s.data.push(Buffer.from(raw));
      s.received += raw.length;
      let reply: Reply = { status: 202, body: wanted() };
      if (last) {
        if (this.find(s.parent, s.name)) return this.err(409, 'nameAlreadyExists');
        const n = this.put(s.parent, s.name, Buffer.concat(s.data));
        this.sessions.delete(m[1]);
        reply = { status: 201, body: this.json(n) };
      }
      if (this.fragmentPuts === this.loseReplyOnPut) return this.err(503, 'serviceNotAvailable');
      return reply;
    }

    if (req.headers.authorization !== `Bearer ${this.token}`) return this.err(401, 'InvalidAuthenticationToken');
    if (p === '/v1.0/drives/D1') return { status: 200, body: { id: 'D1', name: 'Documents', driveType: 'documentLibrary', quota: { remaining: this.remaining } } };
    if ((m = /^\/v1\.0\/drives\/D1\/items\/(\w+)$/.exec(p)) && req.method === 'GET') {
      const n = this.nodes.get(m[1]);
      return n ? { status: 200, body: this.json(n, true) } : this.err(404, 'itemNotFound');
    }
    if ((m = /^\/v1\.0\/drives\/D1\/items\/(\w+)\/children$/.exec(p)) && req.method === 'POST') {
      const b = JSON.parse(raw.toString());
      if (this.find(m[1], b.name)) return this.err(409, 'nameAlreadyExists');
      const n: Node = { id: `d${this.seq++}`, name: b.name, folder: true, parent: m[1] };
      this.nodes.set(n.id, n);
      return { status: 201, body: this.json(n) };
    }
    if ((m = /^\/v1\.0\/drives\/D1\/items\/(\w+):\/([^:]+):\/content$/.exec(p)) && req.method === 'PUT') {
      return { status: 201, body: this.json(this.put(m[1], decodeURIComponent(m[2]), raw)) };
    }
    if ((m = /^\/v1\.0\/drives\/D1\/items\/(\w+):\/([^:]+):\/createUploadSession$/.exec(p)) && req.method === 'POST') {
      const name = decodeURIComponent(m[2]);
      if (this.find(m[1], name)) return this.err(409, 'nameAlreadyExists');
      const id = `s${this.seq++}`;
      this.sessions.set(id, { parent: m[1], name, size: null, data: [], received: 0 });
      return { status: 200, body: { uploadUrl: `${this.base}/up/${id}`, expirationDateTime: new Date(Date.now() + 864e5).toISOString(), nextExpectedRanges: ['0-'] } };
    }
    if ((m = /^\/v1\.0\/drives\/D1\/items\/(\w+):\/([^:]+)$/.exec(p)) && req.method === 'GET') {
      const n = this.find(m[1], decodeURIComponent(m[2]));
      return n ? { status: 200, body: this.json(n, true) } : this.err(404, 'itemNotFound');
    }
    return this.err(404, 'notFound', `${req.method} ${p}`);
  }
}
