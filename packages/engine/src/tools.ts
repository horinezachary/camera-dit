// Where ffmpeg and ffprobe live, and a small runner for them. The desktop app bundles both and points here at its
// copies; tests and development use the ones on the PATH.

import { spawn } from 'node:child_process';

export const tools = {
  ffmpeg: process.env.DIT_FFMPEG || 'ffmpeg',
  ffprobe: process.env.DIT_FFPROBE || 'ffprobe'
};

export function setToolPaths(paths: Partial<typeof tools>): void {
  Object.assign(tools, paths);
}

export interface RunResult {
  stdout: string;
  stderr: string;
}

export class ToolError extends Error {
  constructor(
    readonly tool: string,
    readonly code: number | null,
    readonly stderr: string
  ) {
    super(`${tool} failed (${code ?? 'killed'}): ${stderr.trim().split('\n').slice(-3).join(' | ')}`);
  }
}

/** Runs a tool to completion. stdout can be streamed instead of collected with onStdout. */
export function run(
  cmd: string,
  args: string[],
  opts: { signal?: AbortSignal; onStdout?: (chunk: Buffer) => void; onStderr?: (text: string) => void } = {}
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], signal: opts.signal });
    const out: Buffer[] = [];
    let err = '';
    child.stdout.on('data', (c: Buffer) => (opts.onStdout ? opts.onStdout(c) : out.push(c)));
    child.stderr.on('data', (c: Buffer) => {
      const s = c.toString();
      // Keep the tail only: ffmpeg's progress output can be long.
      err = (err + s).slice(-20000);
      opts.onStderr?.(s);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout: Buffer.concat(out).toString(), stderr: err });
      else reject(new ToolError(cmd, code, err));
    });
  });
}
