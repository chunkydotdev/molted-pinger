// The `public` section and the per-check `public` block.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError, parseConfig } from '../src/config.ts';

const check = (over: Record<string, unknown> = {}) => ({ id: 'api', name: 'API', url: 'https://api.example.com/health', ...over });
const base = (pub: unknown, checks: unknown[] = [check({ public: { name: 'API' } })]) => ({ alertTo: 'dev@example.com', public: pub, checks });

test('without a public section the config has none, and no check is public', () => {
  const c = parseConfig({ alertTo: 'dev@example.com', checks: [check()] }, {});
  assert.equal(c.public, null);
  assert.equal(c.checks[0]!.public, null);
});

test('a public section gets the documented defaults', () => {
  const c = parseConfig(base({ title: 'Acme status' }), {});
  assert.deepEqual(c.public, { title: 'Acme status', description: null, url: null, liveStates: true, attribution: true, accent: null });
  assert.deepEqual(c.checks[0]!.public, { name: 'API', group: null });
});

test('every public field is read, and a check without the block stays private', () => {
  const c = parseConfig(
    base(
      { title: ' Acme status ', description: 'How Acme is doing.', url: 'https://acme.example', liveStates: false, attribution: false, accent: '#7C3AED' },
      [check({ public: { name: ' Payments ', group: ' Core ' } }), check({ id: 'internal', name: 'Internal' })],
    ),
    {},
  );
  assert.deepEqual(c.public, { title: 'Acme status', description: 'How Acme is doing.', url: 'https://acme.example/', liveStates: false, attribution: false, accent: '#7c3aed' });
  assert.deepEqual(c.checks[0]!.public, { name: 'Payments', group: 'Core' });
  assert.equal(c.checks[1]!.public, null);
});

test('a short hex accent is allowed', () => {
  assert.equal(parseConfig(base({ title: 'T', accent: '#abc' }), {}).public!.accent, '#abc');
});

test('public fields are never filled from the environment', () => {
  const c = parseConfig(base({ title: 'Acme ${env:TOKEN}', description: '${env:TOKEN}' }, [check({ public: { name: '${env:TOKEN}' } })]), { TOKEN: 'tv-secret-456' });
  assert.ok(!JSON.stringify([c.public, c.checks[0]!.public]).includes('tv-secret-456'));
  assert.equal(c.public!.title, 'Acme ${env:TOKEN}');
});

const ok = { title: 'Acme status' };
const bad: Array<[string, unknown, RegExp]> = [
  ['public not an object', base('yes'), /^public must be an object/],
  ['missing title', base({}), /^public\.title/],
  ['empty title', base({ title: '  ' }), /^public\.title/],
  ['title with a line break', base({ title: 'a\nb' }), /^public\.title/],
  ['title too long', base({ title: 'x'.repeat(81) }), /^public\.title.*80/],
  ['description not a string', base({ ...ok, description: 5 }), /^public\.description/],
  ['description too long', base({ ...ok, description: 'x'.repeat(301) }), /^public\.description.*300/],
  ['liveStates not a boolean', base({ ...ok, liveStates: 'no' }), /^public\.liveStates must be true or false/],
  ['attribution not a boolean', base({ ...ok, attribution: 0 }), /^public\.attribution must be true or false/],
  ['unknown public field', base({ ...ok, logo: 'x.png' }), /^public\.logo is not a known field/],
  ['url with a script scheme', base({ ...ok, url: 'javascript:alert(1)' }), /^public\.url/],
  ['url with a data scheme', base({ ...ok, url: 'data:text/html,<script>alert(1)</script>' }), /^public\.url/],
  ['url with another scheme', base({ ...ok, url: 'ftp://acme.example/' }), /^public\.url/],
  ['url that is not a url', base({ ...ok, url: 'acme.example' }), /^public\.url/],
  ['url with credentials', base({ ...ok, url: 'https://user:pw@acme.example/' }), /^public\.url/],
  ['url with a space', base({ ...ok, url: 'https://acme.example/" onclick="x' }), /^public\.url/],
  ['url with a line break', base({ ...ok, url: 'https://acme.example/\nx' }), /^public\.url/],
  ['url not a string', base({ ...ok, url: 7 }), /^public\.url/],
  ['accent that is a colour name', base({ ...ok, accent: 'red' }), /^public\.accent/],
  ['accent without the hash', base({ ...ok, accent: '7c3aed' }), /^public\.accent/],
  ['accent of the wrong length', base({ ...ok, accent: '#7c3aed00' }), /^public\.accent/],
  ['accent that closes the style', base({ ...ok, accent: '#fff;}</style><script>alert(1)</script>' }), /^public\.accent/],
  ['accent that is a css function', base({ ...ok, accent: 'url(https://evil.example/x)' }), /^public\.accent/],
  ['accent with a trailing line', base({ ...ok, accent: '#ffffff\n' }), /^public\.accent/],
  ['accent not a string', base({ ...ok, accent: 123456 }), /^public\.accent/],
  ['check public not an object', base(ok, [check({ public: true })]), /^checks\[0\]\.public must be an object/],
  ['check public without a name', base(ok, [check({ public: {} })]), /^checks\[0\]\.public\.name/],
  ['check public name too long', base(ok, [check({ public: { name: 'x'.repeat(101) } })]), /^checks\[0\]\.public\.name.*100/],
  ['check public group empty', base(ok, [check({ public: { name: 'A', group: '' } })]), /^checks\[0\]\.public\.group/],
  ['check public group too long', base(ok, [check({ public: { name: 'A', group: 'x'.repeat(61) } })]), /^checks\[0\]\.public\.group.*60/],
  ['unknown field in a check public block', base(ok, [check({ public: { name: 'A', order: 1 } })]), /^checks\[0\]\.public\.order is not a known field/],
  ['a public section with no public check', base(ok, [check()]), /^public needs at least one check with a public block/],
  ['a check public block without the public section', { alertTo: 'dev@example.com', checks: [check({ public: { name: 'A' } })] }, /^checks\[0\]\.public needs the top-level public section/],
  ['two components with one name in one group', base(ok, [check({ public: { name: 'A', group: 'G' } }), check({ id: 'b', public: { name: 'A', group: 'G' } })]), /^checks\[1\]\.public\.name must be unique/],
];
for (const [name, raw, re] of bad) {
  test(`public config error names the field: ${name}`, () => {
    assert.throws(() => parseConfig(raw, {}), (e: unknown) => e instanceof ConfigError && re.test(e.message));
  });
}

test('the same public name in two groups is fine', () => {
  const c = parseConfig(base(ok, [check({ public: { name: 'API', group: 'EU' } }), check({ id: 'b', public: { name: 'API', group: 'US' } })]), {});
  assert.equal(c.checks.length, 2);
});

test('a config error about a public field never quotes the value', () => {
  try {
    parseConfig(base({ ...ok, accent: 'zz-not-a-colour-zz' }), {});
    assert.fail('should throw');
  } catch (e) {
    assert.ok(e instanceof ConfigError);
    assert.ok(!e.message.includes('zz-not-a-colour-zz'), e.message);
  }
});

test('the example configs load: the plain one publishes nothing, the public one marks two of three checks', () => {
  const read = (name: string) => JSON.parse(readFileSync(join(import.meta.dirname, '..', name), 'utf8')) as unknown;
  const env = { API_HEALTH_TOKEN: 'x' };
  const plain = parseConfig(read('pinger.config.example.json'), env);
  assert.equal(plain.public, null);
  assert.ok(plain.checks.every((c) => c.public === null));
  const pub = parseConfig(read('pinger.config.public.example.json'), env);
  assert.equal(pub.public!.title, 'Acme status');
  assert.deepEqual(pub.checks.map((c) => c.public?.name ?? null), ['Website', 'API', null]);
});
