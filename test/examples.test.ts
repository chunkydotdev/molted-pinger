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

test('the repository has the two example configs this test is about', () => {
  assert.deepEqual(EXAMPLES, ['pinger.config.example.json', 'pinger.config.public.example.json']);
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
  assert.deepEqual(Object.keys(raw.public.subscribers).sort(), Object.keys(loaded.subscribers).sort());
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

test('.env.example names every variable the commands and the compose file read, and sets no value', () => {
  const example = read('.env.example');
  const usage = read('src/cli.ts');
  const environment = usage.slice(usage.indexOf('\nEnvironment\n'), usage.indexOf('Agents: read AGENTS.md'));
  const fromUsage = [...environment.matchAll(/^ {2}([A-Z][A-Z0-9_]+) /gm)].map((m) => m[1]!);
  assert.ok(fromUsage.includes('PINGER_TRUST_PROXY') && fromUsage.length >= 10, 'the usage text was found');
  const fromCompose = [...read('docker-compose.yml').matchAll(/\$\{([A-Z][A-Z0-9_]+)[:}]/g)].map((m) => m[1]!);
  assert.ok(fromCompose.includes('TUNNEL_TOKEN'));
  // MOLTED_BASE_URL points the client at another server. It is for tests, not for an install.
  for (const name of new Set([...fromUsage, ...fromCompose])) {
    if (name === 'MOLTED_BASE_URL') continue;
    assert.match(example, new RegExp(`^#? ?${name}=`, 'm'), `${name} is missing from .env.example`);
  }
  for (const line of example.split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    assert.match(line, /^[A-Z][A-Z0-9_]*=$/, `a line that is not a comment sets a value: ${line.split('=')[0]}`);
  }
});

test('the stylesheet shown in README.md is the example file in the repository', () => {
  const shown = /```css\n([\s\S]*?)```/.exec(read('README.md'))?.[1];
  const file = read('branding/example.css');
  assert.ok(shown, 'README.md shows a stylesheet');
  assert.equal(shown, file.slice(file.indexOf('/* A gradient')), 'the worked example and the file are the same rules');
});
