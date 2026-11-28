import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DriveRegistry } from '../src/index.js';

describe('DriveRegistry', () => {
  it('remembers labels and deliveries across restarts', async () => {
    const file = join(await mkdtemp(join(tmpdir(), 'dit-drives-')), 'drives.json');
    const a = new DriveRegistry(file);
    await a.load();
    await a.setLabel('vol-1', ' Deck 2 / Slot A ');
    const rec = { destinationId: 'box', destinationName: 'Client Box', at: '2026-11-28T00:00:00Z', jobId: 'j1' };
    await a.recordDelivery('vol-1', 'rec-1', rec);
    await a.recordDelivery('vol-1', 'rec-1', rec);
    const b = new DriveRegistry(file);
    await b.load();
    expect(b.label('vol-1')).toBe('Deck 2 / Slot A');
    expect(b.deliveries('vol-1', 'rec-1')).toHaveLength(1);
    await b.setLabel('vol-1', '');
    expect(b.label('vol-1')).toBeUndefined();
  });
});
