import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { buildStatus, renderPage } from '../src/server.ts';
import { FAIL, OK, SLOW } from './harness.ts';
import { HOUR, MIN, makeConfig, tmpDir } from './helpers.ts';

const T0 = Date.UTC(2026, 10, 27, 12, 0, 0);

function world() {
  const tmp = tmpDir();
  const config = makeConfig();
  const store = new Store(join(tmp.dir, 'pinger.db'));
  const id = config.checks[0]!.id;
  const interval = config.checks[0]!.intervalSeconds * 1000;
  return { config, store, id, interval, cleanup: () => { store.close(); tmp.cleanup(); } };
}

// ---- stale data ---------------------------------------------------------------

test('a check with fresh results is not stale, and the page says everything is up', () => {
  const w = world();
  try {
    w.store.addResult(w.id, T0 - 5_000, OK);
    const s = buildStatus({ config: w.config, store: w.store, now: T0 });
    assert.equal(s.checks[0]!.stale, false);
    assert.match(renderPage(s), /<h1[^>]*>Everything is up/);
  } finally { w.cleanup(); }
});

test('a check that has not run for several intervals is stale, and the page stops saying it is up', () => {
  const w = world();
  try {
    w.store.addResult(w.id, T0 - 10 * w.interval, OK);
    const s = buildStatus({ config: w.config, store: w.store, now: T0 });
    assert.equal(s.checks[0]!.stale, true);
    const html = renderPage(s);
    assert.doesNotMatch(html, /Everything is up/, 'a blind monitor must not read like a healthy one');
    assert.match(html, /<h1[^>]*>1 check has no fresh result/);
    assert.match(html, /No result for \d+ minutes/);
  } finally { w.cleanup(); }
});

test('a check that never ran is stale once the monitor has been up long enough, not at start', () => {
  const w = world();
  try {
    w.store.setMeta('daemon_started_at', T0 - 2_000);
    assert.equal(buildStatus({ config: w.config, store: w.store, now: T0 }).checks[0]!.stale, false, 'just started');
    w.store.setMeta('daemon_started_at', T0 - 10 * w.interval);
    assert.equal(buildStatus({ config: w.config, store: w.store, now: T0 }).checks[0]!.stale, true);
  } finally { w.cleanup(); }
});

test('a down check outranks a stale one in the headline, and the stale one is still named', () => {
  const w = world();
  try {
    const s = buildStatus({ config: w.config, store: w.store, now: T0 });
    const base = s.checks[0]!;
    s.checks = [{ ...base, id: 'a', name: 'A', status: 'down', stale: false }, { ...base, id: 'b', name: 'B', status: 'up', stale: true, staleMinutes: 12 }];
    const html = renderPage(s);
    assert.match(html, /<h1[^>]*>1 check is down/);
    assert.match(html, /1 check has no fresh result/);
  } finally { w.cleanup(); }
});

// ---- recent incidents ---------------------------------------------------------

test('closed incidents are listed newest first with their duration, open ones are not repeated', () => {
  const w = world();
  try {
    const name = w.config.checks[0]!.name;
    const a = w.store.openIncident(w.id, 'down', name, T0 - 5 * HOUR);
    w.store.updateIncident(a.id, { closedAt: T0 - 5 * HOUR + 90 * MIN });
    const b = w.store.openIncident(w.id, 'slow', name, T0 - HOUR);
    w.store.updateIncident(b.id, { closedAt: T0 - HOUR + 4 * MIN });
    w.store.openIncident(w.id, 'down', name, T0 - MIN);
    const s = buildStatus({ config: w.config, store: w.store, now: T0 });
    assert.deepEqual(s.recentIncidents.map((i) => [i.ref, i.kind, i.durationMinutes]), [[b.ref, 'slow', 4], [a.ref, 'down', 90]]);
    assert.equal(s.incidents.length, 1);
    const html = renderPage(s);
    assert.match(html, /Recent incidents/);
    assert.match(html, /for 1 hour 30 minutes/);
    assert.match(html, /for 4 minutes/);
  } finally { w.cleanup(); }
});

test('at most ten recent incidents are shown, and none means the section says so', () => {
  const w = world();
  try {
    assert.match(renderPage(buildStatus({ config: w.config, store: w.store, now: T0 })), /No incidents in the last 7 days/);
    for (let i = 0; i < 14; i++) {
      const inc = w.store.openIncident(w.id, 'down', 'X', T0 - (i + 2) * HOUR);
      w.store.updateIncident(inc.id, { closedAt: T0 - (i + 2) * HOUR + MIN });
    }
    assert.equal(buildStatus({ config: w.config, store: w.store, now: T0 }).recentIncidents.length, 10);
  } finally { w.cleanup(); }
});

// ---- uptime and response time -------------------------------------------------

test('uptime counts ok and slow as up, and the typical time is the median of answers that came back', () => {
  const w = world();
  try {
    // Last 24 hours: 8 ok at 40 ms, 1 slow at 3100 ms, 1 fail. 90% up, median of the nine good ones is 40.
    for (let i = 0; i < 8; i++) w.store.addResult(w.id, T0 - (i + 1) * HOUR, OK);
    w.store.addResult(w.id, T0 - 9 * HOUR, SLOW);
    w.store.addResult(w.id, T0 - 10 * HOUR, FAIL);
    // Older than a day, inside the week: 10 more fails.
    for (let i = 0; i < 10; i++) w.store.addResult(w.id, T0 - (30 + i) * HOUR, FAIL);
    const c = buildStatus({ config: w.config, store: w.store, now: T0 }).checks[0]!;
    assert.equal(c.uptime.day!.percent, 90);
    assert.equal(c.uptime.day!.typicalMs, 40);
    assert.equal(c.uptime.week!.percent, 45);
  } finally { w.cleanup(); }
});

test('a window with less data than its length says how much data there is', () => {
  const w = world();
  try {
    for (let i = 4; i >= 0; i--) w.store.addResult(w.id, T0 - i * HOUR - MIN, OK);
    const s = buildStatus({ config: w.config, store: w.store, now: T0 });
    const day = s.checks[0]!.uptime.day!;
    assert.equal(day.percent, 100);
    assert.ok(day.coveredHours < 6, 'about four hours of data, not 24');
    const html = renderPage(s);
    assert.match(html, /100% up/);
    assert.match(html, /over 4 hours of data/);
    assert.doesNotMatch(html, /typical in the last 7 days|of data &middot;/, 'no 7 day figure when it would repeat the same few hours');
    assert.match(html, /<h1[^>]*>Everything is up/);
  } finally { w.cleanup(); }
});

test('no results means no uptime figure, not 100%', () => {
  const w = world();
  try {
    const s = buildStatus({ config: w.config, store: w.store, now: T0 });
    assert.equal(s.checks[0]!.uptime.day, null);
    assert.doesNotMatch(renderPage(s), /% up/);
  } finally { w.cleanup(); }
});

test('uptime shows two decimals only when it is not a round number', () => {
  const w = world();
  try {
    for (let i = 0; i < 2999; i++) w.store.addResult(w.id, T0 - 25 * HOUR + i * 30_000, OK);
    w.store.addResult(w.id, T0 - MIN, FAIL);
    const html = renderPage(buildStatus({ config: w.config, store: w.store, now: T0 }));
    assert.match(html, /99\.97% up/);
  } finally { w.cleanup(); }
});
