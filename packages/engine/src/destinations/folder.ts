// A folder on this computer or a network share. During the source read the engine writes straight into it, so a
// folder destination costs no extra read of the drive. Each file is written under a temporary name, read back,
// re-hashed and only then given its final name.

import { mkdir, statfs } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { verifiedCopy } from '../copy.js';
import { writeFileAtomic } from '../fsutil.js';
import type { HashAlgo } from '../hash.js';
import type { DestinationDriver, DestinationPreset, SendContext, SendFile, SendResult } from './types.js';

export class FolderDestination implements DestinationDriver {
  constructor(readonly preset: DestinationPreset) {
    if (preset.kind !== 'folder' || typeof preset.config.path !== 'string') throw new Error('A folder destination needs config.path');
  }

  get root(): string {
    return this.preset.config.path as string;
  }

  nativeHashes(): HashAlgo[] {
    return [];
  }

  localRoot(): string {
    return this.root;
  }

  async prepare(totalBytes: number): Promise<void> {
    try {
      await mkdir(this.root, { recursive: true });
    } catch {
      throw new Error(`Can't reach ${this.root}. Check the drive or network share is connected.`);
    }
    try {
      const s = await statfs(this.root);
      const free = s.bavail * s.bsize;
      if (free < totalBytes) throw new Error(`${this.preset.name} has ${Math.floor(free / 1e9)} GB free and this transfer needs ${Math.ceil(totalBytes / 1e9)} GB.`);
    } catch (err) {
      if (err instanceof Error && err.message.includes('GB free')) throw err;
      // Some network shares cannot report free space. The copy will fail cleanly if it runs out.
    }
  }

  async send(file: SendFile, ctx: SendContext): Promise<SendResult> {
    const target = join(this.root, ...file.relPath.split('/'));
    const res = await verifiedCopy(file.localPath, [target], {
      existing: 'overwrite',
      signal: ctx.signal,
      onProgress: (p) => p.stage === 'reading' && ctx.onProgress(p.bytes)
    });
    if (res.hashes.sha256 !== file.hashes.sha256) {
      throw new Error(`${file.relPath} changed between staging and delivery`);
    }
    return { remoteHashes: { sha256: res.hashes.sha256 } };
  }

  async writeFile(relPath: string, data: string | Uint8Array): Promise<void> {
    const p = join(this.root, ...relPath.split('/'));
    await mkdir(dirname(p), { recursive: true });
    await writeFileAtomic(p, data);
  }
}
