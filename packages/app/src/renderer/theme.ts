// The imported theme, applied to the window: its colours replace the app's own through the CSS variables every
// style uses, and its logo goes in the top bar. A theme with both versions follows the system's light or dark
// setting; a theme with one is used in both.

import type { WindowPalette, WindowTheme } from '@dit/engine';

const VARS: [keyof WindowPalette, string][] = [
  ['bg', '--bg'],
  ['surface', '--surface'],
  ['surface2', '--surface-2'],
  ['border', '--border'],
  ['text', '--text'],
  ['muted', '--muted'],
  ['accent', '--accent'],
  ['accentInk', '--accent-ink'],
  ['ok', '--ok'],
  ['warn', '--warn'],
  ['error', '--error'],
  ['sel', '--sel']
];

// The core checks every colour when the theme is imported; this keeps anything else out of the style sheet anyway.
const SAFE = /^(#[0-9A-Fa-f]{6}|rgba\(\d{1,3}, \d{1,3}, \d{1,3}, (0|1|0?\.\d+)\))$/;

function block(p: WindowPalette, scheme: 'light' | 'dark'): string {
  const lines = VARS.filter(([k]) => SAFE.test(p[k])).map(([k, v]) => `${v}: ${p[k]};`);
  return `:root { ${lines.join(' ')} color-scheme: ${scheme}; }`;
}

/** The CSS for a theme, or an empty string for the app's own look. */
export function themeCss(t: WindowTheme | null): string {
  if (!t || (!t.dark && !t.light)) return '';
  if (t.dark && t.light) return `${block(t.dark.palette, 'dark')}\n@media (prefers-color-scheme: light) { ${block(t.light.palette, 'light')} }`;
  return t.dark ? block(t.dark.palette, 'dark') : block(t.light!.palette, 'light');
}

let applied = '';

/** Puts the theme's CSS in the page, replacing the last one. Cheap to call on every render. */
export function applyTheme(t: WindowTheme | null): void {
  const css = themeCss(t);
  if (css === applied) return;
  applied = css;
  let el = document.getElementById('theme') as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement('style');
    el.id = 'theme';
    document.head.append(el);
  }
  el.textContent = css;
}

/** The logo for each mode, falling back to the other version's. */
export function themeLogos(t: WindowTheme | null): { dark: string | null; light: string | null } {
  if (!t) return { dark: null, light: null };
  const dark = t.dark?.logo ?? null;
  const light = t.light?.logo ?? null;
  // With one version the window uses it in both modes, so its logo goes with it.
  if (!t.light) return { dark, light: dark };
  if (!t.dark) return { dark: light, light };
  return { dark, light };
}
