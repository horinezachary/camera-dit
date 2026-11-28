// Hashing. Every hash a transfer needs is computed from the same bytes in one read: SHA-256 is the hash of record,
// SHA-1 is what Box checks, QuickXorHash is what OneDrive and SharePoint report, and MD5 is an optional sidecar for
// clients who ask for it.

import { createHash, type Hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { QuickXorHash } from './quickxor.js';

export type HashAlgo = 'sha256' | 'sha1' | 'md5' | 'quickxor';

/** Hex for SHA and MD5, base64 for QuickXorHash (the forms the services report). */
export type Hashes = Partial<Record<HashAlgo, string>>;

export const HASH_RECORD: HashAlgo = 'sha256';

export class MultiHasher {
  private readonly crypto = new Map<HashAlgo, Hash>();
  private quick: QuickXorHash | null = null;
  bytes = 0;

  constructor(algos: Iterable<HashAlgo>) {
    for (const a of new Set([HASH_RECORD, ...algos])) {
      if (a === 'quickxor') this.quick = new QuickXorHash();
      else this.crypto.set(a, createHash(a));
    }
  }

  update(chunk: Uint8Array): void {
    for (const h of this.crypto.values()) h.update(chunk);
    this.quick?.update(chunk);
    this.bytes += chunk.length;
  }

  digest(): Hashes {
    const out: Hashes = {};
    for (const [a, h] of this.crypto) out[a] = h.digest('hex');
    if (this.quick) out.quickxor = this.quick.digestBase64();
    return out;
  }
}

export const READ_CHUNK = 4 * 1024 * 1024;

export interface HashFileOptions {
  start?: number;
  /** Inclusive, like fs.createReadStream. */
  end?: number;
  signal?: AbortSignal;
  onProgress?: (bytes: number) => void;
}

/** Hashes a file, or a byte range of it, reading it once. */
export async function hashFile(path: string, algos: Iterable<HashAlgo>, opts: HashFileOptions = {}): Promise<Hashes & { bytes: number }> {
  const hasher = new MultiHasher(algos);
  const stream = createReadStream(path, { start: opts.start, end: opts.end, highWaterMark: READ_CHUNK, signal: opts.signal });
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    hasher.update(chunk);
    opts.onProgress?.(hasher.bytes);
  }
  return { ...hasher.digest(), bytes: hasher.bytes };
}

/**
 * The algorithms both sides know, compared. Returns the first one that differs, or null when every shared one
 * matches. Throws when they share none, so a check can never pass by comparing nothing.
 */
export function compareHashes(expected: Hashes, actual: Hashes): HashAlgo | null {
  const shared = (Object.keys(expected) as HashAlgo[]).filter((a) => expected[a] && actual[a]);
  if (shared.length === 0) throw new Error('No hash in common to compare');
  for (const a of shared) {
    const e = expected[a]!;
    const v = actual[a]!;
    const same = a === 'quickxor' ? e === v : e.toLowerCase() === v.toLowerCase();
    if (!same) return a;
  }
  return null;
}
