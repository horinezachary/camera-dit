// The window's state: what the app last reported, plus what the operator is doing on screen (selection, forms).

import type { AppState, BrowseEntry, CoreApi, DitBridge, ItemProgress, PlanView, PresetInput, ThemeEditView, ThemePreview } from '../shared/api.js';

declare global {
  interface Window {
    dit: DitBridge;
  }
}

export type Tab = 'drives' | 'queue' | 'destinations' | 'settings';

export interface EditorState {
  input: PresetInput;
  accountKey: string | null;
  /** Folder picker trail: where the operator has drilled to. */
  trail: { ref: string | null; name: string; selectable: boolean }[];
  entries: BrowseEntry[] | null;
  loading: boolean;
  error: string | null;
}

export const ui = {
  tab: 'drives' as Tab,
  driveId: null as string | null,
  selected: new Map<string, Set<string>>(),
  filter: '',
  show: '',
  destIds: new Set<string>(),
  plan: null as PlanView | null,
  planError: null as string | null,
  busy: false,
  /** An error from the last action on the current page. */
  pageError: null as string | null,
  editor: null as EditorState | null,
  settingsDraft: {} as Record<string, string>,
  settingsError: null as string | null,
  settingsSaved: false,
  /** The theme being edited in Settings, and how it looks so far. The window shows the preview until it's saved. */
  themeEdit: null as ThemeEditView | null,
  themePreview: null as ThemePreview | null,
  themeError: null as string | null,
  themeNote: null as string | null
};

export let state: AppState | null = null;

let renderFn: () => void = () => {};
let pending = false;

export function onRender(fn: () => void): void {
  renderFn = fn;
}

/** Redraws on the next frame; many changes in one tick draw once. */
export function rerender(): void {
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => {
    pending = false;
    renderFn();
  });
}

export function setState(s: AppState): void {
  state = s;
  if (!ui.driveId || !s.drives.some((d) => d.volume.id === ui.driveId)) ui.driveId = s.drives[0]?.volume.id ?? null;
  rerender();
}

export function setProgress(jobId: string, p: Record<string, ItemProgress>): void {
  const job = state?.jobs.find((j) => j.id === jobId);
  if (!job) return;
  job.progress = p;
  if (ui.tab === 'queue' || ui.tab === 'drives') rerender();
}

export function call<K extends keyof CoreApi>(method: K, ...args: Parameters<CoreApi[K]>): ReturnType<CoreApi[K]> {
  return window.dit.call(method, ...args);
}

/** Electron wraps errors from the main process; keep only the app's own words. */
export function message(err: unknown): string {
  const m = err instanceof Error ? err.message : String(err);
  return m.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

export function selection(driveId: string): Set<string> {
  let s = ui.selected.get(driveId);
  if (!s) ui.selected.set(driveId, (s = new Set()));
  return s;
}
