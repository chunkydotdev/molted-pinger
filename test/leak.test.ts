// Resolved ${env:} values must never show up anywhere a person or a log reader can see them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ConfigError, parseConfig } from '../src/config.ts';
import { runCheck } from '../src/checker.ts';
import { Store } from '../src/store.ts';
import { MoltedClient } from '../src/molted.ts';
import { Notifier } from '../src/notifier.ts';
import { Monitor } from '../src/daemon.ts';
import { buildStatus, startServer } from '../src/server.ts';
import { setLogSink } from '../src/log.ts';
import { FakeMolted } from './fake-molted.ts';
import { closedPort, startTarget, tmpDir } from './helpers.ts';

const SECRETS = { PATH_TOKEN: 'sek-path-7f3a91', QUERY_TOKEN: 'sek-query-22c4d0', HEADER_TOKEN: 'sek-header-9b1e55', BODY_TOKEN: 'sek-body-41aa07' };

test('resolved env values stay out of errors, logs, the database, emails, /api/status and the page', async () => {
  const target = await startTarget();
  const fake = new FakeMolted();
  await fake.start();
  const key = fake.seedKey({ plan: 'free' });
  const tmp = tmpDir();
  const logs: string[] = [];
  setLogSink((line) => logs.push(line));
  const dbPath = join(tmp.dir, 'pinger.db');
  const store = new Store(dbPath);
  try {
    const refused = await closedPort();
    const raw = {
      alertTo: 'dev@example.com',
      defaults: { failAfter: 1, recoverAfter: 1 },
      checks: [
        { id: 'http', name: 'Secret HTTP', url: `${target.url}/v1/\${env:PATH_TOKEN}/health?key=\${env:QUERY_TOKEN}`, method: 'POST', headers: { Authorization: 'Bearer ${env:HEADER_TOKEN}' }, body: '{"k":"${env:BODY_TOKEN}"}', expect: { bodyIncludes: 'never-there' } },
        { id: 'refused', name: 'Secret refused', url: `http://127.0.0.1:${refused}/\${env:PATH_TOKEN}?key=\${env:QUERY_TOKEN}`, headers: { 'X-Api-Key': '${env:HEADER_TOKEN}' } },
        { id: 'timeout', name: 'Secret timeout', url: `${target.url}/slow/\${env:PATH_TOKEN}`, timeoutMs: 100, headers: { 'X-Api-Key': '${env:HEADER_TOKEN}' } },
      ],
    };
    const config = parseConfig(raw, SECRETS);

    // The endpoint really gets the resolved values, so the test is not vacuous.
    target.mode = { status: 500, body: `echo ${SECRETS.HEADER_TOKEN} ${SECRETS.BODY_TOKEN}`, delayMs: 0 };
    const direct = await runCheck(config.checks[0]!);
    const hit = target.hits.at(-1)!;
    assert.ok(hit.url.includes(SECRETS.PATH_TOKEN) && hit.url.includes(SECRETS.QUERY_TOKEN));
    assert.equal(hit.headers.authorization, `Bearer ${SECRETS.HEADER_TOKEN}`);
    assert.ok(hit.body.includes(SECRETS.BODY_TOKEN));

    const molted = new MoltedClient({ baseUrl: fake.baseUrl, apiKey: key });
    const notifier = new Notifier({ config, store, molted });
    const monitor = new Monitor({ config, store, notifier });
    const results = [direct];
    for (const c of config.checks) {
      target.mode = c.id === 'timeout' ? { status: 200, body: 'x', delayMs: 300 } : { status: 500, body: `echo ${SECRETS.HEADER_TOKEN}`, delayMs: 0 };
      results.push(await monitor.runOne(c));
    }
    await notifier.flush();
    assert.equal(fake.queued().length, 3, 'three alerts went out');

    // A config error raised after values were resolved.
    let configError = '';
    try {
      parseConfig({ ...raw, checks: [...raw.checks, { id: 'x', name: 'bad url', url: 'not a url ${env:PATH_TOKEN}', headers: { A: '${env:HEADER_TOKEN}' } }] }, SECRETS);
    } catch (e) {
      assert.ok(e instanceof ConfigError);
      configError = e.message;
    }
    assert.match(configError, /checks\[3\]\.url/);

    const report = buildStatus({ config, store, now: Date.now() });
    const server = await startServer({ host: '127.0.0.1', port: 0, password: undefined, status: () => report });
    let api = '';
    let page = '';
    try {
      api = await (await fetch(`${server.url}/api/status`)).text();
      page = await (await fetch(`${server.url}/`)).text();
    } finally { await server.close(); }
    assert.match(api, /Secret HTTP/);

    store.close();
    const dbBytes = readdirSync(dirname(dbPath)).map((f) => readFileSync(join(dirname(dbPath), f)).toString('latin1')).join('\n');
    const surfaces: Record<string, string> = {
      'check results': JSON.stringify(results),
      'config error': configError,
      logs: logs.join('\n'),
      '/api/status': api,
      'status page': page,
      'database files': dbBytes,
      'emails sent to Molted': JSON.stringify(fake.sends),
      'requests to Molted': JSON.stringify(fake.requests.map((r) => [r.path, r.body])),
    };
    assert.ok(logs.length > 0, 'something was logged');
    for (const [where, text] of Object.entries(surfaces)) {
      for (const [name, value] of Object.entries(SECRETS)) {
        assert.ok(!text.includes(value), `${name} leaked into ${where}`);
      }
      assert.ok(!text.includes(key), `the Molted key leaked into ${where}`);
    }
  } finally {
    setLogSink(null);
    try { store.close(); } catch { /* already closed */ }
    await fake.close();
    await target.close();
    tmp.cleanup();
  }
});
