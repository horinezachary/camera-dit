// Settings: who is operating, where staging copies go, the report theme, and the sign-in apps for each service.

import type { ThemeKey } from '@dit/engine';
import { h } from './dom.js';
import { call, message, rerender, state, ui } from './store.js';

const SWATCHES: ThemeKey[] = ['accent', 'text', 'muted', 'border', 'bg', 'ok', 'warn', 'error'];

/** A field whose edits are kept in ui.settingsDraft until saved. */
function builtInNote(b: { box: boolean; gdrive: boolean; onedrive: boolean }): string {
  const names = [b.box ? 'Box' : '', b.gdrive ? 'Google' : '', b.onedrive ? 'Microsoft' : ''].filter(Boolean);
  if (!names.length) return 'Each service signs in through an app your organisation registers once. The README lists the settings each one needs.';
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
  return `This copy of the app already has sign-in apps for ${list}. Fill these in only to use your own instead.`;
}

function field(key: string, current: string, attrs: Record<string, string> = {}): HTMLInputElement {
  return h('input', {
    type: 'text',
    style: 'width:100%',
    value: ui.settingsDraft[key] ?? current,
    'data-key': `set-${key}`,
    oninput: (e: Event) => {
      ui.settingsDraft[key] = (e.target as HTMLInputElement).value;
      ui.settingsSaved = false;
    },
    ...attrs
  });
}

export function settingsView(): HTMLElement {
  const s = state!.settings;
  const d = ui.settingsDraft;
  const b = s.branding;

  const save = async () => {
    try {
      await call('saveSettings', {
        operator: d.operator,
        clients: {
          box: { clientId: d.boxId, secret: d.boxSecret, redirectPort: d.boxPort ? Number(d.boxPort) : undefined },
          gdrive: { clientId: d.gId, secret: d.gSecret },
          onedrive: { clientId: d.msId, tenant: d.msTenant }
        }
      });
      ui.settingsDraft = {};
      ui.settingsError = null;
      ui.settingsSaved = true;
    } catch (e) {
      ui.settingsError = message(e);
    }
    rerender();
  };

  const importTheme = async () => {
    const text = await window.dit.chooseThemeFile();
    if (!text) return;
    try {
      await call('importTheme', text);
      ui.settingsError = null;
    } catch (e) {
      ui.settingsError = message(e);
    }
    rerender();
  };

  return h(
    'div',
    { class: 'page', 'data-scroll': 'settings' },
    h(
      'div',
      { class: 'page-inner', style: 'max-width:820px' },
      ui.settingsError ? h('div', { class: 'error-line' }, ui.settingsError) : null,
      h(
        'div',
        { class: 'section' },
        h('h3', null, 'Transfers'),
        h(
          'div',
          { class: 'panel form' },
          h('label', null, 'Operator'),
          field('operator', s.operator, { placeholder: 'Name on the transfer report' }),
          h('label', null, 'Staging folder'),
          h(
            'div',
            { class: 'row' },
            h('span', { class: 'mono ellipsis grow' }, s.stagingDir),
            h('button', {
              onclick: async () => {
                const p = await window.dit.chooseFolder('Choose a staging folder on a fast local drive');
                if (p) await call('saveSettings', { stagingDir: p }).catch((e) => ((ui.settingsError = message(e)), rerender()));
              }
            }, 'Change…')
          ),
          h('span'),
          h('div', { class: 'small muted' }, 'Cloud uploads and splits work from a verified copy here, so the drive can come out as soon as it has been read. Use a fast internal or RAID drive with room for a full transfer.'),
          h('label', null, 'Re-read the source'),
          h(
            'label',
            { class: 'check' },
            h('input', { type: 'checkbox', checked: s.sourceCheck, onchange: (e: Event) => void call('saveSettings', { sourceCheck: (e.target as HTMLInputElement).checked }) }),
            'Read each drive a second time before saying it can be removed (slower, catches a failing drive)'
          )
        )
      ),
      h(
        'div',
        { class: 'section' },
        h('h3', null, 'Report branding'),
        h(
          'div',
          { class: 'panel', style: 'display:grid;gap:12px' },
          h('div', { class: 'row' }, h('span', { class: 'grow' }, s.theme ? h('span', null, 'Theme ', h('b', null, s.theme.name)) : h('span', { class: 'muted' }, 'No theme: the app and reports use the plain camera-dit style.')), h('button', { onclick: importTheme }, 'Import theme file…'), s.theme ? h('button', { onclick: () => void call('clearTheme') }, 'Remove') : null),
          h('div', { class: 'small muted' }, 'Use the theme file the Rack Control Surface app exports. The app takes its colours and logo, following the system\'s light or dark setting where the theme has both. Reports use its light colours, logo and title.'),
          h('div', { class: 'report-preview', style: `border-bottom:3px solid ${b.colors.accent}` }, b.logo ? h('img', { src: b.logo, alt: '' }) : null, h('div', null, h('div', { class: 't' }, b.title || 'Transfer report'), h('div', { style: `color:${b.colors.muted}` }, 'Show · Deck 2'))),
          h('div', { class: 'swatches' }, SWATCHES.map((k) => h('div', { class: 'swatch', title: `${k} ${b.colors[k]}`, style: `background:${b.colors[k]}` })))
        )
      ),
      h(
        'div',
        { class: 'section' },
        h('h3', null, 'Sign-in apps'),
        h(
          'div',
          { class: 'panel form' },
          h(
            'div',
            { class: 'full small muted' },
            builtInNote(s.clients.builtIn),
            " Secrets are kept in the system keychain and aren't shown again."
          ),
          h('label', null, 'Box client ID'),
          field('boxId', s.clients.box.clientId, s.clients.builtIn.box ? { placeholder: 'Built in' } : {}),
          h('label', null, 'Box client secret'),
          field('boxSecret', '', { type: 'password', placeholder: s.clients.box.hasSecret ? 'Saved' : '' }),
          h('label', null, 'Box redirect port'),
          field('boxPort', String(s.clients.box.redirectPort), { type: 'number' }),
          h('label', null, 'Google client ID'),
          field('gId', s.clients.gdrive.clientId, s.clients.builtIn.gdrive ? { placeholder: 'Built in' } : {}),
          h('label', null, 'Google client secret'),
          field('gSecret', '', { type: 'password', placeholder: s.clients.gdrive.hasSecret ? 'Saved' : '' }),
          h('label', null, 'Microsoft client ID'),
          field('msId', s.clients.onedrive.clientId, s.clients.builtIn.onedrive ? { placeholder: 'Built in' } : {}),
          h('label', null, 'Microsoft tenant'),
          field('msTenant', s.clients.onedrive.tenant, { placeholder: 'organizations, or your-company.onmicrosoft.com' })
        )
      ),
      h('div', { class: 'row', style: 'justify-content:flex-end' }, ui.settingsSaved ? h('span', { class: 'muted' }, 'Saved') : null, h('button', { class: 'primary', onclick: save }, 'Save settings'))
    )
  );
}
