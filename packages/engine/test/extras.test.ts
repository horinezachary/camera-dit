import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  FfmpegProxyMaker,
  FolderDestination,
  JobStore,
  MHL_CHAIN,
  MHL_FOLDER,
  MhlHistoryError,
  ToolError,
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
  toolReason,
  type Modifications,
  type SendContext,
  type SendFile,
  type SendResult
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

describe('an ASC MHL history that is already there', () => {
  const one = [{ path: 'A.mov', size: 1, hashes: { md5: '0cc175b9c0f1b6a831c399e269772661' } }];
  const info = { tool: 'camera-dit', toolVersion: '0.1.0', host: 'mac' };
  const snapshot = async () => Object.fromEntries(await Promise.all((await readdir(join(dir, MHL_FOLDER))).sort().map(async (n) => [n, await readFile(join(dir, MHL_FOLDER, n), 'utf8')] as const)));

  it('is not added to when a hash list no longer matches its fingerprint', async () => {
    const first = await addMhlGeneration(dir, 'Day 1', one, info);
    await addMhlGeneration(dir, 'Day 1', one, { ...info, now: new Date(Date.now() + 5000) });
    await writeFile(join(dir, MHL_FOLDER, first), (await readFile(join(dir, MHL_FOLDER, first), 'utf8')).replace('0cc175b9', 'ffffffff'));
    const before = await snapshot();
    await expect(addMhlGeneration(dir, 'Day 1', one, { ...info, now: new Date(Date.now() + 9000) })).rejects.toThrow(/generation 1's hash list .* was changed after it was written/);
    expect(await snapshot()).toEqual(before);
  });

  it('is not added to when a listed hash list is missing, or the chain names a file outside the folder', async () => {
    await addMhlGeneration(dir, 'Day 1', one, info);
    const chainPath = join(dir, MHL_FOLDER, MHL_CHAIN);
    const chain = await readFile(chainPath, 'utf8');
    await writeFile(chainPath, chain.replace(/<path>[^<]+<\/path>/, '<path>0001_gone.mhl</path>'));
    await expect(addMhlGeneration(dir, 'Day 1', one, info)).rejects.toThrow(/is missing/);
    await writeFile(chainPath, chain.replace(/<path>[^<]+<\/path>/, '<path>../../secret.mhl</path>'));
    await expect(addMhlGeneration(dir, 'Day 1', one, info)).rejects.toThrow(MhlHistoryError);
  });

  it('is not rewritten when the chain holds anything this app would lose', async () => {
    await addMhlGeneration(dir, 'Day 1', one, info);
    const chainPath = join(dir, MHL_FOLDER, MHL_CHAIN);
    const chain = await readFile(chainPath, 'utf8');
    for (const odd of [chain.replace('</ascmhldirectory>', '<note>kept by another tool</note></ascmhldirectory>'), chain.replace('sequencenr="1"', 'sequencenr="1" extra="x"'), chain.replace('</hashlist>', '')]) {
      await writeFile(chainPath, odd);
      const before = await snapshot();
      await expect(addMhlGeneration(dir, 'Day 1', one, info)).rejects.toThrow(MhlHistoryError);
      expect(await snapshot()).toEqual(before);
    }
  });

  it('reads the chain the way the reference tool writes it', async () => {
    const first = await addMhlGeneration(dir, 'Day 1', one, info);
    const chainPath = join(dir, MHL_FOLDER, MHL_CHAIN);
    // lxml writes the header with single quotes and may leave no final newline.
    await writeFile(chainPath, (await readFile(chainPath, 'utf8')).replace('<?xml version="1.0" encoding="UTF-8"?>', "<?xml version='1.0' encoding='UTF-8'?>").trimEnd());
    const second = await addMhlGeneration(dir, 'Day 1', one, { ...info, now: new Date(Date.now() + 5000) });
    expect(second).toMatch(/^0002_/);
    const chain = await readFile(chainPath, 'utf8');
    expect([...chain.matchAll(/<path>([^<]+)<\/path>/g)].map((m) => m[1])).toEqual([first, second]);
  });

  it('turns away a chain made to tie the app up, quickly', async () => {
    await mkdir(join(dir, MHL_FOLDER));
    const chainPath = join(dir, MHL_FOLDER, MHL_CHAIN);
    // Unclosed entries made the old pattern search take minutes; too many closed ones is past the size limit.
    for (const text of ['<hashlist>'.repeat(300_000), '<hashlist sequencenr="1"><path>a.mhl</path><c4>c4xxxxxxxxxxxxxxxxxxxxxxxx</c4></hashlist>\n'.repeat(60_000)]) {
      await writeFile(chainPath, text);
      const t = Date.now();
      await expect(addMhlGeneration(dir, 'Day 1', one, info)).rejects.toThrow(MhlHistoryError);
      expect(Date.now() - t).toBeLessThan(2000);
    }
  });

  it('turns away generation numbers no real history reaches', async () => {
    await mkdir(join(dir, MHL_FOLDER));
    await writeFile(join(dir, MHL_FOLDER, `${'9'.repeat(40)}_x_2026-11-28_000000Z.mhl`), '');
    await expect(addMhlGeneration(dir, 'Day 1', one, info)).rejects.toThrow(/generation number/);
    expect((await readdir(join(dir, MHL_FOLDER))).some((n) => n.startsWith('Infinity'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('is not followed when its folder is a link', async () => {
    await mkdir(join(dir, 'elsewhere'));
    await symlink(join(dir, 'elsewhere'), join(dir, MHL_FOLDER));
    await expect(addMhlGeneration(dir, 'Day 1', one, info)).rejects.toThrow(/a link or a file/);
    expect(await readdir(join(dir, 'elsewhere'))).toEqual([]);
  });
});

/** A cloud that takes recordings but refuses every proxy, after starting an upload session for it. */
class NoProxyCloud extends FakeCloud {
  override async send(file: SendFile, ctx: SendContext): Promise<SendResult> {
    if (!file.relPath.includes('Proxies/')) return super.send(file, ctx);
    await ctx.saveCheckpoint({ uploadUrl: 'https://upload.example/session-1' });
    throw new Error('ECONNRESET');
  }
}

describe('proxy names and failures', () => {
  it('gives recordings that differ only by extension their own proxies, and never replaces a file that is there', async () => {
    const drive = join(dir, 'drive');
    makeClip(join(drive, 'A001.mov'), { seconds: 1, timecode: '01:00:00:00' });
    makeClip(join(drive, 'A001.mp4'), { seconds: 2, codec: 'h264', timecode: '02:00:00:00' });
    makeClip(join(drive, 'B001.mov'), { seconds: 1, timecode: '03:00:00:00' });
    const recs = await scanVolume(await describeFolder(drive, 'drive', null, true));
    const mods: Modifications = { split: false, renameTemplate: null, folderTemplate: 'Day 1', sidecars: { sha256: true, md5: false }, proxies: true, mhl: true };
    const raid = new FolderDestination(preset({ id: 'raid', kind: 'folder', config: { path: join(dir, 'raid') }, modifications: mods }));
    const box = new FakeCloud(preset({ id: 'box', kind: 'box', modifications: { ...mods, mhl: false } }));
    // Something is already in the folder under the name B001's proxy would take.
    const proxies = join(dir, 'raid', 'Day 1', 'Proxies');
    await mkdir(proxies, { recursive: true });
    await writeFile(join(proxies, 'B001_proxy.mov'), 'an earlier delivery');
    const store = new JobStore(join(dir, 'jobs'));
    await store.load();
    const r = new TransferRunner(store, { stagingDir: join(dir, 'staging'), proxyMaker: new FfmpegProxyMaker({ hardware: false }), retryDelayMs: 1 });
    r.setDestination(raid);
    r.setDestination(box);
    const job = await store.create(jobFromRecordings({ recordings: recs, destinations: [raid, box] }));
    r.start();
    const done = await r.waitFor(job.id);
    await r.stop();
    expect(done.status).toBe('done');

    expect(await readFile(join(proxies, 'B001_proxy.mov'), 'utf8')).toBe('an earlier delivery');
    for (const id of ['raid', 'box']) {
      const rels = done.items.map((it) => it.deliveries[id].proxy!.relPath);
      expect(new Set(rels).size).toBe(3);
      expect(rels.filter((p) => p.startsWith('Day 1/Proxies/A001_proxy')).sort()).toEqual(['Day 1/Proxies/A001_proxy (2).mov', 'Day 1/Proxies/A001_proxy.mov']);
    }
    expect(done.items.find((it) => it.title === 'B001')!.deliveries.raid.proxy!.relPath).toBe('Day 1/Proxies/B001_proxy (2).mov');
    // Every proxy recorded as verified is the file that is there.
    for (const it of done.items) {
      const p = it.deliveries.raid.proxy!;
      expect((await hashFile(join(dir, 'raid', ...p.relPath.split('/')), [])).sha256).toBe(p.hashes.sha256);
      expect(box.stored.get(it.deliveries.box.proxy!.relPath)?.length).toBe(p.size);
    }
    // And the folder's history lists each file once.
    const mhlDir = join(dir, 'raid', 'Day 1', MHL_FOLDER);
    const lists = (await readdir(mhlDir)).filter((n) => n.endsWith('.mhl'));
    const paths = parseHashList(await readFile(join(mhlDir, lists[0]), 'utf8')).map((f) => f.path);
    expect(new Set(paths).size).toBe(paths.length);
  });

  it('keeps the proxy where it was planned when a job is run again', async () => {
    const drive = join(dir, 'drive');
    makeClip(join(drive, 'A001.mov'), { seconds: 1 });
    const recs = await scanVolume(await describeFolder(drive, 'drive', null, true));
    const mods: Modifications = { split: false, renameTemplate: null, folderTemplate: '', sidecars: { sha256: false, md5: false }, proxies: true };
    const box = new FakeCloud(preset({ id: 'box', kind: 'box', modifications: mods }));
    const store = new JobStore(join(dir, 'jobs'));
    await store.load();
    const r = new TransferRunner(store, { stagingDir: join(dir, 'staging'), proxyMaker: new FfmpegProxyMaker({ hardware: false }), retryDelayMs: 1 });
    r.setDestination(box);
    const job = await store.create(jobFromRecordings({ recordings: recs, destinations: [box] }));
    r.start();
    const done = await r.waitFor(job.id);
    expect(done.items[0].deliveries.box.proxyPlannedRelPath).toBe('Proxies/A001_proxy.mov');
    expect(done.items[0].deliveries.box.proxy!.relPath).toBe('Proxies/A001_proxy.mov');
    // A second drive with a recording of the same name gets the next free proxy name, as its recording does.
    const drive2 = join(dir, 'drive2');
    makeClip(join(drive2, 'A001.mp4'), { seconds: 1, codec: 'h264' });
    const job2 = await store.create(jobFromRecordings({ recordings: await scanVolume(await describeFolder(drive2, 'drive2', null, true)), destinations: [box] }));
    r.poke();
    const done2 = await r.waitFor(job2.id);
    await r.stop();
    expect(done2.items[0].deliveries.box.proxy!.relPath).toBe('Proxies/A001_proxy (2).mov');
  });

  it('drops the upload session of a proxy it has given up on', async () => {
    const drive = join(dir, 'drive');
    makeClip(join(drive, 'Keynote.mov'), { seconds: 1 });
    const recs = await scanVolume(await describeFolder(drive, 'drive', null, true));
    const cloud = new NoProxyCloud(preset({ id: 'od', kind: 'onedrive', modifications: { split: false, renameTemplate: null, folderTemplate: '', sidecars: { sha256: true, md5: false }, proxies: true } }));
    const store = new JobStore(join(dir, 'jobs'));
    await store.load();
    const r = new TransferRunner(store, { stagingDir: join(dir, 'staging'), retryDelayMs: 1, proxyMaker: new FfmpegProxyMaker({ hardware: false }) });
    r.setDestination(cloud);
    const job = await store.create(jobFromRecordings({ recordings: recs, destinations: [cloud] }));
    r.start();
    const done = await r.waitFor(job.id);
    await r.stop();
    expect(done.status).toBe('done');
    const del = done.items[0].deliveries.od;
    expect(del.status).toBe('verified');
    expect(del.proxyError).toBe('ECONNRESET');
    expect(del.proxyCheckpoint).toBeUndefined();
    expect(await readFile(join(dir, 'jobs', `${job.id}.json`), 'utf8')).not.toContain('upload.example');
  });

  it('says why there is no proxy without saying where files are on this computer', async () => {
    const drive = join(dir, 'drive');
    makeClip(join(drive, 'Keynote.mov'), { seconds: 1 });
    const recs = await scanVolume(await describeFolder(drive, 'drive', null, true));
    const staging = join(dir, 'staging');
    const raid = new FolderDestination(preset({ id: 'raid', name: 'RAID', kind: 'folder', config: { path: join(dir, 'raid') }, modifications: { split: false, renameTemplate: null, folderTemplate: '', sidecars: { sha256: false, md5: false }, proxies: true } }));
    const store = new JobStore(join(dir, 'jobs'));
    await store.load();
    const r = new TransferRunner(store, {
      stagingDir: staging,
      retryDelayMs: 1,
      report: { branding: () => reportBranding(null) },
      proxyMaker: { canMake: () => true, make: async (_it, input, out) => Promise.reject(new Error(`ENOENT: no such file or directory, open '${out}' (from ${input})`)) }
    });
    r.setDestination(raid);
    const warnings: string[] = [];
    r.on('warning', (_j, w: string) => warnings.push(w));
    const job = await store.create(jobFromRecordings({ recordings: recs, destinations: [raid] }));
    r.start();
    const done = await r.waitFor(job.id);
    await r.stop();
    const err = done.items[0].deliveries.raid.proxyError!;
    expect(err).toContain('the staging folder');
    // The folder destination is called by its name (with the separator this system uses after it).
    expect(err).toMatch(/RAID[\\/]Keynote\.mov/);
    expect(err).not.toContain(dir);
    expect(warnings.join('\n')).not.toContain(dir);
    const report = (await readdir(join(dir, 'raid'))).find((n) => n.endsWith('.html'))!;
    const html = await readFile(join(dir, 'raid', report), 'utf8');
    expect(html).toContain('No proxy:');
    expect(html).not.toContain(dir);
  });

  it('reports an ffmpeg failure by its last real line, with file names in place of paths', async () => {
    const stderr = ['frame=12', 'out_time_us=400000', 'progress=continue', '[in#0 @ 0x55d5] Error opening input: Invalid data', 'Error opening input file /Users/sam/Library/Application Support/camera-dit/staging/j/i/Keynote.mov.', 'speed=1.2x', 'progress=end', ''].join('\n');
    expect(toolReason(new ToolError('/Applications/camera-dit.app/Contents/Resources/bin/ffmpeg', 183, stderr), ['/Users/sam/Library/Application Support/camera-dit/staging/j/i/Keynote.mov'])).toBe('Error opening input file Keynote.mov.');
    const bad = join(dir, 'in a folder', 'Broken.mov');
    await mkdir(join(dir, 'in a folder'));
    await writeFile(bad, Buffer.alloc(4096, 1));
    const made = new FfmpegProxyMaker({ hardware: false }).make({ duration: 1, media: { videoCodec: 'h264' } } as never, bad, join(dir, 'out', 'Broken_proxy.mov'), [], { signal: new AbortController().signal });
    await expect(made).rejects.toThrow(/^ffmpeg could not convert it: /);
    await expect(made).rejects.not.toThrow(dir);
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
