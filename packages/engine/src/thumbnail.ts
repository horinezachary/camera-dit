// Thumbnails. One frame a few seconds in, scaled down and cached by file identity, so a re-inserted drive shows its
// cards straight away. ProRes RAW cannot be decoded by ffmpeg, so those cards get a placeholder (null).

import { createHash } from 'node:crypto';
import { access, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { MediaInfo } from './probe.js';
import { run, tools } from './tools.js';

export interface ThumbnailOptions {
  cacheDir: string;
  width?: number;
  /** Seconds into the clip; clamped for short clips. */
  at?: number;
  /** Extra frames for a hover scrub strip. */
  strip?: number;
  signal?: AbortSignal;
}

export function thumbnailKey(volumeId: string, relPath: string, size: number, mtimeMs: number): string {
  return createHash('sha1').update(`${volumeId}\0${relPath}\0${size}\0${Math.round(mtimeMs)}`).digest('hex');
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** Returns the JPEG paths (first is the card thumbnail), or [] when the file cannot be decoded. */
export async function makeThumbnails(path: string, key: string, media: MediaInfo | null, opts: ThumbnailOptions): Promise<string[]> {
  if (media?.videoCodec === 'prores_raw' || !media?.videoCodec) return [];
  await mkdir(opts.cacheDir, { recursive: true });
  const width = opts.width ?? 480;
  const duration = media.duration ?? 0;
  const count = 1 + (opts.strip ?? 0);
  const firstAt = Math.min(opts.at ?? 3, duration > 0 ? duration / 3 : 0);
  const times = [firstAt];
  for (let i = 1; i < count; i++) times.push((duration * i) / count);
  const out: string[] = [];
  for (let i = 0; i < times.length; i++) {
    const file = join(opts.cacheDir, `${key}-${i}.jpg`);
    if (!(await exists(file))) {
      try {
        await run(
          tools.ffmpeg,
          ['-v', 'error', '-ss', times[i].toFixed(3), '-i', path, '-frames:v', '1', '-vf', `scale=${width}:-2`, '-q:v', '4', '-y', file],
          { signal: opts.signal }
        );
      } catch {
        if (i === 0) return [];
        break;
      }
      if (!(await exists(file))) break;
    }
    out.push(file);
  }
  return out;
}
