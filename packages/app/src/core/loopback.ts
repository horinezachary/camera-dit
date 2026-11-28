// Signing in through the operator's own browser. The app listens on a loopback address for the one redirect the
// service sends back, so the password is only ever typed into the service's own page, never into this app.

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildAuthorizeUrl, exchangeCode, type OAuthProvider, type TokenSet } from '@dit/engine';

export interface LoopbackOptions {
  /** Box needs a fixed port that matches its app settings; Google and Microsoft take any port. */
  port?: number;
  path?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}

export const replyPage = (title: string, body: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px -apple-system,Arial,sans-serif;margin:15vh auto;max-width:28em;text-align:center"><h2>${title}</h2><p>${body}</p></body>`;

export async function browserSignIn(provider: OAuthProvider, open: (url: string) => Promise<void>, opts: LoopbackOptions = {}): Promise<TokenSet> {
  const path = opts.path ?? '/callback';
  let server: Server | null = null;
  try {
    const result = await new Promise<TokenSet>((resolve, reject) => {
      let redirectUri = '';
      let req: ReturnType<typeof buildAuthorizeUrl>;
      const timer = setTimeout(() => reject(new Error(`${provider.name} sign-in timed out. Try again.`)), opts.timeoutMs ?? 5 * 60_000);
      opts.signal?.addEventListener('abort', () => reject(new Error('Sign-in cancelled')), { once: true });
      server = createServer((r, res) => {
        const u = new URL(r.url ?? '/', redirectUri);
        if (u.pathname !== path) {
          res.writeHead(404).end();
          return;
        }
        const fail = (msg: string) => {
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' }).end(replyPage('Sign-in did not finish', msg));
          clearTimeout(timer);
          reject(new Error(`${provider.name} sign-in: ${msg}`));
        };
        if (u.searchParams.get('state') !== req.state) return fail('The reply did not match this sign-in. Start again from the app.');
        const error = u.searchParams.get('error');
        if (error) return fail(u.searchParams.get('error_description') ?? error);
        const code = u.searchParams.get('code');
        if (!code) return fail('No sign-in code came back.');
        exchangeCode(provider, code, redirectUri, req.verifier, opts.fetchFn).then(
          (t) => {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(replyPage(`Signed in to ${provider.name}`, 'You can close this tab and go back to camera-dit.'));
            clearTimeout(timer);
            resolve(t);
          },
          (err: Error) => fail(err.message)
        );
      });
      server.on('error', (err: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        // Windows refuses ports it has reserved (for Hyper-V, WSL or Docker) with EACCES rather than EADDRINUSE.
        const why = err.code === 'EADDRINUSE' ? 'is in use' : err.code === 'EACCES' ? 'is reserved by this computer' : null;
        reject(why ? new Error(`Port ${opts.port} ${why}, so ${provider.name} sign-in can't listen for its reply. Choose another port in Settings, and add it to the ${provider.name} app's redirect URIs.`) : err);
      });
      server.listen(opts.port ?? 0, '127.0.0.1', () => {
        redirectUri = `http://127.0.0.1:${(server!.address() as AddressInfo).port}${path}`;
        req = buildAuthorizeUrl(provider, redirectUri);
        open(req.url).catch(reject);
      });
    });
    return result;
  } finally {
    // TS can't see the assignment inside the callback.
    const s = server as Server | null;
    s?.close();
    s?.closeAllConnections();
  }
}
