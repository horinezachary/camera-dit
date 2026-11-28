import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error The release script is plain JavaScript with no type declarations.
import { macDownloadName, nameMacDownloads } from '../scripts/mac-download-names.mjs';

// What electron-builder writes for a Mac build with artifactName ${productName}-${version}-mac-${arch}.${ext}.
const FEED = `version: 0.2.0
files:
  - url: camera-dit-0.2.0-mac-x64.zip
    sha512: aaa
    size: 1
  - url: camera-dit-0.2.0-mac-arm64.zip
    sha512: bbb
    size: 2
  - url: camera-dit-0.2.0-mac-x64.dmg
    sha512: ccc
    size: 3
  - url: camera-dit-0.2.0-mac-arm64.dmg
    sha512: ddd
    size: 4
path: camera-dit-0.2.0-mac-x64.zip
sha512: aaa
releaseDate: '2026-11-28T12:50:19.637Z'
`;

describe('Mac download names', () => {
  it('names each Mac file for Apple silicon or Intel, keeping arm64 in the update zip', () => {
    expect(macDownloadName('camera-dit-0.2.0-mac-arm64.dmg')).toBe('camera-dit-0.2.0-mac-apple-silicon.dmg');
    expect(macDownloadName('camera-dit-0.2.0-mac-x64.dmg.blockmap')).toBe('camera-dit-0.2.0-mac-intel.dmg.blockmap');
    expect(macDownloadName('camera-dit-0.2.0-mac-arm64.zip')).toBe('camera-dit-0.2.0-mac-apple-silicon-arm64.zip');
    expect(macDownloadName('camera-dit-0.2.0-mac-x64.zip.blockmap')).toBe('camera-dit-0.2.0-mac-intel-x64.zip.blockmap');
    expect(macDownloadName('camera-dit-Setup-0.2.0.exe')).toBeNull();
    expect(macDownloadName('latest-mac.yml')).toBeNull();
  });

  it('renames the files and the update feed together', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dit-names-'));
    const built = ['zip', 'zip.blockmap', 'dmg', 'dmg.blockmap'].flatMap((e) => [`camera-dit-0.2.0-mac-arm64.${e}`, `camera-dit-0.2.0-mac-x64.${e}`]);
    for (const n of [...built, 'builder-debug.yml']) await writeFile(join(dir, n), n);
    await writeFile(join(dir, 'latest-mac.yml'), FEED);
    await nameMacDownloads(dir);
    expect((await readdir(dir)).sort()).toEqual(
      [
        'builder-debug.yml',
        'camera-dit-0.2.0-mac-apple-silicon-arm64.zip',
        'camera-dit-0.2.0-mac-apple-silicon-arm64.zip.blockmap',
        'camera-dit-0.2.0-mac-apple-silicon.dmg',
        'camera-dit-0.2.0-mac-apple-silicon.dmg.blockmap',
        'camera-dit-0.2.0-mac-intel-x64.zip',
        'camera-dit-0.2.0-mac-intel-x64.zip.blockmap',
        'camera-dit-0.2.0-mac-intel.dmg',
        'camera-dit-0.2.0-mac-intel.dmg.blockmap',
        'latest-mac.yml'
      ].sort()
    );
    const feed = await readFile(join(dir, 'latest-mac.yml'), 'utf8');
    expect(feed).toBe(
      FEED.replaceAll('mac-x64.zip', 'mac-intel-x64.zip')
        .replaceAll('mac-arm64.zip', 'mac-apple-silicon-arm64.zip')
        .replaceAll('mac-x64.dmg', 'mac-intel.dmg')
        .replaceAll('mac-arm64.dmg', 'mac-apple-silicon.dmg')
    );
    // The updater picks the Apple silicon zip by finding "arm64" in its name, and the Intel one by its absence.
    const zips = [...feed.matchAll(/url: (\S+\.zip)$/gm)].map((m) => m[1]);
    expect(zips.filter((z) => z.includes('arm64'))).toEqual(['camera-dit-0.2.0-mac-apple-silicon-arm64.zip']);
    expect(zips.filter((z) => !z.includes('arm64'))).toEqual(['camera-dit-0.2.0-mac-intel-x64.zip']);
    // A Windows build has no Mac files, so nothing changes.
    expect(await nameMacDownloads(await mkdtemp(join(tmpdir(), 'dit-names-')))).toEqual([]);
  });
});
