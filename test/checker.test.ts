import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { runCheck } from '../src/checker.ts';
import { closedPort, makeConfig, startTarget, type Target } from './helpers.ts';

let target: Target;
before(async () => { target = await startTarget(); });
after(async () => { await target.close(); });

function check(over: Record<string, unknown> = {}, env: Record<string, string> = {}) {
  return makeConfig({ checks: [{ id: 'api', name: 'API', url: `${target.url}/health`, ...over }] }, env).checks[0]!;
}

test('200 with the default expectation is ok, with a latency', async () => {
  target.mode = { status: 200, body: 'ok', delayMs: 0 };
  const r = await runCheck(check());
  assert.equal(r.result, 'ok');
  assert.equal(r.status, 200);
  assert.ok(r.latencyMs >= 0);
});

test('a wrong status is a fail that names the status', async () => {
  target.mode = { status: 500, body: 'boom', delayMs: 0 };
  const r = await runCheck(check());
  assert.equal(r.result, 'fail');
  assert.match(r.reason, /500/);
});

test('an expected non-2xx status is ok', async () => {
  target.mode = { status: 404, body: '', delayMs: 0 };
  assert.equal((await runCheck(check({ expect: { status: [404] } }))).result, 'ok');
});

test('missing body text is a fail, present body text is ok', async () => {
  target.mode = { status: 200, body: '{"status":"degraded"}', delayMs: 0 };
  const r = await runCheck(check({ expect: { bodyIncludes: '"status":"ok"' } }));
  assert.equal(r.result, 'fail');
  assert.match(r.reason, /body/);
  target.mode = { status: 200, body: '{"status":"ok"}', delayMs: 0 };
  assert.equal((await runCheck(check({ expect: { bodyIncludes: '"status":"ok"' } }))).result, 'ok');
});

test('a response slower than timeoutMs is a fail that says timeout', async () => {
  target.mode = { status: 200, body: 'ok', delayMs: 400 };
  const r = await runCheck(check({ timeoutMs: 100 }));
  assert.equal(r.result, 'fail');
  assert.match(r.reason, /timed out after 100 ms/);
});

test('a met expectation slower than slowMs is slow', async () => {
  target.mode = { status: 200, body: 'ok', delayMs: 120 };
  const r = await runCheck(check({ slowMs: 50 }));
  assert.equal(r.result, 'slow');
  assert.ok(r.latencyMs >= 100);
  assert.match(r.reason, /slower than 50 ms/);
});

test('connection refused is a fail with a short reason', async () => {
  const port = await closedPort();
  const c = makeConfig({ checks: [{ id: 'api', name: 'API', url: `http://127.0.0.1:${port}/` }] }).checks[0]!;
  const r = await runCheck(c);
  assert.equal(r.result, 'fail');
  assert.equal(r.status, null);
  assert.match(r.reason, /connection refused/);
});

test('method, resolved headers and body reach the endpoint', async () => {
  target.mode = { status: 200, body: 'ok', delayMs: 0 };
  target.hits.length = 0;
  await runCheck(check({ method: 'POST', headers: { Authorization: 'Bearer ${env:TOK}' }, body: 'ping' }, { TOK: 'abc' }));
  const hit = target.hits.at(-1)!;
  assert.equal(hit.method, 'POST');
  assert.equal(hit.headers.authorization, 'Bearer abc');
  assert.equal(hit.body, 'ping');
});
