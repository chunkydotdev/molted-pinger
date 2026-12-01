// The theme of the public status page: named colours and fonts under `public.theme`, local
// font files, and the owner's own stylesheet in `public.customCss`.
//
// Everything here is checked when the config is loaded, and what comes out is one string of
// CSS and the bytes of the font files. No path of any file is kept. The state colours
// (operational, degraded, outage, no data) are not part of the theme, because they carry
// meaning, and a background that hides one of them is refused.
import { createHash } from 'node:crypto';
import { AssetError, readAsset } from './assets.ts';

/** A static weight of a text face is 20 to 150 KB as WOFF2. 300 KB leaves room, and the file is held in memory and sent to every first visitor. */
export const FONT_MAX_BYTES = 300 * 1024;
/** The page's own styles are about 6 KB. The stylesheet is sent inside every copy of the page, so it stays small. */
export const CSS_MAX_BYTES = 100 * 1024;

export interface FontFile {
  /** The one path the public listener serves it at: `/font-<16 hex of its sha256>.woff2`. */
  path: string;
  body: Buffer;
}

export type FontName = 'default' | 'system' | 'serif' | 'mono';

export interface ThemeConfig {
  /** Hex colours, lowercase, or null for the built-in look. */
  background: string | null;
  text: string | null;
  muted: string | null;
  card: string | null;
  border: string | null;
  /** The light behind the headline: a colour, `false` for none, null for the built-in lilac. */
  glow: string | false | null;
  font: FontName;
  fontFile: FontFile | null;
  headingFontFile: FontFile | null;
}

/** What a problem is about and what is wrong, for an error that names the field. */
export class ThemeError extends Error {
  field: string;
  constructor(field: string, problem: string) {
    super(problem);
    this.field = field;
  }
}

/** The paths a font can have. The listener checks against this. */
export const FONT_PATH = /^\/font-[0-9a-f]{16}\.woff2$/;

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const COLOUR_FIELDS = ['background', 'text', 'muted', 'card', 'border'] as const;
const FONT_NAMES: FontName[] = ['default', 'system', 'serif', 'mono'];
const THEME_KEYS = [...COLOUR_FIELDS, 'glow', 'font', 'fontFile', 'headingFontFile'];

// What the built-in page uses. The theme is judged against these where it sets nothing itself.
const DEFAULT_BACKGROUND = '#ffffff';
const DEFAULT_TEXT = '#0a0a0a';
const DEFAULT_MUTED = '#737373';
/** The state colours. Fixed: an owner chooses a brand, not what "outage" looks like. */
const STATE_COLOURS: Array<[string, string]> = [['operational', '#1f8a4c'], ['degraded', '#b7791f'], ['outage', '#c8321f']];
const TEXT_CONTRAST = 4.5;
const STATE_CONTRAST = 3;

interface Rgba { r: number; g: number; b: number; a: number }

function rgbaOf(hex: string): Rgba {
  let h = hex.slice(1);
  if (h.length === 3) h = [...h].map((c) => c + c).join('');
  const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
  return { r: n(0), g: n(2), b: n(4), a: h.length === 8 ? n(6) / 255 : 1 };
}

/** `top` as it looks when drawn over an opaque `under`. */
function over(top: Rgba, under: Rgba): Rgba {
  const mix = (t: number, u: number) => Math.round(t * top.a + u * (1 - top.a));
  return { r: mix(top.r, under.r), g: mix(top.g, under.g), b: mix(top.b, under.b), a: 1 };
}

function luminance(c: Rgba): number {
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
}

function ratio(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** The WCAG contrast ratio of two opaque hex colours, 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  return ratio(rgbaOf(a), rgbaOf(b));
}

const hexOf = (c: Rgba) => `#${[c.r, c.g, c.b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;

/** "4.48". Never rounded up onto the line it failed to reach. */
function ratioText(value: number, needed: number): string {
  const rounded = Math.round(value * 100) / 100;
  return String(rounded >= needed ? Math.floor(value * 1000) / 1000 : rounded);
}

/**
 * The contrast rule. Text and secondary text need 4.5 to 1 against the background and against
 * the cards. The three state colours need 3 to 1 against the cards and the background, where
 * the dots and the bars are drawn. Checked only when the theme sets one of the four colours
 * that bear on it, so the built-in page is never judged.
 */
function checkContrast(t: ThemeConfig): void {
  if (t.background === null && t.card === null && t.text === null && t.muted === null) return;
  const background = rgbaOf(t.background ?? DEFAULT_BACKGROUND);
  const surfaces: Array<[string, Rgba]> = [['background', background]];
  if (t.card !== null) surfaces.push(['cards', over(rgbaOf(t.card), background)]);
  const texts: Array<[string, string, string | null]> = [['text colour', 'text', t.text ?? null], ['secondary text colour', 'muted', t.muted ?? null]];
  for (const [surfaceName, surface] of surfaces) {
    for (const [what, field, set] of texts) {
      const colour = over(rgbaOf(set ?? (field === 'text' ? DEFAULT_TEXT : DEFAULT_MUTED)), surface);
      const r = ratio(colour, surface);
      if (r < TEXT_CONTRAST) {
        throw new ThemeError('public.theme', `gives the ${what} ${hexOf(colour)} on the ${surfaceName} ${hexOf(surface)} a contrast of ${ratioText(r, TEXT_CONTRAST)} to 1, and text needs at least ${TEXT_CONTRAST} to 1. ${set === null ? `That is the built-in ${what}. Set public.theme.${field} to one that can be read on it` : `Change public.theme.${field} or the colour behind it`}`);
      }
    }
    for (const [state, hex] of STATE_COLOURS) {
      const r = ratio(rgbaOf(hex), surface);
      if (r < STATE_CONTRAST) {
        throw new ThemeError('public.theme', `puts the colour for ${state} ${hex} on the ${surfaceName} ${hexOf(surface)} at a contrast of ${ratioText(r, STATE_CONTRAST)} to 1, and a state needs at least ${STATE_CONTRAST} to 1 to be seen. The state colours are fixed, so choose a lighter or a darker colour behind them`);
      }
    }
  }
}

function loadFont(value: unknown, dir: string | undefined, field: string): FontFile {
  try {
    const { body } = readAsset(value, dir, { noun: 'a font file', extensions: ['.woff2'], extensionsText: 'must end in .woff2. WOFF2 is the one font format the page takes', maxBytes: FONT_MAX_BYTES, maxText: '300 KB' });
    // A WOFF2 file starts with its signature, and its header says how long the whole file is.
    if (body.length < 48 || body.toString('latin1', 0, 4) !== 'wOF2' || body.readUInt32BE(8) !== body.length) {
      throw new AssetError('is not a WOFF2 font, although its name ends in .woff2');
    }
    return { path: `/font-${createHash('sha256').update(body).digest('hex').slice(0, 16)}.woff2`, body };
  } catch (err) {
    throw new ThemeError(field, err instanceof AssetError ? err.message : 'could not be read');
  }
}

/** The `public.theme` section. `dir` is the directory of the config file, for the font files. */
export function parseTheme(raw: unknown, dir: string | undefined): ThemeConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new ThemeError('public.theme', 'must be an object');
  const given = raw as Record<string, unknown>;
  for (const key of Object.keys(given)) {
    if (!THEME_KEYS.includes(key)) throw new ThemeError(`public.theme.${key}`, 'is not a known field');
  }
  // A hex colour and nothing else. The value is written into a style sheet, so no name, no
  // function and nothing that could carry other CSS gets past this.
  const colour = (key: string, example: string, orFalse = false): string | null => {
    const v = given[key];
    if (v === undefined) return null;
    if (typeof v !== 'string' || !HEX.test(v)) throw new ThemeError(`public.theme.${key}`, `must be a hex colour such as "${example}"${orFalse ? ', or false' : ''}`);
    return v.toLowerCase();
  };
  const theme: ThemeConfig = {
    background: colour('background', '#ffffff'),
    text: colour('text', '#0a0a0a'),
    muted: colour('muted', '#737373'),
    card: colour('card', '#ffffff'),
    border: colour('border', '#e5e5e5'),
    glow: given.glow === false ? false : colour('glow', '#b196ff', true),
    font: 'default',
    fontFile: null,
    headingFontFile: null,
  };
  // Everything else is drawn on the background, so it cannot be see-through itself.
  if (theme.background !== null && rgbaOf(theme.background).a < 1) throw new ThemeError('public.theme.background', 'must not be see-through. Use the form "#rrggbb"');
  if (given.font !== undefined) {
    if (typeof given.font !== 'string' || !FONT_NAMES.includes(given.font as FontName)) throw new ThemeError('public.theme.font', 'must be one of default, system, serif or mono. For another face, name a WOFF2 file in public.theme.fontFile');
    theme.font = given.font as FontName;
  }
  if (given.fontFile !== undefined) theme.fontFile = loadFont(given.fontFile, dir, 'public.theme.fontFile');
  if (given.headingFontFile !== undefined) theme.headingFontFile = loadFont(given.headingFontFile, dir, 'public.theme.headingFontFile');
  checkContrast(theme);
  return theme;
}

/** Anything in a stylesheet that could end the page's style element. Also used by the renderer, on whatever it is handed. */
export const ENDS_STYLE = /<\s*\/\s*style/i;

/**
 * The owner's stylesheet, as text. It goes into the page's own style element, so it must not
 * be able to end that element or start markup. Inside a style element an HTML parser looks
 * for one thing only, the closing tag, and that is refused in every spelling. Anything else
 * shaped like a tag is refused as well, since no stylesheet needs one.
 */
export function loadCustomCss(value: unknown, dir: string | undefined): string {
  const { body } = readAsset(value, dir, { noun: 'a stylesheet', extensions: ['.css'], extensionsText: 'must end in .css', maxBytes: CSS_MAX_BYTES, maxText: '100 KB' });
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    throw new AssetError('must be text in UTF-8');
  }
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(text)) throw new AssetError('must be plain text, without control characters');
  if (ENDS_STYLE.test(text)) throw new AssetError('must not contain </style in any spelling, not even in a comment or a string. It would end the style element of the page');
  if (/<[A-Za-z!/?]/.test(text)) throw new AssetError('must not contain markup. A stylesheet has no tags and no HTML comments');
  return text;
}

// ---- the CSS -------------------------------------------------------------------

/** What the renderer and the listener get: the CSS to append, and the fonts to serve. */
export interface PageStyle {
  css: string;
  fonts: FontFile[];
}

const STACKS: Record<FontName, { text: string; heading: string }> = {
  default: {
    text: '"Switzer", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
    heading: '"Gambetta", "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif',
  },
  system: { text: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif', heading: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif' },
  serif: { text: '"Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif', heading: '"Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif' },
  mono: { text: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace', heading: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace' },
};

function themeCss(t: ThemeConfig): string {
  const rules: string[] = [];
  const vars: string[] = [];
  if (t.background !== null) vars.push(`--bg: ${t.background};`, `color-scheme: ${luminance(rgbaOf(t.background)) < 0.2 ? 'dark' : 'light'};`);
  if (t.text !== null) vars.push(`--fg: ${t.text};`);
  if (t.muted !== null) vars.push(`--dim: ${t.muted};`);
  if (t.border !== null) vars.push(`--line: ${t.border};`);
  if (vars.length > 0) rules.push(`:root { ${vars.join(' ')} }`);
  // The mark in the footer is a disc in the text colour with the background showing through.
  if (t.background !== null) rules.push('footer svg path { fill: var(--bg); }');
  if (t.card !== null) rules.push(`.card { background: ${t.card}; }`);
  if (t.glow === false) {
    rules.push('.hero::before { display: none; }');
  } else if (t.glow !== null) {
    const { r, g, b } = rgbaOf(t.glow);
    const at = (a: number) => `rgba(${r}, ${g}, ${b}, ${a})`;
    rules.push(`.hero::before { background: radial-gradient(42% 52% at 24% 46%, ${at(0.5)}, ${at(0)} 72%), radial-gradient(30% 40% at 52% 26%, ${at(0.3)}, ${at(0)} 70%), radial-gradient(36% 46% at 76% 62%, ${at(0.4)}, ${at(0)} 72%); }`);
  }
  // Fonts. A file comes first in the stack and the named stack stays behind it as the
  // fallback, which is what shows until the file has loaded (font-display: swap).
  const face = (family: string, f: FontFile) => `@font-face { font-family: "${family}"; src: url(${f.path}) format("woff2"); font-display: swap; }`;
  if (t.fontFile) rules.push(face('pinger-text', t.fontFile));
  if (t.headingFontFile) rules.push(face('pinger-heading', t.headingFontFile));
  const stack = STACKS[t.font];
  if (t.fontFile || t.font !== 'default') rules.push(`body { font-family: ${t.fontFile ? '"pinger-text", ' : ''}${stack.text}; }`);
  if (t.fontFile || t.headingFontFile || t.font !== 'default') {
    rules.push(`.display { font-family: ${t.headingFontFile ? '"pinger-heading", ' : t.fontFile ? '"pinger-text", ' : ''}${t.fontFile && !t.headingFontFile ? stack.text : stack.heading}; }`);
  }
  return rules.length > 0 ? `${rules.join('\n')}\n` : '';
}

/**
 * The style of a page, or null when the config asks for none. Null means the page is exactly
 * the built-in one. The theme's rules come first and the owner's stylesheet last, so the
 * stylesheet wins where both speak.
 */
export function pageStyleOf(pub: { theme: ThemeConfig | null; customCss: string | null }): PageStyle | null {
  const css = `${pub.theme ? themeCss(pub.theme) : ''}${pub.customCss ?? ''}`;
  const fonts = pub.theme ? [pub.theme.fontFile, pub.theme.headingFontFile].filter((f): f is FontFile => f !== null) : [];
  return css === '' && fonts.length === 0 ? null : { css, fonts };
}
