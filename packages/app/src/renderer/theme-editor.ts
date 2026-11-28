// The theme editor in Settings: name, title, and for each of the dark and light versions its colours and logo.
// The window shows the draft as it is edited, so the operator sees each change straight away; nothing is kept until
// Save, and Cancel puts the saved look back.

import type { ThemeKey } from '@dit/engine';
import type { ThemeDraft } from '../shared/api.js';
import { h } from './dom.js';
import { call, message, rerender, state, ui } from './store.js';
import { applyTheme } from './theme.js';

const COLOURS: [ThemeKey, string][] = [
  ['bg', 'Background'],
  ['surface', 'Panels'],
  ['border', 'Borders'],
  ['text', 'Text'],
  ['muted', 'Quiet text'],
  ['accent', 'Accent'],
  ['ok', 'Done'],
  ['warn', 'Warning'],
  ['error', 'Error']
];

/** Matches the limit the core checks, so a big image is turned away here with a clear reason. */
const LOGO_MAX = 256 * 1024;
const LOGO_TYPES = 'image/png,image/jpeg,image/webp,image/svg+xml';
const HEX = /^#[0-9A-Fa-f]{6}$/;

let previewSeq = 0;

/** Asks the core how the draft looks and shows it in the window. A half-typed colour just waits for the next one. */
async function preview(): Promise<void> {
  const edit = ui.themeEdit;
  if (!edit) return;
  const seq = ++previewSeq;
  try {
    const p = await call('previewTheme', edit.draft);
    if (seq !== previewSeq || ui.themeEdit !== edit) return;
    ui.themePreview = p;
    applyTheme(p.windowTheme);
    // The report preview is patched in place: redrawing the page would close a colour picker that is still open.
    document.querySelector('.report-preview')?.replaceWith(reportPreview());
  } catch {
    // Not a usable theme yet; the last good preview stays until it is.
  }
}

export async function startThemeEdit(): Promise<void> {
  try {
    ui.themeEdit = await call('editTheme');
    ui.themeError = null;
    ui.themeNote = null;
    await preview();
  } catch (e) {
    ui.themeError = message(e);
  }
  rerender();
}

export function stopThemeEdit(): void {
  previewSeq++;
  ui.themeEdit = null;
  ui.themePreview = null;
  ui.themeError = null;
  rerender();
}

async function save(): Promise<void> {
  if (!ui.themeEdit) return;
  try {
    await call('saveTheme', ui.themeEdit.draft);
    stopThemeEdit();
    ui.themeNote = 'Theme saved.';
  } catch (e) {
    ui.themeError = message(e);
    rerender();
  }
}

/** The report header with the theme's title, logo and accent: the draft's while editing, else the saved theme's. */
export function reportPreview(): HTMLElement {
  const b = ui.themePreview?.branding ?? state!.settings.branding;
  return h(
    'div',
    { class: 'report-preview', style: `border-bottom:3px solid ${HEX.test(b.colors.accent) ? b.colors.accent : 'transparent'}` },
    b.logo && /^data:image\//.test(b.logo) ? h('img', { src: b.logo, alt: '' }) : null,
    h('div', null, h('div', { class: 't' }, b.title || 'Transfer report'), h('div', { style: `color:${HEX.test(b.colors.muted) ? b.colors.muted : 'inherit'}` }, 'Show · Deck 2'))
  );
}

function textField(key: 'name' | 'title', label: string, draft: ThemeDraft, attrs: Record<string, string> = {}): HTMLElement[] {
  return [
    h('label', null, label),
    h('input', {
      type: 'text',
      value: draft[key],
      maxlength: '40',
      'data-key': `theme-${key}`,
      oninput: (e: Event) => {
        draft[key] = (e.target as HTMLInputElement).value;
        void preview();
      },
      ...attrs
    })
  ];
}

function colourRow(mode: 'dark' | 'light', key: ThemeKey, label: string, draft: ThemeDraft): HTMLElement[] {
  const v = draft[mode]!;
  const hex = h('input', {
    type: 'text',
    class: 'mono hex',
    value: v.colors[key],
    spellcheck: false,
    maxlength: '7',
    'data-key': `theme-${mode}-${key}-hex`,
    oninput: (e: Event) => {
      const s = (e.target as HTMLInputElement).value.trim();
      v.colors[key] = s;
      if (HEX.test(s)) picker.value = s.toLowerCase();
      void preview();
    }
  });
  const picker = h('input', {
    type: 'color',
    class: 'picker',
    value: HEX.test(v.colors[key]) ? v.colors[key].toLowerCase() : '#000000',
    title: label,
    oninput: (e: Event) => {
      const s = (e.target as HTMLInputElement).value.toUpperCase();
      v.colors[key] = s;
      hex.value = s;
      void preview();
    }
  });
  return [h('label', null, label), h('div', { class: 'row' }, picker, hex)];
}

function logoRow(mode: 'dark' | 'light', draft: ThemeDraft): HTMLElement[] {
  const v = draft[mode]!;
  const file = h('input', {
    type: 'file',
    accept: LOGO_TYPES,
    style: 'display:none',
    onchange: (e: Event) => {
      const f = (e.target as HTMLInputElement).files?.[0];
      if (!f) return;
      if (f.size > LOGO_MAX) {
        ui.themeError = `That image is ${Math.ceil(f.size / 1024)} KB. A logo can be at most ${LOGO_MAX / 1024} KB.`;
        rerender();
        return;
      }
      const r = new FileReader();
      r.onload = () => {
        v.logo = String(r.result);
        ui.themeError = null;
        void preview().then(rerender);
      };
      r.readAsDataURL(f);
    }
  });
  return [
    h('label', null, 'Logo'),
    h(
      'div',
      { class: 'row' },
      v.logo && /^data:image\//.test(v.logo) ? h('img', { class: 'logo-thumb', src: v.logo, alt: '' }) : h('span', { class: 'muted' }, 'None'),
      file,
      h('button', { onclick: () => file.click() }, v.logo ? 'Change…' : 'Choose image…'),
      v.logo ? h('button', { onclick: () => ((v.logo = null), void preview().then(rerender)) }, 'Remove') : null
    )
  ];
}

function versionColumn(mode: 'dark' | 'light', title: string): HTMLElement {
  const edit = ui.themeEdit!;
  const d = edit.draft;
  const other = mode === 'dark' ? d.light : d.dark;
  const on = !!d[mode];
  return h(
    'div',
    { class: 'theme-version' },
    h(
      'label',
      { class: 'check' },
      h('input', {
        type: 'checkbox',
        checked: on,
        // A theme needs at least one version.
        disabled: on && !other,
        onchange: (e: Event) => {
          d[mode] = (e.target as HTMLInputElement).checked ? { colors: { ...edit.defaults[mode] }, logo: other?.logo ?? null } : null;
          void preview().then(rerender);
        }
      }),
      h('b', null, title)
    ),
    on
      ? h('div', { class: 'form compact' }, COLOURS.map(([k, label]) => colourRow(mode, k, label, d)), logoRow(mode, d))
      : h('div', { class: 'small muted' }, other ? `Without one, the ${mode === 'dark' ? 'light' : 'dark'} version is used in both modes.` : '')
  );
}

export function themeEditor(): HTMLElement {
  const d = ui.themeEdit!.draft;
  return h(
    'div',
    { class: 'theme-editor' },
    h('div', { class: 'form' }, textField('name', 'Theme name', d), textField('title', 'Report title', d, { placeholder: 'Transfer report' })),
    h('div', { class: 'theme-versions' }, versionColumn('dark', 'Dark version'), versionColumn('light', 'Light version')),
    h('div', { class: 'small muted' }, 'The window shows your changes as you make them. With both versions it follows the system light or dark setting; reports use the light colours.'),
    h('div', { class: 'row', style: 'justify-content:flex-end' }, h('button', { onclick: stopThemeEdit }, 'Cancel'), h('button', { class: 'primary', onclick: () => void save() }, 'Save theme'))
  );
}
