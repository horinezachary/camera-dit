// ASC MHL (version 2.0), the history format DIT tools and post houses use to prove a folder of media is complete
// and unchanged. A folder that has one keeps an `ascmhl` folder holding one hash list per "generation" (each copy or
// check that touched it) and a chain file that fingerprints every hash list, so a list that is edited later shows up.
// The open-source `ascmhl` tool, Silverstack, ShotPut Pro and others read and verify it.
//
// The format is written here to match the reference implementation (github.com/ascmitc/mhl). A transfer adds one
// generation listing what it delivered into the folder. ASC MHL has no SHA-256, so when a history is wanted the
// source read also takes MD5; SHA-1 is listed too when a destination needed it anyway.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { hostname } from 'node:os';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Hashes } from './hash.js';
import { formatBytes, writeFileAtomic } from './fsutil.js';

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
  return c4FromSha512(createHash('sha512').update(data).digest('hex'));
}

function c4FromSha512(hex: string): string {
  let n = BigInt(`0x${hex}`);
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

// A history that is already in the folder was written by someone else: another tool, another computer, or anyone
// who can write to a shared drive. It is read as untrusted input. The limits below are far beyond any real history
// and keep a planted file from tying up the app; every earlier generation is checked against its fingerprint before
// a new one is added; and a history that does not check out is left exactly as it is, never rewritten.

/** A chain entry is about 200 bytes, so this is room for some 20,000 generations. */
const MAX_CHAIN_BYTES = 4 * 1024 * 1024;
/** A hash list line is about 300 bytes a file, so this is room for over a million files in one generation. */
const MAX_LIST_BYTES = 512 * 1024 * 1024;
const MAX_GENERATION = 999_999;

/** Why an existing history was not added to. The message completes "…could not be written: ". */
export class MhlHistoryError extends Error {
  constructor(why: string) {
    super(`the history already in this folder was left as it is, because ${why}`);
  }
}

/**
 * Where each `<tag …>…</tag>` starts and ends, found in one pass however the text is built (a search pattern can
 * take minutes on a file made to slow it down). Null when one is opened and never closed.
 */
function elementSpans(text: string, tag: string): [number, number][] | null {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  const spans: [number, number][] = [];
  let at = 0;
  for (;;) {
    const s = text.indexOf(open, at);
    if (s < 0) return spans;
    const next = text[s + open.length];
    // "<hash" also begins "<hashes" and "<hashlist".
    if (next !== '>' && next !== ' ' && next !== '\t' && next !== '\r' && next !== '\n') {
      at = s + open.length;
      continue;
    }
    const e = text.indexOf(close, s);
    if (e < 0) return null;
    spans.push([s, e + close.length]);
    at = e + close.length;
  }
}

function unxml(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

/** Drops `start … end` from the front of the text when it is there. */
function dropLeading(text: string, start: string, end: string): string {
  const t = text.trimStart();
  if (!t.startsWith(start)) return t;
  const e = t.indexOf(end);
  return e < 0 ? t : t.slice(e + end.length);
}

const CHAIN_ENTRY = /^<hashlist\s+sequencenr=(["'])(\d{1,7})\1\s*>\s*<path>([^<>]{1,255})<\/path>\s*<c4>([0-9A-Za-z]{20,120})<\/c4>\s*<\/hashlist>$/;

interface ChainEntry {
  seq: number;
  /** The hash list's file name inside the ascmhl folder. */
  name: string;
  c4: string;
  /** The entry as it stands in the chain file, kept word for word. */
  text: string;
}

async function c4OfFile(path: string): Promise<string> {
  const h = createHash('sha512');
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) h.update(chunk);
  return c4FromSha512(h.digest('hex'));
}

/** Reads the chain and checks it, and every hash list it names, before anything is added. */
async function readHistory(dir: string): Promise<{ entries: ChainEntry[]; last: number }> {
  const folder = await lstat(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (!folder) return { entries: [], last: 0 };
  // A link here could point the new files anywhere on this computer.
  if (!folder.isDirectory()) throw new MhlHistoryError(`its ${MHL_FOLDER} is a link or a file, not a folder`);

  const entries: ChainEntry[] = [];
  const chainFile = await lstat(join(dir, MHL_CHAIN)).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (chainFile) {
    if (!chainFile.isFile()) throw new MhlHistoryError('its chain is a link or a folder, not a file');
    if (chainFile.size > MAX_CHAIN_BYTES) throw new MhlHistoryError(`its chain file is ${formatBytes(chainFile.size)}, far larger than a real one`);
    const chain = (await readFile(join(dir, MHL_CHAIN), 'utf8')).replace(/^\uFEFF/, '');
    const spans = elementSpans(chain, 'hashlist');
    if (!spans) throw new MhlHistoryError('its chain file is cut short');
    let around = '';
    let at = 0;
    const seen = new Set<string>();
    for (const [s, e] of spans) {
      around += chain.slice(at, s);
      at = e;
      const text = chain.slice(s, e);
      const m = CHAIN_ENTRY.exec(text);
      if (!m) throw new MhlHistoryError('its chain file has an entry this app cannot read');
      const seq = Number(m[2]);
      const name = unxml(m[3]).trim();
      // The name is used to open a file, so it has to be a plain file name in this folder and nothing else.
      if (seq < 1 || seq > MAX_GENERATION || !/\.mhl$/i.test(name) || /[\\/]/.test(name) || name.startsWith('.')) throw new MhlHistoryError('its chain file has an entry this app cannot read');
      if (seen.has(name.toLowerCase())) throw new MhlHistoryError(`its chain lists ${name} twice`);
      seen.add(name.toLowerCase());
      entries.push({ seq, name, c4: m[4], text });
    }
    around += chain.slice(at);
    // Only the XML header and the wrapping element may sit around the entries. Anything else would be lost when
    // the chain is written again, so it stops here instead.
    const rest = dropLeading(dropLeading(around, '<?xml', '?>'), '<ascmhldirectory', '>').trim();
    if (rest !== '' && rest !== '</ascmhldirectory>') throw new MhlHistoryError('its chain file holds more than a list of generations');

    for (const en of entries) {
      const file = await lstat(join(dir, en.name)).catch(() => null);
      if (!file) throw new MhlHistoryError(`generation ${en.seq}'s hash list (${en.name}) is missing`);
      if (!file.isFile() || file.size > MAX_LIST_BYTES) throw new MhlHistoryError(`generation ${en.seq}'s hash list (${en.name}) is not a hash list`);
      if ((await c4OfFile(join(dir, en.name))) !== en.c4) throw new MhlHistoryError(`generation ${en.seq}'s hash list (${en.name}) was changed after it was written`);
    }
  }

  let last = 0;
  for (const en of entries) last = Math.max(last, en.seq);
  // A list the chain doesn't mention still takes its number, so nothing is ever overwritten.
  for (const name of await readdir(dir)) {
    const m = /^(\d{4,})_.*\.mhl$/.exec(name);
    if (!m) continue;
    if (m[1].length > 7 || Number(m[1]) > MAX_GENERATION) throw new MhlHistoryError(`${name} has a generation number no real history reaches`);
    last = Math.max(last, Number(m[1]));
  }
  if (last >= MAX_GENERATION) throw new MhlHistoryError('it has no generation numbers left');
  return { entries, last };
}

/**
 * Adds a generation to the history in `root` (the folder the media sits in), creating the history if there is none.
 * Earlier generations are kept exactly as they are, and are checked first: a history whose chain can't be read in
 * full, or whose hash lists no longer match the chain's fingerprints, is not added to (MhlHistoryError). Returns the
 * new hash list's file name.
 */
export async function addMhlGeneration(root: string, folderName: string, files: MhlFile[], info: MhlInfo): Promise<string> {
  if (!files.some((f) => MHL_FORMATS.some((a) => f.hashes[a]))) throw new Error('ASC MHL needs MD5 or SHA-1 hashes');
  const dir = join(root, MHL_FOLDER);
  const { entries, last } = await readHistory(dir);
  const now = info.now ?? new Date();
  const seq = last + 1;
  const safeFolder = folderName.replace(/[\\/:*?"<>|\s]+/g, '_') || 'root';
  const name = `${String(seq).padStart(4, '0')}_${safeFolder}_${fileStamp(now)}.mhl`;
  if (await lstat(join(dir, name)).then(() => true, () => false)) throw new MhlHistoryError(`${name} is already there`);
  const list = buildHashList(files, { ...info, now });
  await writeFileAtomic(join(dir, name), list);

  const entry = [`  <hashlist sequencenr="${seq}">`, `    <path>${xml(name)}</path>`, `    <c4>${c4Id(list)}</c4>`, '  </hashlist>'].join('\n');
  const body = [...entries.map((e) => `  ${e.text}`), entry].join('\n');
  await writeFileAtomic(join(dir, MHL_CHAIN), `<?xml version="1.0" encoding="UTF-8"?>\n<ascmhldirectory xmlns="urn:ASC:MHL:DIRECTORY:v2.0">\n${body}\n</ascmhldirectory>\n`);
  return name;
}

/** Reads a hash list back: each path with its hashes. For tests and for checking a folder. */
export function parseHashList(text: string): { path: string; size: number; hashes: Hashes }[] {
  const out: { path: string; size: number; hashes: Hashes }[] = [];
  for (const [s, e] of elementSpans(text, 'hash') ?? []) {
    const one = text.slice(s, e);
    const p = /<path size="(\d+)"[^>]*>([^<]*)<\/path>/.exec(one);
    if (!p) continue;
    const hashes: Hashes = {};
    for (const algo of MHL_FORMATS) {
      const h = new RegExp(`<${algo}[^>]*>([^<]+)</${algo}>`).exec(one);
      if (h) hashes[algo] = h[1];
    }
    out.push({ path: unxml(p[2]), size: Number(p[1]), hashes });
  }
  return out;
}

/** The file's modification time, for the hash list. */
export async function modifiedAt(path: string): Promise<Date | undefined> {
  return stat(path).then((s) => s.mtime, () => undefined);
}
