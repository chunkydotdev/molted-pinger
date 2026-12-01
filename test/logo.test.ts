// The logo of the public status page: a local file named in `public.logo`, checked at start,
// held in memory and served by the public listener at one path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError, loadConfig, parseConfig } from '../src/config.ts';
import { LOGO_MAX_BYTES } from '../src/logo.ts';
import { buildPublicStatus, renderPublicPage, startPublicServer, type PublicStatus } from '../src/public.ts';
import { buildStatus, startServer } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { FakeMolted } from './fake-molted.ts';
import { startTarget, tmpDir } from './helpers.ts';

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');

// The smallest files that are what they say. Built here, so no binary lives in the repository.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from('IHDR'), Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89])]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), Buffer.from('JFIF\0'), Buffer.alloc(16)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([20, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(12)]);
const SVG = Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<!-- a mark -->\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="14" fill="#7c3aed"/></svg>\n');

/** A directory with a config file that names `logo`, and whatever files `files` puts beside it. */
function place(logo: unknown, files: (dir: string) => void = () => {}) {
  const tmp = tmpDir();
  const dir = join(tmp.dir, 'install');
  mkdirSync(dir);
  files(dir);
  const configPath = join(dir, 'pinger.config.json');
  writeFileSync(configPath, JSON.stringify({
    alertTo: 'dev@example.com',
    public: { title: 'Acme status', ...(logo === undefined ? {} : { logo }) },
    checks: [{ id: 'api', name: 'API check', url: 'http://127.0.0.1:9/health', public: { name: 'API' } }],
  }));
  return { dir, outside: tmp.dir, configPath, load: () => loadConfig(configPath, {}), cleanup: tmp.cleanup };
}

function refusal(p: ReturnType<typeof place>): string {
  try {
    p.load();
  } catch (err) {
    assert.ok(err instanceof ConfigError, 'a bad logo is a config error');
    return err.message;
  } finally {
    p.cleanup();
  }
  return assert.fail('the config loaded, and it should not have');
}

// ---- the config ---------------------------------------------------------------

test('without public.logo the config has no logo', () => {
  const p = place(undefined);
  try {
    assert.equal(p.load().public!.logo, null);
  } finally { p.cleanup(); }
});

for (const [name, file, bytes, type, ext, favicon] of [
  ['a PNG', 'logo.png', PNG, 'image/png', 'png', true],
  ['an SVG', 'brand/logo.svg', SVG, 'image/svg+xml', 'svg', true],
  ['a WebP', 'logo.webp', WEBP, 'image/webp', 'webp', false],
  ['a JPEG', 'logo.jpg', JPEG, 'image/jpeg', 'jpg', false],
  ['a JPEG named .jpeg', 'logo.JPEG', JPEG, 'image/jpeg', 'jpg', false],
] as Array<[string, string, Buffer, string, string, boolean]>) {
  test(`${name} beside the config is read once, with its type from its content and a path made from its hash`, () => {
    const p = place(file, (dir) => {
      mkdirSync(join(dir, 'brand'));
      writeFileSync(join(dir, file), bytes);
    });
    try {
      const logo = p.load().public!.logo!;
      assert.equal(logo.contentType, type);
      assert.ok(logo.body.equals(bytes));
      assert.equal(logo.path, `/logo-${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}.${ext}`);
      assert.equal(logo.favicon, favicon);
      // Nothing of where the file lives is kept.
      assert.deepEqual(Object.keys(logo).sort(), ['body', 'contentType', 'favicon', 'path']);
    } finally { p.cleanup(); }
  });
}

test('a logo of exactly 200 KB is taken', () => {
  const big = Buffer.concat([PNG, Buffer.alloc(LOGO_MAX_BYTES - PNG.length)]);
  assert.equal(LOGO_MAX_BYTES, 200 * 1024);
  const p = place('logo.png', (dir) => writeFileSync(join(dir, 'logo.png'), big));
  try {
    assert.equal(p.load().public!.logo!.body.length, LOGO_MAX_BYTES);
  } finally { p.cleanup(); }
});

test('a symlink that stays inside the config directory is followed', () => {
  const p = place('logo.svg', (dir) => {
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'assets', 'real.svg'), SVG);
    symlinkSync(join(dir, 'assets', 'real.svg'), join(dir, 'logo.svg'));
  });
  try {
    assert.ok(p.load().public!.logo!.body.equals(SVG));
  } finally { p.cleanup(); }
});

const put = (name: string, bytes: Buffer | string) => (dir: string) => writeFileSync(join(dir, name), bytes);

const REFUSED: Array<[string, unknown, (dir: string) => void, RegExp]> = [
  ['a file that does not exist', 'logo.png', () => {}, /^public\.logo names a file that does not exist/],
  ['a directory', 'logo.png', (dir) => mkdirSync(join(dir, 'logo.png')), /^public\.logo must be a file, not a directory/],
  ['a path that climbs out with ..', '../outside.png', (dir) => writeFileSync(join(dir, '..', 'outside.png'), PNG), /^public\.logo must be inside the directory of the config file/],
  // The same answer whether or not the file is there: the error must not say what exists outside.
  ['a path that climbs out to a file that does not exist', '../nothing-here.png', () => {}, /^public\.logo must be inside the directory of the config file/],
  ['a path that climbs out in the middle', 'brand/../../outside.png', (dir) => { mkdirSync(join(dir, 'brand')); writeFileSync(join(dir, '..', 'outside.png'), PNG); }, /^public\.logo must be inside the directory of the config file/],
  ['a symlink that leaves the config directory', 'logo.png', (dir) => { writeFileSync(join(dir, '..', 'outside.png'), PNG); symlinkSync(join(dir, '..', 'outside.png'), join(dir, 'logo.png')); }, /^public\.logo must be inside the directory of the config file/],
  ['a directory symlink that leaves the config directory', 'brand/outside.png', (dir) => { writeFileSync(join(dir, '..', 'outside.png'), PNG); symlinkSync(join(dir, '..'), join(dir, 'brand')); }, /^public\.logo must be inside the directory of the config file/],
  ['an absolute path', '/etc/logo.png', () => {}, /^public\.logo must be a path relative to the config file/],
  ['an https URL', 'https://example.com/logo.png', () => {}, /^public\.logo must be a local file, not a URL/],
  ['a protocol-relative URL', '//example.com/logo.png', () => {}, /^public\.logo must be a local file, not a URL/],
  ['a data URL', 'data:image/png;base64,iVBORw0KGgo=', () => {}, /^public\.logo must be a local file, not a URL/],
  ['a file URL', 'file:///etc/logo.png', () => {}, /^public\.logo must be a local file, not a URL/],
  ['text behind a .png name', 'logo.png', put('logo.png', 'not an image at all'), /^public\.logo is not a PNG image, although its name ends in \.png/],
  ['a JPEG behind a .png name', 'logo.png', put('logo.png', JPEG), /^public\.logo is not a PNG image/],
  ['a PNG behind a .svg name', 'logo.svg', put('logo.svg', PNG), /^public\.logo is not an SVG image/],
  ['an SVG behind a .webp name', 'logo.webp', put('logo.webp', SVG), /^public\.logo is not a WebP image/],
  ['a PNG behind a .jpg name', 'logo.jpg', put('logo.jpg', PNG), /^public\.logo is not a JPEG image/],
  ['an empty file', 'logo.png', put('logo.png', ''), /^public\.logo is not a PNG image/],
  ['a file one byte over 200 KB', 'logo.png', put('logo.png', Buffer.concat([PNG, Buffer.alloc(LOGO_MAX_BYTES + 1 - PNG.length)])), /^public\.logo must be at most 200 KB/],
  ['an HTML page behind a .svg name', 'logo.svg', put('logo.svg', '<html><body><svg xmlns="http://www.w3.org/2000/svg"></svg></body></html>'), /^public\.logo is not an SVG image/],
  ['plain text that mentions svg', 'logo.svg', put('logo.svg', 'this is an <svg> file, honest'), /^public\.logo is not an SVG image/],
  ['markup whose root is another element and whose last tag closes an svg', 'logo.svg', put('logo.svg', '<div><svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>'), /^public\.logo is not an SVG image/],
  ['an SVG with an empty internal subset in its document type', 'logo.svg', put('logo.svg', '<!DOCTYPE svg [ ]><svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>'), /^public\.logo is not an SVG image/],
  ['an svg element that never closes', 'logo.svg', put('logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/>'), /^public\.logo is not an SVG image/],
  ['an SVG with a document type that declares entities', 'logo.svg', put('logo.svg', '<!DOCTYPE svg [<!ENTITY a "aaaa">]><svg xmlns="http://www.w3.org/2000/svg">&a;</svg>'), /^public\.logo is not an SVG image/],
  ['an SVG that is not valid UTF-8', 'logo.svg', put('logo.svg', Buffer.concat([Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><!-- '), Buffer.from([0xff, 0xfe]), Buffer.from(' --></svg>')])), /^public\.logo is not an SVG image/],
  ['a type that is not allowed', 'logo.gif', put('logo.gif', 'GIF89a'), /^public\.logo must end in \.png, \.svg, \.webp, \.jpg or \.jpeg/],
  ['no extension', 'logo', put('logo', PNG), /^public\.logo must end in/],
  ['a number', 5, () => {}, /^public\.logo must be the path of an image file/],
  ['an empty string', '', () => {}, /^public\.logo must be the path of an image file/],
  ['a path with a line break', 'logo\n.png', () => {}, /^public\.logo must be the path of an image file/],
];

for (const [name, logo, files, expected] of REFUSED) {
  test(`public.logo refuses ${name}, and the error names the field`, () => {
    const p = place(logo, files);
    const dir = p.outside;
    const message = refusal(p);
    assert.match(message, expected);
    assert.ok(!message.includes(dir), 'the error does not print where the file system keeps things');
  });
}

test('public.logo needs a config file: a config that is only an object has no directory to look in', () => {
  const raw = { alertTo: 'dev@example.com', public: { title: 'T', logo: 'logo.png' }, checks: [{ id: 'a', name: 'A', url: 'http://127.0.0.1:9/', public: { name: 'A' } }] };
  assert.throws(() => parseConfig(raw, {}), (err: unknown) => err instanceof ConfigError && /^public\.logo /.test(err.message));
});

// ---- the model and the page -----------------------------------------------------

const LOGO_PATH = `/logo-${createHash('sha256').update(SVG).digest('hex').slice(0, 16)}.svg`;

function model(page: Partial<PublicStatus['page']> = {}, over: Partial<PublicStatus> = {}): PublicStatus {
  return {
    generatedAt: '2026-11-27T12:00:00.000Z',
    page: { title: 'Acme <status>', description: 'How Acme is doing.', url: 'https://acme.example/', accent: '#7c3aed', attribution: true, logo: null, ...page },
    overall: { state: 'operational', text: 'All systems operational' },
    groups: [{ name: null, components: [{ name: 'Website', state: 'operational', history: [], uptime: null }] }],
    incidents: [],
    subscribe: false,
    notices: null,
    ...over,
  };
}

test('the public model carries the path of the logo and nothing else about it', () => {
  const p = place('brand/logo.svg', (dir) => { mkdirSync(join(dir, 'brand')); writeFileSync(join(dir, 'brand', 'logo.svg'), SVG); });
  const store = new Store(':memory:');
  try {
    const config = p.load();
    const status = buildPublicStatus({ config, store, now: Date.UTC(2026, 10, 27, 12) });
    assert.equal(status.page.logo, LOGO_PATH);
    assert.ok(!JSON.stringify(status).includes('brand'), 'not the name of the directory');
    const none = buildPublicStatus({ config: { ...config, public: { ...config.public!, logo: null } }, store, now: Date.UTC(2026, 10, 27, 12) });
    assert.equal(none.page.logo, null);
  } finally { store.close(); p.cleanup(); }
});

test('with a logo the page shows it beside the title, at a fixed height, with the title as its alt text', () => {
  const html = renderPublicPage(model({ logo: LOGO_PATH }));
  assert.match(html, new RegExp(`<span class="brand"><img class="logo" src="${LOGO_PATH.replace('.', '\\.')}" alt="Acme &lt;status&gt;" height="28"><span>Acme &lt;status&gt;</span></span>`));
  assert.doesNotMatch(html, /<i class="dot">/, 'the logo takes the place of the accent dot');
  assert.match(html, /\.brand \.logo \{[^}]*height: 28px/);
  assert.equal((html.match(/<img\b/g) ?? []).length, 1);
  assert.doesNotMatch(html, /src="(?!\/logo-)/, 'the one image comes from this listener');
  assert.doesNotMatch(html, /https?:\/\/[^"]*logo/);
});

test('a PNG or SVG logo is also the favicon, a WebP or JPEG logo is not', () => {
  assert.match(renderPublicPage(model({ logo: LOGO_PATH })), new RegExp(`<link rel="icon" type="image/svg\\+xml" href="${LOGO_PATH.replace('.', '\\.')}">`));
  assert.match(renderPublicPage(model({ logo: '/logo-0123456789abcdef.png' })), /<link rel="icon" type="image\/png" href="\/logo-0123456789abcdef\.png">/);
  for (const path of ['/logo-0123456789abcdef.webp', '/logo-0123456789abcdef.jpg']) {
    const html = renderPublicPage(model({ logo: path }));
    assert.doesNotMatch(html, /<link\b/);
    assert.ok(html.includes(`src="${path}"`));
  }
});

// What this compares: the page with `logo: null` against the page from a model that has no
// `logo` field at all, and against the page with a logo after its three additions (the image,
// its style rule and the favicon link) are taken out again. It pins that a logo adds exactly
// those three things. It does not hold a copy of the page from before logos existed.
test('LOAD-BEARING: without a logo the page is the page with a logo minus exactly three things', () => {
  for (const over of [{}, { subscribe: true, notices: { waiting: 3, reason: 'daily_limit' as const } }]) {
    for (const page of [{}, { accent: null, attribution: false, url: null, description: null }]) {
      const without = renderPublicPage(model({ logo: null, ...page }, over));
      assert.match(without, /<span class="brand"><i class="dot"><\/i><span>Acme &lt;status&gt;<\/span><\/span>/);
      assert.doesNotMatch(without, /<img\b|<link\b|\ssrc\s*=|\.logo\b|rel="icon"/);
      // A model from before the field existed renders the same.
      const old = model(page, over);
      delete (old.page as { logo?: unknown }).logo;
      assert.equal(renderPublicPage(old), without);
      // And the page with a logo differs from it in exactly three places: the image, its style and the favicon.
      const withLogo = renderPublicPage(model({ logo: LOGO_PATH, ...page }, over));
      const stripped = withLogo
        .replace(`<img class="logo" src="${LOGO_PATH}" alt="Acme &lt;status&gt;" height="28">`, '<i class="dot"></i>')
        .replace(`<link rel="icon" type="image/svg+xml" href="${LOGO_PATH}">`, '')
        .replace(/\.brand \.logo \{[^}]*\}\n/, '');
      assert.equal(stripped, without);
    }
  }
});

test('the renderer does not trust the logo path it is handed', () => {
  for (const hostile of ['https://evil.example/logo.png', '//evil.example/logo.png', '/logo-0123456789abcdef.png" onerror="alert(1)', '/logo-0123456789abcdef.gif', '/logo-xyz.png', '/api/status', 'javascript:alert(1)', '/logo-0123456789abcdef.png?x=<script>', 7]) {
    const html = renderPublicPage(model({ logo: hostile as string }));
    assert.doesNotMatch(html, /<img\b|<link\b|evil|onerror|javascript:|<script/i, String(hostile));
    assert.match(html, /<i class="dot"><\/i>/);
  }
});

// ---- the listener ---------------------------------------------------------------

const logoOf = (body: Buffer, contentType: string, ext: string) => ({ path: `/logo-${createHash('sha256').update(body).digest('hex').slice(0, 16)}.${ext}`, contentType, body, favicon: ext === 'png' || ext === 'svg' });
const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

test('the public listener serves the logo at its one path, with its type, nosniff, a long cache life and a policy that forbids everything', async () => {
  for (const logo of [logoOf(SVG, 'image/svg+xml', 'svg'), logoOf(PNG, 'image/png', 'png')]) {
    const s = await startPublicServer({ host: '127.0.0.1', port: 0, status: () => model({ logo: logo.path }), logo });
    try {
      const res = await fetch(`${s.url}${logo.path}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), logo.contentType);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      assert.equal(res.headers.get('content-length'), String(logo.body.length));
      const csp = res.headers.get('content-security-policy') ?? '';
      assert.match(csp, /default-src 'none'/);
      assert.match(csp, /(^|; )sandbox(;|$)/, 'opened directly, the file runs nothing');
      assert.doesNotMatch(csp, /script-src|'self'|https?:|\*|unsafe-eval/, 'nothing is allowed back in');
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      assert.ok(Buffer.from(await res.arrayBuffer()).equals(logo.body));
      const head = await fetch(`${s.url}${logo.path}`, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get('content-type'), logo.contentType);
      assert.equal((await head.arrayBuffer()).byteLength, 0);
      // The page may load an image from this listener, and only because there is a logo.
      const page = await fetch(`${s.url}/`);
      assert.equal(page.headers.get('content-security-policy'), `${PAGE_CSP}; img-src 'self'`);
      assert.ok((await page.text()).includes(`src="${logo.path}"`));
      assert.equal((await fetch(`${s.url}/api/status`)).headers.get('content-security-policy'), PAGE_CSP);
    } finally { await s.close(); }
  }
});

test('the logo path serves that one file and nothing else', async () => {
  const logo = logoOf(SVG, 'image/svg+xml', 'svg');
  const hash = logo.path.slice(6, 22);
  const s = await startPublicServer({ host: '127.0.0.1', port: 0, status: () => model({ logo: logo.path }), logo });
  try {
    for (const path of ['/logo.svg', '/logo-.svg', `/logo-${hash}.png`, `/logo-${hash}`, `/logo-${hash}.svg/`, `/logo-${hash}.svg/x`, `/logo-${'0'.repeat(16)}.svg`, `/LOGO-${hash}.svg`, `//logo-${hash}.svg`,
      `/logo-${hash}.svg%00`, '/brand/logo.svg', '/pinger.config.json', '/logo-../pinger.config.json', `/logo-${hash}.svg/../pinger.config.json`, '/favicon.ico']) {
      const res = await fetch(`${s.url}${path}`);
      assert.equal(res.status, 404, path);
      assert.equal(await res.text(), 'Not found.\n', path);
    }
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await fetch(`${s.url}${logo.path}`, { method });
      assert.equal(res.status, 405, method);
    }
  } finally { await s.close(); }
});

test('LOAD-BEARING: a listener without a logo answers exactly as before logos existed', async () => {
  const s = await startPublicServer({ host: '127.0.0.1', port: 0, status: () => model() });
  try {
    const res = await fetch(`${s.url}${LOGO_PATH}`);
    assert.equal(res.status, 404);
    assert.equal(await res.text(), 'Not found.\n');
    const page = await fetch(`${s.url}/`);
    assert.equal(page.headers.get('content-security-policy'), PAGE_CSP);
    assert.equal(await page.text(), renderPublicPage(model()));
  } finally { await s.close(); }
});

test('the private server does not serve the logo', async () => {
  const p = place('logo.svg', put('logo.svg', SVG));
  const store = new Store(':memory:');
  const config = p.load();
  const priv = await startServer({ host: '127.0.0.1', port: 0, password: undefined, status: () => buildStatus({ config, store, now: Date.now() }) });
  try {
    assert.equal(config.public!.logo!.path, LOGO_PATH);
    for (const path of [LOGO_PATH, '/logo.svg']) {
      const res = await fetch(`${priv.url}${path}`);
      assert.equal(res.status, 404, path);
      assert.ok(!(await res.text()).includes('<svg'));
    }
    const text = await (await fetch(`${priv.url}/`)).text() + await (await fetch(`${priv.url}/api/status`)).text();
    assert.ok(!text.includes(LOGO_PATH) && !text.includes('logo.svg'), 'the private page does not mention it either');
  } finally { await priv.close(); store.close(); p.cleanup(); }
});

// ---- the commands -----------------------------------------------------------------

function cli(args: string[], env: Record<string, string>): { child: ReturnType<typeof spawn>; stderr: () => string; stdout: () => string; exited: Promise<number | null> } {
  const child = spawn(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH ?? '', NODE_TEST_CONTEXT: 'child', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  let stdout = '';
  child.stderr!.on('data', (d) => { stderr += d; });
  child.stdout!.on('data', (d) => { stdout += d; });
  return { child, stderr: () => stderr, stdout: () => stdout, exited: new Promise((resolve) => child.on('close', resolve)) };
}

test('check and run stop on a bad logo with a config error that names the field, before anything listens', async () => {
  const p = place('logo.png', put('logo.png', 'not an image'));
  try {
    const env = { PINGER_CONFIG: p.configPath, PINGER_DATA_DIR: join(p.dir, 'data'), PINGER_PORT: '0', PINGER_PUBLIC_PORT: '0' };
    const check = cli(['check', '--json'], env);
    assert.equal(await check.exited, 1);
    assert.match(check.stderr(), /^Config error\. public\.logo is not a PNG image/m);
    assert.equal(JSON.parse(check.stdout()).error, 'config_invalid');
    const run = cli(['run'], env);
    assert.equal(await run.exited, 1);
    assert.match(run.stderr(), /^Config error\. public\.logo is not a PNG image/m);
    assert.doesNotMatch(run.stderr(), /"event":"(started|public_started)"/);
  } finally { p.cleanup(); }
});

test('run serves the logo on the public port, and the private port does not have it', async () => {
  const target = await startTarget();
  const fake = new FakeMolted();
  await fake.start();
  const tmp = tmpDir();
  mkdirSync(join(tmp.dir, 'branding'));
  writeFileSync(join(tmp.dir, 'branding', 'logo.svg'), SVG);
  const configPath = join(tmp.dir, 'pinger.config.json');
  writeFileSync(configPath, JSON.stringify({
    alertTo: 'dev@example.com', public: { title: 'Acme status', logo: 'branding/logo.svg' },
    checks: [{ id: 'api', name: 'Internal API name', url: `${target.url}/health`, public: { name: 'API' } }],
  }));
  const run = cli(['run'], { PINGER_CONFIG: configPath, PINGER_DATA_DIR: join(tmp.dir, 'data'), PINGER_HOST: '127.0.0.1', PINGER_PORT: '0', PINGER_PUBLIC_PORT: '0', MOLTED_BASE_URL: fake.baseUrl, MOLTED_API_KEY: fake.seedKey() });
  try {
    const deadline = Date.now() + 15_000;
    while (!/"event":"public_started"/.test(run.stderr())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for the public listener\n${run.stderr()}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    const privateUrl = /"event":"started","url":"(http:\/\/127\.0\.0\.1:\d+)"/.exec(run.stderr())![1]!;
    const publicUrl = /"event":"public_started","url":"(http:\/\/127\.0\.0\.1:\d+)"/.exec(run.stderr())![1]!;
    const page = await (await fetch(`${publicUrl}/`)).text();
    assert.ok(page.includes(`<img class="logo" src="${LOGO_PATH}" alt="Acme status" height="28">`));
    const json = (await (await fetch(`${publicUrl}/api/status`)).json()) as PublicStatus;
    assert.equal(json.page.logo, LOGO_PATH);
    const logo = await fetch(`${publicUrl}${LOGO_PATH}`);
    assert.equal(logo.status, 200);
    assert.equal(logo.headers.get('content-type'), 'image/svg+xml');
    assert.ok(Buffer.from(await logo.arrayBuffer()).equals(SVG));
    assert.equal((await fetch(`${publicUrl}/branding/logo.svg`)).status, 404, 'the name of the file is not a route');
    assert.equal((await fetch(`${privateUrl}${LOGO_PATH}`)).status, 404);
    assert.ok(!run.stderr().includes('branding'), 'the log does not name the file');
    run.child.kill('SIGTERM');
    assert.equal(await run.exited, 0);
  } finally {
    run.child.kill('SIGKILL');
    await run.exited;
    await fake.close();
    await target.close();
    tmp.cleanup();
  }
});
