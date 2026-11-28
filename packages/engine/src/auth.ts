// Sign-in for the cloud destinations. All three services use OAuth 2.0 with an authorisation code: the operator
// signs in once in their browser, and the app keeps a refresh token in the system keychain to get short-lived
// access tokens after that. Tokens never go into job files, logs or reports.

import { createHash, randomBytes } from 'node:crypto';

export interface OAuthProvider {
  name: string;
  authorizeUrl: string;
  tokenUrl: string;
  clientId: string;
  /** Box and some Microsoft setups need it; Google desktop apps get one that is not secret. */
  clientSecret?: string;
  scopes: string[];
  /** Extra authorise parameters, such as Google's access_type=offline. */
  extraParams?: Record<string, string>;
  /** Send a PKCE challenge (Google and Microsoft support it). */
  pkce?: boolean;
}

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

/** Where tokens are kept. The desktop app backs this with the macOS Keychain or Windows Credential Manager. */
export interface SecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export class MemorySecretStore implements SecretStore {
  private readonly m = new Map<string, string>();
  async get(k: string) {
    return this.m.get(k) ?? null;
  }
  async set(k: string, v: string) {
    this.m.set(k, v);
  }
  async delete(k: string) {
    this.m.delete(k);
  }
}

export interface AuthRequest {
  url: string;
  state: string;
  verifier?: string;
}

export function buildAuthorizeUrl(p: OAuthProvider, redirectUri: string): AuthRequest {
  const state = randomBytes(16).toString('hex');
  const u = new URL(p.authorizeUrl);
  u.searchParams.set('client_id', p.clientId);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('state', state);
  if (p.scopes.length) u.searchParams.set('scope', p.scopes.join(' '));
  for (const [k, v] of Object.entries(p.extraParams ?? {})) u.searchParams.set(k, v);
  let verifier: string | undefined;
  if (p.pkce) {
    verifier = randomBytes(32).toString('base64url');
    u.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'));
    u.searchParams.set('code_challenge_method', 'S256');
  }
  return { url: u.toString(), state, verifier };
}

async function tokenRequest(p: OAuthProvider, body: Record<string, string>, fetchFn: typeof fetch): Promise<TokenSet> {
  const form = new URLSearchParams({ client_id: p.clientId, ...(p.clientSecret ? { client_secret: p.clientSecret } : {}), ...body });
  const res = await fetchFn(p.tokenUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form });
  const json = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!res.ok || !json.access_token) throw new AuthError(`${p.name} sign-in failed: ${json.error_description ?? json.error ?? res.status}`);
  return { accessToken: json.access_token, refreshToken: json.refresh_token, expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000 };
}

export class AuthError extends Error {}

export function exchangeCode(p: OAuthProvider, code: string, redirectUri: string, verifier?: string, fetchFn: typeof fetch = fetch): Promise<TokenSet> {
  return tokenRequest(p, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, ...(verifier ? { code_verifier: verifier } : {}) }, fetchFn);
}

/**
 * Hands out a current access token for one signed-in account, refreshing it when it is about to expire and saving
 * the new refresh token (Box issues a new one on every refresh and the old one stops working).
 */
export class TokenSource {
  private current: TokenSet | null = null;
  private refreshing: Promise<TokenSet> | null = null;

  constructor(
    private readonly provider: OAuthProvider,
    private readonly secrets: SecretStore,
    readonly key: string,
    private readonly fetchFn: typeof fetch = fetch
  ) {}

  async save(t: TokenSet): Promise<void> {
    this.current = t;
    await this.secrets.set(this.key, JSON.stringify(t));
  }

  async token(): Promise<string> {
    if (!this.current) {
      const raw = await this.secrets.get(this.key);
      if (!raw) throw new AuthError(`Not signed in to ${this.provider.name}`);
      this.current = JSON.parse(raw) as TokenSet;
    }
    if (this.current.expiresAt - Date.now() < 60_000) await this.refresh();
    return this.current.accessToken;
  }

  /** Gets a new access token. Calls made together share one refresh. */
  async refresh(): Promise<string> {
    if (!this.refreshing) {
      this.refreshing = (async () => {
        const rt = this.current?.refreshToken ?? (JSON.parse((await this.secrets.get(this.key)) ?? '{}') as TokenSet).refreshToken;
        if (!rt) throw new AuthError(`${this.provider.name} needs signing in again`);
        const t = await tokenRequest(this.provider, { grant_type: 'refresh_token', refresh_token: rt }, this.fetchFn);
        if (!t.refreshToken) t.refreshToken = rt;
        await this.save(t);
        return t;
      })().finally(() => (this.refreshing = null));
    }
    return (await this.refreshing).accessToken;
  }

  async signOut(): Promise<void> {
    this.current = null;
    await this.secrets.delete(this.key);
  }
}

export interface HttpOptions {
  fetchFn?: typeof fetch;
  /** Retries for 429 and 5xx responses and network errors. */
  retries?: number;
  retryDelayMs?: number;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
    message: string
  ) {
    super(message);
  }
}

/**
 * fetch with a bearer token: refreshes once on 401, and backs off on 429 (honouring Retry-After), 5xx and network
 * errors. Returns the response for any other status so callers can read service-specific errors.
 */
export async function authedFetch(tokens: TokenSource, url: string, init: RequestInit & { signal?: AbortSignal }, opts: HttpOptions = {}): Promise<Response> {
  const fetchFn = opts.fetchFn ?? fetch;
  const retries = opts.retries ?? 4;
  let refreshed = false;
  for (let attempt = 0; ; attempt++) {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${await tokens.token()}`);
    let res: Response;
    try {
      res = await fetchFn(url, { ...init, headers });
    } catch (err) {
      if (init.signal?.aborted || attempt >= retries) throw err;
      await wait((opts.retryDelayMs ?? 1000) * 2 ** attempt, init.signal);
      continue;
    }
    if (res.status === 401 && !refreshed) {
      refreshed = true;
      await tokens.refresh();
      continue;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      const after = Number(res.headers.get('retry-after'));
      await res.body?.cancel();
      await wait(after > 0 ? after * 1000 : (opts.retryDelayMs ?? 1000) * 2 ** attempt, init.signal);
      continue;
    }
    return res;
  }
}

export function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(signal.reason);
    }, { once: true });
  });
}

/** Reads a JSON response, throwing an HttpError with the service's message when it is not a success. */
export async function json<T>(res: Response, what: string): Promise<T> {
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    const b = body as { message?: string; error?: { message?: string } | string; code?: string };
    const msg = (typeof b?.error === 'object' ? b.error?.message : b?.error) ?? b?.message ?? (typeof body === 'string' ? body.slice(0, 200) : '');
    throw new HttpError(res.status, body, `${what} failed (${res.status}${b?.code ? ` ${b.code}` : ''}): ${msg}`);
  }
  return body as T;
}
