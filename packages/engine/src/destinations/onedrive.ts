// OneDrive and SharePoint, through Microsoft Graph. Both are a "drive" to Graph: a person's OneDrive, or a document
// library on a SharePoint site, so one driver serves both. Large files go through an upload session: fragments sent
// in order, each a whole multiple of 320 KiB and under 60 MiB. After any failure the session is asked which ranges
// it still wants, and the session address is checkpointed so a restart carries on. Once the file is in, the
// QuickXorHash Microsoft stores for it is compared with the one taken from the source read.
//
// OneDrive and SharePoint take files up to 250 GB, so presets split at a little under that.

import { open } from 'node:fs/promises';
import { authedFetch, HttpError, json, wait, type HttpOptions, type OAuthProvider, type TokenSource } from '../auth.js';
import { formatBytes } from '../fsutil.js';
import type { HashAlgo } from '../hash.js';
import { DEFAULT_MODIFICATIONS, type DestinationDriver, type DestinationPreset, type SendContext, type SendFile, type SendResult } from './types.js';

export const GRAPH_API = 'https://graph.microsoft.com/v1.0';
/** OneDrive and SharePoint's largest file, 250 GB (taken as decimal, the smaller reading). */
export const ONEDRIVE_MAX_FILE = 250e9;
/** Upload fragments must be whole multiples of this, except the last. */
export const ONEDRIVE_FRAGMENT_UNIT = 320 * 1024;
/** Graph refuses fragments of 60 MiB or more. */
export const ONEDRIVE_FRAGMENT_MAX = 60 * 1024 * 1024;
/** Files up to this go in one request. */
const SMALL_MAX = 4 * 1024 * 1024;

/**
 * Microsoft sign-in for work and school accounts. `tenant` is the organisation's directory, or "organizations" to
 * let the operator pick at sign-in. The app is a public client, so there is no secret, only PKCE.
 */
export function microsoftOAuth(clientId: string, tenant = 'organizations'): OAuthProvider {
  return {
    name: 'Microsoft',
    authorizeUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
    tokenUrl: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
    clientId,
    // offline_access is what gives a refresh token. Sites.ReadWrite.All reaches SharePoint libraries the user can edit.
    scopes: ['offline_access', 'User.Read', 'Files.ReadWrite.All', 'Sites.ReadWrite.All'],
    pkce: true
  };
}

export function onedrivePreset(id: string, name: string, driveId: string, folderId: string, folderName: string, accountKey: string): DestinationPreset {
  return {
    id,
    name,
    kind: 'onedrive',
    config: { driveId, folderId, folderName, accountKey },
    capBytes: ONEDRIVE_MAX_FILE,
    partBytes: null,
    modifications: { ...DEFAULT_MODIFICATIONS, split: true }
  };
}

export interface DriveItem {
  id: string;
  name: string;
  size?: number;
  webUrl?: string;
  folder?: { childCount?: number };
  file?: { hashes?: { quickXorHash?: string; sha1Hash?: string; sha256Hash?: string } };
}

export interface GraphDrive {
  id: string;
  name: string;
  driveType: 'personal' | 'business' | 'documentLibrary';
  webUrl?: string;
  quota?: { remaining?: number; total?: number; state?: string };
}

interface UploadSession {
  uploadUrl: string;
  expirationDateTime: string;
  nextExpectedRanges?: string[];
}

interface Checkpoint {
  uploadUrl: string;
  expiresAt: string;
}

export interface GraphOptions extends HttpOptions {
  api?: string;
  /** Bytes per fragment, a multiple of 320 KiB under 60 MiB. About 50 MiB by default. */
  fragmentBytes?: number;
  /** How long to wait for Microsoft to report a new file's hash, which can lag on SharePoint. */
  hashWaitMs?: number;
}

/** Encodes a drive-relative name for Graph's path addressing (items/{id}:/name:). */
function seg(name: string): string {
  return encodeURIComponent(name).replace(/'/g, '%27');
}

/** The first offset in a nextExpectedRanges list such as ["26214400-"] or ["0-999", "2000-"]. */
export function nextOffset(ranges: string[] | undefined): number | null {
  if (!ranges?.length) return null;
  return Math.min(...ranges.map((r) => Number(r.split('-')[0])));
}

export class GraphClient {
  readonly api: string;

  constructor(
    readonly tokens: TokenSource,
    readonly opts: GraphOptions = {}
  ) {
    this.api = opts.api ?? GRAPH_API;
  }

  fetch(url: string, init: RequestInit & { signal?: AbortSignal } = {}): Promise<Response> {
    return authedFetch(this.tokens, url, init, this.opts);
  }

  async me(): Promise<{ displayName: string; userPrincipalName: string }> {
    return json(await this.fetch(`${this.api}/me?$select=displayName,userPrincipalName`), 'Reading the Microsoft account');
  }

  /** The signed-in person's own OneDrive. */
  async myDrive(): Promise<GraphDrive> {
    return json(await this.fetch(`${this.api}/me/drive`), 'Opening your OneDrive');
  }

  /** SharePoint sites matching a search, for the destination picker. */
  async searchSites(text: string): Promise<{ id: string; displayName: string; webUrl: string }[]> {
    const r: { value: { id: string; displayName: string; webUrl: string }[] } = await json(await this.fetch(`${this.api}/sites?search=${encodeURIComponent(text)}`), 'Searching SharePoint sites');
    return r.value;
  }

  /** The document libraries on a SharePoint site. */
  async siteDrives(siteId: string): Promise<GraphDrive[]> {
    const r: { value: GraphDrive[] } = await json(await this.fetch(`${this.api}/sites/${siteId}/drives`), 'Listing the SharePoint libraries');
    return r.value;
  }

  async drive(driveId: string): Promise<GraphDrive> {
    return json(await this.fetch(`${this.api}/drives/${driveId}`), 'Opening the OneDrive or SharePoint library');
  }

  async item(driveId: string, itemId: string, signal?: AbortSignal): Promise<DriveItem> {
    return json(await this.fetch(`${this.api}/drives/${driveId}/items/${itemId}`, { signal }), 'Reading an item on OneDrive');
  }

  /** The item with this name in a folder, or null. */
  async child(driveId: string, parentId: string, name: string, signal?: AbortSignal): Promise<DriveItem | null> {
    const res = await this.fetch(`${this.api}/drives/${driveId}/items/${parentId}:/${seg(name)}`, { signal });
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    return json(res, `Looking for ${name} on OneDrive`);
  }

  /** Sub-folders of a folder, for the folder picker. */
  async folders(driveId: string, parentId: string): Promise<DriveItem[]> {
    const out: DriveItem[] = [];
    let url: string | undefined = `${this.api}/drives/${driveId}/items/${parentId}/children?$top=200&$select=id,name,folder,webUrl`;
    while (url) {
      const page: { value: DriveItem[]; '@odata.nextLink'?: string } = await json(await this.fetch(url), 'Listing a OneDrive folder');
      out.push(...page.value.filter((v) => v.folder));
      url = page['@odata.nextLink'];
    }
    return out;
  }

  async ensureFolder(driveId: string, parentId: string, name: string, signal?: AbortSignal): Promise<string> {
    const found = await this.child(driveId, parentId, name, signal);
    if (found?.folder) return found.id;
    if (found) throw new Error(`"${name}" on OneDrive is a file, not a folder`);
    const res = await this.fetch(`${this.api}/drives/${driveId}/items/${parentId}/children`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
      signal
    });
    if (res.status === 409) {
      await res.body?.cancel();
      const again = await this.child(driveId, parentId, name, signal);
      if (again?.folder) return again.id;
    }
    return (await json<DriveItem>(res, `Making the folder ${name} on OneDrive`)).id;
  }

  /** One-request upload, replacing a file of the same name. */
  async uploadSmall(driveId: string, parentId: string, name: string, data: Uint8Array, signal?: AbortSignal): Promise<DriveItem> {
    const res = await this.fetch(`${this.api}/drives/${driveId}/items/${parentId}:/${seg(name)}:/content`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: data as unknown as BodyInit,
      signal
    });
    return json(res, `Uploading ${name} to OneDrive`);
  }

  async createSession(driveId: string, parentId: string, name: string, signal?: AbortSignal): Promise<UploadSession> {
    const res = await this.fetch(`${this.api}/drives/${driveId}/items/${parentId}:/${seg(name)}:/createUploadSession`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // Fail rather than replace: the check for an existing file has already run, so a clash here is a real one.
      body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'fail', name } }),
      signal
    });
    return json(res, `Starting the OneDrive upload of ${name}`);
  }

  /**
   * Upload URLs are pre-authorised and must be called without the sign-in token, so these calls use plain fetch.
   * Errors are left to the caller, which asks the session where it got to before trying again.
   */
  private raw(url: string, init: RequestInit & { signal?: AbortSignal }): Promise<Response> {
    return (this.opts.fetchFn ?? fetch)(url, init);
  }

  async sessionStatus(uploadUrl: string, signal?: AbortSignal): Promise<{ next: number | null }> {
    const s = await json<UploadSession>(await this.raw(uploadUrl, { signal }), 'Checking the OneDrive upload');
    return { next: nextOffset(s.nextExpectedRanges) };
  }

  /** Sends one fragment. Returns the finished item, or the offset the session wants next. */
  async putFragment(uploadUrl: string, data: Buffer, offset: number, total: number, signal?: AbortSignal): Promise<{ item: DriveItem | null; next: number }> {
    const res = await this.raw(uploadUrl, {
      method: 'PUT',
      headers: { 'content-length': String(data.length), 'content-range': `bytes ${offset}-${offset + data.length - 1}/${total}` },
      body: data as unknown as BodyInit,
      signal
    });
    if (res.status === 202) {
      const s = await json<UploadSession>(res, 'Uploading to OneDrive');
      return { item: null, next: nextOffset(s.nextExpectedRanges) ?? offset + data.length };
    }
    return { item: await json<DriveItem>(res, 'Uploading to OneDrive'), next: total };
  }

  async cancelSession(uploadUrl: string): Promise<void> {
    await this.raw(uploadUrl, { method: 'DELETE' }).then((r) => r.body?.cancel()).catch(() => {});
  }
}

export class OneDriveDestination implements DestinationDriver {
  private readonly folders = new Map<string, string>();

  constructor(
    readonly preset: DestinationPreset,
    readonly client: GraphClient
  ) {
    if (preset.kind !== 'onedrive' || typeof preset.config.driveId !== 'string' || typeof preset.config.folderId !== 'string') {
      throw new Error('A OneDrive or SharePoint destination needs config.driveId and config.folderId');
    }
  }

  get driveId(): string {
    return this.preset.config.driveId as string;
  }

  get rootId(): string {
    return this.preset.config.folderId as string;
  }

  nativeHashes(): HashAlgo[] {
    return ['quickxor'];
  }

  localRoot(): null {
    return null;
  }

  async prepare(totalBytes: number): Promise<void> {
    const name = this.preset.config.folderName ?? this.rootId;
    const missing = (err: unknown) => {
      if (err instanceof HttpError && (err.status === 404 || err.status === 403)) throw new Error(`Can't open "${name}" on OneDrive or SharePoint. Check this account still has access to it.`);
      throw err;
    };
    const d = await this.client.drive(this.driveId).catch(missing);
    const f = await this.client.item(this.driveId, this.rootId).catch(missing);
    if (!f.folder) throw new Error(`"${name}" is not a folder`);
    const left = d.quota?.remaining;
    if (typeof left === 'number' && left < totalBytes) throw new Error(`"${d.name}" has ${formatBytes(left)} free and this transfer needs ${formatBytes(totalBytes)}. Ask its owner for more space.`);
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

  async send(file: SendFile, ctx: SendContext): Promise<SendResult> {
    const want = file.hashes.quickxor;
    if (!want) throw new Error('OneDrive needs the QuickXorHash from the source read');
    const [folder, name] = this.split(file.relPath);
    const parentId = await this.folderFor(folder, ctx.signal);
    let cp = ctx.checkpoint as Checkpoint | undefined;
    if (cp && new Date(cp.expiresAt).getTime() < Date.now() + 60_000) cp = undefined;

    if (!cp) {
      const existing = await this.client.child(this.driveId, parentId, name, ctx.signal);
      if (existing) {
        // A finished upload from an earlier run that was not recorded before the app stopped.
        if (existing.file?.hashes?.quickXorHash === want && existing.size === file.size) return { remoteId: existing.id, remoteHashes: { quickxor: want } };
        throw new Error(`A different ${existing.folder ? 'folder' : 'file'} named "${name}" is already in the OneDrive folder. Rename or remove it, then retry.`);
      }
    }

    let item: DriveItem;
    if (!cp && file.size <= SMALL_MAX) {
      const fh = await open(file.localPath, 'r');
      try {
        const data = Buffer.alloc(file.size);
        await fh.read(data, 0, file.size, 0);
        item = await this.client.uploadSmall(this.driveId, parentId, name, data, ctx.signal);
      } finally {
        await fh.close();
      }
      ctx.onProgress(file.size);
    } else {
      item = await this.session(file, parentId, name, cp, ctx);
    }

    const got = await this.storedHash(item, ctx.signal);
    if (got !== want) throw new Error(`OneDrive's QuickXorHash for ${name} (${got}) doesn't match the source (${want})`);
    return { remoteId: item.id, remoteHashes: { quickxor: got } };
  }

  /** SharePoint can take a moment to work out a large file's hash after the upload finishes. */
  private async storedHash(item: DriveItem, signal: AbortSignal): Promise<string> {
    let it = item;
    const deadline = Date.now() + (this.client.opts.hashWaitMs ?? 30_000);
    for (let delay = 250; !it.file?.hashes?.quickXorHash; delay = Math.min(delay * 2, 5000)) {
      if (Date.now() > deadline) throw new Error(`OneDrive hasn't reported a hash for ${item.name}, so it can't be verified yet. Retry in a minute.`);
      await wait(delay, signal);
      it = await this.client.item(this.driveId, item.id, signal);
    }
    return it.file!.hashes!.quickXorHash!;
  }

  private async session(file: SendFile, parentId: string, name: string, cp: Checkpoint | undefined, ctx: SendContext): Promise<DriveItem> {
    const frag = this.client.opts.fragmentBytes ?? 160 * ONEDRIVE_FRAGMENT_UNIT;
    if (frag % ONEDRIVE_FRAGMENT_UNIT || frag >= ONEDRIVE_FRAGMENT_MAX) throw new Error('fragmentBytes must be a multiple of 320 KiB under 60 MiB');
    let offset = 0;
    if (cp) {
      try {
        offset = (await this.client.sessionStatus(cp.uploadUrl, ctx.signal)).next ?? 0;
      } catch (err) {
        if (!(err instanceof HttpError && (err.status === 404 || err.status === 410))) throw err;
        cp = undefined;
      }
    }
    if (!cp) {
      const s = await this.client.createSession(this.driveId, parentId, name, ctx.signal);
      cp = { uploadUrl: s.uploadUrl, expiresAt: s.expirationDateTime };
      await ctx.saveCheckpoint(cp);
    }
    const session = cp;
    ctx.onProgress(offset);
    const retries = this.client.opts.retries ?? 4;

    const fh = await open(file.localPath, 'r');
    try {
      let failures = 0;
      for (;;) {
        ctx.signal.throwIfAborted();
        const len = Math.min(frag, file.size - offset);
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, offset);
        if (bytesRead !== len) throw new Error(`Short read of ${file.localPath}`);
        let r: { item: DriveItem | null; next: number };
        try {
          r = await this.client.putFragment(session.uploadUrl, buf, offset, file.size, ctx.signal);
          failures = 0;
        } catch (err) {
          if (ctx.signal.aborted) throw err;
          // 409 is a name clash at commit and 416 a range the session already has; asking again sorts out the
          // second. Other 4xx answers won't change.
          const status = err instanceof HttpError ? err.status : 0;
          if (status === 409) throw new Error(`Another upload put a file named "${name}" in the OneDrive folder first. Rename or remove it, then retry.`);
          if (status && status < 500 && status !== 429 && status !== 416) throw err;
          if (++failures > retries) throw err;
          await wait((this.client.opts.retryDelayMs ?? 1000) * 2 ** (failures - 1), ctx.signal);
          // A session that wants nothing more, or has gone, may have finished: the file then shows up under its name.
          const s = await this.client.sessionStatus(session.uploadUrl, ctx.signal).catch((e: unknown) => {
            if (e instanceof HttpError && (e.status === 404 || e.status === 410)) return { next: null };
            throw e;
          });
          if (s.next === null) {
            const done = await this.client.child(this.driveId, parentId, name, ctx.signal);
            if (done) return done;
            throw new Error(`The OneDrive upload session for ${name} ended before the file arrived. Retry to start it again.`);
          }
          r = { item: null, next: s.next ?? offset };
        }
        offset = r.next;
        ctx.onProgress(offset);
        if (r.item) return r.item;
      }
    } finally {
      await fh.close();
    }
  }

  async writeFile(relPath: string, data: string | Uint8Array): Promise<void> {
    const [folder, name] = this.split(relPath);
    const parentId = await this.folderFor(folder);
    await this.client.uploadSmall(this.driveId, parentId, name, typeof data === 'string' ? Buffer.from(data) : data);
  }

  async shareLink(relFolder: string): Promise<string | null> {
    return (await this.client.item(this.driveId, await this.folderFor(relFolder))).webUrl ?? null;
  }
}
