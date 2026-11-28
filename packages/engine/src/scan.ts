// Drive scanning. Walks a volume, probes every media file and turns the files into recordings, one card each:
//
// - A single file is one recording.
// - Files that continue one another (a recorder that rolls to a new file mid-take) are joined: same folder, same
//   name apart from a trailing number, and each one's start timecode follows on from the previous one's end.
// - ISO angles of one take (the Shogun Studio 2 records up to four feeds plus a program) are joined: same folder,
//   same start timecode, same length to within a second. A Final Cut XML beside them rides along.
// - A folder of CinemaDNG frames is one recording.
//
// The scan only reads. Hidden and system folders are skipped.

import { createHash } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { probe, timecodeToFrames, type MediaInfo } from './probe.js';
import { makeThumbnails, thumbnailKey } from './thumbnail.js';
import type { Volume } from './volumes.js';

export const MEDIA_EXTENSIONS = new Set(['.mov', '.mp4', '.m4v', '.mxf']);
const SIDECAR_EXTENSIONS = new Set(['.fcpxml', '.xml']);
const SKIP_DIRS = new Set(['.Spotlight-V100', '.Trashes', '.fseventsd', '.TemporaryItems', '$RECYCLE.BIN', 'System Volume Information', '.DocumentRevisions-V100']);

/** A path inside the drive with forward slashes on every system, so manifests and ids read the same on a Mac and a PC. */
function posixRel(root: string, path: string): string {
  return relative(root, path).split(sep).join('/');
}

export type FileRole = 'main' | 'continuation' | 'angle' | 'sidecar' | 'frames';

export interface RecordingFile {
  path: string;
  relPath: string;
  size: number;
  mtimeMs: number;
  role: FileRole;
  media: MediaInfo | null;
  /** Why the probe failed, when it did. The file can still be copied byte for byte. */
  probeError?: string;
}

export type RecordingKind = 'clip' | 'spanned' | 'multicam' | 'dng-sequence';

export interface Recording {
  /** Stable for the same file on the same drive. */
  id: string;
  volumeId: string;
  kind: RecordingKind;
  title: string;
  files: RecordingFile[];
  size: number;
  /** ISO 8601. */
  date: string;
  /** Where the date came from: the clip's own metadata, or the file system (recorder clocks are often wrong). */
  dateSource: 'metadata' | 'file';
  duration: number | null;
  /** "ProRes 422 LT, 1080p59.94, MOV" */
  typeLabel: string;
  startTimecode: string | null;
  thumbnails: string[];
  /** The container could not be read; the bytes can still be copied and verified. */
  unverifiedContainer: boolean;
}

export interface ScanOptions {
  thumbnailDir?: string;
  /** Extra frames for a hover scrub strip. */
  strip?: number;
  signal?: AbortSignal;
  /** Called as each file is probed, for a progress bar. */
  onFile?: (done: number, total: number) => void;
  /** How many probes to run at once. */
  concurrency?: number;
}

interface Found {
  path: string;
  size: number;
  mtimeMs: number;
  birthtimeMs: number;
}

async function walk(root: string, signal?: AbortSignal): Promise<{ media: Found[]; sidecars: Found[]; dngDirs: Map<string, Found[]> }> {
  const media: Found[] = [];
  const sidecars: Found[] = [];
  const dngDirs = new Map<string, Found[]>();
  const stack = [root];
  while (stack.length) {
    signal?.throwIfAborted();
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name.startsWith('._') || SKIP_DIRS.has(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        stack.push(p);
        continue;
      }
      if (!e.isFile()) continue;
      const ext = extname(e.name).toLowerCase();
      const isMedia = MEDIA_EXTENSIONS.has(ext);
      const isSidecar = SIDECAR_EXTENSIONS.has(ext);
      const isDng = ext === '.dng';
      if (!isMedia && !isSidecar && !isDng) continue;
      const s = await stat(p);
      const f = { path: p, size: s.size, mtimeMs: s.mtimeMs, birthtimeMs: s.birthtimeMs || s.mtimeMs };
      if (isMedia) media.push(f);
      else if (isSidecar) sidecars.push(f);
      else {
        const list = dngDirs.get(dir) ?? [];
        list.push(f);
        dngDirs.set(dir, list);
      }
    }
  }
  return { media, sidecars, dngDirs };
}

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    })
  );
  return out;
}

export async function scanVolume(volume: Volume, opts: ScanOptions = {}): Promise<Recording[]> {
  const { media, sidecars, dngDirs } = await walk(volume.mountPoint, opts.signal);
  let done = 0;
  const files = await pool(media, opts.concurrency ?? 4, async (f) => {
    const rf: RecordingFile & { birthtimeMs: number } = {
      path: f.path,
      relPath: posixRel(volume.mountPoint, f.path),
      size: f.size,
      mtimeMs: f.mtimeMs,
      birthtimeMs: f.birthtimeMs,
      role: 'main',
      media: null
    };
    try {
      rf.media = await probe(f.path, opts.signal);
    } catch (err) {
      rf.probeError = err instanceof Error ? err.message : String(err);
    }
    opts.onFile?.(++done, media.length);
    return rf;
  });

  const groups = groupFiles(files);
  const recordings: Recording[] = [];
  for (const g of groups) {
    const rec = buildRecording(volume, g.kind, g.files, g.birthtimeMs);
    // Attach a Final Cut XML from the same folder whose name matches the part all the recording's names share.
    const stem = commonStem(g.files.map((f) => basename(f.path)));
    for (const sc of sidecars) {
      const scStem = basename(sc.path).replace(/\.[^.]+$/, '');
      const matches = stem.length >= 3 && scStem.length >= 3 && (stem.startsWith(scStem) || scStem.startsWith(stem));
      if (dirname(sc.path) === dirname(g.files[0].path) && matches) {
        rec.files.push({ path: sc.path, relPath: posixRel(volume.mountPoint, sc.path), size: sc.size, mtimeMs: sc.mtimeMs, role: 'sidecar', media: null });
        rec.size += sc.size;
      }
    }
    recordings.push(rec);
  }

  for (const [dir, frames] of dngDirs) {
    frames.sort((a, b) => a.path.localeCompare(b.path));
    const rfs: RecordingFile[] = frames.map((f) => ({ path: f.path, relPath: posixRel(volume.mountPoint, f.path), size: f.size, mtimeMs: f.mtimeMs, role: 'frames', media: null }));
    const rec = buildRecording(volume, 'dng-sequence', rfs, frames[0].birthtimeMs);
    rec.title = basename(dir);
    rec.typeLabel = `CinemaDNG, ${frames.length} frames`;
    rec.unverifiedContainer = false;
    recordings.push(rec);
  }

  if (opts.thumbnailDir) {
    await pool(recordings, 2, async (rec) => {
      const first = rec.files.find((f) => f.media);
      if (!first) return;
      rec.thumbnails = await makeThumbnails(first.path, thumbnailKey(volume.id, first.relPath, first.size, first.mtimeMs), first.media, {
        cacheDir: opts.thumbnailDir!,
        strip: opts.strip,
        signal: opts.signal
      });
    });
  }

  return recordings.sort((a, b) => b.date.localeCompare(a.date));
}

/** The start all the names share, without extension or trailing separators: ["S01_T01_PGM.mov", "S01_T01_ISO1.mov"] → "S01_T01". */
export function commonStem(names: string[]): string {
  const bare = names.map((n) => n.replace(/\.[^.]+$/, ''));
  if (bare.length === 1) return nameStem(names[0]);
  let p = bare[0];
  for (const b of bare.slice(1)) while (!b.startsWith(p)) p = p.slice(0, -1);
  return p.replace(/[ _-]+$/, '');
}

type ProbedFile = RecordingFile & { birthtimeMs: number };

/** Name without extension and without a trailing take or segment number: "Keynote_0003.mov" → "Keynote". */
export function nameStem(name: string): string {
  return name.replace(/\.[^.]+$/, '').replace(/[ _-]*\d+$/, '');
}

function groupFiles(files: ProbedFile[]): { kind: RecordingKind; files: RecordingFile[]; birthtimeMs: number }[] {
  const byDir = new Map<string, ProbedFile[]>();
  for (const f of files) {
    const d = dirname(f.path);
    byDir.set(d, [...(byDir.get(d) ?? []), f]);
  }
  const out: { kind: RecordingKind; files: RecordingFile[]; birthtimeMs: number }[] = [];
  for (const list of byDir.values()) {
    list.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
    const used = new Set<ProbedFile>();

    // Continuations first: a chain where each file starts where the previous one ended.
    for (const f of list) {
      if (used.has(f)) continue;
      const chain = [f];
      let last = f;
      for (const g of list) {
        if (g === last || used.has(g) || chain.includes(g)) continue;
        if (nameStem(basename(g.path)) === nameStem(basename(last.path)) && follows(last.media, g.media)) {
          chain.push(g);
          last = g;
        }
      }
      if (chain.length > 1) {
        chain.forEach((c, i) => {
          used.add(c);
          c.role = i === 0 ? 'main' : 'continuation';
        });
        out.push({ kind: 'spanned', files: chain, birthtimeMs: chain[0].birthtimeMs });
      }
    }

    // Angles of one take: same start timecode, same length.
    const rest = list.filter((f) => !used.has(f));
    for (const f of rest) {
      if (used.has(f)) continue;
      const tc = f.media?.startTimecode;
      const dur = f.media?.duration;
      const angles = tc && dur ? rest.filter((g) => !used.has(g) && g.media?.startTimecode === tc && g.media.duration !== null && Math.abs(g.media.duration - dur) <= 1) : [f];
      if (angles.length > 1) {
        // The program feed, when one is named so, leads; otherwise the first by name.
        angles.sort((a, b) => Number(/pgm|program/i.test(basename(b.path))) - Number(/pgm|program/i.test(basename(a.path))) || a.path.localeCompare(b.path));
        angles.forEach((a, i) => {
          used.add(a);
          a.role = i === 0 ? 'main' : 'angle';
        });
        out.push({ kind: 'multicam', files: angles, birthtimeMs: angles[0].birthtimeMs });
      } else {
        used.add(f);
        out.push({ kind: 'clip', files: [f], birthtimeMs: f.birthtimeMs });
      }
    }
  }
  return out;
}

function follows(a: MediaInfo | null, b: MediaInfo | null): boolean {
  if (!a?.startTimecode || !b?.startTimecode || !a.fps || !a.duration || a.fps !== b.fps) return false;
  const aStart = timecodeToFrames(a.startTimecode, a.fps);
  const bStart = timecodeToFrames(b.startTimecode, b.fps!);
  if (aStart === null || bStart === null) return false;
  const aEnd = aStart + Math.round(a.duration * a.fps);
  return Math.abs(bStart - aEnd) <= 1;
}

function buildRecording(volume: Volume, kind: RecordingKind, files: RecordingFile[], birthtimeMs: number): Recording {
  const main = files[0];
  const media = main.media;
  const fileDate = new Date(birthtimeMs || main.mtimeMs).toISOString();
  const duration =
    kind === 'spanned' ? files.reduce((n, f) => n + (f.media?.duration ?? 0), 0) || null : (media?.duration ?? null);
  let typeLabel = media?.label ?? `${extname(main.path).slice(1).toUpperCase()} (unreadable)`;
  if (kind === 'multicam') typeLabel += `, ${files.length} angles`;
  if (kind === 'spanned') typeLabel += `, ${files.length} files`;
  return {
    id: createHash('sha1').update(`${volume.id}\0${main.relPath}`).digest('hex').slice(0, 16),
    volumeId: volume.id,
    kind,
    title: basename(main.path).replace(/\.[^.]+$/, ''),
    files: [...files],
    size: files.reduce((n, f) => n + f.size, 0),
    date: media?.createdAt ?? fileDate,
    dateSource: media?.createdAt ? 'metadata' : 'file',
    duration,
    typeLabel,
    startTimecode: media?.startTimecode ?? null,
    thumbnails: [],
    unverifiedContainer: files.some((f) => f.role !== 'sidecar' && f.role !== 'frames' && !f.media)
  };
}
