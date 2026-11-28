// Everything the app does, without Electron: drives coming and going, scanning, destinations and sign-ins, the
// transfer queue, settings and the report theme. The Electron main process is a thin shell around this, which keeps
// the logic testable with plain Node and keeps the window from ever touching files or tokens directly.

import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { basename, join } from 'node:path';
import {
  BoxClient,
  BoxDestination,
  DriveRegistry,
  FfmpegProxyMaker,
  FfmpegSplitter,
  FolderDestination,
  GoogleDriveClient,
  GoogleDriveDestination,
  GraphClient,
  JobStore,
  OneDriveDestination,
  ThemeError,
  TokenSource,
  TransferRunner,
  UploadLedger,
  VolumeWatcher,
  boxOAuth,
  boxPreset,
  defaultVolumeProvider,
  describeFolder,
  destinationWarnings,
  effectivePartBytes,
  gdrivePreset,
  googleOAuth,
  googleProjectNumber,
  jobFromRecordings,
  microsoftOAuth,
  onedrivePreset,
  parseTheme,
  reportBranding,
  themeFile,
  themeFileName,
  windowTheme,
  DARK_PALETTE,
  LIGHT_PALETTE,
  THEME_FORMAT,
  scanVolume,
  summarisePlan,
  writeFileAtomic,
  DEFAULT_MODIFICATIONS,
  type BoxOptions,
  type CustomTheme,
  type DestinationDriver,
  type DestinationPreset,
  type GoogleDriveOptions,
  type GraphOptions,
  type Job,
  type OAuthProvider,
  type PdfRenderer,
  type Recording,
  type SecretStore,
  type TokenSet,
  type TransferOptions,
  type TransferProgress,
  type Volume,
  type VolumeProvider
} from '@dit/engine';
import type {
  AccountView,
  AppState,
  BrowseEntry,
  ClientSettings,
  CloudKind,
  CoreApi,
  DriveView,
  ItemProgress,
  JobView,
  Notice,
  PlanRequest,
  PlanView,
  PresetInput,
  PresetView,
  SettingsInput,
  ThemeDraft,
  ThemeEditView,
  ThemePreview
} from '../shared/api.js';
import { browserSignIn } from './loopback.js';
import { GOOGLE_PICKER_URL, pickGoogleFolder } from './picker.js';
import { UpdateManager, type UpdateDriver } from './updates.js';

interface StoredSettings {
  operator: string;
  stagingDir: string;
  sourceCheck: boolean;
  theme: CustomTheme | null;
  clients: { box: { clientId: string; redirectPort: number }; gdrive: { clientId: string; apiKey?: string }; onedrive: { clientId: string; tenant: string } };
  presets: DestinationPreset[];
  accounts: AccountView[];
  manualFolders: string[];
}

/** Sign-in apps baked into a build, used when Settings leaves a service's client ID blank. */
export interface BuiltInClients {
  box?: { clientId: string; secret: string };
  /** apiKey is the browser key Google's folder picker needs; it is not a secret. */
  gdrive?: { clientId: string; secret: string; apiKey?: string };
  onedrive?: { clientId: string; tenant?: string };
}

export interface CoreOptions {
  dataDir: string;
  builtInClients?: BuiltInClients;
  secrets: SecretStore;
  /** Opens a sign-in page in the operator's browser. */
  openExternal(url: string): Promise<void>;
  /** Electron's printToPDF. Without it reports are saved as HTML. */
  pdf?: PdfRenderer;
  volumes?: VolumeProvider;
  /** Turn off to drive volumes by hand in tests. */
  watchVolumes?: boolean;
  /** How the window refers to a thumbnail file. */
  thumbUrl?(path: string): string;
  /** Test hooks: other sign-in endpoints and API addresses. */
  providers?: Partial<Record<CloudKind, (p: OAuthProvider) => OAuthProvider>>;
  clientOptions?: { box?: BoxOptions; gdrive?: GoogleDriveOptions; onedrive?: GraphOptions };
  fetchFn?: typeof fetch;
  /** Test hook: another address for Google's folder picker page. */
  googlePickerUrl?: string;
  /** How long a good-news notice stays up. */
  infoNoticeMs?: number;
  /** Checks GitHub Releases for new versions and installs them. Without one, updates are off. */
  updates?: UpdateDriver;
  /** Test hook: when to look for updates on their own. */
  updateTiming?: { firstCheckMs?: number; intervalMs?: number };
}

interface DriveEntry {
  volume: Volume;
  state: DriveView['state'];
  progress?: { done: number; total: number };
  error?: string;
  recordings: Recording[];
  abort: AbortController;
}

const KIND_NAMES: Record<CloudKind, string> = { box: 'Box', gdrive: 'Google', onedrive: 'Microsoft' };

/** Events: 'state' (AppState), 'progress' (jobId, Record<string, ItemProgress>). */
export class AppCore extends EventEmitter implements CoreApi {
  private settings!: StoredSettings;
  private readonly settingsFile: string;
  private readonly store: JobStore;
  private readonly registry: DriveRegistry;
  private readonly ledger: UploadLedger;
  private readonly runnerOpts: TransferOptions;
  private readonly runner: TransferRunner;
  private readonly watcher: VolumeWatcher;
  private readonly drives = new Map<string, DriveEntry>();
  private readonly tokens = new Map<string, TokenSource>();
  private readonly progress = new Map<string, Record<string, ItemProgress>>();
  private readonly released = new Set<string>();
  private readonly dirtyProgress = new Set<string>();
  private notices: Notice[] = [];
  private noticeSeq = 1;
  private stateTimer: NodeJS.Timeout | null = null;
  private progressTimer: NodeJS.Timeout | null = null;
  private readonly updates: UpdateManager;

  constructor(private readonly opts: CoreOptions) {
    super();
    this.settingsFile = join(opts.dataDir, 'settings.json');
    this.store = new JobStore(join(opts.dataDir, 'jobs'));
    this.registry = new DriveRegistry(join(opts.dataDir, 'drives.json'));
    this.ledger = new UploadLedger(join(opts.dataDir, 'upload-ledger.json'));
    this.runnerOpts = {
      stagingDir: join(opts.dataDir, 'staging'),
      splitter: new FfmpegSplitter(),
      proxyMaker: new FfmpegProxyMaker(),
      report: { branding: () => reportBranding(this.settings.theme), pdf: opts.pdf, operator: () => this.settings.operator || undefined }
    };
    this.runner = new TransferRunner(this.store, this.runnerOpts);
    this.watcher = new VolumeWatcher(opts.volumes ?? defaultVolumeProvider());
    this.updates = new UpdateManager(opts.updates ?? null, {
      busy: () => this.store.list().some((j) => j.status === 'running' || j.status === 'queued'),
      changed: () => this.changed(),
      notice: (level, message) => this.notice(level, message),
      ...opts.updateTiming
    });
  }

  async init(): Promise<void> {
    this.settings = await this.loadSettings();
    this.runnerOpts.stagingDir = this.settings.stagingDir;
    this.runnerOpts.sourceCheck = this.settings.sourceCheck;
    await Promise.all([this.store.load(), this.registry.load(), this.ledger.load()]);
    for (const p of this.settings.presets) this.attach(p);
    for (const j of this.store.list()) if (j.items.every((it) => it.sourceHashes)) this.released.add(j.id);

    this.runner.on('progress', (p: TransferProgress) => this.onProgress(p));
    this.runner.on('job', () => {
      this.changed();
      this.updates.jobsChanged();
    });
    this.runner.on('released', (j: Job) => {
      this.released.add(j.id);
      this.notice('info', `${this.jobName(j)}: the drive has been read in full and can be removed.`);
    });
    this.runner.on('delivered', (j: Job, item: Job['items'][number], destId: string) => {
      if (!j.volumeId) return;
      const p = this.settings.presets.find((x) => x.id === destId);
      void this.registry.recordDelivery(j.volumeId, item.recordingId, { destinationId: destId, destinationName: p?.name ?? destId, at: new Date().toISOString(), jobId: j.id }).then(() => this.changed());
    });
    this.runner.on('warning', (j: Job, message: string) => this.notice('warning', `${this.jobName(j)}: ${message}`));
    this.runner.on('done', (j: Job) => {
      if (j.status === 'done') this.notice('info', `${this.jobName(j)}: delivered and verified.`);
      else if (j.status === 'failed') this.notice('error', `${this.jobName(j)}: ${j.error ?? 'some files did not go'}`);
    });
    this.runner.start();

    this.watcher.on('added', (v: Volume) => void this.addDrive(v));
    this.watcher.on('removed', (v: Volume) => this.dropDrive(v));
    if (this.opts.watchVolumes !== false) await this.watcher.start();
    for (const f of this.settings.manualFolders) {
      await describeFolder(f, basename(f), null, true).then((v) => this.addDrive(v)).catch(() => {});
    }
    this.updates.start();
    // Not awaited: on a Mac the first read of saved sign-ins can wait on a Keychain prompt, and the window should
    // open meanwhile so it can say what the prompt is for.
    void this.refreshSecretFlags().then(
      () => this.changed(),
      () => {}
    );
  }

  async close(): Promise<void> {
    this.updates.stop();
    this.watcher.stop();
    for (const d of this.drives.values()) d.abort.abort();
    await this.runner.stop();
    await this.ledger.flush();
    if (this.stateTimer) clearTimeout(this.stateTimer);
    if (this.progressTimer) clearTimeout(this.progressTimer);
  }

  // ---- state ----

  async getState(): Promise<AppState> {
    return this.snapshot();
  }

  snapshot(): AppState {
    const jobs = this.store.list();
    const thumb = this.opts.thumbUrl ?? ((p: string) => `thumb://t/${encodeURIComponent(basename(p))}`);
    const drives: DriveView[] = [...this.drives.values()].map((d) => ({
      volume: d.volume,
      label: this.registry.label(d.volume.id) ?? null,
      state: d.state,
      progress: d.progress,
      error: d.error,
      recordings: d.recordings.map((r) => ({
        ...r,
        thumbUrls: r.thumbnails.map(thumb),
        delivered: this.registry.deliveries(d.volume.id, r.id).map((x) => ({ destinationName: x.destinationName, at: x.at }))
      })),
      reading: jobs.filter((j) => j.volumeId === d.volume.id && ['queued', 'running', 'paused'].includes(j.status) && !this.isReleased(j)).length
    }));
    return {
      drives,
      presets: this.settings.presets.map((p) => this.presetView(p)),
      accounts: this.settings.accounts,
      jobs: jobs.map((j) => this.jobView(j)),
      settings: {
        operator: this.settings.operator,
        stagingDir: this.settings.stagingDir,
        sourceCheck: this.settings.sourceCheck,
        theme: this.settings.theme ? { name: this.settings.theme.name, title: this.settings.theme.title } : null,
        windowTheme: windowTheme(this.settings.theme),
        branding: reportBranding(this.settings.theme),
        clients: this.clientView()
      },
      notices: this.notices,
      update: this.updates.view()
    };
  }

  private clientView(): ClientSettings {
    const c = this.settings.clients;
    // Whether a secret is stored is checked when settings are saved; the view only needs the ids.
    const b = this.builtIn;
    return {
      box: { clientId: c.box.clientId, hasSecret: this.hasSecret.box, redirectPort: c.box.redirectPort },
      gdrive: { clientId: c.gdrive.clientId, hasSecret: this.hasSecret.gdrive, apiKey: c.gdrive.apiKey ?? '' },
      onedrive: { clientId: c.onedrive.clientId, tenant: c.onedrive.tenant },
      builtIn: { box: !!b.box, gdrive: !!b.gdrive, gdriveApiKey: !!this.opts.builtInClients?.gdrive?.apiKey, onedrive: !!b.onedrive }
    };
  }

  /** The built-in apps that are complete enough to use. */
  private get builtIn(): BuiltInClients {
    const b = this.opts.builtInClients ?? {};
    return {
      box: b.box?.clientId && b.box.secret ? b.box : undefined,
      gdrive: b.gdrive?.clientId && b.gdrive.secret ? b.gdrive : undefined,
      onedrive: b.onedrive?.clientId ? b.onedrive : undefined
    };
  }

  private hasSecret = { box: false, gdrive: false };

  private isReleased(j: Job): boolean {
    return this.released.has(j.id) || (j.items.length > 0 && j.items.every((it) => it.sourceHashes));
  }

  private jobView(j: Job): JobView {
    return { ...j, progress: this.progress.get(j.id) ?? {}, released: this.isReleased(j) };
  }

  private jobName(j: Job): string {
    return [j.show, j.driveLabel].filter(Boolean).join(' · ') || 'Transfer';
  }

  private changed(): void {
    if (this.stateTimer) return;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null;
      this.emit('state', this.snapshot());
    }, 50);
  }

  private onProgress(p: TransferProgress): void {
    const rec = this.progress.get(p.jobId) ?? {};
    rec[p.destinationId ? `${p.itemId}:${p.destinationId}` : p.itemId] = { stage: p.stage, bytes: p.bytes, total: p.total, destinationId: p.destinationId };
    this.progress.set(p.jobId, rec);
    this.dirtyProgress.add(p.jobId);
    if (this.progressTimer) return;
    // Progress comes many times a second per file; the window only needs a few updates a second.
    this.progressTimer = setTimeout(() => {
      this.progressTimer = null;
      for (const id of this.dirtyProgress) this.emit('progress', id, this.progress.get(id));
      this.dirtyProgress.clear();
    }, 250);
  }

  private notice(level: Notice['level'], message: string): number {
    const id = this.noticeSeq++;
    this.notices = [...this.notices.slice(-49), { id, at: new Date().toISOString(), level, message }];
    this.changed();
    // Good news clears itself; warnings and errors stay until the operator dismisses them.
    if (level === 'info') setTimeout(() => void this.dismissNotice(id), this.opts.infoNoticeMs ?? 12_000).unref?.();
    return id;
  }

  private keychainNotice: number | null = null;

  /** Shown while macOS asks for permission to open the saved sign-ins, which can look alarming without a word. */
  keychainWaiting(waiting: boolean): void {
    if (this.keychainNotice !== null) void this.dismissNotice(this.keychainNotice);
    this.keychainNotice = null;
    if (!waiting) return;
    this.keychainNotice = this.notice('warning', "Your Mac is asking for permission to open the sign-ins this app saved. Type your Mac login password and click Always Allow, so it won't ask again.");
  }

  /** Saved sign-ins couldn't be opened, so the operator needs to sign in again. */
  signInsLost(): void {
    this.notice('warning', "Your saved sign-ins couldn't be opened, so Box, Google and Microsoft accounts need signing in again under Destinations.");
  }

  async dismissNotice(id: number): Promise<void> {
    this.notices = this.notices.filter((n) => n.id !== id);
    this.changed();
  }

  // ---- updates ----

  async checkForUpdates(): Promise<void> {
    await this.updates.check(true);
  }

  async installUpdate(): Promise<void> {
    await this.updates.install();
  }

  // ---- drives ----

  private async addDrive(volume: Volume): Promise<void> {
    const old = this.drives.get(volume.id);
    old?.abort.abort();
    const entry: DriveEntry = { volume, state: 'scanning', recordings: [], abort: new AbortController() };
    this.drives.set(volume.id, entry);
    this.changed();
    try {
      entry.recordings = await scanVolume(volume, {
        thumbnailDir: join(this.opts.dataDir, 'thumbnails'),
        signal: entry.abort.signal,
        onFile: (done, total) => {
          entry.progress = { done, total };
          this.changed();
        }
      });
      entry.state = 'ready';
    } catch (err) {
      if (entry.abort.signal.aborted) return;
      entry.state = 'error';
      entry.error = err instanceof Error ? err.message : String(err);
    }
    entry.progress = undefined;
    this.changed();
  }

  private dropDrive(v: Volume): void {
    const d = this.drives.get(v.id);
    if (!d || d.volume.manual) return;
    d.abort.abort();
    this.drives.delete(v.id);
    this.changed();
  }

  async rescan(volumeId: string): Promise<void> {
    const d = this.drives.get(volumeId);
    if (d) await this.addDrive(d.volume);
  }

  async setDriveLabel(volumeId: string, label: string): Promise<void> {
    await this.registry.setLabel(volumeId, label);
    this.changed();
  }

  /** A card reader, a network share or a folder of recordings, treated like a drive. */
  async addFolderAsDrive(path: string): Promise<void> {
    const v = await describeFolder(path, basename(path), null, true);
    if (!this.settings.manualFolders.includes(path)) {
      this.settings.manualFolders.push(path);
      await this.saveSettingsFile();
    }
    await this.addDrive(v);
  }

  async removeFolderDrive(volumeId: string): Promise<void> {
    const d = this.drives.get(volumeId);
    if (!d) return;
    d.abort.abort();
    this.drives.delete(volumeId);
    this.settings.manualFolders = this.settings.manualFolders.filter((f) => f !== d.volume.mountPoint);
    await this.saveSettingsFile();
    this.changed();
  }

  /** Tests: a drive appearing or going without a real mount. */
  async simulateVolume(v: Volume, present: boolean): Promise<void> {
    if (present) await this.addDrive(v);
    else this.dropDrive(v);
  }

  // ---- transfers ----

  private request(req: PlanRequest) {
    const d = this.drives.get(req.volumeId);
    if (!d) throw new Error('That drive is no longer connected.');
    const recordings = d.recordings.filter((r) => req.recordingIds.includes(r.id));
    if (!recordings.length) throw new Error('Choose at least one recording.');
    const destinations = req.destinationIds.map((id) => {
      const p = this.settings.presets.find((x) => x.id === id);
      if (!p) throw new Error('A chosen destination no longer exists.');
      const problem = this.presetView(p).problem;
      if (problem) throw new Error(`${p.name}: ${problem}`);
      return this.driver(p);
    });
    if (!destinations.length) throw new Error('Choose at least one destination.');
    const job = jobFromRecordings({ recordings, destinations, show: req.show?.trim() || undefined, driveLabel: this.registry.label(d.volume.id) ?? d.volume.name, volumeId: d.volume.id });
    return { job, destinations };
  }

  async plan(req: PlanRequest): Promise<PlanView> {
    const { job, destinations } = this.request(req);
    return { summary: summarisePlan(job, destinations, this.runnerOpts.splitter), warnings: await destinationWarnings(job, destinations) };
  }

  async start(req: PlanRequest): Promise<string> {
    const { job } = this.request(req);
    const created = await this.store.create(job);
    this.runner.poke();
    this.changed();
    return created.id;
  }

  async pause(jobId: string): Promise<void> {
    await this.runner.pause(jobId);
  }

  async resume(jobId: string): Promise<void> {
    await this.runner.resume(jobId);
  }

  async cancel(jobId: string): Promise<void> {
    await this.runner.cancel(jobId);
  }

  async setPriority(jobId: string, priority: number): Promise<void> {
    await this.runner.setPriority(jobId, priority);
  }

  async removeJob(jobId: string): Promise<void> {
    const j = this.store.get(jobId);
    if (!j) return;
    if (j.status === 'running' || j.status === 'queued') throw new Error('Cancel or finish the transfer before removing it.');
    await this.store.remove(jobId);
    this.progress.delete(jobId);
    this.changed();
  }

  /** Waits for a job, for tests and a future command line. */
  waitFor(jobId: string): Promise<Job> {
    return this.runner.waitFor(jobId);
  }

  // ---- destinations and sign-in ----

  private provider(kind: CloudKind, personal = false): OAuthProvider {
    const c = this.settings.clients;
    const b = this.builtIn;
    // A client ID typed in Settings wins; otherwise the app built into this release is used.
    const base =
      kind === 'box'
        ? boxOAuth(c.box.clientId || b.box?.clientId || '', '')
        : kind === 'gdrive'
          ? googleOAuth(c.gdrive.clientId || b.gdrive?.clientId || '')
          : c.onedrive.clientId
            ? microsoftOAuth(c.onedrive.clientId, c.onedrive.tenant || 'organizations', personal)
            : microsoftOAuth(b.onedrive?.clientId ?? '', b.onedrive?.tenant || c.onedrive.tenant || 'organizations', personal);
    if (!base.clientId) throw new Error(`Add the ${KIND_NAMES[kind]} app's client ID in Settings first.`);
    return this.opts.providers?.[kind]?.(base) ?? base;
  }

  /** The provider with its client secret, read from the keychain when it is needed. */
  private async providerWithSecret(kind: CloudKind, personal = false): Promise<OAuthProvider> {
    const p = this.provider(kind, personal);
    if (kind === 'onedrive') return p;
    // The built-in secret only ever goes with the built-in client ID, never with one typed in Settings.
    if (!this.settings.clients[kind].clientId) return { ...p, clientSecret: this.builtIn[kind]?.secret };
    const secret = await this.opts.secrets.get(`client:${kind}`);
    return { ...p, clientSecret: secret ?? p.clientSecret ?? undefined };
  }

  private async tokenSource(accountKey: string): Promise<TokenSource> {
    let t = this.tokens.get(accountKey);
    if (!t) {
      const kind = accountKey.split(':')[0] as CloudKind;
      // A personal Microsoft account refreshes through the same sign-in it was made with.
      const personal = this.settings.accounts.find((a) => a.key === accountKey)?.personal === true;
      t = new TokenSource(await this.providerWithSecret(kind, personal), this.opts.secrets, `token:${accountKey}`, this.opts.fetchFn);
      this.tokens.set(accountKey, t);
    }
    return t;
  }

  /** A driver whose token source is made on first use, so presets load before the keychain is unlocked. */
  private lazyTokens(accountKey: string): TokenSource {
    const self = this;
    let real: TokenSource | null = null;
    const get = async () => (real ??= await self.tokenSource(accountKey));
    // TokenSource is a class; this stands in for it with the three calls the clients make.
    return {
      key: `token:${accountKey}`,
      token: async () => (await get()).token(),
      refresh: async () => (await get()).refresh(),
      save: async (t: TokenSet) => (await get()).save(t),
      signOut: async () => (await get()).signOut()
    } as unknown as TokenSource;
  }

  private client(kind: CloudKind, accountKey: string): BoxClient | GoogleDriveClient | GraphClient {
    const tokens = this.lazyTokens(accountKey);
    const fetchFn = this.opts.fetchFn;
    if (kind === 'box') return new BoxClient(tokens, { fetchFn, ...this.opts.clientOptions?.box });
    if (kind === 'gdrive') return new GoogleDriveClient(tokens, { fetchFn, ...this.opts.clientOptions?.gdrive });
    return new GraphClient(tokens, { fetchFn, ...this.opts.clientOptions?.onedrive });
  }

  private driver(p: DestinationPreset): DestinationDriver {
    const acct = p.config.accountKey as string;
    switch (p.kind) {
      case 'folder':
        return new FolderDestination(p);
      case 'box':
        return new BoxDestination(p, this.client('box', acct) as BoxClient);
      case 'gdrive':
        return new GoogleDriveDestination(p, this.client('gdrive', acct) as GoogleDriveClient, this.ledger);
      case 'onedrive':
        return new OneDriveDestination(p, this.client('onedrive', acct) as GraphClient);
    }
  }

  private attach(p: DestinationPreset): void {
    try {
      this.runner.setDestination(this.driver(p));
    } catch {
      /* a broken preset shows its problem in the list instead */
    }
  }

  private presetView(p: DestinationPreset): PresetView {
    const acct = p.config.accountKey as string | undefined;
    let where = '';
    let problem: string | null = null;
    if (p.kind === 'folder') where = String(p.config.path ?? '');
    else {
      const a = this.settings.accounts.find((x) => x.key === acct);
      where = `${KIND_NAMES[p.kind]}${a ? ` (${a.label})` : ''}: ${p.config.folderName ?? ''}`;
      if (!a) problem = `Sign in to ${KIND_NAMES[p.kind]} again to use this destination.`;
    }
    return { ...p, where, problem };
  }

  async signIn(kind: CloudKind, opts: { personal?: boolean } = {}): Promise<AccountView> {
    const personal = kind === 'onedrive' && opts?.personal === true;
    const provider = await this.providerWithSecret(kind, personal);
    const set = await browserSignIn(provider, this.opts.openExternal, { port: kind === 'box' ? this.settings.clients.box.redirectPort : 0, fetchFn: this.opts.fetchFn });
    // Save under a temporary key to ask the service who signed in, then keep it under that name.
    const temp = new TokenSource(provider, this.opts.secrets, `token:${kind}:pending`, this.opts.fetchFn);
    await temp.save(set);
    let label: string;
    try {
      if (kind === 'box') label = (await new BoxClient(temp, { fetchFn: this.opts.fetchFn, ...this.opts.clientOptions?.box }).me()).login;
      else if (kind === 'gdrive') label = (await new GoogleDriveClient(temp, { fetchFn: this.opts.fetchFn, ...this.opts.clientOptions?.gdrive }).about()).user.emailAddress;
      else {
        const me = await new GraphClient(temp, { fetchFn: this.opts.fetchFn, ...this.opts.clientOptions?.onedrive }).me();
        label = me.userPrincipalName || me.mail || me.displayName;
      }
    } finally {
      await this.opts.secrets.delete(`token:${kind}:pending`);
    }
    // A personal and a work account can share an email address, so they are kept apart.
    const key = `${kind}:${personal ? 'personal:' : ''}${label.toLowerCase()}`;
    const real = new TokenSource(provider, this.opts.secrets, `token:${key}`, this.opts.fetchFn);
    await real.save(set);
    this.tokens.set(key, real);
    const account: AccountView = personal ? { key, kind, label, personal } : { key, kind, label };
    this.settings.accounts = [...this.settings.accounts.filter((a) => a.key !== key), account];
    await this.saveSettingsFile();
    this.changed();
    return account;
  }

  async signOut(accountKey: string): Promise<void> {
    await this.opts.secrets.delete(`token:${accountKey}`);
    this.tokens.delete(accountKey);
    this.settings.accounts = this.settings.accounts.filter((a) => a.key !== accountKey);
    await this.saveSettingsFile();
    this.changed();
  }

  async browse(accountKey: string, ref: string | null): Promise<BrowseEntry[]> {
    const kind = accountKey.split(':')[0] as CloudKind;
    const at = ref ? (JSON.parse(ref) as { f?: string; d?: string; s?: string }) : null;
    const entry = (r: object, name: string, k: BrowseEntry['kind'], selectable = true): BrowseEntry => ({ ref: JSON.stringify(r), name, kind: k, selectable });
    if (kind === 'box') {
      const c = this.client('box', accountKey) as BoxClient;
      const items = await c.list(at?.f ?? '0');
      return items.filter((i) => i.type === 'folder').map((i) => entry({ f: i.id }, i.name, 'folder'));
    }
    // Google folders are chosen with pickGoogleFolder: the app's drive.file sign-in can't list a shared drive.
    if (kind === 'gdrive') throw new Error("Choose Google folders with Google's folder picker.");
    const c = this.client('onedrive', accountKey) as GraphClient;
    if (!at) {
      const mine = await c.myDrive().catch(() => null);
      const sites = await c.searchSites('*').catch(() => []);
      return [...(mine ? [entry({ d: mine.id, f: 'root' }, 'My OneDrive', 'drive')] : []), ...sites.map((s) => entry({ s: s.id }, s.displayName, 'site', false))];
    }
    if (at.s) return (await c.siteDrives(at.s)).map((d) => entry({ d: d.id, f: 'root' }, d.name, 'library'));
    return (await c.folders(at.d!, at.f!)).map((f) => entry({ d: at.d, f: f.id }, f.name, 'folder'));
  }

  /**
   * Opens Google's folder picker in the browser for one account. Returns the folder as a browse entry to save in a
   * preset, or null if the operator closed the picker without choosing.
   */
  async pickGoogleFolder(accountKey: string): Promise<BrowseEntry | null> {
    const c = this.settings.clients.gdrive;
    const b = this.opts.builtInClients?.gdrive;
    // The key and project go with the client ID in use: Settings' own, or the built-in app's.
    const apiKey = c.clientId ? c.apiKey : b?.apiKey;
    const clientId = c.clientId || b?.clientId || '';
    const appId = googleProjectNumber(clientId);
    if (!apiKey) throw new Error("Add the Google app's API key in Settings first. Google's folder picker needs it.");
    if (!appId) throw new Error("The Google client ID in Settings doesn't look like one (it should start with the project number).");
    const client = this.client('gdrive', accountKey) as GoogleDriveClient;
    const picked = await pickGoogleFolder({ pageUrl: this.opts.googlePickerUrl ?? GOOGLE_PICKER_URL, accessToken: await client.tokens.token(), apiKey, appId }, this.opts.openExternal);
    if (!picked) return null;
    const f = await client.folder(picked.id);
    if (!f.driveId) throw new Error(`"${f.name}" is in My Drive. Choose a folder on the client's shared drive.`);
    if (f.capabilities?.canAddChildren === false) throw new Error(`This Google account can't add files to "${f.name}". Ask for Contributor access or higher.`);
    return { ref: JSON.stringify({ d: f.driveId, f: f.id }), name: f.name, kind: 'folder', selectable: true };
  }

  async savePreset(input: PresetInput): Promise<PresetView> {
    const name = input.name.trim();
    if (!name) throw new Error('Give the destination a name.');
    const old = input.id ? this.settings.presets.find((p) => p.id === input.id) : undefined;
    const id = old?.id ?? `${input.kind}-${Date.now().toString(36)}`;
    let p: DestinationPreset;
    if (old && !input.ref && !input.path) p = { ...old, name };
    else if (input.kind === 'folder') {
      if (!input.path) throw new Error('Choose a folder.');
      p = { id, name, kind: 'folder', config: { path: input.path }, capBytes: null, partBytes: null, modifications: { ...DEFAULT_MODIFICATIONS } };
    } else {
      if (!input.ref || !input.accountKey) throw new Error('Choose a folder to send to.');
      const at = JSON.parse(input.ref) as { f?: string; d?: string };
      const where = input.where ?? '';
      p =
        input.kind === 'box'
          ? boxPreset(id, name, at.f!, where, input.accountKey)
          : input.kind === 'gdrive'
            ? gdrivePreset(id, name, at.d!, at.f!, where, input.accountKey)
            : onedrivePreset(id, name, at.d!, at.f!, where, input.accountKey);
      if (old) p.modifications = old.modifications;
    }
    p.modifications = { ...p.modifications, ...input.modifications, sidecars: { ...p.modifications.sidecars, ...input.modifications.sidecars } };
    // An ASC MHL history is read and added to, which only a folder on this computer or the network allows.
    if (p.kind !== 'folder') p.modifications.mhl = false;
    if (input.partGB !== undefined) p.partBytes = input.partGB ? Math.round(input.partGB * 1e9) : input.kind === 'box' ? 100e9 : null;
    if (p.capBytes && p.partBytes && p.partBytes > p.capBytes) throw new Error(`Parts can't be bigger than this destination's ${Math.round(p.capBytes / 1e9)} GB limit.`);
    if (p.modifications.split && !effectivePartBytes(p)) throw new Error('Set a part size to split at.');
    this.settings.presets = old ? this.settings.presets.map((x) => (x.id === id ? p : x)) : [...this.settings.presets, p];
    await this.saveSettingsFile();
    this.attach(p);
    this.changed();
    return this.presetView(p);
  }

  async deletePreset(id: string): Promise<void> {
    this.settings.presets = this.settings.presets.filter((p) => p.id !== id);
    this.runner.removeDestination(id);
    await this.saveSettingsFile();
    this.changed();
  }

  // ---- settings ----

  async importTheme(text: string): Promise<void> {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error("That file isn't a theme: it isn't JSON.");
    }
    this.settings.theme = checkedTheme(raw);
    await this.saveSettingsFile();
    this.changed();
  }

  /** The theme in use for the Settings editor, or a new light one to start from. */
  async editTheme(): Promise<ThemeEditView> {
    const t = this.settings.theme;
    const version = (v: CustomTheme['dark'], base: typeof LIGHT_PALETTE) => v && { colors: { ...base, ...v.colors }, logo: v.logo };
    return {
      draft: t
        ? { name: t.name, title: t.title, dark: version(t.dark, DARK_PALETTE), light: version(t.light, LIGHT_PALETTE) }
        : { name: 'Custom', title: '', dark: null, light: { colors: { ...LIGHT_PALETTE }, logo: null } },
      defaults: { dark: { ...DARK_PALETTE }, light: { ...LIGHT_PALETTE } }
    };
  }

  /** How a draft would look. Checked like a saved theme, so a half-typed colour is an error rather than a guess. */
  async previewTheme(draft: ThemeDraft): Promise<ThemePreview> {
    const t = checkedTheme(draftFile(draft));
    return { windowTheme: windowTheme(t)!, branding: reportBranding(t) };
  }

  /** Saves an edited theme. It goes through the same checks as an imported file, so it exports cleanly too. */
  async saveTheme(draft: ThemeDraft): Promise<void> {
    this.settings.theme = checkedTheme(draftFile(draft));
    await this.saveSettingsFile();
    this.changed();
  }

  /** The theme in use as an rcs-theme/2 file, for the main process to save. Null with no theme. */
  themeExport(): { fileName: string; text: string } | null {
    const t = this.settings.theme;
    return t ? { fileName: themeFileName(t), text: JSON.stringify(themeFile(t), null, 2) + '\n' } : null;
  }

  async clearTheme(): Promise<void> {
    this.settings.theme = null;
    await this.saveSettingsFile();
    this.changed();
  }

  async saveSettings(s: SettingsInput): Promise<void> {
    if (s.operator !== undefined) this.settings.operator = s.operator.trim();
    if (s.sourceCheck !== undefined) this.settings.sourceCheck = this.runnerOpts.sourceCheck = s.sourceCheck;
    if (s.stagingDir) {
      if (this.store.list().some((j) => j.status === 'running')) throw new Error('Change the staging folder when no transfer is running.');
      this.settings.stagingDir = this.runnerOpts.stagingDir = s.stagingDir;
    }
    const c = s.clients;
    if (c?.box) {
      if (c.box.clientId !== undefined) this.settings.clients.box.clientId = c.box.clientId.trim();
      if (c.box.redirectPort) this.settings.clients.box.redirectPort = c.box.redirectPort;
      if (c.box.secret) await this.opts.secrets.set('client:box', c.box.secret.trim());
    }
    if (c?.gdrive) {
      if (c.gdrive.clientId !== undefined) this.settings.clients.gdrive.clientId = c.gdrive.clientId.trim();
      if (c.gdrive.secret) await this.opts.secrets.set('client:gdrive', c.gdrive.secret.trim());
      if (c.gdrive.apiKey !== undefined) this.settings.clients.gdrive.apiKey = c.gdrive.apiKey.trim();
    }
    if (c?.onedrive) {
      if (c.onedrive.clientId !== undefined) this.settings.clients.onedrive.clientId = c.onedrive.clientId.trim();
      if (c.onedrive.tenant !== undefined) this.settings.clients.onedrive.tenant = c.onedrive.tenant.trim();
    }
    if (c) {
      // New app details mean new sign-in settings for every account.
      this.tokens.clear();
      for (const p of this.settings.presets) this.attach(p);
    }
    await this.refreshSecretFlags();
    await this.saveSettingsFile();
    this.changed();
  }

  private async refreshSecretFlags(): Promise<void> {
    this.hasSecret = { box: !!(await this.opts.secrets.get('client:box')), gdrive: !!(await this.opts.secrets.get('client:gdrive')) };
  }

  private async loadSettings(): Promise<StoredSettings> {
    const defaults: StoredSettings = {
      operator: safeUser(),
      stagingDir: join(this.opts.dataDir, 'staging'),
      sourceCheck: false,
      theme: null,
      // Below 49152, where Windows, Hyper-V, WSL and Docker reserve blocks of ports that can't be listened on.
      clients: { box: { clientId: '', redirectPort: 8723 }, gdrive: { clientId: '' }, onedrive: { clientId: '', tenant: 'organizations' } },
      presets: [],
      accounts: [],
      manualFolders: []
    };
    let saved: Partial<StoredSettings> = {};
    try {
      saved = JSON.parse(await readFile(this.settingsFile, 'utf8')) as Partial<StoredSettings>;
    } catch {
      /* first run */
    }
    return { ...defaults, ...saved, clients: { ...defaults.clients, ...saved.clients } };
  }

  private async saveSettingsFile(): Promise<void> {
    await writeFileAtomic(this.settingsFile, JSON.stringify(this.settings, null, 2));
  }
}

function safeUser(): string {
  try {
    return userInfo().username;
  } catch {
    return '';
  }
}

/** Parses a theme, with the reason in plain words when it can't be used. */
function checkedTheme(raw: unknown): CustomTheme {
  try {
    return parseTheme(raw);
  } catch (err) {
    if (err instanceof ThemeError) throw new Error(`That theme can't be used: ${err.errors.join('; ')}`);
    throw err;
  }
}

/** An editor draft in the theme file's shape. Only the fields a theme has are taken from the window. */
function draftFile(d: ThemeDraft): Record<string, unknown> {
  const version = (v: ThemeDraft['dark']) => (v ? { colors: v.colors, logo: v.logo } : undefined);
  return { format: THEME_FORMAT, name: d?.name, title: d?.title, dark: version(d?.dark ?? null), light: version(d?.light ?? null) };
}
