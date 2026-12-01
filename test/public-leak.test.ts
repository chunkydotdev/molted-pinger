// The leak guard for the public status page. Everything private that the pinger holds is
// planted with a recognisable marker, and nothing with that marker may reach the public
// listener: not its HTML, not its JSON, not a response header, in any state.
//
// Every planted private string contains "zq". Nothing public does. So the guard has one
// catch-all (no "zq" anywhere) and a list of named needles for a readable failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { parseConfig, type Config } from '../src/config.ts';
import { buildPublicStatus, startPublicServer, type ComponentState } from '../src/public.ts';
import { buildStatus } from '../src/server.ts';
import { DAY_MS, Store, dayStartMs, utcDay } from '../src/store.ts';
import { tmpDir } from './helpers.ts';

const T0 = Date.UTC(2026, 10, 27, 12, 0, 0);
const ENV = { ZQ_PATH: 'zq-sek-path-51d0', ZQ_QUERY: 'zq-sek-query-88e2', ZQ_HEADER: 'zq-sek-header-07af', ZQ_BODY: 'zq-sek-body-c41b' };
const PRIVATE_LATENCY = 48_211;
// Daily history. The store keeps a median response time and the first and last result time
// of every day, for every check. None of it is public, and a hidden check's days least of all.
const DAY_MEDIAN = 73_519;
const HIDDEN_DAY_FAILS = 61_437;
const ago = (n: number) => utcDay(T0 - n * DAY_MS);
const DAY_FIRST_AT = dayStartMs(ago(10)) + 83_519;

const NEEDLES: Record<string, string> = {
  'the resolved path secret': ENV.ZQ_PATH,
  'the resolved query secret': ENV.ZQ_QUERY,
  'the resolved header secret': ENV.ZQ_HEADER,
  'the resolved body secret': ENV.ZQ_BODY,
  'the env reference as written': '${env:',
  'the name of an env variable': 'ZQ_HEADER',
  'a private hostname from a check url': 'zq-vault.internal.example',
  'a path of a check url': 'zq-private-path',
  'a query parameter of a check url': 'zqkey',
  'a literal query value of a check url': 'zq-tenant-9',
  'a header name': 'X-Zq-Auth',
  'a request body': 'zqbody',
  'an expected body text': 'zq-expected-text',
  'alertTo': 'zq-oncall@example.com',
  'the internal id of a public check': 'zq-int-ledger',
  'the internal name of a public check': 'ZQ ledger primary',
  'the id of a check that is not public': 'zq-hidden-admin',
  'the name of a check that is not public': 'ZQ hidden admin panel',
  'the url of a check that is not public': 'zq-admin.internal.example',
  'an error reason with a private hostname': 'zq-db-7.internal.example',
  'an incident ref': 'zqr3f1',
  'the ref of a closed incident': 'zqr3f2',
  'the ref of a hidden check incident': 'zqr3f3',
  'outbox contents': 'ZQ outbox body',
  'an outbox error': 'zq outbox error',
  'the last send error': 'ZQ blocked the send',
  'the Molted readiness message': 'ZQ workspace is on trial',
  'a processed message id': 'zq-message-id',
  'a response time': String(PRIVATE_LATENCY),
  'the median response time of a day': String(DAY_MEDIAN),
  'the failure count of a day of a check that is not public': String(HIDDEN_DAY_FAILS),
  'the time of the first result of a day': String(DAY_FIRST_AT),
};

type Scenario = 'up' | 'slow' | 'down' | 'stale' | 'never';
const EXPECTED: Record<Scenario, ComponentState> = { up: 'operational', slow: 'degraded', down: 'outage', stale: 'unknown', never: 'unknown' };

function rawConfig(pub: Record<string, unknown>) {
  return {
    alertTo: 'zq-oncall@example.com',
    defaults: { intervalSeconds: 60 },
    public: { title: 'Acme status', description: 'How Acme is doing.', url: 'https://acme.example/', accent: '#7c3aed', ...pub },
    checks: [
      {
        id: 'zq-int-ledger', name: 'ZQ ledger primary',
        url: 'https://zq-user:zq-userinfo-pw@zq-vault.internal.example/zq-private-path/${env:ZQ_PATH}/health?zqkey=${env:ZQ_QUERY}&tenant=zq-tenant-9',
        method: 'POST', headers: { 'X-Zq-Auth': 'Bearer ${env:ZQ_HEADER}' }, body: '{"zqbody":"${env:ZQ_BODY}"}',
        expect: { bodyIncludes: 'zq-expected-text' },
        public: { name: 'Payments', group: 'Core' },
      },
      { id: 'zq-int-search', name: 'ZQ search shard', url: 'https://zq-search.internal.example/zq-ping', public: { name: 'Search' } },
      { id: 'zq-hidden-admin', name: 'ZQ hidden admin panel', url: 'https://zq-admin.internal.example/zq-secret-admin?zqtoken=zq-literal-token' },
    ],
  };
}

/** A store that holds one of everything the private side knows, with the first public check in `scenario`. */
function plant(scenario: Scenario, pub: Record<string, unknown>): { config: Config; store: Store; cleanup: () => void } {
  const tmp = tmpDir();
  const dbPath = join(tmp.dir, 'pinger.db');
  const config = parseConfig(rawConfig(pub), ENV);
  const store = new Store(dbPath);
  const reason = 'connect ECONNREFUSED zq-db-7.internal.example:5432';
  const result = (kind: 'ok' | 'slow' | 'fail') => ({ result: kind, latencyMs: PRIVATE_LATENCY, reason, status: 200 });
  const [ledger, search, hidden] = ['zq-int-ledger', 'zq-int-search', 'zq-hidden-admin'];
  store.setMeta('daemon_started_at', scenario === 'never' ? T0 - 2_000 : T0 - 86_400_000);

  if (scenario === 'stale') {
    store.addResult(ledger, T0 - 600_000, result('ok'));
  } else if (scenario !== 'never') {
    const kind = scenario === 'up' ? 'ok' : scenario === 'slow' ? 'slow' : 'fail';
    for (let i = 3; i >= 1; i--) store.addResult(ledger, T0 - i * 5_000, result(kind));
    store.saveState(ledger, { status: scenario, failStreak: 0, slowStreak: 0, okStreak: 0 }, T0);
  }
  for (let i = 3; i >= 1; i--) store.addResult(search, T0 - i * 5_000, result('ok'));
  for (let i = 3; i >= 1; i--) store.addResult(hidden, T0 - i * 5_000, result('fail'));
  store.saveState(hidden, { status: 'down', failStreak: 3, slowStreak: 0, okStreak: 0 }, T0);
  store.setMute(ledger, T0 + 3_600_000, T0);

  const open = store.openIncident(ledger, 'down', 'ZQ ledger primary', T0 - 60_000);
  const closed = store.openIncident(ledger, 'slow', 'ZQ ledger primary', T0 - 7_200_000);
  store.updateIncident(closed.id, { closedAt: T0 - 3_600_000 });
  const other = store.openIncident(hidden, 'down', 'ZQ hidden admin panel', T0 - 60_000);
  store.updateIncident(open.id, { threadId: 'zq-thread-id', rootMessageId: '<zq-root@example.com>', ackedAt: T0 - 30_000 });
  const item = store.enqueue({ incidentId: open.id, checkId: ledger, event: 'opened', text: 'ZQ outbox body about zq-vault.internal.example', now: T0 });
  store.updateOutbox(item!.id, { lastError: 'zq outbox error', tries: 2 });
  store.setMeta('last_send_error', { at: T0 - 1_000, message: 'ZQ blocked the send (zq-cooldown)' });
  store.setMeta('molted_ready', { ready: false, why: 'ZQ workspace is on trial', at: T0 });
  store.markProcessed('zq-message-id', T0);

  // Daily history, the way a real install comes to hold it. Yesterday's raw results are
  // rolled up by the store itself, with the marked response time as their median.
  for (const id of [search, hidden]) {
    for (let hour = 0; hour < 24; hour++) store.addResult(id, dayStartMs(ago(1)) + hour * 3_600_000 + 1_000, { result: id === hidden ? 'fail' : 'ok', latencyMs: DAY_MEDIAN, reason, status: 200 });
  }
  assert.equal(store.rollupClosedDays(T0), 2);

  // Incident refs are random hex. Give them a marker, so the guard can look for them by name.
  const db = new DatabaseSync(dbPath);
  // Older days exist only as rollup rows, their raw results long pruned. Three weeks of them
  // for every check, the hidden one included, each row carrying the marked numbers.
  const addDay = db.prepare('INSERT INTO daily_rollups(check_id, day, results, fails, slow, median_ms, first_at, last_at, hours) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (let n = 30; n >= 10; n--) {
    const first = dayStartMs(ago(n)) + 83_519;
    addDay.run(ledger, ago(n), 1440, n === 20 ? 3 : 0, n === 15 ? 2 : 0, DAY_MEDIAN, first, first + 86_000_000, 24);
    addDay.run(search, ago(n), 1440, 0, 0, DAY_MEDIAN, first, first + 86_000_000, n === 12 ? 9 : 24);
    addDay.run(hidden, ago(n), HIDDEN_DAY_FAILS, HIDDEN_DAY_FAILS, 0, DAY_MEDIAN, first, first + 86_000_000, 24);
  }
  const setRef = db.prepare('UPDATE incidents SET ref = ?, subject = ? WHERE id = ?');
  setRef.run('zqr3f1', '[down] ZQ ledger primary #zqr3f1', open.id);
  setRef.run('zqr3f2', '[slow] ZQ ledger primary #zqr3f2', closed.id);
  setRef.run('zqr3f3', '[down] ZQ hidden admin panel #zqr3f3', other.id);
  db.close();

  return { config, store, cleanup: () => { store.close(); tmp.cleanup(); } };
}

function assertClean(where: string, text: string): void {
  for (const [what, needle] of Object.entries(NEEDLES)) {
    assert.ok(!text.includes(needle), `${what} (${needle}) leaked into ${where}`);
  }
  assert.doesNotMatch(text, /zq/i, `something private leaked into ${where}`);
}

/** Everything one response says: the status line, every header name and value, and the body. */
async function everything(res: Response): Promise<string> {
  const headers = [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join('\n');
  return `${res.status} ${res.statusText}\n${headers}\n\n${await res.text()}`;
}

test('the plants are real: the private report and the config carry every kind of private string', () => {
  const w = plant('down', {});
  try {
    const priv = JSON.stringify(buildStatus({ config: w.config, store: w.store, now: T0 }));
    for (const what of ['a private hostname from a check url', 'a path of a check url', 'the internal id of a public check', 'the internal name of a public check',
      'the id of a check that is not public', 'the name of a check that is not public', 'an error reason with a private hostname', 'an incident ref',
      'the ref of a closed incident', 'the ref of a hidden check incident', 'the last send error', 'the Molted readiness message', 'a response time']) {
      assert.ok(priv.includes(NEEDLES[what]!), `the private report should show ${what}, or the guard looks for a string that is nowhere`);
    }
    const held = JSON.stringify(w.config) + JSON.stringify(w.store.allOutbox());
    for (const what of ['the resolved path secret', 'the resolved query secret', 'the resolved header secret', 'the resolved body secret', 'a header name', 'a request body',
      'an expected body text', 'alertTo', 'outbox contents', 'an outbox error', 'a literal query value of a check url', 'the url of a check that is not public']) {
      assert.ok(held.includes(NEEDLES[what]!), `the config or the outbox should hold ${what}`);
    }
    assert.ok(w.store.isProcessed('zq-message-id'));
    // The daily history really holds the marked numbers, for the public checks and the hidden one.
    const days = (id: string) => JSON.stringify(w.store.dailyRollups(id, ago(89), ago(0)));
    assert.ok(days('zq-int-ledger').includes(NEEDLES['the median response time of a day']!), 'a public check has a median response time per day');
    assert.ok(days('zq-int-ledger').includes(NEEDLES['the time of the first result of a day']!), 'a day holds the time of its first result');
    assert.ok(days('zq-int-search').includes(`"day":"${ago(1)}"`) && days('zq-int-search').includes(String(DAY_MEDIAN)), 'the store rolled up yesterday itself, median included');
    assert.ok(days('zq-hidden-admin').includes(NEEDLES['the failure count of a day of a check that is not public']!), 'the hidden check has days too');
    assert.equal(w.store.dailyRollups('zq-hidden-admin', ago(89), ago(0)).length, 22);
  } finally { w.cleanup(); }
});

const FLAGS: Array<[string, Record<string, unknown>]> = [
  ['defaults', {}],
  ['liveStates off', { liveStates: false }],
  ['attribution off', { attribution: false }],
  ['liveStates and attribution off', { liveStates: false, attribution: false }],
];

for (const scenario of ['up', 'slow', 'down', 'stale', 'never'] as Scenario[]) {
  for (const [flagName, flags] of FLAGS) {
    test(`nothing private reaches the public listener: first component ${scenario}, ${flagName}`, async () => {
      const w = plant(scenario, flags);
      const server = await startPublicServer({ host: '127.0.0.1', port: 0, cacheMs: 0, status: () => buildPublicStatus({ config: w.config, store: w.store, now: T0 }) });
      try {
        // The model itself, before any rendering.
        const model = buildPublicStatus({ config: w.config, store: w.store, now: T0 });
        assertClean('the public model', JSON.stringify(model));
        // Not vacuous: the page is really showing the planted checks in the planted state.
        const payments = model.groups.flatMap((g) => g.components).find((c) => c.name === 'Payments');
        assert.equal(payments?.state, flags.liveStates === false ? 'operational' : EXPECTED[scenario]);
        // Not vacuous for the daily history either: with live states on, the planted days are on the page.
        const components = model.groups.flatMap((g) => g.components);
        assert.equal(components.length, 2, 'the hidden check has days in the store and is still not a component');
        if (flags.liveStates === false) {
          assert.deepEqual(components.map((c) => [c.history.length, c.uptime]), [[0, null], [0, null]]);
        } else {
          assert.equal(payments!.history.length, 90);
          assert.equal(payments!.history.filter((d) => d.state !== 'no_data').length, scenario === 'never' ? 21 : 22, 'three weeks of planted days, and today when it has results');
          assert.equal(payments!.history.find((d) => d.day === ago(20))!.failures, 3);
          assert.ok(payments!.uptime && payments!.uptime.days >= 21);
          const search = components.find((c) => c.name === 'Search')!;
          assert.equal(search.history.find((d) => d.day === ago(1))!.state, 'operational');
          assert.equal(search.history.find((d) => d.day === ago(12))!.partial, true);
        }

        const requests: Array<[string, string, RequestInit]> = [
          ['the public page', '/', {}],
          ['the public JSON', '/api/status', {}],
          ['the public JSON with a query', '/api/status?zqprobe=zq-int-ledger', {}],
          ['/healthz', '/healthz', {}],
          ['a HEAD of the page', '/', { method: 'HEAD' }],
          ['a 404 for a private id', '/zq-hidden-admin', {}],
          ['a 404 under /api', '/api/checks/zq-int-ledger', {}],
          ['a 405', '/api/status', { method: 'POST', body: 'zq-posted-body' }],
        ];
        for (const [where, path, init] of requests) {
          assertClean(`${where} (${scenario}, ${flagName})`, await everything(await fetch(`${server.url}${path}`, init)));
        }
        const html = await (await fetch(`${server.url}/`)).text();
        assert.match(html, /Payments/, 'the page shows the public name');
        assert.match(html, /Search/);
        if (flags.liveStates !== false) assert.match(html, new RegExp(`title="${ago(20)}, 99\\.79% up, 3 failures"`), 'the page shows the planted day in words');
      } finally {
        await server.close();
        w.cleanup();
      }
    });
  }
}

test('a failure while building the public status says nothing about why', async () => {
  const server = await startPublicServer({ host: '127.0.0.1', port: 0, cacheMs: 0, status: () => { throw new Error('zq-boom at zq-vault.internal.example'); } });
  try {
    for (const path of ['/', '/api/status']) {
      const res = await fetch(`${server.url}${path}`);
      assert.equal(res.status, 500);
      assertClean(`the 500 for ${path}`, await everything(res));
    }
  } finally { await server.close(); }
});
