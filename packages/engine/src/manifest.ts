// The manifest written to every destination: a JSON record of every file and part with its size and hashes, plus
// checksum lists in the standard format so `shasum -a 256 -c` on macOS and Linux (or `certutil` on Windows) can
// check a delivery with no extra software.

import type { HashAlgo, Hashes } from './hash.js';
import type { Job, JobItem } from './jobs.js';
import { ENGINE_VERSION } from './version.js';

export interface ManifestFile {
  relPath: string;
  size: number;
  hashes: Hashes;
  remoteHashes?: Hashes;
  verified: boolean;
  /** Set on a recording's proxy; the recording's own files have no role. */
  role?: 'proxy';
}

export interface ManifestEntry {
  title: string;
  recordingId: string;
  source: { path: string; size: number; hashes: Hashes };
  split?: { partSize: number; parts: number; frameHash?: string };
  files: ManifestFile[];
}

export interface Manifest {
  format: 'camera-dit-manifest/1';
  tool: string;
  createdAt: string;
  jobId: string;
  show?: string;
  drive?: string;
  destination: string;
  /** Paths in files[] are relative to the folder the manifest sits in. */
  entries: ManifestEntry[];
}

export function buildManifest(job: Job, destinationId: string, destinationName: string, folder: string): Manifest {
  const strip = (p: string) => (folder && p.startsWith(`${folder}/`) ? p.slice(folder.length + 1) : p);
  return {
    format: 'camera-dit-manifest/1',
    tool: `camera-dit ${ENGINE_VERSION}`,
    createdAt: new Date().toISOString(),
    jobId: job.id,
    show: job.show,
    drive: job.driveLabel,
    destination: destinationName,
    entries: job.items
      .filter((it) => it.deliveries[destinationId]?.status === 'verified')
      .map((it: JobItem) => ({
        title: it.title,
        recordingId: it.recordingId,
        source: { path: it.sourcePath, size: it.size, hashes: it.sourceHashes ?? {} },
        ...(it.split ? { split: { partSize: it.split.partSize, parts: it.split.parts.length, frameHash: it.split.sourceFrameHash } } : {}),
        files: [...it.deliveries[destinationId].files, ...(it.deliveries[destinationId].proxy ? [it.deliveries[destinationId].proxy!] : [])].map((f, i, all) => ({
          relPath: strip(f.relPath),
          size: f.size,
          hashes: f.hashes,
          ...(f.remoteHashes ? { remoteHashes: f.remoteHashes } : {}),
          verified: f.verified,
          ...(it.deliveries[destinationId].proxy && i === all.length - 1 ? { role: 'proxy' as const } : {})
        }))
      }))
  };
}

/** Lines of `<hex>  <path>`, the format shasum and md5sum read. */
export function checksumList(m: Manifest, algo: Extract<HashAlgo, 'sha256' | 'md5' | 'sha1'>): string {
  const lines: string[] = [];
  for (const e of m.entries) for (const f of e.files) if (f.hashes[algo]) lines.push(`${f.hashes[algo]}  ${f.relPath}`);
  return lines.length ? `${lines.join('\n')}\n` : '';
}

/** The one-line sidecar beside a delivered file. */
export function sidecarLine(hash: string, fileName: string): string {
  return `${hash}  ${fileName}\n`;
}
