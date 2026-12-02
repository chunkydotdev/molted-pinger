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
  assert.deepEqual(c.public, { title: 'Acme status', description: null, url: null, liveStates: true, attribution: true, accent: null, logo: null, theme: null, customCss: null, pageUrl: null, subscribers: { enabled: false, listName: 'Acme status updates', holdSeconds: 120, noticesPerHour: 20, noticesPerDay: 50, confirmationsPerHour: 5, confirmationsPerDay: 10, alertReserveHour: 5, alertReserveDay: 10, alertReserveMonth: 20, mailbox: null, senderName: null } });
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
  assert.deepEqual(c.public, { title: 'Acme status', description: 'How Acme is doing.', url: 'https://acme.example/', liveStates: false, attribution: false, accent: '#7c3aed', logo: null, theme: null, customCss: null, pageUrl: null, subscribers: { enabled: false, listName: 'Acme status updates', holdSeconds: 120, noticesPerHour: 20, noticesPerDay: 50, confirmationsPerHour: 5, confirmationsPerDay: 10, alertReserveHour: 5, alertReserveDay: 10, alertReserveMonth: 20, mailbox: null, senderName: null } });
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
  ['unknown public field', base({ ...ok, skin: 'dark' }), /^public\.skin is not a known field/],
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
  const pub = parseConfig(read('pinger.config.public.example.json'), env, { dir: join(import.meta.dirname, '..') });
  assert.equal(pub.public!.title, 'Acme status');
  assert.deepEqual(pub.checks.map((c) => c.public?.name ?? null), ['Website', 'API', null]);
});

// ---- subscribers and pageUrl ---------------------------------------------------------

test('subscribers are off by default, with a list name from the title and budgets under the Free plan', () => {
  const s = parseConfig(base({ title: 'Acme status' }), {}).public!.subscribers;
  assert.deepEqual(s, { enabled: false, listName: 'Acme status updates', holdSeconds: 120, noticesPerHour: 20, noticesPerDay: 50, confirmationsPerHour: 5, confirmationsPerDay: 10, alertReserveHour: 5, alertReserveDay: 10, alertReserveMonth: 20, mailbox: null, senderName: null });
  // The defaults and the monitor's own cap of 30 fit into the Free plan together: 100 a day, 40 an hour.
  const cap = parseConfig(base({ title: 'Acme status' }), {}).limits.maxEmailsPerDay;
  assert.ok(s.confirmationsPerDay + s.noticesPerDay + cap <= 100);
  assert.ok(s.confirmationsPerHour + s.noticesPerHour <= 40 - 15, 'at least 15 an hour stay free for alerts');
  // A new Free workspace starts at 20 a day. The form alone can never take more than half of that.
  assert.ok(s.confirmationsPerDay <= 10);
});

test('every subscriber field is read', () => {
  const c = parseConfig(base({ title: 'Acme status', pageUrl: 'https://status.acme.example', subscribers: { enabled: true, listName: ' Acme incidents ', holdSeconds: 0, noticesPerHour: 200, noticesPerDay: 1000, confirmationsPerHour: 2, confirmationsPerDay: 4, alertReserveHour: 0, alertReserveDay: 3, alertReserveMonth: 500, mailbox: 'Status@Updates.Example.com', senderName: ' Acme status mail ' } }), {});
  assert.equal(c.public!.pageUrl, 'https://status.acme.example/');
  assert.deepEqual(c.public!.subscribers, { enabled: true, listName: 'Acme incidents', holdSeconds: 0, noticesPerHour: 200, noticesPerDay: 1000, confirmationsPerHour: 2, confirmationsPerDay: 4, alertReserveHour: 0, alertReserveDay: 3, alertReserveMonth: 500, mailbox: 'status@updates.example.com', senderName: 'Acme status mail' });
});

test('subscriber fields are validated like the rest of the config', () => {
  const bad = (subscribers: unknown, field: string, pub: Record<string, unknown> = {}) => {
    assert.throws(() => parseConfig(base({ title: 'T', subscribers, ...pub }), {}), (err: unknown) => err instanceof ConfigError && err.message.startsWith(field), `${JSON.stringify(subscribers)} should fail on ${field}`);
  };
  bad('yes', 'public.subscribers ');
  bad({ enabled: 'yes' }, 'public.subscribers.enabled');
  bad({ enable: true }, 'public.subscribers.enable ');
  bad({ listName: '' }, 'public.subscribers.listName');
  bad({ listName: 'a\nb' }, 'public.subscribers.listName');
  bad({ listName: 'x'.repeat(101) }, 'public.subscribers.listName');
  bad({ holdSeconds: -1 }, 'public.subscribers.holdSeconds');
  bad({ holdSeconds: 3601 }, 'public.subscribers.holdSeconds');
  bad({ holdSeconds: 1.5 }, 'public.subscribers.holdSeconds');
  bad({ noticesPerHour: 0 }, 'public.subscribers.noticesPerHour');
  bad({ noticesPerDay: '50' }, 'public.subscribers.noticesPerDay');
  bad({ confirmationsPerHour: 0 }, 'public.subscribers.confirmationsPerHour');
  bad({ confirmationsPerDay: 10_001 }, 'public.subscribers.confirmationsPerDay');
  bad({ noticesPerHour: 60, noticesPerDay: 50 }, 'public.subscribers.noticesPerHour');
  bad({ confirmationsPerHour: 11 }, 'public.subscribers.confirmationsPerHour');
  bad({ alertReserveHour: -1 }, 'public.subscribers.alertReserveHour');
  bad({ alertReserveDay: 2.5 }, 'public.subscribers.alertReserveDay');
  bad({ alertReserveDay: '10' }, 'public.subscribers.alertReserveDay');
  bad({ alertReserveMonth: 1_000_001 }, 'public.subscribers.alertReserveMonth');
  bad({ alertReserve: 10 }, 'public.subscribers.alertReserve ');
  for (const url of ['javascript:alert(1)', 'https://user:pw@status.example/', 'status.example', 'https://status.example/"x', 7]) bad({}, 'public.pageUrl', { pageUrl: url });
});

test('a config written before this slice still loads, with subscribers off', () => {
  const old = { alertTo: 'dev@example.com', public: { title: 'Acme status', description: 'x', url: 'https://acme.example/', liveStates: true, attribution: true, accent: '#7c3aed' }, checks: [check({ public: { name: 'API' } })] };
  const c = parseConfig(old, {});
  assert.equal(c.public!.subscribers.enabled, false);
  assert.equal(c.public!.pageUrl, null);
});

test('a config with subscribers written before the reserve existed loads unchanged and gets the default reserve', () => {
  const old = { alertTo: 'dev@example.com', public: { title: 'Acme status', subscribers: { enabled: true, listName: 'Acme status updates', holdSeconds: 120, noticesPerHour: 20, noticesPerDay: 50, confirmationsPerHour: 5, confirmationsPerDay: 10 } }, checks: [check({ public: { name: 'API' } })] };
  const s = parseConfig(old, {}).public!.subscribers;
  assert.deepEqual([s.alertReserveHour, s.alertReserveDay, s.alertReserveMonth], [5, 10, 20]);
  assert.equal(s.noticesPerDay, 50);
});

test('the example config with a public page switches subscribers on and stays valid', () => {
  const raw = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'pinger.config.public.example.json'), 'utf8'));
  const c = parseConfig(raw, { API_HEALTH_TOKEN: 'x' }, { dir: join(import.meta.dirname, '..') });
  assert.equal(c.public!.subscribers.enabled, true);
  assert.ok(c.public!.pageUrl);
});
