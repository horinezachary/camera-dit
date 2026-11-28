import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BoxClient,
  BoxDestination,
  FfmpegSplitter,
  JobStore,
  MemorySecretStore,
  TokenSource,
  TransferRunner,
  boxOAuth,
  boxPreset,
  buildAuthorizeUrl,
  describeFolder,
  jobFromRecordings,
  scanVolume,
  type SendContext
} from '../src/index.js';
import { FakeBox } from './fake-box.js';
import { makeClip } from './media.js';

let box: FakeBox;
let dir: string;
let dest: BoxDestination;

beforeEach(async () => {
  box = new FakeBox();
  await box.start();
  dir = await mkdtemp(join(tmpdir(), 'dit-box-'));
  const oauth = { ...boxOAuth('cid', 'secret'), tokenUrl: `${box.base}/oauth2/token` };
  const secrets = new MemorySecretStore();
  const tokens = new TokenSource(oauth, secrets, 'box:acct');
  // An expired token, so the first call has to refresh.
  await tokens.save({ accessToken: 'stale', refreshToken: 'rt-0', expiresAt: Date.now() - 1 });
  const client = new BoxClient(tokens, { api: `${box.base}/2.0`, upload: `${box.base}/upload`, retryDelayMs: 1 });
  dest = new BoxDestination(boxPreset('box', 'Client Box', '100', 'Client Show', 'box:acct'), client);
});

afterEach(async () => {
  await box.stop();
});

function ctx(over: Partial<SendContext> = {}): SendContext & { saved: unknown[] } {
  const saved: unknown[] = [];
  return {
    signal: new AbortController().signal,
    checkpoint: undefined,
    saveCheckpoint: async (c) => void saved.push(c),
    onProgress: () => {},
    saved,
    ...over
  };
}

async function file(size: number) {
  const data = randomBytes(size);
  const p = join(dir, `f${size}.bin`);
  await writeFile(p, data);
  return { localPath: p, size, data, hashes: { sha256: createHash('sha256').update(data).digest('hex'), sha1: createHash('sha1').update(data).digest('hex') } };
}

describe('Box', () => {
  it('builds a sign-in link', () => {
    const r = buildAuthorizeUrl(boxOAuth('cid', 's'), 'http://127.0.0.1:5555/callback');
    expect(r.url).toContain('https://account.box.com/api/oauth2/authorize?client_id=cid&response_type=code');
    expect(r.state).toHaveLength(32);
  });

  it('defaults a preset to splitting at 100 GB under a 150 GB cap', () => {
    const p = boxPreset('b', 'B', '1', 'F', 'k');
    expect([p.capBytes, p.partBytes, p.modifications.split]).toEqual([150e9, 100e9, true]);
  });

  it('uploads a small file in one request into new sub-folders and confirms its SHA-1', async () => {
    const f = await file(100_000);
    const res = await dest.send({ ...f, relPath: 'Summit/2026-11-27/a.mov' }, ctx());
    expect(res.remoteHashes.sha1).toBe(f.hashes.sha1);
    const stored = box.files()[0];
    expect(box.pathOf(stored)).toBe('Summit/2026-11-27/a.mov');
    expect(box.refreshCount).toBe(1);
  });

  it('uploads a large file in chunks, survives a server error, and commits after a 202', async () => {
    const f = await file(8 * 1024 * 1024 * 3 + 123);
    box.partFailures = [0, 503];
    const c = ctx();
    const res = await dest.send({ ...f, relPath: 'big.mov' }, c);
    expect(res.remoteHashes.sha1).toBe(f.hashes.sha1);
    expect(box.files()[0].data!.equals(f.data)).toBe(true);
    expect((c.saved[0] as { sessionId: string }).sessionId).toMatch(/^s/);
  });

  it('resumes a chunked upload from its checkpoint, sending only missing chunks', async () => {
    const f = await file(8 * 1024 * 1024 * 4);
    const ac = new AbortController();
    const c1 = ctx({ signal: ac.signal });
    let progress = 0;
    c1.onProgress = (b) => {
      progress = b;
      if (b >= 16 * 1024 * 1024) ac.abort(new Error('paused'));
    };
    await expect(dest.send({ ...f, relPath: 'resume.mov' }, c1)).rejects.toThrow();
    expect(progress).toBeGreaterThanOrEqual(16 * 1024 * 1024);
    // Chunks already on the wire when the upload stopped can still land; count from after they have.
    await box.idle();
    const before = box.partPuts;
    const sent = [...box.sessions.values()][0].parts.size;
    const c2 = ctx({ checkpoint: c1.saved[0] });
    const res = await dest.send({ ...f, relPath: 'resume.mov' }, c2);
    expect(res.remoteHashes.sha1).toBe(f.hashes.sha1);
    expect(box.partPuts - before).toBe(4 - sent);
  });

  it('accepts a matching file already there and refuses a different one', async () => {
    const f = await file(5000);
    await dest.send({ ...f, relPath: 'same.mov' }, ctx());
    const again = await dest.send({ ...f, relPath: 'same.mov' }, ctx());
    expect(again.remoteHashes.sha1).toBe(f.hashes.sha1);
    expect(box.files()).toHaveLength(1);
    const g = await file(6000);
    await expect(dest.send({ ...g, relPath: 'same.mov' }, ctx())).rejects.toThrow(/different file named "same.mov"/);
  });

  it("stops before uploading when Box says the file is over the owner's limit", async () => {
    box.maxFile = 1000;
    const f = await file(5000);
    await expect(dest.send({ ...f, relPath: 'x.mov' }, ctx())).rejects.toThrow(/file_size_limit_exceeded/);
    expect(box.files()).toHaveLength(0);
  });

  it('overwrites small text files such as a manifest written twice', async () => {
    await dest.writeFile('d/MANIFEST.json', '{"a":1}');
    await dest.writeFile('d/MANIFEST.json', '{"a":2}');
    expect(box.files()).toHaveLength(1);
    expect(box.files()[0].data!.toString()).toBe('{"a":2}');
  });

  it('runs a whole job with a split recording through the transfer runner', async () => {
    const drive = join(dir, 'drive');
    makeClip(join(drive, 'Keynote.mov'), { seconds: 8, size: '1920x1080', timecode: '09:00:00:00' });
    const recs = await scanVolume(await describeFolder(drive, 'drive', null, true));
    const part = Math.ceil(recs[0].size / 2);
    const capped = new BoxDestination({ ...dest.preset, capBytes: part, partBytes: part }, dest.client);
    const store = new JobStore(join(dir, 'jobs'));
    await store.load();
    const r = new TransferRunner(store, { stagingDir: join(dir, 'staging'), splitter: new FfmpegSplitter(), retryDelayMs: 1 });
    r.setDestination(capped);
    const job = await store.create(jobFromRecordings({ recordings: recs, destinations: [capped], show: 'Summit' }));
    r.start();
    const done = await r.waitFor(job.id);
    await r.stop();
    expect(done.error).toBeUndefined();
    const names = box.files().map((f) => box.pathOf(f)).sort();
    expect(names.filter((n) => n.endsWith('.mov'))).toHaveLength(done.items[0].split!.parts.length);
    expect(names.some((n) => n.includes('MANIFEST_') && n.endsWith('.json'))).toBe(true);
    expect(names.some((n) => n.endsWith('part01of0' + done.items[0].split!.parts.length + '.mov.sha256'))).toBe(true);
  });
});
