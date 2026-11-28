// Google Drive. Files go into a folder on a shared drive the signed-in Google account is a member of, or a folder in
// the account's own My Drive.
// The app asks only for Google's drive.file scope, so it can reach just the folder the operator chose in Google's own
// folder picker and the folders and files it makes there. It never sees anything else in the account. That keeps the
// sign-in out of Google's restricted-scope review, at the cost of not seeing files other people put in that folder.
// Uploads use Drive's resumable protocol: one session per file, sent in order in chunks that are whole multiples of
// 256 KiB. After any failure the session is asked how much it holds and the upload carries on from there, so a
// dropped connection costs at most one chunk. The session address is checkpointed, so a restart carries on too (a
// session lasts a week). Once the file is in, Drive's own SHA-256 of what it stored is compared with the source's;
// MD5 is the fallback where Drive reports no SHA-256.
//
// Google allows each account 750 GB of uploads a day. The app counts what it sends per account and warns before a
// transfer that would go over, and says so plainly when Google stops accepting files.

import { open } from 'node:fs/promises';
import { authedFetch, HttpError, json, wait, type HttpOptions, type OAuthProvider, type TokenSource } from '../auth.js';
import { formatBytes } from '../fsutil.js';
import type { HashAlgo } from '../hash.js';
import type { UploadLedger } from '../quota.js';
import { DEFAULT_MODIFICATIONS, type DestinationDriver, type DestinationPreset, type SendContext, type SendFile, type SendResult } from './types.js';

export const GDRIVE_API = 'https://www.googleapis.com/drive/v3';
export const GDRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
/** Google's daily upload allowance per account, across My Drive and all shared drives. */
export const GDRIVE_DAILY_BYTES = 750e9;
/** Drive's largest file. Recordings never come near it, so Drive presets don't split. */
export const GDRIVE_MAX_FILE = 5e12;
/** Resumable chunks must be whole multiples of this, except the last. */
export const GDRIVE_CHUNK_UNIT = 256 * 1024;
const FOLDER = 'application/vnd.google-apps.folder';
/** Files below this go in a single request. */
const SMALL_MAX = 5 * 1024 * 1024;
const FILE_FIELDS = 'id,name,size,md5Checksum,sha256Checksum';
/** Drive's non-sensitive scope: files this app made or the operator picked for it. */
export const GDRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

/**
 * The Cloud project number in a Google OAuth client ID ("123456789012-abc.apps.googleusercontent.com"). Google's
 * picker needs it as the app ID, so a picked folder is granted to this app and not only shown.
 */
export function googleProjectNumber(clientId: string): string | null {
  return /^(\d+)-/.exec(clientId.trim())?.[1] ?? null;
}

export function googleOAuth(clientId: string, clientSecret?: string): OAuthProvider {
  return {
    name: 'Google',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientId,
    clientSecret,
    // Only the folder picked in Google's picker and what the app makes in it (see the note at the top).
    scopes: [GDRIVE_SCOPE],
    // Without these Google gives no refresh token, and the operator would have to sign in every hour.
    extraParams: { access_type: 'offline', prompt: 'consent' },
    pkce: true
  };
}

/** driveId is the shared drive, or null for a folder in My Drive (which then needs folderId). */
export function gdrivePreset(id: string, name: string, driveId: string | null, folderId: string | null, folderName: string, accountKey: string): DestinationPreset {
  return {
    id,
    name,
    kind: 'gdrive',
    config: { driveId, folderId: folderId ?? driveId, folderName, accountKey },
    capBytes: GDRIVE_MAX_FILE,
    partBytes: null,
    modifications: { ...DEFAULT_MODIFICATIONS }
  };
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType?: string;
  size?: string;
  md5Checksum?: string;
  sha256Checksum?: string;
}

export interface PickedFolder {
  id: string;
  name: string;
  /** Set when the folder is on a shared drive. */
  driveId?: string;
  mimeType?: string;
  capabilities?: { canAddChildren?: boolean };
}

interface Checkpoint {
  uri: string;
  startedAt: number;
}

export interface GoogleDriveOptions extends HttpOptions {
  api?: string;
  upload?: string;
  /** Bytes per resumable chunk, a multiple of 256 KiB. Larger is faster on a good line; 64 MiB by default. */
  chunkBytes?: number;
  /** How long to wait for Drive to report a new file's checksum, which can lag the upload slightly. */
  checksumWaitMs?: number;
}

/** Drive answers a burst of requests with 403 or 429 and these reasons; Google asks for a retry with backoff. */
const RATE_REASONS = ['userRateLimitExceeded', 'rateLimitExceeded'];

function reasonOf(body: unknown): string | undefined {
  return (body as { error?: { errors?: { reason?: string }[] } })?.error?.errors?.[0]?.reason;
}

/** Escapes a value for a Drive search query. */
function q(s: string): string {
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

export class GoogleDriveClient {
  readonly api: string;
  readonly upload: string;

  constructor(
    readonly tokens: TokenSource,
    readonly opts: GoogleDriveOptions = {}
  ) {
    this.api = opts.api ?? GDRIVE_API;
    this.upload = opts.upload ?? GDRIVE_UPLOAD;
  }

  /** authedFetch, plus Drive's rate-limit 403s, which it retries the same way as a 429. */
  async fetch(url: string, init: RequestInit & { signal?: AbortSignal } = {}, retries = this.opts.retries ?? 4): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const res = await authedFetch(this.tokens, url, { redirect: 'manual', ...init }, { ...this.opts, retries });
      if (res.status !== 403 || attempt >= retries) return res;
      const body = await res.clone().json().catch(() => null);
      if (!RATE_REASONS.includes(reasonOf(body) ?? '')) return res;
      await res.body?.cancel();
      await wait((this.opts.retryDelayMs ?? 1000) * 2 ** attempt, init.signal ?? undefined);
    }
  }

  private url(path: string, params: Record<string, string> = {}, base = this.api): string {
    const u = new URL(`${base}${path}`);
    u.searchParams.set('supportsAllDrives', 'true');
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return u.toString();
  }

  async about(): Promise<{ user: { displayName: string; emailAddress: string } }> {
    return json(await this.fetch(this.url('/about', { fields: 'user(displayName,emailAddress)' })), 'Reading the Google account');
  }

  /** A folder the operator chose in Google's picker: its name, its shared drive and whether files can go in. */
  async folder(id: string, signal?: AbortSignal): Promise<PickedFolder> {
    return json(await this.fetch(this.url(`/files/${id}`, { fields: 'id,name,driveId,mimeType,capabilities(canAddChildren)' }), { signal }), 'Opening the Google Drive folder');
  }

  async file(id: string, fields = FILE_FIELDS, signal?: AbortSignal): Promise<DriveFile & { capabilities?: { canAddChildren?: boolean } }> {
    return json(await this.fetch(this.url(`/files/${id}`, { fields }), { signal }), 'Reading a file on Google Drive');
  }

  /** Items in a folder, optionally only those with a name or of one type. Trashed items are left out. driveId is null in My Drive. */
  async children(driveId: string | null, parentId: string, opts: { name?: string; folders?: boolean; signal?: AbortSignal } = {}): Promise<DriveFile[]> {
    const terms = [`${q(parentId)} in parents`, 'trashed = false'];
    if (opts.name !== undefined) terms.push(`name = ${q(opts.name)}`);
    if (opts.folders) terms.push(`mimeType = ${q(FOLDER)}`);
    const out: DriveFile[] = [];
    let token: string | undefined;
    do {
      const page: { files: DriveFile[]; nextPageToken?: string } = await json(
        await this.fetch(
          this.url('/files', {
            ...(driveId ? { corpora: 'drive', driveId, includeItemsFromAllDrives: 'true' } : { corpora: 'user' }),
            q: terms.join(' and '),
            pageSize: '1000',
            fields: `nextPageToken,files(${FILE_FIELDS},mimeType)`,
            ...(token ? { pageToken: token } : {})
          }),
          { signal: opts.signal }
        ),
        'Listing a Google Drive folder'
      );
      out.push(...page.files);
      token = page.nextPageToken;
    } while (token);
    return out;
  }

  /** The id of a sub-folder, made if it does not exist. Drive allows two folders with one name; the first is used. */
  async ensureFolder(driveId: string | null, parentId: string, name: string, signal?: AbortSignal): Promise<string> {
    const found = await this.children(driveId, parentId, { name, folders: true, signal });
    if (found[0]) return found[0].id;
    const res = await this.fetch(this.url('/files', { fields: 'id' }), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER, parents: [parentId] }),
      signal
    });
    return (await json<{ id: string }>(res, `Making the folder ${name} on Google Drive`)).id;
  }

  /** One-request upload for small files. With an existing id, replaces that file's content. */
  async uploadSmall(parentId: string, name: string, data: Uint8Array, existingId?: string, signal?: AbortSignal): Promise<DriveFile> {
    if (existingId) {
      const res = await this.fetch(this.url(`/files/${existingId}`, { uploadType: 'media', fields: FILE_FIELDS }, this.upload), {
        method: 'PATCH',
        headers: { 'content-type': 'application/octet-stream' },
        body: data as unknown as BodyInit,
        signal
      });
      return json(res, `Updating ${name} on Google Drive`);
    }
    const boundary = `dit${Math.random().toString(16).slice(2)}`;
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: [parentId] })}\r\n--${boundary}\r\ncontent-type: application/octet-stream\r\n\r\n`),
      Buffer.from(data),
      Buffer.from(`\r\n--${boundary}--\r\n`)
    ]);
    const res = await this.fetch(this.url('/files', { uploadType: 'multipart', fields: FILE_FIELDS }, this.upload), {
      method: 'POST',
      headers: { 'content-type': `multipart/related; boundary=${boundary}` },
      body: body as unknown as BodyInit,
      signal
    });
    return json(res, `Uploading ${name} to Google Drive`);
  }

  /** Starts a resumable upload and returns the session address. */
  async startUpload(parentId: string, name: string, size: number, signal?: AbortSignal): Promise<string> {
    const res = await this.fetch(this.url('/files', { uploadType: 'resumable', fields: FILE_FIELDS }, this.upload), {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-type': 'application/octet-stream', 'x-upload-content-length': String(size) },
      body: JSON.stringify({ name, parents: [parentId] }),
      signal
    });
    const uri = res.headers.get('location');
    if (!res.ok || !uri) await json(res, `Starting the Google Drive upload of ${name}`);
    await res.body?.cancel();
    if (!uri) throw new Error(`Google Drive gave no upload address for ${name}`);
    return uri;
  }

  /**
   * Sends bytes to a resumable session, or with no data asks where it got to. Returns the finished file, or the
   * offset the session wants next. A session Google has forgotten throws an HttpError with status 404 or 410.
   */
  async putChunk(uri: string, data: Buffer | null, offset: number, total: number, signal?: AbortSignal): Promise<{ file: DriveFile | null; next: number }> {
    const range = data && data.length ? `bytes ${offset}-${offset + data.length - 1}/${total}` : `bytes */${total}`;
    // No automatic retry: after a failure the caller asks the session what it holds instead of resending blindly.
    const res = await this.fetch(uri, { method: 'PUT', headers: { 'content-range': range }, body: (data ?? Buffer.alloc(0)) as unknown as BodyInit, signal }, 0);
    if (res.status === 308) {
      await res.body?.cancel();
      const r = /bytes=0-(\d+)/.exec(res.headers.get('range') ?? '');
      return { file: null, next: r ? Number(r[1]) + 1 : 0 };
    }
    return { file: await json<DriveFile>(res, 'Uploading to Google Drive'), next: total };
  }
}

export class QuotaError extends Error {}

export class GoogleDriveDestination implements DestinationDriver {
  private readonly folders = new Map<string, string>();

  constructor(
    readonly preset: DestinationPreset,
    readonly client: GoogleDriveClient,
    /** Shared across Google destinations, since the allowance is per account. */
    readonly ledger: UploadLedger | null = null
  ) {
    const c = preset.config;
    if (preset.kind !== 'gdrive' || !(typeof c.driveId === 'string' || typeof c.folderId === 'string')) throw new Error('A Google Drive destination needs config.driveId or config.folderId');
  }

  /** The shared drive, or null for a folder in My Drive. */
  get driveId(): string | null {
    return (this.preset.config.driveId as string | null | undefined) || null;
  }

  get rootId(): string {
    return ((this.preset.config.folderId as string | null | undefined) ?? this.driveId)!;
  }

  get account(): string {
    return (this.preset.config.accountKey as string | undefined) ?? this.client.tokens.key;
  }

  nativeHashes(): HashAlgo[] {
    // SHA-256 is always taken. MD5 is the fallback for a file Drive gives no SHA-256 for.
    return ['md5'];
  }

  localRoot(): null {
    return null;
  }

  async prepare(): Promise<void> {
    const name = this.preset.config.folderName ?? this.rootId;
    const f = await this.client.folder(this.rootId).catch((err: unknown) => {
      // drive.file only reaches folders chosen in Google's picker, so a destination set up before the app used it
      // (or one whose access was removed) answers 404 until the folder is chosen again.
      if (err instanceof HttpError && (err.status === 404 || err.status === 403))
        throw new Error(`Can't open "${name}" on Google Drive. Edit this destination and choose the folder again${this.driveId ? ', and check this account is still a member of the shared drive' : ''}.`);
      throw err;
    });
    if (f.capabilities && f.capabilities.canAddChildren === false) throw new Error(`This Google account can't add files to "${f.name}". Ask for Contributor access or higher.`);
  }

  /** What the account has left of Google's daily allowance, as far as this app has seen. */
  quota(now = Date.now()): { usedBytes: number; limitBytes: number } {
    return { usedBytes: this.ledger?.used(this.account, now) ?? 0, limitBytes: GDRIVE_DAILY_BYTES };
  }

  async warnings(totalBytes: number): Promise<string[]> {
    if (!this.ledger) return [];
    const used = this.ledger.used(this.account);
    const at = this.ledger.roomAt(this.account, totalBytes, GDRIVE_DAILY_BYTES);
    if (!at) return [];
    return [
      `${this.preset.name}: Google takes 750 GB a day from one account. This one has sent about ${formatBytes(used)} in the last 24 hours and this transfer is ${formatBytes(totalBytes)}, so Google may stop it part way. There should be room again by ${at.toTimeString().slice(0, 5)}, or use another Google account.`
    ];
  }

  private async folderFor(relFolder: string, signal?: AbortSignal): Promise<string> {
    if (!relFolder) return this.rootId;
    const cached = this.folders.get(relFolder);
    if (cached) return cached;
    const slash = relFolder.lastIndexOf('/');
    const parent = await this.folderFor(slash >= 0 ? relFolder.slice(0, slash) : '', signal);
    const id = await this.client.ensureFolder(this.driveId, parent, relFolder.slice(slash + 1), signal);
    this.folders.set(relFolder, id);
    return id;
  }

  private split(relPath: string): [string, string] {
    const i = relPath.lastIndexOf('/');
    return i >= 0 ? [relPath.slice(0, i), relPath.slice(i + 1)] : ['', relPath];
  }

  /** Compares Drive's checksum for a stored file with the source's. Null when they match. */
  private mismatch(f: DriveFile, file: SendFile): string | null {
    if (f.sha256Checksum && file.hashes.sha256) return f.sha256Checksum.toLowerCase() === file.hashes.sha256 ? null : `SHA-256 ${f.sha256Checksum}`;
    if (f.md5Checksum && file.hashes.md5) return f.md5Checksum.toLowerCase() === file.hashes.md5 ? null : `MD5 ${f.md5Checksum}`;
    return 'no checksum';
  }

  async send(file: SendFile, ctx: SendContext): Promise<SendResult> {
    const [folder, name] = this.split(file.relPath);
    const parentId = await this.folderFor(folder, ctx.signal);
    let cp = ctx.checkpoint as Checkpoint | undefined;
    if (cp && Date.now() - cp.startedAt > 6 * 864e5) cp = undefined;

    if (!cp) {
      const existing = await this.client.children(this.driveId, parentId, { name, signal: ctx.signal });
      for (const f of existing) {
        if (f.mimeType === FOLDER) continue;
        // A finished upload from an earlier run that was not recorded before the app stopped.
        if (Number(f.size) === file.size && !this.mismatch(f, file)) return this.result(f);
      }
      if (existing.some((f) => f.mimeType !== FOLDER)) throw new Error(`A different file named "${name}" is already in the Google Drive folder. Rename or remove it, then retry.`);
    }

    let stored: DriveFile;
    try {
      if (!cp && file.size <= SMALL_MAX) {
        const fh = await open(file.localPath, 'r');
        try {
          const data = Buffer.alloc(file.size);
          await fh.read(data, 0, file.size, 0);
          stored = await this.client.uploadSmall(parentId, name, data, undefined, ctx.signal);
        } finally {
          await fh.close();
        }
        this.ledger?.add(this.account, file.size);
        ctx.onProgress(file.size);
      } else {
        stored = await this.resumable(file, parentId, name, cp, ctx);
      }
    } catch (err) {
      throw this.explain(err, file.size);
    }
    return this.result(await this.confirmed(stored, file, ctx.signal));
  }

  private result(f: DriveFile): SendResult {
    return { remoteId: f.id, remoteHashes: { ...(f.sha256Checksum ? { sha256: f.sha256Checksum.toLowerCase() } : {}), ...(f.md5Checksum ? { md5: f.md5Checksum.toLowerCase() } : {}) } };
  }

  /** Waits briefly for Drive to report the checksum, then compares it. */
  private async confirmed(stored: DriveFile, file: SendFile, signal: AbortSignal): Promise<DriveFile> {
    let f = stored;
    const deadline = Date.now() + (this.client.opts.checksumWaitMs ?? 30_000);
    for (let delay = 250; !f.sha256Checksum && !f.md5Checksum; delay = Math.min(delay * 2, 5000)) {
      if (Date.now() > deadline) throw new Error(`Google Drive hasn't reported a checksum for ${stored.name}, so it can't be verified yet. Retry in a minute.`);
      await wait(delay, signal);
      f = await this.client.file(stored.id, FILE_FIELDS, signal);
    }
    const bad = this.mismatch(f, file);
    if (bad) throw new Error(`Google Drive's ${bad} for ${stored.name} doesn't match the source`);
    return f;
  }

  private async resumable(file: SendFile, parentId: string, name: string, cp: Checkpoint | undefined, ctx: SendContext): Promise<DriveFile> {
    const chunk = this.client.opts.chunkBytes ?? 64 * 1024 * 1024;
    if (chunk % GDRIVE_CHUNK_UNIT) throw new Error('chunkBytes must be a multiple of 256 KiB');
    let offset = 0;
    if (cp) {
      try {
        const s = await this.client.putChunk(cp.uri, null, 0, file.size, ctx.signal);
        if (s.file) return s.file;
        offset = s.next;
      } catch (err) {
        if (!(err instanceof HttpError && (err.status === 404 || err.status === 410))) throw err;
        cp = undefined;
      }
    }
    if (!cp) {
      cp = { uri: await this.client.startUpload(parentId, name, file.size, ctx.signal), startedAt: Date.now() };
      await ctx.saveCheckpoint(cp);
    }
    const session = cp;
    ctx.onProgress(offset);

    const fh = await open(file.localPath, 'r');
    try {
      let failures = 0;
      for (;;) {
        ctx.signal.throwIfAborted();
        const len = Math.min(chunk, file.size - offset);
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, offset);
        if (bytesRead !== len) throw new Error(`Short read of ${file.localPath}`);
        let r: { file: DriveFile | null; next: number };
        try {
          r = await this.client.putChunk(session.uri, buf, offset, file.size, ctx.signal);
          failures = 0;
        } catch (err) {
          if (ctx.signal.aborted) throw err;
          // A 4xx other than a rate limit will not get better by asking again.
          if (err instanceof HttpError && err.status < 500 && err.status !== 429 && !RATE_REASONS.includes(reasonOf(err.body) ?? '')) throw err;
          if (++failures > (this.client.opts.retries ?? 4)) throw err;
          await wait((this.client.opts.retryDelayMs ?? 1000) * 2 ** (failures - 1), ctx.signal);
          r = await this.client.putChunk(session.uri, null, 0, file.size, ctx.signal);
        }
        if (r.next > offset) this.ledger?.add(this.account, r.next - offset);
        offset = r.next;
        ctx.onProgress(offset);
        if (r.file) return r.file;
      }
    } finally {
      await fh.close();
    }
  }

  /** Turns Google's refusal at the daily allowance into a plain message. */
  private explain(err: unknown, size: number): unknown {
    if (!(err instanceof HttpError) || err.status !== 403) return err;
    const reason = reasonOf(err.body) ?? '';
    const used = this.ledger?.used(this.account) ?? 0;
    if (/uploadLimitExceeded|quotaExceeded|dailyLimit/i.test(reason) || (RATE_REASONS.includes(reason) && used + size > GDRIVE_DAILY_BYTES * 0.8)) {
      // Google says the allowance is spent, so what this app has sent is the most that is in it right now: room
      // comes back as the oldest of those uploads turn a day old.
      const at = used ? this.ledger!.roomAt(this.account, size, Math.min(used, GDRIVE_DAILY_BYTES)) : null;
      return new QuotaError(
        `Google has stopped taking uploads from this account for now: it allows 750 GB a day${used ? `, and this app has sent ${formatBytes(used)} in the last 24 hours` : ''}. ${at ? `Resume after ${at.toTimeString().slice(0, 5)}` : 'Resume later'}, or send with another Google account.`
      );
    }
    if (reason === 'storageQuotaExceeded' || reason === 'teamDriveFileLimitExceeded') return new Error(`The ${this.driveId ? 'shared drive' : 'Google Drive'} is full (${reason}). Ask its owner to free space.`);
    return err;
  }

  async writeFile(relPath: string, data: string | Uint8Array): Promise<void> {
    const [folder, name] = this.split(relPath);
    const parentId = await this.folderFor(folder);
    const bytes = typeof data === 'string' ? Buffer.from(data) : data;
    const existing = (await this.client.children(this.driveId, parentId, { name })).find((f) => f.mimeType !== FOLDER);
    await this.client.uploadSmall(parentId, name, bytes, existing?.id);
    this.ledger?.add(this.account, bytes.length);
  }

  async shareLink(relFolder: string): Promise<string | null> {
    return `https://drive.google.com/drive/folders/${await this.folderFor(relFolder)}`;
  }
}
