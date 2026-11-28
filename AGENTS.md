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

Tests that touch media need `ffmpeg` and `ffprobe` on the PATH.

## Packages

| Path | What |
| --- | --- |
| `packages/engine` | The transfer engine. No UI code |

## Hard rules

- **Sources are read-only.** Nothing ever opens a file on a source drive for writing, renames it or deletes it.
- **Nothing is marked complete until its hash check passes.** A copy, a split part and an upload each verify
  against hashes taken from the source read.
- **Read the source once.** Every hash a transfer needs is computed in the same pass.
- Sign-in tokens live in the OS keychain, never in job files, logs or reports.

## Conventions

- Features go on a branch and a pull request titled `feat: ...`; fixes are `fix: ...`. Zac reviews and merges.
- TypeScript, ES modules, Node 22, Vitest. Comments explain why, in plain sentences. User-facing text is short and
  plain, without jargon.
- Update this file and the README when behaviour they describe changes.
