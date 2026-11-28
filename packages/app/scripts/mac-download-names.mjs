// Renames the Mac downloads so it is clear which Mac each one is for, and rewrites the update feed to match.
// electron-builder can only put "arm64" or "x64" in a name, so it builds camera-dit-<version>-mac-<arch>.<dmg|zip>
// and this turns them into:
//   camera-dit-<version>-mac-apple-silicon.dmg        camera-dit-<version>-mac-intel.dmg
//   camera-dit-<version>-mac-apple-silicon-arm64.zip  camera-dit-<version>-mac-intel-x64.zip
// The zips are what installed copies update from, and the updater picks the Apple silicon one by finding "arm64"
// in its name, so the zips keep it. Run with the release folder: `node scripts/mac-download-names.mjs release`.
// It does nothing when there are no Mac files, so it is safe after a Windows build.

import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MACS = { arm64: 'apple-silicon', x64: 'intel' };

/** The download name for one electron-builder Mac file, or null if the name isn't one of ours. */
export function macDownloadName(name) {
  const m = /^(.+-mac)-(arm64|x64)\.(dmg|zip)(\.blockmap)?$/.exec(name);
  if (!m) return null;
  const [, stem, arch, ext, blockmap = ''] = m;
  return `${stem}-${MACS[arch]}${ext === 'zip' ? `-${arch}` : ''}.${ext}${blockmap}`;
}

/** Renames the Mac files in `dir` and the names latest-mac.yml gives them. Returns the renames done. */
export async function nameMacDownloads(dir) {
  const renames = [];
  for (const name of await readdir(dir)) {
    const to = macDownloadName(name);
    if (!to) continue;
    await rename(join(dir, name), join(dir, to));
    renames.push([name, to]);
  }
  if (!renames.length) return renames;
  const feed = join(dir, 'latest-mac.yml');
  let yml = await readFile(feed, 'utf8');
  for (const [from, to] of renames) {
    // Feed lines are `url: <name>` and `path: <name>`; matching the whole value leaves longer names alone.
    yml = yml.replace(new RegExp(`^(\\s*(?:- )?(?:url|path): )${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'gm'), `$1${to}`);
  }
  for (const [from] of renames) {
    if (new RegExp(`: ${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm').test(yml)) throw new Error(`latest-mac.yml still names ${from}`);
  }
  await writeFile(feed, yml);
  return renames;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const renames = await nameMacDownloads(process.argv[2] ?? 'release');
  for (const [from, to] of renames) console.log(`${from} -> ${to}`);
}
