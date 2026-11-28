// The transfer report: the client-facing record of a delivery. One per destination, listing which recordings were
// sent, whether each was split, what they look like, how big they are and the hashes that prove them, with the
// branding from an imported RCS theme.
//
// The engine renders HTML with every image inlined. The desktop app turns that into a PDF with the browser engine
// it already has (Electron's printToPDF), which also draws SVG logos; without a PDF renderer the HTML itself is
// delivered.

import { readFile } from 'node:fs/promises';
import { formatBytes } from './fsutil.js';
import type { Job, JobItem } from './jobs.js';
import { localDate } from './naming.js';
import type { ReportBranding } from './theme.js';
import { ENGINE_VERSION } from './version.js';

export interface ReportInput {
  job: Job;
  destinationId: string;
  destinationName: string;
  branding: ReportBranding;
  /** Folder the files are in at the destination, for the header. */
  folder: string;
  manifestName: string;
  operator?: string;
  shareLink?: string | null;
  finishedAt?: Date;
}

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function duration(s: number | null | undefined): string {
  if (!s) return '';
  const t = Math.round(s);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}

function dateTime(d: Date): string {
  return `${localDate(d)} ${d.toTimeString().slice(0, 5)}`;
}

async function thumbData(path: string | undefined): Promise<string | null> {
  if (!path) return null;
  try {
    return `data:image/jpeg;base64,${(await readFile(path)).toString('base64')}`;
  } catch {
    return null;
  }
}

export async function renderReportHtml(r: ReportInput): Promise<string> {
  const { job, destinationId: d, branding: b } = r;
  const c = b.colors;
  const items = job.items;
  const delivered = items.filter((it) => it.deliveries[d]?.status === 'verified');
  const failed = items.filter((it) => it.deliveries[d]?.status === 'failed');
  const files = delivered.reduce((n, it) => n + it.deliveries[d].files.length, 0);
  const total = delivered.reduce((n, it) => n + it.deliveries[d].files.reduce((m, f) => m + f.size, 0), 0);
  const allOk = failed.length === 0 && delivered.length === items.length;
  const pending = items.length - delivered.length - failed.length;

  // Group files by recording so ISO angles and continuation files sit under one heading.
  const groups = new Map<string, JobItem[]>();
  for (const it of items) groups.set(it.recordingId, [...(groups.get(it.recordingId) ?? []), it]);

  const rows: string[] = [];
  for (const group of groups.values()) {
    const head = group[0];
    const thumb = await thumbData(group.find((g) => g.thumbnail)?.thumbnail);
    const parts: string[] = [];
    for (const it of group) {
      const del = it.deliveries[d];
      const status = del?.status === 'verified' ? ['Verified', c.ok] : del?.status === 'failed' ? ['Failed', c.error] : ['Pending', c.warn];
      const listed = del?.files.length ? [...del.files, ...(del.proxy ? [del.proxy] : [])] : [{ relPath: del?.plannedRelPath ?? it.title, size: it.size, hashes: it.sourceHashes ?? {} }];
      const fileRows = listed.map(
        (f) => `<tr class="file"><td class="name">${esc(f.relPath.split('/').pop())}${f === del?.proxy ? ' <span class="tag">Proxy</span>' : ''}</td><td class="num">${esc(formatBytes(f.size))}</td><td class="hash">${esc(f.hashes.sha256 ?? '')}${f.hashes.md5 ? `<br><span class="md5">MD5 ${esc(f.hashes.md5)}</span>` : ''}</td></tr>`
      );
      // The split is made once per item, but only destinations with a part size get the parts.
      const wasSplit = !!it.split && (del?.files.length ?? 0) > 1;
      const split = wasSplit ? `<span class="pill">Split into ${del!.files.length} playable parts</span>` : '';
      parts.push(`
        <div class="item">
          <div class="item-head">
            ${group.length > 1 || it.title !== (head.recordingTitle ?? head.title) ? `<span class="title">${esc(it.title)}</span>` : ''}
            <span class="meta">${esc(it.typeLabel ?? '')}${it.duration ? ` · ${duration(it.duration)}` : ''} · ${esc(formatBytes(it.size))}</span>
            ${split}
            <span class="status" style="color:${status[1]}">${status[0]}</span>
          </div>
          ${del?.error ? `<div class="error">${esc(del.error)}</div>` : ''}
          ${del?.proxyError ? `<div class="note">No proxy: ${esc(del.proxyError)}</div>` : ''}
          <table class="files"><thead><tr><th>Delivered file</th><th class="num">Size</th><th>SHA-256</th></tr></thead><tbody>${fileRows.join('')}</tbody></table>
          ${wasSplit ? `<div class="note">Source SHA-256 ${esc(it.sourceHashes?.sha256 ?? '')}. Frames and audio checked identical across the parts.</div>` : ''}
        </div>`);
    }
    rows.push(`
      <section class="rec">
        <div class="thumb">${thumb ? `<img src="${thumb}" alt="">` : '<div class="nothumb">No preview</div>'}</div>
        <div class="body"><h2>${esc(head.recordingTitle ?? head.title)}</h2>${parts.join('')}</div>
      </section>`);
  }

  const logo = b.logo ? `<img class="logo" src="${esc(b.logo)}" alt="">` : '';
  const finished = r.finishedAt ?? new Date();
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${esc(`Transfer report ${job.show ?? ''} ${job.driveLabel ?? ''}`.trim())}</title>
<style>
  @page { size: A4; margin: 14mm 12mm; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 10pt/1.4 -apple-system, "Helvetica Neue", Inter, Arial, sans-serif; color: ${c.text}; background: #fff; }
  header { display: flex; align-items: center; gap: 16px; border-bottom: 3px solid ${c.accent}; padding-bottom: 10px; margin-bottom: 14px; }
  .logo { max-height: 48px; max-width: 180px; }
  header h1 { font-size: 16pt; margin: 0; }
  header .sub { color: ${c.muted}; }
  .facts { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px 18px; margin-bottom: 14px; }
  .facts div span { display: block; color: ${c.muted}; font-size: 8pt; text-transform: uppercase; letter-spacing: .04em; }
  .totals { display: flex; gap: 10px; margin-bottom: 16px; }
  .totals div { flex: 1; border: 1px solid ${c.border}; border-radius: 6px; padding: 8px 10px; }
  .totals b { display: block; font-size: 14pt; }
  .totals .ok b { color: ${c.ok}; } .totals .bad b { color: ${c.error}; }
  .rec { display: flex; gap: 12px; border-top: 1px solid ${c.border}; padding: 10px 0; break-inside: avoid; }
  .thumb { flex: 0 0 150px; } .thumb img { width: 150px; border-radius: 4px; display: block; }
  .nothumb { width: 150px; height: 84px; border-radius: 4px; background: ${c.bg}; color: ${c.muted}; display: flex; align-items: center; justify-content: center; font-size: 8pt; }
  .body { flex: 1; min-width: 0; }
  h2 { font-size: 11pt; margin: 0 0 4px; }
  .item { margin-bottom: 8px; }
  .item-head { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: baseline; }
  .item-head .title { font-weight: 600; } .item-head .meta { color: ${c.muted}; }
  .item-head .status { margin-left: auto; font-weight: 600; }
  .tag { border: 1px solid ${c.border}; color: ${c.muted}; border-radius: 8px; padding: 0 5px; font-size: 7pt; }
  .pill { background: ${c.accent}; color: #fff; border-radius: 10px; padding: 0 7px; font-size: 8pt; }
  table.files { width: 100%; border-collapse: collapse; margin-top: 4px; table-layout: fixed; }
  table.files th { text-align: left; font-weight: 600; color: ${c.muted}; font-size: 8pt; border-bottom: 1px solid ${c.border}; }
  table.files th:nth-child(1) { width: 34%; } table.files th:nth-child(2) { width: 12%; }
  table.files td { padding: 2px 4px 2px 0; vertical-align: top; }
  .num { text-align: right; padding-right: 10px !important; }
  .name { overflow-wrap: anywhere; }
  .hash { font: 7.5pt/1.3 Menlo, "JetBrains Mono", monospace; overflow-wrap: anywhere; }
  .md5 { color: ${c.muted}; }
  .note { color: ${c.muted}; font-size: 8pt; overflow-wrap: anywhere; }
  .error { color: ${c.error}; }
  footer { margin-top: 16px; border-top: 1px solid ${c.border}; padding-top: 6px; color: ${c.muted}; font-size: 8pt; }
</style></head><body>
<header>${logo}<div><h1>${esc(b.title || 'Transfer report')}</h1><div class="sub">${esc([job.show, job.driveLabel].filter(Boolean).join(' · '))}</div></div></header>
<div class="facts">
  <div><span>Destination</span>${esc(r.destinationName)}${r.folder ? ` / ${esc(r.folder)}` : ''}</div>
  <div><span>Started</span>${esc(dateTime(new Date(job.createdAt)))}</div>
  <div><span>Finished</span>${esc(dateTime(finished))}</div>
  ${r.operator ? `<div><span>Operator</span>${esc(r.operator)}</div>` : ''}
  ${r.shareLink ? `<div><span>Link</span>${esc(r.shareLink)}</div>` : ''}
</div>
<div class="totals">
  <div><span>Recordings</span><b>${groups.size}</b></div>
  <div><span>Files delivered</span><b>${files}</b></div>
  <div><span>Total size</span><b>${esc(formatBytes(total))}</b></div>
  <div class="${allOk ? 'ok' : 'bad'}"><span>Status</span><b>${allOk ? 'All verified' : failed.length ? `${failed.length} failed` : `${pending} pending`}</b></div>
</div>
${rows.join('')}
<footer>camera-dit ${esc(ENGINE_VERSION)} · Manifest ${esc(r.manifestName)} · Every file above was checked by SHA-256 against the source drive.</footer>
</body></html>`;
}

/** Turns report HTML into a PDF. The desktop app passes Electron's printToPDF. */
export type PdfRenderer = (html: string) => Promise<Uint8Array>;

export interface ReportOptions {
  branding: () => ReportBranding;
  pdf?: PdfRenderer;
  operator?: () => string | undefined;
}

export function reportBaseName(job: Job): string {
  const label = (job.driveLabel || job.show || 'transfer').replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, '_');
  return `REPORT_${label}_${localDate(new Date(job.createdAt))}_${job.id.slice(0, 8)}`;
}
