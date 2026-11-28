import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { JobStore } from '../src/index.js';

describe('JobStore', () => {
  it('persists jobs and resumes running ones as queued', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dit-jobs-'));
    const a = new JobStore(dir);
    await a.load();
    const job = await a.create({
      destinationIds: ['box-1', 'raid'],
      items: [{ recordingId: 'r1', title: 'Keynote', sourcePath: '/Volumes/X/a.mov', size: 10 }]
    });
    expect(job.items[0].deliveries['box-1'].status).toBe('pending');
    await a.update(job.id, (j) => {
      j.status = 'running';
      j.items[0].deliveries.raid.status = 'verified';
    });

    const b = new JobStore(dir);
    await b.load();
    const again = b.get(job.id)!;
    expect(again.status).toBe('queued');
    expect(again.items[0].deliveries.raid.status).toBe('verified');
  });

  it('orders by priority then age and skips unreadable files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dit-jobs-'));
    await writeFile(join(dir, 'broken.json'), '{nope');
    const s = new JobStore(dir);
    await s.load();
    const first = await s.create({ destinationIds: [], items: [] });
    const urgent = await s.create({ destinationIds: [], items: [], priority: 5 });
    expect(s.list().map((j) => j.id)).toEqual([urgent.id, first.id]);
    await s.remove(first.id);
    expect((await readdir(dir)).sort()).toEqual(['broken.json', `${urgent.id}.json`].sort());
  });
});
