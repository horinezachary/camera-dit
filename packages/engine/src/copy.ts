// The verified copy. The source is read once and its bytes go to every target and every hasher together. Each
// target is written under a temporary name, flushed to disk, read back and re-hashed, and only renamed to its final
// name when that hash matches the source's. A file that has its final name has therefore been verified.

import { createReadStream } from 'node:fs';
import { access, mkdir, open, rename, rm, stat, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { compareHashes, hashFile, HASH_RECORD, MultiHasher, READ_CHUNK, type HashAlgo, type Hashes } from './hash.js';
import { partialName } from './fsutil.js';

export type CopyStage = 'reading' | 'verifying' | 'source-check';

export interface CopyProgress {
  stage: CopyStage;
  bytes: number;
  total: number;
  /** Which target is being read back, during 'verifying'. */
  target?: string;
}

export interface VerifiedCopyOptions {
  /** Hashes to compute from the source read, on top of SHA-256. */
  algos?: Iterable<HashAlgo>;
  /** Read the source a second time and compare, to catch a sled bridge returning bad data without an error. */
  sourceCheck?: boolean;
  /** What to do when a target already exists under its final name. */
  existing?: 'fail' | 'overwrite';
  signal?: AbortSignal;
  onProgress?: (p: CopyProgress) => void;
}

export interface VerifiedCopyResult {
  bytes: number;
  /** From the single source read. */
  hashes: Hashes;
  targets: string[];
}

export class HashMismatchError extends Error {
  constructor(
    readonly path: string,
    readonly algo: HashAlgo,
    readonly expected: string,
    readonly actual: string
  ) {
    super(`${algo} of ${path} does not match the source (expected ${expected}, got ${actual})`);
  }
}

export class TargetExistsError extends Error {
  constructor(readonly path: string) {
    super(`${path} already exists`);
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function verifiedCopy(source: string, targets: string[], opts: VerifiedCopyOptions = {}): Promise<VerifiedCopyResult> {
  if (targets.length === 0) throw new Error('verifiedCopy needs at least one target');
  const { size: total } = await stat(source);
  const existing = opts.existing ?? 'fail';
  for (const t of targets) {
    if (existing === 'fail' && (await exists(t))) throw new TargetExistsError(t);
  }

  const partials = targets.map(partialName);
  const handles: FileHandle[] = [];
  const hasher = new MultiHasher(opts.algos ?? []);
  try {
    for (const p of partials) {
      await mkdir(dirname(p), { recursive: true });
      handles.push(await open(p, 'w'));
    }
    // 'r' only: a source is never opened for writing.
    const stream = createReadStream(source, { flags: 'r', highWaterMark: READ_CHUNK, signal: opts.signal });
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      hasher.update(chunk);
      // Waiting for every write before reading on keeps memory flat when a target is slower than the source.
      await Promise.all(handles.map((h) => writeAll(h, chunk)));
      opts.onProgress?.({ stage: 'reading', bytes: hasher.bytes, total });
    }
    if (hasher.bytes !== total) throw new Error(`${source} changed size while it was read (${total} then ${hasher.bytes})`);
    for (const h of handles) await h.sync();
  } catch (err) {
    await Promise.all(handles.map((h) => h.close().catch(() => {})));
    await Promise.all(partials.map((p) => rm(p, { force: true })));
    throw err;
  }
  await Promise.all(handles.map((h) => h.close()));
  const hashes = hasher.digest();

  try {
    if (opts.sourceCheck) {
      const again = await hashFile(source, [HASH_RECORD], {
        signal: opts.signal,
        onProgress: (bytes) => opts.onProgress?.({ stage: 'source-check', bytes, total })
      });
      if (again[HASH_RECORD] !== hashes[HASH_RECORD]) {
        throw new HashMismatchError(source, HASH_RECORD, hashes[HASH_RECORD]!, again[HASH_RECORD]!);
      }
    }
    for (let i = 0; i < targets.length; i++) {
      const back = await hashFile(partials[i], [HASH_RECORD], {
        signal: opts.signal,
        onProgress: (bytes) => opts.onProgress?.({ stage: 'verifying', bytes, total, target: targets[i] })
      });
      if (back[HASH_RECORD] !== hashes[HASH_RECORD]) {
        throw new HashMismatchError(targets[i], HASH_RECORD, hashes[HASH_RECORD]!, back[HASH_RECORD]!);
      }
    }
  } catch (err) {
    await Promise.all(partials.map((p) => rm(p, { force: true })));
    throw err;
  }

  for (let i = 0; i < targets.length; i++) await rename(partials[i], targets[i]);
  return { bytes: total, hashes, targets };
}

async function writeAll(h: FileHandle, chunk: Buffer): Promise<void> {
  let off = 0;
  while (off < chunk.length) {
    const { bytesWritten } = await h.write(chunk, off, chunk.length - off);
    off += bytesWritten;
  }
}

/** Re-hashes a delivered file and checks it against hashes from the source read. */
export async function verifyFile(path: string, expected: Hashes, signal?: AbortSignal): Promise<void> {
  const algos = (Object.keys(expected) as HashAlgo[]).filter((a) => expected[a]);
  const actual = await hashFile(path, algos, { signal });
  const bad = compareHashes(expected, actual);
  if (bad) throw new HashMismatchError(path, bad, expected[bad]!, actual[bad]!);
}

export { compareHashes };
