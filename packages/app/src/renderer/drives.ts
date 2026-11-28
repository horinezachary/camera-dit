// The drives page: connected drives on the left, the chosen drive's recordings as cards, and the send bar.

import type { DriveView, PresetView, RecordingView } from '../shared/api.js';
import { bytes, duration, h, when } from './dom.js';
import { call, message, rerender, selection, state, ui } from './store.js';

const KIND_BADGE: Record<string, (r: RecordingView) => string | null> = {
  clip: () => null,
  spanned: (r) => `Spanned · ${r.files.filter((f) => f.role !== 'sidecar').length} files`,
  multicam: (r) => `Multicam · ${r.files.filter((f) => f.role === 'main' || f.role === 'angle').length} angles`,
  'dng-sequence': () => 'Image sequence'
};

export function drivesView(): HTMLElement {
  const s = state!;
  const drive = s.drives.find((d) => d.volume.id === ui.driveId) ?? null;
  return h('div', { class: 'split' }, sidebar(s.drives), drive ? driveMain(drive, s.presets) : noDrive());
}

function sidebar(drives: DriveView[]): HTMLElement {
  return h(
    'aside',
    { class: 'sidebar', 'data-scroll': 'drives' },
    h('h3', null, 'Drives'),
    drives.map((d) => {
      const status =
        d.state === 'scanning'
          ? h('span', { class: 'chip accent' }, d.progress ? `Reading ${d.progress.done}/${d.progress.total}` : 'Reading…')
          : d.state === 'error'
            ? h('span', { class: 'chip error' }, "Can't read")
            : h('span', { class: 'chip' }, `${d.recordings.length} recording${d.recordings.length === 1 ? '' : 's'}`);
      return h(
        'div',
        {
          class: `drive ${d.volume.id === ui.driveId ? 'on' : ''}`,
          onclick: () => {
            ui.driveId = d.volume.id;
            ui.plan = null;
            rerender();
          }
        },
        h('div', { class: 'name ellipsis' }, d.label || d.volume.name),
        h(
          'div',
          { class: 'row small muted', style: 'margin-top:3px' },
          h('span', { class: 'grow ellipsis' }, d.label ? d.volume.name : d.volume.manual ? 'Folder' : d.volume.fileSystem ?? ''),
          status
        ),
        d.reading ? h('div', { class: 'small', style: 'margin-top:4px;color:var(--warn)' }, 'In use: leave connected') : null
      );
    }),
    h(
      'div',
      { style: 'margin:12px 6px' },
      h(
        'button',
        {
          onclick: async () => {
            const path = await window.dit.chooseFolder('Add a folder of recordings');
            if (path) await call('addFolderAsDrive', path).catch((e) => alertLine(message(e)));
          }
        },
        'Add a folder…'
      ),
      h('p', { class: 'small muted' }, 'Sled drives show up here on their own. Add a folder for a card reader or a network share.')
    )
  );
}

function alertLine(msg: string): void {
  ui.planError = msg;
  rerender();
}

function noDrive(): HTMLElement {
  return h('div', { class: 'empty' }, h('div', null, h('h2', null, 'No drives connected'), h('div', null, 'Slide a drive into a sled. Its recordings will appear here.')));
}

function driveMain(d: DriveView, presets: PresetView[]): HTMLElement {
  const sel = selection(d.volume.id);
  for (const id of [...sel]) if (!d.recordings.some((r) => r.id === id)) sel.delete(id);
  const q = ui.filter.trim().toLowerCase();
  const shown = q ? d.recordings.filter((r) => `${r.title} ${r.typeLabel}`.toLowerCase().includes(q)) : d.recordings;
  const chosen = d.recordings.filter((r) => sel.has(r.id));
  const allShown = shown.length > 0 && shown.every((r) => sel.has(r.id));

  const head = h(
    'div',
    { class: 'drivehead' },
    h('input', {
      type: 'text',
      class: 'label',
      value: d.label ?? '',
      placeholder: `Label this drive, e.g. Deck 2`,
      'data-key': `label-${d.volume.id}`,
      title: 'The label goes into folder names and the report',
      onchange: (e: Event) => void call('setDriveLabel', d.volume.id, (e.target as HTMLInputElement).value)
    }),
    h(
      'div',
      { class: 'grow small muted ellipsis' },
      [d.volume.name, d.volume.totalBytes ? `${bytes(d.volume.totalBytes)}` : null, d.volume.freeBytes !== null && d.volume.freeBytes !== undefined ? `${bytes(d.volume.freeBytes)} free` : null, d.volume.mountPoint]
        .filter(Boolean)
        .join(' · ')
    ),
    h('button', { onclick: () => void call('rescan', d.volume.id), disabled: d.state === 'scanning' }, 'Read again'),
    d.volume.manual ? h('button', { onclick: () => void call('removeFolderDrive', d.volume.id) }, 'Remove') : null
  );

  const toolbar = h(
    'div',
    { class: 'toolbar' },
    h(
      'label',
      { class: 'check' },
      h('input', {
        type: 'checkbox',
        checked: allShown,
        disabled: !shown.length,
        onchange: () => {
          for (const r of shown) allShown ? sel.delete(r.id) : sel.add(r.id);
          ui.plan = null;
          rerender();
        }
      }),
      'Select all'
    ),
    h('span', { class: 'muted' }, chosen.length ? `${chosen.length} selected · ${bytes(chosen.reduce((n, r) => n + r.size, 0))}` : `${d.recordings.length} recordings · ${bytes(d.recordings.reduce((n, r) => n + r.size, 0))}`),
    h('span', { class: 'grow' }),
    h('input', {
      type: 'search',
      placeholder: 'Filter',
      value: ui.filter,
      'data-key': 'filter',
      oninput: (e: Event) => {
        ui.filter = (e.target as HTMLInputElement).value;
        rerender();
      }
    })
  );

  const body =
    d.state === 'error'
      ? h('div', { class: 'empty' }, h('div', null, h('h2', null, "This drive couldn't be read"), h('div', null, d.error ?? '')))
      : d.recordings.length === 0
        ? h('div', { class: 'empty' }, h('div', null, h('h2', null, d.state === 'scanning' ? 'Reading the drive…' : 'No recordings found'), d.state === 'scanning' ? null : h('div', null, 'Looked for MOV, MP4 and MXF files and image sequences.')))
        : h('div', { class: 'grid' }, shown.map((r) => card(r, sel)));

  return h('div', { class: 'main' }, head, toolbar, h('div', { class: 'scroll', 'data-scroll': `cards-${d.volume.id}` }, body), chosen.length ? sendBar(d, chosen, presets) : null);
}

function card(r: RecordingView, sel: Set<string>): HTMLElement {
  const on = sel.has(r.id);
  const badge = KIND_BADGE[r.kind]?.(r);
  const img = r.thumbUrls[0] ? h('img', { src: r.thumbUrls[0], alt: '', draggable: 'false' }) : h('span', null, r.unverifiedContainer ? 'Unreadable container' : 'No preview');
  const el = h(
    'div',
    {
      class: `card ${on ? 'on' : ''}`,
      title: r.files.map((f) => f.relPath).join('\n'),
      onclick: () => {
        on ? sel.delete(r.id) : sel.add(r.id);
        ui.plan = null;
        rerender();
      }
    },
    h(
      'div',
      { class: 'thumb' },
      img,
      h('div', { class: 'tl' }, badge ? h('span', { class: 'chip' }, badge) : null, r.unverifiedContainer ? h('span', { class: 'chip' }, 'Bytes only') : null),
      h('div', { class: 'tr' }, h('div', { class: 'tick' }, '✓')),
      r.duration ? h('div', { class: 'br' }, duration(r.duration)) : null
    ),
    h(
      'div',
      { class: 'info' },
      h('div', { class: 'title ellipsis' }, r.title),
      h('div', { class: 'meta ellipsis' }, r.typeLabel || 'Unknown format'),
      h('div', { class: 'meta' }, `${bytes(r.size)} · ${when(r.date)}${r.dateSource === 'file' ? ' (file date)' : ''}`),
      r.delivered.length ? h('div', { class: 'sent' }, [...new Set(r.delivered.map((x) => x.destinationName))].map((n) => h('span', { class: 'chip ok' }, `Sent to ${n}`))) : null
    )
  );
  // Hovering across a card scrubs through its preview frames.
  if (r.thumbUrls.length > 1 && img instanceof HTMLImageElement) {
    const thumb = el.querySelector('.thumb') as HTMLElement;
    thumb.addEventListener('mousemove', (e) => {
      const rect = thumb.getBoundingClientRect();
      const i = Math.min(r.thumbUrls.length - 1, Math.floor(((e.clientX - rect.left) / rect.width) * r.thumbUrls.length));
      img.src = r.thumbUrls[i];
    });
    thumb.addEventListener('mouseleave', () => (img.src = r.thumbUrls[0]));
  }
  return el;
}

function sendBar(d: DriveView, chosen: RecordingView[], presets: PresetView[]): HTMLElement {
  for (const id of [...ui.destIds]) if (!presets.some((p) => p.id === id)) ui.destIds.delete(id);
  const req = () => ({ volumeId: d.volume.id, recordingIds: chosen.map((r) => r.id), destinationIds: [...ui.destIds], show: ui.show });
  const review = async () => {
    ui.busy = true;
    ui.planError = null;
    rerender();
    try {
      ui.plan = await call('plan', req());
    } catch (e) {
      ui.plan = null;
      ui.planError = message(e);
    }
    ui.busy = false;
    rerender();
  };
  const start = async () => {
    ui.busy = true;
    rerender();
    try {
      await call('start', req());
      selection(d.volume.id).clear();
      ui.plan = null;
      ui.tab = 'queue';
    } catch (e) {
      ui.planError = message(e);
    }
    ui.busy = false;
    rerender();
  };

  const plan = ui.plan;
  return h(
    'div',
    { class: 'sendbar' },
    h(
      'div',
      { class: 'row' },
      h('b', null, 'Send to'),
      presets.length
        ? h(
            'div',
            { class: 'dests grow' },
            presets.map((p) => {
              const on = ui.destIds.has(p.id);
              return h(
                'label',
                { class: `dest-toggle ${on ? 'on' : ''} ${p.problem ? 'off' : ''}`, title: p.problem ?? p.where },
                h('input', {
                  type: 'checkbox',
                  checked: on,
                  disabled: !!p.problem,
                  onchange: () => {
                    on ? ui.destIds.delete(p.id) : ui.destIds.add(p.id);
                    ui.plan = null;
                    rerender();
                  }
                }),
                p.name,
                p.modifications.split ? h('span', { class: 'chip' }, `splits at ${Math.round((p.partBytes ?? (p.capBytes ?? 0) * 0.95) / 1e9)} GB`) : null
              );
            })
          )
        : h('span', { class: 'grow muted' }, 'No destinations yet. ', h('button', { class: 'link', onclick: () => ((ui.tab = 'destinations'), rerender()) }, 'Set one up')),
      h('input', {
        type: 'text',
        placeholder: 'Show name',
        value: ui.show,
        'data-key': 'show',
        style: 'width:200px',
        oninput: (e: Event) => {
          ui.show = (e.target as HTMLInputElement).value;
          ui.plan = null;
        }
      }),
      h('button', { class: plan ? '' : 'primary', disabled: !ui.destIds.size || ui.busy, onclick: review }, 'Review')
    ),
    ui.planError ? h('div', { class: 'error-line' }, ui.planError) : null,
    plan ? planPanel(plan, start) : null
  );
}

function planPanel(plan: NonNullable<typeof ui.plan>, start: () => void): HTMLElement {
  const s = plan.summary;
  return h(
    'div',
    { class: 'plan' },
    h('div', { class: 'row' }, h('b', { class: 'grow' }, `${s.files} file${s.files === 1 ? '' : 's'}, ${bytes(s.totalBytes)}`), h('button', { onclick: () => ((ui.plan = null), rerender()) }, 'Change'), h('button', { class: 'primary', disabled: ui.busy, onclick: start }, 'Start transfer')),
    s.splits.length ? h('div', null, 'Split into playable parts:', h('ul', null, s.splits.map((x) => h('li', null, `${x.title} for ${x.destination}: ${x.parts} parts`)))) : null,
    s.problems.length ? h('div', { class: 'problem' }, h('ul', null, s.problems.map((x) => h('li', null, `${x.title} to ${x.destination}: ${x.message}`)))) : null,
    plan.warnings.length ? h('div', { class: 'warning' }, h('ul', null, plan.warnings.map((w) => h('li', null, w)))) : null,
    !s.splits.length && !s.problems.length && !plan.warnings.length ? h('div', { class: 'muted' }, 'Everything goes as it is. Every file is checked by hash before it counts as sent.') : null
  );
}
