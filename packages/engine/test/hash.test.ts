import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compareHashes, hashFile, MultiHasher, QuickXorHash } from '../src/index.js';

/** QuickXorHash straight from its definition: bit b of byte n toggles bit (11n + b) mod 160, then the length. */
function naiveQuickXor(data: Uint8Array): string {
  const ring = new Uint8Array(160);
  for (let n = 0; n < data.length; n++) {
    for (let b = 0; b < 8; b++) if ((data[n] >> b) & 1) ring[(11 * n + b) % 160] ^= 1;
  }
  const out = Buffer.alloc(20);
  for (let i = 0; i < 160; i++) if (ring[i]) out[i >> 3] |= 1 << (i & 7);
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(data.length));
  for (let i = 0; i < 8; i++) out[12 + i] ^= len[i];
  return out.toString('base64');
}

describe('QuickXorHash', () => {
  it('matches known values', () => {
    expect(new QuickXorHash().digestBase64()).toBe('AAAAAAAAAAAAAAAAAAAAAAAAAAA=');
    expect(new QuickXorHash().update(Buffer.from('J')).digestBase64()).toBe('SgAAAAAAAAAAAAAAAQAAAAAAAAA=');
  });

  it('matches the definition for many lengths', () => {
    for (const n of [1, 2, 7, 8, 19, 20, 159, 160, 161, 320, 1000, 4099]) {
      const data = randomBytes(n);
      expect(new QuickXorHash().update(data).digestBase64(), `length ${n}`).toBe(naiveQuickXor(data));
    }
  });

  it('gives the same result however the input is chunked', () => {
    const data = randomBytes(10_000);
    const whole = new QuickXorHash().update(data).digestBase64();
    for (const step of [1, 3, 64, 159, 160, 161, 997]) {
      const q = new QuickXorHash();
      for (let i = 0; i < data.length; i += step) q.update(data.subarray(i, i + step));
      expect(q.digestBase64(), `chunks of ${step}`).toBe(whole);
    }
  });
});

describe('MultiHasher', () => {
  it('always includes SHA-256 and computes each requested hash', () => {
    const data = randomBytes(5000);
    const h = new MultiHasher(['md5', 'sha1', 'quickxor']);
    h.update(data.subarray(0, 1234));
    h.update(data.subarray(1234));
    const d = h.digest();
    expect(d.sha256).toBe(createHash('sha256').update(data).digest('hex'));
    expect(d.sha1).toBe(createHash('sha1').update(data).digest('hex'));
    expect(d.md5).toBe(createHash('md5').update(data).digest('hex'));
    expect(d.quickxor).toBe(naiveQuickXor(data));
    expect(h.bytes).toBe(5000);
  });
});

describe('hashFile', () => {
  it('hashes a whole file and a byte range', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dit-hash-'));
    const data = randomBytes(9 * 1024 * 1024 + 17);
    const path = join(dir, 'a.bin');
    await writeFile(path, data);
    const all = await hashFile(path, ['sha1']);
    expect(all.sha256).toBe(createHash('sha256').update(data).digest('hex'));
    expect(all.bytes).toBe(data.length);
    const part = await hashFile(path, [], { start: 100, end: 199 });
    expect(part.sha256).toBe(createHash('sha256').update(data.subarray(100, 200)).digest('hex'));
  });
});

describe('compareHashes', () => {
  it('compares only shared hashes and refuses to compare nothing', () => {
    expect(compareHashes({ sha256: 'AB', sha1: 'x' }, { sha256: 'ab' })).toBeNull();
    expect(compareHashes({ sha256: 'ab' }, { sha256: 'cd' })).toBe('sha256');
    expect(() => compareHashes({ sha256: 'ab' }, { md5: 'cd' })).toThrow();
  });
});
