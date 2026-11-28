// The Electron shell: one window, the app core, and the few things only Electron can do (folder dialogs, the
// keychain, opening the browser for sign-in, and printing reports to PDF).

import { app, BrowserWindow, dialog, ipcMain, net, protocol, safeStorage, shell } from 'electron';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setToolPaths } from '@dit/engine';
import { AppCore } from './core/app-core.js';
import { EncryptedFileSecretStore } from './core/secrets.js';
import { electronUpdateDriver } from './updater.js';
import { CORE_METHODS, type CoreApi } from './shared/api.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const appRoot = join(here, '..');

// Thumbnails are served from the app's data folder under their own scheme, so the window never gets file access.
protocol.registerSchemesAsPrivileged([{ scheme: 'thumb', privileges: { standard: true, secure: true, supportFetchAPI: false } }]);

let win: BrowserWindow | null = null;
let core: AppCore | null = null;

/** The packaged app carries its own ffmpeg and ffprobe; in development the ones on the PATH are used. */
function useBundledTools(): void {
  const bin = join(process.resourcesPath, 'bin');
  const ext = process.platform === 'win32' ? '.exe' : '';
  const ffmpeg = join(bin, `ffmpeg${ext}`);
  if (app.isPackaged && existsSync(ffmpeg)) setToolPaths({ ffmpeg, ffprobe: join(bin, `ffprobe${ext}`) });
}

/** Reports to PDF through a hidden window: the same Chromium that draws the app, so SVG logos print properly. */
async function printToPdf(html: string): Promise<Uint8Array> {
  const dir = await mkdtemp(join(tmpdir(), 'dit-report-'));
  const file = join(dir, 'report.html');
  const w = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true } });
  try {
    await writeFile(file, html);
    await w.loadFile(file);
    return await w.webContents.printToPDF({ pageSize: 'A4', printBackground: true, margins: { top: 0.55, bottom: 0.55, left: 0.47, right: 0.47 } });
  } finally {
    w.destroy();
    await rm(dir, { recursive: true, force: true });
  }
}

function openExternal(url: string): Promise<void> {
  if (!/^https:\/\//.test(url)) return Promise.reject(new Error('Only web links can be opened'));
  return shell.openExternal(url);
}

async function createWindow(): Promise<void> {
  win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 980,
    minHeight: 620,
    title: 'camera-dit',
    backgroundColor: '#111418',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: { preload: join(here, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false }
  });
  // Links never navigate the app window; web links open in the browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    void openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  await win.loadFile(join(appRoot, 'static', 'index.html'));
}

app.whenReady().then(async () => {
  useBundledTools();
  // Installers carry the icon in their bundle; `npm start` runs plain Electron, so show ours in the Dock there too.
  if (!app.isPackaged && process.platform === 'darwin') app.dock?.setIcon(join(appRoot, 'icons', 'icon.png'));
  // DIT_DATA_DIR keeps test and demo runs apart from the operator's real settings.
  const dataDir = process.env.DIT_DATA_DIR || app.getPath('userData');
  const thumbs = join(dataDir, 'thumbnails');
  protocol.handle('thumb', (req) => {
    const name = basename(decodeURIComponent(new URL(req.url).pathname));
    return net.fetch(pathToFileURL(join(thumbs, name)).toString());
  });

  core = new AppCore({
    dataDir,
    builtInClients: builtInClients(),
    secrets: new EncryptedFileSecretStore(join(dataDir, 'secrets.bin'), {
      available: () => safeStorage.isAsyncEncryptionAvailable(),
      encrypt: (s) => safeStorage.encryptStringAsync(s),
      decrypt: async (b) => (await safeStorage.decryptStringAsync(b)).result
    }),
    openExternal,
    pdf: printToPdf,
    updates: await electronUpdateDriver(async () => {
      // Installing quits the app; stop transfers at a checkpoint first, as any quit does, without asking twice.
      quitting = true;
      await core!.close();
    })
  });

  // The window can open before the core has loaded its settings and jobs; calls wait for it.
  const ready = core.init();
  ipcMain.handle('dit:call', async (_e, method: keyof CoreApi, args: unknown[]) => {
    if (!CORE_METHODS.includes(method)) throw new Error(`Unknown call ${String(method)}`);
    await ready;
    const fn = core![method] as (...a: unknown[]) => Promise<unknown>;
    return fn.apply(core, Array.isArray(args) ? args : []);
  });
  ipcMain.handle('dit:chooseFolder', async (_e, title: string) => {
    const r = await dialog.showOpenDialog(win!, { title: String(title), properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });
  ipcMain.handle('dit:chooseThemeFile', async () => {
    const r = await dialog.showOpenDialog(win!, { title: 'Import a theme file', properties: ['openFile'], filters: [{ name: 'Theme', extensions: ['json'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    return readFile(r.filePaths[0], 'utf8');
  });
  ipcMain.handle('dit:exportThemeFile', async () => {
    // The text comes from the core, never from the window, so the window can't write a file of its choosing.
    const out = core!.themeExport();
    if (!out) return null;
    const r = await dialog.showSaveDialog(win!, { title: 'Export the theme', defaultPath: out.fileName, filters: [{ name: 'Theme', extensions: ['json'] }] });
    if (r.canceled || !r.filePath) return null;
    await writeFile(r.filePath, out.text);
    return r.filePath;
  });
  ipcMain.handle('dit:reveal', (_e, path: string) => shell.showItemInFolder(String(path)));
  ipcMain.handle('dit:openLink', (_e, url: string) => openExternal(String(url)));

  core.on('state', (s) => win?.webContents.send('dit:state', s));
  core.on('progress', (id, p) => win?.webContents.send('dit:progress', id, p));
  await createWindow();
  await ready;
  win?.webContents.send('dit:state', core.snapshot());

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
});

let quitting = false;
app.on('before-quit', (e) => {
  // Stop transfers cleanly so each one resumes from its last checkpoint next time.
  if (quitting || !core) return;
  e.preventDefault();
  quitting = true;
  void core.close().finally(() => app.quit());
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

/**
 * Sign-in apps baked in at build time. The release build replaces each process.env name below with the value of the
 * matching GitHub Actions secret; when running from source they come from the environment. Whatever ships in an app
 * can be read out of it, so only values that are safe to ship belong here: client IDs, Google's desktop-app secret
 * (which Google doesn't treat as secret) and Box's secret (Box requires it; it can be rotated in the Box console).
 */
function builtInClients() {
  const v = (s: string | undefined) => (s ?? '').trim();
  return {
    box: { clientId: v(process.env.DIT_BOX_CLIENT_ID), secret: v(process.env.DIT_BOX_CLIENT_SECRET) },
    gdrive: { clientId: v(process.env.DIT_GOOGLE_CLIENT_ID), secret: v(process.env.DIT_GOOGLE_CLIENT_SECRET), apiKey: v(process.env.DIT_GOOGLE_API_KEY) },
    onedrive: { clientId: v(process.env.DIT_MICROSOFT_CLIENT_ID), tenant: v(process.env.DIT_MICROSOFT_TENANT) || undefined }
  };
}
