// A fake cloud destination that keeps uploads in memory and reports the hashes of what it stored.

import { readFile } from 'node:fs/promises';
import {
  DEFAULT_MODIFICATIONS,
  MultiHasher,
  compareHashes,
  type DestinationDriver,
  type DestinationPreset,
  type HashAlgo,
  type SendContext,
  type SendFile,
  type SendResult
} from '../src/index.js';

export class FakeCloud implements DestinationDriver {
  readonly stored = new Map<string, Buffer>();
  readonly texts = new Map<string, string>();
  /** Corrupt the next N uploads, to test that a bad upload is caught and retried. */
  corruptNext = 0;
  /** Fail the next N uploads with a network-style error. */
  failNext = 0;
  sends = 0;
  checkpointsSeen: unknown[] = [];

  constructor(readonly preset: DestinationPreset, private readonly algo: HashAlgo = 'sha1') {}

  nativeHashes(): HashAlgo[] {
    return [this.algo];
  }
  localRoot(): string | null {
    return null;
  }
  async prepare(): Promise<void> {}

  async send(file: SendFile, ctx: SendContext): Promise<SendResult> {
    this.sends++;
    this.checkpointsSeen.push(ctx.checkpoint);
    await ctx.saveCheckpoint({ started: true });
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error('ECONNRESET');
    }
    let data = await readFile(file.localPath);
    if (this.corruptNext > 0) {
      this.corruptNext--;
      data = Buffer.from(data);
      data[0] ^= 0xff;
    }
    ctx.onProgress(data.length);
    this.stored.set(file.relPath, data);
    const h = new MultiHasher([this.algo]);
    h.update(data);
    const remote = h.digest();
    const remoteHashes = { [this.algo]: remote[this.algo] };
    if (compareHashes(file.hashes, remoteHashes)) throw new Error(`${file.relPath}: ${this.algo} mismatch after upload`);
    return { remoteId: `id-${this.stored.size}`, remoteHashes };
  }

  async writeFile(relPath: string, data: string | Uint8Array): Promise<void> {
    this.texts.set(relPath, Buffer.from(data).toString());
  }
}

export function preset(over: Partial<DestinationPreset> & Pick<DestinationPreset, 'id' | 'kind'>): DestinationPreset {
  return {
    name: over.id,
    config: {},
    capBytes: null,
    partBytes: null,
    ...over,
    modifications: { ...DEFAULT_MODIFICATIONS, ...(over.modifications ?? {}) }
  };
}
