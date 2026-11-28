import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  FolderDestination,
  JobStore,
  TransferRunner,
  describeFolder,
  expandName,
  jobFromRecordings,
  partName,
  scanVolume,
  summarisePlan,
  type Recording
} from '../src/index.js';
import { FakeCloud, preset } from './fakes.js';

let base: string;
let src: string;
let store: JobStore;
let recs: Recording[];
const data = new Map<string, Buffer>();

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'dit-xfer-'));
  src = join(base, 'drive');
  // Not real media: the transfer copies bytes whatever they are.
  for (const [name, size] of [['A001.mov', 3_000_000], ['A002.mov', 1_500_000]] as const) {
    const b = randomBytes(size);
    data.set(name, b);
    await writeFile(join(src, name), b).catch(async () => {
      await import('node:fs/promises').then((f) => f.mkdir(src, { recursive: true }));
      await writeFile(join(src, name), b);
    });
  }
  store = new JobStore(join(base, 'jobs'));
  await store.load();
  recs = await scanVolume(await describeFolder(src, 'drive', null, true));
});

function runner(extra: Partial<ConstructorParameters<typeof TransferRunner>[1]> = {}) {
  return new TransferRunner(store, { stagingDir: join(base, 'staging'), retryDelayMs: 1, ...extra });
}

describe('TransferRunner', () => {
  it('delivers to a folder and a cloud destination, verified, with sidecars and a manifest', async () => {
    const raid = new FolderDestination(preset({ id: 'raid', kind: 'folder', config: { path: join(base, 'raid') }, modifications: { folderTemplate: '{show}/{date}', renameTemplate: null, split: false, sidecars: { sha256: true, md5: true } } }));
    const cloud = new FakeCloud(preset({ id: 'box', kind: 'box' }));
    const r = runner();
    r.setDestination(raid);
    r.setDestination(cloud);
    let released = false;
    r.on('released', () => (released = true));
    const job = await store.create(jobFromRecordings({ recordings: recs, destinations: [raid, cloud], show: 'Summit: Day 1', driveLabel: 'Deck 2' }));
    r.start();
    const done = await r.waitFor(job.id);
    await r.stop();

    expect(done.error).toBeUndefined();
    expect(done.status).toBe('done');
    expect(released).toBe(true);
    for (const it of done.items) {
      expect(it.deliveries.raid.status).toBe('verified');
      expect(it.deliveries.box.status).toBe('verified');
      expect(it.sourceHashes?.sha1).toBeTruthy();
      expect(it.sourceHashes?.md5).toBeTruthy();
    }
    const folder = join(base, 'raid', 'Summit- Day 1', done.items[0].deliveries.raid.plannedRelPath!.split('/')[1]);
    const names = (await readdir(folder)).sort();
    expect(names.filter((n) => n.endsWith('.mov'))).toEqual(['A001.mov', 'A002.mov']);
    expect(names).toContain('A001.mov.sha256');
    expect(names).toContain('A001.mov.md5');
    expect(Buffer.compare(await readFile(join(folder, 'A001.mov')), data.get('A001.mov')!)).toBe(0);
    // The checksum list is in shasum's format and checks out with the real tool (GNU sha256sum, so on Linux).
    const manifest = names.find((n) => n.startsWith('MANIFEST_Deck_2_') && n.endsWith('.sha256'))!;
    expect(manifest).toBeTruthy();
    if (process.platform === 'linux') {
      expect(execFileSync('sha256sum', ['-c', manifest], { cwd: folder }).toString()).toMatch(/A001.mov: OK/);
      expect(execFileSync('sha256sum', ['-c', 'A002.mov.sha256'], { cwd: folder }).toString()).toMatch(/OK/);
    }
    const json = JSON.parse(await readFile(join(folder, manifest.replace(/\.sha256$/, '.json')), 'utf8'));
    expect(json.entries).toHaveLength(2);
    expect(json.entries.map((e: { files: { relPath: string }[] }) => e.files[0].relPath).sort()).toEqual(['A001.mov', 'A002.mov']);
    // The cloud destination keeps its own folder layout (the default, the date).
    expect([...cloud.stored.keys()].map((k) => k.split('/').pop()).sort()).toEqual(['A001.mov', 'A002.mov']);
    // Staging is cleared once everything is verified.
    expect(await readdir(join(base, 'staging'))).toEqual([]);
  });

  it('catches a corrupted upload and retries it', async () => {
    const cloud = new FakeCloud(preset({ id: 'box', kind: 'box' }));
    cloud.corruptNext = 1;
    cloud.failNext = 1;
    const r = runner();
    r.setDestination(cloud);
    const job = await store.create(jobFromRecordings({ recordings: recs.filter((x) => x.title === 'A001'), destinations: [cloud] }));
    r.start();
    const done = await r.waitFor(job.id);
    await r.stop();
    expect(done.status).toBe('done');
    expect(cloud.sends).toBe(3);
    expect(done.items[0].deliveries.box.attempts).toBe(3);
  });

  it('fails a delivery after the attempts run out and keeps the rest', async () => {
    const cloud = new FakeCloud(preset({ id: 'box', kind: 'box' }));
    cloud.failNext = 99;
    const raid = new FolderDestination(preset({ id: 'raid', kind: 'folder', config: { path: join(base, 'raid') } }));
    const r = runner({ maxAttempts: 2 });
    r.setDestination(cloud);
    r.setDestination(raid);
    const job = await store.create(jobFromRecordings({ recordings: recs.filter((x) => x.title === 'A001'), destinations: [raid, cloud] }));
    r.start();
    const done = await r.waitFor(job.id);
    expect(done.status).toBe('failed');
    expect(done.items[0].deliveries.raid.status).toBe('verified');
    expect(done.items[0].deliveries.box.status).toBe('failed');
    expect(done.error).toContain('ECONNRESET');
    // Staging is kept so a retry needs no drive.
    expect((await readdir(join(base, 'staging'))).length).toBe(1);
    cloud.failNext = 0;
    await r.resume(job.id);
    const again = await r.waitFor(job.id);
    await r.stop();
    expect(again.status).toBe('done');
  });

  it('refuses a split it cannot do and says why, before sending anything', async () => {
    const capped = new FakeCloud(preset({ id: 'box', kind: 'box', capBytes: 2_000_000, partBytes: 2_000_000, modifications: { split: true, renameTemplate: null, folderTemplate: '', sidecars: { sha256: false, md5: false } } }));
    const req = jobFromRecordings({ recordings: recs, destinations: [capped] });
    const plan = summarisePlan(req, [capped]);
    expect(plan.problems.map((p) => p.title)).toEqual(['A001']);
    const r = runner();
    r.setDestination(capped);
    const job = await store.create(req);
    r.start();
    const done = await r.waitFor(job.id);
    await r.stop();
    const a1 = done.items.find((i) => i.title === 'A001')!;
    expect(a1.deliveries.box.status).toBe('failed');
    expect(a1.deliveries.box.error).toMatch(/can't be split/);
    expect(done.items.find((i) => i.title === 'A002')!.deliveries.box.status).toBe('verified');
  });

  it('never overwrites a file already in the destination folder', async () => {
    const raidPath = join(base, 'raid');
    const raid = new FolderDestination(preset({ id: 'raid', kind: 'folder', config: { path: raidPath }, modifications: { folderTemplate: '', renameTemplate: null, split: false, sidecars: { sha256: false, md5: false } } }));
    await import('node:fs/promises').then((f) => f.mkdir(raidPath, { recursive: true }));
    await writeFile(join(raidPath, 'A001.mov'), 'someone else');
    const r = runner();
    r.setDestination(raid);
    const job = await store.create(jobFromRecordings({ recordings: recs.filter((x) => x.title === 'A001'), destinations: [raid] }));
    r.start();
    const done = await r.waitFor(job.id);
    await r.stop();
    expect(done.items[0].deliveries.raid.plannedRelPath).toBe('A001 (2).mov');
    expect(await readFile(join(raidPath, 'A001.mov'), 'utf8')).toBe('someone else');
  });

  it('resumes a stopped job without reading the source again', async () => {
    const cloud = new FakeCloud(preset({ id: 'box', kind: 'box' }));
    cloud.failNext = 99;
    const r = runner({ maxAttempts: 50, retryDelayMs: 5 });
    r.setDestination(cloud);
    const job = await store.create(jobFromRecordings({ recordings: recs.filter((x) => x.title === 'A001'), destinations: [cloud] }));
    r.start();
    while (!store.get(job.id)!.items[0].sourceHashes || cloud.sends < 2) await new Promise((res) => setTimeout(res, 5));
    await r.stop();
    expect(store.get(job.id)!.status).toBe('queued');

    // A fresh app start, with the drive gone: the staged copy carries the job.
    const store2 = new JobStore(join(base, 'jobs'));
    await store2.load();
    const cloud2 = new FakeCloud(preset({ id: 'box', kind: 'box' }));
    const r2 = new TransferRunner(store2, { stagingDir: join(base, 'staging'), retryDelayMs: 1 });
    r2.setDestination(cloud2);
    await import('node:fs/promises').then((f) => f.rm(src, { recursive: true }));
    r2.start();
    const done = await r2.waitFor(job.id);
    await r2.stop();
    expect(done.status).toBe('done');
    expect(cloud2.checkpointsSeen[0]).toEqual({ started: true });
  });
});

describe('names', () => {
  it('builds part and template names', () => {
    expect(partName('Keynote.mov', 2, 4)).toBe('Keynote_part02of04.mov');
    expect(partName('x.mov', 3, 120)).toBe('x_part003of120.mov');
    expect(expandName('{show}_{drive}_{clip}', { show: 'Summit', date: '2026-11-27', drive: 'Deck 2', clip: 'A001' }, 'A001.mov')).toBe('Summit_Deck 2_A001.mov');
    expect(expandName('{show}_{clip}', { date: '2026-11-27', clip: 'A001' }, 'A001.mov')).toBe('A001.mov');
  });
});
