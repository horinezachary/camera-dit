// Downloads static ffmpeg and ffprobe builds into vendor/<os>-<arch>, where the installer picks them up. The app
// uses them for probing, thumbnails and splitting; hashing never goes through ffmpeg.
//
//   node scripts/fetch-ffmpeg.mjs            this machine
//   node scripts/fetch-ffmpeg.mjs mac arm64  another target
//
// The sources are well-known static builds (GPL). Each can be replaced with FFMPEG_URL / FFPROBE_URL, for example to
// pin a version for a release.

import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const os = process.argv[2] ?? { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform];
const arch = process.argv[3] ?? process.arch;
const key = `${os}-${arch}`;
const riedl = (o, a, bin) => `https://ffmpeg.martin-riedl.de/redirect/latest/${o}/${a === 'x64' ? 'amd64' : a}/release/${bin}.zip`;

const SOURCES = {
  'mac-arm64': [riedl('macos', 'arm64', 'ffmpeg'), riedl('macos', 'arm64', 'ffprobe')],
  'mac-x64': [riedl('macos', 'x64', 'ffmpeg'), riedl('macos', 'x64', 'ffprobe')],
  'linux-x64': [riedl('linux', 'x64', 'ffmpeg'), riedl('linux', 'x64', 'ffprobe')],
  'linux-arm64': [riedl('linux', 'arm64', 'ffmpeg'), riedl('linux', 'arm64', 'ffprobe')],
  // One zip with both programs in bin/.
  'win-x64': ['https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip']
};

const urls = process.env.FFMPEG_URL ? [process.env.FFMPEG_URL, process.env.FFPROBE_URL].filter(Boolean) : SOURCES[key];
if (!urls) {
  console.error(`No ffmpeg source for ${key}. Set FFMPEG_URL and FFPROBE_URL.`);
  process.exit(1);
}

const exe = os === 'win' ? '.exe' : '';
const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
const out = join('vendor', key);
const work = await mkdtemp(join(tmpdir(), 'dit-ffmpeg-'));
try {
  await mkdir(out, { recursive: true });
  for (const [i, url] of urls.entries()) {
    console.log(`Downloading ${url}`);
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    const zip = join(work, `${i}.zip`);
    await writeFile(zip, Buffer.from(await res.arrayBuffer()));
    // bsdtar reads zip files on macOS, Windows 10 and later, and most Linux runners. On Windows the full path is
    // used, because Git Bash puts its own GNU tar, which can't read zip files, first on the PATH.
    execFileSync(tar, ['-xf', zip, '-C', work]);
  }
  for (const name of ['ffmpeg', 'ffprobe']) {
    const found = await find(work, `${name}${exe}`);
    if (!found) throw new Error(`${name}${exe} was not in the download`);
    const dest = join(out, `${name}${exe}`);
    await copyFile(found, dest);
    await chmod(dest, 0o755);
    if (os === (process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux') && arch === process.arch) {
      console.log(execFileSync(dest, ['-version']).toString().split('\n')[0]);
    }
  }
  console.log(`ffmpeg and ffprobe are in ${out}`);
} finally {
  await rm(work, { recursive: true, force: true });
}

async function find(dir, name) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isFile() && e.name === name) return p;
    if (e.isDirectory()) {
      const f = await find(p, name);
      if (f) return f;
    }
  }
  return null;
}
