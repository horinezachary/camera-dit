// Bundles the main process and the engine into one file for the packaged app, so the installer carries no
// node_modules. The window's scripts and the preload are already plain files and are copied as they are.

import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';

await mkdir('build', { recursive: true });
await build({
  entryPoints: ['dist/main.js'],
  outfile: 'build/main.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['electron'],
  sourcemap: false,
  logLevel: 'info'
});
await copyFile('dist/preload.cjs', 'build/preload.cjs');
