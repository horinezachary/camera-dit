import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MemorySecretStore } from '@dit/engine';
import { AppCore } from '../src/core/app-core.js';
import { UpdateManager, type UpdateDriver } from '../src/core/updates.js';

function fakeDriver(over: Partial<UpdateDriver> = {}) {
  let release: () => void = () => {};
  const d = {
    current: '0.2.0',
    mode: 'auto' as UpdateDriver['mode'],
    latest: '0.3.0' as string | null,
    downloads: 0,
    installs: 0,
    check: vi.fn(async () => d.latest),
    download: vi.fn(async (onProgress: (p: number) => void) => {
      d.downloads++;
      onProgress(42.4);
      await new Promise<void>((r) => (release = r));
    }),
    install: vi.fn(async () => {
      d.installs++;
    }),
    finishDownload: () => release(),
    ...over
  };
  return d;
}

function manager(driver: UpdateDriver | null, busy = { value: false }) {
  const notices: string[] = [];
  const m = new UpdateManager(driver, { busy: () => busy.value, changed: () => {}, notice: (_l, msg) => notices.push(msg) });
  return { m, notices, busy };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('UpdateManager', () => {
  it('downloads a new version, then installs it when asked', async () => {
    const d = fakeDriver();
    const { m, notices } = manager(d);
    expect(m.view()).toMatchObject({ current: '0.2.0', mode: 'auto', status: 'idle' });
    await m.check();
    expect(m.view()).toMatchObject({ status: 'downloading', version: '0.3.0', percent: 42, url: 'https://github.com/horinezachary/camera-dit/releases/tag/v0.3.0' });
    // Nothing more to look for while it downloads.
    await m.check();
    expect(d.check).toHaveBeenCalledTimes(1);
    d.finishDownload();
    await tick();
    expect(m.view()).toMatchObject({ status: 'ready', percent: 100 });
    expect(notices).toEqual(['camera-dit 0.3.0 is ready. It installs when you quit, or restart now from Settings.']);
    await m.install();
    expect(d.installs).toBe(1);
  });

  it('waits for transfers to finish before downloading, and will not restart under one', async () => {
    const d = fakeDriver();
    const { m, busy } = manager(d, { value: true });
    await m.check();
    expect(m.view().status).toBe('waiting');
    expect(d.downloads).toBe(0);
    m.jobsChanged();
    expect(d.downloads).toBe(0);
    busy.value = false;
    m.jobsChanged();
    expect(m.view().status).toBe('downloading');
    d.finishDownload();
    await tick();
    busy.value = true;
    await expect(m.install()).rejects.toThrow(/transfer is running/);
    expect(d.installs).toBe(0);
  });

  it('says this is the latest, and explains a failed check only when asked by hand', async () => {
    const d = fakeDriver();
    d.latest = null;
    const { m } = manager(d);
    await m.check();
    expect(m.view()).toMatchObject({ status: 'latest', version: null });
    expect(m.view().checkedAt).toBeTruthy();
    d.check.mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND github.com'));
    await m.check(false);
    expect(m.view()).toMatchObject({ status: 'error', message: "Couldn't check for updates: getaddrinfo ENOTFOUND github.com" });
    d.check.mockRejectedValueOnce(new Error('offline'));
    await expect(m.check(true)).rejects.toThrow("Couldn't check for updates: offline");
    await expect(m.install()).rejects.toThrow(/No update is ready/);
  });

  it('only links to the download on a Mac copy that cannot update itself, and says so once per version', async () => {
    const d = fakeDriver({ mode: 'notify', reason: "This copy of the app isn't signed." });
    const { m, notices } = manager(d);
    await m.check();
    await m.check();
    expect(m.view()).toMatchObject({ mode: 'notify', status: 'available', version: '0.3.0', message: "This copy of the app isn't signed." });
    expect(d.downloads).toBe(0);
    expect(notices).toEqual(['camera-dit 0.3.0 is out. Download it from Settings.']);
    await expect(m.install()).rejects.toThrow(/No update is ready/);
  });

  it('is off without a driver or when run from source', async () => {
    expect(manager(null).m.view()).toMatchObject({ mode: 'off', status: 'off', message: 'Updates come with installed copies of the app.' });
    const d = fakeDriver({ mode: 'off', reason: 'Updates come with installed copies of the app.' });
    const { m } = manager(d);
    m.start();
    await expect(m.check()).rejects.toThrow(/installed copies/);
    expect(d.check).not.toHaveBeenCalled();
    m.stop();
  });

  it('checks on its own after starting, through the app core', async () => {
    const d = fakeDriver();
    d.latest = null;
    const dir = await mkdtemp(join(tmpdir(), 'dit-upd-'));
    const core = new AppCore({ dataDir: dir, secrets: new MemorySecretStore(), openExternal: async () => {}, watchVolumes: false, updates: d, updateTiming: { firstCheckMs: 5 } });
    await core.init();
    await vi.waitFor(() => expect(core.snapshot().update.status).toBe('latest'));
    d.latest = '0.3.0';
    await core.checkForUpdates();
    expect(core.snapshot().update).toMatchObject({ status: 'downloading', version: '0.3.0' });
    d.finishDownload();
    await vi.waitFor(() => expect(core.snapshot().update.status).toBe('ready'));
    await core.installUpdate();
    expect(d.installs).toBe(1);
    await core.close();
  });
});
