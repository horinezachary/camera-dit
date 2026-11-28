import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { describeFolder, framesToTimecode, nameStem, probe, scanVolume, timecodeToFrames, type Recording } from '../src/index.js';
import { makeClip } from './media.js';

let root: string;
let recs: Recording[];
let thumbs: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'dit-vol-'));
  thumbs = await mkdtemp(join(tmpdir(), 'dit-thumbs-'));
  // A plain ProRes LT clip with a recorded date.
  makeClip(join(root, 'Keynote.mov'), { timecode: '10:00:00:00', created: '2026-11-20T18:00:00Z' });
  // A take that rolled over into a second file.
  makeClip(join(root, 'Long', 'Panel_0001.mov'), { timecode: '11:00:00;00', seconds: 2 });
  makeClip(join(root, 'Long', 'Panel_0002.mov'), { timecode: '11:00:02;00', seconds: 1 });
  // Three ISO angles of one take, with a Final Cut XML.
  for (const a of ['S01_T01_PGM', 'S01_T01_ISO1', 'S01_T01_ISO2']) makeClip(join(root, 'Take', `${a}.mov`), { timecode: '12:00:00:00' });
  await writeFile(join(root, 'Take', 'S01_T01.fcpxml'), '<fcpxml/>');
  // H.264 in MP4 and an unreadable MOV.
  makeClip(join(root, 'web.mp4'), { codec: 'h264' });
  await writeFile(join(root, 'broken.mov'), 'not really a movie');
  // CinemaDNG frames, system junk and a dot-underscore file.
  await mkdir(join(root, 'RAW_A001'), { recursive: true });
  for (let i = 0; i < 3; i++) await writeFile(join(root, 'RAW_A001', `A001_${String(i).padStart(6, '0')}.dng`), 'dng');
  await mkdir(join(root, '.Spotlight-V100'), { recursive: true });
  await writeFile(join(root, '.Spotlight-V100', 'x.mov'), 'x');
  await writeFile(join(root, '._Keynote.mov'), 'x');

  const vol = await describeFolder(root, 'TEST', null, true);
  recs = await scanVolume(vol, { thumbnailDir: thumbs });
});

const byTitle = (t: string) => recs.find((r) => r.title === t)!;

describe('probe', () => {
  it('labels ProRes LT with resolution, rate and container', async () => {
    const m = await probe(join(root, 'Keynote.mov'));
    expect(m.codecLabel).toBe('ProRes 422 LT');
    expect(m.label).toBe('ProRes 422 LT, 360p29.97, MOV');
    expect(m.startTimecode).toBe('10:00:00:00');
    expect(m.intraOnly).toBe(true);
    expect(m.audioChannels).toBe(2);
  });
});

describe('scanVolume', () => {
  it('finds each recording once and skips system files', () => {
    expect(recs.map((r) => r.title).sort()).toEqual(['Keynote', 'Panel_0001', 'RAW_A001', 'S01_T01_PGM', 'broken', 'web'].sort());
  });

  it('uses the clip metadata date when present', () => {
    const k = byTitle('Keynote');
    expect(k.date).toBe('2026-11-20T18:00:00.000Z');
    expect(k.dateSource).toBe('metadata');
    expect(k.kind).toBe('clip');
    expect(k.thumbnails).toHaveLength(1);
  });

  it('joins files that continue one take', () => {
    const p = byTitle('Panel_0001');
    expect(p.kind).toBe('spanned');
    expect(p.files.map((f) => f.role)).toEqual(['main', 'continuation']);
    expect(p.duration).toBeCloseTo(3, 0);
  });

  it('joins ISO angles of one take, program first, with the XML', () => {
    const t = byTitle('S01_T01_PGM');
    expect(t.kind).toBe('multicam');
    expect(t.files.map((f) => f.role)).toEqual(['main', 'angle', 'angle', 'sidecar']);
    expect(t.typeLabel).toContain('3 angles');
  });

  it('keeps an unreadable file as a card that can still be copied', () => {
    const b = byTitle('broken');
    expect(b.unverifiedContainer).toBe(true);
    expect(b.files[0].probeError).toBeTruthy();
    expect(b.thumbnails).toEqual([]);
  });

  it('treats a folder of DNG frames as one recording', () => {
    const d = byTitle('RAW_A001');
    expect(d.kind).toBe('dng-sequence');
    expect(d.files).toHaveLength(3);
  });

  it('labels H.264 in MP4', () => {
    expect(byTitle('web').typeLabel).toMatch(/^H\.264, 360p29\.97, MP4/);
  });
});

describe('timecode', () => {
  it('round-trips non-drop and drop-frame', () => {
    expect(framesToTimecode(timecodeToFrames('01:02:03:04', 25)!, 25)).toBe('01:02:03:04');
    for (const tc of ['00:01:00;02', '00:10:00;00', '10:59:59;29']) expect(framesToTimecode(timecodeToFrames(tc, 29.97)!, 29.97, true)).toBe(tc);
    expect(timecodeToFrames('00:01:00;02', 29.97)).toBe(1800);
  });

  it('strips take numbers from names', () => {
    expect(nameStem('Panel_0002.mov')).toBe('Panel');
    expect(nameStem('Keynote.mov')).toBe('Keynote');
  });
});
