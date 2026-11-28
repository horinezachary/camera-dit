// Box. Files go into a folder in the client's Box that your Box user has been invited to. Large files use Box's
// chunked upload: each chunk carries its SHA-1 so Box rejects a damaged one straight away, several go at once, and
// the session is committed with the whole file's SHA-1. After commit the file's SHA-1 as Box stored it is compared
// with the one from the source read. The session id and finished chunks are checkpointed, so a dropped connection
// or a restart carries on from the last chunk Box confirmed (a session lasts 7 days).

import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { authedFetch, HttpError, json, wait, type HttpOptions, type OAuthProvider, type TokenSource } from '../auth.js';
import type { HashAlgo } from '../hash.js';
import { DEFAULT_MODIFICATIONS, type DestinationDriver, type DestinationPreset, type SendContext, type SendFile, type SendResult } from './types.js';

export const BOX_API = 'https://api.box.com/2.0';
export const BOX_UPLOAD = 'https://upload.box.com/api/2.0';
/** Box's chunked upload takes files of at least 20 MB; smaller ones go in one request. */
export const BOX_CHUNKED_MIN = 20 * 1024 * 1024;

export function boxOAuth(clientId: string, clientSecret: string): OAuthProvider {
  return {
    name: 'Box',
    authorizeUrl: 'https://account.box.com/api/oauth2/authorize',
    tokenUrl: 'https://api.box.com/oauth2/token',
    clientId,
    clientSecret,
    scopes: []
  };
}

/**
 * A new Box preset. Your team's working figures: Box's cap on the client plans you meet is believed to be 150 GB,
 * and recordings are split at 100 GB for safety.
 */
export function boxPreset(id: string, name: string, folderId: string, folderName: string, accountKey: string): DestinationPreset {
  return {
    id,
    name,
    kind: 'box',
    config: { folderId, folderName, accountKey },
    capBytes: 150e9,
    partBytes: 100e9,
    modifications: { ...DEFAULT_MODIFICATIONS, split: true }
  };
}

interface BoxPart {
  part_id: string;
  offset: number;
  size: number;
  sha1?: string;
}

interface BoxSession {
  id: string;
  part_size: number;
  total_parts: number;
  session_expires_at: string;
  session_endpoints: { upload_part: string; commit: string; list_parts: string; abort: string };
}

interface Checkpoint {
  sessionId: string;
  uploadPart: string;
  commit: string;
  listParts: string;
  partSize: number;
  expiresAt: string;
  parts: BoxPart[];
}

interface BoxFile {
  id: string;
  name: string;
  sha1?: string;
  size?: number;
}

export interface BoxFolderEntry {
  id: string;
  name: string;
  type: 'folder' | 'file' | 'web_link';
}

export interface BoxOptions extends HttpOptions {
  api?: string;
  upload?: string;
  /** Chunks in flight at once. Box suggests 3 to 5. */
  concurrency?: number;
}

/** A thin Box API client: the calls the destination and the folder picker need. */
export class BoxClient {
  readonly api: string;
  readonly upload: string;

  constructor(
    readonly tokens: TokenSource,
    readonly opts: BoxOptions = {}
  ) {
    this.api = opts.api ?? BOX_API;
    this.upload = opts.upload ?? BOX_UPLOAD;
  }

  fetch(url: string, init: RequestInit & { signal?: AbortSignal } = {}): Promise<Response> {
    return authedFetch(this.tokens, url, init, this.opts);
  }

  async me(): Promise<{ id: string; name: string; login: string }> {
    return json(await this.fetch(`${this.api}/users/me`), 'Reading the Box account');
  }

  async folder(id: string): Promise<{ id: string; name: string; permissions?: { can_upload?: boolean } }> {
    return json(await this.fetch(`${this.api}/folders/${id}?fields=id,name,permissions`), 'Opening the Box folder');
  }

  /** Every item in a folder, following Box's markers. */
  async list(folderId: string, signal?: AbortSignal): Promise<BoxFolderEntry[]> {
    const out: BoxFolderEntry[] = [];
    let marker: string | null = null;
    do {
      const u = new URL(`${this.api}/folders/${folderId}/items`);
      u.searchParams.set('usemarker', 'true');
      u.searchParams.set('limit', '1000');
      u.searchParams.set('fields', 'id,name,type');
      if (marker) u.searchParams.set('marker', marker);
      const page: { entries: BoxFolderEntry[]; next_marker?: string | null } = await json(await this.fetch(u.toString(), { signal }), 'Listing the Box folder');
      out.push(...page.entries);
      marker = page.next_marker || null;
    } while (marker);
    return out;
  }

  /** The id of a sub-folder, made if it does not exist. */
  async ensureFolder(parentId: string, name: string, signal?: AbortSignal): Promise<string> {
    const found = (await this.list(parentId, signal)).find((e) => e.type === 'folder' && e.name.toLowerCase() === name.toLowerCase());
    if (found) return found.id;
    const res = await this.fetch(`${this.api}/folders`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, parent: { id: parentId } }), signal });
    if (res.status === 409) {
      // Someone (or another transfer) made it a moment ago.
      await res.body?.cancel();
      const again = (await this.list(parentId, signal)).find((e) => e.type === 'folder' && e.name.toLowerCase() === name.toLowerCase());
      if (again) return again.id;
    }
    return (await json<{ id: string }>(res, `Making the Box folder ${name}`)).id;
  }

  async fileSha1(id: string, signal?: AbortSignal): Promise<BoxFile> {
    return json(await this.fetch(`${this.api}/files/${id}?fields=id,name,sha1,size`, { signal }), 'Reading the uploaded file from Box');
  }

  /**
   * Box's preflight check: will a file this size and name be accepted here? Returns the id of a file already using
   * the name, or null when the name is free. Throws when Box would refuse it (too big for the plan, no room).
   */
  async preflight(folderId: string, name: string, size: number, signal?: AbortSignal): Promise<{ existing: BoxFile | null }> {
    const res = await this.fetch(`${this.api}/files/content`, {
      method: 'OPTIONS',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, size, parent: { id: folderId } }),
      signal
    });
    if (res.status === 409) {
      const body = (await res.json().catch(() => ({}))) as { context_info?: { conflicts?: BoxFile | BoxFile[] } };
      const c = body.context_info?.conflicts;
      return { existing: (Array.isArray(c) ? c[0] : c) ?? null };
    }
    await json(res, `Box's check for ${name}`);
    return { existing: null };
  }

  /** One-request upload for small files (manifests, sidecars, reports, short clips). */
  async uploadSmall(folderId: string, name: string, data: Uint8Array, existingId?: string, signal?: AbortSignal): Promise<BoxFile> {
    const sha1 = createHash('sha1').update(data).digest('hex');
    const form = new FormData();
    form.append('attributes', JSON.stringify(existingId ? { name } : { name, parent: { id: folderId } }));
    form.append('file', new Blob([data as Uint8Array<ArrayBuffer>]), name);
    const url = existingId ? `${this.upload}/files/${existingId}/content` : `${this.upload}/files/content`;
    const res = await this.fetch(url, { method: 'POST', headers: { 'content-md5': sha1 }, body: form, signal });
    if (res.status === 409 && !existingId) {
      const body = (await res.json().catch(() => ({}))) as { context_info?: { conflicts?: BoxFile | BoxFile[] } };
      const c = body.context_info?.conflicts;
      const conflict = Array.isArray(c) ? c[0] : c;
      if (conflict?.id) return this.uploadSmall(folderId, name, data, conflict.id, signal);
    }
    const out = await json<{ entries: BoxFile[] }>(res, `Uploading ${name} to Box`);
    return out.entries[0];
  }

  async createSession(folderId: string, name: string, size: number, signal?: AbortSignal): Promise<BoxSession> {
    return json(
      await this.fetch(`${this.upload}/files/upload_sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ folder_id: folderId, file_size: size, file_name: name }), signal }),
      `Starting the Box upload of ${name}`
    );
  }

  async listParts(url: string, signal?: AbortSignal): Promise<BoxPart[]> {
    const out: BoxPart[] = [];
    for (let offset = 0; ; ) {
      const page: { entries: BoxPart[]; total_count?: number } = await json(await this.fetch(`${url}?offset=${offset}&limit=1000`, { signal }), 'Checking the Box upload');
      out.push(...page.entries);
      offset += page.entries.length;
      if (page.entries.length === 0 || (page.total_count !== undefined && offset >= page.total_count)) break;
    }
    return out;
  }

  async uploadPart(url: string, data: Buffer, offset: number, total: number, signal?: AbortSignal): Promise<BoxPart> {
    const digest = createHash('sha1').update(data).digest('base64');
    const res = await this.fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream', digest: `sha=${digest}`, 'content-range': `bytes ${offset}-${offset + data.length - 1}/${total}` },
      body: data as unknown as BodyInit,
      signal
    });
    return (await json<{ part: BoxPart }>(res, 'Uploading a chunk to Box')).part;
  }

  /** Commits, waiting while Box says it is still processing chunks. */
  async commit(url: string, parts: BoxPart[], sha1Hex: string, signal?: AbortSignal): Promise<BoxFile> {
    const digest = Buffer.from(sha1Hex, 'hex').toString('base64');
    for (let i = 0; i < 120; i++) {
      const res = await this.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', digest: `sha=${digest}` },
        body: JSON.stringify({ parts: parts.map((p) => ({ part_id: p.part_id, offset: p.offset, size: p.size, sha1: p.sha1 })) }),
        signal
      });
      if (res.status === 202) {
        const after = Number(res.headers.get('retry-after')) || 2;
        await res.body?.cancel();
        await wait(after * 1000, signal);
        continue;
      }
      return (await json<{ entries: BoxFile[] }>(res, 'Finishing the Box upload')).entries[0];
    }
    throw new Error('Box took too long to finish the upload');
  }
}

export class BoxDestination implements DestinationDriver {
  private readonly folders = new Map<string, string>();

  constructor(
    readonly preset: DestinationPreset,
    readonly client: BoxClient
  ) {
    if (preset.kind !== 'box' || typeof preset.config.folderId !== 'string') throw new Error('A Box destination needs config.folderId');
  }

  get rootId(): string {
    return this.preset.config.folderId as string;
  }

  nativeHashes(): HashAlgo[] {
    return ['sha1'];
  }

  localRoot(): null {
    return null;
  }

  async prepare(): Promise<void> {
    const f = await this.client.folder(this.rootId).catch((err: unknown) => {
      if (err instanceof HttpError && err.status === 404) throw new Error(`Can't open the Box folder "${this.preset.config.folderName ?? this.rootId}". Check the invitation is still active.`);
      throw err;
    });
    if (f.permissions && f.permissions.can_upload === false) throw new Error(`Your Box user can't upload to "${f.name}". Ask the client for editor or uploader access.`);
  }

  /** The Box folder id for a destination-relative folder path, making folders as needed. */
  private async folderFor(relFolder: string, signal?: AbortSignal): Promise<string> {
    if (!relFolder) return this.rootId;
    const cached = this.folders.get(relFolder);
    if (cached) return cached;
    const slash = relFolder.lastIndexOf('/');
    const parent = await this.folderFor(slash >= 0 ? relFolder.slice(0, slash) : '', signal);
    const id = await this.client.ensureFolder(parent, relFolder.slice(slash + 1), signal);
    this.folders.set(relFolder, id);
    return id;
  }

  private split(relPath: string): [string, string] {
    const i = relPath.lastIndexOf('/');
    return i >= 0 ? [relPath.slice(0, i), relPath.slice(i + 1)] : ['', relPath];
  }

  async send(file: SendFile, ctx: SendContext): Promise<SendResult> {
    const sha1 = file.hashes.sha1;
    if (!sha1) throw new Error('Box needs the SHA-1 from the source read');
    const [folder, name] = this.split(file.relPath);
    const folderId = await this.folderFor(folder, ctx.signal);
    let cp = ctx.checkpoint as Checkpoint | undefined;
    if (cp && new Date(cp.expiresAt).getTime() < Date.now() + 60_000) cp = undefined;

    if (!cp) {
      const { existing } = await this.client.preflight(folderId, name, file.size, ctx.signal);
      if (existing) {
        // A finished upload from an earlier run that was not recorded before the app stopped.
        const stored = existing.sha1 ? existing : await this.client.fileSha1(existing.id, ctx.signal);
        if (stored.sha1?.toLowerCase() === sha1.toLowerCase()) return { remoteId: stored.id, remoteHashes: { sha1: stored.sha1.toLowerCase() } };
        throw new Error(`A different file named "${name}" is already in the Box folder. Rename or remove it, then retry.`);
      }
    }

    let stored: BoxFile;
    if (file.size < BOX_CHUNKED_MIN) {
      const fh = await open(file.localPath, 'r');
      try {
        const data = Buffer.alloc(file.size);
        await fh.read(data, 0, file.size, 0);
        stored = await this.client.uploadSmall(folderId, name, data, undefined, ctx.signal);
      } finally {
        await fh.close();
      }
      ctx.onProgress(file.size);
    } else {
      stored = await this.chunked(file, folderId, name, cp, ctx);
    }

    const remote = stored.sha1 ? stored : await this.client.fileSha1(stored.id, ctx.signal);
    const remoteSha1 = remote.sha1?.toLowerCase();
    if (remoteSha1 !== sha1.toLowerCase()) throw new Error(`Box's SHA-1 for ${name} (${remoteSha1}) doesn't match the source (${sha1})`);
    return { remoteId: stored.id, remoteHashes: { sha1: remoteSha1 } };
  }

  private async chunked(file: SendFile, folderId: string, name: string, cp: Checkpoint | undefined, ctx: SendContext): Promise<BoxFile> {
    let parts: BoxPart[] = [];
    if (cp) {
      try {
        parts = await this.client.listParts(cp.listParts, ctx.signal);
      } catch {
        cp = undefined;
      }
    }
    if (!cp) {
      const s = await this.client.createSession(folderId, name, file.size, ctx.signal);
      cp = {
        sessionId: s.id,
        uploadPart: s.session_endpoints.upload_part,
        commit: s.session_endpoints.commit,
        listParts: s.session_endpoints.list_parts,
        partSize: s.part_size,
        expiresAt: s.session_expires_at,
        parts: []
      };
      await ctx.saveCheckpoint(cp);
    }
    const session = cp;
    const have = new Map(parts.map((p) => [p.offset, p]));
    const offsets: number[] = [];
    for (let o = 0; o < file.size; o += session.partSize) offsets.push(o);
    let sent = [...have.values()].reduce((n, p) => n + p.size, 0);
    ctx.onProgress(sent);

    const fh = await open(file.localPath, 'r');
    try {
      const todo = offsets.filter((o) => !have.has(o));
      let next = 0;
      let lastSave = Date.now();
      const worker = async () => {
        while (next < todo.length) {
          ctx.signal.throwIfAborted();
          const offset = todo[next++];
          const len = Math.min(session.partSize, file.size - offset);
          const buf = Buffer.alloc(len);
          const { bytesRead } = await fh.read(buf, 0, len, offset);
          if (bytesRead !== len) throw new Error(`Short read of ${file.localPath}`);
          const part = await this.client.uploadPart(session.uploadPart, buf, offset, file.size, ctx.signal);
          have.set(offset, part);
          sent += len;
          ctx.onProgress(sent);
          if (Date.now() - lastSave > 5000) {
            lastSave = Date.now();
            await ctx.saveCheckpoint({ ...session, parts: [...have.values()] });
          }
        }
      };
      await Promise.all(Array.from({ length: this.client.opts.concurrency ?? 4 }, worker));
    } finally {
      await fh.close();
    }
    const all = offsets.map((o) => have.get(o)!);
    return this.client.commit(session.commit, all, file.hashes.sha1!, ctx.signal);
  }

  async writeFile(relPath: string, data: string | Uint8Array): Promise<void> {
    const [folder, name] = this.split(relPath);
    const folderId = await this.folderFor(folder);
    await this.client.uploadSmall(folderId, name, typeof data === 'string' ? Buffer.from(data) : data);
  }

  async shareLink(relFolder: string): Promise<string | null> {
    return `https://app.box.com/folder/${await this.folderFor(relFolder)}`;
  }
}
