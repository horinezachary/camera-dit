// Branding for transfer reports, from the same theme file the Rack Control Surface app exports. Both formats load:
// rcs-theme/2 ({ name, title, logo?, dark?: { colors, logo? }, light?: { colors, logo? } }) and the older
// rcs-theme/1 ({ name, title, base, colors, logo }). The checks match the RCS app's, so a file that loads there
// loads here.
//
// Reports print on white, so the light version is used when the theme has one. A dark-only theme gives its logo
// and accent over the standard light colours.

export const THEME_FORMAT = 'rcs-theme/2';
export const THEME_FORMAT_V1 = 'rcs-theme/1';
export const THEME_KEYS = ['bg', 'surface', 'border', 'text', 'muted', 'accent', 'ok', 'warn', 'error'] as const;
export type ThemeKey = (typeof THEME_KEYS)[number];
export type ThemeColors = Partial<Record<ThemeKey, string>>;

export const LOGO_MAX_BYTES = 256 * 1024;
const THEME_NAME_MAX = 40;
const THEME_TITLE_MAX = 40;
const LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'];

export interface ThemeVariant {
  colors: ThemeColors;
  logo: string | null;
}

export interface CustomTheme {
  name: string;
  title: string;
  dark: ThemeVariant | null;
  light: ThemeVariant | null;
}

/** The RCS app's built-in light palette, which a report starts from. */
export const LIGHT_PALETTE: Record<ThemeKey, string> = {
  bg: '#F7F8FA',
  surface: '#FFFFFF',
  border: '#D3D8DF',
  text: '#16191E',
  muted: '#5F6975',
  accent: '#B86E00',
  ok: '#17834D',
  warn: '#A86300',
  error: '#CF3439'
};

export class ThemeError extends Error {
  constructor(readonly errors: string[]) {
    super(errors.join('; '));
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function parseTheme(input: unknown): CustomTheme {
  const errors: string[] = [];
  if (!isObject(input)) throw new ThemeError(['not a theme: expected a JSON object']);
  const t = input;
  const v1 = t.format === THEME_FORMAT_V1 || (t.format === undefined && t.dark === undefined && t.light === undefined && (t.base !== undefined || t.colors !== undefined));
  if (t.format !== undefined && t.format !== THEME_FORMAT && t.format !== THEME_FORMAT_V1) errors.push(`format: expected "${THEME_FORMAT}"`);

  const name = typeof t.name === 'string' ? t.name.replace(/\s+/g, ' ').trim() : '';
  if (t.name !== undefined && typeof t.name !== 'string') errors.push('name: text');
  if ([...name].length > THEME_NAME_MAX) errors.push(`name: at most ${THEME_NAME_MAX} characters`);
  const title = typeof t.title === 'string' ? t.title.replace(/\s+/g, ' ').trim() : '';
  if (t.title !== undefined && t.title !== null && typeof t.title !== 'string') errors.push('title: text');
  if ([...title].length > THEME_TITLE_MAX) errors.push(`title: at most ${THEME_TITLE_MAX} characters`);

  const sharedLogo = parseLogo(t.logo, 'logo', errors);
  const out: CustomTheme = { name: name || 'Custom', title, dark: null, light: null };
  if (v1) {
    const base = t.base ?? 'dark';
    if (base !== 'dark' && base !== 'light') errors.push('base: "dark" or "light"');
    else out[base] = { colors: parseColors(t.colors, 'colors', errors), logo: sharedLogo };
  } else {
    for (const mode of ['dark', 'light'] as const) {
      const v = t[mode];
      if (v === undefined || v === null) continue;
      if (!isObject(v)) {
        errors.push(`${mode}: an object with colors and logo`);
        continue;
      }
      out[mode] = { colors: parseColors(v.colors, `${mode}.colors`, errors), logo: parseLogo(v.logo, `${mode}.logo`, errors) ?? sharedLogo };
    }
    if (!out.dark && !out.light && !errors.length) errors.push('the theme needs a "dark" or a "light" version, or both');
  }
  if (errors.length) throw new ThemeError(errors);
  return out;
}

function parseColors(input: unknown, where: string, errors: string[]): ThemeColors {
  const colors: ThemeColors = {};
  if (input === undefined || input === null) return colors;
  if (!isObject(input)) {
    errors.push(`${where}: an object of #RRGGBB values`);
    return colors;
  }
  for (const [k, v] of Object.entries(input)) {
    if (!(THEME_KEYS as readonly string[]).includes(k)) continue;
    if (v === null || v === '') continue;
    const hex = typeof v === 'string' ? normalizeHex(v) : null;
    if (!hex) errors.push(`${where}.${k}: must be #RRGGBB`);
    else colors[k as ThemeKey] = hex;
  }
  return colors;
}

function parseLogo(input: unknown, where: string, errors: string[]): string | null {
  if (input === undefined || input === null || input === '') return null;
  const problem = typeof input === 'string' ? checkLogo(input) : 'a data: URL';
  if (problem) {
    errors.push(`${where}: ${problem}`);
    return null;
  }
  return input as string;
}

export function logoBytes(logo: string): { type: string; data: Buffer } | null {
  const m = /^data:([a-z+/]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(logo);
  if (!m || !LOGO_TYPES.includes(m[1])) return null;
  return { type: m[1], data: Buffer.from(m[2], 'base64') };
}

function checkLogo(logo: string): string | null {
  const img = logoBytes(logo);
  if (!img) return 'a base64 data: URL of a PNG, JPEG, WebP or SVG image';
  if (img.data.length > LOGO_MAX_BYTES) return `at most ${LOGO_MAX_BYTES / 1024} KB`;
  const d = img.data;
  const ok =
    img.type === 'image/png'
      ? d.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      : img.type === 'image/jpeg'
        ? d[0] === 0xff && d[1] === 0xd8 && d[2] === 0xff
        : img.type === 'image/webp'
          ? d.subarray(0, 4).toString('latin1') === 'RIFF' && d.subarray(8, 12).toString('latin1') === 'WEBP'
          : /<svg[\s>]/i.test(d.toString('utf8'));
  return ok ? null : `the data is not a ${img.type.slice(6).replace('+xml', '').toUpperCase()} image`;
}

export function normalizeHex(v: string): string | null {
  const s = v.trim();
  if (/^#[0-9A-Fa-f]{6}$/.test(s)) return s.toUpperCase();
  if (/^#[0-9A-Fa-f]{3}$/.test(s)) return ('#' + [...s.slice(1)].map((c) => c + c).join('')).toUpperCase();
  return null;
}

function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

export function mix(a: string, b: string, t: number): string {
  const [x, y] = [rgb(a), rgb(b)];
  return '#' + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('').toUpperCase();
}

export interface ReportBranding {
  title: string;
  logo: string | null;
  colors: Record<ThemeKey, string>;
}

/** What a report uses from a theme. With no theme: the plain light palette and no logo. */
export function reportBranding(theme: CustomTheme | null): ReportBranding {
  if (!theme) return { title: '', logo: null, colors: { ...LIGHT_PALETTE } };
  if (theme.light) return { title: theme.title, logo: theme.light.logo, colors: { ...LIGHT_PALETTE, ...theme.light.colors } };
  const dark = theme.dark!;
  const colors = { ...LIGHT_PALETTE };
  // A dark theme's accent is chosen to read on a dark page; darken it until it reads on white.
  let accent = dark.colors.accent ?? LIGHT_PALETTE.accent;
  for (let i = 0; i < 10 && contrast(accent, '#FFFFFF') < 3; i++) accent = mix(accent, '#000000', 0.15);
  colors.accent = accent;
  return { title: theme.title, logo: dark.logo, colors };
}

/** The app window's own dark palette, which a theme's dark colours are laid over. */
export const DARK_PALETTE: Record<ThemeKey, string> = {
  bg: '#111418',
  surface: '#181C22',
  border: '#2B323C',
  text: '#E7EAEE',
  muted: '#8D97A5',
  accent: '#F0A32A',
  ok: '#3CCF82',
  warn: '#F0B429',
  error: '#FF6B6B'
};

/** Every colour the window uses, filled in from a theme variant. */
export interface WindowPalette extends Record<ThemeKey, string> {
  /** A second surface for headers and hovered rows. */
  surface2: string;
  /** Text on an accent-coloured button. */
  accentInk: string;
  /** Background of a selected card: the accent, faint. */
  sel: string;
}

export interface WindowTheme {
  title: string;
  /** Each is null when the theme has no version for that mode; the window then uses the other one. */
  dark: { palette: WindowPalette; logo: string | null } | null;
  light: { palette: WindowPalette; logo: string | null } | null;
}

function windowPalette(colors: ThemeColors, base: Record<ThemeKey, string>, dark: boolean): WindowPalette {
  const c = { ...base, ...colors };
  const [r, g, b] = rgb(c.accent);
  return {
    ...c,
    surface2: mix(c.surface, c.border, dark ? 0.35 : 0.5),
    accentInk: contrast(c.accent, '#FFFFFF') >= contrast(c.accent, '#16191E') ? '#FFFFFF' : '#16191E',
    sel: `rgba(${r}, ${g}, ${b}, ${dark ? 0.16 : 0.12})`
  };
}

/** What the app window uses from a theme: both versions' colours and logos. Null with no theme. */
export function windowTheme(theme: CustomTheme | null): WindowTheme | null {
  if (!theme) return null;
  return {
    title: theme.title,
    dark: theme.dark ? { palette: windowPalette(theme.dark.colors, DARK_PALETTE, true), logo: theme.dark.logo } : null,
    light: theme.light ? { palette: windowPalette(theme.light.colors, LIGHT_PALETTE, false), logo: theme.light.logo } : null
  };
}

/**
 * The theme as an rcs-theme/2 file, to keep, edit elsewhere or load in the Rack Control Surface app. Written the
 * way that app writes its own, so the file goes both ways: a logo both versions share is written once.
 */
export function themeFile(theme: CustomTheme): Record<string, unknown> {
  const shared = theme.dark && theme.light && theme.dark.logo && theme.dark.logo === theme.light.logo ? theme.dark.logo : null;
  const version = (v: ThemeVariant) => ({ colors: v.colors, ...(shared ? {} : { logo: v.logo }) });
  return {
    format: THEME_FORMAT,
    name: theme.name,
    title: theme.title,
    ...(shared ? { logo: shared } : {}),
    ...(theme.dark ? { dark: version(theme.dark) } : {}),
    ...(theme.light ? { light: version(theme.light) } : {})
  };
}

/** A file name for the theme: "Acme Live.rcs-theme.json", the name the RCS app gives its downloads. */
export function themeFileName(theme: CustomTheme): string {
  return `${theme.name.replace(/[^\w .-]+/g, '').trim() || 'theme'}.rcs-theme.json`;
}
