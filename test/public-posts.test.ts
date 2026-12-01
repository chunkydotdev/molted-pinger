// Published incident posts on the public page: the model, the state they give a component, and the HTML.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { parseConfig, type Config } from '../src/config.ts';
import { publishPost, updatePost } from '../src/posts.ts';
import { buildPublicStatus, renderPublicPage, type PublicStatus } from '../src/public.ts';
import { Store } from '../src/store.ts';
import { FAIL, OK, SLOW } from './harness.ts';
import { tmpDir } from './helpers.ts';

const T0 = Date.UTC(2026, 10, 27, 12, 0, 0);
const MIN = 60_000;
const DAY = 86_400_000;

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
  store.setMeta('daemon_started_at', T0 - 90 * DAY);
  const set = (id: string, status: 'up' | 'slow' | 'down', at = T0 - 5_000) => {
    store.addResult(id, at, status === 'up' ? OK : status === 'slow' ? SLOW : FAIL);
    store.saveState(id, { status, failStreak: 0, slowStreak: 0, okStreak: 0 }, at);
  };
  const build = (now = T0, c: Config = cfg) => buildPublicStatus({ config: c, store, now });
  const state = (name: string, now = T0) => build(now).groups.flatMap((g) => g.components).find((k) => k.name === name)!.state;
  const publish = (checkIds: string[], impact: 'outage' | 'degraded', at: number, over: { title?: string; text?: string } = {}) => {
    const r = publishPost(store, cfg, { checkIds, impact, now: at, source: 'cli', ...over });
    assert.ok(r.ok, r.ok ? '' : r.message);
    return r.post.publicId;
  };
  const update = (publicId: string, status: 'investigating' | 'identified' | 'monitoring' | 'resolved', text: string | undefined, at: number) => {
    const r = updatePost(store, { publicId, status, text, now: at, source: 'cli' });
    assert.ok(r.ok, r.ok ? '' : r.message);
  };
  return { config: cfg, store, set, build, state, publish, update, cleanup: () => { store.close(); tmp.cleanup(); } };
}

// ---- component state ----------------------------------------------------------

test('with liveStates on, a component shows the worse of what the monitor sees and what an open post says', () => {
  const w = world();
  try {
    w.set('web', 'up');
    w.set('api', 'up');
    assert.equal(w.state('Website'), 'operational');
    const degraded = w.publish(['web'], 'degraded', T0 - 10 * MIN);
    assert.equal(w.state('Website'), 'degraded', 'up, and a post says degraded');
    assert.equal(w.state('API'), 'operational', 'a post only touches the components it names');
    assert.deepEqual(w.build().overall, { state: 'degraded', text: 'Degraded performance' });
    const outage = w.publish(['web'], 'outage', T0 - 9 * MIN);
    assert.equal(w.state('Website'), 'outage', 'the worst open post wins');
    assert.deepEqual(w.build().overall, { state: 'partial_outage', text: 'Partial outage' });
    w.update(outage, 'resolved', undefined, T0 - 8 * MIN);
    assert.equal(w.state('Website'), 'degraded', 'a resolved post no longer counts');
    w.set('web', 'down');
    assert.equal(w.state('Website'), 'outage', 'the monitor sees worse than the post says');
    w.update(degraded, 'resolved', undefined, T0 - 7 * MIN);
    assert.equal(w.state('Website'), 'outage', 'resolving a post does not hide what the monitor sees');
    w.set('web', 'slow');
    assert.equal(w.state('Website'), 'degraded');
  } finally { w.cleanup(); }
});

test('with liveStates on, a stale component with an open post shows the post, and without one stays unknown', () => {
  const w = world();
  try {
    w.set('web', 'up', T0 - 30 * MIN);
    w.set('api', 'up');
    assert.equal(w.state('Website'), 'unknown');
    w.publish(['web'], 'degraded', T0 - MIN);
    assert.equal(w.state('Website'), 'degraded', 'what the owner declared comes before what nobody knows');
    assert.equal(w.build().overall.text, 'Degraded performance');
  } finally { w.cleanup(); }
});

test('with liveStates off, the state comes from open posts only', () => {
  const w = world(config({ liveStates: false }));
  try {
    w.set('web', 'down');
    w.set('api', 'slow');
    assert.equal(w.state('Website'), 'operational', 'the monitor sees an outage and the page does not say so');
    assert.deepEqual(w.build().overall, { state: 'operational', text: 'All systems operational' });
    const id = w.publish(['web', 'api'], 'outage', T0 - 10 * MIN);
    assert.equal(w.state('Website'), 'outage');
    assert.equal(w.state('API'), 'outage');
    assert.deepEqual(w.build().overall, { state: 'major_outage', text: 'Major outage' });
    assert.deepEqual(w.build().groups.flatMap((g) => g.components.map((c) => c.history)), [[], []], 'still no history');
    w.update(id, 'monitoring', 'A fix is out.', T0 - 5 * MIN);
    assert.equal(w.state('Website'), 'outage', 'monitoring is still open');
    w.update(id, 'resolved', undefined, T0 - 4 * MIN);
    assert.equal(w.state('Website'), 'operational');
    assert.equal(w.state('API'), 'operational');
  } finally { w.cleanup(); }
});

// ---- the incident list ----------------------------------------------------------

test('open posts come first, then posts resolved in the last 14 days, each newest first', () => {
  const w = world();
  try {
    const old = w.publish(['web'], 'outage', T0 - 60 * DAY, { title: 'Very old and still open' });
    const gone = w.publish(['web'], 'outage', T0 - 30 * DAY, { title: 'Resolved long ago' });
    w.update(gone, 'resolved', undefined, T0 - 14 * DAY - MIN);
    const edge = w.publish(['web'], 'degraded', T0 - 20 * DAY, { title: 'Resolved just inside the window' });
    w.update(edge, 'resolved', undefined, T0 - 14 * DAY + MIN);
    const recent = w.publish(['api'], 'degraded', T0 - 2 * DAY, { title: 'Resolved yesterday' });
    w.update(recent, 'resolved', 'Done.', T0 - DAY);
    const fresh = w.publish(['api'], 'degraded', T0 - 5 * MIN, { title: 'Fresh and open' });

    const s = w.build();
    assert.deepEqual(s.incidents.map((i) => i.title), ['Fresh and open', 'Very old and still open', 'Resolved yesterday', 'Resolved just inside the window']);
    assert.deepEqual(s.incidents.map((i) => i.id), [fresh, old, recent, edge]);
    assert.deepEqual(s.incidents.map((i) => i.resolvedAt === null), [true, true, false, false]);
    // Two minutes later the edge post has left the window.
    assert.deepEqual(w.build(T0 + 2 * MIN).incidents.map((i) => i.title), ['Fresh and open', 'Very old and still open', 'Resolved yesterday']);
    // A post that left the window is not deleted, only no longer shown.
    assert.ok(w.store.getPost(gone));
  } finally { w.cleanup(); }
});

test('an incident in the model has exactly the fields on the allowlist, with updates newest first', () => {
  const w = world();
  try {
    const id = w.publish(['web', 'api'], 'outage', T0 - 30 * MIN, { title: 'Checkout is failing', text: 'We are looking into it.' });
    w.update(id, 'identified', 'A full disk.', T0 - 20 * MIN);
    w.update(id, 'resolved', undefined, T0 - 10 * MIN);
    const s = JSON.parse(JSON.stringify(w.build())) as PublicStatus;
    assert.equal(s.incidents.length, 1);
    const i = s.incidents[0]!;
    assert.deepEqual(Object.keys(i).sort(), ['components', 'id', 'impact', 'resolvedAt', 'startedAt', 'title', 'updates']);
    assert.equal(i.id, id);
    assert.equal(i.title, 'Checkout is failing');
    assert.equal(i.impact, 'outage');
    assert.deepEqual(i.components, ['Website', 'API'], 'public names, in config order');
    assert.equal(i.startedAt, new Date(T0 - 30 * MIN).toISOString());
    assert.equal(i.resolvedAt, new Date(T0 - 10 * MIN).toISOString());
    for (const u of i.updates) assert.deepEqual(Object.keys(u).sort(), ['at', 'id', 'status', 'text']);
    assert.deepEqual(i.updates.map((u) => [u.status, u.text, u.at]), [
      ['resolved', 'This incident is resolved.', new Date(T0 - 10 * MIN).toISOString()],
      ['identified', 'A full disk.', new Date(T0 - 20 * MIN).toISOString()],
      ['investigating', 'We are looking into it.', new Date(T0 - 30 * MIN).toISOString()],
    ]);
    const text = JSON.stringify(s);
    assert.ok(!/Web check|API check|"web"|"api"|cron/.test(text), 'no internal id or name');
  } finally { w.cleanup(); }
});

test('a post keeps the public name it was published under when the check later leaves the page', () => {
  const w = world();
  try {
    w.set('web', 'up');
    w.set('api', 'up');
    w.publish(['api'], 'outage', T0 - 10 * MIN);
    const later = config({}, [
      { id: 'web', name: 'Web check', url: 'http://127.0.0.1:9/web', public: { name: 'Website' } },
      { id: 'api', name: 'API check renamed zz-internal', url: 'http://127.0.0.1:9/api' },
    ]);
    const s = w.build(T0, later);
    assert.deepEqual(s.incidents[0]!.components, ['API']);
    assert.deepEqual(s.groups.flatMap((g) => g.components.map((c) => [c.name, c.state])), [['Website', 'operational']]);
    assert.ok(!JSON.stringify(s).includes('zz-internal'));
  } finally { w.cleanup(); }
});

// ---- the page ---------------------------------------------------------------------

test('the page shows open posts under the headline and resolved ones under Past incidents', () => {
  const w = world();
  try {
    w.set('web', 'up');
    w.set('api', 'up');
    const open = w.publish(['api'], 'outage', T0 - 30 * MIN, { title: 'API errors', text: 'We are investigating failed requests.' });
    w.update(open, 'identified', 'A database failover.', T0 - 20 * MIN);
    const past = w.publish(['web'], 'degraded', T0 - 3 * DAY, { title: 'Slow pages' });
    w.update(past, 'resolved', 'A cache was cold.', T0 - 3 * DAY + 30 * MIN);
    const html = renderPublicPage(w.build());

    const hero = html.indexOf('<h1');
    const current = html.indexOf('<h2>Current incidents</h2>');
    const firstGroup = html.indexOf('<h2>Components</h2>') >= 0 ? html.indexOf('<h2>Components</h2>') : html.indexOf('<h2>Other</h2>');
    const pastAt = html.indexOf('<h2>Past incidents</h2>');
    assert.ok(hero >= 0 && current > hero, 'open posts are under the headline');
    assert.ok(firstGroup > current, 'and above the components');
    assert.ok(pastAt > firstGroup);
    const openPart = html.slice(current, firstGroup);
    const pastPart = html.slice(pastAt);
    assert.match(openPart, /API errors/);
    assert.match(openPart, /Affects API/);
    assert.match(openPart, /Outage/);
    assert.ok(openPart.indexOf('A database failover.') < openPart.indexOf('We are investigating failed requests.'), 'newest update first');
    assert.match(openPart, /Identified/);
    assert.match(openPart, /Investigating/);
    assert.match(openPart, /2026-11-27 11:40 UTC/);
    assert.doesNotMatch(openPart, /Slow pages/);
    assert.match(pastPart, /Slow pages/);
    assert.match(pastPart, /Affects Website/);
    assert.match(pastPart, /Resolved/);
    assert.match(pastPart, /A cache was cold\./);
    assert.doesNotMatch(pastPart, /API errors/);
    assert.doesNotMatch(html, /No incidents reported/);
    assert.doesNotMatch(html, /<script\b|\son[a-z]+\s*=|\ssrc\s*=/i);
    assert.equal((html.match(/<a\b/g) ?? []).length, 2, 'only the two footer links: nothing in a post is a link');
  } finally { w.cleanup(); }
});

test('with no posts the page has no current incidents heading, and says so under Past incidents', () => {
  const w = world();
  try {
    const html = renderPublicPage(w.build());
    assert.doesNotMatch(html, /Current incidents/);
    assert.match(html, /<h2>Past incidents<\/h2>/);
    assert.match(html, /No incidents reported\./);
    // One open post and nothing resolved: the past list says that, not that nothing was ever reported.
    w.publish(['web'], 'outage', T0 - MIN);
    const withOpen = renderPublicPage(w.build());
    assert.match(withOpen, /Current incidents/);
    assert.doesNotMatch(withOpen, /No incidents reported\./);
    assert.match(withOpen, /No resolved incidents in the last 14 days\./);
  } finally { w.cleanup(); }
});

test('the page escapes a post title, its text and its component names', () => {
  const x = (s: string) => `<script>alert("${s}")</script>`;
  const model: PublicStatus = {
    generatedAt: '2026-11-27T12:00:00.000Z',
    page: { title: 'Acme status', description: null, url: null, accent: null, attribution: false, logo: null },
    overall: { state: 'operational', text: 'All systems operational' },
    groups: [],
    incidents: [
      { id: x('id'), title: x('title'), impact: 'outage', components: [x('component')], startedAt: '2026-11-27T11:00:00.000Z', resolvedAt: null,
        updates: [{ id: x('uid'), status: 'investigating', text: x('text'), at: '2026-11-27T11:00:00.000Z' }] },
      { id: 'b', title: x('past'), impact: 'degraded', components: [], startedAt: x('started'), resolvedAt: x('resolved'),
        updates: [{ id: 'c', status: x('status') as 'resolved', text: 'https://example.com/a?b=1&c=2 javascript:alert(1)', at: x('at') }] },
    ],
    subscribe: false,
    notices: null,
  };
  const html = renderPublicPage(model);
  assert.doesNotMatch(html, /<script/i);
  for (const s of ['title', 'component', 'text', 'past']) assert.ok(html.includes(`&lt;script&gt;alert(&quot;${s}&quot;)&lt;/script&gt;`), s);
  assert.doesNotMatch(html, /<a\b/, 'an address in a post is text, never a link');
  assert.ok(html.includes('https://example.com/a?b=1&amp;c=2 javascript:alert(1)'));
});
