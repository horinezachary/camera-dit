// The job store. Every job, file, part and upload checkpoint is written down as it happens, so quitting the app, a
// crash, a sleeping Mac or a dropped network all resume from the last confirmed step. One JSON file per job,
// written atomically: a job file is always either the old state or the new one.

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Hashes } from './hash.js';
import { writeFileAtomic } from './fsutil.js';

export type JobStatus = 'queued' | 'running' | 'paused' | 'done' | 'failed' | 'cancelled';
export type DeliveryStatus = 'pending' | 'sending' | 'verifying' | 'verified' | 'failed' | 'skipped';

/** One file as it lands at a destination: a whole recording or one split part. */
export interface DeliveredFile {
  /** Path relative to the destination's root folder. */
  relPath: string;
  size: number;
  hashes: Hashes;
  /** The destination's own id for it (a Box file id, say), once uploaded. */
  remoteId?: string;
  /** Hashes the destination reported for the stored file. */
  remoteHashes?: Hashes;
  verified: boolean;
}

export interface Delivery {
  status: DeliveryStatus;
  /** Where the whole file lands, relative to the destination root. Chosen once so a resume writes the same place. */
  plannedRelPath?: string;
  files: DeliveredFile[];
  /** Destination-specific resume state, such as an upload session id and the parts it has. */
  checkpoint?: unknown;
  error?: string;
  attempts: number;
  /** Where the proxy lands, relative to the destination root. Chosen once, like plannedRelPath, and never a name already in use. */
  proxyPlannedRelPath?: string;
  /** The recording's proxy at this destination, when the preset asks for proxies. */
  proxy?: DeliveredFile;
  proxyCheckpoint?: unknown;
  /** Why no proxy was delivered. A missing proxy never fails the recording itself. */
  proxyError?: string;
}

export interface SplitPart {
  index: number;
  /** Where the part is staged on local disk. */
  path: string;
  name: string;
  size: number;
  hashes: Hashes;
  startTimecode?: string;
}

export interface JobItem {
  id: string;
  recordingId: string;
  title: string;
  /** For the report: the recording's card details. */
  recordingTitle?: string;
  typeLabel?: string;
  duration?: number | null;
  thumbnail?: string;
  sourcePath: string;
  size: number;
  /** What the scan learned about the file; decides whether and how it can be split. */
  media?: { container: string; videoCodec: string | null; intraOnly: boolean; fps: number | null; startTimecode: string | null };
  /** From the single source read. Present once the source has been read. */
  sourceHashes?: Hashes;
  /** Verified local copy that uploads run from. */
  stagedPath?: string;
  split?: {
    partSize: number;
    parts: SplitPart[];
    /** Hash over every frame and audio sample in order; must match between source and parts. */
    sourceFrameHash?: string;
    partsFrameHash?: string;
    verified: boolean;
  };
  /** The proxy, made once in staging from the verified copy and hashed there. */
  proxy?: { path: string; size: number; hashes: Hashes };
  deliveries: Record<string, Delivery>;
  error?: string;
}

export interface Job {
  id: string;
  createdAt: string;
  updatedAt: string;
  status: JobStatus;
  /** Higher runs first. */
  priority: number;
  show?: string;
  driveLabel?: string;
  volumeId?: string;
  destinationIds: string[];
  items: JobItem[];
  error?: string;
  /** Files already listed in each destination's ASC MHL history, with their MD5, so a retry adds only what's new. */
  mhl?: Record<string, Record<string, string>>;
}

export type NewJob = Omit<Job, 'id' | 'createdAt' | 'updatedAt' | 'status' | 'priority' | 'items'> & {
  priority?: number;
  items: Omit<JobItem, 'id' | 'deliveries'>[];
};

export class JobStore {
  private readonly jobs = new Map<string, Job>();
  private loaded = false;

  constructor(readonly dir: string) {}

  async load(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    for (const name of await readdir(this.dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const job = JSON.parse(await readFile(join(this.dir, name), 'utf8')) as Job;
        // A job that was running when the app stopped resumes as queued: its checkpoints say where to pick up.
        if (job.status === 'running') job.status = 'queued';
        this.jobs.set(job.id, job);
      } catch {
        // A file we cannot read is left alone for a person to look at, never deleted.
      }
    }
    this.loaded = true;
  }

  list(): Job[] {
    this.assertLoaded();
    return [...this.jobs.values()].sort((a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt));
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  async create(input: NewJob): Promise<Job> {
    this.assertLoaded();
    const now = new Date().toISOString();
    const job: Job = {
      ...input,
      id: randomUUID(),
      createdAt: now,
      updatedAt: now,
      status: 'queued',
      priority: input.priority ?? 0,
      items: input.items.map((it) => ({
        ...it,
        id: randomUUID(),
        deliveries: Object.fromEntries(input.destinationIds.map((d) => [d, { status: 'pending', files: [], attempts: 0 } satisfies Delivery]))
      }))
    };
    this.jobs.set(job.id, job);
    await this.save(job);
    return job;
  }

  /** Changes a job and writes it down before returning. */
  async update(id: string, change: (job: Job) => void): Promise<Job> {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`No job ${id}`);
    change(job);
    job.updatedAt = new Date().toISOString();
    await this.save(job);
    return job;
  }

  async remove(id: string): Promise<void> {
    this.jobs.delete(id);
    await this.writing.get(id)?.catch(() => {});
    await rm(join(this.dir, `${id}.json`), { force: true });
  }

  private readonly writing = new Map<string, Promise<void>>();

  /**
   * Writes are queued per job so they land in order. The snapshot is taken when the write runs, so a burst of
   * changes ends with the newest state on disk.
   */
  private save(job: Job): Promise<void> {
    const prev = this.writing.get(job.id) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => (this.jobs.has(job.id) ? writeFileAtomic(join(this.dir, `${job.id}.json`), JSON.stringify(job, null, 2)) : undefined));
    this.writing.set(job.id, next);
    void next.finally(() => this.writing.get(job.id) === next && this.writing.delete(job.id)).catch(() => {});
    return next;
  }

  private assertLoaded(): void {
    if (!this.loaded) throw new Error('JobStore.load() first');
  }
}
