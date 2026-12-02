// Every example in the repository goes through the real parser, so an example can never rot:
// the example config files, the config snippets in README.md and AGENTS.md, and .env.example.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, parseConfig } from '../src/config.ts';
import { pageStyleOf } from '../src/public.ts';

const ROOT = join(import.meta.dirname, '..');
const read = (name: string) => readFileSync(join(ROOT, name), 'utf8');

/** A value for every `${env:NAME}` a text mentions, as a filled-in `.env` would give. */
function envFor(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const m of text.matchAll(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g)) env[m[1]!] = 'example-value';
  return env;
}

const EXAMPLES = readdirSync(ROOT).filter((f) => /^pinger\.config.*\.example\.json$/.test(f)).sort();

test('the repository has the three example configs this test is about', () => {
  assert.deepEqual(EXAMPLES, ['pinger.config.example.json', 'pinger.config.own-domain.example.json', 'pinger.config.public.example.json']);
});

for (const name of EXAMPLES) {
  test(`${name} loads through the real config loader`, () => {
    const config = loadConfig(join(ROOT, name), envFor(read(name)));
    assert.ok(config.checks.length >= 2);
    assert.match(config.alertTo, /\.example$/, 'an example never names an address that could be real');
  });
}

test('the plain example publishes nothing, and the public one uses every field under public', () => {
  const plain = loadConfig(join(ROOT, 'pinger.config.example.json'), { API_HEALTH_TOKEN: 'x' });
  assert.equal(plain.public, null, 'copying the plain example must not publish anything');
  const raw = JSON.parse(read('pinger.config.public.example.json')) as { public: Record<string, unknown> & { subscribers: Record<string, unknown> } };
  const loaded = loadConfig(join(ROOT, 'pinger.config.public.example.json'), { API_HEALTH_TOKEN: 'x' }).public!;
  // The example is the reference: a field the parser knows and the example lacks fails here.
  assert.deepEqual(Object.keys(raw.public).sort(), Object.keys(loaded).sort());
  // All but the two sender fields. They name a mailbox on a domain the owner has verified in
  // Molted, and a copied example must not make `setup` wait for a domain nobody owns. They
  // have an example of their own.
  const SENDER_FIELDS = ['mailbox', 'senderName'];
  assert.deepEqual(Object.keys(raw.public.subscribers).sort(), Object.keys(loaded.subscribers).filter((k) => !SENDER_FIELDS.includes(k)).sort());
  assert.equal(loaded.subscribers.mailbox, null);
  const own = loadConfig(join(ROOT, 'pinger.config.own-domain.example.json'), { API_HEALTH_TOKEN: 'x' });
  assert.equal(own.mailbox, 'alerts@updates.example.com');
  assert.equal(own.public!.subscribers.mailbox, 'status@updates.example.com');
  assert.equal(own.public!.subscribers.senderName, 'Acme status');
  assert.notEqual(own.mailbox!.split('@')[1], new URL(own.public!.pageUrl!).hostname, 'the mail domain and the name of the page are different names');
  assert.equal(loaded.logo!.contentType, 'image/svg+xml', 'the example logo is a real file in the repository');
  // The whole theme: every named setting but the two font files, which would need a font in the repository.
  const theme = (raw.public as unknown as { theme: Record<string, unknown> }).theme;
  assert.deepEqual(Object.keys(theme).sort(), Object.keys(loaded.theme!).filter((k) => k !== 'fontFile' && k !== 'headingFontFile').sort());
  assert.ok(loaded.customCss!.includes('linear-gradient'), 'the example stylesheet is a real file too, with the gradient the README shows');
  assert.ok(pageStyleOf(loaded)!.css.endsWith(loaded.customCss!));
});

/** The fenced `json` blocks of a document that are whole configs. */
function configBlocks(markdown: string): string[] {
  return [...markdown.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((b) => b.trimStart().startsWith('{') && b.includes('"checks"'));
}

for (const doc of ['README.md', 'AGENTS.md']) {
  test(`every whole config shown in ${doc} loads`, () => {
    const blocks = configBlocks(read(doc));
    assert.ok(blocks.length >= 2, `${doc} shows at least a private and a public config`);
    for (const block of blocks) {
      // The one placeholder the documents use for the developer's address.
      const raw = JSON.parse(block.replaceAll('DEVELOPER_ADDRESS', 'dev@example.com')) as Record<string, unknown>;
      // A snippet may leave out alertTo to show only the public part.
      const config = parseConfig({ alertTo: 'dev@example.com', ...raw }, envFor(block), { dir: ROOT });
      assert.ok(config.checks.length >= 1);
    }
  });
}

/** The variables each of the four places names. A variable in one and not in the others fails below. */
function variableLists(): { usage: string[]; compose: string[]; example: string[]; readme: string[]; read: string[] } {
  const cli = read('src/cli.ts');
  const environment = cli.slice(cli.indexOf('\nEnvironment\n'), cli.indexOf('Agents: read AGENTS.md'));
  const usage = [...environment.matchAll(/^ {2}([A-Z][A-Z0-9_]+) /gm)].map((m) => m[1]!);
  const compose = [...read('docker-compose.yml').matchAll(/\$\{([A-Z][A-Z0-9_]+)[:}]/g)].map((m) => m[1]!);
  const example = [...read('.env.example').matchAll(/^#? ?([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]!);
  const doc = read('README.md');
  const table = doc.slice(doc.indexOf('\nEnvironment variables:\n'), doc.indexOf('\n## Public status page'));
  const readme = [...table.matchAll(/^\| ((?:`[A-Z][A-Z0-9_]+`(?:, )?)+) \|/gm)].flatMap((m) => [...m[1]!.matchAll(/`([A-Z][A-Z0-9_]+)`/g)].map((x) => x[1]!));
  // What the code itself reads from the environment, in any source file.
  const read_ = readdirSync(join(ROOT, 'src')).filter((f) => f.endsWith('.ts'))
    .flatMap((f) => [...read(`src/${f}`).matchAll(/\benv\.([A-Z][A-Z0-9_]+)\b/g)].map((m) => m[1]!));
  return { usage, compose, example, readme, read: [...new Set(read_)] };
}

/** Values for `${env:NAME}` in the config. The names are the owner's, so no list of the tool's has them. */
const OWNERS_OWN = ['API_HEALTH_TOKEN'];
/**
 * Read by the code and left out of every list on purpose. The first is how often replies are
 * read, which only tests shorten. The second is Node's own, set by its test runner.
 */
const INTERNAL = ['PINGER_REPLY_POLL_SECONDS', 'NODE_TEST_CONTEXT'];

test('.env.example, the usage text and the README table name the same variables, and .env.example sets no value', () => {
  const v = variableLists();
  assert.ok(v.usage.includes('PINGER_TRUST_PROXY') && v.usage.length >= 10, 'the usage text was found');
  assert.ok(v.compose.includes('TUNNEL_TOKEN'));
  assert.ok(v.readme.includes('PINGER_PUBLIC_PUBLISH_PORT') && v.readme.length >= 10, 'the README table was found');
  assert.ok(v.read.includes('MOLTED_BASE_URL') && v.read.includes('PINGER_DATA_DIR'), 'the reads in the source were found');
  const missing = (from: string[], to: string[]) => [...new Set(from)].filter((n) => !to.includes(n));
  assert.deepEqual(missing([...v.usage, ...v.compose], v.example), [], 'named by the usage text or the compose file and missing from .env.example');
  assert.deepEqual(missing(v.example, [...v.usage, ...v.compose, ...OWNERS_OWN]), [], 'in .env.example, and neither the usage text nor the compose file knows it');
  assert.deepEqual(missing([...v.usage, ...v.compose], v.readme), [], 'missing from the "Environment variables" table in README.md');
  assert.deepEqual(missing(v.readme, [...v.usage, ...v.compose]), [], 'in the README table, and neither the usage text nor the compose file knows it');
  assert.deepEqual(missing(v.read, [...v.usage, ...INTERNAL]), [], 'read by the code and missing from the usage text');
  assert.deepEqual(missing(v.usage, v.read), [], 'in the usage text and read nowhere in the code');
  for (const line of read('.env.example').split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    assert.match(line, /^[A-Z][A-Z0-9_]*=$/, `a line that is not a comment sets a value: ${line.split('=')[0]}`);
  }
});

test('MOLTED_BASE_URL is described the same way everywhere: for testing against a stand-in, never for an install', () => {
  const cli = read('src/cli.ts');
  const lines = [
    /^ {2}MOLTED_BASE_URL .*$/m.exec(cli)?.[0] ?? '',
    /^\| `MOLTED_BASE_URL` .*$/m.exec(read('README.md'))?.[0] ?? '',
    /((?:^#.*\n)+)# MOLTED_BASE_URL=$/m.exec(read('.env.example'))?.[1] ?? '',
  ];
  for (const line of lines) assert.match(line, /stand-in/, `a description of MOLTED_BASE_URL does not say what it is for: ${JSON.stringify(line)}`);
  assert.match(read('AGENTS.md'), /MOLTED_BASE_URL/, 'AGENTS.md tells an agent what the variable is');
});

test('the stylesheet shown in README.md is the example file in the repository', () => {
  const shown = /```css\n([\s\S]*?)```/.exec(read('README.md'))?.[1];
  const file = read('branding/example.css');
  assert.ok(shown, 'README.md shows a stylesheet');
  assert.equal(shown, file.slice(file.indexOf('/* A gradient')), 'the worked example and the file are the same rules');
});
