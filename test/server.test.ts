import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BindRefusedError, assertBindAllowed, startServer, type StatusReport } from '../src/server.ts';

const status = (name = 'API health'): StatusReport => ({
  generatedAt: '2026-11-27T12:00:00.000Z',
  checks: [{ id: 'api', name, url: 'https://api.example.com/health', status: 'down', lastResult: 'fail', lastLatencyMs: 55, lastReason: 'status 500', lastCheckedAt: '2026-11-27T11:59:00.000Z', mutedUntil: null, history: ['ok', 'fail', 'fail'], stale: false, staleMinutes: null, uptime: { day: null, week: null, month: null, quarter: null } }],
  recentIncidents: [],
  incidents: [{ ref: 'abc123', checkId: 'api', checkName: name, kind: 'down', openedAt: '2026-11-27T11:58:00.000Z', acknowledged: false }],
  alerting: { moltedReady: true, moltedWhy: null, outboxDepth: 0, lastError: null, lastSentAt: null, sentToday: 1, maxEmailsPerDay: 30, capReached: false },
});
const basic = (pw: string, user = 'pinger') => ({ authorization: `Basic ${Buffer.from(`${user}:${pw}`).toString('base64')}` });

test('loopback binds are allowed without a password', () => {
  for (const host of ['127.0.0.1', '127.0.0.2', '::1', 'localhost', '[::1]']) assert.doesNotThrow(() => assertBindAllowed(host, undefined), host);
});

test('any other bind address is refused without PINGER_PASSWORD', () => {
  for (const host of ['0.0.0.0', '::', '192.168.1.20', '10.0.0.1', 'example.com', '', '::ffff:10.0.0.1']) {
    assert.throws(() => assertBindAllowed(host, undefined), (e: unknown) => e instanceof BindRefusedError && /PINGER_PASSWORD/.test(e.message), host);
    assert.throws(() => assertBindAllowed(host, ''), BindRefusedError, `${host} with an empty password`);
    assert.doesNotThrow(() => assertBindAllowed(host, 'a-long-password'), host);
  }
});

test('startServer refuses to listen on 0.0.0.0 without a password', async () => {
  for (const password of [undefined, '']) {
    let started: Awaited<ReturnType<typeof startServer>> | null = null;
    let error: unknown = null;
    try {
      started = await startServer({ host: '0.0.0.0', port: 0, password, status });
    } catch (e) {
      error = e;
    }
    // Close it first if the guard is ever gone, so a broken guard fails the test instead of hanging it.
    if (started) await started.close();
    assert.equal(started, null, 'the server must not listen');
    assert.ok(error instanceof BindRefusedError);
  }
});

test('without a password on loopback every route is open', async () => {
  const s = await startServer({ host: '127.0.0.1', port: 0, password: undefined, status });
  try {
    const page = await fetch(`${s.url}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await page.text(), /API health/);
    const api = await fetch(`${s.url}/api/status`);
    assert.equal(api.status, 200);
    assert.equal(((await api.json()) as StatusReport).checks[0]!.status, 'down');
    assert.equal((await fetch(`${s.url}/healthz`)).status, 200);
    assert.equal((await fetch(`${s.url}/nope`)).status, 404);
    assert.equal((await fetch(`${s.url}/api/status`, { method: 'POST' })).status, 405);
  } finally { await s.close(); }
});

test('with a password every route but /healthz needs Basic auth', async () => {
  const s = await startServer({ host: '127.0.0.1', port: 0, password: 'correct horse', status });
  try {
    for (const path of ['/', '/api/status', '/nope', '/api/status?x=1', '/healthz/../api/status', '//api/status', '/healthz/x']) {
      const none = await fetch(`${s.url}${path}`);
      assert.equal(none.status, 401, `${path} without credentials`);
      assert.match(none.headers.get('www-authenticate') ?? '', /^Basic /);
      assert.ok(!(await none.text()).includes('API health'), `${path} leaks the page`);
      assert.equal((await fetch(`${s.url}${path}`, { headers: basic('wrong') })).status, 401, `${path} wrong password`);
      assert.equal((await fetch(`${s.url}${path}`, { headers: basic('correct horse ') })).status, 401);
      assert.equal((await fetch(`${s.url}${path}`, { headers: basic('') })).status, 401);
      assert.equal((await fetch(`${s.url}${path}`, { headers: { authorization: 'Bearer correct horse' } })).status, 401);
    }
    assert.equal((await fetch(`${s.url}/`, { headers: basic('correct horse') })).status, 200);
    assert.equal((await fetch(`${s.url}/`, { headers: basic('correct horse', 'anyone') })).status, 200);
    assert.equal((await fetch(`${s.url}/api/status`, { headers: basic('correct horse') })).status, 200);
    const hz = await fetch(`${s.url}/healthz`);
    assert.equal(hz.status, 200);
    assert.deepEqual(await hz.json(), { ok: true });
    assert.equal((await fetch(`${s.url}/healthz?x=1`)).status, 200);
  } finally { await s.close(); }
});

test('the page escapes names and reasons', async () => {
  const s = await startServer({ host: '127.0.0.1', port: 0, password: undefined, status: () => status('<script>alert(1)</script>') });
  try {
    const html = await (await fetch(`${s.url}/`)).text();
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  } finally { await s.close(); }
});

test('the page shows alerting trouble', async () => {
  const st = status();
  st.alerting = { ...st.alerting, moltedReady: false, moltedWhy: 'Sends are blocked', outboxDepth: 3, lastError: { at: '2026-11-27T11:59:30.000Z', message: 'Molted blocked the send (cooldown)' }, capReached: true };
  const s = await startServer({ host: '127.0.0.1', port: 0, password: undefined, status: () => st });
  try {
    const html = await (await fetch(`${s.url}/`)).text();
    assert.match(html, /3 emails waiting/);
    assert.match(html, /Molted blocked the send \(cooldown\)/);
    assert.match(html, /paused until midnight UTC/);
    assert.match(html, /Sends are blocked/);
  } finally { await s.close(); }
});

test('the page carries the Molted mark and says it is an open source molted.email tool', async () => {
  const s = await startServer({ host: '127.0.0.1', port: 0, password: undefined, status: () => status() });
  try {
    const html = await (await fetch(`${s.url}/`)).text();
    assert.match(html, /<svg[^>]*aria-label="Molted"/, 'the logo mark is inline');
    assert.match(html, /open source/i);
    assert.match(html, /<a[^>]+href="https:\/\/molted\.email\/?[^"]*"[^>]*rel="noreferrer noopener"/, 'links to molted.email without leaking the page URL');
    assert.match(html, /<a[^>]+href="https:\/\/github\.com\/chunkydotdev\/molted-pinger"[^>]*rel="noreferrer noopener"/);
  } finally { await s.close(); }
});

test('the page loads nothing from another host', async () => {
  const s = await startServer({ host: '127.0.0.1', port: 0, password: undefined, status: () => status() });
  try {
    const html = await (await fetch(`${s.url}/`)).text();
    assert.doesNotMatch(html, /\ssrc\s*=/i, 'no scripts, images or frames');
    assert.doesNotMatch(html, /@import|url\(\s*["']?(https?:)?\/\//i, 'no remote styles or fonts');
    assert.doesNotMatch(html, /<link\b/i);
    assert.doesNotMatch(html, /<script\b/i);
  } finally { await s.close(); }
});

test('the headline says what is wrong in words', async () => {
  const down = await startServer({ host: '127.0.0.1', port: 0, password: undefined, status: () => status() });
  const st = status();
  st.checks[0]!.status = 'up';
  st.incidents = [];
  const up = await startServer({ host: '127.0.0.1', port: 0, password: undefined, status: () => st });
  try {
    assert.match(await (await fetch(`${down.url}/`)).text(), /<h1[^>]*>[^<]*1 check is down/);
    assert.match(await (await fetch(`${up.url}/`)).text(), /<h1[^>]*>[^<]*Everything is up/);
  } finally { await down.close(); await up.close(); }
});

test('the page cannot scroll sideways: the wide glow is clipped at the root, not only at body', async () => {
  const s = await startServer({ host: '127.0.0.1', port: 0, password: undefined, status: () => status() });
  try {
    const html = await (await fetch(`${s.url}/`)).text();
    assert.match(html, /html \{[^}]*overflow-x: clip/);
  } finally { await s.close(); }
});
