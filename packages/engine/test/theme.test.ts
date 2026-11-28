import { describe, expect, it } from 'vitest';
import { LIGHT_PALETTE, ThemeError, contrast, normalizeHex, parseTheme, reportBranding } from '../src/index.js';

// A 1x1 PNG, the smallest real image the logo check accepts.
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SVG = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>').toString('base64')}`;

describe('parseTheme', () => {
  it('reads an rcs-theme/2 file with both versions', () => {
    const t = parseTheme({
      format: 'rcs-theme/2',
      name: '  Acme   Live ',
      title: 'Acme Live Events',
      logo: PNG,
      dark: { colors: { accent: '#ff9900', bg: '#111' } },
      light: { colors: { accent: '#0055AA' }, logo: SVG }
    });
    expect(t.name).toBe('Acme Live');
    expect(t.title).toBe('Acme Live Events');
    expect(t.dark?.colors).toEqual({ accent: '#FF9900', bg: '#111111' });
    expect(t.dark?.logo).toBe(PNG);
    expect(t.light?.logo).toBe(SVG);
  });

  it('reads the older rcs-theme/1 file', () => {
    const t = parseTheme({ name: 'Old', title: 'Old Co', base: 'light', colors: { accent: '#123456' }, logo: PNG });
    expect(t.light?.colors.accent).toBe('#123456');
    expect(t.light?.logo).toBe(PNG);
    expect(t.dark).toBeNull();
  });

  it('lists every problem in a bad file', () => {
    let err: unknown;
    try {
      parseTheme({ format: 'rcs-theme/9', light: { colors: { accent: 'orange' }, logo: 'data:image/png;base64,AAAA' } });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ThemeError);
    const errors = (err as ThemeError).errors;
    expect(errors.some((e) => e.startsWith('format'))).toBe(true);
    expect(errors).toContain('light.colors.accent: must be #RRGGBB');
    expect(errors.some((e) => e.startsWith('light.logo: the data is not a PNG'))).toBe(true);
  });

  it('refuses a logo over the size limit and a theme with no versions', () => {
    const big = `data:image/png;base64,${Buffer.alloc(300 * 1024, 1).toString('base64')}`;
    expect(() => parseTheme({ format: 'rcs-theme/2', light: { logo: big } })).toThrow(/at most 256 KB/);
    expect(() => parseTheme({ format: 'rcs-theme/2', name: 'Empty' })).toThrow(/needs a "dark" or a "light"/);
    expect(() => parseTheme([1, 2])).toThrow(ThemeError);
  });

  it('normalises hex colours', () => {
    expect(normalizeHex(' #abc ')).toBe('#AABBCC');
    expect(normalizeHex('#a1b2c3')).toBe('#A1B2C3');
    expect(normalizeHex('red')).toBeNull();
  });
});

describe('reportBranding', () => {
  it('uses the plain light palette with no theme', () => {
    expect(reportBranding(null)).toEqual({ title: '', logo: null, colors: LIGHT_PALETTE });
  });

  it('uses the light version over the light palette', () => {
    const b = reportBranding(parseTheme({ format: 'rcs-theme/2', title: 'T', dark: { colors: { accent: '#FFFF00' } }, light: { colors: { accent: '#0055AA' }, logo: PNG } }));
    expect(b.colors.accent).toBe('#0055AA');
    expect(b.colors.text).toBe(LIGHT_PALETTE.text);
    expect(b.logo).toBe(PNG);
  });

  it('darkens a dark-only theme accent until it reads on white', () => {
    const b = reportBranding(parseTheme({ format: 'rcs-theme/2', title: 'Night', dark: { colors: { accent: '#FFE066', bg: '#000000' }, logo: PNG } }));
    expect(b.colors.bg).toBe(LIGHT_PALETTE.bg);
    expect(b.logo).toBe(PNG);
    expect(contrast(b.colors.accent, '#FFFFFF')).toBeGreaterThanOrEqual(3);
    expect(b.colors.accent).not.toBe('#FFE066');
  });
});
