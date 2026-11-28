// A small Google Drive API look-alike for tests: one shared drive, folders, search by name, multipart uploads and
// resumable sessions with 308 replies, holding to the rules Drive enforces (supportsAllDrives on every call, chunks
// in whole 256 KiB units, sent in order).

import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

interface Node {
  id: string;
  name: string;
  folder: boolean;
  parent: string;
  data?: Buffer;
  /** GETs left before the checksum shows, as Drive sometimes lags. */
  lag?: number;
}

interface Session {
  parent: string;
  name: string;
  size: number;
  data: Buffer[];
  received: number;
  file?: Node;
}

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

export class FakeDrive {
  server!: Server;
  base = '';
  token = 'g-1';
  nodes = new Map<string, Node>([['F1', { id: 'F1', name: 'Show Deliveries', folder: true, parent: 'D1' }]]);
  sessions = new Map<string, Session>();
  /** Status codes for the next chunk PUTs, in order. */
  chunkFailures: number[] = [];
  /** Store this chunk PUT (counting from 1), then fail with 503 as if the reply was lost. */
  loseReplyOnPut = 0;
  /** Take only half of the next N chunks, as Drive may. */
  partialAccepts = 0;
  /** Answer the next N requests with a rate-limit 403. */
  rateLimits = 0;
  /** Answer every upload with a rate-limit 403, as Drive does once the daily allowance is spent. */
  refuseUploads = false;
  /** Reason for those 403s. */
  rateReason = 'userRateLimitExceeded';
  /** GETs before a new file reports its checksum. */
  checksumLag = 0;
  /** Leave the SHA-256 out, as for a file Drive only has an MD5 for. */
  noSha256 = false;
  chunkPuts = 0;
  statusQueries = 0;
  canAdd = true;
  /** Files drive.file can't reach, as when a folder was never picked. */
  hidden = new Set<string>();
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
    while (p && p.id !== 'F1') {
      parts.unshift(p.name);
      p = this.nodes.get(p.parent);
    }
    return parts.join('/');
  }

  private json(n: Node, countLag = false) {
    if (n.folder) return { id: n.id, name: n.name, mimeType: 'application/vnd.google-apps.folder' };
    const lagging = (n.lag ?? 0) > 0;
    if (countLag && lagging) n.lag!--;
    return {
      id: n.id,
      name: n.name,
      mimeType: 'application/octet-stream',
      size: String(n.data!.length),
      ...(lagging ? {} : { md5Checksum: createHash('md5').update(n.data!).digest('hex'), ...(this.noSha256 ? {} : { sha256Checksum: createHash('sha256').update(n.data!).digest('hex') }) })
    };
  }

  private add(parent: string, name: string, data: Buffer): Node {
    const n: Node = { id: `f${this.seq++}`, name, folder: false, parent, data, lag: this.checksumLag };
    this.nodes.set(n.id, n);
    return n;
  }

  private async body(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  private err(status: number, reason: string, message = reason): Reply {
    return { status, body: { error: { code: status, message, errors: [{ reason, message }] } } };
  }

  private async handle(req: IncomingMessage): Promise<Reply> {
    const url = new URL(req.url!, this.base);
    const p = url.pathname;
    const raw = await this.body(req);
    if (p === '/token') {
      this.token = `g-${Number(this.token.slice(2)) + 1}`;
      return { status: 200, body: { access_token: this.token, expires_in: 3599 } };
    }
    if (req.headers.authorization !== `Bearer ${this.token}`) return this.err(401, 'authError');
    if (url.searchParams.get('supportsAllDrives') !== 'true') return this.err(404, 'notFound', 'File not found (no supportsAllDrives)');
    if (this.refuseUploads && p.startsWith('/upload/')) return this.err(403, this.rateReason, 'User rate limit exceeded.');
    if (this.rateLimits > 0) {
      this.rateLimits--;
      return this.err(403, this.rateReason, 'User rate limit exceeded.');
    }

    let m: RegExpExecArray | null;
    if ((m = /^\/drive\/v3\/drives\/(\w+)$/.exec(p))) {
      return m[1] === 'D1' ? { status: 200, body: { id: 'D1', name: 'Client Shared Drive', capabilities: { canAddChildren: this.canAdd } } } : this.err(404, 'notFound');
    }
    if (p === '/drive/v3/files' && req.method === 'GET') {
      // A shared drive is listed by its id; My Drive by the user corpus, with no drive id.
      const user = url.searchParams.get('corpora') === 'user' && !url.searchParams.has('driveId');
      if (!user && (url.searchParams.get('driveId') !== 'D1' || url.searchParams.get('includeItemsFromAllDrives') !== 'true')) return this.err(400, 'badRequest');
      const query = url.searchParams.get('q') ?? '';
      const str = "'((?:[^'\\\\]|\\\\.)*)'";
      const unq = (s: string) => s.replace(/\\(.)/g, '$1');
      const parent = unq(new RegExp(`${str} in parents`).exec(query)![1]);
      const name = new RegExp(`name = ${str}`).exec(query);
      const folders = query.includes("mimeType = 'application/vnd.google-apps.folder'");
      const files = [...this.nodes.values()].filter((n) => n.parent === parent && (!name || n.name === unq(name[1])) && (!folders || n.folder)).map((n) => this.json(n));
      return { status: 200, body: { files } };
    }
    if (p === '/drive/v3/files' && req.method === 'POST') {
      const b = JSON.parse(raw.toString());
      const n: Node = { id: `d${this.seq++}`, name: b.name, folder: true, parent: b.parents[0] };
      this.nodes.set(n.id, n);
      return { status: 200, body: { id: n.id } };
    }
    if ((m = /^\/drive\/v3\/files\/(\w+)$/.exec(p)) && req.method === 'GET') {
      // A shared drive's root answers as a folder whose id is the drive's.
      if (m[1] === 'D1') return { status: 200, body: { id: 'D1', name: 'Client Shared Drive', driveId: 'D1', mimeType: 'application/vnd.google-apps.folder', capabilities: { canAddChildren: this.canAdd } } };
      if (this.hidden.has(m[1])) return this.err(404, 'notFound');
      const n = this.nodes.get(m[1]);
      if (!n) return this.err(404, 'notFound');
      return { status: 200, body: { ...this.json(n, true), driveId: 'D1', ...(n.folder ? { mimeType: 'application/vnd.google-apps.folder' } : {}), capabilities: { canAddChildren: this.canAdd } } };
    }
    if ((m = /^\/upload\/drive\/v3\/files\/(\w+)$/.exec(p)) && req.method === 'PATCH') {
      const n = this.nodes.get(m[1])!;
      n.data = raw;
      return { status: 200, body: this.json(n) };
    }
    if (p === '/upload/drive/v3/files' && req.method === 'POST' && url.searchParams.get('uploadType') === 'multipart') {
      const boundary = /boundary=(\S+)/.exec(String(req.headers['content-type']))![1];
      const text = raw.toString('latin1');
      const parts = text.split(`--${boundary}`).slice(1, -1).map((s) => s.slice(2, -2));
      const meta = JSON.parse(parts[0].split('\r\n\r\n')[1]);
      const data = Buffer.from(parts[1].slice(parts[1].indexOf('\r\n\r\n') + 4), 'latin1');
      return { status: 200, body: this.json(this.add(meta.parents[0], meta.name, data)) };
    }
    if (p === '/upload/drive/v3/files' && req.method === 'POST' && url.searchParams.get('uploadType') === 'resumable') {
      const b = JSON.parse(raw.toString());
      const id = `u${this.seq++}`;
      this.sessions.set(id, { parent: b.parents[0], name: b.name, size: Number(req.headers['x-upload-content-length']), data: [], received: 0 });
      return { status: 200, headers: { location: `${this.base}/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&upload_id=${id}` } };
    }
    if (p === '/upload/drive/v3/files' && req.method === 'PUT') {
      const s = this.sessions.get(url.searchParams.get('upload_id') ?? '');
      if (!s) return this.err(404, 'notFound', 'Upload session expired');
      const range = String(req.headers['content-range']);
      const incomplete = (): Reply => ({ status: 308, headers: s.received ? { range: `bytes=0-${s.received - 1}` } : {} });
      if ((m = /^bytes \*\/(\d+)$/.exec(range))) {
        this.statusQueries++;
        return s.file ? { status: 200, body: this.json(s.file) } : incomplete();
      }
      this.chunkPuts++;
      const fail = this.chunkFailures.shift();
      if (fail) return this.err(fail, 'backendError');
      m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range)!;
      const start = Number(m[1]);
      const end = Number(m[2]);
      if (start !== s.received || raw.length !== end - start + 1) return this.err(400, 'badContentRange', `expected ${s.received}`);
      const last = end + 1 === s.size;
      if (!last && raw.length % (256 * 1024)) return this.err(400, 'badChunkSize');
      let take = raw;
      if (!last && this.partialAccepts > 0 && raw.length >= 512 * 1024) {
        this.partialAccepts--;
        take = raw.subarray(0, Math.floor(raw.length / 2 / (256 * 1024)) * 256 * 1024);
      }
      s.data.push(Buffer.from(take));
      s.received += take.length;
      if (s.received === s.size) s.file = this.add(s.parent, s.name, Buffer.concat(s.data));
      if (this.chunkPuts === this.loseReplyOnPut) return this.err(503, 'backendError');
      return s.file ? { status: 200, body: this.json(s.file) } : incomplete();
    }
    return this.err(404, 'notFound', `${req.method} ${p}`);
  }
}
