// The public status page: its model, its HTML and its listener.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { parseConfig, type Config } from '../src/config.ts';
import { buildPublicStatus, dayLabel, overallOf, publishedState, renderPublicPage, startPublicServer, uptimeLabel, type ComponentState, type PublicDay, type PublicStatus } from '../src/public.ts';
import { buildStatus, startServer } from '../src/server.ts';
import { DAY_MS, Store, utcDay } from '../src/store.ts';
import { fill } from './days.ts';
import { FAIL, OK, SLOW } from './harness.ts';
import { tmpDir } from './helpers.ts';

const T0 = Date.UTC(2026, 10, 27, 12, 0, 0);
const INTERVAL = 60_000;

function config(pub: Record<string, unknown> = {}, checks?: unknown[]): Config {
  return parseConfig({
    alertTo: 'dev@example.com',
    public: { title: 'Acme status', ...pub },
    checks: checks ?? [
      { id: 'web', name: 'Web check', url: 'http://127.0.0.1:9/web', public: { name: 'Website' } },
      { id: 'api', name: 'API check', url: 'http://127.0.0.1:9/api', public: { name: 'API', group: 'Platform' } },
      { id: 'cron', name: 'Cron check', url: 'http://127.0.0.1:9/cron' },
    ],
  }, {});
}

function world(cfg: Config = config()) {
  const tmp = tmpDir();
  const store = new Store(join(tmp.dir, 'pinger.db'));
  store.setMeta('daemon_started_at', T0 - 86_400_000);
  const set = (id: string, status: 'up' | 'slow' | 'down', at = T0 - 5_000) => {
    store.addResult(id, at, status === 'up' ? OK : status === 'slow' ? SLOW : FAIL);
    store.saveState(id, { status, failStreak: 0, slowStreak: 0, okStreak: 0 }, at);
  };
  const build = (c: Config = cfg) => buildPublicStatus({ config: c, store, now: T0 });
  const component = (name: string, c: Config = cfg) => build(c).groups.flatMap((g) => g.components).find((k) => k.name === name)!;
  return { config: cfg, store, set, build, component, cleanup: () => { store.close(); tmp.cleanup(); } };
}

const TODAY = '2026-11-27';
const ago = (n: number) => utcDay(T0 - n * DAY_MS);

/** Ninety days written by hand: nothing for 84 days, then one day of each kind, a gap, and today. */
const DAYS: PublicDay[] = [
  ...Array.from({ length: 84 }, (_, i): PublicDay => ({ day: ago(89 - i), state: 'no_data', uptime: null, failures: 0, partial: false })),
  { day: ago(5), state: 'operational', uptime: 100, failures: 0, partial: false },
  { day: ago(4), state: 'degraded', uptime: 100, failures: 0, partial: true },
  { day: ago(3), state: 'minor_outage', uptime: 99.31, failures: 12, partial: false },
  { day: ago(2), state: 'major_outage', uptime: 41.66, failures: 1, partial: false },
  { day: ago(1), state: 'no_data', uptime: null, failures: 0, partial: false },
  { day: TODAY, state: 'operational', uptime: 100, failures: 0, partial: false },
];

/** A model written by hand, for the renderer and the listener. */
function model(over: Partial<PublicStatus> = {}, page: Partial<PublicStatus['page']> = {}): PublicStatus {
  return {
    generatedAt: '2026-11-27T12:00:00.000Z',
    page: { title: 'Acme status', description: 'How Acme is doing.', url: 'https://acme.example/', accent: '#7c3aed', attribution: true, logo: null, ...page },
    overall: { state: 'operational', text: 'All systems operational' },
    groups: [{ name: null, components: [{ name: 'Website', state: 'operational', history: DAYS, uptime: { percent: 97.91, days: 4, daysWithoutData: 1 } }] }],
    incidents: [],
    subscribe: false,
    notices: null,
    ...over,
  };
}

// ---- the model ----------------------------------------------------------------

test('up is operational, slow is degraded, down is outage', () => {
  const w = world();
  try {
    w.set('web', 'up');
    w.set('api', 'slow');
    assert.equal(w.component('Website').state, 'operational');
    assert.equal(w.component('API').state, 'degraded');
    w.set('api', 'down');
    assert.equal(w.component('API').state, 'outage');
  } finally { w.cleanup(); }
});

test('a stale component is unknown, never operational', () => {
  const w = world();
  try {
    w.set('web', 'up', T0 - 10 * INTERVAL);
    w.set('api', 'up');
    assert.equal(w.component('Website').state, 'unknown');
    assert.equal(w.component('API').state, 'operational');
    const s = w.build();
    assert.notEqual(s.overall.state, 'operational');
    assert.doesNotMatch(renderPublicPage(s), /All systems operational/);
  } finally { w.cleanup(); }
});

test('a component that was never checked is unknown, right after a start and long after', () => {
  const w = world();
  try {
    assert.equal(w.component('Website').state, 'unknown');
    w.store.setMeta('daemon_started_at', T0 - 1_000);
    assert.equal(w.component('Website').state, 'unknown');
    assert.deepEqual(w.build().overall, { state: 'unknown', text: 'Status unknown' });
  } finally { w.cleanup(); }
});

test('a check without a public block never appears', () => {
  const w = world();
  try {
    for (const id of ['web', 'api', 'cron']) w.set(id, 'down');
    const s = w.build();
    assert.deepEqual(s.groups.flatMap((g) => g.components.map((c) => c.name)), ['Website', 'API']);
    const text = JSON.stringify(s) + renderPublicPage(s);
    assert.ok(!/cron/i.test(text), 'neither the id nor the name of the private check');
    assert.ok(!text.includes('Web check') && !text.includes('API check'), 'the internal names of public checks stay private too');
  } finally { w.cleanup(); }
});

test('groups keep the order they first appear in the config, and components keep theirs', () => {
  const checks = [
    { id: 'a', name: 'a', url: 'http://127.0.0.1:9/', public: { name: 'Zeta', group: 'Second' } },
    { id: 'b', name: 'b', url: 'http://127.0.0.1:9/', public: { name: 'Solo' } },
    { id: 'c', name: 'c', url: 'http://127.0.0.1:9/', public: { name: 'Alpha', group: 'First' } },
    { id: 'd', name: 'd', url: 'http://127.0.0.1:9/', public: { name: 'Beta', group: 'Second' } },
    { id: 'e', name: 'e', url: 'http://127.0.0.1:9/', public: { name: 'Other solo' } },
  ];
  const w = world(config({}, checks));
  try {
    const shape = () => w.build().groups.map((g) => [g.name, g.components.map((c) => c.name)]);
    const expected = [['Second', ['Zeta', 'Beta']], [null, ['Solo', 'Other solo']], ['First', ['Alpha']]];
    assert.deepEqual(shape(), expected);
    // Stable: results arriving in another order do not move anything.
    for (const id of ['e', 'c', 'a']) w.set(id, 'down');
    assert.deepEqual(shape(), expected);
    const html = renderPublicPage(w.build());
    assert.ok(html.indexOf('Zeta') < html.indexOf('Solo') && html.indexOf('Solo') < html.indexOf('Alpha'));
  } finally { w.cleanup(); }
});

test('the history is 90 days, oldest first and today last, one word and one figure per day', () => {
  const w = world();
  try {
    fill(w.store, 'web', ago(5), { ok: 48 });
    fill(w.store, 'web', ago(4), { ok: 40, slow: 8, fromHour: 6 });
    fill(w.store, 'web', ago(3), { ok: 1428, fail: 10 });
    fill(w.store, 'web', ago(2), { ok: 20, fail: 28 });
    // Yesterday the monitor was off. Today it is back.
    w.store.rollupClosedDays(T0);
    fill(w.store, 'web', TODAY, { ok: 24, toHour: 12 });
    const c = w.component('Website');
    assert.equal(c.history.length, 90);
    assert.equal(c.history[0]!.day, ago(89));
    assert.equal(c.history[89]!.day, TODAY);
    assert.ok(c.history.slice(0, 84).every((d) => d.state === 'no_data' && d.uptime === null && d.failures === 0 && !d.partial));
    assert.deepEqual(c.history.slice(84), [
      { day: ago(5), state: 'operational', uptime: 100, failures: 0, partial: false },
      { day: ago(4), state: 'degraded', uptime: 100, failures: 0, partial: true },
      { day: ago(3), state: 'minor_outage', uptime: 99.3, failures: 10, partial: false },
      { day: ago(2), state: 'major_outage', uptime: 41.66, failures: 28, partial: false },
      { day: ago(1), state: 'no_data', uptime: null, failures: 0, partial: false },
      { day: TODAY, state: 'operational', uptime: 100, failures: 0, partial: false },
    ]);
    assert.deepEqual(c.uptime, { percent: 97.63, days: 5, daysWithoutData: 1 });
    // The other component was never checked: every day is no data and there is no figure.
    const api = w.component('API');
    assert.deepEqual([...new Set(api.history.map((d) => d.state))], ['no_data']);
    assert.equal(api.uptime, null);
  } finally { w.cleanup(); }
});

test('LOAD-BEARING: a day the monitor was off is no data on the page and in the JSON, never operational, never in the figure', () => {
  const w = world();
  try {
    fill(w.store, 'web', ago(12), { ok: 48 });
    fill(w.store, 'web', ago(1), { ok: 48 });
    w.store.rollupClosedDays(T0);
    const s = w.build();
    const c = s.groups.flatMap((g) => g.components).find((k) => k.name === 'Website')!;
    assert.equal(c.history.filter((d) => d.state === 'operational').length, 2, 'two days were checked, two days are operational');
    assert.equal(c.history.filter((d) => d.state === 'no_data').length, 88);
    assert.deepEqual(c.uptime, { percent: 100, days: 2, daysWithoutData: 10 });
    const html = renderPublicPage(s);
    const website = html.slice(html.indexOf('Website'), html.indexOf('>API<'));
    assert.equal((website.match(/<li class="operational/g) ?? []).length, 2);
    assert.equal((website.match(/<li class="no_data/g) ?? []).length, 88);
    assert.ok(website.includes(`${ago(5)}, no data`));
    assert.ok(!website.includes(`${ago(5)}, 100% up`));
    assert.match(website, /100% uptime over 2 days of data, 10 days without data/);
    // The component that was never checked says nothing about uptime at all.
    const api = html.slice(html.indexOf('>API<'), html.indexOf('Past incidents'));
    assert.doesNotMatch(api, /% up/);
    assert.equal((api.match(/<li class="no_data/g) ?? []).length, 90);
  } finally { w.cleanup(); }
});

test('the overall line says the worst known state in words', () => {
  const o = (...states: ComponentState[]) => overallOf(states);
  assert.deepEqual(o('operational', 'operational'), { state: 'operational', text: 'All systems operational' });
  assert.deepEqual(o('operational', 'degraded'), { state: 'degraded', text: 'Degraded performance' });
  assert.deepEqual(o('operational', 'outage', 'degraded'), { state: 'partial_outage', text: 'Partial outage' });
  assert.deepEqual(o('outage', 'outage'), { state: 'major_outage', text: 'Major outage' });
  assert.deepEqual(o('outage'), { state: 'major_outage', text: 'Major outage' });
  assert.deepEqual(o('outage', 'unknown'), { state: 'partial_outage', text: 'Partial outage' }, 'unknown is not down');
  assert.deepEqual(o('unknown', 'unknown'), { state: 'unknown', text: 'Status unknown' });
  assert.deepEqual(o('operational', 'unknown'), { state: 'unknown', text: 'Status partly unknown' }, 'one blind component is enough to stop saying all is well');
  assert.deepEqual(o('degraded', 'unknown'), { state: 'degraded', text: 'Degraded performance' }, 'what is known to be wrong comes first');
  assert.deepEqual(o(), { state: 'unknown', text: 'Status unknown' });
});

test('with liveStates off every component is operational and shows no history', () => {
  const cfg = config({ liveStates: false });
  const w = world(cfg);
  try {
    w.set('web', 'down');
    w.set('api', 'up', T0 - 10 * INTERVAL);
    const s = w.build();
    fill(w.store, 'web', ago(1), { ok: 40, fail: 8 });
    w.store.rollupClosedDays(T0);
    const s2 = w.build();
    assert.deepEqual(s.groups.flatMap((g) => g.components.map((c) => [c.state, c.history, c.uptime])), [['operational', [], null], ['operational', [], null]]);
    assert.deepEqual(s2.groups.flatMap((g) => g.components.map((c) => [c.state, c.history, c.uptime])), [['operational', [], null], ['operational', [], null]], 'a day of failures in the store changes nothing');
    assert.deepEqual(s.overall, { state: 'operational', text: 'All systems operational' });
    const html = renderPublicPage(s2);
    assert.doesNotMatch(html, /class="days"|% up|days ago|no data/i, 'no bars, no figure and no legend');
  } finally { w.cleanup(); }
});

test('the seam for the publishing slice: with liveStates off a published incident sets the state', () => {
  assert.equal(publishedState('web', []), 'operational');
  assert.equal(publishedState('web', [{ checkIds: ['api'], impact: 'outage', resolved: false }]), 'operational');
  assert.equal(publishedState('web', [{ checkIds: ['web'], impact: 'degraded', resolved: false }]), 'degraded');
  assert.equal(publishedState('web', [{ checkIds: ['web'], impact: 'degraded', resolved: false }, { checkIds: ['web', 'api'], impact: 'outage', resolved: false }]), 'outage');
  assert.equal(publishedState('web', [{ checkIds: ['web'], impact: 'outage', resolved: true }]), 'operational');
  const w = world(config({ liveStates: false }));
  try {
    w.set('web', 'up');
    const s = buildPublicStatus({ config: w.config, store: w.store, now: T0, published: [{ checkIds: ['web'], impact: 'outage', resolved: false }] });
    assert.deepEqual(s.groups.flatMap((g) => g.components.map((c) => c.state)), ['outage', 'operational']);
    assert.equal(s.overall.text, 'Partial outage');
  } finally { w.cleanup(); }
});

test('the model has an empty incident list, and exactly the fields on the allowlist', () => {
  const w = world();
  try {
    w.set('web', 'up');
    const s = JSON.parse(JSON.stringify(w.build())) as PublicStatus;
    assert.deepEqual(s.incidents, []);
    assert.deepEqual(Object.keys(s).sort(), ['generatedAt', 'groups', 'incidents', 'notices', 'overall', 'page', 'subscribe']);
    assert.deepEqual(Object.keys(s.page).sort(), ['accent', 'attribution', 'description', 'logo', 'title', 'url']);
    assert.equal(s.page.logo, null, 'no logo unless the config names one');
    assert.deepEqual(Object.keys(s.overall).sort(), ['state', 'text']);
    for (const g of s.groups) {
      assert.deepEqual(Object.keys(g).sort(), ['components', 'name']);
      for (const c of g.components) {
        assert.deepEqual(Object.keys(c).sort(), ['history', 'name', 'state', 'uptime']);
        assert.equal(c.history.length, 90);
        for (const d of c.history) assert.deepEqual(Object.keys(d).sort(), ['day', 'failures', 'partial', 'state', 'uptime']);
        if (c.uptime) assert.deepEqual(Object.keys(c.uptime).sort(), ['days', 'daysWithoutData', 'percent']);
      }
    }
    assert.ok(s.groups[0]!.components[0]!.uptime, 'the component that was checked has a figure, so its keys were looked at');
  } finally { w.cleanup(); }
});

test('building without a public section is refused', () => {
  const tmp = tmpDir();
  const store = new Store(join(tmp.dir, 'pinger.db'));
  try {
    const cfg = parseConfig({ alertTo: 'dev@example.com', checks: [{ id: 'a', name: 'A', url: 'http://127.0.0.1:9/' }] }, {});
    assert.throws(() => buildPublicStatus({ config: cfg, store, now: T0 }));
  } finally { store.close(); tmp.cleanup(); }
});

test('a published incident adds exactly these fields to the model, and nothing of the monitor incident behind it', async () => {
  const { publishPost } = await import('../src/posts.ts');
  const w = world();
  try {
    w.set('web', 'down');
    const inc = w.store.openIncident('web', 'down', 'Web check', T0 - 60_000);
    w.store.updateIncident(inc.id, { threadId: 'thread-of-the-incident' });
    const r = publishPost(w.store, w.config, { checkIds: ['web'], now: T0 - 30_000, source: 'reply', incident: inc, messageId: 'message-of-the-reply' });
    assert.ok(r.ok);
    const s = JSON.parse(JSON.stringify(w.build())) as PublicStatus;
    assert.equal(s.incidents.length, 1);
    assert.deepEqual(Object.keys(s.incidents[0]!).sort(), ['components', 'id', 'impact', 'resolvedAt', 'startedAt', 'title', 'updates']);
    assert.deepEqual(Object.keys(s.incidents[0]!.updates[0]!).sort(), ['at', 'id', 'status', 'text']);
    const text = JSON.stringify(s) + renderPublicPage(s);
    for (const priv of [inc.ref, 'thread-of-the-incident', 'message-of-the-reply', 'Web check', 'dev@example.com']) assert.ok(!text.includes(priv), priv);
  } finally { w.cleanup(); }
});

// ---- the page -----------------------------------------------------------------

test('the page shows the title, the overall line, groups, components and an empty incident area', () => {
  const html = renderPublicPage(model({
    overall: { state: 'partial_outage', text: 'Partial outage' },
    groups: [{ name: 'Platform', components: [{ name: 'API', state: 'outage', history: [], uptime: null }, { name: 'Queue', state: 'degraded', history: [], uptime: null }] }, { name: null, components: [{ name: 'Website', state: 'unknown', history: [], uptime: null }] }],
  }));
  assert.match(html, /<title>Partial outage · Acme status<\/title>/);
  assert.match(html, /<h1[^>]*>Partial outage\.?<\/h1>/);
  assert.match(html, /How Acme is doing\./);
  assert.match(html, /<h2>Platform<\/h2>/);
  assert.match(html, /class="state mono outage">Outage</);
  assert.match(html, /class="state mono degraded">Degraded</);
  assert.match(html, /class="state mono unknown">Unknown</);
  assert.match(html, /<h2>Past incidents<\/h2>/);
  assert.match(html, /No incidents reported\./);
});

test('the page escapes the title, the description, group names and component names', () => {
  const x = (s: string) => `<script>alert("${s}")</script>`;
  const html = renderPublicPage(model({ groups: [{ name: x('group'), components: [{ name: x('name'), state: 'operational', history: [], uptime: null }] }] }, { title: x('title'), description: x('desc') }));
  assert.doesNotMatch(html, /<script/i);
  for (const s of ['title', 'desc', 'group', 'name']) assert.ok(html.includes(`&lt;script&gt;alert(&quot;${s}&quot;)&lt;/script&gt;`), s);
});

test('the page has no script, loads nothing from another host and refreshes every 60 seconds', () => {
  const html = renderPublicPage(model());
  assert.doesNotMatch(html, /<script\b/i);
  assert.doesNotMatch(html, /\ssrc\s*=/i, 'no images or frames');
  assert.doesNotMatch(html, /<link\b/i);
  assert.doesNotMatch(html, /@import|url\(/i, 'no remote styles or fonts');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'no inline handlers');
  assert.match(html, /<meta http-equiv="refresh" content="60">/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
});

test('the public page may be indexed, the private one may not', () => {
  const pub = renderPublicPage(model());
  assert.match(pub, /<meta name="robots" content="index, follow">/);
  assert.doesNotMatch(pub, /noindex/);
});

test('every outbound link opens without a referrer or an opener', () => {
  const html = renderPublicPage(model());
  const links = html.match(/<a\b[^>]*>/g) ?? [];
  assert.ok(links.length >= 3, 'the product link and the two footer links');
  for (const a of links) assert.match(a, /rel="noreferrer noopener"/, a);
  assert.match(html, /<a[^>]+href="https:\/\/acme\.example\/"/);
});

test('with attribution the footer credits molted.email and links the source', () => {
  const html = renderPublicPage(model());
  assert.match(html, /Open source status page by <a[^>]+href="https:\/\/molted\.email\/\?ref=molted-pinger"[^>]*>molted\.email<\/a>/);
  assert.match(html, /<a[^>]+href="https:\/\/github\.com\/chunkydotdev\/molted-pinger"/);
});

test('without attribution the page says nothing about Molted', () => {
  const html = renderPublicPage(model({}, { attribution: false }));
  assert.doesNotMatch(html, /molted/i);
  assert.doesNotMatch(html, /github\.com/i);
  assert.doesNotMatch(html, /open source/i);
});

test('the accent colour is used when it is a hex colour, and dropped by the renderer otherwise', () => {
  assert.match(renderPublicPage(model()), /--accent: #7c3aed;/);
  assert.doesNotMatch(renderPublicPage(model({}, { accent: null })), /--accent: #/);
  const hostile = renderPublicPage(model({}, { accent: 'red;}</style><script>alert(1)</script>' }));
  assert.doesNotMatch(hostile, /<script|alert\(1\)/i);
  assert.doesNotMatch(hostile, /--accent: /);
});

test('the renderer links the product only for an http or https address', () => {
  for (const url of ['javascript:alert(1)', 'data:text/html,x', ' https://acme.example/', 'https://acme.example/"x']) {
    const html = renderPublicPage(model({}, { url }));
    assert.doesNotMatch(html, /javascript:|data:text|acme\.example/, url);
  }
  assert.doesNotMatch(renderPublicPage(model({}, { url: null })), /acme\.example/);
});

// ---- the daily bars -----------------------------------------------------------

test('a day reads in words: the date, how much of it was up, failures, and what is missing', () => {
  const d = (over: Partial<PublicDay>): PublicDay => ({ day: '2026-11-30', state: 'operational', uptime: 100, failures: 0, partial: false, ...over });
  assert.equal(dayLabel(d({}), TODAY), '2026-11-30, 100% up');
  assert.equal(dayLabel(d({ state: 'minor_outage', uptime: 99.31, failures: 12 }), TODAY), '2026-11-30, 99.31% up, 12 failures');
  assert.equal(dayLabel(d({ state: 'major_outage', uptime: 41.6, failures: 1 }), TODAY), '2026-11-30, 41.6% up, 1 failure');
  assert.equal(dayLabel(d({ state: 'degraded' }), TODAY), '2026-11-30, 100% up, slow at times');
  assert.equal(dayLabel(d({ partial: true }), TODAY), '2026-11-30, 100% up, partial data');
  assert.equal(dayLabel(d({ state: 'minor_outage', uptime: 98, failures: 3, partial: true }), TODAY), '2026-11-30, 98% up, 3 failures, partial data');
  assert.equal(dayLabel(d({ day: '2026-11-12', state: 'no_data', uptime: null }), TODAY), '2026-11-12, no data');
  assert.equal(dayLabel(d({ day: TODAY }), TODAY), '2026-11-27, today so far, 100% up');
  assert.equal(dayLabel(d({ day: TODAY, state: 'no_data', uptime: null }), TODAY), '2026-11-27, today so far, no data');
  // A model from anywhere: a state that is not in the vocabulary, or a figure that is not a number, is no data.
  assert.equal(dayLabel({ day: '<b>', state: 'zzz', uptime: 'x', failures: 'y', partial: 1 } as unknown as PublicDay, TODAY), 'unknown day, no data');
});

test('the uptime line says what period it covers and which days it leaves out', () => {
  assert.equal(uptimeLabel({ percent: 99.95, days: 90, daysWithoutData: 0 }, 90), '99.95% uptime in the last 90 days');
  assert.equal(uptimeLabel({ percent: 99.95, days: 23, daysWithoutData: 0 }, 90), '99.95% uptime over 23 days of data');
  assert.equal(uptimeLabel({ percent: 100, days: 1, daysWithoutData: 0 }, 90), '100% uptime over 1 day of data');
  assert.equal(uptimeLabel({ percent: 99.9, days: 23, daysWithoutData: 2 }, 90), '99.9% uptime over 23 days of data, 2 days without data');
  assert.equal(uptimeLabel({ percent: 0, days: 2, daysWithoutData: 1 }, 90), '0% uptime over 2 days of data, 1 day without data');
});

test('the page shows 90 bars per component, each with a title and the same words for a screen reader', () => {
  const html = renderPublicPage(model());
  const bars = html.match(/<li class="[a-z_ ]+" title="[^"]+"><span class="vh">[^<]+<\/span><\/li>/g) ?? [];
  assert.equal(bars.length, 90);
  assert.equal((html.match(/<li\b/g) ?? []).length, 90, 'every bar has both');
  for (const bar of bars) {
    const [, title, hidden] = /title="([^"]+)"><span class="vh">([^<]+)</.exec(bar)!;
    assert.equal(title, hidden);
    assert.match(title!, /^\d{4}-\d{2}-\d{2}, /);
  }
  assert.match(html, /<ol class="days" aria-label="Daily history, oldest day first">/);
  assert.equal(bars[0], `<li class="no_data" title="${ago(89)}, no data"><span class="vh">${ago(89)}, no data</span></li>`);
  assert.deepEqual(bars.slice(84).map((b) => /class="([^"]+)" title="([^"]+)"/.exec(b)!.slice(1)), [
    ['operational', `${ago(5)}, 100% up`],
    ['degraded partial', `${ago(4)}, 100% up, slow at times, partial data`],
    ['minor_outage', `${ago(3)}, 99.31% up, 12 failures`],
    ['major_outage', `${ago(2)}, 41.66% up, 1 failure`],
    ['no_data', `${ago(1)}, no data`],
    ['operational', `${TODAY}, today so far, 100% up`],
  ]);
  assert.match(html, /97\.91% uptime over 4 days of data, 1 day without data/);
  assert.match(html, /<span>90 days ago<\/span><span>Today<\/span>/);
  assert.match(html, /Each bar is one day in UTC\. A short grey bar is a day without data\./);
});

test('the bars are told apart by more than colour: no data is a stub, a partial day is shorter, and each state has its own rule', () => {
  const html = renderPublicPage(model());
  const css = /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;
  for (const state of ['operational', 'degraded', 'minor_outage', 'major_outage', 'no_data']) assert.ok(css.includes(`.days .${state}`), state);
  assert.match(css, /\.days \.no_data \{[^}]*height: 4px/);
  assert.match(css, /\.days \.partial \{[^}]*height: 60%/);
  assert.match(css, /\.days \{[^}]*display: flex/);
  assert.match(css, /\.days li \{[^}]*flex: 1 1 0[^}]*min-width: 0/, 'bars shrink to fit a phone, they never push the page wider');
});

test('a component with no history list or no figure renders without either', () => {
  const html = renderPublicPage(model({ groups: [{ name: null, components: [{ name: 'Website', state: 'operational', history: [], uptime: null }] }] }));
  assert.doesNotMatch(html, /class="days"|<li|% up|days ago|Each bar/);
  const noFigure = renderPublicPage(model({ groups: [{ name: null, components: [{ name: 'Website', state: 'unknown', history: DAYS.map((d) => ({ ...d, state: 'no_data' as const, uptime: null })), uptime: null }] }] }));
  assert.match(noFigure, /class="days"/);
  assert.doesNotMatch(noFigure, /% up/, 'no data means no figure, never 100%');
  assert.match(noFigure, /No data yet\./);
});

test('the renderer does not trust a day it is handed: markup in it is escaped and an unknown state is no data', () => {
  const hostile = [{ day: '"><script>alert(1)</script>', state: 'operational" onmouseover="x', uptime: 100, failures: 0, partial: false } as unknown as PublicDay];
  const html = renderPublicPage(model({ groups: [{ name: null, components: [{ name: 'Website', state: 'operational', history: hostile, uptime: { percent: '<i>' as unknown as number, days: 1, daysWithoutData: 0 } }] }] }));
  assert.doesNotMatch(html, /<script|onmouseover|<i>/i);
  assert.match(html, /<li class="no_data" title="unknown day, no data">/);
});

// ---- the listener -------------------------------------------------------------

test('the public listener serves the page, the public JSON and /healthz, with no password', async () => {
  const s = await startPublicServer({ host: '127.0.0.1', port: 0, status: () => model() });
  try {
    const page = await fetch(`${s.url}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    assert.equal(page.headers.get('www-authenticate'), null);
    assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
    assert.match(await page.text(), /Acme status/);
    const api = await fetch(`${s.url}/api/status`);
    assert.equal(api.status, 200);
    assert.match(api.headers.get('content-type') ?? '', /application\/json/);
    assert.deepEqual(await api.json(), model());
    const hz = await fetch(`${s.url}/healthz`);
    assert.equal(hz.status, 200);
    assert.deepEqual(await hz.json(), { ok: true });
    assert.equal((await fetch(`${s.url}/api/status?x=1`)).status, 200);
    const head = await fetch(`${s.url}/`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
  } finally { await s.close(); }
});

test('everything else on the public listener is 404, and other methods are 405', async () => {
  const s = await startPublicServer({ host: '127.0.0.1', port: 0, status: () => model() });
  try {
    for (const path of ['/nope', '/api', '/api/', '/api/status/', '/api/status/checks', '/api/incidents', '/api/alerting', '/status', '/healthz/', '/healthz/x', '//', '//api/status', '/index.html', '/healthz/../api/checks', '/API/STATUS']) {
      const res = await fetch(`${s.url}${path}`);
      assert.equal(res.status, 404, path);
      assert.equal(await res.text(), 'Not found.\n', path);
    }
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      for (const path of ['/', '/api/status', '/healthz', '/nope']) {
        const res = await fetch(`${s.url}${path}`, { method });
        assert.equal(res.status, 405, `${method} ${path}`);
        assert.equal(res.headers.get('allow'), 'GET, HEAD');
      }
    }
  } finally { await s.close(); }
});

test('the two listeners never serve each other: same paths, different shapes', async () => {
  const w = world();
  w.set('web', 'down');
  const priv = await startServer({ host: '127.0.0.1', port: 0, password: undefined, status: () => buildStatus({ config: w.config, store: w.store, now: T0 }) });
  const pub = await startPublicServer({ host: '127.0.0.1', port: 0, cacheMs: 0, status: () => w.build() });
  try {
    const privateJson = (await (await fetch(`${priv.url}/api/status`)).json()) as Record<string, unknown>;
    const publicJson = (await (await fetch(`${pub.url}/api/status`)).json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(publicJson).sort(), ['generatedAt', 'groups', 'incidents', 'notices', 'overall', 'page', 'subscribe']);
    for (const key of ['checks', 'alerting', 'recentIncidents']) {
      assert.ok(key in privateJson, `the private API has ${key}`);
      assert.ok(!(key in publicJson), `the public API has no ${key}`);
    }
    for (const key of ['groups', 'overall', 'page']) assert.ok(!(key in privateJson), `the private API has no ${key}`);
    const privatePage = await (await fetch(`${priv.url}/`)).text();
    const publicPage = await (await fetch(`${pub.url}/`)).text();
    assert.match(privatePage, /<h2>Alerting<\/h2>/);
    assert.match(privatePage, /noindex/);
    assert.doesNotMatch(privatePage, /Past incidents|Acme status/);
    assert.doesNotMatch(publicPage, /Alerting|Open incidents|Web check|noindex/);
    assert.match(publicPage, /Past incidents/);
  } finally { await priv.close(); await pub.close(); w.cleanup(); }
});

test('the public listener builds the status once for requests that come close together', async () => {
  let built = 0;
  const s = await startPublicServer({ host: '127.0.0.1', port: 0, status: () => { built++; return model(); } });
  try {
    for (let i = 0; i < 5; i++) await (await fetch(`${s.url}/${i % 2 ? 'api/status' : ''}`)).text();
    assert.equal(built, 1);
  } finally { await s.close(); }
});
