import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GoogleDriveClient,
  GoogleDriveDestination,
  JobStore,
  MemorySecretStore,
  QuotaError,
  TokenSource,
  TransferRunner,
  UploadLedger,
  buildAuthorizeUrl,
  describeFolder,
  destinationWarnings,
  gdrivePreset,
  googleProjectNumber,
  googleOAuth,
  jobFromRecordings,
  scanVolume,
  type SendContext
} from '../src/index.js';
import { FakeDrive } from './fake-drive.js';

const CHUNK = 1024 * 1024;
let g: FakeDrive;
let dir: string;
let ledger: UploadLedger;
let dest: GoogleDriveDestination;

beforeEach(async () => {
  g = new FakeDrive();
  await g.start();
  dir = await mkdtemp(join(tmpdir(), 'dit-gdrive-'));
  const oauth = { ...googleOAuth('cid'), tokenUrl: `${g.base}/token` };
  const tokens = new TokenSource(oauth, new MemorySecretStore(), 'google:ops@example.com');
  // Expired, so the first call refreshes. Google keeps the refresh token the same.
  await tokens.save({ accessToken: 'stale', refreshToken: 'grt', expiresAt: Date.now() - 1 });
  const client = new GoogleDriveClient(tokens, { api: `${g.base}/drive/v3`, upload: `${g.base}/upload/drive/v3`, retryDelayMs: 1, chunkBytes: CHUNK, checksumWaitMs: 5000 });
  ledger = new UploadLedger(join(dir, 'ledger.json'));
  dest = new GoogleDriveDestination(gdrivePreset('gd', 'Client Drive', 'D1', 'F1', 'Show Deliveries', 'google:ops@example.com'), client, ledger);
});

afterEach(async () => {
  await g.stop();
});

function ctx(over: Partial<SendContext> = {}): SendContext & { saved: unknown[] } {
  const saved: unknown[] = [];
  return { signal: new AbortController().signal, checkpoint: undefined, saveCheckpoint: async (c) => void saved.push(c), onProgress: () => {}, saved, ...over };
}

async function file(size: number) {
  const data = randomBytes(size);
  const p = join(dir, `f${size}-${Math.random()}.bin`);
  await writeFile(p, data);
  return {
    localPath: p,
    size,
    data,
    hashes: { sha256: createHash('sha256').update(data).digest('hex'), md5: createHash('md5').update(data).digest('hex') }
  };
}

describe('Google Shared Drive', () => {
  it('asks for offline access so the sign-in lasts', () => {
    const r = buildAuthorizeUrl(googleOAuth('cid'), 'http://127.0.0.1:5555/cb');
    const u = new URL(r.url);
    expect(u.searchParams.get('access_type')).toBe('offline');
    expect(u.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/drive.file');
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(r.verifier).toBeTruthy();
  });

  it("doesn't split by default, since Drive takes files up to 5 TB", () => {
    const p = gdrivePreset('g', 'G', 'D1', null, 'Drive', 'k');
    expect(p.modifications.split).toBe(false);
    expect(p.config.folderId).toBe('D1');
  });

  it('checks the folder can be added to', async () => {
    await dest.prepare();
    g.canAdd = false;
    await expect(dest.prepare()).rejects.toThrow(/can't add files to "Show Deliveries"/);
  });

  it('asks for the folder to be chosen again when drive.file cannot reach it', async () => {
    g.hidden.add('F1');
    await expect(dest.prepare()).rejects.toThrow(/choose the folder again/);
  });

  it("prepares a shared drive's root and reads a picked folder's drive", async () => {
    const root = new GoogleDriveDestination(gdrivePreset('r', 'Root', 'D1', null, 'Client Shared Drive', 'k'), dest.client, null);
    await root.prepare();
    expect(await dest.client.folder('F1')).toMatchObject({ id: 'F1', name: 'Show Deliveries', driveId: 'D1' });
  });

  it('sends to a folder in My Drive, listing it without a shared drive', async () => {
    const mine = new GoogleDriveDestination(gdrivePreset('m', 'Mine', null, 'F1', 'Show Deliveries', 'k'), dest.client, null);
    expect(mine.driveId).toBeNull();
    await mine.prepare();
    const f = await file(1000);
    const res = await mine.send({ ...f, relPath: 'Day 1/a.mov' }, ctx());
    expect(res.remoteHashes.sha256).toBe(f.hashes.sha256);
    expect(g.pathOf(g.files()[0])).toBe('Day 1/a.mov');
  });

  it('reads the project number the picker needs from the client ID', () => {
    expect(googleProjectNumber('123456789012-abc.apps.googleusercontent.com')).toBe('123456789012');
    expect(googleProjectNumber('not-a-client-id')).toBeNull();
  });

  it('uploads a small file into new sub-folders and confirms its SHA-256', async () => {
    const f = await file(100_000);
    const res = await dest.send({ ...f, relPath: "Summit/Day 1's/a.mov" }, ctx());
    expect(res.remoteHashes.sha256).toBe(f.hashes.sha256);
    expect(g.pathOf(g.files()[0])).toBe("Summit/Day 1's/a.mov");
    // The folders are found again rather than made twice.
    await dest.send({ ...(await file(200)), relPath: "Summit/Day 1's/b.mov" }, ctx());
    expect([...g.nodes.values()].filter((n) => n.folder)).toHaveLength(3);
    expect(ledger.used('google:ops@example.com')).toBe(100_200);
  });

  it('sends a large file in 256 KiB-aligned chunks and recovers from errors, lost replies and partial chunks', async () => {
    const f = await file(CHUNK * 6 + 777);
    g.chunkFailures = [0, 503];
    g.partialAccepts = 1;
    // Lose the reply to the fourth chunk: Drive kept it, so the upload must ask, not resend.
    g.loseReplyOnPut = 4;
    const c = ctx();
    const res = await dest.send({ ...f, relPath: 'big.mov' }, c);
    expect(res.remoteHashes.sha256).toBe(f.hashes.sha256);
    expect(g.files()[0].data!.equals(f.data)).toBe(true);
    expect(g.statusQueries).toBeGreaterThanOrEqual(1);
    expect((c.saved[0] as { uri: string }).uri).toContain('upload_id=');
    expect(ledger.used('google:ops@example.com')).toBe(f.size);
  });

  it('resumes from its checkpoint, sending only what Drive does not have', async () => {
    const f = await file(CHUNK * 6);
    const ac = new AbortController();
    const c1 = ctx({ signal: ac.signal });
    c1.onProgress = (b) => {
      if (b >= CHUNK * 2) ac.abort(new Error('paused'));
    };
    await expect(dest.send({ ...f, relPath: 'resume.mov' }, c1)).rejects.toThrow();
    const before = g.chunkPuts;
    const res = await dest.send({ ...f, relPath: 'resume.mov' }, ctx({ checkpoint: c1.saved[0] }));
    expect(res.remoteHashes.sha256).toBe(f.hashes.sha256);
    expect(g.chunkPuts - before).toBe(4);
    expect(g.files()).toHaveLength(1);
  });

  it('starts again when Drive has forgotten the session', async () => {
    const f = await file(CHUNK * 2);
    const res = await dest.send({ ...f, relPath: 'old.mov' }, ctx({ checkpoint: { uri: `${g.base}/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&upload_id=gone`, startedAt: Date.now() } }));
    expect(res.remoteHashes.sha256).toBe(f.hashes.sha256);
  });

  it('waits for a checksum that lags, and falls back to MD5 when there is no SHA-256', async () => {
    g.checksumLag = 2;
    g.noSha256 = true;
    const f = await file(CHUNK * 2 + 5);
    const res = await dest.send({ ...f, relPath: 'lag.mov' }, ctx());
    expect(res.remoteHashes.md5).toBe(f.hashes.md5);
    expect(res.remoteHashes.sha256).toBeUndefined();
  });

  it('refuses a file whose stored checksum does not match', async () => {
    const f = await file(5000);
    await expect(dest.send({ ...f, hashes: { ...f.hashes, sha256: 'ab'.repeat(32) }, relPath: 'bad.mov' }, ctx())).rejects.toThrow(/SHA-256 .* doesn't match the source/);
  });

  it('accepts a matching file already there and refuses a different one', async () => {
    const f = await file(5000);
    await dest.send({ ...f, relPath: 'same.mov' }, ctx());
    await dest.send({ ...f, relPath: 'same.mov' }, ctx());
    expect(g.files()).toHaveLength(1);
    await expect(dest.send({ ...(await file(6000)), relPath: 'same.mov' }, ctx())).rejects.toThrow(/different file named "same.mov"/);
  });

  it('retries through rate limits', async () => {
    g.rateLimits = 2;
    const f = await file(CHUNK + 1);
    expect((await dest.send({ ...f, relPath: 'r.mov' }, ctx())).remoteHashes.sha256).toBe(f.hashes.sha256);
  });

  it('explains when the daily 750 GB allowance is used up', async () => {
    ledger.add('google:ops@example.com', 745e9);
    g.refuseUploads = true;
    const f = await file(CHUNK * 6);
    const err = await dest.send({ ...f, relPath: 'q.mov' }, ctx()).catch((e) => e);
    expect(err).toBeInstanceOf(QuotaError);
    expect(err.message).toMatch(/750 GB a day.*745 GB in the last 24 hours.*Resume after \d\d:\d\d/);
  });

  it('warns before a transfer that would go over the allowance', async () => {
    expect(await dest.warnings(10e9)).toEqual([]);
    ledger.add('google:ops@example.com', 700e9);
    const [w] = await dest.warnings(100e9);
    expect(w).toMatch(/Client Drive: Google takes 750 GB a day.*700 GB.*100 GB/);
    const job = { items: [{ size: 100e9 }] } as Parameters<typeof destinationWarnings>[0];
    expect(await destinationWarnings(job, [dest])).toHaveLength(1);
  });

  it('replaces small text files written twice', async () => {
    await dest.writeFile('d/MANIFEST.json', '{"a":1}');
    await dest.writeFile('d/MANIFEST.json', '{"a":2}');
    expect(g.files()).toHaveLength(1);
    expect(g.files()[0].data!.toString()).toBe('{"a":2}');
  });

  it('runs a whole job through the transfer runner', async () => {
    const drive = join(dir, 'drive');
    await import('node:fs/promises').then((fs) => fs.mkdir(drive, { recursive: true }));
    await writeFile(join(drive, 'A001.mov'), randomBytes(CHUNK * 3 + 99));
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
    for (const it of done.items) expect(it.deliveries.gd.status).toBe('verified');
    const names = g.files().map((f) => g.pathOf(f));
    expect(names.filter((n) => n.endsWith('.mov'))).toHaveLength(2);
    expect(names.some((n) => /MANIFEST_.*\.json$/.test(n))).toBe(true);
    await ledger.flush();
    expect(Object.keys(JSON.parse(await readFile(join(dir, 'ledger.json'), 'utf8')))).toEqual(['google:ops@example.com']);
  });
});

describe('UploadLedger', () => {
  it('forgets uploads older than a day and says when there is room again', () => {
    const l = new UploadLedger(null);
    const t0 = Date.UTC(2026, 10, 27, 12, 0);
    l.add('a', 500e9, t0);
    l.add('a', 200e9, t0 + 3600e3);
    expect(l.used('a', t0 + 2 * 3600e3)).toBe(700e9);
    expect(l.roomAt('a', 40e9, 750e9, t0 + 2 * 3600e3)).toBeNull();
    // 100 GB more only fits once the first 500 GB is a day old.
    expect(l.roomAt('a', 100e9, 750e9, t0 + 2 * 3600e3)!.getTime()).toBe(t0 + 60e3 + 864e5);
    expect(l.used('a', t0 + 864e5 + 120e3)).toBe(200e9);
    expect(l.used('b')).toBe(0);
  });
});
