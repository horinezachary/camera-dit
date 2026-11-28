// Name and folder templates. Tokens are replaced and anything a file system or cloud service would reject is
// replaced with "-", so a show name with a slash or colon never creates a stray folder.

export interface NameContext {
  show?: string;
  /** YYYY-MM-DD */
  date: string;
  drive?: string;
  /** Original file name without extension. */
  clip?: string;
  /** 1-based index within the job. */
  n?: number;
}

const UNSAFE = /[\\/:*?"<>|\u0000-\u001f]/g;

export function safeSegment(s: string): string {
  const cleaned = s.replace(UNSAFE, '-').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').replace(/[. ]+$/, '');
  // Windows refuses these device names as file or folder names, with or without an extension.
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(cleaned)) return `_${cleaned}`;
  return cleaned || 'untitled';
}

function fill(template: string, ctx: NameContext): string {
  return template.replace(/\{(show|date|drive|clip|n)\}/g, (_, k: keyof NameContext) => {
    const v = ctx[k];
    if (v === undefined || v === '') return '';
    return k === 'n' ? String(v).padStart(3, '0') : String(v);
  });
}

/** The folder a job lands in, as forward-slash segments. Empty segments (a missing {show}) are dropped. */
export function expandFolder(template: string, ctx: NameContext): string {
  return fill(template, ctx)
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(safeSegment)
    .join('/');
}

/** A delivered file's name: the template applied to the base name, with the original extension kept last. */
export function expandName(template: string | null, ctx: NameContext, originalName: string): string {
  const dot = originalName.lastIndexOf('.');
  const ext = dot > 0 ? originalName.slice(dot) : '';
  if (!template) return safeSegment(originalName);
  const base = fill(template, ctx).replace(/[_ -]{2,}/g, (m) => m[0]).replace(/^[_ -]+|[_ -]+$/g, '');
  return safeSegment(base || originalName.slice(0, dot > 0 ? dot : undefined)) + ext;
}

/** Adds " (2)", " (3)" before the extension until the name is free. */
export function uniqueName(name: string, taken: Set<string>): string {
  if (!taken.has(name.toLowerCase())) return name;
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 2; ; i++) {
    const c = `${base} (${i})${ext}`;
    if (!taken.has(c.toLowerCase())) return c;
  }
}

export function joinRel(...parts: string[]): string {
  return parts.filter(Boolean).join('/');
}

export function localDate(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
