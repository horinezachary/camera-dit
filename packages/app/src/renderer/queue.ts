// The queue: every transfer, newest work at the top by priority, with progress per file and destination.

import type { Job } from '@dit/engine';
import type { JobView, PresetView } from '../shared/api.js';
import { bar, bytes, h, pct, when } from './dom.js';
import { call, message, rerender, state, ui } from './store.js';

const STATUS: Record<Job['status'], [string, string]> = {
  queued: ['Waiting', ''],
  running: ['Sending', 'accent'],
  paused: ['Paused', 'warn'],
  done: ['Done, verified', 'ok'],
  failed: ['Needs attention', 'error'],
  cancelled: ['Cancelled', '']
};

const STAGE: Record<string, string> = { reading: 'Reading', verifying: 'Checking copy', 'source-check': 'Re-reading source', splitting: 'Splitting', sending: 'Uploading', proxy: 'Proxy' };

export function queueView(): HTMLElement {
  const s = state!;
  const jobs = s.jobs;
  return h(
    'div',
    { class: 'page', 'data-scroll': 'queue' },
    h(
      'div',
      { class: 'page-inner' },
      ui.pageError ? h('div', { class: 'error-line' }, ui.pageError) : null,
      jobs.length ? jobs.map((j, i) => jobCard(j, i, jobs, s.presets)) : h('div', { class: 'empty', style: 'height:50vh' }, h('div', null, h('h2', null, 'Nothing in the queue'), h('div', null, 'Choose recordings on a drive and send them.')))
    )
  );
}

/** How far a job has got, counting reading the source and each delivery as equal shares of each file. */
function overall(j: JobView): number {
  let done = 0;
  let total = 0;
  for (const it of j.items) {
    const dests = Object.keys(it.deliveries);
    total += it.size * (1 + dests.length);
    const read = j.progress[it.id];
    done += it.sourceHashes ? it.size : read && read.stage === 'reading' ? read.bytes : 0;
    for (const d of dests) {
      const del = it.deliveries[d];
      if (del.status === 'verified' || del.status === 'skipped') done += it.size;
      else if (del.status === 'sending' || del.status === 'verifying') {
        const p = j.progress[`${it.id}:${d}`];
        if (p) done += it.size * (p.total ? p.bytes / p.total : 0);
      }
    }
  }
  return pct(done, total);
}

function jobCard(j: JobView, index: number, all: JobView[], presets: PresetView[]): HTMLElement {
  const [label, cls] = STATUS[j.status];
  const name = [j.show, j.driveLabel].filter(Boolean).join(' · ') || 'Transfer';
  const destName = (id: string) => presets.find((p) => p.id === id)?.name ?? id;
  const act = (fn: () => Promise<unknown>) => () =>
    void fn().catch((e) => {
      ui.pageError = message(e);
      rerender();
    });
  const active = j.status === 'running' || j.status === 'queued';
  const up = index > 0 ? all[index - 1] : null;
  const total = j.items.reduce((n, it) => n + it.size, 0);
  const p = overall(j);

  return h(
    'div',
    { class: 'job' },
    h(
      'div',
      { class: 'job-head' },
      h('span', { class: 'name' }, name),
      h('span', { class: `chip ${cls}` }, label),
      j.released && j.status !== 'done' && j.status !== 'cancelled' ? h('span', { class: 'chip ok' }, 'Drive can be removed') : null,
      h('span', { class: 'grow muted small' }, `${j.items.length} files · ${bytes(total)} · to ${j.destinationIds.map(destName).join(', ')} · started ${when(j.createdAt)}`),
      up && active ? h('button', { title: 'Run this sooner', onclick: act(() => call('setPriority', j.id, up.priority + 1)) }, '↑ Sooner') : null,
      j.status === 'running' || j.status === 'queued' ? h('button', { onclick: act(() => call('pause', j.id)) }, 'Pause') : null,
      j.status === 'paused' || j.status === 'failed' ? h('button', { class: 'primary', onclick: act(() => call('resume', j.id)) }, j.status === 'failed' ? 'Retry' : 'Resume') : null,
      active || j.status === 'paused' ? h('button', { class: 'danger', onclick: act(() => call('cancel', j.id)) }, 'Cancel') : null,
      !active ? h('button', { onclick: act(() => call('removeJob', j.id)) }, 'Remove') : null
    ),
    bar(j.status === 'done' ? 100 : p, j.status === 'done' ? 'ok' : j.status === 'failed' ? 'error' : ''),
    j.error ? h('div', { class: 'error-line small', style: 'margin-top:8px;white-space:pre-wrap' }, j.error) : null,
    h(
      'table',
      { class: 'items' },
      h('thead', null, h('tr', null, h('th', null, 'File'), h('th', null, 'Source'), j.destinationIds.map((d) => h('th', null, destName(d))))),
      h(
        'tbody',
        null,
        j.items.map((it) => {
          const read = j.progress[it.id];
          const src = it.sourceHashes
            ? h('span', { class: 'chip ok' }, 'Read, hashed')
            : read && j.status === 'running'
              ? h('div', { class: 'cell-progress' }, h('span', { class: 'small' }, `${STAGE[read.stage] ?? read.stage} ${Math.floor(pct(read.bytes, read.total))}%`), bar(pct(read.bytes, read.total)))
              : h('span', { class: 'muted small' }, 'Waiting');
          return h(
            'tr',
            null,
            h('td', null, h('div', null, it.title), h('div', { class: 'small muted' }, `${bytes(it.size)}${it.split ? ` · split into ${it.split.parts.length}` : ''}`)),
            h('td', null, src),
            j.destinationIds.map((d) => h('td', null, deliveryCell(j, it, d)))
          );
        })
      )
    )
  );
}

function deliveryCell(j: JobView, it: JobView['items'][number], d: string): HTMLElement {
  const del = it.deliveries[d];
  if (!del) return h('span', { class: 'muted' }, '—');
  if (del.status === 'verified') {
    const files = [...del.files, ...(del.proxy ? [del.proxy] : [])];
    const chip = h('span', { class: 'chip ok', title: files.map((f) => `${f.relPath}\nSHA-256 ${f.hashes.sha256 ?? ''}`).join('\n\n') }, `Verified${del.files.length > 1 ? ` · ${del.files.length} parts` : ''}${del.proxy ? ' · proxy' : ''}`);
    // The proxy follows the recording: show it being made or sent, or why there isn't one.
    const p = j.progress[`${it.id}:${d}`] ?? j.progress[it.id];
    if (!del.proxy && del.proxyError) return h('div', null, chip, h('div', { class: 'small muted', title: del.proxyError }, 'No proxy'));
    if (!del.proxy && p?.stage === 'proxy' && j.status === 'running') return h('div', { class: 'cell-progress' }, chip, h('span', { class: 'small' }, `${p.destinationId ? 'Sending proxy' : 'Making proxy'} ${Math.floor(pct(p.bytes, p.total))}%`), bar(pct(p.bytes, p.total)));
    return chip;
  }
  if (del.status === 'failed') return h('span', { class: 'chip error', title: del.error ?? '' }, `Failed${del.attempts > 1 ? ` after ${del.attempts} tries` : ''}`);
  if (del.status === 'skipped') return h('span', { class: 'chip' }, 'Skipped');
  const p = j.progress[`${it.id}:${d}`];
  if ((del.status === 'sending' || del.status === 'verifying') && p) {
    const v = pct(p.bytes, p.total);
    return h('div', { class: 'cell-progress' }, h('span', { class: 'small' }, `${del.status === 'verifying' ? 'Checking' : STAGE[p.stage] ?? 'Sending'} ${Math.floor(v)}%`), bar(v));
  }
  return h('span', { class: 'muted small' }, del.status === 'sending' ? 'Starting' : 'Waiting');
}
