// ASC MHL (version 2.0), the history format DIT tools and post houses use to prove a folder of media is complete
// and unchanged. A folder that has one keeps an `ascmhl` folder holding one hash list per "generation" (each copy or
// check that touched it) and a chain file that fingerprints every hash list, so a list that is edited later shows up.
// The open-source `ascmhl` tool, Silverstack, ShotPut Pro and others read and verify it.
//
// The format is written here to match the reference implementation (github.com/ascmitc/mhl). A transfer adds one
// generation listing what it delivered into the folder. ASC MHL has no SHA-256, so when a history is wanted the
// source read also takes MD5; SHA-1 is listed too when a destination needed it anyway.

import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Hashes } from './hash.js';
import { writeFileAtomic } from './fsutil.js';

export const MHL_FOLDER = 'ascmhl';
export const MHL_CHAIN = 'ascmhl_chain.xml';
/** Hash formats ASC MHL knows that this app computes, in the order the reference tool writes them. */
const MHL_FORMATS = ['md5', 'sha1'] as const;

export interface MhlFile {
  /** Path relative to the folder that holds the history, with forward slashes. */
  path: string;
  size: number;
  hashes: Hashes;
  modified?: Date;
}

export interface MhlInfo {
  tool: string;
  toolVersion: string;
  author?: string;
  /** Defaults to this computer's name. */
  host?: string;
  now?: Date;
}

const C4_CHARS = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** A C4 ID: SHA-512 written in base 58, padded to 88 characters, after "c4". The chain fingerprints lists with it. */
export function c4Id(data: string | Uint8Array): string {
  let n = BigInt(`0x${createHash('sha512').update(data).digest('hex')}`);
  let out = '';
  while (n > 0n) {
    out = C4_CHARS[Number(n % 58n)] + out;
    n /= 58n;
  }
  return `c4${out.padStart(88, '1')}`;
}

/** The local time with its UTC offset, as the reference tool writes dates: 2026-11-28T09:15:00-08:00. */
export function isoWithOffset(d: Date): string {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const p = (n: number) => String(Math.trunc(Math.abs(n))).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${sign}${p(off / 60)}:${p(off % 60)}`;
}

function xml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** One generation's hash list. Every file is listed as first seen ("original") by this generation. */
export function buildHashList(files: MhlFile[], info: MhlInfo): string {
  const now = info.now ?? new Date();
  const date = isoWithOffset(now);
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<hashlist version="2.0" xmlns="urn:ASC:MHL:v2.0">',
    '  <creatorinfo>',
    `    <creationdate>${date}</creationdate>`,
    `    <hostname>${xml(info.host ?? hostname())}</hostname>`,
    `    <tool version="${xml(info.toolVersion)}">${xml(info.tool)}</tool>`,
    ...(info.author ? [`    <author role="DIT">${xml(info.author)}</author>`] : []),
    '  </creatorinfo>',
    '  <processinfo>',
    '    <process>transfer</process>',
    '    <ignore>',
    '      <pattern>.DS_Store</pattern>',
    `      <pattern>${MHL_FOLDER}</pattern>`,
    `      <pattern>${MHL_FOLDER}/</pattern>`,
    '    </ignore>',
    '  </processinfo>',
    '  <hashes>'
  ];
  for (const f of files) {
    const mod = f.modified ? ` lastmodificationdate="${isoWithOffset(f.modified)}"` : '';
    lines.push('    <hash>', `      <path size="${f.size}"${mod}>${xml(f.path)}</path>`);
    for (const algo of MHL_FORMATS) {
      const v = f.hashes[algo];
      if (v) lines.push(`      <${algo} action="original" hashdate="${date}">${v}</${algo}>`);
    }
    lines.push('    </hash>');
  }
  lines.push('  </hashes>', '</hashlist>', '');
  return lines.join('\n');
}

/** The UTC stamp in a hash list's file name: 2026-11-28_171500Z. */
function fileStamp(d: Date): string {
  return d.toISOString().replace(/\.\d+Z$/, 'Z').replace('T', '_').replace(/:/g, '');
}

/**
 * Adds a generation to the history in `root` (the folder the media sits in), creating the history if there is none.
 * Earlier generations are kept exactly as they are. Returns the new hash list's file name.
 */
export async function addMhlGeneration(root: string, folderName: string, files: MhlFile[], info: MhlInfo): Promise<string> {
  if (!files.some((f) => MHL_FORMATS.some((a) => f.hashes[a]))) throw new Error('ASC MHL needs MD5 or SHA-1 hashes');
  const dir = join(root, MHL_FOLDER);
  let chain = '';
  try {
    chain = await readFile(join(dir, MHL_CHAIN), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const entries = [...chain.matchAll(/<hashlist\b[^>]*>[\s\S]*?<\/hashlist>/g)].map((m) => m[0]);
  let last = 0;
  for (const e of entries) last = Math.max(last, Number(/sequencenr="(\d+)"/.exec(e)?.[1] ?? 0));
  // A list the chain doesn't mention still takes its number, so nothing is ever overwritten.
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const m = /^(\d{4,})_.*\.mhl$/.exec(name);
    if (m) last = Math.max(last, Number(m[1]));
  }
  const now = info.now ?? new Date();
  const seq = last + 1;
  const safeFolder = folderName.replace(/[\\/:*?"<>|\s]+/g, '_') || 'root';
  const name = `${String(seq).padStart(4, '0')}_${safeFolder}_${fileStamp(now)}.mhl`;
  const list = buildHashList(files, { ...info, now });
  await writeFileAtomic(join(dir, name), list);

  const entry = [`  <hashlist sequencenr="${seq}">`, `    <path>${xml(name)}</path>`, `    <c4>${c4Id(list)}</c4>`, '  </hashlist>'].join('\n');
  const body = [...entries.map((e) => `  ${e.trim()}`), entry].join('\n');
  await writeFileAtomic(join(dir, MHL_CHAIN), `<?xml version="1.0" encoding="UTF-8"?>\n<ascmhldirectory xmlns="urn:ASC:MHL:DIRECTORY:v2.0">\n${body}\n</ascmhldirectory>\n`);
  return name;
}

/** Reads a hash list back: each path with its hashes. For tests and for checking a folder. */
export function parseHashList(text: string): { path: string; size: number; hashes: Hashes }[] {
  const out: { path: string; size: number; hashes: Hashes }[] = [];
  for (const m of text.matchAll(/<hash>([\s\S]*?)<\/hash>/g)) {
    const p = /<path size="(\d+)"[^>]*>([^<]*)<\/path>/.exec(m[1]);
    if (!p) continue;
    const hashes: Hashes = {};
    for (const algo of MHL_FORMATS) {
      const h = new RegExp(`<${algo}[^>]*>([^<]+)</${algo}>`).exec(m[1]);
      if (h) hashes[algo] = h[1];
    }
    const unxml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    out.push({ path: unxml(p[2]), size: Number(p[1]), hashes });
  }
  return out;
}

/** The file's modification time, for the hash list. */
export async function modifiedAt(path: string): Promise<Date | undefined> {
  return stat(path).then((s) => s.mtime, () => undefined);
}
