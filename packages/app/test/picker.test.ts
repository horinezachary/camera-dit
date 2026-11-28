import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemorySecretStore } from '@dit/engine';
import { AppCore } from '../src/core/app-core.js';
import { pickGoogleFolder } from '../src/core/picker.js';

/** Plays the picker page: reads what the app put in the fragment, then answers the loopback address. */
function page(answer: (frag: URLSearchParams) => Record<string, string> | null, seen: URLSearchParams[] = []) {
  return async (url: string) => {
    const frag = new URLSearchParams(new URL(url).hash.slice(1));
    seen.push(frag);
    const back = new URL(frag.get('return')!);
    const a = answer(frag);
    if (!a) return;
    for (const [k, v] of Object.entries(a)) back.searchParams.set(k, v);
    setTimeout(() => void fetch(back).catch(() => {}), 0);
  };
}

const REQ = { pageUrl: 'https://example.test/picker/', accessToken: 'tok', apiKey: 'key', appId: '123' };

describe("Google's folder picker", () => {
  it('passes the token, key and project in the fragment and returns the chosen folder', async () => {
    const seen: URLSearchParams[] = [];
    const picked = await pickGoogleFolder(REQ, page((f) => ({ state: f.get('state')!, id: 'F9', name: 'Show Deliveries' }), seen));
    expect(picked).toEqual({ id: 'F9', name: 'Show Deliveries' });
    expect(Object.fromEntries(seen[0])).toMatchObject({ token: 'tok', key: 'key', app: '123' });
    expect(new URL(seen[0].get('return')!).hostname).toBe('127.0.0.1');
  });

  it('returns null when the picker is closed without a folder', async () => {
    expect(await pickGoogleFolder(REQ, page((f) => ({ state: f.get('state')! })))).toBeNull();
  });

  it('ignores a reply for another request', async () => {
    const p = pickGoogleFolder(REQ, page(() => ({ state: 'wrong', id: 'X' })), { timeoutMs: 300 });
    await expect(p).rejects.toThrow(/timed out/);
  });

  it("reports the picker's own error", async () => {
    await expect(pickGoogleFolder(REQ, page((f) => ({ state: f.get('state')!, error: 'The API key is not allowed here.' })))).rejects.toThrow(/API key is not allowed/);
  });
});

describe('choosing a Google destination folder', () => {
  let drive: Server;
  let core: AppCore;
  const folders: Record<string, object> = {
    F9: { id: 'F9', name: 'Show Deliveries', driveId: 'D1', capabilities: { canAddChildren: true } },
    M1: { id: 'M1', name: 'My stuff', capabilities: { canAddChildren: true } }
  };

  beforeEach(async () => {
    drive = createServer((req, res) => {
      const id = /\/files\/(\w+)/.exec(req.url ?? '')?.[1] ?? '';
      const f = folders[id];
      res.writeHead(f ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(f ?? { error: { message: 'not found' } }));
    });
    await new Promise<void>((r) => drive.listen(0, '127.0.0.1', () => r()));
    const secrets = new MemorySecretStore();
    await secrets.set('token:gdrive:ops@example.com', JSON.stringify({ accessToken: 'live', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }));
    core = new AppCore({
      dataDir: join(await mkdtemp(join(tmpdir(), 'dit-picker-')), 'data'),
      secrets,
      openExternal: async () => {},
      watchVolumes: false,
      googlePickerUrl: 'https://example.test/picker/',
      clientOptions: { gdrive: { api: `http://127.0.0.1:${(drive.address() as AddressInfo).port}/drive/v3`, retryDelayMs: 1 } }
    });
    await core.init();
  });

  afterEach(async () => {
    await core.close();
    drive.close();
  });

  function answerWith(id: string, seen: URLSearchParams[] = []) {
    (core as unknown as { opts: { openExternal: unknown } }).opts.openExternal = page((f) => ({ state: f.get('state')!, id, name: id }), seen);
  }

  it('needs the API key and a client ID with a project number first', async () => {
    await core.saveSettings({ clients: { gdrive: { clientId: '123456-abc.apps.googleusercontent.com' } } });
    await expect(core.pickGoogleFolder('gdrive:ops@example.com')).rejects.toThrow(/API key in Settings/);
    await core.saveSettings({ clients: { gdrive: { clientId: 'oops', apiKey: 'k' } } });
    await expect(core.pickGoogleFolder('gdrive:ops@example.com')).rejects.toThrow(/doesn't look like one/);
  });

  it('turns the picked folder into a destination on its shared drive', async () => {
    await core.saveSettings({ clients: { gdrive: { clientId: '123456-abc.apps.googleusercontent.com', apiKey: 'browser-key' } } });
    const seen: URLSearchParams[] = [];
    answerWith('F9', seen);
    const entry = await core.pickGoogleFolder('gdrive:ops@example.com');
    expect(Object.fromEntries(seen[0])).toMatchObject({ token: 'live', key: 'browser-key', app: '123456' });
    expect(entry).toMatchObject({ name: 'Show Deliveries', selectable: true });
    expect(JSON.parse(entry!.ref)).toEqual({ d: 'D1', f: 'F9' });
    const p = await core.savePreset({ name: 'Client GD', kind: 'gdrive', ref: entry!.ref, accountKey: 'gdrive:ops@example.com', where: entry!.name, modifications: { split: false, renameTemplate: null, folderTemplate: '{date}', sidecars: { sha256: true, md5: false } } });
    expect(p.config).toMatchObject({ driveId: 'D1', folderId: 'F9' });
  });

  it('takes a folder in My Drive, which has no shared drive', async () => {
    await core.saveSettings({ clients: { gdrive: { clientId: '123456-abc.apps.googleusercontent.com', apiKey: 'k' } } });
    answerWith('M1');
    const entry = await core.pickGoogleFolder('gdrive:ops@example.com');
    expect(entry?.name).toBe('My Drive: My stuff');
    expect(JSON.parse(entry!.ref)).toEqual({ d: null, f: 'M1' });
    const p = await core.savePreset({ name: 'Mine', kind: 'gdrive', ref: entry!.ref, accountKey: 'gdrive:ops@example.com', where: entry!.name, modifications: { split: false, renameTemplate: null, folderTemplate: '{date}', sidecars: { sha256: true, md5: false } } });
    expect(p.config).toMatchObject({ driveId: null, folderId: 'M1' });
  });
});
