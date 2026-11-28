// Sign-in tokens and app secrets, encrypted with a key the operating system keeps: on macOS Electron's safeStorage
// holds it in the Keychain, on Windows DPAPI ties it to the user's login. The encrypted blob lives in the app's data
// folder; without the key it is unreadable, so tokens never sit on disk in the clear.

import { access, readFile, rm } from 'node:fs/promises';
import { writeFileAtomic, type SecretStore } from '@dit/engine';

export interface Cipher {
  available(): Promise<boolean>;
  encrypt(plain: string): Promise<Buffer>;
  decrypt(data: Buffer): Promise<string>;
}

/** A file saved under an older key, read once and moved into the current one. */
export interface LegacySecrets {
  file: string;
  /** The file's text, decrypted with the old key. */
  read(): Promise<string>;
}

export interface SecretStoreEvents {
  /**
   * Opening the saved sign-ins is taking a while, which on a Mac means the Keychain is asking the operator for
   * permission. Called with false once it is answered.
   */
  waiting?(waiting: boolean): void;
  /** Sign-ins were saved but couldn't be opened (permission refused, or another machine's key), so they start empty. */
  lost?(): void;
}

export interface SecretStoreOptions {
  legacy?: LegacySecrets;
  /** How long opening may take before it counts as waiting on the operator. */
  slowMs?: number;
}

export class EncryptedFileSecretStore implements SecretStore {
  private loading: Promise<Record<string, string>> | null = null;
  private saving: Promise<void> = Promise.resolve();
  /** Set by the app once it can show these to the operator. */
  events: SecretStoreEvents = {};

  constructor(
    private readonly file: string,
    private readonly cipher: Cipher,
    private readonly opts: SecretStoreOptions = {}
  ) {}

  private all(): Promise<Record<string, string>> {
    // Every caller shares one load, so the keychain is asked once even when several reads start together.
    this.loading ??= this.load().catch((err: unknown) => {
      this.loading = null;
      throw err;
    });
    return this.loading;
  }

  private async load(): Promise<Record<string, string>> {
    if (!(await this.cipher.available())) throw new Error('The system keychain is not available, so sign-ins cannot be stored safely.');
    let slow = false;
    const timer = setTimeout(() => {
      slow = true;
      this.events.waiting?.(true);
    }, this.opts.slowMs ?? 2000);
    try {
      return await this.open();
    } finally {
      clearTimeout(timer);
      if (slow) this.events.waiting?.(false);
    }
  }

  private async open(): Promise<Record<string, string>> {
    const saved = await readFile(this.file).catch(() => null);
    if (saved) return this.parse(() => this.cipher.decrypt(saved));
    const legacy = this.opts.legacy;
    if (!legacy || !(await exists(legacy.file))) return {};
    const all = await this.parse(() => legacy.read());
    // Saved under the current key before the old file goes, so nothing is lost if the app stops in between. Moving
    // is tried once: if the old key was refused, asking again on every launch would only nag.
    await this.persist(all);
    await rm(legacy.file, { force: true });
    return all;
  }

  private async parse(decrypt: () => Promise<string>): Promise<Record<string, string>> {
    try {
      return JSON.parse(await decrypt()) as Record<string, string>;
    } catch {
      // A key that was refused or belongs to another machine or user. Starting empty means signing in again, which
      // is safe.
      this.events.lost?.();
      return {};
    }
  }

  async get(key: string): Promise<string | null> {
    return (await this.all())[key] ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    const all = await this.all();
    all[key] = value;
    await this.persist(all);
  }

  async delete(key: string): Promise<void> {
    const all = await this.all();
    delete all[key];
    await this.persist(all);
  }

  async keys(prefix = ''): Promise<string[]> {
    return Object.keys(await this.all()).filter((k) => k.startsWith(prefix));
  }

  private persist(all: Record<string, string>): Promise<void> {
    const plain = JSON.stringify(all);
    // Saves run one after another so an older version can never land after a newer one.
    this.saving = this.saving.then(async () => writeFileAtomic(this.file, await this.cipher.encrypt(plain)));
    return this.saving;
  }
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false
  );
}
