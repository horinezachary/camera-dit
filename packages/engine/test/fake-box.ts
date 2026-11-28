// A small Box API look-alike for tests: folders, preflight, small uploads and chunked upload sessions, checking the
// digest headers the way Box does.

import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

interface Node {
  id: string;
  name: string;
  type: 'folder' | 'file';
  parent: string;
  data?: Buffer;
}

interface Session {
  id: string;
  folder: string;
  name: string;
  size: number;
  partSize: number;
  parts: Map<number, { part_id: string; offset: number; size: number; sha1: string; data: Buffer }>;
}

export class FakeBox {
  server!: Server;
  base = '';
  nodes = new Map<string, Node>([['0', { id: '0', name: 'All Files', type: 'folder', parent: '' }], ['100', { id: '100', name: 'Client Show', type: 'folder', parent: '0' }]]);
  sessions = new Map<string, Session>();
  partSize = 8 * 1024 * 1024;
  token = 'tok-1';
  refreshCount = 0;
  /** Status codes to return for the next part uploads, in order. */
  partFailures: number[] = [];
  commit202 = 1;
  partPuts = 0;
  /** Requests still being answered. A client that gave up can still have one on its way here. */
  inFlight = 0;
  /** Bytes the cap allows, per file. */
  maxFile = Infinity;
  private seq = 1000;

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      this.inFlight++;
      res.on('close', () => this.inFlight--);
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

  /** Resolves once no request is being handled. */
  async idle(): Promise<void> {
    while (this.inFlight > 0) await new Promise((r) => setTimeout(r, 10));
  }

  async stop(): Promise<void> {
    await new Promise((r) => this.server.close(r));
  }

  files(): Node[] {
    return [...this.nodes.values()].filter((n) => n.type === 'file');
  }

  pathOf(n: Node): string {
    const parts = [n.name];
    let p = this.nodes.get(n.parent);
    while (p && p.id !== '100' && p.id !== '0') {
      parts.unshift(p.name);
      p = this.nodes.get(p.parent);
    }
    return parts.join('/');
  }

  private id(): string {
    return String(this.seq++);
  }

  private fileJson(n: Node) {
    return { type: 'file', id: n.id, name: n.name, size: n.data!.length, sha1: createHash('sha1').update(n.data!).digest('hex').toUpperCase() };
  }

  private async body(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  private async handle(req: IncomingMessage): Promise<{ status: number; body?: unknown; headers?: Record<string, string> }> {
    const url = new URL(req.url!, this.base);
    const p = url.pathname;
    const raw = await this.body(req);
    if (p === '/oauth2/token') {
      this.refreshCount++;
      this.token = `tok-${this.refreshCount + 1}`;
      return { status: 200, body: { access_token: this.token, refresh_token: `rt-${this.refreshCount}`, expires_in: 3600 } };
    }
    if (req.headers.authorization !== `Bearer ${this.token}`) return { status: 401, body: { code: 'unauthorized' } };

    let m: RegExpExecArray | null;
    if ((m = /^\/2\.0\/folders\/(\w+)$/.exec(p)) && req.method === 'GET') {
      const f = this.nodes.get(m[1]);
      return f ? { status: 200, body: { id: f.id, name: f.name, permissions: { can_upload: true } } } : { status: 404, body: { code: 'not_found' } };
    }
    if ((m = /^\/2\.0\/folders\/(\w+)\/items$/.exec(p))) {
      const entries = [...this.nodes.values()].filter((n) => n.parent === m![1]).map((n) => ({ id: n.id, name: n.name, type: n.type }));
      return { status: 200, body: { entries, next_marker: null } };
    }
    if (p === '/2.0/folders' && req.method === 'POST') {
      const b = JSON.parse(raw.toString());
      if ([...this.nodes.values()].some((n) => n.parent === b.parent.id && n.name === b.name)) return { status: 409, body: { code: 'item_name_in_use' } };
      const n: Node = { id: this.id(), name: b.name, type: 'folder', parent: b.parent.id };
      this.nodes.set(n.id, n);
      return { status: 201, body: { id: n.id, name: n.name } };
    }
    if ((m = /^\/2\.0\/files\/(\w+)$/.exec(p)) && req.method === 'GET') {
      const f = this.nodes.get(m[1]);
      return f ? { status: 200, body: this.fileJson(f) } : { status: 404 };
    }
    if (p === '/2.0/files/content' && req.method === 'OPTIONS') {
      const b = JSON.parse(raw.toString());
      if (b.size > this.maxFile) return { status: 403, body: { code: 'file_size_limit_exceeded', message: 'File size exceeds the folder owner’s file size limit' } };
      const c = [...this.nodes.values()].find((n) => n.parent === b.parent.id && n.name === b.name && n.type === 'file');
      if (c) return { status: 409, body: { code: 'item_name_in_use', context_info: { conflicts: { type: 'file', id: c.id, name: c.name, sha1: this.fileJson(c).sha1 } } } };
      return { status: 200, body: { upload_url: `${this.base}/upload/files/content` } };
    }
    if ((m = /^\/upload\/files(?:\/(\w+))?\/content$/.exec(p)) && req.method === 'POST') {
      const form = await new Request(`${this.base}${p}`, { method: 'POST', headers: req.headers as Record<string, string>, body: raw }).formData();
      const attrs = JSON.parse(String(form.get('attributes')));
      const data = Buffer.from(await (form.get('file') as Blob).arrayBuffer());
      const sha = createHash('sha1').update(data).digest('hex');
      if (req.headers['content-md5'] !== sha) return { status: 400, body: { code: 'bad_digest' } };
      if (m[1]) {
        const n = this.nodes.get(m[1])!;
        n.data = data;
        return { status: 201, body: { entries: [this.fileJson(n)] } };
      }
      const c = [...this.nodes.values()].find((n) => n.parent === attrs.parent.id && n.name === attrs.name);
      if (c) return { status: 409, body: { code: 'item_name_in_use', context_info: { conflicts: { id: c.id, name: c.name } } } };
      const n: Node = { id: this.id(), name: attrs.name, type: 'file', parent: attrs.parent.id, data };
      this.nodes.set(n.id, n);
      return { status: 201, body: { entries: [this.fileJson(n)] } };
    }
    if (p === '/upload/files/upload_sessions' && req.method === 'POST') {
      const b = JSON.parse(raw.toString());
      if (b.file_size < 20 * 1024 * 1024) return { status: 400, body: { code: 'file_size_too_small' } };
      const s: Session = { id: `s${this.id()}`, folder: b.folder_id, name: b.file_name, size: b.file_size, partSize: this.partSize, parts: new Map() };
      this.sessions.set(s.id, s);
      const ep = `${this.base}/upload/files/upload_sessions/${s.id}`;
      return {
        status: 201,
        body: {
          id: s.id,
          part_size: s.partSize,
          total_parts: Math.ceil(s.size / s.partSize),
          session_expires_at: new Date(Date.now() + 7 * 864e5).toISOString(),
          session_endpoints: { upload_part: ep, commit: `${ep}/commit`, list_parts: `${ep}/parts`, abort: ep }
        }
      };
    }
    if ((m = /^\/upload\/files\/upload_sessions\/(\w+)$/.exec(p)) && req.method === 'PUT') {
      this.partPuts++;
      const fail = this.partFailures.shift();
      if (fail) return { status: fail, body: { code: 'oops' } };
      const s = this.sessions.get(m[1])!;
      const range = /bytes (\d+)-(\d+)\/(\d+)/.exec(String(req.headers['content-range']))!;
      const offset = Number(range[1]);
      if (offset % s.partSize !== 0 || raw.length !== Number(range[2]) - offset + 1) return { status: 416 };
      const want = `sha=${createHash('sha1').update(raw).digest('base64')}`;
      if (req.headers.digest !== want) return { status: 412, body: { code: 'bad_digest' } };
      const part = { part_id: `p${offset}`, offset, size: raw.length, sha1: createHash('sha1').update(raw).digest('hex'), data: raw };
      s.parts.set(offset, part);
      const { data: _d, ...out } = part;
      return { status: 200, body: { part: out } };
    }
    if ((m = /^\/upload\/files\/upload_sessions\/(\w+)\/parts$/.exec(p))) {
      const s = this.sessions.get(m[1])!;
      const entries = [...s.parts.values()].map(({ data: _d, ...e }) => e);
      return { status: 200, body: { entries, total_count: entries.length, offset: 0, limit: 1000 } };
    }
    if ((m = /^\/upload\/files\/upload_sessions\/(\w+)\/commit$/.exec(p))) {
      if (this.commit202 > 0) {
        this.commit202--;
        return { status: 202, headers: { 'retry-after': '0' } };
      }
      const s = this.sessions.get(m[1])!;
      const b = JSON.parse(raw.toString());
      const data = Buffer.concat(b.parts.map((x: { offset: number }) => s.parts.get(x.offset)!.data));
      if (data.length !== s.size) return { status: 400, body: { code: 'invalid_parts_field' } };
      const digest = `sha=${createHash('sha1').update(data).digest('base64')}`;
      if (req.headers.digest !== digest) return { status: 422, body: { code: 'digest_mismatch' } };
      const n: Node = { id: this.id(), name: s.name, type: 'file', parent: s.folder, data };
      this.nodes.set(n.id, n);
      return { status: 201, body: { entries: [this.fileJson(n)] } };
    }
    return { status: 404, body: { code: 'not_found', message: `${req.method} ${p}` } };
  }
}
