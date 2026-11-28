// The transfer runner. For each job it:
//
// 1. Reads each source file once. The bytes go to every folder destination that takes the whole file, to a local
//    staging copy when anything else needs it, and to every hasher the job needs. Each copy is read back and
//    checked before it gets its final name. When the last file has been read the drive is released.
// 2. Splits recordings that are over a destination's cap into standalone, playable parts (see split.ts).
// 3. Sends staged files and parts to the other destinations, one queue per destination, so uploads for one
//    recording overlap with reading the next. Each send is confirmed by the destination's own hash.
// 4. Makes a proxy of each recording for destinations that want one, from the verified copy, and sends it.
// 5. Writes checksum sidecars, a manifest, the report and (for folders that keep one) an ASC MHL generation to each
//    destination, then marks the job done.
//
// Every step is written to the job store as it completes, so a stopped job picks up where it left off. Nothing is
// marked delivered until its hash check has passed.

import { EventEmitter } from 'node:events';
import { access, mkdir, rm, stat, statfs } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, parse, resolve } from 'node:path';
import { TargetExistsError, verifiedCopy } from './copy.js';
import type { DestinationDriver } from './destinations/types.js';
import { effectivePartBytes } from './destinations/types.js';
import { compareHashes, hashFile, type HashAlgo, type Hashes } from './hash.js';
import type { Delivery, DeliveredFile, Job, JobItem, JobStore, SplitPart } from './jobs.js';
import { buildManifest, checksumList, sidecarLine } from './manifest.js';
import { expandFolder, expandName, joinRel, localDate, uniqueName, type NameContext } from './naming.js';
import { addMhlGeneration, modifiedAt, type MhlFile } from './mhl.js';
import { proxyName, type ProxyMaker } from './proxy.js';
import { renderReportHtml, reportBaseName, type ReportOptions } from './report.js';
import { tools } from './tools.js';
import { ENGINE_VERSION } from './version.js';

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
  /** Makes proxies for destinations that ask for them. */
  proxyMaker?: ProxyMaker;
  /** Writes a branded transfer report to each destination when set. */
  report?: ReportOptions;
}

export type TransferStage = 'reading' | 'verifying' | 'source-check' | 'splitting' | 'sending' | 'proxy';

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
      // ASC MHL has no SHA-256, so a history needs MD5 from the same read.
      if (d.preset.modifications.sidecars.md5 || (d.preset.modifications.mhl && d.localRoot())) set.add('md5');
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
          chains.set(destId, prev.then(() => this.deliver(jobId, item.id, destId, algos, signal)).then(() => this.deliverProxy(jobId, item.id, destId, algos, signal)));
        }
      }
      this.emit('released', this.store.get(jobId));

      await Promise.all(chains.values());
      signal.throwIfAborted();
      job = this.store.get(jobId)!;

      for (const destId of job.destinationIds) await this.writeManifest(job, destId);
      for (const destId of job.destinationIds) await this.writeReport(job, destId).catch((err) => this.emit('warning', job, `The report for ${this.dest(destId).preset.name} could not be written: ${err instanceof Error ? err.message : err}`));
      for (const destId of job.destinationIds) await this.writeMhl(jobId, destId, signal).catch((err) => this.emit('warning', job, `The ASC MHL history for ${this.dest(destId).preset.name} could not be written: ${err instanceof Error ? err.message : err}`));
      job = this.store.get(jobId)!;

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

  private readonly proxying = new Map<string, Promise<NonNullable<JobItem['proxy']>>>();

  /** Makes the item's proxy once, from the staged copy or a verified copy at a folder destination. */
  private async ensureProxy(jobId: string, itemId: string, algos: HashAlgo[], signal: AbortSignal): Promise<NonNullable<JobItem['proxy']>> {
    const job = this.store.get(jobId)!;
    const it = job.items.find((x) => x.id === itemId)!;
    if (it.proxy && (await exists(it.proxy.path))) return it.proxy;
    const key = `${jobId}/${itemId}`;
    let p = this.proxying.get(key);
    if (!p) {
      p = (async () => {
        let input = it.stagedPath && (await exists(it.stagedPath)) ? it.stagedPath : null;
        for (const [id, del] of Object.entries(it.deliveries)) {
          if (input) break;
          const root = this.destinations.get(id)?.localRoot();
          if (root && del.status === 'verified' && del.files.length === 1) input = join(root, ...del.files[0].relPath.split('/'));
        }
        if (!input) throw new Error('there is no verified copy to make it from');
        const out = join(this.opts.stagingDir, jobId, itemId, 'proxy', proxyName(basename(it.sourcePath)));
        const made = await this.opts.proxyMaker!.make(it, input, out, algos, {
          signal,
          onProgress: (done, total) => this.emit('progress', { jobId, itemId, stage: 'proxy', bytes: done, total } satisfies TransferProgress)
        });
        await this.update(this.store.get(jobId)!, (j) => (j.items.find((x) => x.id === itemId)!.proxy = made));
        return made;
      })().finally(() => this.proxying.delete(key));
      this.proxying.set(key, p);
    }
    return p;
  }

  /** Proxy places handed out since the app started, by destination, so two jobs running together can't choose the same one. */
  private readonly proxyPlaces = new Map<string, Set<string>>();

  /**
   * Chooses where the item's proxy goes, once, so a resume writes the same place. Recordings can share a name apart
   * from the extension ("A001.mov" and "A001.mp4") and their proxies would both be "A001_proxy.mov": the second
   * becomes "A001_proxy (2).mov". A name any job has used or planned at this destination, or that is already in a
   * folder destination, is never chosen, so a proxy never replaces a file that is there.
   */
  private async planProxyPath(jobId: string, itemId: string, destId: string): Promise<string> {
    const del = this.store.get(jobId)!.items.find((x) => x.id === itemId)!.deliveries[destId];
    if (del.proxyPlannedRelPath) return del.proxyPlannedRelPath;
    const wanted = proxyRelPath(del.plannedRelPath ?? del.files[0].relPath);
    const slash = wanted.lastIndexOf('/');
    const folder = slash >= 0 ? wanted.slice(0, slash) : '';
    const name = wanted.slice(slash + 1);
    const prefix = folder ? `${folder.toLowerCase()}/` : '';
    const taken = new Set<string>();
    for (const j of this.store.list()) {
      for (const it of j.items) {
        const x = it.deliveries[destId];
        if (!x) continue;
        for (const p of [x.plannedRelPath, x.proxyPlannedRelPath, x.proxy?.relPath, ...x.files.map((f) => f.relPath)]) if (p) taken.add(p.toLowerCase());
      }
    }
    const places = this.proxyPlaces.get(destId) ?? new Set<string>();
    this.proxyPlaces.set(destId, places);
    const root = this.dest(destId).localRoot();
    for (;;) {
      const names = new Set([...taken, ...places].filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/')).map((p) => p.slice(prefix.length)));
      const rel = joinRel(folder, uniqueName(name, names));
      // Taken in the same step as it is chosen, before anything waits, so no other job can be given it meanwhile.
      places.add(rel.toLowerCase());
      if (root && (await exists(join(root, ...rel.split('/'))))) continue;
      await this.setDelivery(jobId, itemId, destId, (x) => (x.proxyPlannedRelPath = rel));
      return rel;
    }
  }

  /**
   * Error text that can go in a report a client reads: folders on this computer are named, not spelled out, so the
   * operator's user name and where the app keeps its files stay out of it.
   */
  private publicMessage(message: string): string {
    const swaps: [string, string][] = [[this.opts.stagingDir, 'the staging folder']];
    for (const d of this.destinations.values()) {
      const root = d.localRoot();
      if (root) swaps.push([root, d.preset.name]);
    }
    for (const t of [tools.ffmpeg, tools.ffprobe]) if (isAbsolute(t)) swaps.push([t, parse(t).name]);
    swaps.push([homedir(), '~']);
    const all = swaps.flatMap(([from, to]) => [[from, to], [resolve(from), to]] as [string, string][]).filter(([from]) => from && from !== parse(from).root);
    let out = message;
    // Longest first, so the staging folder inside the home folder is named as itself.
    for (const [from, to] of all.sort((a, b) => b[0].length - a[0].length)) {
      // Only where the folder's name ends there: "/Users/sam" is not part of "/Users/samantha".
      out = out.replace(new RegExp(`${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'g'), () => to);
    }
    return out;
  }

  /** Sends the proxy once the recording itself is verified there. A proxy that can't be made is a warning only. */
  private async deliverProxy(jobId: string, itemId: string, destId: string, algos: HashAlgo[], signal: AbortSignal): Promise<void> {
    const d = this.dest(destId);
    if (!d.preset.modifications.proxies) return;
    const item = this.store.get(jobId)!.items.find((x) => x.id === itemId)!;
    const del = item.deliveries[destId];
    if (del.status !== 'verified' || del.proxy?.verified) return;
    const maxAttempts = this.opts.maxAttempts ?? 3;
    try {
      const maker = this.opts.proxyMaker;
      if (!maker) throw new Error('proxies are not set up');
      if (!maker.canMake(item)) throw new Error(`its format (${item.media?.videoCodec ?? 'unknown'}) can't be decoded here`);
      const proxy = await this.ensureProxy(jobId, itemId, algos, signal);
      const rel = await this.planProxyPath(jobId, itemId, destId);
      const file = { localPath: proxy.path, relPath: rel, size: proxy.size, hashes: proxy.hashes };
      for (let attempt = 1; ; attempt++) {
        try {
          const res = await d.send(file, {
            signal,
            checkpoint: this.store.get(jobId)!.items.find((x) => x.id === itemId)!.deliveries[destId].proxyCheckpoint,
            saveCheckpoint: (c) => this.setDelivery(jobId, itemId, destId, (x) => (x.proxyCheckpoint = c)),
            onProgress: (bytes) => this.emit('progress', { jobId, itemId, destinationId: destId, stage: 'proxy', bytes, total: file.size } satisfies TransferProgress)
          });
          if (compareHashes(file.hashes, res.remoteHashes) !== null) throw new Error(`${rel} did not match after upload`);
          const rec: DeliveredFile = { relPath: rel, size: file.size, hashes: file.hashes, remoteId: res.remoteId, remoteHashes: res.remoteHashes, verified: true };
          await this.setDelivery(jobId, itemId, destId, (x) => {
            x.proxy = rec;
            x.proxyCheckpoint = undefined;
            x.proxyError = undefined;
          });
          await this.writeSidecars(d, [rec]);
          return;
        } catch (err) {
          if (signal.aborted || attempt >= maxAttempts) throw err;
          await sleep((this.opts.retryDelayMs ?? 2000) * attempt, signal);
        }
      }
    } catch (err) {
      if (signal.aborted) throw signal.reason;
      const message = this.publicMessage(err instanceof Error ? err.message : String(err));
      await this.setDelivery(jobId, itemId, destId, (x) => {
        x.proxyError = message;
        // An upload that has been given up on leaves nothing to resume. Its session address lets whoever holds it
        // write to that upload, so it does not stay in the job file.
        x.proxyCheckpoint = undefined;
      });
      this.emit('warning', this.store.get(jobId), `No proxy of ${item.title} for ${d.preset.name}: ${message}`);
    }
  }

  /**
   * Adds an ASC MHL generation to a folder destination's delivery folder, listing what this job put there: the
   * recordings or parts, proxies, checksum files, the manifest and the report. Media hashes come from the source
   * read; the small files this job wrote are hashed from disk.
   */
  private async writeMhl(jobId: string, destId: string, signal: AbortSignal): Promise<void> {
    const d = this.dest(destId);
    const root = d.localRoot();
    if (!d.preset.modifications.mhl || !root) return;
    const job = this.store.get(jobId)!;
    const folder = this.folderFor(job, destId);
    const base = join(root, ...folder.split('/').filter(Boolean));
    const inFolder = (rel: string) => (folder && rel.startsWith(`${folder}/`) ? rel.slice(folder.length + 1) : rel);
    const sc = d.preset.modifications.sidecars;
    const media: DeliveredFile[] = [];
    const small: string[] = [];
    for (const it of job.items) {
      const del = it.deliveries[destId];
      if (del?.status !== 'verified') continue;
      for (const f of [...del.files, ...(del.proxy ? [del.proxy] : [])]) {
        media.push(f);
        if (sc.sha256 && f.hashes.sha256) small.push(`${f.relPath}.sha256`);
        if (sc.md5 && f.hashes.md5) small.push(`${f.relPath}.md5`);
      }
    }
    if (!media.length) return;
    const mbase = joinRel(folder, manifestBaseName(job));
    const rbase = joinRel(folder, reportBaseName(job));
    small.push(`${mbase}.json`, `${mbase}.sha256`, `${mbase}.md5`, `${rbase}.html`, `${rbase}.pdf`);

    const listed = job.mhl?.[destId] ?? {};
    const files: MhlFile[] = [];
    for (const f of media) {
      const abs = join(root, ...f.relPath.split('/'));
      let hashes = f.hashes;
      if (!hashes.md5) {
        // Delivered before the history was switched on: read the delivered copy, and make sure it is still intact.
        const { bytes: _b, ...now } = await hashFile(abs, ['md5'], { signal });
        if (now.sha256 !== f.hashes.sha256) throw new Error(`${f.relPath} has changed since it was delivered`);
        hashes = { ...f.hashes, md5: now.md5 };
      }
      if (listed[f.relPath] === hashes.md5) continue;
      files.push({ path: inFolder(f.relPath), size: f.size, hashes: { md5: hashes.md5, sha1: hashes.sha1 }, modified: await modifiedAt(abs) });
    }
    for (const rel of small) {
      const abs = join(root, ...rel.split('/'));
      if (!(await exists(abs))) continue;
      const { bytes, md5 } = await hashFile(abs, ['md5'], { signal });
      if (listed[rel] === md5) continue;
      files.push({ path: inFolder(rel), size: bytes, hashes: { md5 }, modified: (await stat(abs)).mtime });
    }
    if (!files.length) return;
    const folderName = folder ? folder.split('/').pop()! : basename(root);
    await addMhlGeneration(base, folderName, files, { tool: 'camera-dit', toolVersion: ENGINE_VERSION, author: this.opts.report?.operator?.() || undefined });
    await this.update(job, (j) => {
      const rec = (j.mhl ??= {})[destId] ?? {};
      for (const f of files) rec[joinRel(folder, f.path)] = f.hashes.md5!;
      j.mhl[destId] = rec;
    });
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

/** Where a recording's proxy goes: a Proxies folder beside it. */
export function proxyRelPath(rel: string): string {
  const slash = rel.lastIndexOf('/');
  const folder = slash >= 0 ? rel.slice(0, slash) : '';
  return joinRel(joinRel(folder, 'Proxies'), proxyName(rel.slice(slash + 1)));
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
