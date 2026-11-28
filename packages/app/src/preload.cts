// The bridge between the window and the main process: a fixed set of calls, nothing else. Runs sandboxed.

import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('dit', {
  call: (method: string, ...args: unknown[]) => ipcRenderer.invoke('dit:call', method, args),
  onState: (cb: (s: unknown) => void) => ipcRenderer.on('dit:state', (_e, s) => cb(s)),
  onProgress: (cb: (id: string, p: unknown) => void) => ipcRenderer.on('dit:progress', (_e, id, p) => cb(id, p)),
  chooseFolder: (title: string) => ipcRenderer.invoke('dit:chooseFolder', title),
  chooseThemeFile: () => ipcRenderer.invoke('dit:chooseThemeFile'),
  exportThemeFile: () => ipcRenderer.invoke('dit:exportThemeFile'),
  reveal: (path: string) => ipcRenderer.invoke('dit:reveal', path),
  openLink: (url: string) => ipcRenderer.invoke('dit:openLink', url),
  platform: process.platform
});
