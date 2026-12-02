import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError, parseConfig, statusMatches } from '../src/config.ts';
import { makeConfig } from './helpers.ts';

const base = () => ({ alertTo: 'dev@example.com', checks: [{ id: 'api', name: 'API', url: 'https://api.example.com/health' }] });

test('a minimal config gets the documented defaults', () => {
  const c = parseConfig(base(), {});
  assert.equal(c.alertTo, 'dev@example.com');
  assert.equal(c.limits.maxEmailsPerDay, 30);
  const k = c.checks[0]!;
  assert.deepEqual(
    { m: k.method, i: k.intervalSeconds, t: k.timeoutMs, s: k.slowMs, f: k.failAfter, r: k.recoverAfter, sa: k.slowAfter, rem: k.remindEveryMinutes },
    { m: 'GET', i: 60, t: 10000, s: 2000, f: 3, r: 2, sa: 3, rem: 360 },
  );
  assert.ok(statusMatches(k.expect.status, 204));
  assert.ok(!statusMatches(k.expect.status, 301));
});

test('defaults can be set once and overridden per check', () => {
  const c = parseConfig({ ...base(), defaults: { failAfter: 5, slowMs: 900 }, checks: [{ id: 'a', name: 'A', url: 'http://a.test/', failAfter: 1 }, { id: 'b', name: 'B', url: 'http://b.test/' }] }, {});
  assert.equal(c.checks[0]!.failAfter, 1);
  assert.equal(c.checks[1]!.failAfter, 5);
  assert.equal(c.checks[1]!.slowMs, 900);
});

test('expect.status takes codes and ranges', () => {
  const c = parseConfig({ ...base(), checks: [{ id: 'a', name: 'A', url: 'http://a.test/', expect: { status: [200, '3xx', 404] } }] }, {});
  const s = c.checks[0]!.expect.status;
  assert.ok(statusMatches(s, 200) && statusMatches(s, 302) && statusMatches(s, 404));
  assert.ok(!statusMatches(s, 201) && !statusMatches(s, 500));
});

const bad: Array<[string, unknown, RegExp]> = [
  ['not an object', [], /config must be a JSON object/],
  ['missing alertTo', { checks: base().checks }, /alertTo/],
  ['alertTo not an email', { ...base(), alertTo: 'nope' }, /alertTo/],
  ['no checks', { alertTo: 'a@b.co', checks: [] }, /checks/],
  ['bad id', { ...base(), checks: [{ id: 'Bad Id', name: 'x', url: 'http://a.test/' }] }, /checks\[0\]\.id/],
  ['duplicate id', { ...base(), checks: [{ id: 'a', name: 'x', url: 'http://a.test/' }, { id: 'a', name: 'y', url: 'http://b.test/' }] }, /checks\[1\]\.id.*unique/],
  ['missing name', { ...base(), checks: [{ id: 'a', url: 'http://a.test/' }] }, /checks\[0\]\.name/],
  ['bad url', { ...base(), checks: [{ id: 'a', name: 'x', url: 'ftp://a.test/' }] }, /checks\[0\]\.url/],
  ['interval under 10 seconds', { ...base(), checks: [{ id: 'a', name: 'x', url: 'http://a.test/', intervalSeconds: 5 }] }, /checks\[0\]\.intervalSeconds.*10/],
  ['default interval under 10 seconds', { ...base(), defaults: { intervalSeconds: 1 } }, /defaults\.intervalSeconds.*10/],
  ['bad status', { ...base(), checks: [{ id: 'a', name: 'x', url: 'http://a.test/', expect: { status: ['9xx'] } }] }, /checks\[0\]\.expect\.status/],
  ['bad method', { ...base(), checks: [{ id: 'a', name: 'x', url: 'http://a.test/', method: 'FETCH' }] }, /checks\[0\]\.method/],
  ['unknown field', { ...base(), checks: [{ id: 'a', name: 'x', url: 'http://a.test/', retries: 3 }] }, /checks\[0\]\.retries/],
  ['unknown top-level field', { ...base(), alertto: 'x' }, /alertto/],
  ['bad cap', { ...base(), limits: { maxEmailsPerDay: 0 } }, /limits\.maxEmailsPerDay/],
  ['reminder too often', { ...base(), defaults: { remindEveryMinutes: 5 } }, /defaults\.remindEveryMinutes/],
  ['header value not a string', { ...base(), checks: [{ id: 'a', name: 'x', url: 'http://a.test/', headers: { A: 1 } }] }, /checks\[0\]\.headers\.A/],
];
for (const [name, raw, re] of bad) {
  test(`config error names the field: ${name}`, () => {
    assert.throws(() => parseConfig(raw, {}), (e: unknown) => e instanceof ConfigError && re.test(e.message));
  });
}

test('${env:NAME} is replaced in url, header values and body', () => {
  const c = parseConfig(
    { ...base(), checks: [{ id: 'a', name: 'x', url: 'https://a.test/h?key=${env:Q_KEY}', method: 'POST', headers: { Authorization: 'Bearer ${env:TOKEN}' }, body: '{"t":"${env:TOKEN}"}' }] },
    { Q_KEY: 'qv-123', TOKEN: 'tv-456' },
  );
  const k = c.checks[0]!;
  assert.equal(k.url, 'https://a.test/h?key=qv-123');
  assert.equal(k.headers.Authorization, 'Bearer tv-456');
  assert.equal(k.body, '{"t":"tv-456"}');
});

test('a missing env var is an error that names the variable, never an empty string', () => {
  for (const env of [{}, { TOKEN: '' }]) {
    assert.throws(
      () => parseConfig({ ...base(), checks: [{ id: 'a', name: 'x', url: 'https://a.test/', headers: { Authorization: 'Bearer ${env:TOKEN}' } }] }, env),
      (e: unknown) => e instanceof ConfigError && /TOKEN/.test(e.message) && /checks\[0\]\.headers\.Authorization/.test(e.message),
    );
  }
});

test('the display url never carries a resolved value, a query string or userinfo', () => {
  const c = parseConfig(
    { ...base(), checks: [{ id: 'a', name: 'x', url: 'https://user:${env:PW}@${env:HOST}/h/${env:SEG}?key=${env:Q_KEY}' }] },
    { PW: 'pw-secret-1', HOST: 'a.test', SEG: 'seg-secret-2', Q_KEY: 'q-secret-3' },
  );
  const d = c.checks[0]!.displayUrl;
  for (const s of ['pw-secret-1', 'seg-secret-2', 'q-secret-3', 'user:']) assert.ok(!d.includes(s), `${d} leaks ${s}`);
  assert.match(d, /\$\{env:HOST\}/);
  // Values written straight into the config are hidden the same way.
  const lit = parseConfig({ ...base(), checks: [{ id: 'a', name: 'x', url: 'https://bob:literal-pw@a.test/h?api_key=literal-key#frag-secret' }] }, {});
  assert.equal(lit.checks[0]!.displayUrl, 'https://a.test/h');
  assert.equal(lit.checks[0]!.url, 'https://bob:literal-pw@a.test/h?api_key=literal-key#frag-secret');
});

test('a later config error does not print values resolved earlier', () => {
  const secret = 'tv-super-secret-456';
  try {
    parseConfig(
      { ...base(), checks: [{ id: 'a', name: 'x', url: 'https://a.test/${env:TOKEN}', headers: { A: 'x ${env:TOKEN}', B: '${env:MISSING}' } }, { id: 'a', name: 'dup', url: 'nope ${env:TOKEN}' }] },
      { TOKEN: secret },
    );
    assert.fail('should throw');
  } catch (e) {
    assert.ok(e instanceof ConfigError);
    assert.ok(!e.message.includes(secret), e.message);
    assert.match(e.message, /MISSING/);
  }
});

test('the two sender addresses are optional, and a config without them loads as before', () => {
  const plain = makeConfig();
  assert.equal(plain.mailbox, null);
  const pub = { title: 'Acme status' };
  const checks = [{ id: 'api', name: 'API', url: 'http://127.0.0.1:9/', public: { name: 'API' } }];
  const page = makeConfig({ public: pub, checks });
  assert.equal(page.public!.subscribers.mailbox, null);
  assert.equal(page.public!.subscribers.senderName, null);

  const both = makeConfig({ mailbox: 'Ops@Updates.Example.com', public: { ...pub, subscribers: { mailbox: ' status@updates.example.com ', senderName: ' Acme status page ' } }, checks });
  assert.equal(both.mailbox, 'ops@updates.example.com', 'kept lowercase, as Molted compares it');
  assert.equal(both.public!.subscribers.mailbox, 'status@updates.example.com');
  assert.equal(both.public!.subscribers.senderName, 'Acme status page');
});

test('a sender address that is not one plain address is an error that names its field', () => {
  const checks = [{ id: 'api', name: 'API', url: 'http://127.0.0.1:9/', public: { name: 'API' } }];
  for (const bad of ['', 'ops', 'ops@', '@updates.example.com', 'Acme <ops@updates.example.com>', 'a@b.example.com, c@d.example.com', 'ops@localhost', 'ops @updates.example.com', 42, null, ['ops@updates.example.com'], '${env:MAILBOX}']) {
    assert.throws(() => makeConfig({ mailbox: bad }), (e: Error) => e instanceof ConfigError && /^mailbox must be one email address/.test(e.message), `mailbox ${JSON.stringify(bad)}`);
    assert.throws(() => makeConfig({ public: { title: 'Acme status', subscribers: { mailbox: bad } }, checks }), (e: Error) => e instanceof ConfigError && /^public\.subscribers\.mailbox must be one email address/.test(e.message), `public.subscribers.mailbox ${JSON.stringify(bad)}`);
  }
  assert.throws(() => makeConfig({ public: { title: 'Acme status', subscribers: { senderName: 'x'.repeat(101) } }, checks }), /^ConfigError: public\.subscribers\.senderName must be one line of text, at most 100 characters/);
  assert.throws(() => makeConfig({ public: { title: 'Acme status', subscribers: { senderName: 'two\nlines' } }, checks }), /public\.subscribers\.senderName/);
  // An address in the environment would be a secret by declaration. A sender address is not one.
  assert.throws(() => makeConfig({ mailbox: '${env:MAILBOX}' }, { MAILBOX: 'ops@updates.example.com' }), /^ConfigError: mailbox must be one email address/);
});
