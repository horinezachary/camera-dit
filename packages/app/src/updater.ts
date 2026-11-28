// The updater for installed copies: electron-updater reading this repo's GitHub Releases (the feed is set by
// `publish` in electron-builder.yml and baked into the installer). The core decides when to check, download and
// install; this only does each step.

import { app } from 'electron';
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import electronUpdater from 'electron-updater';
import type { UpdateDriver } from './core/updates.js';

const { autoUpdater } = electronUpdater;

/**
 * A Mac app can only replace itself when it carries a Developer ID signature: macOS checks that the new copy is
 * signed by the same developer. Without one the app says a new version is out and links to the download.
 */
function macSignedByDeveloper(): Promise<boolean> {
  // The running binary is camera-dit.app/Contents/MacOS/camera-dit; codesign wants the .app.
  const bundle = join(dirname(app.getPath('exe')), '..', '..');
  return new Promise((resolve) => {
    execFile('/usr/bin/codesign', ['-dv', '--verbose=2', bundle], (err, _out, stderr) => resolve(!err && /Authority=Developer ID Application/.test(String(stderr))));
  });
}

export async function electronUpdateDriver(onInstall: () => Promise<void>): Promise<UpdateDriver> {
  const current = app.getVersion();
  if (!app.isPackaged) return off(current, 'Updates come with installed copies of the app.');
  if (process.platform !== 'darwin' && process.platform !== 'win32') return off(current, 'Updates are only for the Mac and Windows installers.');

  let mode: UpdateDriver['mode'] = 'auto';
  let reason: string | undefined;
  if (process.platform === 'darwin' && !(await macSignedByDeveloper())) {
    mode = 'notify';
    reason = "This copy of the app isn't signed, so it can't update itself. Download the new version and drag it into Applications.";
  }

  // The core starts downloads only when no transfer is running, and installs only when asked or on quit.
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = mode === 'auto';
  autoUpdater.allowPrerelease = false;
  autoUpdater.logger = null;

  async function check(): Promise<string | null> {
    const r = await autoUpdater.checkForUpdates();
    return r?.isUpdateAvailable ? r.updateInfo.version : null;
  }

  async function download(onProgress: (percent: number) => void): Promise<void> {
    const listener = (p: { percent: number }) => onProgress(p.percent);
    autoUpdater.on('download-progress', listener);
    try {
      await autoUpdater.downloadUpdate();
    } finally {
      autoUpdater.off('download-progress', listener);
    }
  }

  async function install(): Promise<void> {
    // Transfers stop at a checkpoint first, as they do on any quit, and pick up from there in the new version.
    await onInstall();
    autoUpdater.quitAndInstall();
  }

  return { current, mode, reason, check, download, install };
}

/** A copy that never checks: run from source, or on a system without installers. */
function off(current: string, reason: string): UpdateDriver {
  const never = async () => {
    throw new Error(reason);
  };
  return { current, mode: 'off', reason, check: never, download: never, install: never };
}
