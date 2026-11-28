import { execFileSync } from 'node:child_process';
import { mkdtemp, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  FfmpegSplitter,
  JobStore,
  TransferRunner,
  describeFolder,
  digestFrameHash,
  frameHashOf,
  hashFile,
  jobFromRecordings,
  probe,
  scanVolume,
  timecodeToFrames,
  type JobItem
} from '../src/index.js';
import { FakeCloud, preset } from './fakes.js';
import { makeClip } from './media.js';

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dit-split-'));
});

async function itemFor(path: string): Promise<JobItem> {
  const m = await probe(path);
  return {
    id: 'i',
    recordingId: 'r',
    title: 'clip',
    sourcePath: path,
    size: (await stat(path)).size,
    media: { container: m.container, videoCodec: m.videoCodec, intraOnly: m.intraOnly, fps: m.fps, startTimecode: m.startTimecode },
    deliveries: {}
  };
}

/** Video frames in a file, counted packet by packet. A container's duration can run a little long when its last
 * audio packet ends after its last picture, so it isn't used for this. */
function videoFrames(path: string): number {
  // JSON, because newer ffprobe builds lay out CSV for this differently.
  const out = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'json', path]).toString());
  return Number(out.streams[0].nb_read_packets);
}

/** Decodes the whole file; ffmpeg prints nothing when every frame decodes. */
function decodeErrors(path: string): string {
  return execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-f', 'null', '-'], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
}

async function splitAndCheck(path: string, divisor: number) {
  const item = await itemFor(path);
  const s = new FfmpegSplitter();
  expect(s.canSplit(item)).toBe(true);
  const partBytes = Math.ceil(item.size / divisor);
  const ac = new AbortController();
  const res = await s.split(item, path, partBytes, ['sha1'], { outDir: join(dir, `${item.title}-${Math.random()}`), signal: ac.signal });
  expect(res.verified).toBe(true);
  expect(res.parts.length).toBeGreaterThanOrEqual(divisor);
  const src = await probe(path);
  let frames = 0;
  for (const p of res.parts) {
    expect(p.size).toBeLessThanOrEqual(partBytes);
    expect(p.hashes.sha1).toBe((await hashFile(p.path, ['sha1'])).sha1);
    expect(decodeErrors(p.path)).toBe('');
    const m = await probe(p.path);
    expect(m.codecLabel).toBe(src.codecLabel);
    expect(m.audioChannels).toBe(src.audioChannels);
    // Each part's timecode continues from where the previous part ended.
    if (src.startTimecode) {
      expect(m.startTimecode).toBe(p.startTimecode);
      expect(timecodeToFrames(m.startTimecode!, m.fps!)).toBe(timecodeToFrames(src.startTimecode, src.fps!)! + frames);
    }
    frames += videoFrames(p.path);
  }
  expect(frames).toBe(videoFrames(path));
  return res;
}

describe('FfmpegSplitter', () => {
  it('splits ProRes LT on frame boundaries with continuous timecode', async () => {
    const path = makeClip(join(dir, 'prores.mov'), { seconds: 6, timecode: '10:00:00:00' });
    await splitAndCheck(path, 3);
  });

  it('keeps drop-frame timecode right across parts', async () => {
    const path = makeClip(join(dir, 'df.mov'), { seconds: 5, timecode: '00:59:58;00', rate: '30000/1001' });
    const res = await splitAndCheck(path, 2);
    expect(res.parts[1].startTimecode).toMatch(/;/);
  });

  it('splits DNxHR in MXF', async () => {
    const path = makeClip(join(dir, 'dnx.mxf'), { seconds: 4, codec: 'dnxhr_hq', size: '1280x720', rate: '30', timecode: '01:00:00:00' });
    await splitAndCheck(path, 2);
  });

  it('cuts H.264 only at keyframes', async () => {
    const path = makeClip(join(dir, 'h264.mp4'), { seconds: 8, codec: 'h264', gop: 1, size: '1280x720' });
    const res = await splitAndCheck(path, 3);
    for (const p of res.parts) {
      const first = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=flags', '-read_intervals', '%+#1', '-of', 'csv=p=0', p.path]).toString().trim();
      expect(first.startsWith('K')).toBe(true);
    }
  });

  it('leaves a file under the part size alone', async () => {
    const path = makeClip(join(dir, 'small.mov'), { seconds: 1 });
    const item = await itemFor(path);
    const res = await new FfmpegSplitter().split(item, path, item.size * 2, [], { outDir: join(dir, 'small-out'), signal: new AbortController().signal });
    expect(res.parts).toHaveLength(1);
  });

  it('refuses formats it cannot split yet', async () => {
    const item = await itemFor(makeClip(join(dir, 'x.mov'), { seconds: 1 }));
    expect(new FfmpegSplitter().canSplit({ ...item, media: { ...item.media!, videoCodec: 'prores_raw' } })).toBe(false);
    expect(new FfmpegSplitter().canSplit({ ...item, media: undefined })).toBe(false);
  });
});

describe('frame hash', () => {
  it('ignores timestamps and interleaving but catches a missing or changed packet', () => {
    const a = '#x\n0, 0, 0, 1, 10, aa\n1, 0, 0, 1, 4, b1\n0, 1, 1, 1, 10, cc\n1, 1, 1, 1, 4, b2\n';
    const reordered = '0, 0, 0, 1, 10, aa\n0, 9, 9, 1, 10, cc\n1, 5, 5, 1, 4, b1\n1, 6, 6, 1, 4, b2\n';
    expect(digestFrameHash(reordered)).toBe(digestFrameHash(a));
    expect(digestFrameHash(a.replace(', cc', ', cd'))).not.toBe(digestFrameHash(a));
    expect(digestFrameHash(a.replace('1, 1, 1, 1, 4, b2\n', ''))).not.toBe(digestFrameHash(a));
  });

  it('matches between a file and itself', async () => {
    const path = makeClip(join(dir, 'self.mov'), { seconds: 1 });
    expect(await frameHashOf([path])).toBe(await frameHashOf([path]));
  });
});

describe('split delivery', () => {
  it('sends playable parts to a capped destination and records them in the manifest', async () => {
    const drive = join(dir, 'drive');
    makeClip(join(drive, 'Keynote.mov'), { seconds: 6, timecode: '09:00:00:00' });
    const recs = await scanVolume(await describeFolder(drive, 'drive', null, true));
    const size = recs[0].size;
    const cap = Math.ceil(size / 2.5);
    const box = new FakeCloud(preset({ id: 'box', kind: 'box', capBytes: cap, partBytes: cap, modifications: { split: true, renameTemplate: null, folderTemplate: '', sidecars: { sha256: true, md5: false } } }));
    const store = new JobStore(join(dir, 'jobs'));
    await store.load();
    const r = new TransferRunner(store, { stagingDir: join(dir, 'staging'), splitter: new FfmpegSplitter(), retryDelayMs: 1 });
    r.setDestination(box);
    const job = await store.create(jobFromRecordings({ recordings: recs, destinations: [box], driveLabel: 'A' }));
    r.start();
    const done = await r.waitFor(job.id);
    await r.stop();
    expect(done.error).toBeUndefined();
    const it = done.items[0];
    expect(it.split?.verified).toBe(true);
    expect(it.split?.partsFrameHash).toBe(it.split?.sourceFrameHash);
    const names = [...box.stored.keys()].sort();
    expect(names).toEqual(['Keynote_part01of03.mov', 'Keynote_part02of03.mov', 'Keynote_part03of03.mov']);
    for (const [, b] of box.stored) expect(b.length).toBeLessThanOrEqual(cap);
    expect(box.texts.has('Keynote_part02of03.mov.sha256')).toBe(true);
    const manifest = JSON.parse([...box.texts].find(([k]) => k.endsWith('.json'))![1]);
    expect(manifest.entries[0].split.parts).toBe(3);
    expect(manifest.entries[0].files).toHaveLength(3);
  });
});
