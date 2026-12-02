// The leak guard for the public status page. Everything private that the pinger holds is
// planted with a recognisable marker, and nothing with that marker may reach the public
// listener: not its HTML, not its JSON, not a response header, in any state.
//
// Every planted private string contains "zq". Nothing public does. So the guard has one
// catch-all (no "zq" anywhere) and a list of named needles for a readable failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseConfig, type Config } from '../src/config.ts';
import { publishPost, updatePost } from '../src/posts.ts';
import { buildPublicStatus, pageStyleOf, startPublicServer, type ComponentState } from '../src/public.ts';
import { buildStatus } from '../src/server.ts';
import { DAY_MS, Store, dayStartMs, utcDay } from '../src/store.ts';
import { harness, FAIL, type Harness } from './harness.ts';
import { tmpDir } from './helpers.ts';

const T0 = Date.UTC(2026, 10, 27, 12, 0, 0);
const ENV = { ZQ_PATH: 'zq-sek-path-51d0', ZQ_QUERY: 'zq-sek-query-88e2', ZQ_HEADER: 'zq-sek-header-07af', ZQ_BODY: 'zq-sek-body-c41b' };
const PRIVATE_LATENCY = 48_211;
// Daily history. The store keeps a median response time and the first and last result time
// of every day, for every check. None of it is public, and a hidden check's days least of all.
// Seven digits each: a random hex id on the page must not be able to contain one by chance.
const DAY_MEDIAN = 7_351_946;
const HIDDEN_DAY_FAILS = 6_143_752;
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
  'the thread id of an incident that has a post': 'zq-thread-id',
  'the root message id of an incident that has a post': 'zq-root@example.com',
  'the id of the reply message a post was made from': 'zq-publish-message-id',
  'the ref of an incident whose post was made by reply': 'zqr7a1',
  'the thread id of an incident whose post was made by reply': 'zq-thread-77aa',
  'a private line under an ack': 'zq-private-note',
  'a reply that is not a command': 'zq-garbage',
  'a forged publish with a DMARC fail': 'zq-forged-dmarc-fail',
  'a forged publish from a stranger': 'zq-forged-stranger',
  'the address of that stranger': 'zq-mallory@evil.test',
  'a forged publish with no authentication results': 'zq-forged-noauth',
  'a forged update': 'zq-forged-update',
  'the second line of a publish reply': 'zq-second-line',
  'outbox contents': 'ZQ outbox body',
  'an outbox error': 'zq outbox error',
  'the last send error': 'ZQ blocked the send',
  'the Molted readiness message': 'ZQ workspace is on trial',
  'a processed message id': 'zq-message-id',
  'a response time': String(PRIVATE_LATENCY),
  'the median response time of a day': String(DAY_MEDIAN),
  'the failure count of a day of a check that is not public': String(HIDDEN_DAY_FAILS),
  'the time of the first result of a day': String(DAY_FIRST_AT),
  'the directory the logo file is in': 'zq-brand-assets',
  'the name of the logo file': 'zq-mark-file',
  'the name of the stylesheet file': 'zq-sheet-file',
  'the name of the font file': 'zq-font-file',
  'the name of the heading font file': 'zq-heading-file',
};

// The logo. Its bytes are public, and where it lives on disk is not: the directory and the
// file name are marked, and so is the temporary directory that stands in for the install.
const LOGO_FILE = 'zq-brand-assets/zq-mark-file.svg';
// The stylesheet and the fonts, the same way: what is in them is public, where they live is not.
const CSS_FILE = 'zq-brand-assets/zq-sheet-file.css';
const CSS_TEXT = '.hero h1 { letter-spacing: 0; } /* PUBCSS-5512 */\n';
const FONT_FILE = 'zq-brand-assets/zq-font-file.woff2';
const HEADING_FILE = 'zq-brand-assets/zq-heading-file.woff2';
const fontBytes = (fill: number) => { const b = Buffer.alloc(64, fill); b.write('wOF2', 0, 'latin1'); b.writeUInt32BE(64, 8); return b; };
const THEME = { customCss: CSS_FILE, theme: { background: '#ffffff', text: '#111111', fontFile: FONT_FILE, headingFontFile: HEADING_FILE } };
const LOGO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#7c3aed"/></svg>';

type Scenario = 'up' | 'slow' | 'down' | 'stale' | 'never';
// The first public component has an open post that says "degraded" (see `plant`). With live states
// it shows the worse of that and what the monitor sees. Without, it shows the post.
const EXPECTED: Record<Scenario, ComponentState> = { up: 'degraded', slow: 'degraded', down: 'outage', stale: 'degraded', never: 'degraded' };

// What the owner published is public by design. These markers must appear, escaped, and only where a post goes.
const PUBLIC_TITLE = 'PUBTITLE-4410 <Payments> & "cards"';
const PUBLIC_TEXT = 'PUBMARK-7781 <b>bold</b> & "quoted" https://example.com/?a=1&b=2';
const PUBLIC_DONE = 'PUBDONE-9902 fixed';
const escHtml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const count = (hay: string, needle: string) => hay.split(needle).length - 1;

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
function plant(scenario: Scenario, pub: Record<string, unknown>): { config: Config; store: Store; dir: string; cleanup: () => void } {
  const tmp = tmpDir();
  const dbPath = join(tmp.dir, 'pinger.db');
  mkdirSync(join(tmp.dir, 'zq-brand-assets'));
  writeFileSync(join(tmp.dir, LOGO_FILE), LOGO_SVG);
  writeFileSync(join(tmp.dir, CSS_FILE), CSS_TEXT);
  writeFileSync(join(tmp.dir, FONT_FILE), fontBytes(1));
  writeFileSync(join(tmp.dir, HEADING_FILE), fontBytes(2));
  const config = parseConfig(rawConfig(pub), ENV, { dir: tmp.dir });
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

  // Posts. An open one behind the open incident (the one with the thread), a resolved one behind the
  // closed incident, and an attempt to post for the check that is not public, which must be refused.
  const posted = publishPost(store, config, { checkIds: [ledger], impact: 'degraded', title: PUBLIC_TITLE, text: PUBLIC_TEXT, now: T0 - 50_000, source: 'reply', incident: open, messageId: 'zq-publish-message-id' });
  assert.ok(posted.ok, 'the open post was stored');
  const past = publishPost(store, config, { checkIds: [ledger], impact: 'outage', now: T0 - 7_000_000, source: 'cli', incident: closed });
  assert.ok(past.ok, 'the past post was stored');
  assert.ok(updatePost(store, { publicId: past.post.publicId, status: 'resolved', text: PUBLIC_DONE, now: T0 - 3_500_000, source: 'cli' }).ok);
  assert.equal(publishPost(store, config, { checkIds: [hidden], impact: 'outage', text: 'zq hidden post', now: T0, source: 'cli' }).ok, false, 'a check that is not public cannot be posted about');

  return { config, store, dir: tmp.dir, cleanup: () => { store.close(); tmp.cleanup(); } };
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

/** The owner's own words are on the page, escaped, exactly where a post goes. This is also what proves the page shows posts at all. */
function assertPostsShown(model: ReturnType<typeof buildPublicStatus>, html: string, json: string): void {
  assert.equal(model.incidents.length, 2, 'one open post and one resolved post');
  const [open, past] = model.incidents;
  assert.equal(open!.resolvedAt, null);
  assert.ok(past!.resolvedAt);
  for (const post of model.incidents) {
    assert.match(post.id, /^[0-9a-f]{12}$/, 'a public id is random hex and nothing else');
    for (const u of post.updates) assert.match(u.id, /^[0-9a-f]{16}$/);
    assert.deepEqual(post.components, ['Payments']);
  }
  assert.equal(open!.title, PUBLIC_TITLE);
  assert.deepEqual(open!.updates.map((u) => u.text), [PUBLIC_TEXT]);
  assert.equal(past!.updates[0]!.text, PUBLIC_DONE);
  for (const marker of [PUBLIC_TITLE, PUBLIC_TEXT, PUBLIC_DONE]) {
    assert.equal(count(html, escHtml(marker)), 1, `the page shows ${marker} once, escaped`);
    assert.equal(count(json, JSON.stringify(marker)), 1, `the JSON carries ${marker} once`);
  }
  assert.equal(count(html, 'PUBMARK-7781'), 1);
  assert.ok(!html.includes('<b>bold</b>'), 'published markup is never live');
  assert.doesNotMatch(html, /<a\b[^>]*example\.com\/\?a=1/, 'a published address is never a link');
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
    // The post is really tied to the incident whose ref, thread and reply message the guard looks for.
    const linked = w.store.openIncidents().find((i) => i.ref === 'zqr3f1')!;
    assert.equal(linked.threadId, 'zq-thread-id');
    assert.equal(linked.rootMessageId, `<${NEEDLES['the root message id of an incident that has a post']}>`);
    assert.ok(w.store.openPostForIncident(linked.id), 'the open incident has an open post');
    assert.ok(w.store.hasUpdateFromMessage('zq-publish-message-id'));
  } finally { w.cleanup(); }
  // The logo: the config as written names the marked directory and file, the file is really there,
  // and the loaded config holds its bytes.
  const l = plant('up', { logo: LOGO_FILE });
  try {
    const written = JSON.stringify(rawConfig({ logo: LOGO_FILE }));
    assert.ok(written.includes(NEEDLES['the directory the logo file is in']!) && written.includes(NEEDLES['the name of the logo file']!));
    assert.equal(readFileSync(join(l.dir, LOGO_FILE), 'utf8'), LOGO_SVG);
    assert.equal(l.config.public!.logo!.body.toString('utf8'), LOGO_SVG);
    assert.match(l.dir, /pinger-test-/);
  } finally { l.cleanup(); }
  // The theme: the config as written names the three marked files, and the loaded config holds what is in them.
  const t = plant('up', { ...THEME, logo: LOGO_FILE });
  try {
    const written = JSON.stringify(rawConfig(THEME));
    for (const what of ['the name of the stylesheet file', 'the name of the font file', 'the name of the heading font file']) assert.ok(written.includes(NEEDLES[what]!), what);
    assert.equal(t.config.public!.customCss, CSS_TEXT);
    assert.ok(t.config.public!.theme!.fontFile!.body.equals(fontBytes(1)));
    assert.ok(t.config.public!.theme!.headingFontFile!.body.equals(fontBytes(2)));
  } finally { t.cleanup(); }
});

const FLAGS: Array<[string, Record<string, unknown>]> = [
  ['defaults', {}],
  ['liveStates off', { liveStates: false }],
  ['attribution off', { attribution: false }],
  ['liveStates and attribution off', { liveStates: false, attribution: false }],
  ['a logo', { logo: LOGO_FILE }],
  ['a logo, a theme with two font files and a stylesheet', { logo: LOGO_FILE, ...THEME }],
];

for (const scenario of ['up', 'slow', 'down', 'stale', 'never'] as Scenario[]) {
  for (const [flagName, flags] of FLAGS) {
    test(`nothing private reaches the public listener: first component ${scenario}, ${flagName}`, async () => {
      const w = plant(scenario, flags);
      const logo = w.config.public!.logo;
      const server = await startPublicServer({ host: '127.0.0.1', port: 0, cacheMs: 0, status: () => buildPublicStatus({ config: w.config, store: w.store, now: T0 }), ...(logo ? { logo } : {}), style: pageStyleOf(w.config.public!) });
      const style = pageStyleOf(w.config.public!);
      try {
        // The model itself, before any rendering.
        const model = buildPublicStatus({ config: w.config, store: w.store, now: T0 });
        assertClean('the public model', JSON.stringify(model));
        // Not vacuous: the page is really showing the planted checks in the planted state.
        const payments = model.groups.flatMap((g) => g.components).find((c) => c.name === 'Payments');
        assert.equal(payments?.state, flags.liveStates === false ? 'degraded' : EXPECTED[scenario]);
        assertPostsShown(model, await (await fetch(`${server.url}/`)).text(), await (await fetch(`${server.url}/api/status`)).text());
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
          ['a 404 for the logo by its file name', `/${LOGO_FILE}`, {}],
          ['a 404 for the logo by its bare name', '/zq-mark-file.svg', {}],
          ['a 404 for the stylesheet by its file name', `/${CSS_FILE}`, {}],
          ['a 404 for the stylesheet by its bare name', '/zq-sheet-file.css', {}],
          ['a 404 for a font by its file name', `/${FONT_FILE}`, {}],
          ['a 404 for a font by its bare name', '/zq-heading-file.woff2', {}],
          ...(style ? style.fonts.flatMap((f): Array<[string, string, RequestInit]> => [['a font', f.path, {}], ['a HEAD of a font', f.path, { method: 'HEAD' }], ['a 405 on a font', f.path, { method: 'POST', body: FONT_FILE }]]) : []),
          ...(logo ? [['the logo', logo.path, {}], ['a HEAD of the logo', logo.path, { method: 'HEAD' }], ['a 405 on the logo', logo.path, { method: 'POST', body: LOGO_FILE }]] as Array<[string, string, RequestInit]> : []),
        ];
        for (const [where, path, init] of requests) {
          const said = await everything(await fetch(`${server.url}${path}`, init));
          assertClean(`${where} (${scenario}, ${flagName})`, said);
          assert.ok(!said.includes(w.dir), `the directory of the install leaked into ${where}`);
        }
        assert.ok(!JSON.stringify(model).includes(w.dir), 'the directory of the install leaked into the public model');
        const html = await (await fetch(`${server.url}/`)).text();
        // Not vacuous for the logo: with one, the page shows it and the listener serves its bytes.
        if (logo) {
          assert.ok(html.includes(`<img class="logo" src="${logo.path}"`), 'the page shows the logo');
          const served = await fetch(`${server.url}${logo.path}`);
          assert.equal(served.status, 200);
          assert.equal(await served.text(), LOGO_SVG);
        } else {
          assert.doesNotMatch(html, /<img\b/);
        }
        // Not vacuous for the theme: with one, the page carries the stylesheet and names both fonts, and the listener serves them.
        if (style) {
          assert.equal(count(html, 'PUBCSS-5512'), 1, 'the stylesheet is on the page');
          assert.equal(style.fonts.length, 2);
          for (const f of style.fonts) {
            assert.ok(html.includes(`url(${f.path})`), 'the page names the font');
            const served = await fetch(`${server.url}${f.path}`);
            assert.equal(served.status, 200);
            assert.ok(Buffer.from(await served.arrayBuffer()).equals(f.body));
          }
        } else {
          assert.doesNotMatch(html, /PUBCSS|@font-face/);
        }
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

// ---- posts made by reply ----------------------------------------------------------------
//
// The same guard for the reply path: a real incident with a real thread on the fake Molted, the
// owner's ack and small talk in it, forged publishing commands in it, and real publishing
// commands in it. Only the first line of a real publishing command may reach the public side.

const REPLY_PUBLISH = 'PUBMARK-REPLY-31 <i>we are on it</i> & more';
const REPLY_UPDATE = 'PUBMARK-UPDATE-32 a fix is out';
const REPLY_RESOLVE = 'PUBMARK-RESOLVE-33 all good';

async function replyWorld(pub: Record<string, unknown>): Promise<{ h: Harness; say: (text: string, over?: Record<string, unknown>) => Promise<number>; privateStrings: () => string[] }> {
  const h = await harness({
    alertTo: 'zq-oncall@example.com',
    public: { title: 'Acme status', ...pub },
    checks: [
      { id: 'zq-int-ledger', name: 'ZQ ledger primary', url: 'http://127.0.0.1:9/zq-private-path', public: { name: 'Payments' } },
      { id: 'zq-hidden-admin', name: 'ZQ hidden admin panel', url: 'http://127.0.0.1:9/zq-secret-admin' },
    ],
  });
  await h.feed([FAIL, FAIL, FAIL]);
  const inc = h.store.getOpenIncident('zq-int-ledger')!;
  // Give the incident's ref and its thread id a marker, so the guard can look for them by name.
  const oldThread = h.store.getIncident(inc.id)!.threadId!;
  const thread = h.fake.threads.get(oldThread)!;
  h.fake.threads.delete(oldThread);
  thread.id = 'zq-thread-77aa';
  for (const m of thread.messages) m.threadId = thread.id;
  h.fake.threads.set(thread.id, thread);
  h.store.updateIncident(inc.id, { threadId: thread.id });
  const db = new DatabaseSync(h.dbPath);
  db.prepare('UPDATE incidents SET ref = ? WHERE id = ?').run('zqr7a1', inc.id);
  db.close();

  const say = async (text: string, over: Record<string, unknown> = {}) => {
    h.fake.addInbound(thread.id, { from: 'zq-oncall@example.com', text, ...over });
    const applied = await h.poller.poll();
    await h.notifier.flush();
    h.clock.advance(60_000);
    return applied;
  };
  // Ids Molted made up, which are private too: message ids, Message-ID headers, the mailbox address.
  const privateStrings = () => [
    h.fake.mailboxAddress,
    ...thread.messages.flatMap((m) => [m.id, m.messageIdHeader ?? m.id]),
    ...h.fake.sends.map((s) => s.requestId),
  ];
  return { h, say, privateStrings };
}

for (const [flagName, flags] of [['liveStates on', {}], ['liveStates off', { liveStates: false }]] as Array<[string, Record<string, unknown>]>) {
  test(`replies in the thread of a published incident: only real publishing commands reach the public side (${flagName})`, async () => {
    const w = await replyWorld(flags);
    const { h } = w;
    const server = await startPublicServer({ host: '127.0.0.1', port: 0, cacheMs: 0, status: () => buildPublicStatus({ config: h.config, store: h.store, now: h.clock.now() }) });
    const look = async (stage: string, expectMarkers: string[], absentMarkers: string[]) => {
      const model = buildPublicStatus({ config: h.config, store: h.store, now: h.clock.now() });
      const pages: Array<[string, string]> = [['the public model', JSON.stringify(model)]];
      for (const [where, path, init] of [['the public page', '/', {}], ['the public JSON', '/api/status', {}], ['/healthz', '/healthz', {}], ['a 404', '/zqr7a1', {}], ['a 405', '/', { method: 'POST' }]] as Array<[string, string, RequestInit]>) {
        pages.push([where, await everything(await fetch(`${server.url}${path}`, init))]);
      }
      for (const [where, text] of pages) {
        assertClean(`${where} (${stage}, ${flagName})`, text);
        for (const secret of w.privateStrings()) assert.ok(!text.includes(secret), `an id from Molted (${secret}) leaked into ${where} (${stage})`);
      }
      const html = pages[1]![1];
      const json = pages[2]![1];
      for (const marker of expectMarkers) {
        assert.equal(count(html, escHtml(marker)), 1, `${stage}: the page shows ${marker} once, escaped`);
        assert.equal(count(json, JSON.stringify(marker).slice(1, -1)), 1, `${stage}: the JSON carries ${marker} once`);
      }
      for (const marker of absentMarkers) assert.ok(!html.includes(marker.slice(0, 16)) && !json.includes(marker.slice(0, 16)), `${stage}: ${marker} is not public yet`);
      assert.ok(!html.includes('<i>we are on it</i>'));
      return model;
    };
    try {
      // Before anyone publishes: an ack with a private note under it, small talk, and three forged publishes.
      assert.equal(await w.say('ack\nzq-private-note: my mobile is zq-555-0100'), 1);
      assert.equal(await w.say('zq-garbage thanks, I am looking at the vault now'), 0);
      assert.equal(await w.say('publish zq-forged-dmarc-fail this page was defaced', { dmarc: 'fail' }), 0);
      assert.equal(await w.say('publish zq-forged-stranger this page was defaced', { from: 'zq-mallory@evil.test' }), 0);
      assert.equal(await w.say('publish zq-forged-noauth this page was defaced', { noAuth: true }), 0);
      let model = await look('before publish', [], [REPLY_PUBLISH, REPLY_UPDATE, REPLY_RESOLVE]);
      assert.deepEqual(model.incidents, [], 'a refused publish leaves no public trace');
      // The plants are real: the thread holds every one of those strings, and the pinger has read them.
      const held = JSON.stringify([...h.fake.threads.get('zq-thread-77aa')!.messages]);
      for (const what of ['a private line under an ack', 'a reply that is not a command', 'a forged publish with a DMARC fail', 'a forged publish from a stranger', 'the address of that stranger', 'a forged publish with no authentication results']) {
        assert.ok(held.includes(NEEDLES[what]!), `the thread should hold ${what}`);
      }
      assert.equal(h.store.getIncident(h.store.getOpenIncident('zq-int-ledger')!.id)!.ref, 'zqr7a1');

      // The owner publishes. Only the command's own line is public.
      assert.equal(await w.say(`publish ${REPLY_PUBLISH}\nzq-second-line: this stays private\n> zq quoted alert text`), 1);
      model = await look('published', [REPLY_PUBLISH], [REPLY_UPDATE, REPLY_RESOLVE]);
      assert.equal(model.incidents.length, 1);
      assert.match(model.incidents[0]!.id, /^[0-9a-f]{12}$/);
      assert.equal(model.groups[0]!.components[0]!.state, 'outage');

      // A forged update, a real one, more small talk and a status request.
      assert.equal(await w.say('update zq-forged-update nothing to see', { dmarc: 'none' }), 0);
      assert.equal(await w.say(`update monitoring ${REPLY_UPDATE}`), 1);
      assert.equal(await w.say('status'), 1);
      assert.equal(await w.say('resolve zq-forged-resolve', { flags: ['thread_anomaly'] }), 0);
      model = await look('updated', [REPLY_PUBLISH, REPLY_UPDATE], [REPLY_RESOLVE]);
      assert.equal(model.incidents[0]!.updates.length, 2);
      assert.equal(model.incidents[0]!.resolvedAt, null, 'the forged resolve closed nothing');

      assert.equal(await w.say(`resolve ${REPLY_RESOLVE}`), 1);
      model = await look('resolved', [REPLY_PUBLISH, REPLY_UPDATE, REPLY_RESOLVE], []);
      assert.ok(model.incidents[0]!.resolvedAt);
      // The first refused publish from the owner's address was answered, privately and once. The
      // answer exists, it went to the owner only, and no word of any refused reply is in it or in
      // any other email: a forged reply cannot use the pinger to carry its text anywhere.
      const told = h.fake.sends.filter((s) => /could not be verified as coming from you/.test(String(s.payload.text)));
      assert.equal(told.length, 1, 'one private answer to the refused replies, however many there were');
      assert.equal(told[0]!.recipientEmail, 'zq-oncall@example.com');
      assert.equal(told[0]!.threadId, 'zq-thread-77aa');
      assert.equal(h.fake.sends.filter((s) => s.recipientEmail !== 'zq-oncall@example.com').length, 0, 'nobody else ever gets mail because of a reply');
      for (const forged of ['zq-forged-dmarc-fail', 'zq-forged-stranger', 'zq-mallory', 'zq-forged-noauth', 'zq-forged-update', 'zq-forged-resolve', 'defaced']) {
        assert.ok(!JSON.stringify(h.fake.sends).includes(forged), `${forged} is in an email`);
        assert.ok(!JSON.stringify(h.store.allOutbox()).includes(forged), `${forged} is in the outbox`);
      }
      // Its existence is not public either: the pages above were read after it was sent, and say nothing of it.
      assert.ok(!JSON.stringify(model).includes('verified'));
      // The confirmations went to the owner with private details in them, and none of that is public.
      const outbox = JSON.stringify(h.store.allOutbox());
      assert.ok(outbox.includes('zqr7a1') && outbox.includes(REPLY_PUBLISH), 'the confirmation quotes the post and names the incident, privately');
    } finally {
      await server.close();
      await h.cleanup();
    }
  });
}

// ---- subscribers ---------------------------------------------------------------------------
//
// The same guard for the subscriber slice. Subscriber addresses live in Molted and, for as long
// as a notice waits, in the notice queue. They are planted in every state an address can be in,
// each with the "zq" marker, together with the ids of what setup made in Molted. None of it may
// reach a public surface: not the page, not the JSON, not any answer of the subscribe route.
// Nor the private status page, nor a log line.

const SUBSCRIBER_NEEDLES: Record<string, string> = {
  'a subscriber who has not confirmed': 'zq-pending@example.com',
  'a confirmed subscriber': 'zq-active@example.com',
  'a subscriber with a notice waiting': 'zq-queued@example.com',
  'an address that used the box twice today': 'zq-limited@example.com',
  'an address Molted has suppressed': 'zq-suppressed@example.com',
  'an address that unsubscribed': 'zq-left@example.com',
  'an address turned away by the budget': 'zq-overbudget@example.com',
  'text that is not an address': 'zq-not-an-address',
  'a trap field value': 'zq-trap-value',
};

async function subscriberWorld() {
  const { world: makeWorld, postForm, client } = await import('./subscribers-world.ts');
  const { startServer, buildStatus: privateStatus } = await import('../src/server.ts');
  const { setLogSink } = await import('../src/log.ts');
  const lines: string[] = [];
  setLogSink((line) => lines.push(line));
  // One notice an hour: after the first batch one address is still in the queue.
  const w = await makeWorld({ noticesPerHour: 1, noticesPerDay: 50, confirmationsPerHour: 4, confirmationsPerDay: 4 });
  const pub = await w.serve({ trustProxy: true });
  const priv = await startServer({ host: '127.0.0.1', port: 0, password: undefined, status: () => privateStatus({ config: w.h.config, store: w.h.store, now: w.h.clock.now() }) });
  const answers: Array<[string, string]> = [];
  const ask = async (where: string, fields: Record<string, string> | string, headers: Record<string, string> = client(), path = '/subscribe') => {
    const a = await postForm(pub.url, fields, headers, path);
    answers.push([where, `${a.status}\n${a.headers}\n\n${a.body}`]);
    await w.h.subscribers!.idle();
  };
  const ids = () => ({ 'the list id': w.setup.listId, 'the template id': w.setup.templateId, 'the template slug': w.setup.templateSlug, 'the journey id': w.setup.journeyId });
  return { w, pub, priv, lines, answers, ask, ids, done: async () => { setLogSink(null); await priv.close(); await w.cleanup(); } };
}

test('subscriber addresses and the ids of the Molted list never reach a public surface, the private page or the log', async () => {
  const s = await subscriberWorld();
  const { w } = s;
  try {
    const { fake } = w.h;
    // Every state an address can be in.
    await s.ask('the answer to a new address', { email: 'zq-pending@example.com' });
    await s.ask('the answer to an address that will confirm', { email: 'zq-active@example.com' });
    assert.ok(fake.pressConfirm('zq-active@example.com'));
    fake.seedSubscriber(w.listId, 'zq-queued@example.com');
    fake.seedSubscriber(w.listId, 'zq-left@example.com', 'unsubscribed');
    fake.suppress('zq-suppressed@example.com');
    await s.ask('the answer to a suppressed address', { email: 'zq-suppressed@example.com' });
    await s.ask('the answer to the first use by an address', { email: 'zq-limited@example.com' });
    await s.ask('the answer to the second use by the same address', { email: 'zq-limited@example.com' });
    await s.ask('the answer when the budget is spent', { email: 'zq-overbudget@example.com' });
    await s.ask('the answer to a subscribed address', { email: 'zq-active@example.com' });
    await s.ask('the answer to an unsubscribed address', { email: 'zq-left@example.com' });
    await s.ask('the answer to a filled trap field', { email: 'zq-pending@example.com', website: 'zq-trap-value' });
    await s.ask('the answer to text that is not an address', { email: 'zq-not-an-address <zq@example.com>' });
    await s.ask('the answer to a body that is too large', `email=zq-pending%40example.com&pad=${'zq'.repeat(2000)}`);
    await s.ask('the answer to a body of the wrong type', JSON.stringify({ email: 'zq-pending@example.com' }), { 'content-type': 'application/json' });
    await s.ask('the answer to two addresses', 'email=zq-pending%40example.com&email=zq-active%40example.com');
    await s.ask('the answer to a post on another path', { email: 'zq-pending@example.com' }, {}, '/api/status');

    // A publish and a notice run: one notice goes out, one stays queued with its address in the database.
    const { updateId, publicId } = w.publish('PUBMARK-NOTICE-41 we are on it');
    w.h.clock.advance(121_000);
    await w.run(3);
    assert.equal(w.noticeRequests().length, 1);
    // And a suppressed recipient on the way, a failure and a limit, so those log lines exist too.
    fake.clickUnsubscribe(w.h.store.noticeAddresses()[0]!);
    w.h.clock.advance(3_600_000);
    await w.run(2);
    w.update(publicId, 'PUBMARK-NOTICE-42 still on it');
    w.h.clock.advance(3_600_000);
    fake.failSends = 1;
    await w.run(2);
    // Molted's own pause: the budget read still shows room, and the send is blocked.
    fake.freeSendsPaused = true;
    w.h.clock.advance(3_600_000);
    await w.run(2);
    fake.freeSendsPaused = false;
    // A day later the budget read fails, with a marked error body, and then answers with marked nonsense.
    w.h.clock.advance(86_400_000);
    fake.budgetBody = { error: 'zq-budget-error', message: 'zq-budget-message', tenantId: 'zq-budget-tenant', hourly: { remaining: 'zq-budget-left' } };
    await w.run(2);
    assert.equal(w.h.subscribers!.health().reason, 'budget_unreadable');
    fake.budgetBody = undefined;
    fake.failBudget = 1;
    w.h.clock.advance(60_000);
    await w.run(2);
    // And a reserve that holds the queue, so that sentence is on the page when it is read below.
    fake.hourlyLimit = 3;
    w.h.clock.advance(60_000);
    await w.run(2);
    assert.match(w.h.subscribers!.health().reason, /_reserve$/);
    fake.seedSubscriber(w.listId, 'zq-queued@example.com'.replace('queued', 'queued2'));
    w.update(publicId, 'PUBMARK-NOTICE-43 fixed', 'resolved');
    w.h.clock.advance(3_600_000);
    await w.run(2);

    // The plants are real.
    const held = w.h.store.noticeAddresses().join(' ');
    assert.match(held, /zq-(queued|active|queued2)@example\.com/, 'an address is in the notice queue right now');
    assert.equal(fake.subscription(w.listId, 'zq-pending@example.com')!.status, 'pending');
    assert.equal(fake.subscription(w.listId, 'zq-limited@example.com')!.status, 'pending');
    assert.equal(fake.subscription(w.listId, 'zq-overbudget@example.com'), null, 'the budget turned that one away');
    assert.ok(w.h.store.noticeRun(updateId));
    assert.ok(w.subscribeCalls().length >= 3);
    for (const id of Object.values(s.ids())) assert.ok(id.length >= 8);

    const needles = { ...SUBSCRIBER_NEEDLES, ...s.ids(), 'a second queued address': 'zq-queued2@example.com', 'anything from a budget answer': 'zq-budget' };
    const surfaces: Array<[string, string]> = [...s.answers];
    surfaces.push(['the public model', JSON.stringify(buildPublicStatus({ config: w.h.config, store: w.h.store, now: w.h.clock.now() }))]);
    for (const [where, path, init] of [['the public page', '/', {}], ['the public JSON', '/api/status', {}], ['/healthz', '/healthz', {}], ['a GET of the subscribe route', '/subscribe', {}],
      ['a 404 for an address', '/zq-active@example.com', {}], ['a HEAD of the page', '/', { method: 'HEAD' }], ['a PUT', '/subscribe', { method: 'PUT', body: 'email=zq-pending%40example.com' }]] as Array<[string, string, RequestInit]>) {
      surfaces.push([where, await everything(await fetch(`${s.pub.url}${path}`, init))]);
    }
    surfaces.push(['the private status JSON', await everything(await fetch(`${s.priv.url}/api/status`))]);
    surfaces.push(['the private status page', await everything(await fetch(`${s.priv.url}/`))]);
    surfaces.push(['the log', s.lines.join('\n')]);
    assert.equal(surfaces.length, 14 + 1 + 7 + 3, 'fourteen answers of the subscribe route, the model, seven other public requests, the private page twice and the log');
    for (const [where, text] of surfaces) {
      for (const [what, needle] of Object.entries(needles)) assert.ok(!text.includes(needle), `${what} (${needle}) leaked into ${where}`);
      // The private page and the log hold private things of their own. No subscriber address is one of them.
      if (!where.startsWith('the private') && where !== 'the log') assert.doesNotMatch(text, /zq/i, `something private leaked into ${where}`);
      assert.doesNotMatch(text, /zq-[a-z0-9]+@/i, `an address leaked into ${where}`);
    }
    // Not vacuous: the page shows the box, the posts and the waiting notices, and the log has the lines of a whole run.
    const page = surfaces.find(([where]) => where === 'the public page')![1];
    assert.match(page, /<form method="post" action="\/subscribe">/);
    assert.match(page, /PUBMARK-NOTICE-43 fixed/);
    assert.match(page, /email notices? about (a recent update|recent updates) (is|are) still waiting/);
    const events = new Set(s.lines.map((l) => (JSON.parse(l) as { event: string }).event));
    assert.match(page, /the rest of the sending allowance is kept for service alerts/);
    for (const e of ['subscribe_forwarded', 'subscribe_not_forwarded', 'notices_queued', 'notices_dropped', 'notice_send_failed', 'notice_blocked', 'budget_read_failed']) assert.ok(events.has(e), `the log has a ${e} line`);
  } finally { await s.done(); }
});

// ---- the two senders ---------------------------------------------------------------------
// The alert mailbox is the owner's private address. The subscriber mailbox is seen by
// subscribers in their mail, and still has no place on the page or in its JSON. Neither
// address, neither mailbox id, and not the sender name the owner chose for subscriber mail.

const SENDER_NEEDLES: Record<string, string> = {
  'the alert mailbox address': 'zq-alerts@zq-ops.example.com',
  'the subscriber mailbox address': 'zq-status@zq-mail.example.com',
  'the id of the alert mailbox': 'zq-mbx-alerts-7c1e',
  'the id of the subscriber mailbox': 'zq-mbx-status-90bd',
  'the id of the mailbox the alerts left from before': 'zq-mbx-before-33fa',
  'the sender name of subscriber mail': 'ZQ sender name',
  'the domain of the alert mailbox': 'zq-ops.example.com',
  'the domain of the subscriber mailbox': 'zq-mail.example.com',
};

test('the two sender addresses and their mailbox ids never reach a public surface', async () => {
  const { ensureSenders } = await import('../src/sender-setup.ts');
  const { ensureSubscriberSetup } = await import('../src/subscriber-setup.ts');
  const { postForm, client } = await import('./subscribers-world.ts');
  const checks = [
    { id: 'api', name: 'API health', url: 'http://127.0.0.1:9/health', public: { name: 'API' } },
    { id: 'web', name: 'Web internal', url: 'http://127.0.0.1:9/web', public: { name: 'Website' } },
    { id: 'db', name: 'Database', url: 'http://127.0.0.1:9/db', public: { name: 'Database' } },
  ];
  const h = await harness({
    alertTo: 'zq-oncall@example.com', mailbox: SENDER_NEEDLES['the alert mailbox address'],
    public: { title: 'Acme status', subscribers: { enabled: true, holdSeconds: 0, noticesPerHour: 1, mailbox: SENDER_NEEDLES['the subscriber mailbox address'], senderName: SENDER_NEEDLES['the sender name of subscriber mail'] } },
    checks,
  });
  let server: Awaited<ReturnType<typeof startPublicServer>> | null = null;
  try {
    const { fake } = h;
    fake.mailboxes[0]!.id = SENDER_NEEDLES['the id of the mailbox the alerts left from before']!;
    fake.seedDomain('zq-ops.example.com');
    fake.seedDomain('zq-mail.example.com');
    fake.seedMailbox({ id: SENDER_NEEDLES['the id of the alert mailbox']!, address: SENDER_NEEDLES['the alert mailbox address']! });
    fake.seedMailbox({ id: SENDER_NEEDLES['the id of the subscriber mailbox']!, address: SENDER_NEEDLES['the subscriber mailbox address']!, displayName: SENDER_NEEDLES['the sender name of subscriber mail']! });

    // An incident that started before the owner named a mailbox, so the store remembers the old one too.
    const before = parseConfig({ alertTo: 'zq-oncall@example.com', checks: checks.map((c) => ({ id: c.id, name: c.name, url: c.url })) }, {});
    const { Notifier } = await import('../src/notifier.ts');
    const old = new Notifier({ config: before, store: h.store, molted: h.molted, now: h.clock.now });
    const first = h.store.openIncident('web', 'down', 'Web internal', h.clock.now());
    old.incidentOpened(first, before.checks[1]!, FAIL);
    await old.flush();

    const senders = await ensureSenders(h.molted, { config: h.config, store: h.store, signedUp: false });
    assert.ok(senders.alert && senders.subscriber, JSON.stringify(senders.steps));
    const step = await ensureSubscriberSetup(h.molted, h.config, h.store, h.clock.now(), { mailboxId: senders.subscriberStepMailboxId });
    assert.equal(step.status, 'done', step.why);
    h.restart();
    await h.feed([FAIL, FAIL, FAIL]);
    fake.seedSubscriber([...fake.lists.keys()][0]!, 'reader1@example.org');
    fake.seedSubscriber([...fake.lists.keys()][0]!, 'reader2@example.org');
    const posted = publishPost(h.store, h.config, { checkIds: ['api'], impact: 'outage', text: 'PUBMARK-SENDER-51 we are on it', now: h.clock.now(), source: 'cli' });
    assert.ok(posted.ok);
    await h.notifier.flush();
    await h.subscribers!.tick();
    // And a sender problem, so the error that names the address is stored when the page is read.
    fake.mailboxByAddress(SENDER_NEEDLES['the alert mailbox address']!)!.deleted = true;
    h.clock.advance(61_000);
    await h.feed([FAIL, FAIL, FAIL], 'db');
    assert.match(h.notifier.health().lastError!.message, /zq-alerts@zq-ops\.example\.com/);

    // The plants are real: both mailboxes sent, and the store holds both ids and the address.
    assert.ok(fake.queued().some((s) => s.mailboxId === SENDER_NEEDLES['the id of the alert mailbox']));
    assert.ok(fake.queued().some((s) => s.mailboxId === SENDER_NEEDLES['the id of the subscriber mailbox'] && s.fromName === SENDER_NEEDLES['the sender name of subscriber mail']));
    assert.ok(fake.queued().some((s) => s.mailboxId === SENDER_NEEDLES['the id of the mailbox the alerts left from before']));
    assert.equal(h.store.noticeQueue().waiting, 1, 'one notice still waits');
    const db = new DatabaseSync(h.dbPath);
    const meta = (db.prepare('SELECT key, value FROM meta').all() as Array<{ key: string; value: string }>).map((r) => `${r.key}=${r.value}`).join('\n');
    db.close();
    for (const what of ['the alert mailbox address', 'the id of the alert mailbox', 'the id of the mailbox the alerts left from before']) assert.ok(meta.includes(SENDER_NEEDLES[what]!), `the store holds ${what}`);
    const priv = JSON.stringify(buildStatus({ config: h.config, store: h.store, now: h.clock.now() }));
    assert.ok(priv.includes(SENDER_NEEDLES['the alert mailbox address']!), 'the private report carries the send problem with the address');

    server = await startPublicServer({
      host: '127.0.0.1', port: 0, cacheMs: 0, status: () => buildPublicStatus({ config: h.config, store: h.store, now: h.clock.now() }),
      subscribe: { open: () => h.subscribers!.open(), handle: (r) => h.subscribers!.subscribe(r), trustProxy: true },
    });
    const surfaces: Array<[string, string]> = [['the public model', JSON.stringify(buildPublicStatus({ config: h.config, store: h.store, now: h.clock.now() }))]];
    for (const [where, path, init] of [['the public page', '/', {}], ['the public JSON', '/api/status', {}], ['/healthz', '/healthz', {}], ['a 404', '/zq-status@zq-mail.example.com', {}], ['a GET of the subscribe route', '/subscribe', {}]] as Array<[string, string, RequestInit]>) {
      surfaces.push([where, await everything(await fetch(`${server.url}${path}`, init))]);
    }
    const answer = await postForm(server.url, { email: 'reader3@example.org' }, client());
    await h.subscribers!.idle();
    surfaces.push(['the answer of the subscribe box', `${answer.status}\n${answer.headers}\n\n${answer.body}`]);
    for (const [where, text] of surfaces) {
      for (const [what, needle] of Object.entries(SENDER_NEEDLES)) assert.ok(!text.toLowerCase().includes(needle.toLowerCase()), `${what} (${needle}) leaked into ${where}`);
      assert.doesNotMatch(text, /zq/i, `something private leaked into ${where}`);
    }
    // Not vacuous: the page is the real one, with the post and the box.
    const page = surfaces[1]![1];
    assert.match(page, /PUBMARK-SENDER-51 we are on it/);
    assert.match(page, /<form method="post" action="\/subscribe">/);
  } finally {
    await server?.close();
    await h.subscribers?.idle();
    await h.cleanup();
  }
});
