// Makes small test clips with ffmpeg: real ProRes, DNx and H.264 files with timecode and PCM audio.

import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface ClipOptions {
  seconds?: number;
  codec?: 'prores_lt' | 'prores_hq' | 'dnxhr_hq' | 'h264';
  size?: string;
  rate?: string;
  timecode?: string;
  created?: string;
  audioChannels?: number;
  /** Seconds between keyframes, for H.264. */
  gop?: number;
}

export function makeClip(path: string, o: ClipOptions = {}): string {
  mkdirSync(dirname(path), { recursive: true });
  const rate = o.rate ?? '30000/1001';
  const seconds = o.seconds ?? 2;
  const codec = o.codec ?? 'prores_lt';
  const v =
    codec === 'prores_lt'
      ? ['-c:v', 'prores_ks', '-profile:v', '1', '-pix_fmt', 'yuv422p10le']
      : codec === 'prores_hq'
        ? ['-c:v', 'prores_ks', '-profile:v', '3', '-pix_fmt', 'yuv422p10le']
        : codec === 'dnxhr_hq'
          ? ['-c:v', 'dnxhd', '-profile:v', 'dnxhr_hq', '-pix_fmt', 'yuv422p']
          : ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', String(Math.round((o.gop ?? 1) * 30))];
  const args = [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc2=size=${o.size ?? '640x360'}:rate=${rate}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000`,
    '-t', String(seconds),
    ...v,
    '-c:a', codec === 'h264' ? 'aac' : 'pcm_s24le',
    '-ac', String(o.audioChannels ?? 2),
    ...(o.timecode ? ['-timecode', o.timecode] : []),
    ...(o.created ? ['-metadata', `creation_time=${o.created}`] : []),
    path
  ];
  execFileSync('ffmpeg', args);
  return path;
}
