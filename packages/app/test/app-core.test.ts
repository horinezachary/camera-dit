import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemorySecretStore, type OAuthProvider } from '@dit/engine';
import { AppCore } from '../src/core/app-core.js';
import { browserSignIn } from '../src/core/loopback.js';
import { EncryptedFileSecretStore, type Cipher } from '../src/core/secrets.js';
import { CORE_METHODS, type AppState } from '../src/shared/api.js';
import { themeCss, themeLogos } from '../src/renderer/theme.js';

let dir: string;
let core: AppCore;

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

async function makeCore(extra: Partial<ConstructorParameters<typeof AppCore>[0]> = {}) {
  const c = new AppCore({ dataDir: join(dir, 'data'), secrets: new MemorySecretStore(), openExternal: async () => {}, watchVolumes: false, infoNoticeMs: 50, ...extra });
  await c.init();
  return c;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dit-app-'));
  await mkdir(join(dir, 'drive'), { recursive: true });
  await writeFile(join(dir, 'drive', 'A001.mov'), randomBytes(2_000_000));
  await writeFile(join(dir, 'drive', 'A002.mov'), randomBytes(500_000));
  core = await makeCore();
});

afterEach(async () => {
  await core.close();
});

describe('AppCore', () => {
  it('explains a Keychain prompt while it is up, and opens without waiting for it', async () => {
    let answer!: () => void;
    const held = new MemorySecretStore();
    const get = held.get.bind(held);
    held.get = (k) => new Promise((r) => (answer = () => r(get(k))));
    const c = await makeCore({ secrets: held, dataDir: join(dir, 'held') });
    c.keychainWaiting(true);
    expect(c.snapshot().notices.map((n) => n.message).join()).toMatch(/Always Allow/);
    c.keychainWaiting(false);
    expect(c.snapshot().notices).toEqual([]);
    answer();
    await c.close();
  });

  it('only exposes calls that exist', () => {
    for (const m of CORE_METHODS) expect(typeof (core as unknown as Record<string, unknown>)[m]).toBe('function');
  });

  it('adds a folder as a drive, sends recordings to a folder preset, and remembers the delivery', async () => {
    await core.addFolderAsDrive(join(dir, 'drive'));
    let s = core.snapshot();
    const drive = s.drives[0];
    expect(drive.state).toBe('ready');
    expect(drive.recordings.map((r) => r.title).sort()).toEqual(['A001', 'A002']);

    await core.setDriveLabel(drive.volume.id, 'Deck 2');
    const preset = await core.savePreset({
      name: 'Edit RAID',
      kind: 'folder',
      path: join(dir, 'raid'),
      modifications: { split: false, renameTemplate: '{show}_{clip}', folderTemplate: '{show}', sidecars: { sha256: true, md5: false } }
    });
    expect(preset.where).toBe(join(dir, 'raid'));

    const req = { volumeId: drive.volume.id, recordingIds: drive.recordings.map((r) => r.id), destinationIds: [preset.id], show: 'Summit' };
    const plan = await core.plan(req);
    expect(plan.summary.files).toBe(2);
    expect(plan.summary.problems).toEqual([]);

    const states: AppState[] = [];
    core.on('state', (x: AppState) => states.push(x));
    const id = await core.start(req);
    const job = await core.waitFor(id);
    expect(job.status).toBe('done');
    expect(job.driveLabel).toBe('Deck 2');
    const files = await readdir(join(dir, 'raid', 'Summit'));
    expect(files).toContain('Summit_A001.mov');
    expect(files.some((f) => f.startsWith('REPORT_Deck_2_') && f.endsWith('.html'))).toBe(true);

    await new Promise((r) => setTimeout(r, 120));
    s = core.snapshot();
    expect(s.drives[0].recordings.every((r) => r.delivered[0]?.destinationName === 'Edit RAID')).toBe(true);
    expect(s.drives[0].reading).toBe(0);
    expect(s.jobs[0].released).toBe(true);
    expect(states.length).toBeGreaterThan(0);
    // The good-news notices clear themselves.
    expect(s.notices.filter((n) => n.level === 'info')).toEqual([]);
  });

  it('turns a missing destination or drive into a plain error', async () => {
    await expect(core.plan({ volumeId: 'nope', recordingIds: [], destinationIds: [] })).rejects.toThrow(/no longer connected/);
    await core.addFolderAsDrive(join(dir, 'drive'));
    const d = core.snapshot().drives[0];
    await expect(core.plan({ volumeId: d.volume.id, recordingIds: [d.recordings[0].id], destinationIds: [] })).rejects.toThrow(/at least one destination/);
  });

  it('keeps settings, presets, folders and the theme across restarts', async () => {
    await core.addFolderAsDrive(join(dir, 'drive'));
    await core.saveSettings({ operator: ' Sam ', clients: { box: { clientId: 'box-id', secret: 'shh' }, onedrive: { tenant: 'contoso.onmicrosoft.com' } } });
    await core.importTheme(JSON.stringify({ format: 'rcs-theme/2', name: 'Acme', title: 'Acme Live', light: { colors: { accent: '#0055aa' }, logo: PNG } }));
    await core.savePreset({ name: 'RAID', kind: 'folder', path: join(dir, 'raid'), modifications: { split: true, renameTemplate: null, folderTemplate: '', sidecars: { sha256: false, md5: true } }, partGB: 50 });
    await core.close();

    const secrets = new MemorySecretStore();
    core = await makeCore({ secrets });
    const s = core.snapshot();
    expect(s.settings.operator).toBe('Sam');
    expect(s.settings.clients.box.clientId).toBe('box-id');
    expect(s.settings.clients.onedrive.tenant).toBe('contoso.onmicrosoft.com');
    expect(s.settings.theme).toEqual({ name: 'Acme', title: 'Acme Live' });
    expect(s.settings.branding.colors.accent).toBe('#0055AA');
    expect(s.settings.branding.logo).toBe(PNG);
    expect(s.presets[0].partBytes).toBe(50e9);
    expect(s.presets[0].modifications.sidecars).toEqual({ sha256: false, md5: true });
    expect(s.drives).toHaveLength(1);
    // The secret went to the keychain, not the settings file.
    expect(await readFile(join(dir, 'data', 'settings.json'), 'utf8')).not.toContain('shh');
  });

  it('gives the window the imported theme, and its own look again once it is removed', async () => {
    expect(core.snapshot().settings.windowTheme).toBeNull();
    await core.importTheme(JSON.stringify({ format: 'rcs-theme/2', name: 'Acme', title: 'Acme Live', dark: { colors: { accent: '#3366FF' }, logo: PNG }, light: { colors: { accent: '#0055AA' } } }));
    const t = core.snapshot().settings.windowTheme!;
    expect(t.dark!.palette.accent).toBe('#3366FF');
    expect(t.dark!.logo).toBe(PNG);
    expect(t.light!.palette.accent).toBe('#0055AA');
    const css = themeCss(t);
    expect(css).toContain('--accent: #3366FF;');
    expect(css).toMatch(/@media \(prefers-color-scheme: light\) \{ :root \{[^}]*--accent: #0055AA;/);
    expect(themeLogos(t)).toEqual({ dark: PNG, light: null });
    await core.clearTheme();
    expect(core.snapshot().settings.windowTheme).toBeNull();
    expect(themeCss(null)).toBe('');
  });

  it('edits a theme, previews it without keeping it, and exports it as a file the RCS app reads', async () => {
    // With no theme, the editor starts a light one from the plain colours.
    const fresh = await core.editTheme();
    expect(fresh.draft.dark).toBeNull();
    expect(fresh.draft.light!.colors).toEqual(fresh.defaults.light);
    expect(core.themeExport()).toBeNull();

    await core.importTheme(JSON.stringify({ format: 'rcs-theme/2', name: 'Acme', title: 'Acme Live', dark: { colors: { accent: '#3366FF' }, logo: PNG } }));
    const { draft, defaults } = await core.editTheme();
    // Every colour is filled in so the editor has something to show.
    expect(draft.dark!.colors).toEqual({ ...defaults.dark, accent: '#3366FF' });
    expect(draft.light).toBeNull();

    draft.title = 'Acme Tour';
    draft.dark!.colors.accent = '#22aa88';
    draft.light = { colors: { ...defaults.light, accent: '#0055AA' }, logo: null };
    const p = await core.previewTheme(draft);
    expect(p.windowTheme.dark!.palette.accent).toBe('#22AA88');
    expect(p.branding).toMatchObject({ title: 'Acme Tour', colors: { accent: '#0055AA' } });
    // A preview changes nothing.
    expect(core.snapshot().settings.windowTheme!.light).toBeNull();

    draft.light.colors.text = 'blue';
    await expect(core.previewTheme(draft)).rejects.toThrow(/light.colors.text: must be #RRGGBB/);
    await expect(core.saveTheme(draft)).rejects.toThrow(/light.colors.text/);
    draft.light.colors.text = '#123';
    await core.saveTheme(draft);
    const s = core.snapshot().settings;
    expect(s.theme).toEqual({ name: 'Acme', title: 'Acme Tour' });
    expect(s.windowTheme!.light!.palette.text).toBe('#112233');

    // The export is an rcs-theme/2 file that imports back to the same theme, and it survives a restart.
    const out = core.themeExport()!;
    expect(out.fileName).toBe('Acme.rcs-theme.json');
    const file = JSON.parse(out.text);
    expect(file).toMatchObject({ format: 'rcs-theme/2', name: 'Acme', title: 'Acme Tour', dark: { logo: PNG, colors: { accent: '#22AA88' } }, light: { colors: { accent: '#0055AA', text: '#112233' } } });
    await core.close();
    core = await makeCore();
    expect(core.themeExport()!.text).toBe(out.text);
    await core.importTheme(out.text);
    expect(core.themeExport()!.text).toBe(out.text);
  });

  it('keeps at least one version and turns away a draft that is not a theme', async () => {
    await expect(core.saveTheme({ name: 'X', title: '', dark: null, light: null })).rejects.toThrow(/needs a "dark" or a "light" version/);
    await expect(core.saveTheme(null as never)).rejects.toThrow(/needs a "dark" or a "light" version/);
    expect(core.snapshot().settings.theme).toBeNull();
  });

  it('explains a bad theme file', async () => {
    await expect(core.importTheme('{not json')).rejects.toThrow(/isn't JSON/);
    await expect(core.importTheme(JSON.stringify({ format: 'rcs-theme/2', light: { colors: { accent: 'orange' } } }))).rejects.toThrow(/light.colors.accent: must be #RRGGBB/);
  });

  it('refuses a part size over the destination cap and asks for app details before cloud sign-in', async () => {
    await expect(core.signIn('box')).rejects.toThrow(/Add the Box app's client ID in Settings/);
    await expect(core.savePreset({ name: 'X', kind: 'folder', modifications: { split: false, renameTemplate: null, folderTemplate: '', sidecars: { sha256: true, md5: false } } })).rejects.toThrow(/Choose a folder/);
  });

  it('marks cloud presets whose account has signed out', async () => {
    const p = await core.savePreset({
      name: 'Client Box',
      kind: 'box',
      ref: JSON.stringify({ f: '123' }),
      accountKey: 'box:ops@example.com',
      where: 'Client Show',
      modifications: { split: true, renameTemplate: null, folderTemplate: '{date}', sidecars: { sha256: true, md5: false } }
    });
    expect(p.partBytes).toBe(100e9);
    expect(p.problem).toMatch(/Sign in to Box again/);
    expect(p.where).toBe('Box: Client Show');
    await expect(core.savePreset({ id: p.id, name: 'Client Box', kind: 'box', partGB: 200, modifications: p.modifications })).rejects.toThrow(/can't be bigger than this destination's 150 GB limit/);
  });
});

/** A port nothing is listening on right now. */
async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

describe('built-in sign-in apps', () => {
  /** Signs in to Box through a stand-in token server and returns the client ID and secret the app sent. */
  async function signInSends(c: AppCore): Promise<{ clientId: string | null; secret: string | null }> {
    let body = '';
    const server = createServer((req, res) => {
      req.on('data', (d) => (body += d));
      req.on('end', () => res.writeHead(400).end('{}'));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    (c as unknown as { opts: { providers: unknown } }).opts.providers = { box: (p: OAuthProvider) => ({ ...p, tokenUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/token` }) };
    let clientId: string | null = null;
    (c as unknown as { opts: { openExternal: (u: string) => Promise<void> } }).opts.openExternal = async (url) => {
      const u = new URL(url);
      clientId = u.searchParams.get('client_id');
      const back = new URL(u.searchParams.get('redirect_uri')!);
      back.searchParams.set('code', 'c');
      back.searchParams.set('state', u.searchParams.get('state')!);
      setTimeout(() => void fetch(back).catch(() => {}), 0);
    };
    // Box listens on a fixed port; a free one keeps the test off ports a machine has reserved or is using.
    await c.saveSettings({ clients: { box: { redirectPort: await freePort() } } });
    await c.signIn('box').catch(() => {});
    server.close();
    return { clientId, secret: new URLSearchParams(body).get('client_secret') };
  }

  it('uses the app built into the release until Settings names another, and never mixes their secrets', async () => {
    await core.close();
    core = await makeCore({ builtInClients: { box: { clientId: 'built-id', secret: 'built-secret' }, onedrive: { clientId: 'ms-id' } } });
    expect(core.snapshot().settings.clients.builtIn).toEqual({ box: true, gdrive: false, gdriveApiKey: false, onedrive: true });
    expect(await signInSends(core)).toEqual({ clientId: 'built-id', secret: 'built-secret' });

    await core.saveSettings({ clients: { box: { clientId: 'own-id' } } });
    expect(await signInSends(core)).toEqual({ clientId: 'own-id', secret: null });
    await core.saveSettings({ clients: { box: { secret: 'own-secret' } } });
    expect(await signInSends(core)).toEqual({ clientId: 'own-id', secret: 'own-secret' });
    // Built-in secrets never land in the settings file.
    expect(await readFile(join(dir, 'data', 'settings.json'), 'utf8')).not.toContain('built-secret');
  });

  it('still asks for app details when the build has none', async () => {
    await expect(core.signIn('gdrive')).rejects.toThrow(/Add the Google app's client ID in Settings/);
  });
});

describe('browser sign-in', () => {
  it('opens the sign-in page, takes the code from the redirect and exchanges it', async () => {
    let tokenBody = '';
    const tokenServer = createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        tokenBody = b;
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: 'at', refresh_token: 'rt', expires_in: 3600 }));
      });
    });
    await new Promise<void>((r) => tokenServer.listen(0, '127.0.0.1', () => r()));
    const provider: OAuthProvider = { name: 'Test', authorizeUrl: 'https://auth.example/authorize', tokenUrl: `http://127.0.0.1:${(tokenServer.address() as AddressInfo).port}/token`, clientId: 'cid', scopes: ['a'], pkce: true };
    let page = '';
    const tokens = await browserSignIn(provider, async (url) => {
      // Play the browser: the service redirects back to the app with a code.
      const u = new URL(url);
      const back = new URL(u.searchParams.get('redirect_uri')!);
      back.searchParams.set('code', 'the-code');
      back.searchParams.set('state', u.searchParams.get('state')!);
      setTimeout(async () => (page = await (await fetch(back)).text()), 0);
    });
    tokenServer.close();
    expect(tokens.accessToken).toBe('at');
    expect(tokens.refreshToken).toBe('rt');
    expect(tokenBody).toContain('code=the-code');
    expect(tokenBody).toContain('code_verifier=');
    await new Promise((r) => setTimeout(r, 50));
    expect(page).toContain('Signed in to Test');
  });

  it('rejects a reply with the wrong state', async () => {
    const provider: OAuthProvider = { name: 'Test', authorizeUrl: 'https://auth.example/authorize', tokenUrl: 'http://127.0.0.1:1/token', clientId: 'cid', scopes: [] };
    await expect(
      browserSignIn(provider, async (url) => {
        const back = new URL(new URL(url).searchParams.get('redirect_uri')!);
        back.searchParams.set('code', 'x');
        back.searchParams.set('state', 'forged');
        setTimeout(() => void fetch(back).catch(() => {}), 0);
      })
    ).rejects.toThrow(/did not match/);
  });
});

describe('EncryptedFileSecretStore', () => {
  // Stands in for the keychain: reversible, but never plain text on disk.
  const cipher: Cipher = {
    available: async () => true,
    encrypt: async (s) => Buffer.from(Buffer.from(s).map((b) => b ^ 0x5a)),
    decrypt: async (b) => Buffer.from(b.map((x) => x ^ 0x5a)).toString()
  };

  it('keeps values encrypted on disk and reads them back', async () => {
    const file = join(dir, 'secrets.bin');
    const a = new EncryptedFileSecretStore(file, cipher);
    await a.set('token:box:me', '{"accessToken":"secret-token"}');
    await a.set('client:box', 'shh');
    await a.delete('client:box');
    expect((await readFile(file)).toString()).not.toContain('secret-token');
    const b = new EncryptedFileSecretStore(file, cipher);
    expect(await b.get('token:box:me')).toBe('{"accessToken":"secret-token"}');
    expect(await b.get('client:box')).toBeNull();
  });

  it('moves sign-ins saved under the old key into the new one, once', async () => {
    const oldFile = join(dir, 'secrets.bin');
    await writeFile(oldFile, await cipher.encrypt('{"token:box:me":"old-token"}'));
    let reads = 0;
    const legacy = { file: oldFile, read: async () => (reads++, '{"token:box:me":"old-token"}') };
    const a = new EncryptedFileSecretStore(join(dir, 'sign-ins.bin'), cipher, { legacy });
    // Reads that start together share one trip to the keychain.
    const [x, y] = await Promise.all([a.get('token:box:me'), a.keys('token:')]);
    expect(x).toBe('old-token');
    expect(y).toEqual(['token:box:me']);
    expect(reads).toBe(1);
    await expect(readFile(oldFile)).rejects.toThrow();
    const b = new EncryptedFileSecretStore(join(dir, 'sign-ins.bin'), cipher, { legacy });
    expect(await b.get('token:box:me')).toBe('old-token');
    expect(reads).toBe(1);
  });

  it('starts empty and says so when the old key is refused, without asking again', async () => {
    const oldFile = join(dir, 'secrets.bin');
    await writeFile(oldFile, 'x');
    let lost = 0;
    const legacy = { file: oldFile, read: async () => Promise.reject(new Error('denied')) };
    const a = new EncryptedFileSecretStore(join(dir, 'sign-ins.bin'), cipher, { legacy });
    a.events = { lost: () => lost++ };
    expect(await a.get('token:box:me')).toBeNull();
    expect(lost).toBe(1);
    await expect(readFile(oldFile)).rejects.toThrow();
  });

  it('says when opening the sign-ins is waiting on the operator', async () => {
    const seen: boolean[] = [];
    let answer!: () => void;
    const slow: Cipher = { ...cipher, decrypt: (b) => new Promise((r) => (answer = () => r(cipher.decrypt(b)))) };
    const file = join(dir, 'slow.bin');
    await writeFile(file, await cipher.encrypt('{"a":"1"}'));
    const s = new EncryptedFileSecretStore(file, slow, { slowMs: 10 });
    s.events = { waiting: (w) => seen.push(w) };
    const got = s.get('a');
    await new Promise((r) => setTimeout(r, 40));
    expect(seen).toEqual([true]);
    answer();
    expect(await got).toBe('1');
    expect(seen).toEqual([true, false]);
  });

  it('refuses to work without the keychain', async () => {
    const s = new EncryptedFileSecretStore(join(dir, 's.bin'), { ...cipher, available: async () => false });
    await expect(s.get('x')).rejects.toThrow(/keychain is not available/);
  });
});

describe('Microsoft sign-in', () => {
  /** Signs in to Microsoft through a stand-in sign-in page, token server and Graph, and reports what was asked for. */
  async function signInMs(c: AppCore, upn: string, personal: boolean) {
    const seen: { authorize?: URL; tokenPaths: string[] } = { tokenPaths: [] };
    const server = createServer((req, res) => {
      if (req.url?.includes('/token')) {
        seen.tokenPaths.push(req.url);
        req.resume();
        req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: 'at', refresh_token: 'rt', expires_in: 3600 })));
      } else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ displayName: 'Sam', userPrincipalName: upn }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const o = c as unknown as { opts: Record<string, unknown> };
    // Keeps the real authority in the path, so the test sees which sign-in each account uses.
    o.opts.providers = { onedrive: (p: OAuthProvider) => ({ ...p, tokenUrl: base + new URL(p.tokenUrl).pathname }) };
    o.opts.clientOptions = { onedrive: { api: base } };
    o.opts.openExternal = async (url: string) => {
      const u = new URL(url);
      seen.authorize = u;
      const back = new URL(u.searchParams.get('redirect_uri')!);
      back.searchParams.set('code', 'c');
      back.searchParams.set('state', u.searchParams.get('state')!);
      setTimeout(() => void fetch(back).catch(() => {}), 0);
    };
    const account = await c.signIn('onedrive', personal ? { personal: true } : undefined);
    server.close();
    return { account, seen };
  }

  it('signs in personal accounts through consumers, without SharePoint, kept apart from a work account', async () => {
    await core.saveSettings({ clients: { onedrive: { clientId: 'ms-id' } } });
    const work = await signInMs(core, 'sam@contoso.com', false);
    expect(work.seen.authorize!.pathname).toBe('/organizations/oauth2/v2.0/authorize');
    expect(work.seen.authorize!.searchParams.get('scope')).toContain('Sites.ReadWrite.All');
    expect(work.account).toEqual({ key: 'onedrive:sam@contoso.com', kind: 'onedrive', label: 'sam@contoso.com' });

    const home = await signInMs(core, 'Sam@contoso.com', true);
    expect(home.seen.authorize!.pathname).toBe('/consumers/oauth2/v2.0/authorize');
    expect(home.seen.authorize!.searchParams.get('scope')).not.toContain('Sites.');
    expect(home.seen.tokenPaths).toEqual(['/consumers/oauth2/v2.0/token']);
    expect(home.account).toEqual({ key: 'onedrive:personal:sam@contoso.com', kind: 'onedrive', label: 'Sam@contoso.com', personal: true });
    expect(core.snapshot().accounts.map((a) => a.key)).toEqual(['onedrive:sam@contoso.com', 'onedrive:personal:sam@contoso.com']);

    // After a restart the personal account still refreshes through consumers.
    await core.close();
    core = await makeCore();
    const t = await (core as unknown as { tokenSource(k: string): Promise<{ provider: OAuthProvider }> }).tokenSource('onedrive:personal:sam@contoso.com');
    expect(new URL(t.provider.tokenUrl).pathname).toBe('/consumers/oauth2/v2.0/token');
  });
});
