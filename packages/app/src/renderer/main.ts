// The window: a top bar with the four pages, and notices in the corner.

import { destinationsView } from './destinations.js';
import { h, swap } from './dom.js';
import { drivesView } from './drives.js';
import { queueView } from './queue.js';
import { settingsView } from './settings.js';
import { applyTheme, themeLogos } from './theme.js';
import { updatePill } from './updates.js';
import { call, onRender, setProgress, setState, state, ui, type Tab } from './store.js';

const TABS: { tab: Tab; name: string }[] = [
  { tab: 'drives', name: 'Drives' },
  { tab: 'queue', name: 'Queue' },
  { tab: 'destinations', name: 'Destinations' },
  { tab: 'settings', name: 'Settings' }
];

const root = document.getElementById('app')!;

/** The app's name, after the imported theme's logo when there is one. */
function brand(): HTMLElement {
  const logos = themeLogos(ui.themePreview?.windowTheme ?? state!.settings.windowTheme);
  const img = (src: string | null, cls: string) => (src && /^data:image\//.test(src) ? h('img', { class: `logo ${cls}`, src, alt: '' }) : null);
  return h('span', { class: 'brand' }, img(logos.dark, 'logo-dark'), img(logos.light, 'logo-light'), 'camera-dit');
}

function render(): void {
  if (!state) return;
  applyTheme(ui.themePreview?.windowTheme ?? state.settings.windowTheme);
  const active = state.jobs.filter((j) => j.status === 'running' || j.status === 'queued' || j.status === 'paused').length;
  const top = h(
    'header',
    { class: 'topbar' },
    brand(),
    h(
      'nav',
      { class: 'tabs' },
      TABS.map((t) =>
        h(
          'button',
          {
            class: ui.tab === t.tab ? 'on' : '',
            onclick: () => {
              ui.tab = t.tab;
              ui.pageError = null;
              render();
            }
          },
          t.name,
          t.tab === 'queue' && active ? h('span', { class: 'count' }, active) : null
        )
      )
    ),
    updatePill()
  );
  const view = ui.tab === 'drives' ? drivesView() : ui.tab === 'queue' ? queueView() : ui.tab === 'destinations' ? destinationsView() : settingsView();
  const notices = h(
    'div',
    { class: 'notices' },
    state.notices.slice(-4).map((n) => h('div', { class: `notice ${n.level}` }, h('div', { class: 'grow' }, n.message), h('button', { title: 'Dismiss', onclick: () => void call('dismissNotice', n.id) }, '✕')))
  );
  const frag = document.createDocumentFragment();
  frag.append(top, h('div', { class: 'view' }, view), notices);
  swap(root, frag);
}

document.body.classList.add(`platform-${window.dit.platform}`);
onRender(render);
window.dit.onState(setState);
window.dit.onProgress(setProgress);
void call('getState').then(setState);
