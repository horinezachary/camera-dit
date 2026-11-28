// Microsoft's QuickXorHash, the hash OneDrive for Business and SharePoint report for a stored file. Computing it
// while the source is read lets the app confirm an upload without downloading the file again.
//
// The algorithm XORs each byte into a 160-bit ring at a position that advances 11 bits per byte, then XORs the
// total length into the last 8 bytes. It is a port of Microsoft's published reference, kept in BigInt for the
// 64-bit cells: the per-byte work is plain numbers, and only 160 cell updates happen per update() call.

const WIDTH = 160;
const SHIFT = 11;
const CELLS = 3; // (160 - 1) / 64 + 1
const MASK64 = (1n << 64n) - 1n;

export class QuickXorHash {
  private readonly cells: bigint[] = [0n, 0n, 0n];
  private shiftSoFar = 0;
  private length = 0n;

  update(data: Uint8Array): this {
    const size = data.length;
    if (size === 0) return this;
    // Every byte at the same position modulo 160 lands at the same bit offset, so XOR them together first in one
    // sequential pass, then fold the 160 results into the ring.
    const acc = new Uint8Array(WIDTH);
    for (let j = 0, k = 0; j < size; j++) {
      acc[k] ^= data[j];
      if (++k === WIDTH) k = 0;
    }
    let cell = Math.floor(this.shiftSoFar / 64);
    let offset = this.shiftSoFar % 64;
    const iterations = Math.min(size, WIDTH);
    for (let i = 0; i < iterations; i++) {
      const isLast = cell === CELLS - 1;
      const bitsInCell = isLast ? WIDTH % 64 : 64;
      const b = BigInt(acc[i]);
      if (offset <= bitsInCell - 8) {
        this.cells[cell] = (this.cells[cell] ^ (b << BigInt(offset))) & MASK64;
      } else {
        const next = isLast ? 0 : cell + 1;
        const low = bitsInCell - offset;
        this.cells[cell] = (this.cells[cell] ^ (b << BigInt(offset))) & MASK64;
        this.cells[next] = (this.cells[next] ^ (b >> BigInt(low))) & MASK64;
      }
      offset += SHIFT;
      while (offset >= bitsInCell) {
        cell = isLast ? 0 : cell + 1;
        offset -= bitsInCell;
      }
    }
    this.shiftSoFar = (this.shiftSoFar + SHIFT * (size % WIDTH)) % WIDTH;
    this.length += BigInt(size);
    return this;
  }

  /** The 20-byte digest. */
  digest(): Buffer {
    const out = Buffer.alloc(WIDTH / 8);
    const full = Buffer.alloc(8);
    for (let i = 0; i < CELLS; i++) {
      full.writeBigUInt64LE(this.cells[i]);
      full.copy(out, i * 8, 0, Math.min(8, out.length - i * 8));
    }
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(this.length & MASK64);
    for (let i = 0; i < 8; i++) out[WIDTH / 8 - 8 + i] ^= len[i];
    return out;
  }

  /** Base64, the form Microsoft Graph reports. */
  digestBase64(): string {
    return this.digest().toString('base64');
  }
}
