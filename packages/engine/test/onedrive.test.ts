import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GraphClient,
  JobStore,
  MemorySecretStore,
  MultiHasher,
  ONEDRIVE_FRAGMENT_UNIT,
  OneDriveDestination,
  TokenSource,
  TransferRunner,
  buildAuthorizeUrl,
  describeFolder,
  effectivePartBytes,
  jobFromRecordings,
  microsoftOAuth,
  nextOffset,
  onedrivePreset,
  scanVolume,
  type SendContext
} from '../src/index.js';
import { FakeGraph } from './fake-graph.js';

const FRAG = ONEDRIVE_FRAGMENT_UNIT * 4;
let ms: FakeGraph;
let dir: string;
let dest: OneDriveDestination;

beforeEach(async () => {
  ms = new FakeGraph();
  await ms.start();
  dir = await mkdtemp(join(tmpdir(), 'dit-onedrive-'));
  const oauth = { ...microsoftOAuth('cid'), tokenUrl: `${ms.base}/token` };
  const tokens = new TokenSource(oauth, new MemorySecretStore(), 'ms:ops@contoso.com');
  await tokens.save({ accessToken: 'stale', refreshToken: 'mrt', expiresAt: Date.now() - 1 });
  const client = new GraphClient(tokens, { api: `${ms.base}/v1.0`, retryDelayMs: 1, fragmentBytes: FRAG, hashWaitMs: 5000 });
  dest = new OneDriveDestination(onedrivePreset('sp', 'Client SharePoint', 'D1', 'F1', 'Deliveries', 'ms:ops@contoso.com'), client);
});

afterEach(async () => {
  await ms.stop();
});

function ctx(over: Partial<SendContext> = {}): SendContext & { saved: unknown[] } {
  const saved: unknown[] = [];
  return { signal: new AbortController().signal, checkpoint: undefined, saveCheckpoint: async (c) => void saved.push(c), onProgress: () => {}, saved, ...over };
}

async function file(size: number) {
  const data = randomBytes(size);
  const p = join(dir, `f${size}-${Math.random()}.bin`);
  await writeFile(p, data);
  const h = new MultiHasher(['quickxor']);
  h.update(data);
  return { localPath: p, size, data, hashes: h.digest() };
}

describe('OneDrive and SharePoint', () => {
  it('asks for offline access with PKCE', () => {
    const u = new URL(buildAuthorizeUrl(microsoftOAuth('cid', 'contoso.onmicrosoft.com'), 'http://localhost:5555/cb').url);
    expect(u.pathname).toBe('/contoso.onmicrosoft.com/oauth2/v2.0/authorize');
    expect(u.searchParams.get('scope')).toContain('offline_access');
    expect(u.searchParams.get('code_challenge')).toBeTruthy();
  });

  it('signs personal accounts in through consumers, without asking for SharePoint', () => {
    const u = new URL(buildAuthorizeUrl(microsoftOAuth('cid', 'contoso.onmicrosoft.com', true), 'http://localhost:5555/cb').url);
    expect(u.pathname).toBe('/consumers/oauth2/v2.0/authorize');
    expect(u.searchParams.get('scope')).toBe('offline_access User.Read Files.ReadWrite.All');
  });

  it('splits only recordings near the 250 GB limit', () => {
    const p = onedrivePreset('o', 'O', 'D', 'F', 'Folder', 'k');
    expect(effectivePartBytes(p)).toBe(237.5e9);
  });

  it('reads the next offset Graph asks for', () => {
    expect(nextOffset(['26214400-'])).toBe(26214400);
    expect(nextOffset(['0-999', '2000-'])).toBe(0);
    expect(nextOffset([])).toBeNull();
  });

  it('checks the folder and the free space', async () => {
    await dest.prepare(1e9);
    ms.remaining = 5e8;
    await expect(dest.prepare(1e9)).rejects.toThrow(/has 500 MB free and this transfer needs 1.0 GB/);
  });

  it('uploads a small file into new sub-folders and confirms its QuickXorHash', async () => {
    const f = await file(100_000);
    const res = await dest.send({ ...f, relPath: 'Summit/Day #1/a.mov' }, ctx());
    expect(res.remoteHashes.quickxor).toBe(f.hashes.quickxor);
    expect(ms.pathOf(ms.files()[0])).toBe('Summit/Day #1/a.mov');
  });

  it('sends a large file in 320 KiB-aligned fragments without the token, through errors and a lost reply', async () => {
    const f = await file(FRAG * 4 + 12345 + 4 * 1024 * 1024);
    ms.fragmentFailures = [0, 503];
    ms.loseReplyOnPut = 4;
    const c = ctx();
    const res = await dest.send({ ...f, relPath: 'big.mov' }, c);
    expect(res.remoteHashes.quickxor).toBe(f.hashes.quickxor);
    expect(ms.files()[0].data!.equals(f.data)).toBe(true);
    expect(ms.statusQueries).toBeGreaterThanOrEqual(2);
    expect((c.saved[0] as { uploadUrl: string }).uploadUrl).toContain('/up/');
  });

  it('copes with losing the reply to the last fragment', async () => {
    const f = await file(FRAG * 4 + 10);
    ms.loseReplyOnPut = 5;
    expect((await dest.send({ ...f, relPath: 'last.mov' }, ctx())).remoteHashes.quickxor).toBe(f.hashes.quickxor);
  });

  it('resumes from its checkpoint, sending only what the session still wants', async () => {
    const f = await file(FRAG * 6);
    const ac = new AbortController();
    const c1 = ctx({ signal: ac.signal });
    c1.onProgress = (b) => {
      if (b >= FRAG * 2) ac.abort(new Error('paused'));
    };
    await expect(dest.send({ ...f, relPath: 'resume.mov' }, c1)).rejects.toThrow();
    const before = ms.fragmentPuts;
    const res = await dest.send({ ...f, relPath: 'resume.mov' }, ctx({ checkpoint: c1.saved[0] }));
    expect(res.remoteHashes.quickxor).toBe(f.hashes.quickxor);
    expect(ms.fragmentPuts - before).toBe(4);
  });

  it('starts a new session when the old one has expired', async () => {
    const f = await file(FRAG * 2);
    const res = await dest.send({ ...f, relPath: 'old.mov' }, ctx({ checkpoint: { uploadUrl: `${ms.base}/up/gone`, expiresAt: new Date(Date.now() + 864e5).toISOString() } }));
    expect(res.remoteHashes.quickxor).toBe(f.hashes.quickxor);
  });

  it('waits for a hash that lags behind the upload', async () => {
    ms.hashLag = 2;
    const f = await file(FRAG * 2 + 1 + 4 * 1024 * 1024);
    expect((await dest.send({ ...f, relPath: 'lag.mov' }, ctx())).remoteHashes.quickxor).toBe(f.hashes.quickxor);
  });

  it('refuses a stored file whose hash does not match', async () => {
    const f = await file(5000);
    await expect(dest.send({ ...f, hashes: { ...f.hashes, quickxor: 'AAAAAAAAAAAAAAAAAAAAAAAAAAA=' }, relPath: 'bad.mov' }, ctx())).rejects.toThrow(/QuickXorHash .* doesn't match/);
  });

  it('accepts a matching file already there and refuses a different one', async () => {
    const f = await file(5000);
    await dest.send({ ...f, relPath: 'same.mov' }, ctx());
    await dest.send({ ...f, relPath: 'same.mov' }, ctx());
    expect(ms.files()).toHaveLength(1);
    await expect(dest.send({ ...(await file(6000)), relPath: 'same.mov' }, ctx())).rejects.toThrow(/different file named "same.mov"/);
  });

  it('replaces small text files written twice and links to the folder', async () => {
    await dest.writeFile('d/MANIFEST.json', '{"a":1}');
    await dest.writeFile('d/MANIFEST.json', '{"a":2}');
    expect(ms.files()).toHaveLength(1);
    expect(ms.files()[0].data!.toString()).toBe('{"a":2}');
    expect(await dest.shareLink('d')).toMatch(/^https:\/\/contoso\.sharepoint\.com\/item\//);
  });

  it('runs a whole job through the transfer runner', async () => {
    const drive = join(dir, 'drive');
    await mkdir(drive, { recursive: true });
    await writeFile(join(drive, 'A001.mov'), randomBytes(FRAG * 3 + 99 + 4 * 1024 * 1024));
    await writeFile(join(drive, 'A002.mov'), randomBytes(4000));
    const recs = await scanVolume(await describeFolder(drive, 'drive', null, true));
    const store = new JobStore(join(dir, 'jobs'));
    await store.load();
    const r = new TransferRunner(store, { stagingDir: join(dir, 'staging'), retryDelayMs: 1 });
    r.setDestination(dest);
    const job = await store.create(jobFromRecordings({ recordings: recs, destinations: [dest], show: 'Summit' }));
    r.start();
    const done = await r.waitFor(job.id);
    await r.stop();
    expect(done.error).toBeUndefined();
    for (const it of done.items) {
      expect(it.deliveries.sp.status).toBe('verified');
      expect(it.sourceHashes?.quickxor).toBeTruthy();
    }
    const names = ms.files().map((f) => ms.pathOf(f));
    expect(names.filter((n) => n.endsWith('.mov'))).toHaveLength(2);
    expect(names.some((n) => /MANIFEST_.*\.json$/.test(n))).toBe(true);
  });
});
