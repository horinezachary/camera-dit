// Sign-in tokens and app secrets, encrypted with a key the operating system keeps: on macOS Electron's safeStorage
// holds it in the Keychain, on Windows DPAPI ties it to the user's login. The encrypted blob lives in the app's data
// folder; without the key it is unreadable, so tokens never sit on disk in the clear.

import { readFile } from 'node:fs/promises';
import { writeFileAtomic, type SecretStore } from '@dit/engine';

export interface Cipher {
  available(): Promise<boolean>;
  encrypt(plain: string): Promise<Buffer>;
  decrypt(data: Buffer): Promise<string>;
}

export class EncryptedFileSecretStore implements SecretStore {
  private cache: Record<string, string> | null = null;
  private saving: Promise<void> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly cipher: Cipher
  ) {}

  private async all(): Promise<Record<string, string>> {
    if (this.cache) return this.cache;
    if (!(await this.cipher.available())) throw new Error('The system keychain is not available, so sign-ins cannot be stored safely.');
    try {
      this.cache = JSON.parse(await this.cipher.decrypt(await readFile(this.file))) as Record<string, string>;
    } catch {
      // No file yet, or one from another machine or user that this key can't open. Starting empty means signing in
      // again, which is safe.
      this.cache = {};
    }
    return this.cache;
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
