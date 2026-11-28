// What a destination is. Each kind (folder, Box, Google, Microsoft) is a driver behind this one interface, so the
// transfer engine never changes when a destination is added.

import type { HashAlgo, Hashes } from '../hash.js';

export type DestinationKind = 'folder' | 'box' | 'gdrive' | 'onedrive';

/** How files land at a destination. A destination's own needs (a size cap) switch these on automatically. */
export interface Modifications {
  /** Cut recordings over partBytes into standalone, playable parts. */
  split: boolean;
  /** File name template, or null to keep the recorder's names. Tokens: {show} {date} {drive} {clip} {n}. */
  renameTemplate: string | null;
  /** Folder template under the destination root. Tokens: {show} {date} {drive}. */
  folderTemplate: string;
  sidecars: { sha256: boolean; md5: boolean };
  /** Also deliver a small H.264 copy of each recording, in a Proxies folder beside it, for offline editing. */
  proxies?: boolean;
  /** Keep an ASC MHL history in the delivery folder. Folder destinations only: the history is read and added to. */
  mhl?: boolean;
}

export const DEFAULT_MODIFICATIONS: Modifications = {
  split: false,
  renameTemplate: null,
  folderTemplate: '{date}',
  sidecars: { sha256: true, md5: false },
  proxies: false,
  mhl: false
};

export interface DestinationPreset {
  id: string;
  name: string;
  kind: DestinationKind;
  /** Kind-specific settings: a folder path, a Box folder id, a drive id. Never a secret. */
  config: Record<string, unknown>;
  /** Largest file the destination accepts, if it has a cap. */
  capBytes: number | null;
  /** Target size of split parts. Defaults a little under the cap. */
  partBytes: number | null;
  modifications: Modifications;
}

export interface SendFile {
  /** A verified local file: the staged copy or a split part. */
  localPath: string;
  /** Where it goes, relative to the destination root, with forward slashes. */
  relPath: string;
  size: number;
  /** From the source read (or the part's read-back). */
  hashes: Hashes;
}

export interface SendContext {
  signal: AbortSignal;
  /** Where an earlier attempt got to, as the driver saved it. */
  checkpoint: unknown;
  saveCheckpoint(c: unknown): Promise<void>;
  onProgress(bytes: number): void;
}

export interface SendResult {
  remoteId?: string;
  /** The destination's own hashes for the stored file, already compared against SendFile.hashes. */
  remoteHashes: Hashes;
}

export interface DestinationDriver {
  readonly preset: DestinationPreset;
  /** Hashes this destination confirms uploads with, computed during the source read. */
  nativeHashes(): HashAlgo[];
  /**
   * A local destination (a folder on this computer or the network) is written during the source read itself, so it
   * needs no staging. Returns its root on disk.
   */
  localRoot(): string | null;
  /** Checks the destination is reachable and has room. Throws with a plain message when not. */
  prepare(totalBytes: number): Promise<void>;
  /** Sends a verified local file and confirms it arrived intact. Must throw unless the destination's hash matches. */
  send(file: SendFile, ctx: SendContext): Promise<SendResult>;
  /** Writes a small file (manifest, sidecar, report). */
  writeFile(relPath: string, data: string | Uint8Array): Promise<void>;
  /** Things the operator should know before a transfer of this size starts, such as a daily upload allowance. */
  warnings?(totalBytes: number): Promise<string[]>;
  /** A link to the delivered folder, where the destination has one. */
  shareLink?(relFolder: string): Promise<string | null>;
}

/** The part size to use: the preset's, or 95% of the cap, rounded down to a whole MB. */
export function effectivePartBytes(p: DestinationPreset): number | null {
  if (!p.modifications.split) return null;
  const size = p.partBytes ?? (p.capBytes ? Math.floor((p.capBytes * 0.95) / 1e6) * 1e6 : null);
  if (size && p.capBytes && size > p.capBytes) return p.capBytes;
  return size;
}
