// Updates in the window: a section in Settings with the version and what the updater is doing, and a small button in
// the top bar once a new version is ready or out.

import type { UpdateView } from '../shared/api.js';
import { bar, h, when } from './dom.js';
import { call, message, rerender, state, ui } from './store.js';

let error: string | null = null;

function statusLine(u: UpdateView): string {
  switch (u.status) {
    case 'off':
      return u.message ?? 'Updates are off.';
    case 'idle':
      return 'Looks for new versions a few seconds after starting, then every six hours.';
    case 'checking':
      return 'Looking for a new version…';
    case 'latest':
      return `This is the latest version.${u.checkedAt ? ` Checked ${when(u.checkedAt)}.` : ''}`;
    case 'available':
      return `Version ${u.version} is out. ${u.message ?? ''}`.trim();
    case 'waiting':
      return `Version ${u.version} is out. It downloads once no transfer is running or waiting.`;
    case 'downloading':
      return `Downloading version ${u.version}…`;
    case 'ready':
      return `Version ${u.version} is ready. It installs when you quit, or restart now.`;
    case 'error':
      return u.message ?? 'Something went wrong with the update.';
  }
}

export function updatesSection(): HTMLElement {
  const u = state!.update;
  const running = state!.jobs.some((j) => j.status === 'running' || j.status === 'queued');
  const act = (fn: () => Promise<void>) => async () => {
    try {
      error = null;
      await fn();
    } catch (e) {
      error = message(e);
    }
    rerender();
  };
  return h(
    'div',
    { class: 'section', id: 'updates' },
    h('h3', null, 'Updates'),
    h(
      'div',
      { class: 'panel', style: 'display:grid;gap:10px' },
      h(
        'div',
        { class: 'row' },
        h('span', { class: 'grow' }, 'camera-dit ', h('b', null, u.current || 'from source')),
        u.mode !== 'off' ? h('button', { disabled: u.status === 'checking' || u.status === 'downloading' || u.status === 'ready', onclick: act(() => call('checkForUpdates')) }, 'Check now') : null,
        u.status === 'available' && u.url ? h('button', { class: 'primary', onclick: () => void window.dit.openLink(u.url!) }, `Download ${u.version}…`) : null,
        u.status === 'ready' ? h('button', { class: 'primary', disabled: running, title: running ? 'Wait for the running transfer, or pause it' : '', onclick: act(() => call('installUpdate')) }, 'Restart to update') : null
      ),
      h('div', { class: u.status === 'error' ? 'error-line' : 'small muted' }, statusLine(u)),
      u.status === 'downloading' ? bar(u.percent ?? 0) : null,
      u.status === 'ready' && running ? h('div', { class: 'small muted' }, 'A transfer is running. Restart once it finishes, or pause it first.') : null,
      error ? h('div', { class: 'error-line' }, error) : null,
      u.url && u.status !== 'available' ? h('div', { class: 'small' }, h('a', { href: '#', onclick: (e: Event) => (e.preventDefault(), void window.dit.openLink(u.url!)) }, `What's new in ${u.version}`)) : null
    )
  );
}

/** Shown in the top bar when there is something to do about an update. */
export function updatePill(): HTMLElement | null {
  const u = state!.update;
  if (u.status !== 'ready' && u.status !== 'available') return null;
  return h(
    'button',
    {
      class: 'update-pill',
      title: u.status === 'ready' ? 'Restart to update, from Settings' : 'Download it from Settings',
      onclick: () => {
        ui.tab = 'settings';
        rerender();
        requestAnimationFrame(() => requestAnimationFrame(() => document.getElementById('updates')?.scrollIntoView({ block: 'center' })));
      }
    },
    u.status === 'ready' ? `Update ready: ${u.version}` : `New version: ${u.version}`
  );
}
