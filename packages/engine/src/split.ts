// Playable splitting. A recording over a destination's size cap is cut into standalone files that each play on
// their own and import straight into editing software. Nothing is re-encoded: the picture and sound packets are
// copied into new files, so there is no quality loss and it runs at disk speed.
//
// How it works:
// - One ffmpeg run reads the staged file once and writes every part, each with its own start timecode so the parts
//   line up on a timeline. The same run hashes every source packet.
// - ProRes and DNx store every frame on its own, so a cut can land on any frame and parts come out close to the
//   target size. H.264 and H.265 can only be cut at a keyframe, so the cut moves back to the last one before the
//   target.
// - Each part is then read back: its packets are hashed and, per stream, must equal the source's in order. That
//   proves every frame and audio sample is present, unchanged and in order, with nothing lost or doubled at a cut.
//   Each part's own file hashes are taken for the destinations to check uploads against.

import { createHash } from 'node:crypto';
import { mkdir, rm, stat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { hashFile, type HashAlgo } from './hash.js';
import type { JobItem, SplitPart } from './jobs.js';
import { framesToTimecode, probe, timecodeToFrames, type MediaInfo } from './probe.js';
import { run, tools } from './tools.js';
import type { Splitter } from './transfer.js';

const SPLITTABLE_CONTAINERS = new Set(['MOV', 'MP4', 'MXF']);
const SPLITTABLE_CODECS = new Set(['prores', 'dnxhd', 'h264', 'hevc']);

export class FrameHashMismatchError extends Error {
  constructor(readonly source: string, readonly parts: string) {
    super(`The split parts do not contain exactly the source's frames and audio (source ${source.slice(0, 12)}, parts ${parts.slice(0, 12)}).`);
  }
}

export class FfmpegSplitter implements Splitter {
  canSplit(item: JobItem): boolean {
    const m = item.media;
    return !!m && SPLITTABLE_CONTAINERS.has(m.container) && !!m.videoCodec && SPLITTABLE_CODECS.has(m.videoCodec) && !!m.fps;
  }

  async split(
    item: JobItem,
    stagedPath: string,
    partBytes: number,
    algos: HashAlgo[],
    opts: { outDir: string; signal: AbortSignal; onProgress?: (done: number, total: number) => void }
  ): Promise<NonNullable<JobItem['split']>> {
    const media = await probe(stagedPath, opts.signal);
    const { size } = await stat(stagedPath);
    let factor = 0.97;
    for (let attempt = 0; attempt < 4; attempt++) {
      await rm(opts.outDir, { recursive: true, force: true });
      await mkdir(opts.outDir, { recursive: true });
      const cuts = await planCuts(stagedPath, media, size, Math.floor(partBytes * factor), opts.signal);
      const { parts, sourceFrameHash } = await writeParts(stagedPath, media, cuts, opts.outDir, opts.signal, opts.onProgress);
      const sizes = await Promise.all(parts.map(async (p) => (await stat(p.path)).size));
      if (sizes.some((s) => s > partBytes)) {
        // A stretch of busier pictures made a part too big. Aim lower and cut again.
        factor *= 0.9;
        continue;
      }
      const { hash: partsFrameHash, videoFrames } = await frameHashAndCounts(parts.map((p) => p.path), opts.signal);
      if (partsFrameHash !== sourceFrameHash) throw new FrameHashMismatchError(sourceFrameHash, partsFrameHash);
      // Each part's timecode was written for the frame its cut was planned at. Check the cut landed there, so the
      // parts line up on a timeline: every part but the last must hold exactly the frames up to the next cut.
      const bounds = [0, ...cuts];
      for (let i = 0; i < parts.length - 1; i++) {
        const planned = bounds[i + 1] - bounds[i];
        if (videoFrames[i] !== planned) throw new Error(`Part ${i + 1} of ${item.title} has ${videoFrames[i]} frames where ${planned} were planned, so its timecode would be wrong.`);
      }
      const out: SplitPart[] = [];
      for (let i = 0; i < parts.length; i++) {
        const { bytes: _bytes, ...hashes } = await hashFile(parts[i].path, algos, { signal: opts.signal });
        out.push({ index: i + 1, path: parts[i].path, name: basename(parts[i].path), size: sizes[i], hashes, startTimecode: parts[i].startTimecode ?? undefined });
      }
      return { partSize: partBytes, parts: out, sourceFrameHash, partsFrameHash, verified: true };
    }
    throw new Error(`Couldn't keep every part of ${item.title} under ${Math.round(partBytes / 1e9)} GB.`);
  }
}

/** Frame numbers where each part after the first starts. */
async function planCuts(path: string, media: MediaInfo, size: number, target: number, signal: AbortSignal): Promise<number[]> {
  const fps = media.fps!;
  const totalFrames = Math.round((media.duration ?? 0) * fps);
  if (size <= target || totalFrames < 2) return [];
  const bytesPerFrame = size / totalFrames;
  const framesPerPart = Math.max(1, Math.floor(target / bytesPerFrame));
  if (media.intraOnly) {
    const cuts: number[] = [];
    for (let f = framesPerPart; f < totalFrames; f += framesPerPart) cuts.push(f);
    return cuts;
  }
  // Long-GOP: cut only where a keyframe starts, at the last one before each target.
  const keys = await keyframes(path, fps, signal);
  const cuts: number[] = [];
  let start = 0;
  for (;;) {
    const want = start + framesPerPart;
    if (want >= totalFrames) break;
    const k = [...keys].reverse().find((x) => x > start && x <= want);
    if (k === undefined) throw new Error('No keyframe close enough to cut this recording within the part size.');
    cuts.push(k);
    start = k;
  }
  return cuts;
}

async function keyframes(path: string, fps: number, signal: AbortSignal): Promise<number[]> {
  const { stdout } = await run(tools.ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', path], { signal });
  const out: number[] = [];
  for (const line of stdout.split('\n')) {
    const [t, flags] = line.split(',');
    if (flags?.startsWith('K') && t && t !== 'N/A') out.push(Math.round(Number(t) * fps));
  }
  return out.sort((a, b) => a - b);
}

function rationalParts(media: MediaInfo): [number, number] {
  const [n, d] = (media.fpsRational ?? `${media.fps}/1`).split('/').map(Number);
  return [n || media.fps!, d || 1];
}

/** Seconds half a frame before frame f, so every packet at or after f lands in the next part. */
function cutTime(f: number, media: MediaInfo): string {
  const [n, d] = rationalParts(media);
  return (((f - 0.5) * d) / n).toFixed(6);
}

async function writeParts(
  src: string,
  media: MediaInfo,
  cuts: number[],
  outDir: string,
  signal: AbortSignal,
  onProgress?: (done: number, total: number) => void
): Promise<{ parts: { path: string; startTimecode: string | null }[]; sourceFrameHash: string }> {
  const ext = extname(src);
  const stem = basename(src, ext);
  const bounds = [0, ...cuts];
  const tcStart = media.startTimecode && media.fps ? timecodeToFrames(media.startTimecode, media.fps) : null;
  const drop = !!media.startTimecode?.includes(';');
  const args = ['-v', 'error', '-nostdin', '-y', '-progress', 'pipe:2', '-i', src];
  const parts: { path: string; startTimecode: string | null }[] = [];
  for (let i = 0; i < bounds.length; i++) {
    const path = join(outDir, `${stem}_part${String(i + 1).padStart(2, '0')}${ext}`);
    const tc = tcStart !== null ? framesToTimecode(tcStart + bounds[i], media.fps!, drop) : null;
    args.push('-map', '0:v:0', '-map', '0:a?', '-c', 'copy', '-map_metadata', '0');
    if (i > 0) args.push('-ss', cutTime(bounds[i], media));
    if (i < bounds.length - 1) args.push('-to', cutTime(bounds[i + 1], media));
    if (tc) args.push('-timecode', tc);
    if (ext.toLowerCase() === '.mov' || ext.toLowerCase() === '.mp4') args.push('-movflags', '+faststart');
    args.push(path);
    parts.push({ path, startTimecode: tc });
  }
  args.push('-map', '0:v:0', '-map', '0:a?', '-c', 'copy', '-f', 'framehash', '-hash', 'sha256', 'pipe:1');
  const total = Math.round((media.duration ?? 0) * 1e6);
  const { stdout } = await run(tools.ffmpeg, args, {
    signal,
    onStderr: (s) => {
      const m = /out_time_us=(\d+)/.exec(s);
      if (m && onProgress) onProgress(Number(m[1]), total);
    }
  });
  return { parts, sourceFrameHash: digestFrameHash(stdout) };
}

/** Packet hashes of the files, read in order, folded per stream into one digest. */
export async function frameHashOf(paths: string[], signal?: AbortSignal): Promise<string> {
  return (await frameHashAndCounts(paths, signal)).hash;
}

/** The folded packet hash of the files, and how many video frames each one holds. */
export async function frameHashAndCounts(paths: string[], signal?: AbortSignal): Promise<{ hash: string; videoFrames: number[] }> {
  let all = '';
  const videoFrames: number[] = [];
  for (const p of paths) {
    const { stdout } = await run(tools.ffmpeg, ['-v', 'error', '-nostdin', '-i', p, '-map', '0:v:0', '-map', '0:a?', '-c', 'copy', '-f', 'framehash', '-hash', 'sha256', 'pipe:1'], { signal });
    all += stdout;
    // Video is mapped first, so it is stream 0.
    videoFrames.push(stdout.split('\n').filter((l) => /^0\s*,/.test(l)).length);
  }
  return { hash: digestFrameHash(all), videoFrames };
}

/**
 * ffmpeg's framehash lists every packet as "stream, dts, pts, duration, size, hash". Timestamps restart in each part
 * and streams interleave differently, so only each stream's sequence of (size, hash) is compared.
 */
export function digestFrameHash(text: string): string {
  const perStream = new Map<string, string[]>();
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const cols = line.split(',').map((c) => c.trim());
    if (cols.length < 6) continue;
    const list = perStream.get(cols[0]) ?? [];
    list.push(`${cols[4]}:${cols[5]}`);
    perStream.set(cols[0], list);
  }
  const h = createHash('sha256');
  for (const s of [...perStream.keys()].sort()) h.update(`${s}\n${perStream.get(s)!.join('\n')}\n`);
  return h.digest('hex');
}
