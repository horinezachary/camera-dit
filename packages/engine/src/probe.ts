// Media probe. Reads the container and streams with ffprobe and turns them into what a recording card shows: the
// type ("ProRes 422 LT, 1080p59.94, MOV"), duration, start timecode and the recorded date.

import { run, tools } from './tools.js';

export interface MediaInfo {
  container: string;
  /** ffprobe's codec name, or 'prores_raw' for ProRes RAW, which ffmpeg cannot decode. */
  videoCodec: string | null;
  /** Human form, such as "ProRes 422 LT" or "DNxHR HQX". */
  codecLabel: string | null;
  width: number | null;
  height: number | null;
  /** Frames per second, such as 59.94. */
  fps: number | null;
  /** Exact rate as ffprobe gives it, such as "60000/1001". */
  fpsRational: string | null;
  interlaced: boolean;
  /** Seconds. */
  duration: number | null;
  /** "HH:MM:SS:FF" or "HH:MM:SS;FF". */
  startTimecode: string | null;
  /** Recorded date from the file's metadata, ISO 8601. */
  createdAt: string | null;
  audioStreams: number;
  audioChannels: number;
  /** Every frame is a keyframe, so a split can land on any frame. */
  intraOnly: boolean;
  /** One-line summary for a card. */
  label: string;
}

interface FfStream {
  codec_type?: string;
  codec_name?: string;
  codec_tag_string?: string;
  profile?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  field_order?: string;
  channels?: number;
  tags?: Record<string, string>;
}

interface FfProbe {
  streams?: FfStream[];
  format?: { format_name?: string; duration?: string; tags?: Record<string, string> };
}

const INTRA_CODECS = new Set(['prores', 'prores_raw', 'dnxhd', 'mjpeg', 'cfhd', 'v210', 'rawvideo', 'jpeg2000', 'dvvideo']);

export async function probe(path: string, signal?: AbortSignal): Promise<MediaInfo> {
  const { stdout } = await run(tools.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path], { signal });
  return parseProbe(JSON.parse(stdout) as FfProbe, path);
}

export function parseProbe(p: FfProbe, path: string): MediaInfo {
  const streams = p.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video' && s.tags?.['handler_name'] !== 'Timecode');
  const audio = streams.filter((s) => s.codec_type === 'audio');
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  const container = ext === 'mxf' ? 'MXF' : ext === 'mp4' || ext === 'm4v' ? 'MP4' : ext === 'mov' ? 'MOV' : (p.format?.format_name ?? ext).toUpperCase();

  let videoCodec = video?.codec_name ?? null;
  const tag = video?.codec_tag_string?.toLowerCase();
  if (tag === 'aprn' || tag === 'aprh') videoCodec = 'prores_raw';
  const codecLabel = video ? labelCodec(videoCodec, video.profile, tag) : null;

  const fpsRational = video?.r_frame_rate && video.r_frame_rate !== '0/0' ? video.r_frame_rate : (video?.avg_frame_rate ?? null);
  const fps = fpsRational ? ratio(fpsRational) : null;
  const interlaced = !!video?.field_order && !['progressive', 'unknown'].includes(video.field_order);
  const duration = p.format?.duration ? Number(p.format.duration) : null;

  const startTimecode =
    streams.map((s) => s.tags?.timecode).find(Boolean) ?? p.format?.tags?.timecode ?? null;
  const createdAt = normaliseDate(p.format?.tags?.creation_time ?? video?.tags?.creation_time ?? null);

  const info: MediaInfo = {
    container,
    videoCodec,
    codecLabel,
    width: video?.width ?? null,
    height: video?.height ?? null,
    fps: fps ? Math.round(fps * 100) / 100 : null,
    fpsRational,
    interlaced,
    duration,
    startTimecode,
    createdAt,
    audioStreams: audio.length,
    audioChannels: audio.reduce((n, s) => n + (s.channels ?? 0), 0),
    intraOnly: !!videoCodec && INTRA_CODECS.has(videoCodec),
    label: ''
  };
  info.label = summarise(info);
  return info;
}

function labelCodec(codec: string | null, profile: string | undefined, tag: string | undefined): string {
  switch (codec) {
    case 'prores_raw':
      return tag === 'aprh' ? 'ProRes RAW HQ' : 'ProRes RAW';
    case 'prores': {
      const byTag: Record<string, string> = { apco: 'Proxy', apcs: 'LT', apcn: '422', apch: 'HQ', ap4h: '4444', ap4x: '4444 XQ' };
      const p = (tag && byTag[tag]) || profile || '';
      if (p === '4444' || p === '4444 XQ' || p === '4444XQ') return `ProRes ${p.replace('4444XQ', '4444 XQ')}`;
      if (p === 'Standard' || p === '422') return 'ProRes 422';
      return p ? `ProRes 422 ${p}` : 'ProRes';
    }
    case 'dnxhd':
      if (profile && /dnxhr/i.test(profile)) return profile.replace(/^DNXHR/i, 'DNxHR');
      return 'DNxHD';
    case 'h264':
      return 'H.264';
    case 'hevc':
      return 'H.265';
    default:
      return codec ? codec.toUpperCase() : 'Unknown';
  }
}

function ratio(r: string): number | null {
  const [a, b] = r.split('/').map(Number);
  if (!a || !b) return null;
  return a / b;
}

function normaliseDate(v: string | null): string | null {
  if (!v) return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime()) || d.getUTCFullYear() < 2000) return null;
  return d.toISOString();
}

function summarise(m: MediaInfo): string {
  const parts: string[] = [];
  if (m.codecLabel) parts.push(m.codecLabel);
  if (m.height && m.fps) parts.push(`${m.height}${m.interlaced ? 'i' : 'p'}${formatFps(m.fps)}`);
  else if (m.height) parts.push(`${m.height}p`);
  parts.push(m.container);
  return parts.join(', ');
}

function formatFps(fps: number): string {
  return Number.isInteger(fps) ? String(fps) : fps.toFixed(2).replace(/0$/, '');
}

/** Timecode to a frame count, so continuation files can be matched end to start. */
export function timecodeToFrames(tc: string, fps: number): number | null {
  const m = /^(\d{2}):(\d{2}):(\d{2})[:;.](\d{2})$/.exec(tc);
  if (!m) return null;
  const [h, mi, s, f] = m.slice(1).map(Number);
  const nominal = Math.round(fps);
  let frames = ((h * 60 + mi) * 60 + s) * nominal + f;
  // Drop-frame timecode skips two frame numbers each minute except every tenth (four at 59.94).
  if (tc.includes(';')) {
    const drop = Math.round(nominal / 15);
    const totalMinutes = h * 60 + mi;
    frames -= drop * (totalMinutes - Math.floor(totalMinutes / 10));
  }
  return frames;
}

export function framesToTimecode(frames: number, fps: number, dropFrame = false): string {
  const nominal = Math.round(fps);
  let f = frames;
  if (dropFrame) {
    const drop = Math.round(nominal / 15);
    const per10 = nominal * 600 - drop * 9;
    const perMin = nominal * 60 - drop;
    const d = Math.floor(f / per10);
    const m = f % per10;
    f += drop * 9 * d + (m > drop ? drop * Math.floor((m - drop) / perMin) : 0);
  }
  const ff = f % nominal;
  const totalSeconds = Math.floor(f / nominal);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(Math.floor(totalSeconds / 3600) % 24)}:${pad(Math.floor(totalSeconds / 60) % 60)}:${pad(totalSeconds % 60)}${dropFrame ? ';' : ':'}${pad(ff)}`;
}
