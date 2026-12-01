// The theme of the public status page: named colours and fonts under `public.theme`, local
// font files, and a custom stylesheet in `public.customCss`. All of it is checked when the
// config is loaded, and none of it can make the page load anything from another host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError, loadConfig, parseConfig, type Config } from '../src/config.ts';
import { buildPublicStatus, pageStyleOf, renderPublicPage, startPublicServer, type PublicStatus } from '../src/public.ts';
import { buildStatus, renderPage } from '../src/server.ts';
import { CSS_MAX_BYTES, FONT_MAX_BYTES, contrastRatio } from '../src/theme.ts';
import { Store } from '../src/store.ts';
import { tmpDir } from './helpers.ts';

/** The smallest file that says it is a WOFF2 font: the signature, a flavour, and its own length. */
function woff2(size = 64, fill = 0): Buffer {
  const b = Buffer.alloc(size, fill);
  b.write('wOF2', 0, 'latin1');
  b.writeUInt32BE(0x00010000, 4);
  b.writeUInt32BE(size, 8);
  return b;
}
const FONT = woff2();
const HEADING_FONT = woff2(80, 7);
const fontPath = (b: Buffer) => `/font-${createHash('sha256').update(b).digest('hex').slice(0, 16)}.woff2`;

function place(pub: Record<string, unknown>, files: (dir: string) => void = () => {}) {
  const tmp = tmpDir();
  const dir = join(tmp.dir, 'install');
  mkdirSync(dir);
  files(dir);
  const configPath = join(dir, 'pinger.config.json');
  writeFileSync(configPath, JSON.stringify({
    alertTo: 'dev@example.com',
    public: { title: 'Acme status', ...pub },
    checks: [{ id: 'api', name: 'API check', url: 'http://127.0.0.1:9/health', public: { name: 'API' } }],
  }));
  return { dir, outside: tmp.dir, load: () => loadConfig(configPath, {}), cleanup: tmp.cleanup };
}

function refusal(pub: Record<string, unknown>, files: (dir: string) => void = () => {}): string {
  const p = place(pub, files);
  try {
    p.load();
  } catch (err) {
    assert.ok(err instanceof ConfigError, 'a bad theme is a config error');
    assert.ok(!err.message.includes(p.outside), 'the error does not print where the file system keeps things');
    return err.message;
  } finally {
    p.cleanup();
  }
  return assert.fail(`the config loaded, and it should not have: ${JSON.stringify(pub)}`);
}

function loaded(pub: Record<string, unknown>, files: (dir: string) => void = () => {}): Config {
  const p = place(pub, files);
  try {
    return p.load();
  } finally { p.cleanup(); }
}

const put = (name: string, bytes: Buffer | string) => (dir: string) => writeFileSync(join(dir, name), bytes);
const parse = (pub: Record<string, unknown>) => parseConfig({ alertTo: 'dev@example.com', public: { title: 'T', ...pub }, checks: [{ id: 'a', name: 'A', url: 'http://127.0.0.1:9/', public: { name: 'A' } }] }, {});
const parseError = (pub: Record<string, unknown>): string => {
  try {
    parse(pub);
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    return err.message;
  }
  return assert.fail(`should not parse: ${JSON.stringify(pub)}`);
};

// ---- colours ------------------------------------------------------------------

test('without public.theme and public.customCss the config has neither, and the page has no style of its own', () => {
  const c = parse({});
  assert.equal(c.public!.theme, null);
  assert.equal(c.public!.customCss, null);
  assert.equal(pageStyleOf(c.public!), null);
});

test('every colour of the theme is read, in the three hex forms, and stored lowercase', () => {
  const t = parse({ theme: { background: '#FFF', text: '#0A0A0A', muted: '#555555', card: '#FFFFFFCC', border: '#0000001A', glow: '#B196FF' } }).public!.theme!;
  assert.deepEqual([t.background, t.text, t.muted, t.card, t.border, t.glow], ['#fff', '#0a0a0a', '#555555', '#ffffffcc', '#0000001a', '#b196ff']);
  assert.equal(parse({ theme: { glow: false } }).public!.theme!.glow, false);
  assert.deepEqual(parse({ theme: {} }).public!.theme, { background: null, text: null, muted: null, card: null, border: null, glow: null, font: 'default', fontFile: null, headingFontFile: null });
});

const NOT_COLOURS: unknown[] = ['red', 'transparent', 'rgb(0,0,0)', 'rgba(0, 0, 0, 0.5)', 'hsl(0 0% 0%)', 'var(--bg)', 'url(https://example.com/x.png)', '#12', '#12345', '#1234567', '#123456789', '#gggggg',
  'abcdef', '#fff;', '#fff; } body { display: none', '#fff}</style><script>alert(1)</script>', '#ffffff\n', ' #ffffff', 'linear-gradient(#fff, #000)', '#fff /* x */', 123456, null, true, ['#fff'], ''];

for (const field of ['background', 'text', 'muted', 'card', 'border', 'glow']) {
  test(`public.theme.${field} takes a hex colour and nothing else`, () => {
    for (const value of NOT_COLOURS) {
      if (field === 'glow' && value === null) continue;
      const message = parseError({ theme: { [field]: value } });
      assert.ok(message.startsWith(`public.theme.${field} must be a hex colour`), `${JSON.stringify(value)}: ${message}`);
      if (typeof value === 'string' && value.length > 4) assert.ok(!message.includes(value), 'the error does not repeat what was written');
    }
  });
}

test('the theme refuses what it does not know, and glow is a colour or false', () => {
  assert.match(parseError({ theme: 'dark' }), /^public\.theme must be an object/);
  assert.match(parseError({ theme: { colour: '#fff' } }), /^public\.theme\.colour is not a known field/);
  assert.match(parseError({ theme: { accent: '#fff' } }), /^public\.theme\.accent is not a known field/, 'accent stays where it was');
  assert.match(parseError({ theme: { glow: true } }), /^public\.theme\.glow must be a hex colour such as "#b196ff", or false/);
  assert.match(parseError({ theme: { background: '#ffffff80' } }), /^public\.theme\.background must not be see-through/);
  // accent keeps its own rule and its place, so a config from before the theme still loads.
  assert.equal(parse({ accent: '#7C3AED' }).public!.accent, '#7c3aed');
  assert.match(parseError({ accent: '#7c3aed80' }), /^public\.accent/);
});

// ---- contrast -----------------------------------------------------------------

test('the contrast of two colours is the WCAG ratio', () => {
  assert.equal(Math.round(contrastRatio('#000000', '#ffffff') * 100) / 100, 21);
  assert.equal(contrastRatio('#abcdef', '#abcdef'), 1);
  assert.equal(Math.round(contrastRatio('#767676', '#ffffff') * 100) / 100, 4.54);
  assert.equal(Math.round(contrastRatio('#fff', '#000') * 100) / 100, 21, 'the short form is the same colour');
});

test('LOAD-BEARING: text needs 4.5 to 1 against the background, on both sides of the line', () => {
  assert.ok(parse({ theme: { background: '#ffffff', text: '#767676' } }), '4.54 to 1 is enough');
  const message = parseError({ theme: { background: '#ffffff', text: '#777777' } });
  assert.match(message, /^public\.theme /);
  assert.ok(message.includes('#777777') && message.includes('#ffffff'), 'both colours are named');
  assert.match(message, /4\.48 to 1/, 'and so is the ratio');
  assert.match(message, /4\.5 to 1/);
  // The secondary text is text too.
  assert.ok(parse({ theme: { background: '#ffffff', muted: '#767676' } }));
  assert.match(parseError({ theme: { background: '#ffffff', muted: '#777777' } }), /#777777.*#ffffff.*4\.48 to 1|#ffffff.*#777777.*4\.48 to 1/);
});

test('LOAD-BEARING: a background that hides a state colour is refused, on both sides of the line', () => {
  const light = { text: '#0a0a0a', muted: '#555555' };
  const dark = { text: '#ffffff', muted: '#cccccc' };
  // Light side: the amber of "degraded" (#b7791f) is the first to go.
  assert.ok(parse({ theme: { background: '#eaeaea', ...light } }), '3.03 to 1');
  const amber = parseError({ theme: { background: '#e9e9e9', ...light } });
  assert.match(amber, /^public\.theme /);
  assert.ok(amber.includes('#b7791f') && amber.includes('#e9e9e9') && /degraded/.test(amber));
  assert.match(amber, /3 to 1/);
  // Dark side: the red of "outage" (#c8321f) is the first to go.
  assert.ok(parse({ theme: { background: '#212121', ...dark } }), '3.02 to 1');
  const red = parseError({ theme: { background: '#222222', ...dark } });
  assert.ok(red.includes('#c8321f') && red.includes('#222222') && /outage/.test(red));
  assert.match(red, /2\.98 to 1/);
  // Mid grey hides the green of "operational" as well.
  assert.match(parseError({ theme: { background: '#808080', text: '#000000', muted: '#000000' } }), /#1f8a4c|#b7791f|#c8321f/);
});

test('the card is checked like the background, because components and their state sit on it', () => {
  assert.match(parseError({ theme: { card: '#222222' } }), /^public\.theme .*#222222/);
  assert.ok(parse({ theme: { background: '#0a0a0a', card: '#161616', text: '#fafafa', muted: '#a3a3a3' } }));
  // A see-through card is judged as it looks on the background.
  assert.ok(parse({ theme: { background: '#0a0a0a', card: '#ffffff0d', text: '#fafafa', muted: '#a3a3a3' } }));
  assert.match(parseError({ theme: { background: '#0a0a0a', card: '#ffffff40', text: '#fafafa', muted: '#a3a3a3' } }), /^public\.theme /);
});

test('a dark background without a text colour is refused, and the error says which setting is missing', () => {
  const message = parseError({ theme: { background: '#0a0a0a' } });
  assert.ok(message.includes('#0a0a0a'));
  assert.match(message, /public\.theme\.text/);
  // Nothing set that bears on contrast, nothing checked: the default page is not judged.
  assert.ok(parse({ theme: { border: '#00000033', glow: '#22d3ee', font: 'system' } }));
});

// ---- fonts --------------------------------------------------------------------

test('font is one of four named stacks', () => {
  for (const font of ['default', 'system', 'serif', 'mono']) assert.equal(parse({ theme: { font } }).public!.theme!.font, font);
  for (const font of ['Inter', 'Comic Sans MS, cursive', 'system-ui', '', 5, 'https://fonts.example.com/x.woff2', 'sans; } body { display: none']) {
    assert.match(parseError({ theme: { font } }), /^public\.theme\.font must be one of default, system, serif or mono/, JSON.stringify(font));
  }
});

test('a font file beside the config is read once, and its path is made from its hash', () => {
  const c = loaded({ theme: { fontFile: 'branding/text.woff2', headingFontFile: 'branding/Heading.WOFF2' } }, (dir) => {
    mkdirSync(join(dir, 'branding'));
    writeFileSync(join(dir, 'branding', 'text.woff2'), FONT);
    writeFileSync(join(dir, 'branding', 'Heading.WOFF2'), HEADING_FONT);
  });
  const t = c.public!.theme!;
  assert.deepEqual(Object.keys(t.fontFile!).sort(), ['body', 'path'], 'nothing of where the file lives is kept');
  assert.equal(t.fontFile!.path, fontPath(FONT));
  assert.ok(t.fontFile!.body.equals(FONT));
  assert.equal(t.headingFontFile!.path, fontPath(HEADING_FONT));
  assert.equal(FONT_MAX_BYTES, 300 * 1024);
});

const CSS_OK = '.hero::before { background: linear-gradient(120deg, #7c3aed55, #06b6d455); }\n';

const REFUSED_FILES: Array<[string, Record<string, unknown>, (dir: string) => void, RegExp]> = [
  ['a font file that does not exist', { theme: { fontFile: 'text.woff2' } }, () => {}, /^public\.theme\.fontFile names a file that does not exist/],
  ['a font that is a directory', { theme: { fontFile: 'text.woff2' } }, (dir) => mkdirSync(join(dir, 'text.woff2')), /^public\.theme\.fontFile must be a file, not a directory/],
  ['a font outside the config directory', { theme: { fontFile: '../text.woff2' } }, (dir) => writeFileSync(join(dir, '..', 'text.woff2'), FONT), /^public\.theme\.fontFile must be inside the directory of the config file/],
  ['a font outside that is not there', { theme: { fontFile: '../nothing.woff2' } }, () => {}, /^public\.theme\.fontFile must be inside the directory of the config file/],
  ['a font symlink that leaves the config directory', { theme: { fontFile: 'text.woff2' } }, (dir) => { writeFileSync(join(dir, '..', 'out.woff2'), FONT); symlinkSync(join(dir, '..', 'out.woff2'), join(dir, 'text.woff2')); }, /^public\.theme\.fontFile must be inside the directory of the config file/],
  ['an absolute font path', { theme: { fontFile: '/usr/share/fonts/text.woff2' } }, () => {}, /^public\.theme\.fontFile must be a path relative to the config file/],
  ['a font URL', { theme: { fontFile: 'https://fonts.example.com/text.woff2' } }, () => {}, /^public\.theme\.fontFile must be a local file, not a URL/],
  ['a protocol-relative font URL', { theme: { fontFile: '//fonts.example.com/text.woff2' } }, () => {}, /^public\.theme\.fontFile must be a local file, not a URL/],
  ['a TrueType file', { theme: { fontFile: 'text.ttf' } }, put('text.ttf', Buffer.from([0, 1, 0, 0, 0, 12])), /^public\.theme\.fontFile must end in \.woff2/],
  ['a WOFF 1 file behind a .woff2 name', { theme: { fontFile: 'text.woff2' } }, put('text.woff2', Buffer.concat([Buffer.from('wOFF'), Buffer.alloc(60)])), /^public\.theme\.fontFile is not a WOFF2 font/],
  ['text behind a .woff2 name', { theme: { fontFile: 'text.woff2' } }, put('text.woff2', 'not a font at all, but long enough to hold a header of some kind'), /^public\.theme\.fontFile is not a WOFF2 font/],
  ['another font format with a header that gives the right length', { theme: { fontFile: 'text.woff2' } }, put('text.woff2', (() => { const b = woff2(64); b.write('OTTO', 0, 'latin1'); return b; })()), /^public\.theme\.fontFile is not a WOFF2 font/],
  ['a WOFF2 header that gives another length than the file has', { theme: { fontFile: 'text.woff2' } }, put('text.woff2', (() => { const b = woff2(64); b.writeUInt32BE(100, 8); return b; })()), /^public\.theme\.fontFile is not a WOFF2 font/],
  ['a WOFF2 file that is cut short', { theme: { fontFile: 'text.woff2' } }, put('text.woff2', woff2(64).subarray(0, 40)), /^public\.theme\.fontFile is not a WOFF2 font/],
  ['a font one byte over 300 KB', { theme: { fontFile: 'text.woff2' } }, put('text.woff2', woff2(FONT_MAX_BYTES + 1)), /^public\.theme\.fontFile must be at most 300 KB/],
  ['a heading font that is not a font', { theme: { headingFontFile: 'h.woff2' } }, put('h.woff2', 'nope'), /^public\.theme\.headingFontFile is not a WOFF2 font/],
  ['a heading font outside the config directory', { theme: { headingFontFile: '../h.woff2' } }, () => {}, /^public\.theme\.headingFontFile must be inside the directory of the config file/],
  ['a font path that is a number', { theme: { fontFile: 7 } }, () => {}, /^public\.theme\.fontFile must be the path of a font file/],

  ['a stylesheet that does not exist', { customCss: 'page.css' }, () => {}, /^public\.customCss names a file that does not exist/],
  ['a stylesheet that is a directory', { customCss: 'page.css' }, (dir) => mkdirSync(join(dir, 'page.css')), /^public\.customCss must be a file, not a directory/],
  ['a stylesheet outside the config directory', { customCss: '../page.css' }, (dir) => writeFileSync(join(dir, '..', 'page.css'), CSS_OK), /^public\.customCss must be inside the directory of the config file/],
  ['a stylesheet symlink that leaves the config directory', { customCss: 'page.css' }, (dir) => { writeFileSync(join(dir, '..', 'out.css'), CSS_OK); symlinkSync(join(dir, '..', 'out.css'), join(dir, 'page.css')); }, /^public\.customCss must be inside the directory of the config file/],
  ['an absolute stylesheet path', { customCss: '/etc/page.css' }, () => {}, /^public\.customCss must be a path relative to the config file/],
  ['a stylesheet URL', { customCss: 'https://example.com/page.css' }, () => {}, /^public\.customCss must be a local file, not a URL/],
  ['a stylesheet with another ending', { customCss: 'page.txt' }, put('page.txt', CSS_OK), /^public\.customCss must end in \.css/],
  ['a stylesheet one byte over 100 KB', { customCss: 'page.css' }, put('page.css', `/*${'x'.repeat(CSS_MAX_BYTES - 3)}*/`), /^public\.customCss must be at most 100 KB/],
  ['a stylesheet that is not UTF-8', { customCss: 'page.css' }, put('page.css', Buffer.concat([Buffer.from('main { color: #000; } /* '), Buffer.from([0xff, 0xfe]), Buffer.from(' */')])), /^public\.customCss must be text in UTF-8/],
  ['a stylesheet with a NUL in it', { customCss: 'page.css' }, put('page.css', 'main { color: #000; }\u0000'), /^public\.customCss must be plain text/],
  ['a stylesheet with an escape character in it', { customCss: 'page.css' }, put('page.css', 'main { color: #000; }\u001b[0m'), /^public\.customCss must be plain text/],
  ['a stylesheet that closes the style element', { customCss: 'page.css' }, put('page.css', 'main { color: #000; }</style><script>alert(1)</script>'), /^public\.customCss must not contain <\/style/],
  ['a stylesheet that closes it in capitals', { customCss: 'page.css' }, put('page.css', 'main{}</STYLE>'), /^public\.customCss must not contain <\/style/],
  ['a stylesheet that closes it with a space after the name', { customCss: 'page.css' }, put('page.css', 'main{}</style >'), /^public\.customCss must not contain <\/style/],
  ['a stylesheet that closes it without the bracket', { customCss: 'page.css' }, put('page.css', 'main{}</style'), /^public\.customCss must not contain <\/style/],
  ['a stylesheet that closes it with spaces inside', { customCss: 'page.css' }, put('page.css', 'main{}< / style>'), /^public\.customCss must not contain <\/style/],
  ['a stylesheet that closes it with a line break inside', { customCss: 'page.css' }, put('page.css', 'main{}</\nstyle\n>'), /^public\.customCss must not contain <\/style/],
  ['a stylesheet that closes it inside a comment', { customCss: 'page.css' }, put('page.css', '/* </style> */ main{}'), /^public\.customCss must not contain <\/style/],
  ['a stylesheet that closes it inside a string', { customCss: 'page.css' }, put('page.css', 'main::after { content: "</style>"; }'), /^public\.customCss must not contain <\/style/],
  ['a stylesheet that opens a tag', { customCss: 'page.css' }, put('page.css', 'main{} <script>alert(1)</script>'), /^public\.customCss must not contain markup/],
  ['a stylesheet with an HTML comment', { customCss: 'page.css' }, put('page.css', '<!-- main{} -->'), /^public\.customCss must not contain markup/],
  ['a stylesheet path that is a number', { customCss: 5 }, () => {}, /^public\.customCss must be the path of a stylesheet/],
];

for (const [name, pub, files, expected] of REFUSED_FILES) {
  test(`the theme refuses ${name}, and the error names the field`, () => {
    assert.match(refusal(pub, files), expected);
  });
}

test('a stylesheet of exactly 100 KB and a font of exactly 300 KB are taken', () => {
  const css = `/*${'x'.repeat(CSS_MAX_BYTES - 4)}*/`;
  assert.equal(CSS_MAX_BYTES, 100 * 1024);
  const c = loaded({ customCss: 'page.css', theme: { fontFile: 'f.woff2' } }, (dir) => { writeFileSync(join(dir, 'page.css'), css); writeFileSync(join(dir, 'f.woff2'), woff2(FONT_MAX_BYTES)); });
  assert.equal(c.public!.customCss!.length, CSS_MAX_BYTES);
  assert.equal(c.public!.theme!.fontFile!.body.length, FONT_MAX_BYTES);
});

test('a font file or a stylesheet needs a config file to be relative to', () => {
  assert.match(parseError({ theme: { fontFile: 'f.woff2' } }), /^public\.theme\.fontFile /);
  assert.match(parseError({ customCss: 'page.css' }), /^public\.customCss /);
});

test('a stylesheet may use the less-than sign where CSS has one, and a byte order mark is dropped', () => {
  const css = '﻿@media (width < 600px) { .hero h1 { font-size: 32px; } }\n.card[data-state="outage"] { border-color: #c8321f; }\n';
  const c = loaded({ customCss: 'branding/page.css' }, (dir) => { mkdirSync(join(dir, 'branding')); writeFileSync(join(dir, 'branding', 'page.css'), css); });
  assert.equal(c.public!.customCss, css.slice(1));
});

// ---- the page -----------------------------------------------------------------

function model(over: Partial<PublicStatus> = {}): PublicStatus {
  return {
    generatedAt: '2026-11-27T12:00:00.000Z',
    page: { title: 'Acme status', description: 'How Acme is doing.', url: 'https://acme.example/', accent: '#7c3aed', attribution: true, logo: null },
    overall: { state: 'partial_outage', text: 'Partial outage' },
    groups: [{ name: 'Platform', components: [{ name: 'API', state: 'outage', history: [], uptime: null }, { name: 'Website', state: 'operational', history: [], uptime: null }] }],
    incidents: [
      { id: 'aaaaaaaaaaaa', title: 'API down', impact: 'outage', components: ['API'], startedAt: '2026-11-27T11:00:00.000Z', resolvedAt: null, updates: [{ id: '0000000000000001', status: 'investigating', text: 'Looking.', at: '2026-11-27T11:00:00.000Z' }] },
      { id: 'bbbbbbbbbbbb', title: 'Slow site', impact: 'degraded', components: ['Website'], startedAt: '2026-11-20T11:00:00.000Z', resolvedAt: '2026-11-20T12:00:00.000Z', updates: [{ id: '0000000000000002', status: 'resolved', text: 'Done.', at: '2026-11-20T12:00:00.000Z' }] },
    ],
    subscribe: true,
    notices: null,
    ...over,
  };
}

const styleOf = (pub: Record<string, unknown>, files: (dir: string) => void = () => {}) => pageStyleOf(loaded(pub, files).public!);
const cssOf = (html: string) => /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;

// What this compares: the page rendered with no style at all against the page rendered with
// `null`, with `undefined` and with the style of an empty theme section. All four are the
// current markup, which carries the hook attributes on every page (data-state, data-impact,
// data-status and the component class). It is not a comparison with the page from before the
// hooks existed. That one was made once by hand, with the hooks stripped, and is in docs/design.md.
test('LOAD-BEARING: without a theme and a stylesheet the page is the same bytes, whatever is handed to the renderer', () => {
  const plain = renderPublicPage(model());
  assert.equal(renderPublicPage(model(), null), plain);
  assert.equal(renderPublicPage(model(), undefined), plain);
  assert.equal(pageStyleOf(parse({}).public!), null);
  // An empty theme section is no theme either.
  assert.equal(renderPublicPage(model(), pageStyleOf(parse({ theme: {} }).public!)), plain);
  assert.doesNotMatch(plain, /@font-face|font-display|pinger-text/);
});

test('the named colours become the page\'s own variables, after the built-in styles', () => {
  const style = pageStyleOf(parse({ theme: { background: '#0A0A0A', text: '#fafafa', muted: '#a3a3a3', card: '#161616', border: '#ffffff26' } }).public!)!;
  const css = cssOf(renderPublicPage(model(), style));
  const mine = css.slice(css.indexOf(style.css));
  assert.ok(css.endsWith(style.css), 'the theme comes last, so it wins');
  assert.match(mine, /--bg: #0a0a0a;/);
  assert.match(mine, /--fg: #fafafa;/);
  assert.match(mine, /--dim: #a3a3a3;/);
  assert.match(mine, /--line: #ffffff26;/);
  assert.match(mine, /\.card \{ background: #161616; \}/);
  assert.match(mine, /color-scheme: dark/, 'form controls follow a dark background');
  assert.doesNotMatch(mine, /--ok|--slow|--down|\.days/, 'the state colours are not the theme\'s to set');
});

test('the glow takes a colour, or is switched off', () => {
  const tinted = pageStyleOf(parse({ theme: { glow: '#22d3ee' } }).public!)!.css;
  assert.match(tinted, /\.hero::before \{ background: radial-gradient\(/);
  assert.match(tinted, /rgba\(34, 211, 238, 0\.5\)/);
  assert.doesNotMatch(tinted, /177, 150, 255/);
  assert.match(pageStyleOf(parse({ theme: { glow: false } }).public!)!.css, /\.hero::before \{ display: none; \}/);
});

test('a named font changes the text and the headline, and leaves the monospace parts alone', () => {
  const system = pageStyleOf(parse({ theme: { font: 'system' } }).public!)!.css;
  assert.match(system, /body \{ font-family: system-ui,[^}]*sans-serif; \}/);
  assert.match(system, /\.display \{ font-family: system-ui,/);
  assert.doesNotMatch(system, /\.mono/);
  assert.match(pageStyleOf(parse({ theme: { font: 'serif' } }).public!)!.css, /body \{ font-family: [^}]*Georgia, serif; \}/);
  assert.match(pageStyleOf(parse({ theme: { font: 'mono' } }).public!)!.css, /body \{ font-family: [^}]*monospace; \}/);
  assert.equal(pageStyleOf(parse({ theme: { font: 'default' } }).public!), null);
});

test('a font file is wired in with @font-face from this listener and font-display swap', () => {
  const files = (dir: string) => { writeFileSync(join(dir, 'text.woff2'), FONT); writeFileSync(join(dir, 'head.woff2'), HEADING_FONT); };
  const both = styleOf({ theme: { fontFile: 'text.woff2', headingFontFile: 'head.woff2', font: 'system' } }, files)!;
  assert.deepEqual(both.fonts.map((f) => f.path), [fontPath(FONT), fontPath(HEADING_FONT)]);
  assert.ok(both.css.includes(`@font-face { font-family: "pinger-text"; src: url(${fontPath(FONT)}) format("woff2"); font-display: swap; }`));
  assert.ok(both.css.includes(`@font-face { font-family: "pinger-heading"; src: url(${fontPath(HEADING_FONT)}) format("woff2"); font-display: swap; }`));
  assert.match(both.css, /body \{ font-family: "pinger-text", system-ui,/);
  assert.match(both.css, /\.display \{ font-family: "pinger-heading", system-ui,/);
  // One file: the headline uses it too. Only a heading file: the text keeps its stack.
  const one = styleOf({ theme: { fontFile: 'text.woff2' } }, files)!;
  assert.match(one.css, /\.display \{ font-family: "pinger-text", /);
  assert.equal(one.fonts.length, 1);
  const head = styleOf({ theme: { headingFontFile: 'head.woff2' } }, files)!;
  assert.doesNotMatch(head.css, /body \{/);
  assert.match(head.css, /\.display \{ font-family: "pinger-heading", "Gambetta"/);
});

test('the stylesheet is appended as written, after the theme, inside the page\'s one style element', () => {
  const style = styleOf({ customCss: 'page.css', theme: { glow: false } }, put('page.css', CSS_OK))!;
  const html = renderPublicPage(model(), style);
  assert.equal((html.match(/<style>/g) ?? []).length, 1);
  assert.equal((html.match(/<\/style>/g) ?? []).length, 1);
  assert.ok(cssOf(html).endsWith(CSS_OK), 'the owner\'s rules come last');
  assert.ok(style.css.indexOf('.hero::before { display: none; }') < style.css.indexOf(CSS_OK));
});

test('the renderer does not trust the style it is handed: one that could close the element is dropped whole', () => {
  const plain = renderPublicPage(model());
  for (const css of ['main{}</style><script>alert(1)</script>', 'x</STYLE >', '</\tstyle']) {
    const html = renderPublicPage(model(), { css, fonts: [] });
    assert.equal(html, plain, css);
  }
});

test('a themed page still loads nothing from another host', () => {
  const style = styleOf({ customCss: 'page.css', theme: { background: '#0a0a0a', text: '#fafafa', muted: '#a3a3a3', glow: '#22d3ee', fontFile: 'text.woff2', headingFontFile: 'head.woff2' } },
    (dir) => { writeFileSync(join(dir, 'page.css'), CSS_OK); writeFileSync(join(dir, 'text.woff2'), FONT); writeFileSync(join(dir, 'head.woff2'), HEADING_FONT); })!;
  const html = renderPublicPage(model({ page: { ...model().page, logo: '/logo-0123456789abcdef.svg' } }), style);
  assert.doesNotMatch(html, /<script\b/i);
  assert.doesNotMatch(html, /@import/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'no inline handlers');
  // Every address the page asks for is a path on its own listener.
  const urls = [...html.matchAll(/url\(([^)]*)\)/g)].map((m) => m[1]!);
  assert.deepEqual(urls.sort(), [fontPath(FONT), fontPath(HEADING_FONT)].sort());
  assert.deepEqual([...html.matchAll(/\ssrc="([^"]*)"/g)].map((m) => m[1]), ['/logo-0123456789abcdef.svg']);
  assert.deepEqual([...html.matchAll(/<link\b[^>]*href="([^"]*)"/g)].map((m) => m[1]), ['/logo-0123456789abcdef.svg']);
  // The only absolute addresses are the links a visitor may click.
  const absolute = [...html.matchAll(/https?:\/\/[^"'\s)<]+/g)].map((m) => m[0]);
  for (const a of absolute) assert.ok(html.includes(`href="${a}"`), `${a} is only ever a link`);
});

test('the markup carries the documented hooks, with a data-state where a state matters', () => {
  const html = renderPublicPage(model());
  assert.match(html, /<body[^>]* data-state="partial_outage"/, 'the overall state, on the body');
  assert.match(html, /<main>/);
  assert.match(html, /<nav class="top">/);
  assert.match(html, /<section class="hero">/);
  assert.match(html, /<h1 class="display">/);
  assert.match(html, /<div class="card component" data-state="outage">\s*<div class="row"><span class="name">API<\/span><span class="state mono outage">Outage<\/span>/);
  assert.match(html, /<div class="card component" data-state="operational">/);
  assert.match(html, /<div class="card post" data-state="open" data-impact="outage">/);
  assert.match(html, /<div class="card post" data-state="resolved" data-impact="degraded">/);
  assert.match(html, /<div class="update" data-status="investigating">/);
  assert.match(html, /<div class="card subscribe">/);
  assert.match(html, /<footer>/);
  // A state from outside the vocabulary never reaches an attribute.
  const odd = renderPublicPage(model({ overall: { state: '"><script>' as never, text: 'x' }, groups: [{ name: null, components: [{ name: 'A', state: 'zz"x' as never, history: [], uptime: null }] }] }));
  assert.doesNotMatch(odd, /<script|zz"x/);
  assert.match(odd, /<body[^>]* data-state="unknown"/);
  assert.match(odd, /<div class="card component" data-state="unknown">/);
});

// ---- the private page -----------------------------------------------------------

test('the private page is the same with and without a theme', () => {
  const themed = loaded({ customCss: 'page.css', theme: { background: '#0a0a0a', text: '#fafafa', muted: '#a3a3a3', glow: false, font: 'mono', fontFile: 'text.woff2' } }, (dir) => { writeFileSync(join(dir, 'page.css'), 'body { display: none; } /* PRIVATE-CANARY */'); writeFileSync(join(dir, 'text.woff2'), FONT); });
  const plain = loaded({});
  const store = new Store(':memory:');
  try {
    const now = Date.UTC(2026, 10, 27, 12);
    const a = renderPage(buildStatus({ config: themed, store, now }));
    const b = renderPage(buildStatus({ config: plain, store, now }));
    assert.equal(a, b);
    assert.doesNotMatch(a + JSON.stringify(buildStatus({ config: themed, store, now })), /PRIVATE-CANARY|pinger-text|\/font-/);
    // Nor does the theme go into the public JSON. It is on the page, and that is all.
    assert.deepEqual(buildPublicStatus({ config: themed, store, now }), buildPublicStatus({ config: plain, store, now }));
  } finally { store.close(); }
});

// ---- the listener ---------------------------------------------------------------

const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

test('the public listener serves each font at its one path, with its type, nosniff and a long cache life', async () => {
  const style = styleOf({ theme: { fontFile: 'text.woff2', headingFontFile: 'head.woff2' } }, (dir) => { writeFileSync(join(dir, 'text.woff2'), FONT); writeFileSync(join(dir, 'head.woff2'), HEADING_FONT); })!;
  const s = await startPublicServer({ host: '127.0.0.1', port: 0, status: () => model({ subscribe: false }), style });
  try {
    for (const [bytes, path] of [[FONT, fontPath(FONT)], [HEADING_FONT, fontPath(HEADING_FONT)]] as Array<[Buffer, string]>) {
      const res = await fetch(`${s.url}${path}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'font/woff2');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      assert.equal(res.headers.get('content-length'), String(bytes.length));
      assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'none'/);
      assert.ok(Buffer.from(await res.arrayBuffer()).equals(bytes));
      const head = await fetch(`${s.url}${path}`, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal((await head.arrayBuffer()).byteLength, 0);
      assert.equal((await fetch(`${s.url}${path}`, { method: 'POST' })).status, 405);
    }
    const hash = fontPath(FONT).slice(6, 22);
    for (const path of ['/font.woff2', `/font-${hash}.woff`, `/font-${hash}.woff2/`, `/font-${'0'.repeat(16)}.woff2`, `/FONT-${hash}.woff2`, '/text.woff2', '/head.woff2', `/font-${hash}.woff2/../pinger.config.json`, '/page.css', '/custom.css']) {
      const res = await fetch(`${s.url}${path}`);
      assert.equal(res.status, 404, path);
      assert.equal(await res.text(), 'Not found.\n');
    }
    // The page may load a font from this listener, and only because there is one.
    const page = await fetch(`${s.url}/`);
    assert.equal(page.headers.get('content-security-policy'), `${PAGE_CSP}; font-src 'self'`);
    assert.equal(await page.text(), renderPublicPage(model({ subscribe: false }), style));
  } finally { await s.close(); }
});

test('LOAD-BEARING: a theme without font files changes no header, and a listener without a theme serves no font', async () => {
  const style = pageStyleOf(parse({ theme: { background: '#0a0a0a', text: '#fafafa', muted: '#a3a3a3' } }).public!)!;
  const themed = await startPublicServer({ host: '127.0.0.1', port: 0, status: () => model({ subscribe: false }), style });
  const plain = await startPublicServer({ host: '127.0.0.1', port: 0, status: () => model({ subscribe: false }) });
  try {
    assert.equal((await fetch(`${themed.url}/`)).headers.get('content-security-policy'), PAGE_CSP);
    const res = await fetch(`${plain.url}/`);
    assert.equal(res.headers.get('content-security-policy'), PAGE_CSP);
    assert.equal(await res.text(), renderPublicPage(model({ subscribe: false })));
    assert.equal((await fetch(`${plain.url}${fontPath(FONT)}`)).status, 404);
  } finally { await themed.close(); await plain.close(); }
});

/** The sources one directive of a policy allows, falling back to default-src as a browser does. */
function sources(policy: string, directive: string): string[] {
  const parts = new Map(policy.split(';').map((d) => d.trim().split(/\s+/)).map(([name, ...rest]) => [name!, rest]));
  return parts.get(directive) ?? parts.get('default-src') ?? ['*'];
}

test('LOAD-BEARING: a stylesheet that asks for another host is served under a policy that forbids it', async () => {
  const remote = [
    '@import url(https://example.com/x.css);',
    '.hero { background: url(https://example.com/x.png); }',
    '@font-face { font-family: "Remote"; src: url(https://example.com/x.woff2) format("woff2"); }',
    'body { font-family: "Remote"; }',
  ].join('\n');
  const variants: Array<[string, Record<string, unknown>, boolean]> = [
    ['a stylesheet alone', { customCss: 'page.css' }, false],
    ['a stylesheet with a logo and font files', { customCss: 'page.css', logo: 'logo.svg', theme: { fontFile: 'text.woff2' } }, true],
  ];
  for (const [name, pub, withSubscribe] of variants) {
    const p = place(pub, (dir) => {
      writeFileSync(join(dir, 'page.css'), remote);
      writeFileSync(join(dir, 'text.woff2'), FONT);
      writeFileSync(join(dir, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>');
    });
    const config = p.load();
    p.cleanup();
    const style = pageStyleOf(config.public!)!;
    const logo = config.public!.logo ?? undefined;
    const s = await startPublicServer({
      host: '127.0.0.1', port: 0, status: () => model({ subscribe: withSubscribe }), style, ...(logo ? { logo } : {}),
      ...(withSubscribe ? { subscribe: { open: () => true, handle: () => 'ok' as const, trustProxy: false } } : {}),
    });
    try {
      const res = await fetch(`${s.url}/`);
      const html = await res.text();
      assert.ok(html.includes('@import url(https://example.com/x.css);'), `${name}: the lines are on the page as written`);
      const policy = res.headers.get('content-security-policy') ?? '';
      assert.match(policy, /(^|; )default-src 'none'(;|$)/, name);
      // @import is a style load, the background an image load, the font a font load.
      // Each may come from the page itself or from this listener, and from nowhere else.
      assert.deepEqual(sources(policy, 'style-src'), ["'unsafe-inline'"], `${name}: no host may serve a stylesheet`);
      for (const directive of ['img-src', 'font-src', 'connect-src', 'script-src', 'media-src', 'frame-src', 'object-src']) {
        for (const source of sources(policy, directive)) assert.ok(source === "'none'" || source === "'self'", `${name}: ${directive} allows ${source}`);
      }
      assert.deepEqual(sources(policy, 'script-src'), ["'none'"]);
      assert.doesNotMatch(policy, /https?:|\*|data:|blob:|unsafe-eval/, name);
      assert.doesNotMatch(html, /<meta http-equiv="content-security-policy"/i, 'the policy is a header, which markup cannot loosen');
    } finally { await s.close(); }
  }
});
