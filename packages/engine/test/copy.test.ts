import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { TargetExistsError, verifiedCopy, verifyFile, HashMismatchError } from '../src/index.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dit-copy-'));
});

describe('verifiedCopy', () => {
  it('copies to several targets in one read and verifies each', async () => {
    const data = randomBytes(6 * 1024 * 1024 + 5);
    const src = join(dir, 'src.mov');
    await writeFile(src, data);
    const before = await stat(src);
    const stages = new Set<string>();
    const res = await verifiedCopy(src, [join(dir, 'a', 'clip.mov'), join(dir, 'b', 'deep', 'clip.mov')], {
      algos: ['md5', 'sha1'],
      sourceCheck: true,
      onProgress: (p) => stages.add(p.stage)
    });
    expect(res.hashes.sha256).toBe(createHash('sha256').update(data).digest('hex'));
    expect(res.hashes.md5).toBe(createHash('md5').update(data).digest('hex'));
    for (const t of res.targets) expect(Buffer.compare(await readFile(t), data)).toBe(0);
    expect([...stages].sort()).toEqual(['reading', 'source-check', 'verifying']);
    expect((await readdir(join(dir, 'a'))).filter((n) => n.endsWith('.ditpart'))).toEqual([]);
    // The source is untouched.
    expect((await stat(src)).mtimeMs).toBe(before.mtimeMs);
  });

  it('works from a read-only source', async () => {
    const src = join(dir, 'ro.mov');
    await writeFile(src, 'hello');
    await chmod(src, 0o444);
    const res = await verifiedCopy(src, [join(dir, 'out.mov')]);
    expect(res.bytes).toBe(5);
  });

  it('refuses to overwrite unless asked', async () => {
    const src = join(dir, 's');
    await writeFile(src, 'new');
    const t = join(dir, 't');
    await writeFile(t, 'old');
    await expect(verifiedCopy(src, [t])).rejects.toBeInstanceOf(TargetExistsError);
    expect(await readFile(t, 'utf8')).toBe('old');
    await verifiedCopy(src, [t], { existing: 'overwrite' });
    expect(await readFile(t, 'utf8')).toBe('new');
  });

  it('leaves no partial file when the copy is cancelled', async () => {
    const src = join(dir, 'big');
    await writeFile(src, randomBytes(20 * 1024 * 1024));
    const ac = new AbortController();
    const p = verifiedCopy(src, [join(dir, 'out', 'big')], {
      signal: ac.signal,
      onProgress: (pr) => {
        if (pr.bytes > 4 * 1024 * 1024) ac.abort();
      }
    });
    await expect(p).rejects.toThrow();
    expect(await readdir(join(dir, 'out'))).toEqual([]);
  });
});

describe('verifyFile', () => {
  it('passes a matching file and names the hash that differs', async () => {
    const f = join(dir, 'f');
    await writeFile(f, 'abc');
    const sha256 = createHash('sha256').update('abc').digest('hex');
    await verifyFile(f, { sha256 });
    await expect(verifyFile(f, { sha256: sha256.replace(/^./, '0') })).rejects.toBeInstanceOf(HashMismatchError);
  });
});
