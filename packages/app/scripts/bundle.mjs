// Bundles the main process and the engine into one file for the packaged app, so the installer carries no
// node_modules. The window's scripts and the preload are already plain files and are copied as they are.

import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';

// Sign-in apps baked into the build. Each name is replaced with its value from the environment (GitHub Actions
// secrets in the release workflow), or with an empty string, so the packaged app never reads these at run time.
const BUILT_IN = ['DIT_BOX_CLIENT_ID', 'DIT_BOX_CLIENT_SECRET', 'DIT_GOOGLE_CLIENT_ID', 'DIT_GOOGLE_CLIENT_SECRET', 'DIT_GOOGLE_API_KEY', 'DIT_MICROSOFT_CLIENT_ID', 'DIT_MICROSOFT_TENANT'];
const define = Object.fromEntries(BUILT_IN.map((k) => [`process.env.${k}`, JSON.stringify(process.env[k] ?? '')]));
const baked = BUILT_IN.filter((k) => k.endsWith('_ID') && process.env[k]).map((k) => k.split('_')[1].toLowerCase());
console.log(`Built-in sign-in apps: ${baked.length ? baked.join(', ') : 'none'}`);

await mkdir('build', { recursive: true });
await build({
  entryPoints: ['dist/main.js'],
  outfile: 'build/main.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['electron'],
  define,
  // electron-updater is CommonJS and requires Node's built-ins; an ES module bundle has no require of its own.
  banner: { js: "import { createRequire as __dit_createRequire } from 'node:module'; const require = __dit_createRequire(import.meta.url);" },
  sourcemap: false,
  logLevel: 'info'
});
await copyFile('dist/preload.cjs', 'build/preload.cjs');
