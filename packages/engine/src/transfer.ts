// The transfer runner. For each job it:
//
// 1. Reads each source file once. The bytes go to every folder destination that takes the whole file, to a local
//    staging copy when anything else needs it, and to every hasher the job needs. Each copy is read back and
//    checked before it gets its final name. When the last file has been read the drive is released.
// 2. Splits recordings that are over a destination's cap into standalone, playable parts (see split.ts).
// 3. Sends staged files and parts to the other destinations, one queue per destination, so uploads for one
//    recording overlap with reading the next. Each send is confirmed by the destination's own hash.
// 4. Writes checksum sidecars and a manifest to each destination, then marks the job done.
//
// Every step is written to the job store as it completes, so a stopped job picks up where it left off. Nothing is
// marked delivered until its hash check has passed.

import { EventEmitter } from 'node:events';
import { access, mkdir, rm, statfs } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { TargetExistsError, verifiedCopy } from './copy.js';
import type { DestinationDriver } from './destinations/types.js';
import { effectivePartBytes } from './destinations/types.js';
import { compareHashes, type HashAlgo, type Hashes } from './hash.js';
import type { Delivery, DeliveredFile, Job, JobItem, JobStore, SplitPart } from './jobs.js';
import { buildManifest, checksumList, sidecarLine } from './manifest.js';
import { expandFolder, expandName, joinRel, localDate, uniqueName, type NameContext } from './naming.js';
import { renderReportHtml, reportBaseName, type ReportOptions } from './report.js';

export interface Splitter {
  /** Whether this file's format can be cut into playable parts. */
  canSplit(item: JobItem): boolean;
  /**
   * Cuts the staged file into parts no bigger than partBytes, hashes each part with algos, and checks that the
   * frames across the parts equal the source's. Throws if they do not.
   */
  split(
    item: JobItem,
    stagedPath: string,
    partBytes: number,
    algos: HashAlgo[],
    opts: { outDir: string; signal: AbortSignal; onProgress?: (done: number, total: number) => void }
  ): Promise<NonNullable<JobItem['split']>>;
}

export interface TransferOptions {
  stagingDir: string;
  /** Read each source a second time before releasing the drive. */
  sourceCheck?: boolean;
  maxAttempts?: number;
  retryDelayMs?: number;
  /** Jobs at once. Two jobs on the same drive never run together. */
  maxJobs?: number;
  splitter?: Splitter;
  /** Writes a branded transfer report to each destination when set. */
  report?: ReportOptions;
}

export type TransferStage = 'reading' | 'verifying' | 'source-check' | 'splitting' | 'sending';

export interface TransferProgress {
  jobId: string;
  itemId: string;
  destinationId?: string;
  stage: TransferStage;
  bytes: number;
  total: number;
}

/** Events: 'progress' (TransferProgress), 'job' (Job, on any state change), 'released' (Job), 'delivered' (Job, JobItem, destinationId), 'done' (Job). */
export class TransferRunner extends EventEmitter {
  private readonly running = new Map<string, AbortController>();
  private readonly destinations = new Map<string, DestinationDriver>();
  private stopped = false;
  private kick: (() => void) | null = null;

  constructor(
    private readonly store: JobStore,
    private readonly opts: TransferOptions
  ) {
    super();
  }

  setDestination(d: DestinationDriver): void {
    this.destinations.set(d.preset.id, d);
  }

  removeDestination(id: string): void {
    this.destinations.delete(id);
  }

  /** Starts the scheduler. Queued jobs (including ones that were running when the app stopped) begin. */
  start(): void {
    this.stopped = false;
    void this.loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const ac of this.running.values()) ac.abort(new Error('stopped'));
    this.kick?.();
    while (this.running.size) await new Promise((r) => setTimeout(r, 20));
  }

  /** Call after creating or changing a job. */
  poke(): void {
    this.kick?.();
  }

  async pause(jobId: string): Promise<void> {
    this.running.get(jobId)?.abort(new Error('paused'));
    await this.store.update(jobId, (j) => {
      if (j.status === 'queued' || j.status === 'running') j.status = 'paused';
    });
    this.emit('job', this.store.get(jobId));
  }

  async resume(jobId: string): Promise<void> {
    await this.store.update(jobId, (j) => {
      if (j.status === 'paused' || j.status === 'failed') {
        j.status = 'queued';
        j.error = undefined;
        for (const it of j.items) {
          for (const d of Object.values(it.deliveries)) {
            if (d.status === 'failed') {
              d.status = 'pending';
              d.attempts = 0;
              d.error = undefined;
            }
          }
        }
      }
    });
    this.emit('job', this.store.get(jobId));
    this.poke();
  }

  async cancel(jobId: string): Promise<void> {
    this.running.get(jobId)?.abort(new Error('cancelled'));
    await this.store.update(jobId, (j) => {
      if (j.status !== 'done') j.status = 'cancelled';
    });
    await rm(join(this.opts.stagingDir, jobId), { recursive: true, force: true });
    this.emit('job', this.store.get(jobId));
  }

  async setPriority(jobId: string, priority: number): Promise<void> {
    await this.store.update(jobId, (j) => (j.priority = priority));
    this.emit('job', this.store.get(jobId));
  }

  /** Resolves when the job leaves the running and queued states. For tests and the command line. */
  waitFor(jobId: string): Promise<Job> {
    return new Promise((resolve) => {
      const check = () => {
        const j = this.store.get(jobId);
        if (j && !['queued', 'running'].includes(j.status)) {
          this.off('job', check);
          resolve(j);
        }
      };
      this.on('job', check);
      check();
    });
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      const busyVolumes = new Set([...this.running.keys()].map((id) => this.store.get(id)?.volumeId).filter(Boolean));
      const max = this.opts.maxJobs ?? 4;
      for (const job of this.store.list()) {
        if (this.running.size >= max) break;
        if (job.status !== 'queued' || this.running.has(job.id)) continue;
        if (job.volumeId && busyVolumes.has(job.volumeId)) continue;
        if (job.volumeId) busyVolumes.add(job.volumeId);
        const ac = new AbortController();
        this.running.set(job.id, ac);
        void this.runJob(job.id, ac).finally(() => {
          this.running.delete(job.id);
          this.kick?.();
        });
      }
      await new Promise<void>((r) => {
        this.kick = r;
        setTimeout(r, 1000);
      });
    }
  }

  private dest(id: string): DestinationDriver {
    const d = this.destinations.get(id);
    if (!d) throw new Error(`Destination ${id} is not set up on this computer`);
    return d;
  }

  private nameContext(job: Job, n: number, original: string): NameContext {
    return { show: job.show, date: localDate(new Date(job.createdAt)), drive: job.driveLabel, clip: original.replace(/\.[^.]+$/, ''), n };
  }

  private folderFor(job: Job, destId: string): string {
    return expandFolder(this.dest(destId).preset.modifications.folderTemplate, this.nameContext(job, 0, ''));
  }

  private needsSplit(item: JobItem, destId: string): number | null {
    const part = effectivePartBytes(this.dest(destId).preset);
    return part && item.size > part ? part : null;
  }

  /** Every hash this job needs, so the single source read computes them all. */
  private algosFor(job: Job): HashAlgo[] {
    const set = new Set<HashAlgo>(['sha256']);
    for (const id of job.destinationIds) {
      const d = this.dest(id);
      for (const a of d.nativeHashes()) set.add(a);
      if (d.preset.modifications.sidecars.md5) set.add('md5');
    }
    return [...set];
  }

  private async update(job: Job, change: (j: Job) => void): Promise<Job> {
    const j = await this.store.update(job.id, change);
    this.emit('job', j);
    return j;
  }

  private async runJob(jobId: string, ac: AbortController): Promise<void> {
    let job = this.store.get(jobId)!;
    const signal = ac.signal;
    try {
      job = await this.update(job, (j) => {
        j.status = 'running';
        j.error = undefined;
      });
      for (const id of job.destinationIds) this.dest(id);
      await this.planNames(job);
      job = this.store.get(jobId)!;
      await this.checkSpace(job);

      const algos = this.algosFor(job);
      const chains = new Map<string, Promise<void>>(job.destinationIds.map((id) => [id, Promise.resolve()]));

      for (const item of job.items) {
        signal.throwIfAborted();
        await this.readSource(job, item, algos, signal);
        for (const destId of job.destinationIds) {
          const prev = chains.get(destId)!;
          chains.set(destId, prev.then(() => this.deliver(jobId, item.id, destId, algos, signal)));
        }
      }
      this.emit('released', this.store.get(jobId));

      await Promise.all(chains.values());
      signal.throwIfAborted();
      job = this.store.get(jobId)!;

      for (const destId of job.destinationIds) await this.writeManifest(job, destId);
      for (const destId of job.destinationIds) await this.writeReport(job, destId).catch((err) => this.emit('warning', job, `The report for ${this.dest(destId).preset.name} could not be written: ${err instanceof Error ? err.message : err}`));

      const failed = job.items.flatMap((it) => Object.entries(it.deliveries).filter(([, d]) => d.status === 'failed').map(([id, d]) => `${it.title} to ${this.dest(id).preset.name}: ${d.error}`));
      job = await this.update(job, (j) => {
        j.status = failed.length ? 'failed' : 'done';
        j.error = failed.length ? failed.join('\n') : undefined;
      });
      if (!failed.length) await rm(join(this.opts.stagingDir, jobId), { recursive: true, force: true });
      this.emit('done', job);
    } catch (err) {
      const reason = signal.aborted ? (signal.reason as Error)?.message : null;
      if (reason === 'paused' || reason === 'cancelled' || reason === 'stopped') {
        if (reason === 'stopped') await this.store.update(jobId, (j) => j.status === 'running' && (j.status = 'queued'));
        return;
      }
      await this.update(this.store.get(jobId)!, (j) => {
        j.status = 'failed';
        j.error = err instanceof Error ? err.message : String(err);
      });
    }
  }

  /** Chooses each delivered file's path once, avoiding names already at a folder destination. */
  private async planNames(job: Job): Promise<void> {
    const taken = new Map<string, Set<string>>(job.destinationIds.map((id) => [id, new Set<string>()]));
    for (const it of job.items) for (const [id, d] of Object.entries(it.deliveries)) if (d.plannedRelPath) taken.get(id)?.add(d.plannedRelPath.toLowerCase());
    const plans: [string, string, string][] = [];
    for (let i = 0; i < job.items.length; i++) {
      const it = job.items[i];
      for (const destId of job.destinationIds) {
        const del = it.deliveries[destId];
        if (del.plannedRelPath) continue;
        const d = this.dest(destId);
        const folder = this.folderFor(job, destId);
        const original = basename(it.sourcePath);
        let name = expandName(d.preset.modifications.renameTemplate, this.nameContext(job, i + 1, original), original);
        const set = taken.get(destId)!;
        const root = d.localRoot();
        for (;;) {
          name = uniqueName(name, new Set([...set].map((p) => p.split('/').pop()!)));
          const rel = joinRel(folder, name);
          if (root && (await exists(join(root, ...rel.split('/'))))) {
            set.add(rel.toLowerCase());
            continue;
          }
          set.add(rel.toLowerCase());
          plans.push([it.id, destId, rel]);
          break;
        }
      }
    }
    if (plans.length) {
      await this.update(job, (j) => {
        for (const [itemId, destId, rel] of plans) j.items.find((x) => x.id === itemId)!.deliveries[destId].plannedRelPath = rel;
      });
    }
  }

  private async checkSpace(job: Job): Promise<void> {
    const pending = job.items.filter((it) => !it.sourceHashes);
    const total = pending.reduce((n, it) => n + it.size, 0);
    for (const id of job.destinationIds) {
      const d = this.dest(id);
      await d.prepare(total);
      for (const w of (await d.warnings?.(total).catch(() => [])) ?? []) this.emit('warning', job, w);
    }
    const staged = pending.filter((it) => this.needsStaging(job, it)).reduce((n, it) => n + it.size * (job.destinationIds.some((d) => this.needsSplit(it, d)) ? 2 : 1), 0);
    if (staged > 0) {
      await mkdir(this.opts.stagingDir, { recursive: true });
      try {
        const s = await statfs(this.opts.stagingDir);
        if (s.bavail * s.bsize < staged) throw new Error(`The staging folder needs ${Math.ceil(staged / 1e9)} GB free and has ${Math.floor((s.bavail * s.bsize) / 1e9)} GB.`);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('The staging folder')) throw err;
      }
    }
  }

  /** True when some destination needs this file from local disk (a cloud upload, or a split). */
  private needsStaging(job: Job, item: JobItem): boolean {
    return job.destinationIds.some((id) => !this.dest(id).localRoot() || this.needsSplit(item, id) !== null);
  }

  private async readSource(job: Job, item: JobItem, algos: HashAlgo[], signal: AbortSignal): Promise<void> {
    const current = this.store.get(job.id)!.items.find((x) => x.id === item.id)!;
    if (current.sourceHashes) return;
    const localWhole = job.destinationIds.filter((id) => {
      const root = this.dest(id).localRoot();
      return root && !this.needsSplit(item, id) && current.deliveries[id].status !== 'verified';
    });
    const targets = localWhole.map((id) => join(this.dest(id).localRoot()!, ...current.deliveries[id].plannedRelPath!.split('/')));
    const stagedPath = this.needsStaging(job, item) ? join(this.opts.stagingDir, job.id, item.id, basename(item.sourcePath)) : null;
    if (stagedPath) targets.push(stagedPath);
    if (targets.length === 0) return;

    const emit = (stage: TransferStage, bytes: number) => this.emit('progress', { jobId: job.id, itemId: item.id, stage, bytes, total: item.size } satisfies TransferProgress);
    let res;
    try {
      res = await verifiedCopy(item.sourcePath, targets, {
        algos,
        sourceCheck: this.opts.sourceCheck,
        existing: 'overwrite',
        signal,
        onProgress: (p) => emit(p.stage, p.bytes)
      });
    } catch (err) {
      if (err instanceof TargetExistsError) throw new Error(`${err.path} already exists`);
      throw err;
    }
    await this.update(job, (j) => {
      const it = j.items.find((x) => x.id === item.id)!;
      it.sourceHashes = res.hashes;
      if (stagedPath) it.stagedPath = stagedPath;
      for (const id of localWhole) {
        const d = it.deliveries[id];
        d.status = 'verified';
        d.files = [{ relPath: d.plannedRelPath!, size: res.bytes, hashes: res.hashes, verified: true }];
      }
    });
    for (const id of localWhole) {
      await this.writeSidecars(this.dest(id), this.store.get(job.id)!.items.find((x) => x.id === item.id)!.deliveries[id].files);
      this.emit('delivered', this.store.get(job.id), this.store.get(job.id)!.items.find((x) => x.id === item.id), id);
    }
  }

  private async ensureSplit(jobId: string, itemId: string, partBytes: number, algos: HashAlgo[], signal: AbortSignal): Promise<SplitPart[]> {
    const it = this.store.get(jobId)!.items.find((x) => x.id === itemId)!;
    if (it.split?.verified && it.split.partSize === partBytes) return it.split.parts;
    const splitter = this.opts.splitter;
    if (!splitter || !splitter.canSplit(it)) {
      throw new Error(`${it.title} is over this destination's size limit and its format (${it.media?.videoCodec ?? 'unknown'} in ${it.media?.container ?? 'unknown'}) can't be split into playable parts yet.`);
    }
    // Two destinations can ask at once; the first one splits and the other waits for it.
    const key = `${jobId}/${itemId}/${partBytes}`;
    let p = this.splitting.get(key);
    if (!p) {
      p = (async () => {
        const result = await splitter.split(it, it.stagedPath!, partBytes, algos, {
          outDir: join(this.opts.stagingDir, jobId, itemId, `parts-${partBytes}`),
          signal,
          onProgress: (done, total) => this.emit('progress', { jobId, itemId, stage: 'splitting', bytes: done, total } satisfies TransferProgress)
        });
        await this.update(this.store.get(jobId)!, (j) => (j.items.find((x) => x.id === itemId)!.split = result));
        return result.parts;
      })().finally(() => this.splitting.delete(key));
      this.splitting.set(key, p);
    }
    return p;
  }

  private readonly splitting = new Map<string, Promise<SplitPart[]>>();

  private async deliver(jobId: string, itemId: string, destId: string, algos: HashAlgo[], signal: AbortSignal): Promise<void> {
    const d = this.dest(destId);
    const maxAttempts = this.opts.maxAttempts ?? 3;
    for (;;) {
      signal.throwIfAborted();
      const job = this.store.get(jobId)!;
      const item = job.items.find((x) => x.id === itemId)!;
      const del = item.deliveries[destId];
      if (del.status === 'verified' || del.status === 'skipped') return;
      if (del.status === 'failed' && del.attempts >= maxAttempts) return;
      try {
        await this.setDelivery(jobId, itemId, destId, (x) => {
          x.status = 'sending';
          x.attempts += 1;
        });
        const files = await this.filesFor(job, item, destId, algos, signal);
        const done: DeliveredFile[] = [...del.files.filter((f) => f.verified)];
        for (const f of files) {
          if (done.some((x) => x.relPath === f.relPath)) continue;
          signal.throwIfAborted();
          const checkpoints = (this.store.get(jobId)!.items.find((x) => x.id === itemId)!.deliveries[destId].checkpoint ?? {}) as Record<string, unknown>;
          const res = await d.send(f, {
            signal,
            checkpoint: checkpoints[f.relPath],
            saveCheckpoint: (c) => this.setDelivery(jobId, itemId, destId, (x) => (x.checkpoint = { ...((x.checkpoint as object) ?? {}), [f.relPath]: c })),
            onProgress: (bytes) => this.emit('progress', { jobId, itemId, destinationId: destId, stage: 'sending', bytes, total: f.size } satisfies TransferProgress)
          });
          // The driver already compared, but the rule is checked here too: never record an unconfirmed file.
          if (compareHashes(f.hashes, res.remoteHashes) !== null) throw new Error(`${f.relPath} did not match after upload`);
          const rec: DeliveredFile = { relPath: f.relPath, size: f.size, hashes: f.hashes, remoteId: res.remoteId, remoteHashes: res.remoteHashes, verified: true };
          done.push(rec);
          await this.setDelivery(jobId, itemId, destId, (x) => {
            x.files = [...done];
            if (x.checkpoint && typeof x.checkpoint === 'object') delete (x.checkpoint as Record<string, unknown>)[f.relPath];
          });
          await this.writeSidecars(d, [rec]);
        }
        await this.setDelivery(jobId, itemId, destId, (x) => {
          x.status = 'verified';
          x.error = undefined;
          x.checkpoint = undefined;
        });
        this.emit('delivered', this.store.get(jobId), this.store.get(jobId)!.items.find((x) => x.id === itemId), destId);
        return;
      } catch (err) {
        if (signal.aborted) throw signal.reason;
        const message = err instanceof Error ? err.message : String(err);
        const attempts = this.store.get(jobId)!.items.find((x) => x.id === itemId)!.deliveries[destId].attempts;
        const final = attempts >= maxAttempts || /can't be split/.test(message);
        await this.setDelivery(jobId, itemId, destId, (x) => {
          x.status = final ? 'failed' : 'pending';
          x.error = message;
          if (final) x.attempts = maxAttempts;
        });
        if (final) return;
        await sleep((this.opts.retryDelayMs ?? 2000) * attempts, signal);
      }
    }
  }

  /** The files a destination receives for an item: the staged whole file, or its parts. */
  private async filesFor(job: Job, item: JobItem, destId: string, algos: HashAlgo[], signal: AbortSignal) {
    const del = item.deliveries[destId];
    const rel = del.plannedRelPath!;
    const partBytes = this.needsSplit(item, destId);
    if (!item.stagedPath || !item.sourceHashes) throw new Error(`${item.title} has not been staged`);
    if (!partBytes) return [{ localPath: item.stagedPath, relPath: rel, size: item.size, hashes: item.sourceHashes }];
    const parts = await this.ensureSplit(job.id, item.id, partBytes, algos, signal);
    const slash = rel.lastIndexOf('/');
    const folder = slash >= 0 ? rel.slice(0, slash) : '';
    const name = slash >= 0 ? rel.slice(slash + 1) : rel;
    return parts.map((p) => ({ localPath: p.path, relPath: joinRel(folder, partName(name, p.index, parts.length)), size: p.size, hashes: p.hashes }));
  }

  private async setDelivery(jobId: string, itemId: string, destId: string, change: (d: Delivery) => void): Promise<void> {
    await this.update(this.store.get(jobId)!, (j) => change(j.items.find((x) => x.id === itemId)!.deliveries[destId]));
  }

  private async writeSidecars(d: DestinationDriver, files: DeliveredFile[]): Promise<void> {
    const sc = d.preset.modifications.sidecars;
    for (const f of files) {
      const name = f.relPath.split('/').pop()!;
      if (sc.sha256 && f.hashes.sha256) await d.writeFile(`${f.relPath}.sha256`, sidecarLine(f.hashes.sha256, name));
      if (sc.md5 && f.hashes.md5) await d.writeFile(`${f.relPath}.md5`, sidecarLine(f.hashes.md5, name));
    }
  }

  private async writeReport(job: Job, destId: string): Promise<void> {
    const opts = this.opts.report;
    if (!opts) return;
    const d = this.dest(destId);
    if (!job.items.some((it) => it.deliveries[destId]?.status === 'verified')) return;
    const folder = this.folderFor(job, destId);
    const html = await renderReportHtml({
      job,
      destinationId: destId,
      destinationName: d.preset.name,
      branding: opts.branding(),
      folder,
      manifestName: `${manifestBaseName(job)}.json`,
      operator: opts.operator?.(),
      shareLink: d.shareLink ? await d.shareLink(folder).catch(() => null) : null
    });
    const base = joinRel(folder, reportBaseName(job));
    if (opts.pdf) await d.writeFile(`${base}.pdf`, await opts.pdf(html));
    else await d.writeFile(`${base}.html`, html);
  }

  private async writeManifest(job: Job, destId: string): Promise<void> {
    const d = this.dest(destId);
    const folder = this.folderFor(job, destId);
    const m = buildManifest(job, destId, d.preset.name, folder);
    if (m.entries.length === 0) return;
    const base = joinRel(folder, manifestBaseName(job));
    await d.writeFile(`${base}.json`, JSON.stringify(m, null, 2));
    const sha = checksumList(m, 'sha256');
    if (sha) await d.writeFile(`${base}.sha256`, sha);
    if (d.preset.modifications.sidecars.md5) {
      const md5 = checksumList(m, 'md5');
      if (md5) await d.writeFile(`${base}.md5`, md5);
    }
  }
}

export function manifestBaseName(job: Job): string {
  const label = (job.driveLabel || job.show || 'transfer').replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, '_');
  return `MANIFEST_${label}_${localDate(new Date(job.createdAt))}_${job.id.slice(0, 8)}`;
}

/** "Keynote.mov", part 2 of 4 → "Keynote_part02of04.mov". The real extension stays last so editors recognise it. */
export function partName(name: string, index: number, count: number): string {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  const w = Math.max(2, String(count).length);
  return `${base}_part${String(index).padStart(w, '0')}of${String(count).padStart(w, '0')}${ext}`;
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(t);
      reject(signal.reason);
    }, { once: true });
  });
}

export type { Hashes };
