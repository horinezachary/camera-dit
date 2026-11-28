// Proxies: a small H.264 copy of each recording for offline editing, delivered in a Proxies folder beside the
// original. Same length, same timecode and every audio track, so an editor can cut with the proxy and relink to the
// original later. It is made once from the verified copy (never from the source drive, which is read only once) and
// hashed like any delivered file, so each upload of it is checked too.

import { mkdir, rm, stat } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { hashFile, type HashAlgo, type Hashes } from './hash.js';
import type { JobItem } from './jobs.js';
import { run, ToolError, tools } from './tools.js';

export interface ProxyFile {
  path: string;
  size: number;
  hashes: Hashes;
}

export interface ProxyMaker {
  canMake(item: JobItem): boolean;
  make(item: JobItem, input: string, outPath: string, algos: HashAlgo[], opts: { signal: AbortSignal; onProgress?: (done: number, total: number) => void }): Promise<ProxyFile>;
}

/** Codecs ffmpeg can't decode, so no proxy can be made from them here. */
const UNDECODABLE = new Set(['prores_raw']);

/** "Keynote.mov" → "Keynote_proxy.mov". */
export function proxyName(name: string): string {
  const dot = name.lastIndexOf('.');
  return `${dot > 0 ? name.slice(0, dot) : name}_proxy.mov`;
}

export interface FfmpegProxyOptions {
  /** Largest picture height. 720 keeps a two-hour show around 4 to 5 GB. */
  maxHeight?: number;
  /** Use the Mac's hardware encoder where there is one. */
  hardware?: boolean;
}

/** The last thing ffmpeg said that isn't a progress line, with file paths cut down to file names. */
export function toolReason(err: ToolError, paths: string[]): string {
  const lines = err.stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^[a-z0-9_]+=/.test(l));
  let last = lines.pop() ?? `it stopped with code ${err.code ?? 'none'}`;
  for (const p of paths) last = last.split(p).join(basename(p));
  return last.replace(/^\[[^\]]*\]\s*/, '');
}

export class FfmpegProxyMaker implements ProxyMaker {
  constructor(private readonly opts: FfmpegProxyOptions = {}) {}

  canMake(item: JobItem): boolean {
    const codec = item.media?.videoCodec;
    return !!codec && !UNDECODABLE.has(codec);
  }

  async make(item: JobItem, input: string, outPath: string, algos: HashAlgo[], opts: { signal: AbortSignal; onProgress?: (done: number, total: number) => void }): Promise<ProxyFile> {
    await mkdir(dirname(outPath), { recursive: true });
    const height = this.opts.maxHeight ?? 720;
    const total = Math.round((item.duration ?? 0) * 1e6);
    const encoders: string[][] =
      (this.opts.hardware ?? process.platform === 'darwin')
        ? [['-c:v', 'h264_videotoolbox', '-b:v', '5M', '-allow_sw', '1'], ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23']]
        : [['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23']];
    let lastErr: unknown;
    for (const enc of encoders) {
      const args = ['-v', 'error', '-nostdin', '-y', '-progress', 'pipe:2', '-i', input, '-map', '0:v:0', '-map', '0:a?', '-map_metadata', '0'];
      args.push('-vf', `scale=-2:'min(${height},ih)'`, '-pix_fmt', 'yuv420p', ...enc, '-c:a', 'aac', '-b:a', '192k');
      if (item.media?.startTimecode) args.push('-timecode', item.media.startTimecode);
      args.push('-movflags', '+faststart', '-f', 'mov', outPath);
      try {
        await run(tools.ffmpeg, args, {
          signal: opts.signal,
          onStderr: (s) => {
            const m = /out_time_us=(\d+)/.exec(s);
            if (m && opts.onProgress) opts.onProgress(Math.min(Number(m[1]), total || Number(m[1])), total);
          }
        });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        await rm(outPath, { force: true });
        if (opts.signal.aborted || !(err instanceof ToolError)) throw err;
      }
    }
    // The reason is shown in the Queue and printed in the report, so it says what went wrong and not where things are.
    if (lastErr) throw lastErr instanceof ToolError ? new Error(`ffmpeg could not convert it: ${toolReason(lastErr, [input, outPath])}`) : lastErr;
    const { bytes: _bytes, ...hashes } = await hashFile(outPath, algos, { signal: opts.signal });
    return { path: outPath, size: (await stat(outPath)).size, hashes };
  }
}
