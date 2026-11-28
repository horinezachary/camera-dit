// `npm run dist` ends here: runs electron-builder with the arguments given to `npm run dist -- ...`, then gives the
// Mac files their download names. Both steps live in one script because npm adds those arguments to the end of the
// whole `dist` command, so with a second command after electron-builder they would go to that command instead.

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { nameMacDownloads } from './mac-download-names.mjs';

const require = createRequire(import.meta.url);
const cli = join(dirname(require.resolve('electron-builder/package.json')), 'cli.js');
const res = spawnSync(process.execPath, [cli, '--publish', 'never', ...process.argv.slice(2)], { stdio: 'inherit' });
if (res.status !== 0) process.exit(res.status ?? 1);
for (const [from, to] of await nameMacDownloads('release')) console.log(`${from} -> ${to}`);
