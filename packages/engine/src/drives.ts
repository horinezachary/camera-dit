// What the app remembers about each drive: the operator's label ("Deck 2 / Slot A") and which recordings have been
// delivered where, so a re-inserted drive shows what is already done. Kept in the app's data folder, never on the
// drive itself.

import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from './fsutil.js';

export interface DeliveryRecord {
  destinationId: string;
  destinationName: string;
  at: string;
  jobId: string;
}

interface DriveData {
  labels: Record<string, string>;
  /** volumeId → recordingId → deliveries */
  history: Record<string, Record<string, DeliveryRecord[]>>;
}

export class DriveRegistry {
  private data: DriveData = { labels: {}, history: {} };

  constructor(readonly file: string) {}

  async load(): Promise<void> {
    try {
      const d = JSON.parse(await readFile(this.file, 'utf8')) as Partial<DriveData>;
      this.data = { labels: d.labels ?? {}, history: d.history ?? {} };
    } catch {
      this.data = { labels: {}, history: {} };
    }
  }

  label(volumeId: string): string | undefined {
    return this.data.labels[volumeId];
  }

  async setLabel(volumeId: string, label: string | null): Promise<void> {
    if (label?.trim()) this.data.labels[volumeId] = label.trim();
    else delete this.data.labels[volumeId];
    await this.save();
  }

  deliveries(volumeId: string, recordingId: string): DeliveryRecord[] {
    return this.data.history[volumeId]?.[recordingId] ?? [];
  }

  async recordDelivery(volumeId: string, recordingId: string, rec: DeliveryRecord): Promise<void> {
    const vol = (this.data.history[volumeId] ??= {});
    const list = (vol[recordingId] ??= []);
    if (!list.some((r) => r.jobId === rec.jobId && r.destinationId === rec.destinationId)) list.push(rec);
    await this.save();
  }

  private async save(): Promise<void> {
    await writeFileAtomic(this.file, JSON.stringify(this.data, null, 2));
  }
}
