import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  FfmpegProxyMaker,
  FolderDestination,
  JobStore,
  MHL_CHAIN,
  MHL_FOLDER,
  TransferRunner,
  addMhlGeneration,
  c4Id,
  describeFolder,
  hashFile,
  jobFromRecordings,
  parseHashList,
  probe,
  reportBranding,
  proxyRelPath,
  scanVolume,
  type Modifications
} from '../src/index.js';
import { FakeCloud, preset } from './fakes.js';
import { makeClip } from './media.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dit-extras-'));
});

const hasXmllint = (() => {
  try {
    execFileSync('xmllint', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe('ASC MHL', () => {
  it('writes C4 IDs the way the reference tool does', () => {
    // The C4 ID of nothing, from the C4 spec, and of "foo", from the reference algorithm.
    expect(c4Id('')).toBe('c459dsjfscH38cYeXXYogktxf4Cd9ibshE3BHUo6a58hBXmRQdZrAkZzsWcbWtDg5oQstpDuni4Hirj75GEmTc1sFT');
    expect(c4Id('foo')).toBe('c45xZeXwMSpqXjpDumcHMA6mhoAmGHkUo7r9WmN2UgSEQzj9KjgseaQdkEJ11fGb5S1WEENcV3q8RFWwEeVpC7Fjk2');
  });

  it('adds numbered generations and fingerprints each in the chain', async () => {
    const files = [{ path: 'Clips/A & B.mov', size: 3, hashes: { md5: 'd41d8cd98f00b204e9800998ecf8427e', sha1: 'da39a3ee5e6b4b0d3255bfef95601890afd80709', sha256: 'x' } }];
    const first = await addMhlGeneration(dir, 'Show Day 1', files, { tool: 'camera-dit', toolVersion: '0.1.0', author: 'Sam', host: 'mac' });
    const second = await addMhlGeneration(dir, 'Show Day 1', [{ path: 'B.mov', size: 1, hashes: { md5: '0cc175b9c0f1b6a831c399e269772661' } }], { tool: 'camera-dit', toolVersion: '0.1.0' });
    expect(first).toMatch(/^0001_Show_Day_1_\d{4}-\d\d-\d\d_\d{6}Z\.mhl$/);
    expect(second).toMatch(/^0002_/);

    const list = await readFile(join(dir, MHL_FOLDER, first), 'utf8');
    expect(list).toContain('<hashlist version="2.0" xmlns="urn:ASC:MHL:v2.0">');
    expect(list).toContain('<author role="DIT">Sam</author>');
    expect(list).toContain('<process>transfer</process>');
    // SHA-256 is not an ASC MHL format, so it is left out.
    expect(list).not.toContain('sha256');
    expect(parseHashList(list)).toEqual([{ path: 'Clips/A & B.mov', size: 3, hashes: files[0].hashes.md5 ? { md5: files[0].hashes.md5, sha1: files[0].hashes.sha1 } : {} }]);

    const chain = await readFile(join(dir, MHL_FOLDER, MHL_CHAIN), 'utf8');
    const entries = [...chain.matchAll(/<hashlist sequencenr="(\d+)">\s*<path>([^<]+)<\/path>\s*<c4>([^<]+)<\/c4>/g)];
    expect(entries.map((e) => [e[1], e[2]])).toEqual([['1', first], ['2', second]]);
    for (const e of entries) expect(c4Id(await readFile(join(dir, MHL_FOLDER, e[2])))).toBe(e[3]);

    if (hasXmllint) {
      for (const f of [first, second, MHL_CHAIN]) execFileSync('xmllint', ['--noout', join(dir, MHL_FOLDER, f)]);
    }
  });
});

describe('proxies and MHL in a transfer', () => {
  it('delivers a verified proxy beside each recording and lists everything in the folder history', async () => {
    const drive = join(dir, 'drive');
    makeClip(join(drive, 'Keynote.mov'), { seconds: 3, timecode: '09:00:00:00', audioChannels: 2 });
    const recs = await scanVolume(await describeFolder(drive, 'drive', null, true));
    const mods: Modifications = { split: false, renameTemplate: null, folderTemplate: 'Day 1', sidecars: { sha256: true, md5: false }, proxies: true, mhl: true };
    const raid = new FolderDestination(preset({ id: 'raid', kind: 'folder', config: { path: join(dir, 'raid') }, modifications: mods }));
    const box = new FakeCloud(preset({ id: 'box', kind: 'box', modifications: { ...mods, mhl: false } }));
    const store = new JobStore(join(dir, 'jobs'));
    await store.load();
    const r = new TransferRunner(store, { stagingDir: join(dir, 'staging'), proxyMaker: new FfmpegProxyMaker({ hardware: false }), retryDelayMs: 1, report: { branding: () => reportBranding(null) } });
    r.setDestination(raid);
    r.setDestination(box);
    const warnings: string[] = [];
    r.on('warning', (_j, w: string) => warnings.push(w));
    const job = await store.create(jobFromRecordings({ recordings: recs, destinations: [raid, box], driveLabel: 'A', show: 'Summit' }));
    r.start();
    const done = await r.waitFor(job.id);
    await r.stop();
    expect(done.error).toBeUndefined();
    expect(warnings).toEqual([]);

    const proxyRel = proxyRelPath('Day 1/Keynote.mov');
    expect(proxyRel).toBe('Day 1/Proxies/Keynote_proxy.mov');
    for (const id of ['raid', 'box']) {
      const del = done.items[0].deliveries[id];
      expect(del.status).toBe('verified');
      expect(del.proxy?.verified).toBe(true);
      expect(del.proxy?.relPath).toBe(proxyRel);
    }
    // The proxy is a real, playable H.264 copy with the same length, timecode and audio.
    const proxyPath = join(dir, 'raid', 'Day 1', 'Proxies', 'Keynote_proxy.mov');
    const [src, px] = await Promise.all([probe(join(drive, 'Keynote.mov')), probe(proxyPath)]);
    expect(px.videoCodec).toBe('h264');
    expect(px.startTimecode).toBe('09:00:00:00');
    expect(px.audioChannels).toBe(src.audioChannels);
    expect(Math.abs(px.duration! - src.duration!)).toBeLessThan(0.1);
    expect((await hashFile(proxyPath, [])).sha256).toBe(done.items[0].deliveries.raid.proxy!.hashes.sha256);
    expect(box.stored.get(proxyRel)?.length).toBe(done.items[0].proxy!.size);
    expect(box.texts.has(`${proxyRel}.sha256`)).toBe(true);

    // The manifest lists the proxy, marked as one, and its checksum list covers it.
    const folder = join(dir, 'raid', 'Day 1');
    const names = await readdir(folder);
    const manifest = JSON.parse(await readFile(join(folder, names.find((n) => n.startsWith('MANIFEST_') && n.endsWith('.json'))!), 'utf8'));
    expect(manifest.entries[0].files.map((f: { relPath: string; role?: string }) => [f.relPath, f.role])).toEqual([['Keynote.mov', undefined], ['Proxies/Keynote_proxy.mov', 'proxy']]);

    // The folder's ASC MHL history covers every file this job put there, with MD5 from the single source read.
    const mhlDir = join(folder, MHL_FOLDER);
    const lists = (await readdir(mhlDir)).filter((n) => n.endsWith('.mhl'));
    expect(lists).toHaveLength(1);
    expect(lists[0]).toMatch(/^0001_Day_1_/);
    const listed = parseHashList(await readFile(join(mhlDir, lists[0]), 'utf8'));
    const onDisk = (await readdir(folder, { recursive: true })).filter((n) => !n.startsWith(MHL_FOLDER) && !n.endsWith('Proxies')).map((n) => n.split('\\').join('/'));
    expect(listed.map((f) => f.path).sort()).toEqual(onDisk.sort());
    for (const f of listed) expect(f.hashes.md5).toBe((await hashFile(join(folder, ...f.path.split('/')), ['md5'])).md5);
    expect(listed.find((f) => f.path === 'Keynote.mov')!.hashes.md5).toBe(done.items[0].sourceHashes!.md5);
    expect(done.mhl?.raid?.['Day 1/Keynote.mov']).toBe(done.items[0].sourceHashes!.md5);
    // Nothing goes to Box's history: it isn't a folder.
    expect([...box.texts.keys()].some((k) => k.includes(MHL_FOLDER))).toBe(false);
  });

  it('adds a second generation when another drive lands in the same folder', async () => {
    const mods: Modifications = { split: false, renameTemplate: null, folderTemplate: 'Day 1', sidecars: { sha256: false, md5: false }, mhl: true };
    const raid = new FolderDestination(preset({ id: 'raid', kind: 'folder', config: { path: join(dir, 'raid') }, modifications: mods }));
    const store = new JobStore(join(dir, 'jobs'));
    await store.load();
    const r = new TransferRunner(store, { stagingDir: join(dir, 'staging'), retryDelayMs: 1 });
    r.setDestination(raid);
    r.start();
    for (const name of ['A', 'B']) {
      const drive = join(dir, `drive-${name}`);
      makeClip(join(drive, `${name}001.mov`), { seconds: 1 });
      const recs = await scanVolume(await describeFolder(drive, name, null, true));
      const job = await store.create(jobFromRecordings({ recordings: recs, destinations: [raid], driveLabel: name }));
      r.poke();
      expect((await r.waitFor(job.id)).status).toBe('done');
    }
    await r.stop();
    const mhlDir = join(dir, 'raid', 'Day 1', MHL_FOLDER);
    const lists = (await readdir(mhlDir)).filter((n) => n.endsWith('.mhl')).sort();
    expect(lists.map((n) => n.slice(0, 4))).toEqual(['0001', '0002']);
    expect(parseHashList(await readFile(join(mhlDir, lists[1]), 'utf8')).map((f) => f.path)).toContain('B001.mov');
    expect(parseHashList(await readFile(join(mhlDir, lists[1]), 'utf8')).map((f) => f.path)).not.toContain('A001.mov');
    const chain = await readFile(join(mhlDir, MHL_CHAIN), 'utf8');
    expect(chain.match(/<hashlist /g)).toHaveLength(2);
  });

  it('warns and still delivers the recording when no proxy can be made', async () => {
    const drive = join(dir, 'drive');
    makeClip(join(drive, 'Keynote.mov'), { seconds: 1 });
    const recs = await scanVolume(await describeFolder(drive, 'drive', null, true));
    const box = new FakeCloud(preset({ id: 'box', kind: 'box', modifications: { split: false, renameTemplate: null, folderTemplate: '', sidecars: { sha256: true, md5: false }, proxies: true } }));
    const store = new JobStore(join(dir, 'jobs'));
    await store.load();
    const r = new TransferRunner(store, {
      stagingDir: join(dir, 'staging'),
      retryDelayMs: 1,
      proxyMaker: { canMake: () => true, make: async () => Promise.reject(new Error('the encoder gave up')) }
    });
    r.setDestination(box);
    const warnings: string[] = [];
    r.on('warning', (_j, w: string) => warnings.push(w));
    const job = await store.create(jobFromRecordings({ recordings: recs, destinations: [box] }));
    r.start();
    const done = await r.waitFor(job.id);
    await r.stop();
    expect(done.status).toBe('done');
    expect(done.items[0].deliveries.box.status).toBe('verified');
    expect(done.items[0].deliveries.box.proxyError).toBe('the encoder gave up');
    expect(warnings).toEqual(['No proxy of Keynote for box: the encoder gave up']);
  });
});
