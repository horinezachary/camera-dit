# camera-dit: notes for people and AI coding tools

A desktop app (macOS first, Windows second) that reads show recordings off SSDs in USB SATA sleds and delivers them
to folders, Box, Google Shared Drives and OneDrive or SharePoint, verifying every hop by hash. The design is the
project's design doc, "Show Record Transfer Tool: Design".

## Commands

| Command | What it does |
| --- | --- |
| `npm install` | Node.js 22+. Installs every workspace package |
| `npm test` | `tsc -b` (builds everything), then all Vitest suites. CI runs exactly this |
| `npx vitest run packages/engine/test/hash.test.ts` | One file (run `npm run build` first if sources changed) |
| `npm start` | Builds and opens the desktop app. `DIT_DATA_DIR=/some/folder npm start` keeps settings and jobs apart from your real ones |
| `npm run dist -w @dit/app -- --mac` | Builds installers into `packages/app/release` (`--win` for Windows). Run `node scripts/fetch-ffmpeg.mjs` in `packages/app` first so ffmpeg is bundled |

Tests that touch media need `ffmpeg` and `ffprobe` on the PATH.

## Packages

| Path | What |
| --- | --- |
| `packages/engine` | The transfer engine. No UI code |
| `packages/app` | The Electron app. `src/core` is all the app logic in plain Node (tested without Electron), `src/main.ts` the Electron shell, `src/renderer` the window (no framework), `static` its HTML and CSS |

## Hard rules

- **Sources are read-only.** Nothing ever opens a file on a source drive for writing, renames it or deletes it.
- **Nothing is marked complete until its hash check passes.** A copy, a split part and an upload each verify
  against hashes taken from the source read.
- **Read the source once.** Every hash a transfer needs is computed in the same pass.
- Sign-in tokens live in the OS keychain, never in job files, logs or reports. In the app they are encrypted with
  Electron's safeStorage (its key is in the macOS Keychain or Windows DPAPI) before they touch disk. The file is
  `sign-ins.bin`. On macOS the app is named "HorineTech Camera DIT" before startup so the Keychain entry and its
  prompt carry that name; the data folder stays `@dit/app`, and `src/old-keychain.ts` moves sign-ins from the old
  `secrets.bin` (saved under "@dit/app Safe Storage") once.
- The window gets no Node access: it calls the core through the fixed list in `src/shared/api.ts`.
- Updates never interrupt a transfer: a new version downloads only when no transfer is running or queued, and the
  app restarts into it only when asked (not while a transfer runs) or on quit.

## Conventions

- Features go on a branch and a pull request titled `feat: ...`; fixes are `fix: ...`. Zac reviews and merges.
  Every merge to main is a release: `feat:` bumps minor, `!:`/`BREAKING CHANGE` major, anything else patch,
  `[skip release]` none (`.github/scripts/next-version.sh`). Never bump `package.json` versions; the tag is the version.
- TypeScript, ES modules, Node 22, Vitest. Comments explain why, in plain sentences. User-facing text is short and
  plain, without jargon.
- Update this file and the README when behaviour they describe changes.
