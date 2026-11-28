// Destinations: the signed-in accounts and the presets that transfers go to, with an editor for each.

import type { DestinationKind, Modifications } from '@dit/engine';
import type { AccountView, CloudKind, PresetView } from '../shared/api.js';
import { h } from './dom.js';
import { call, message, rerender, state, ui, type EditorState } from './store.js';

const KINDS: { kind: DestinationKind; name: string; icon: string }[] = [
  { kind: 'folder', name: 'Folder or network drive', icon: 'DIR' },
  { kind: 'box', name: 'Box', icon: 'BOX' },
  { kind: 'gdrive', name: 'Google Shared Drive', icon: 'GD' },
  { kind: 'onedrive', name: 'OneDrive or SharePoint', icon: 'MS' }
];

/** The engine's defaults, repeated here because the window can't load the engine. */
const DEFAULT_MODIFICATIONS_VIEW: Modifications = { split: false, renameTemplate: null, folderTemplate: '{date}', sidecars: { sha256: true, md5: false }, proxies: false, mhl: false };

const SERVICE: Record<CloudKind, string> = { box: 'Box', gdrive: 'Google', onedrive: 'Microsoft' };

function kindInfo(k: DestinationKind) {
  return KINDS.find((x) => x.kind === k)!;
}

export function destinationsView(): HTMLElement {
  const s = state!;
  return h(
    'div',
    { class: 'page', 'data-scroll': 'dests' },
    h(
      'div',
      { class: 'page-inner' },
      h(
        'div',
        { class: 'section' },
        h('div', { class: 'row' }, h('h3', { class: 'grow' }, 'Destinations'), h('button', { class: 'primary', onclick: () => openEditor(null) }, 'Add destination')),
        ui.pageError ? h('div', { class: 'error-line' }, ui.pageError) : null,
        ui.editor && !ui.editor.input.id ? editor(ui.editor, s.accounts) : null,
        s.presets.length || ui.editor ? null : h('div', { class: 'panel muted' }, 'Set up where recordings go before a transfer: a folder or network drive, Box, a Google Shared Drive, or OneDrive and SharePoint.'),
        s.presets.map((p) => (ui.editor?.input.id === p.id ? editor(ui.editor, s.accounts) : presetRow(p)))
      ),
      h(
        'div',
        { class: 'section' },
        h('h3', null, 'Signed-in accounts'),
        h(
          'div',
          { class: 'panel', style: 'display:grid;gap:10px' },
          s.accounts.length ? s.accounts.map(accountRow) : h('div', { class: 'muted' }, 'None yet. Sign in when you add a cloud destination.'),
          h(
            'div',
            { class: 'row' },
            (['box', 'gdrive', 'onedrive'] as CloudKind[]).map((k) => h('button', { onclick: () => void signIn(k) }, `Sign in to ${SERVICE[k]}`)),
            h('button', { title: 'Outlook.com or a personal OneDrive', onclick: () => void signIn('onedrive', true) }, 'Personal Microsoft account')
          )
        )
      )
    )
  );
}

function accountLabel(a: AccountView): string {
  return a.personal ? `${a.label} (personal)` : a.label;
}

function accountRow(a: AccountView): HTMLElement {
  return h('div', { class: 'row' }, h('span', { class: 'kind-icon' }, kindInfo(a.kind).icon), h('span', { class: 'grow' }, accountLabel(a), h('span', { class: 'muted' }, ` · ${SERVICE[a.kind]}`)), h('button', { onclick: () => void call('signOut', a.key) }, 'Sign out'));
}

async function signIn(kind: CloudKind, personal = false): Promise<AccountView | null> {
  try {
    return await call('signIn', kind, personal ? { personal: true } : undefined);
  } catch (e) {
    if (ui.editor) ui.editor.error = message(e);
    else ui.pageError = message(e);
    rerender();
    return null;
  }
}

function summary(p: PresetView): string {
  const m = p.modifications;
  const bits = [
    m.split ? `splits at ${Math.round((p.partBytes ?? (p.capBytes ?? 0) * 0.95) / 1e9)} GB` : 'no splitting',
    `folders ${m.folderTemplate || '(none)'}`,
    m.renameTemplate ? `renamed ${m.renameTemplate}` : 'recorder names kept',
    [m.sidecars.sha256 ? 'SHA-256' : '', m.sidecars.md5 ? 'MD5' : ''].filter(Boolean).join(' and ') + (m.sidecars.sha256 || m.sidecars.md5 ? ' sidecars' : 'no sidecars'),
    m.proxies ? 'proxies' : '',
    m.mhl && p.kind === 'folder' ? 'ASC MHL' : ''
  ].filter(Boolean);
  return bits.join(' · ');
}

function presetRow(p: PresetView): HTMLElement {
  return h(
    'div',
    { class: 'panel preset' },
    h('span', { class: 'kind-icon' }, kindInfo(p.kind).icon),
    h('div', { style: 'min-width:0' }, h('div', { style: 'font-weight:600' }, p.name), h('div', { class: 'small muted ellipsis' }, p.where), h('div', { class: 'small muted' }, summary(p)), p.problem ? h('div', { class: 'small error-line' }, p.problem) : null),
    h('div', { class: 'row' }, h('button', { onclick: () => openEditor(p) }, 'Edit'), h('button', { class: 'danger', onclick: () => void call('deletePreset', p.id) }, 'Delete'))
  );
}

function openEditor(p: PresetView | null): void {
  ui.editor = {
    input: p
      ? { id: p.id, name: p.name, kind: p.kind, modifications: structuredClone(p.modifications), partGB: p.partBytes ? p.partBytes / 1e9 : null }
      : { name: '', kind: 'folder', modifications: structuredClone(DEFAULT_MODIFICATIONS_VIEW), partGB: null },
    accountKey: (p?.config.accountKey as string | undefined) ?? null,
    trail: [],
    entries: null,
    loading: false,
    error: null
  };
  rerender();
}

async function load(ed: EditorState, ref: string | null): Promise<void> {
  if (!ed.accountKey) return;
  ed.loading = true;
  ed.error = null;
  rerender();
  try {
    ed.entries = await call('browse', ed.accountKey, ref);
  } catch (e) {
    ed.entries = [];
    ed.error = message(e);
  }
  ed.loading = false;
  rerender();
}

function editor(ed: EditorState, accounts: AccountView[]): HTMLElement {
  const inp = ed.input;
  const isNew = !inp.id;
  const cloud = inp.kind !== 'folder';
  const m = inp.modifications;
  const kindAccounts = accounts.filter((a) => a.kind === inp.kind);
  const here = ed.trail[ed.trail.length - 1];

  const setKind = (k: DestinationKind) => {
    inp.kind = k;
    inp.path = undefined;
    inp.ref = undefined;
    ed.trail = [];
    ed.entries = null;
    ed.accountKey = accounts.find((a) => a.kind === k)?.key ?? null;
    // Box needs parts of 100 GB or less, so splitting is switched on for it.
    m.split = k === 'box' || k === 'onedrive';
    inp.partGB = k === 'box' ? 100 : null;
    if (k !== 'folder' && k !== 'gdrive') void load(ed, null);
    rerender();
  };

  // Google: the app's drive.file sign-in only reaches folders chosen in Google's own picker, which opens in the browser.
  const pickGoogle = async () => {
    if (!ed.accountKey) return;
    ed.loading = true;
    ed.error = null;
    rerender();
    try {
      const f = await call('pickGoogleFolder', ed.accountKey);
      if (f) {
        inp.ref = f.ref;
        inp.accountKey = ed.accountKey;
        inp.where = f.name;
        if (!inp.name) inp.name = `Google: ${f.name}`;
      }
    } catch (e) {
      ed.error = message(e);
    }
    ed.loading = false;
    rerender();
  };
  const google = inp.kind === 'gdrive';
  // A new sign-in from the editor becomes the destination's account, and its folders are listed straight away.
  const picked = (a: AccountView) => {
    ed.accountKey = a.key;
    ed.trail = [];
    if (!google) void load(ed, null);
    rerender();
  };

  const location = !cloud
    ? h(
        'div',
        { class: 'row' },
        h('button', {
          onclick: async () => {
            const path = await window.dit.chooseFolder('Choose where recordings go');
            if (path) {
              inp.path = path;
              if (!inp.name) inp.name = path.split(/[\\/]/).filter(Boolean).pop() ?? '';
              rerender();
            }
          }
        }, 'Choose folder…'),
        h('span', { class: 'mono ellipsis grow' }, inp.path ?? (isNew ? 'None chosen' : 'Unchanged'))
      )
    : h(
        'div',
        { style: 'display:grid;gap:8px' },
        h(
          'div',
          { class: 'row' },
          kindAccounts.length
            ? h(
                'select',
                {
                  onchange: (e: Event) => {
                    ed.accountKey = (e.target as HTMLSelectElement).value;
                    ed.trail = [];
                    if (google) inp.ref = undefined;
                    else void load(ed, null);
                  }
                },
                kindAccounts.map((a) => h('option', { value: a.key, selected: a.key === ed.accountKey }, accountLabel(a)))
              )
            : h('span', { class: 'muted' }, `Not signed in to ${SERVICE[inp.kind as CloudKind]}.`),
          h(
            'button',
            {
              onclick: async () => {
                const a = await signIn(inp.kind as CloudKind);
                if (a) picked(a);
              }
            },
            kindAccounts.length ? 'Another account…' : 'Sign in…'
          ),
          inp.kind === 'onedrive'
            ? h(
                'button',
                {
                  title: 'Outlook.com or a personal OneDrive',
                  onclick: async () => {
                    const a = await signIn('onedrive', true);
                    if (a) picked(a);
                  }
                },
                'Personal account…'
              )
            : null,

          !google && !isNew && !ed.entries && ed.accountKey ? h('button', { onclick: () => void load(ed, null) }, 'Change folder…') : null
        ),
        google && ed.accountKey
          ? h(
              'div',
              { class: 'row' },
              h('button', { class: inp.ref ? '' : 'primary', disabled: ed.loading, onclick: () => void pickGoogle() }, ed.loading ? 'Waiting for the browser…' : inp.ref || !isNew ? 'Choose another folder…' : 'Choose folder in Google…'),
              h('span', { class: 'muted small' }, inp.ref ? inp.where : isNew ? "Opens Google's folder picker in your browser." : 'Unchanged')
            )
          : null,
        !google && ed.accountKey && ed.entries
          ? h(
              'div',
              { class: 'browser', 'data-scroll': 'browser' },
              h(
                'div',
                { class: 'crumbs' },
                h('button', { class: 'link', onclick: () => ((ed.trail = []), void load(ed, null)) }, SERVICE[inp.kind as CloudKind]),
                ed.trail.map((t, i) => [h('span', { class: 'muted' }, '›'), h('button', { class: 'link', onclick: () => ((ed.trail = ed.trail.slice(0, i + 1)), void load(ed, t.ref)) }, t.name)])
              ),
              ed.loading ? h('div', { class: 'entry muted' }, 'Loading…') : ed.entries.length ? ed.entries.map((en) => h('div', { class: 'entry', onclick: () => (ed.trail.push({ ref: en.ref, name: en.name, selectable: en.selectable }), void load(ed, en.ref)) }, h('span', null, en.kind === 'site' ? '🌐' : en.kind === 'folder' ? '📁' : '🗄'), en.name)) : h('div', { class: 'entry muted' }, 'No folders here.')
            )
          : null,
        !google && here?.selectable
          ? h(
              'div',
              { class: 'row' },
              h(
                'button',
                {
                  class: inp.ref === here.ref ? '' : 'primary',
                  onclick: () => {
                    inp.ref = here.ref!;
                    inp.accountKey = ed.accountKey!;
                    inp.where = ed.trail.map((t) => t.name).join(' / ');
                    if (!inp.name) inp.name = `${SERVICE[inp.kind as CloudKind]}: ${here.name}`;
                    rerender();
                  }
                },
                inp.ref === here.ref ? 'Chosen' : `Send to “${here.name}”`
              ),
              inp.ref ? h('span', { class: 'muted small' }, inp.where) : null
            )
          : null
      );

  const save = async () => {
    try {
      await call('savePreset', inp);
      ui.editor = null;
    } catch (e) {
      ed.error = message(e);
    }
    rerender();
  };

  return h(
    'div',
    { class: 'panel' },
    h(
      'div',
      { class: 'form' },
      h('label', null, 'Kind'),
      isNew
        ? h('select', { onchange: (e: Event) => setKind((e.target as HTMLSelectElement).value as DestinationKind) }, KINDS.map((k) => h('option', { value: k.kind, selected: k.kind === inp.kind }, k.name)))
        : h('span', null, kindInfo(inp.kind).name),
      h('label', null, 'Where'),
      location,
      h('label', null, 'Name'),
      h('input', { type: 'text', value: inp.name, 'data-key': 'ed-name', placeholder: 'e.g. Client Box', oninput: (e: Event) => (inp.name = (e.target as HTMLInputElement).value) }),
      h('label', null, 'Split large files'),
      h(
        'div',
        { class: 'row' },
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: m.split, onchange: (e: Event) => ((m.split = (e.target as HTMLInputElement).checked), rerender()) }), 'Into playable parts of'),
        h('input', {
          type: 'number',
          min: 1,
          step: 1,
          style: 'width:80px',
          disabled: !m.split,
          value: inp.partGB ?? '',
          placeholder: 'auto',
          'data-key': 'ed-part',
          oninput: (e: Event) => {
            const v = (e.target as HTMLInputElement).valueAsNumber;
            inp.partGB = Number.isFinite(v) && v > 0 ? v : null;
          }
        }),
        h('span', { class: 'muted' }, 'GB'),
        inp.kind === 'box' ? h('span', { class: 'small muted' }, 'Box: split at 100 GB for safety') : null
      ),
      h('label', null, 'Folders'),
      h('div', null, h('input', { type: 'text', style: 'width:100%', value: m.folderTemplate, 'data-key': 'ed-folder', oninput: (e: Event) => (m.folderTemplate = (e.target as HTMLInputElement).value) }), h('div', { class: 'small muted' }, 'Made under the destination. {show} {date} {drive}, with / between levels. Blank puts files at the top.')),
      h('label', null, 'Rename files'),
      h(
        'div',
        null,
        h('input', { type: 'text', style: 'width:100%', value: m.renameTemplate ?? '', placeholder: "Keep the recorder's names", 'data-key': 'ed-rename', oninput: (e: Event) => (m.renameTemplate = (e.target as HTMLInputElement).value.trim() || null) }),
        h('div', { class: 'small muted' }, 'For example {show}_{date}_{clip}. Tokens: {show} {date} {drive} {clip} {n}.')
      ),
      h('label', null, 'Checksum files'),
      h(
        'div',
        { class: 'row' },
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: m.sidecars.sha256, onchange: (e: Event) => (m.sidecars.sha256 = (e.target as HTMLInputElement).checked) }), 'SHA-256 beside each file'),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: m.sidecars.md5, onchange: (e: Event) => (m.sidecars.md5 = (e.target as HTMLInputElement).checked) }), 'MD5 too')
      ),
      h('label', null, 'Proxies'),
      h(
        'div',
        null,
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!m.proxies, 'data-key': 'ed-proxies', onchange: (e: Event) => (m.proxies = (e.target as HTMLInputElement).checked) }), 'Also send a small H.264 copy of each recording'),
        h('div', { class: 'small muted' }, 'In a Proxies folder beside it, with the same timecode and audio, for editing on a laptop.')
      ),
      inp.kind === 'folder' ? h('label', null, 'ASC MHL') : null,
      inp.kind === 'folder'
        ? h(
            'div',
            null,
            h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!m.mhl, 'data-key': 'ed-mhl', onchange: (e: Event) => (m.mhl = (e.target as HTMLInputElement).checked) }), 'Keep an ASC MHL history in each delivery folder'),
            h('div', { class: 'small muted' }, 'For post houses and DIT tools that check media with ASC MHL.')
          )
        : null,
      ed.error ? h('div', { class: 'full error-line' }, ed.error) : null,
      h('div', { class: 'full row', style: 'justify-content:flex-end' }, h('button', { onclick: () => ((ui.editor = null), rerender()) }, 'Cancel'), h('button', { class: 'primary', onclick: save }, isNew ? 'Add destination' : 'Save'))
    )
  );
}
