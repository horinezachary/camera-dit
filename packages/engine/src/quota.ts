// Counts what each signed-in account has uploaded recently, for services with a daily upload allowance. Google
// lets one account upload 750 GB a day across My Drive and every shared drive, and says nothing about how much is
// left, so the app keeps its own count. Uploads made outside the app are not counted, so the figure is a floor.
//
// Bytes are kept in one-minute buckets so a busy day is a few hundred entries, and saved to disk so a restart
// does not forget them.

import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from './fsutil.js';

const DAY_MS = 24 * 3600 * 1000;
const BUCKET_MS = 60 * 1000;

export class UploadLedger {
  private readonly buckets = new Map<string, [number, number][]>();
  private saveTimer: NodeJS.Timeout | null = null;
  private saving: Promise<void> = Promise.resolve();

  constructor(
    /** JSON file to keep counts in, or null to keep them in memory only. */
    private readonly file: string | null,
    readonly windowMs = DAY_MS
  ) {}

  async load(): Promise<void> {
    if (!this.file) return;
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as Record<string, [number, number][]>;
      for (const [k, v] of Object.entries(raw)) if (Array.isArray(v)) this.buckets.set(k, v);
    } catch {
      /* first run, or an unreadable file: start counting from zero */
    }
  }

  add(account: string, bytes: number, at = Date.now()): void {
    if (bytes <= 0) return;
    const minute = Math.floor(at / BUCKET_MS) * BUCKET_MS;
    const list = this.prune(account, at);
    const last = list[list.length - 1];
    if (last && last[0] === minute) last[1] += bytes;
    else list.push([minute, bytes]);
    this.scheduleSave();
  }

  /** Bytes uploaded by this account within the window. */
  used(account: string, now = Date.now()): number {
    return this.prune(account, now).reduce((n, [, b]) => n + b, 0);
  }

  /** When enough of the window's uploads age out to leave room for `need` bytes under `limit`. Null if there is room now. */
  roomAt(account: string, need: number, limit: number, now = Date.now()): Date | null {
    const list = this.prune(account, now);
    let used = list.reduce((n, [, b]) => n + b, 0);
    if (used + need <= limit) return null;
    for (const [minute, b] of list) {
      used -= b;
      if (used + need <= limit) return new Date(minute + BUCKET_MS + this.windowMs);
    }
    // More than a whole day's allowance: it can start once the window is clear, and Google finishes an upload that
    // is already under way.
    return new Date((list[list.length - 1]?.[0] ?? now) + BUCKET_MS + this.windowMs);
  }

  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      this.save();
    }
    await this.saving;
  }

  private prune(account: string, now: number): [number, number][] {
    const list = this.buckets.get(account) ?? [];
    const keep = list.filter(([m]) => m + BUCKET_MS > now - this.windowMs);
    this.buckets.set(account, keep);
    return keep;
  }

  private scheduleSave(): void {
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, 2000);
    this.saveTimer.unref?.();
  }

  private save(): void {
    if (!this.file) return;
    const file = this.file;
    const data = JSON.stringify(Object.fromEntries(this.buckets));
    this.saving = this.saving.then(() => writeFileAtomic(file, data)).catch(() => {});
  }
}
