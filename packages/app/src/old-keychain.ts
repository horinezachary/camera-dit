// Moving sign-ins out of the app's first Keychain entry.
//
// On a Mac, Electron keeps the key for saved sign-ins in a Keychain entry named after the app, and macOS shows that
// name when it asks for permission. Early builds were called "@dit/app", their package name, so the entry was
// "@dit/app Safe Storage". The app is now called HorineTech Camera DIT, which gives it a new entry with a new key.
// Electron picks the entry once, at startup, so one process can't read the old entry and write the new one. Instead
// the app starts a second, windowless copy of itself under the old name. That copy decrypts the old file and hands
// the text back over a pipe, and the app saves it under the new key. The text never touches disk in the clear.

import { app, safeStorage } from 'electron';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The name early builds ran under. Their data folder keeps it, so settings and jobs stay where they are. */
export const OLD_NAME = '@dit/app';
export const APP_NAME = 'HorineTech Camera DIT';

const FLAG = '--dit-read-old-sign-ins';

/** True in the windowless copy started by readOldSignIns. */
export function isOldSignInReader(): boolean {
  return process.argv.includes(FLAG);
}

/** The windowless copy: decrypts the file under the old name, writes the text to stdout and quits. */
export function runOldSignInReader(): void {
  const at = process.argv.indexOf(FLAG);
  const file = process.argv[at + 1]!;
  app.setName(OLD_NAME);
  // Its own data folder, so it never touches the files of the copy that is running.
  app.setPath('userData', process.argv[at + 2]!);
  try {
    app.dock?.hide();
  } catch {
    /* only a Dock icon */
  }
  void app.whenReady().then(async () => {
    try {
      if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error('No keychain');
      const { result } = await safeStorage.decryptStringAsync(await readFile(file));
      process.stdout.write(result, () => app.exit(0));
    } catch {
      app.exit(1);
    }
  });
}

/** Reads a sign-ins file saved under the old Keychain entry. macOS may ask the operator once for permission. */
export async function readOldSignIns(file: string): Promise<string> {
  const scratch = await mkdtemp(join(tmpdir(), 'dit-keychain-'));
  try {
    // `npm start` runs plain Electron, which needs the app's folder; an installed app is its own entry point.
    const args = [...(process.defaultApp ? [app.getAppPath()] : []), FLAG, file, scratch];
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'ignore'] });
      const out: Buffer[] = [];
      child.stdout.on('data', (b: Buffer) => out.push(b));
      // Long enough for someone to find their password; after that the operator signs in again instead.
      const timer = setTimeout(() => child.kill(), 10 * 60_000);
      child.on('error', reject);
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(Buffer.concat(out).toString('utf8'));
        else reject(new Error('The old sign-ins could not be read'));
      });
    });
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}
