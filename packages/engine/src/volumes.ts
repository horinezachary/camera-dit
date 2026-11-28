// Drive detection. Watches for volumes mounting and unmounting, and identifies each by a stable id so a label such
// as "Deck 2 / Slot A" and the transfer history follow the drive across shows. Only the platform parts differ:
// macOS reads /Volumes and diskutil, Linux (development and CI) reads the usual mount folders, and Windows arrives
// in phase 2 behind the same interface.

import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { watch, type FSWatcher } from 'node:fs';
import { readdir, readFile, realpath, stat, statfs } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

export interface Volume {
  /** Stable across mounts: the volume UUID where the OS gives one, else name and size. */
  id: string;
  name: string;
  mountPoint: string;
  fileSystem: string | null;
  totalBytes: number | null;
  freeBytes: number | null;
  /** True for a drive the operator added by hand as a folder. */
  manual?: boolean;
}

export interface VolumeProvider {
  list(): Promise<Volume[]>;
  /** Folders whose contents change when a drive mounts or unmounts. */
  watchRoots(): string[];
}

export class MacVolumes implements VolumeProvider {
  watchRoots(): string[] {
    return ['/Volumes'];
  }

  async list(): Promise<Volume[]> {
    const root = await realpath('/');
    const out: Volume[] = [];
    let names: string[] = [];
    try {
      names = await readdir('/Volumes');
    } catch {
      return out;
    }
    for (const name of names) {
      const mountPoint = join('/Volumes', name);
      try {
        // The boot volume appears in /Volumes as a link to /.
        if ((await realpath(mountPoint)) === root) continue;
        const info = await diskutilInfo(mountPoint);
        if (info.internal && !info.removable) continue;
        out.push({
          id: info.uuid ?? `${name}:${info.size ?? 0}`,
          name,
          mountPoint,
          fileSystem: info.fs,
          totalBytes: info.size,
          freeBytes: info.free
        });
      } catch {
        // A volume that disappears mid-listing is simply not listed.
      }
    }
    return out;
  }
}

async function diskutilInfo(mount: string): Promise<{ uuid: string | null; fs: string | null; size: number | null; free: number | null; internal: boolean; removable: boolean }> {
  const { stdout } = await execFileP('diskutil', ['info', '-plist', mount]);
  const str = (key: string) => new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(stdout)?.[1] ?? null;
  const int = (key: string) => {
    const v = new RegExp(`<key>${key}</key>\\s*<integer>(\\d+)</integer>`).exec(stdout)?.[1];
    return v ? Number(v) : null;
  };
  const bool = (key: string) => new RegExp(`<key>${key}</key>\\s*<true/>`).test(stdout);
  return {
    uuid: str('VolumeUUID'),
    fs: str('FilesystemName') ?? str('FilesystemType'),
    size: int('TotalSize') ?? int('Size'),
    free: int('APFSContainerFree') ?? int('FreeSpace'),
    internal: bool('Internal'),
    removable: bool('Removable') || bool('RemovableMedia') || bool('Ejectable')
  };
}

export class LinuxVolumes implements VolumeProvider {
  private readonly roots: string[];
  constructor() {
    const user = userInfo().username;
    this.roots = [`/media/${user}`, `/run/media/${user}`, '/media'];
  }

  watchRoots(): string[] {
    return this.roots;
  }

  async list(): Promise<Volume[]> {
    const mounts = await readFile('/proc/mounts', 'utf8').catch(() => '');
    const fsOf = new Map(mounts.split('\n').map((l) => l.split(' ')).filter((p) => p.length > 2).map((p) => [p[1].replace(/\\040/g, ' '), p[2]]));
    const out: Volume[] = [];
    const seen = new Set<string>();
    for (const root of this.roots) {
      let names: string[] = [];
      try {
        names = await readdir(root);
      } catch {
        continue;
      }
      for (const name of names) {
        const mountPoint = join(root, name);
        if (seen.has(mountPoint) || !fsOf.has(mountPoint)) continue;
        seen.add(mountPoint);
        out.push(await describeFolder(mountPoint, name, fsOf.get(mountPoint) ?? null));
      }
    }
    return out;
  }
}

/** A folder as a volume: used for Linux mounts and for folders the operator adds by hand. */
export async function describeFolder(mountPoint: string, name: string, fileSystem: string | null = null, manual = false): Promise<Volume> {
  let total: number | null = null;
  let free: number | null = null;
  try {
    const s = await statfs(mountPoint);
    total = s.blocks * s.bsize;
    free = s.bavail * s.bsize;
  } catch {
    /* not every file system reports this */
  }
  const st = await stat(mountPoint);
  return { id: `${manual ? 'folder' : 'dev'}:${st.dev}:${st.ino}`, name, mountPoint, fileSystem, totalBytes: total, freeBytes: free, manual };
}

// USB disks (sleds and card readers) and anything Windows calls removable, with a drive letter. A sled shows as a
// fixed disk on a USB bus, so asking only for removable drives would miss it.
const WINDOWS_QUERY = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "$usb = Get-Disk | Where-Object { 'USB','SD','MMC' -contains $_.BusType } | Get-Partition | Get-Volume",
  "$rem = Get-Volume | Where-Object { $_.DriveType -eq 'Removable' }",
  "@($usb) + @($rem) | Where-Object { $_.DriveLetter } | Sort-Object UniqueId -Unique | Select-Object DriveLetter,FileSystemLabel,FileSystem,Size,SizeRemaining,UniqueId | ConvertTo-Json -Compress"
].join('; ');

interface WinVolume {
  DriveLetter: string | null;
  FileSystemLabel: string | null;
  FileSystem: string | null;
  Size: number | null;
  SizeRemaining: number | null;
  UniqueId: string | null;
}

/** Reads PowerShell's JSON, which is one object for one volume and an array for several. */
export function parseWindowsVolumes(json: string, systemDrive = 'C:'): Volume[] {
  if (!json.trim()) return [];
  const raw = JSON.parse(json) as WinVolume | WinVolume[];
  const list = Array.isArray(raw) ? raw : [raw];
  return list
    .filter((v) => v.DriveLetter && `${v.DriveLetter}:`.toUpperCase() !== systemDrive.toUpperCase())
    .map((v) => ({
      id: v.UniqueId ?? `${v.DriveLetter}:${v.Size ?? 0}`,
      name: v.FileSystemLabel || `Drive ${v.DriveLetter}`,
      mountPoint: `${v.DriveLetter}:\\`,
      fileSystem: v.FileSystem,
      totalBytes: v.Size,
      freeBytes: v.SizeRemaining
    }));
}

export class WindowsVolumes implements VolumeProvider {
  watchRoots(): string[] {
    // Windows has no folder that changes when a drive arrives; the watcher's poll finds it.
    return [];
  }

  async list(): Promise<Volume[]> {
    const { stdout } = await execFileP('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_QUERY], { windowsHide: true, timeout: 20_000 });
    return parseWindowsVolumes(stdout, process.env.SystemDrive ?? 'C:');
  }
}

export function defaultVolumeProvider(): VolumeProvider {
  if (process.platform === 'darwin') return new MacVolumes();
  if (process.platform === 'win32') return new WindowsVolumes();
  return new LinuxVolumes();
}

/** Emits 'added' and 'removed' with a Volume as drives come and go. */
export class VolumeWatcher extends EventEmitter {
  private known = new Map<string, Volume>();
  private watchers: FSWatcher[] = [];
  private timer: NodeJS.Timeout | null = null;
  private pending: NodeJS.Timeout | null = null;

  constructor(
    private readonly provider: VolumeProvider = defaultVolumeProvider(),
    private readonly pollMs = 5000
  ) {
    super();
  }

  current(): Volume[] {
    return [...this.known.values()];
  }

  async start(): Promise<void> {
    await this.refresh();
    for (const root of this.provider.watchRoots()) {
      try {
        this.watchers.push(watch(root, () => this.soon()));
      } catch {
        /* root does not exist on this machine */
      }
    }
    // Watching a folder misses some mounts on some systems, so a slow poll backs it up.
    this.timer = setInterval(() => void this.refresh(), this.pollMs);
  }

  stop(): void {
    for (const w of this.watchers) w.close();
    this.watchers = [];
    if (this.timer) clearInterval(this.timer);
    if (this.pending) clearTimeout(this.pending);
  }

  private soon(): void {
    if (this.pending) clearTimeout(this.pending);
    // A mount appears as several folder events; wait for them to settle.
    this.pending = setTimeout(() => void this.refresh(), 500);
  }

  async refresh(): Promise<void> {
    let now: Volume[];
    try {
      now = await this.provider.list();
    } catch {
      return;
    }
    const next = new Map(now.map((v) => [v.mountPoint, v]));
    for (const [mp, v] of this.known) if (!next.has(mp)) this.emit('removed', v);
    for (const [mp, v] of next) if (!this.known.has(mp)) this.emit('added', v);
    this.known = next;
  }
}
