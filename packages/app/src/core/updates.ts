// Updates from GitHub Releases in the public camera-dit-releases repo. This is the part that decides what to do, in plain Node so it can be
// tested; the Electron shell supplies a driver that does the checking, downloading and installing.
//
// A transfer always comes first. A new version is downloaded only while no transfer is running or queued (so it
// never competes with an upload for bandwidth), and the app restarts into it only when the operator says so or
// quits. A Mac copy that isn't signed can't replace itself, so there the app only says a new version is out and
// links to it.

import type { UpdateView } from '../shared/api.js';

/** Where releases are published: a public repo of installers only, so the code's repo can stay private. */
export const RELEASES_URL = 'https://github.com/horinezachary/camera-dit-releases/releases';

export interface UpdateDriver {
  /** This copy's version. */
  readonly current: string;
  /**
   * 'auto' downloads and installs; 'notify' only says a version is out (an unsigned Mac app); 'off' never checks
   * (a copy run from source, or a system without installers).
   */
  readonly mode: 'auto' | 'notify' | 'off';
  /** Why updates are off or only shown, in words for the operator. */
  readonly reason?: string;
  /** The newer version on GitHub, or null when this one is the latest. */
  check(): Promise<string | null>;
  download(onProgress: (percent: number) => void): Promise<void>;
  /** Stops cleanly, installs the downloaded version and opens it. */
  install(): Promise<void>;
}

export interface UpdateManagerOptions {
  /** True while a transfer is running or waiting to run. */
  busy(): boolean;
  changed(): void;
  notice(level: 'info' | 'warning', message: string): void;
  /** How often to look for a new version. Six hours by default. */
  intervalMs?: number;
  /** How long after starting to look the first time. */
  firstCheckMs?: number;
}

export class UpdateManager {
  private state: Omit<UpdateView, 'current' | 'mode'> = { status: 'idle', version: null, percent: null, message: null, url: null, checkedAt: null };
  private timers: NodeJS.Timeout[] = [];
  private checking: Promise<void> | null = null;

  constructor(
    private readonly driver: UpdateDriver | null,
    private readonly opts: UpdateManagerOptions
  ) {}

  view(): UpdateView {
    const d = this.driver;
    if (!d || d.mode === 'off') {
      return { current: d?.current ?? '', mode: 'off', status: 'off', version: null, percent: null, message: d?.reason ?? 'Updates come with installed copies of the app.', url: null, checkedAt: null };
    }
    return { current: d.current, mode: d.mode, ...this.state };
  }

  start(): void {
    if (!this.driver || this.driver.mode === 'off') return;
    const first = setTimeout(() => void this.check(false), this.opts.firstCheckMs ?? 10_000);
    const every = setInterval(() => void this.check(false), this.opts.intervalMs ?? 6 * 3600_000);
    first.unref?.();
    every.unref?.();
    this.timers.push(first, every);
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  /** Looks for a new version. By hand, a failure is an error the caller shows; on the timer it is only noted. */
  async check(byHand = true): Promise<void> {
    const d = this.driver;
    if (!d || d.mode === 'off') {
      if (byHand) throw new Error(this.view().message ?? 'Updates are off.');
      return;
    }
    // Once a version is downloading or downloaded there is nothing new to look for until the app restarts.
    if (this.state.status === 'downloading' || this.state.status === 'ready') return;
    if (this.checking) return this.checking;
    this.checking = (async () => {
      this.set({ status: 'checking', message: null });
      try {
        const version = await d.check();
        const checkedAt = new Date().toISOString();
        if (!version) return this.set({ status: 'latest', version: null, url: null, checkedAt });
        const isNew = version !== this.state.version;
        this.set({ version, url: `${RELEASES_URL}/tag/v${version}`, checkedAt });
        if (d.mode === 'notify') {
          this.set({ status: 'available', message: d.reason ?? null });
          if (isNew) this.opts.notice('info', `camera-dit ${version} is out. Download it from Settings.`);
          return;
        }
        this.set({ status: 'waiting' });
        this.downloadIfFree();
      } catch (err) {
        this.set({ status: 'error', message: `Couldn't check for updates: ${err instanceof Error ? err.message : String(err)}` });
        if (byHand) throw new Error(this.state.message!);
      } finally {
        this.checking = null;
      }
    })();
    return this.checking;
  }

  /** Called whenever transfers change, so a waiting download starts once they are all done. */
  jobsChanged(): void {
    if (this.state.status === 'waiting') this.downloadIfFree();
  }

  private downloadIfFree(): void {
    if (this.state.status !== 'waiting' || this.opts.busy()) return;
    const d = this.driver!;
    this.set({ status: 'downloading', percent: 0 });
    d.download((p) => this.set({ percent: Math.max(0, Math.min(100, Math.round(p))) }))
      .then(() => {
        this.set({ status: 'ready', percent: 100 });
        this.opts.notice('info', `camera-dit ${this.state.version} is ready. It installs when you quit, or restart now from Settings.`);
      })
      .catch((err) => this.set({ status: 'error', percent: null, message: `The update didn't download: ${err instanceof Error ? err.message : String(err)}` }));
  }

  /** Restarts into the downloaded version. Not while a transfer is running: pause or finish it first. */
  async install(): Promise<void> {
    if (this.state.status !== 'ready') throw new Error('No update is ready to install.');
    if (this.opts.busy()) throw new Error('A transfer is running. Restart once it finishes, or pause it first.');
    await this.driver!.install();
  }

  private set(patch: Partial<UpdateManager['state']>): void {
    this.state = { ...this.state, ...patch };
    this.opts.changed();
  }
}
