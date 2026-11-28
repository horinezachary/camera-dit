// Choosing a Google Drive folder. The app signs in with Google's drive.file scope, which only reaches folders the
// operator picks in Google's own picker, so picking happens there. Google's picker is a web component that must run
// on a web page, so the app opens the project's picker page in the operator's browser with a short-lived access token
// in the address's fragment (never sent to any server), and the page sends the chosen folder back to a one-time
// loopback address, the same way sign-in does.

import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { replyPage } from './loopback.js';

/** The picker page on the project's GitHub Pages site. Its API key only works from this site. */
export const GOOGLE_PICKER_URL = 'https://horinezachary.github.io/camera-dit/picker/';

export interface PickerRequest {
  /** The page to open; GOOGLE_PICKER_URL unless testing. */
  pageUrl: string;
  accessToken: string;
  /** A browser API key from the same Cloud project, with the Picker API allowed. */
  apiKey: string;
  /** The Cloud project number, so the picked folder is granted to this app. */
  appId: string;
}

export interface Picked {
  id: string;
  name: string;
}

export interface PickerOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Opens Google's picker and waits for a folder. Null when the operator cancels. */
export async function pickGoogleFolder(req: PickerRequest, open: (url: string) => Promise<void>, opts: PickerOptions = {}): Promise<Picked | null> {
  const state = randomBytes(16).toString('hex');
  let server: Server | null = null;
  try {
    return await new Promise<Picked | null>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Choosing a Google folder timed out. Try again.')), opts.timeoutMs ?? 10 * 60_000);
      opts.signal?.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
      let base = '';
      server = createServer((r, res) => {
        const u = new URL(r.url ?? '/', base);
        if (u.pathname !== '/picked') {
          res.writeHead(404).end();
          return;
        }
        if (u.searchParams.get('state') !== state) {
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' }).end(replyPage('Folder not chosen', 'The reply did not match. Start again from the app.'));
          return;
        }
        clearTimeout(timer);
        const error = u.searchParams.get('error');
        if (error) {
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' }).end(replyPage('Folder not chosen', error));
          reject(new Error(`Google's folder picker: ${error}`));
          return;
        }
        const id = u.searchParams.get('id');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
          id ? replyPage('Folder chosen', 'You can close this tab and go back to HorineTech Camera DIT.') : replyPage('No folder chosen', 'You can close this tab.')
        );
        resolve(id ? { id, name: u.searchParams.get('name') ?? id } : null);
      });
      server.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      server.listen(0, '127.0.0.1', () => {
        base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
        const frag = new URLSearchParams({ token: req.accessToken, key: req.apiKey, app: req.appId, state, return: `${base}/picked` });
        open(`${req.pageUrl}#${frag}`).catch(reject);
      });
    });
  } finally {
    const s = server as Server | null;
    s?.close();
    s?.closeAllConnections();
  }
}
