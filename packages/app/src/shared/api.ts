// What the window and the app's main process say to each other. The window only ever sees this: no file system, no
// tokens, no engine objects, just plain data and a fixed list of calls.

import type { DestinationKind, DestinationPreset, Job, Modifications, PlanSummary, Recording, ReportBranding, ThemeKey, TransferStage, Volume, WindowTheme } from '@dit/engine';

export type CloudKind = Exclude<DestinationKind, 'folder'>;

export interface RecordingView extends Recording {
  /** thumb: URLs the window can show. */
  thumbUrls: string[];
  /** Where this recording has already been delivered, from earlier transfers. */
  delivered: { destinationName: string; at: string }[];
}

export interface DriveView {
  volume: Volume;
  label: string | null;
  state: 'scanning' | 'ready' | 'error';
  progress?: { done: number; total: number };
  error?: string;
  recordings: RecordingView[];
  /** Transfers still reading from this drive. Zero means it is safe to remove. */
  reading: number;
}

export interface AccountView {
  key: string;
  kind: CloudKind;
  label: string;
  /** A personal Microsoft account (Outlook.com, personal OneDrive) rather than a work or school one. */
  personal?: boolean;
}

export interface PresetView extends DestinationPreset {
  /** Plain words for where it goes: a path, or "Box: Client Show". */
  where: string;
  /** Why it can't be used right now (signed out, folder missing), if so. */
  problem: string | null;
}

export interface ItemProgress {
  stage: TransferStage;
  bytes: number;
  total: number;
  destinationId?: string;
}

export interface JobView extends Job {
  /** Latest progress per item and stage, keyed `${itemId}` or `${itemId}:${destinationId}`. */
  progress: Record<string, ItemProgress>;
  /** The drive has been read in full and can be removed. */
  released: boolean;
}

export interface ClientSettings {
  box: { clientId: string; hasSecret: boolean; redirectPort: number };
  gdrive: { clientId: string; hasSecret: boolean; apiKey: string };
  onedrive: { clientId: string; tenant: string };
  /** Services this build has a sign-in app for, used while the client ID above is blank. */
  builtIn: { box: boolean; gdrive: boolean; gdriveApiKey: boolean; onedrive: boolean };
}

export interface SettingsView {
  operator: string;
  stagingDir: string;
  sourceCheck: boolean;
  theme: { name: string; title: string } | null;
  /** The imported theme as the window uses it, or null for the app's own look. */
  windowTheme: WindowTheme | null;
  branding: ReportBranding;
  clients: ClientSettings;
}

/** One version (dark or light) of a theme in the editor: every colour filled in, so each has a value to show. */
export interface ThemeVersionDraft {
  colors: Record<ThemeKey, string>;
  logo: string | null;
}

/** A theme as the Settings editor works on it. Saved with saveTheme, which checks it like an imported file. */
export interface ThemeDraft {
  name: string;
  title: string;
  dark: ThemeVersionDraft | null;
  light: ThemeVersionDraft | null;
}

export interface ThemeEditView {
  /** The theme in use, or a new one to start from when there is none. */
  draft: ThemeDraft;
  /** The colours a version starts with when it is added. */
  defaults: { dark: Record<ThemeKey, string>; light: Record<ThemeKey, string> };
}

/** How a draft looks, for the window and the report preview while the operator edits. */
export interface ThemePreview {
  windowTheme: WindowTheme;
  branding: ReportBranding;
}

export interface Notice {
  id: number;
  at: string;
  level: 'info' | 'warning' | 'error';
  message: string;
}

/** Updates from GitHub Releases, as the window shows them. */
export interface UpdateView {
  /** This copy's version. */
  current: string;
  /** auto: downloads and installs; notify: only says a version is out (an unsigned Mac copy); off: never checks. */
  mode: 'auto' | 'notify' | 'off';
  /** waiting: a new version is out and downloads once no transfer is running. ready: restart to use it. */
  status: 'off' | 'idle' | 'checking' | 'latest' | 'available' | 'waiting' | 'downloading' | 'ready' | 'error';
  /** The newer version, once one is found. */
  version: string | null;
  percent: number | null;
  /** Why updates are off or only shown, or what went wrong. */
  message: string | null;
  /** The new version's release page. */
  url: string | null;
  checkedAt: string | null;
}

export interface AppState {
  drives: DriveView[];
  presets: PresetView[];
  accounts: AccountView[];
  jobs: JobView[];
  settings: SettingsView;
  notices: Notice[];
  update: UpdateView;
}

export interface PlanRequest {
  volumeId: string;
  recordingIds: string[];
  destinationIds: string[];
  show?: string;
}

export interface PlanView {
  summary: PlanSummary;
  warnings: string[];
}

/** One row in a cloud folder picker. `ref` is opaque: pass it back to browse deeper or to make a preset. */
export interface BrowseEntry {
  ref: string;
  name: string;
  kind: 'drive' | 'site' | 'library' | 'folder';
  /** Files can go here (a folder, a shared drive's root or a library's root). */
  selectable: boolean;
}

export interface PresetInput {
  id?: string;
  name: string;
  kind: DestinationKind;
  /** Folder presets: the path. Cloud presets: a BrowseEntry ref and the account. */
  path?: string;
  ref?: string;
  accountKey?: string;
  where?: string;
  partGB?: number | null;
  modifications: Modifications;
}

export interface SettingsInput {
  operator?: string;
  stagingDir?: string;
  sourceCheck?: boolean;
  clients?: {
    box?: { clientId?: string; secret?: string; redirectPort?: number };
    gdrive?: { clientId?: string; secret?: string; apiKey?: string };
    onedrive?: { clientId?: string; tenant?: string };
  };
}

/** The calls the window can make. Every one returns a promise over IPC. */
export interface CoreApi {
  getState(): Promise<AppState>;
  rescan(volumeId: string): Promise<void>;
  setDriveLabel(volumeId: string, label: string): Promise<void>;
  addFolderAsDrive(path: string): Promise<void>;
  removeFolderDrive(volumeId: string): Promise<void>;
  plan(req: PlanRequest): Promise<PlanView>;
  start(req: PlanRequest): Promise<string>;
  pause(jobId: string): Promise<void>;
  resume(jobId: string): Promise<void>;
  cancel(jobId: string): Promise<void>;
  setPriority(jobId: string, priority: number): Promise<void>;
  removeJob(jobId: string): Promise<void>;
  /** `personal` signs in a personal Microsoft account instead of a work or school one. Only for OneDrive. */
  signIn(kind: CloudKind, opts?: { personal?: boolean }): Promise<AccountView>;
  signOut(accountKey: string): Promise<void>;
  browse(accountKey: string, ref: string | null): Promise<BrowseEntry[]>;
  /** Opens Google's folder picker in the browser. Null if no folder was chosen. */
  pickGoogleFolder(accountKey: string): Promise<BrowseEntry | null>;
  savePreset(p: PresetInput): Promise<PresetView>;
  deletePreset(id: string): Promise<void>;
  importTheme(text: string): Promise<void>;
  clearTheme(): Promise<void>;
  editTheme(): Promise<ThemeEditView>;
  previewTheme(draft: ThemeDraft): Promise<ThemePreview>;
  saveTheme(draft: ThemeDraft): Promise<void>;
  saveSettings(s: SettingsInput): Promise<void>;
  dismissNotice(id: number): Promise<void>;
  checkForUpdates(): Promise<void>;
  installUpdate(): Promise<void>;
}

export const CORE_METHODS: (keyof CoreApi)[] = [
  'getState',
  'rescan',
  'setDriveLabel',
  'addFolderAsDrive',
  'removeFolderDrive',
  'plan',
  'start',
  'pause',
  'resume',
  'cancel',
  'setPriority',
  'removeJob',
  'signIn',
  'signOut',
  'browse',
  'pickGoogleFolder',
  'savePreset',
  'deletePreset',
  'importTheme',
  'clearTheme',
  'editTheme',
  'previewTheme',
  'saveTheme',
  'saveSettings',
  'dismissNotice',
  'checkForUpdates',
  'installUpdate'
];

/** What the preload script puts on window.dit. */
export interface DitBridge {
  call<K extends keyof CoreApi>(method: K, ...args: Parameters<CoreApi[K]>): ReturnType<CoreApi[K]>;
  onState(cb: (s: AppState) => void): void;
  onProgress(cb: (jobId: string, progress: Record<string, ItemProgress>) => void): void;
  chooseFolder(title: string): Promise<string | null>;
  chooseThemeFile(): Promise<string | null>;
  /** Saves the theme in use as a file where the operator chooses. The path, or null if they cancelled. */
  exportThemeFile(): Promise<string | null>;
  reveal(path: string): Promise<void>;
  openLink(url: string): Promise<void>;
  /** "darwin" or "win32": the window leaves room for the Mac window buttons. */
  platform: string;
}
