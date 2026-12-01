// Daily rollups: one row per check and UTC day, written when a day closes, kept for 90 days.
// Two rules here carry the weight. A day without results has no row and is never shown as
// up. And the 7 day prune of raw results never deletes a day that has not been rolled up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { checkHistory, coverageText, dayState, isPartial, upPercent, uptimeOver } from '../src/history.ts';
import { DAY_MS, HISTORY_DAYS, Store, dayStartMs, utcDay } from '../src/store.ts';
import { fill, rawCount } from './days.ts';
import { FAIL, OK, SLOW, harness } from './harness.ts';
import { HOUR, MIN, tmpDir } from './helpers.ts';

/** Noon on a Friday. The harness clock starts here too. */
const T0 = Date.UTC(2026, 10, 27, 12, 0, 0);
const TODAY = '2026-11-27';
const CHECK = { id: 'api', intervalSeconds: 60 };
/** The day `n` days before today, as the store names it. */
const ago = (n: number) => utcDay(T0 - n * DAY_MS);

function world() {
  const tmp = tmpDir();
  const dbPath = join(tmp.dir, 'pinger.db');
  const store = new Store(dbPath);
  return { store, dbPath, cleanup: () => { store.close(); tmp.cleanup(); } };
}

// ---- the day and the row ------------------------------------------------------

test('a day is a UTC day: one millisecond before midnight and midnight itself are different days', () => {
  const midnight = Date.UTC(2026, 10, 26, 0, 0, 0);
  assert.equal(utcDay(midnight - 1), '2026-11-25');
  assert.equal(utcDay(midnight), '2026-11-26');
  assert.equal(dayStartMs('2026-11-26'), midnight);
  const w = world();
  try {
    w.store.addResult('api', midnight - 1, FAIL);
    w.store.addResult('api', midnight, OK);
    w.store.addResult('api', midnight + 1, OK);
    assert.equal(w.store.rollupClosedDays(T0), 2);
    const rows = w.store.dailyRollups('api', '2026-11-01', TODAY);
    assert.deepEqual(rows.map((r) => [r.day, r.results, r.fails, r.firstAt, r.lastAt]), [
      ['2026-11-25', 1, 1, midnight - 1, midnight - 1],
      ['2026-11-26', 2, 0, midnight, midnight + 1],
    ]);
  } finally { w.cleanup(); }
});

test('a rollup holds the results, the failures, the slow ones and the median latency of the answers that came back', () => {
  const w = world();
  try {
    const start = dayStartMs(ago(1));
    // Good answers at 10, 20, 30 and 3100 (slow) ms. The failure's 9999 ms is not an answer.
    w.store.addResult('api', start + 1 * HOUR, { ...OK, latencyMs: 30 });
    w.store.addResult('api', start + 2 * HOUR, { ...OK, latencyMs: 10 });
    w.store.addResult('api', start + 2 * HOUR + MIN, { ...FAIL, latencyMs: 9999 });
    w.store.addResult('api', start + 5 * HOUR, SLOW);
    w.store.addResult('api', start + 9 * HOUR, { ...OK, latencyMs: 20 });
    w.store.rollupClosedDays(T0);
    assert.deepEqual(w.store.dailyRollups('api', ago(1), ago(1)), [{
      checkId: 'api', day: ago(1), results: 5, fails: 1, slow: 1, medianMs: 20, firstAt: start + HOUR, lastAt: start + 9 * HOUR, hours: 4,
    }]);
  } finally { w.cleanup(); }
});

test('a day of nothing but failures has no median', () => {
  const w = world();
  try {
    fill(w.store, 'api', ago(1), { fail: 3 });
    w.store.rollupClosedDays(T0);
    assert.equal(w.store.dailyRollups('api', ago(1), ago(1))[0]!.medianMs, null);
  } finally { w.cleanup(); }
});

test('rolling up twice gives the same rows, and a row is never rewritten from what is left of its raw results', () => {
  const w = world();
  try {
    fill(w.store, 'api', ago(2), { ok: 40, fail: 8 });
    fill(w.store, 'api', ago(1), { ok: 48 });
    assert.equal(w.store.rollupClosedDays(T0), 2);
    const first = w.store.dailyRollups('api', ago(5), TODAY);
    assert.equal(w.store.rollupClosedDays(T0), 0, 'nothing left to write');
    assert.deepEqual(w.store.dailyRollups('api', ago(5), TODAY), first);
    assert.equal(first[0]!.results, 48, 'not doubled');
    // Half of a rolled-up day is pruned, as the 7 day cut does in the middle of a day.
    w.store.pruneResults(dayStartMs(ago(2)) + 12 * HOUR);
    assert.ok(rawCount(w.dbPath) < 96);
    assert.equal(w.store.rollupClosedDays(T0 + HOUR), 0);
    assert.deepEqual(w.store.dailyRollups('api', ago(5), TODAY), first);
  } finally { w.cleanup(); }
});

test('the open day is never rolled up, it is counted live', () => {
  const w = world();
  try {
    fill(w.store, 'api', TODAY, { ok: 10, toHour: 12 });
    assert.equal(w.store.rollupClosedDays(T0), 0);
    assert.deepEqual(w.store.dailyRollups('api', ago(5), TODAY), []);
    const today = () => checkHistory(w.store, CHECK, T0).at(-1)!;
    assert.deepEqual([today().day, today().state, today().results, today().percent], [TODAY, 'operational', 10, 100]);
    w.store.addResult('api', T0 - MIN, FAIL);
    assert.deepEqual([today().state, today().results, today().fails], ['major_outage', 11, 1]);
    // Results stamped after `now` belong to no report yet.
    assert.equal(checkHistory(w.store, CHECK, T0 - 2 * MIN).at(-1)!.results, 10);
  } finally { w.cleanup(); }
});

// ---- the history a page reads --------------------------------------------------

test('the history is 90 days, oldest first, today last', () => {
  const w = world();
  try {
    const h = checkHistory(w.store, CHECK, T0);
    assert.equal(HISTORY_DAYS, 90);
    assert.equal(h.length, 90);
    assert.equal(h[0]!.day, ago(89));
    assert.equal(h[89]!.day, TODAY);
    assert.deepEqual(h.map((d) => d.day), [...h.map((d) => d.day)].sort());
  } finally { w.cleanup(); }
});

test('LOAD-BEARING: a day with no results has no row and is no data, never up', () => {
  const w = world();
  try {
    fill(w.store, 'api', ago(3), { ok: 48 });
    // Day 2 ago: the monitor was off. Nothing is written for it.
    fill(w.store, 'api', ago(1), { ok: 48 });
    w.store.rollupClosedDays(T0);
    assert.deepEqual(w.store.dailyRollups('api', ago(89), TODAY).map((r) => r.day), [ago(3), ago(1)]);
    const h = checkHistory(w.store, CHECK, T0);
    const gap = h.find((d) => d.day === ago(2))!;
    assert.deepEqual(gap, { day: ago(2), state: 'no_data', results: 0, fails: 0, slow: 0, medianMs: null, percent: null, partial: false });
    assert.deepEqual(h.filter((d) => d.state === 'operational').map((d) => d.day), [ago(3), ago(1)], 'only the days that were checked are operational');
    assert.equal(h.filter((d) => d.state === 'no_data').length, 88, 'today has no result yet either');
    const u = uptimeOver(h)!;
    assert.deepEqual([u.percent, u.days, u.daysWithoutData], [100, 2, 1], 'two days of data and the one closed day between them without');
  } finally { w.cleanup(); }
});

test('LOAD-BEARING: a monitor that was off for the whole window paints no day and has no uptime figure', () => {
  const w = world();
  try {
    // It ran once, long ago, and has been off since.
    fill(w.store, 'api', ago(120), { ok: 48 });
    w.store.rollupClosedDays(T0);
    const h = checkHistory(w.store, CHECK, T0);
    assert.deepEqual([...new Set(h.map((d) => d.state))], ['no_data']);
    assert.ok(h.every((d) => d.percent === null));
    assert.equal(uptimeOver(h), null, 'no figure, never 100%');
    assert.equal(uptimeOver(checkHistory(w.store, { id: 'never-ran', intervalSeconds: 60 }, T0)), null);
  } finally { w.cleanup(); }
});

test('a check newer than the window has no data before it existed, and those days are not counted as gaps', () => {
  const w = world();
  try {
    for (const n of [3, 2, 1]) fill(w.store, 'api', ago(n), { ok: 47, fail: n === 2 ? 1 : 0 });
    fill(w.store, 'api', TODAY, { ok: 12, toHour: 12 });
    w.store.rollupClosedDays(T0);
    const h = checkHistory(w.store, CHECK, T0);
    assert.ok(h.slice(0, 86).every((d) => d.state === 'no_data'));
    assert.deepEqual(h.slice(86).map((d) => d.state), ['operational', 'minor_outage', 'operational', 'operational']);
    const u = uptimeOver(h)!;
    assert.deepEqual([u.days, u.daysWithoutData], [4, 0]);
    assert.equal(u.percent, upPercent(47 * 3 + 1 + 12, 1));
    assert.equal(coverageText(u, 90), 'over 4 days of data');
  } finally { w.cleanup(); }
});

test('the uptime figure weighs every result once and leaves days without data out', () => {
  const w = world();
  try {
    fill(w.store, 'api', ago(4), { ok: 90, fail: 10 });
    fill(w.store, 'api', ago(1), { ok: 300 });
    w.store.rollupClosedDays(T0);
    const u = uptimeOver(checkHistory(w.store, CHECK, T0))!;
    assert.deepEqual(u, { percent: 97.5, days: 2, daysWithoutData: 2, results: 400 });
    assert.equal(coverageText(u, 90), 'over 2 days of data, 2 days without data');
  } finally { w.cleanup(); }
});

test('the wording of the period a figure covers', () => {
  const u = (days: number, daysWithoutData: number) => ({ percent: 99.95, days, daysWithoutData, results: 1 });
  assert.equal(coverageText(u(90, 0), 90), 'in the last 90 days');
  assert.equal(coverageText(u(30, 0), 30), 'in the last 30 days');
  assert.equal(coverageText(u(23, 0), 90), 'over 23 days of data');
  assert.equal(coverageText(u(1, 0), 90), 'over 1 day of data');
  assert.equal(coverageText(u(23, 2), 90), 'over 23 days of data, 2 days without data');
  assert.equal(coverageText(u(88, 1), 90), 'over 88 days of data, 1 day without data');
  assert.equal(coverageText(u(88, 2), 90), 'over 88 days of data, 2 days without data', 'a full window with gaps still names the days it has');
});

test('a percentage is cut, not rounded up, so a day with a failure never reads 100%', () => {
  assert.equal(upPercent(100_000, 1), 99.99);
  assert.equal(upPercent(1440, 10), 99.3);
  assert.equal(upPercent(3, 1), 66.66);
  assert.equal(upPercent(48, 0), 100);
  assert.equal(upPercent(5, 5), 0);
});

test('the shade of a day: operational, degraded, a few failures, mostly down', () => {
  const s = (results: number, fails: number, slow = 0) => dayState({ results, fails, slow });
  assert.equal(s(0, 0), 'no_data');
  assert.equal(s(100, 0), 'operational');
  assert.equal(s(100, 0, 1), 'degraded', 'one slow answer and no failure');
  assert.equal(s(100, 1, 40), 'minor_outage', 'a failure outranks slow answers');
  assert.equal(s(100, 5), 'minor_outage', '95% up is still the lighter shade');
  assert.equal(s(100, 6), 'major_outage', 'under 95% up');
  assert.equal(s(1440, 72), 'minor_outage');
  assert.equal(s(1440, 73), 'major_outage');
  assert.equal(s(1, 1), 'major_outage');
});

// ---- partial days ----------------------------------------------------------------

test('a day the monitor ran for only part of is partial, and the row says what it covers', () => {
  const w = world();
  try {
    fill(w.store, 'api', ago(3), { ok: 48 });
    fill(w.store, 'api', ago(2), { ok: 30, fromHour: 9 });
    // A hole in the middle: nothing between 10:00 and 14:00.
    fill(w.store, 'api', ago(1), { ok: 20, toHour: 10 });
    fill(w.store, 'api', ago(1), { ok: 20, fromHour: 14 });
    w.store.rollupClosedDays(T0);
    const rows = w.store.dailyRollups('api', ago(3), ago(1));
    assert.deepEqual(rows.map((r) => r.hours), [24, 15, 20]);
    assert.ok(rows[1]!.firstAt >= dayStartMs(ago(2)) + 9 * HOUR, 'the first result of the late day is after nine');
    const h = checkHistory(w.store, CHECK, T0).slice(-4);
    assert.deepEqual(h.map((d) => [d.state, d.partial]), [['operational', false], ['operational', true], ['operational', true], ['no_data', false]]);
  } finally { w.cleanup(); }
});

test('partial is judged by whole hours without a result, with the check interval in mind', () => {
  // Every minute: 24 hours wanted on a closed day.
  assert.equal(isPartial(24, 60, DAY_MS), false);
  assert.equal(isPartial(23, 60, DAY_MS), true);
  // Once an hour: one hour of slack for a schedule that drifts.
  assert.equal(isPartial(23, 3600, DAY_MS), false);
  assert.equal(isPartial(22, 3600, DAY_MS), true);
  // Every two hours: twelve results fill twelve hours.
  assert.equal(isPartial(11, 7200, DAY_MS), false);
  assert.equal(isPartial(10, 7200, DAY_MS), true);
  // Once a day: the one result is all there is to have.
  assert.equal(isPartial(1, 86_400, DAY_MS), false);
  // The open day is held to the hours that have passed.
  assert.equal(isPartial(12, 60, 12 * HOUR + 5 * MIN), false);
  assert.equal(isPartial(3, 60, 12 * HOUR + 5 * MIN), true);
  assert.equal(isPartial(1, 60, 20 * MIN), false);
});

test('today is partial when the monitor only came up a while ago', () => {
  const w = world();
  try {
    fill(w.store, 'api', TODAY, { ok: 6, fromHour: 9, toHour: 12 });
    assert.equal(checkHistory(w.store, CHECK, T0).at(-1)!.partial, true);
    fill(w.store, 'api', TODAY, { ok: 18, fromHour: 0, toHour: 9 });
    assert.equal(checkHistory(w.store, CHECK, T0).at(-1)!.partial, false);
  } finally { w.cleanup(); }
});

// ---- when rollups run -------------------------------------------------------------

test('the monitor rolls up on its first pass and again when a day closes while it runs', async () => {
  const h = await harness();
  try {
    fill(h.store, 'api', ago(1), { ok: 48 });
    await h.monitor.tick();
    assert.deepEqual(h.store.dailyRollups('api', ago(9), TODAY).map((r) => r.day), [ago(1)]);
    // 23:59:59, one more result, then midnight passes.
    h.clock.set(dayStartMs(TODAY) + DAY_MS - 1000);
    await h.monitor.tick();
    assert.equal(h.store.dailyRollups('api', TODAY, TODAY).length, 0, 'today is still open');
    h.clock.advance(1500);
    await h.monitor.tick();
    const row = h.store.dailyRollups('api', TODAY, TODAY)[0]!;
    assert.equal(row.results, 2, 'the result of the first pass and the one at 23:59:59');
    assert.equal(row.lastAt, dayStartMs(TODAY) + DAY_MS - 1000);
  } finally { await h.cleanup(); }
});

test('a monitor that was down for three days backfills every closed day that still has results', async () => {
  const h = await harness();
  try {
    // It ran five, four and three days ago and died before midnight. Nothing was rolled up.
    for (const n of [5, 4]) fill(h.store, 'api', ago(n), { ok: 46, fail: 2 });
    fill(h.store, 'api', ago(3), { ok: 30, toHour: 15 });
    assert.deepEqual(h.store.dailyRollups('api', ago(89), TODAY), []);
    h.restart();
    h.monitor.maintain();
    const rows = h.store.dailyRollups('api', ago(89), TODAY);
    assert.deepEqual(rows.map((r) => [r.day, r.results, r.fails]), [[ago(5), 48, 2], [ago(4), 48, 2], [ago(3), 30, 0]]);
    const tail = checkHistory(h.store, CHECK, h.clock.now()).slice(-6).map((d) => [d.state, d.partial]);
    assert.deepEqual(tail, [['minor_outage', false], ['minor_outage', false], ['operational', true], ['no_data', false], ['no_data', false], ['no_data', false]],
      'the days it was down are no data, and the day it died on is partial');
  } finally { await h.cleanup(); }
});

// ---- pruning ----------------------------------------------------------------------

test('LOAD-BEARING: raw results of a closed day are never pruned before that day is rolled up', () => {
  const w = world();
  try {
    fill(w.store, 'api', ago(9), { ok: 40, fail: 8 });
    fill(w.store, 'api', ago(8), { ok: 48 });
    // The prune alone, as if nobody had rolled anything up. It must delete nothing.
    w.store.pruneResults(T0 - 7 * DAY_MS);
    assert.equal(rawCount(w.dbPath), 96, 'a prune without a rollup keeps the results');
    w.store.rollupClosedDays(T0);
    w.store.pruneResults(T0 - 7 * DAY_MS);
    assert.equal(rawCount(w.dbPath), 0, 'and with the rollup written they go');
    assert.deepEqual(w.store.dailyRollups('api', ago(89), TODAY).map((r) => [r.day, r.results, r.fails]), [[ago(9), 48, 8], [ago(8), 48, 0]]);
  } finally { w.cleanup(); }
});

test('LOAD-BEARING: after ten days down, the first pass rolls up before it prunes, and no day is lost', async () => {
  const h = await harness();
  try {
    // The monitor ran 12 to 10 days ago, was killed before any midnight, and starts again now.
    for (const n of [12, 11, 10]) fill(h.store, 'api', ago(n), { ok: 46, fail: 2 });
    fill(h.store, 'api', ago(2), { ok: 48 });
    h.restart();
    h.monitor.maintain();
    assert.deepEqual(h.store.dailyRollups('api', ago(89), TODAY).map((r) => [r.day, r.results, r.fails]),
      [[ago(12), 48, 2], [ago(11), 48, 2], [ago(10), 48, 2], [ago(2), 48, 0]], 'every day that had results has its row');
    assert.equal(rawCount(h.dbPath, `at < ${h.clock.now() - 7 * DAY_MS}`), 0, 'the old results are pruned once they are rolled up');
    assert.equal(rawCount(h.dbPath), 48, 'results inside 7 days stay');
    const states = checkHistory(h.store, CHECK, h.clock.now());
    assert.equal(states.filter((d) => d.state === 'minor_outage').length, 3);
    assert.equal(states.filter((d) => d.state === 'no_data').length, 86);
  } finally { await h.cleanup(); }
});

test('rollups are kept for 90 days and then pruned', async () => {
  const h = await harness();
  try {
    for (const n of [91, 90, 89, 88]) fill(h.store, 'api', ago(n), { ok: 24 });
    h.monitor.maintain();
    assert.deepEqual(h.store.dailyRollups('api', '2000-01-01', TODAY).map((r) => r.day), [ago(89), ago(88)], 'the window is today and the 89 days before it');
    assert.equal(rawCount(h.dbPath), 0, 'results older than the window are rolled up, pruned and then the row ages out too');
    assert.equal(checkHistory(h.store, CHECK, h.clock.now())[0]!.state, 'operational');
  } finally { await h.cleanup(); }
});

test('a check removed from the config keeps its rows until they age out, and the same id continues its history', async () => {
  const h = await harness();
  try {
    fill(h.store, 'old-id', ago(91), { ok: 24 });
    fill(h.store, 'old-id', ago(3), { ok: 46, fail: 2 });
    fill(h.store, 'old-id', ago(1), { ok: 48 });
    // `old-id` is not in this config. Its closed days are rolled up all the same.
    h.monitor.maintain();
    assert.deepEqual(h.store.dailyRollups('old-id', '2000-01-01', TODAY).map((r) => r.day), [ago(3), ago(1)]);
    // It comes back under the same id: the history is there. Under a new id it starts empty.
    assert.deepEqual(checkHistory(h.store, { id: 'old-id', intervalSeconds: 60 }, h.clock.now()).slice(-4).map((d) => d.state), ['minor_outage', 'no_data', 'operational', 'no_data']);
    assert.equal(uptimeOver(checkHistory(h.store, { id: 'new-id', intervalSeconds: 60 }, h.clock.now())), null);
  } finally { await h.cleanup(); }
});

// ---- people who installed yesterday -------------------------------------------------

const OLD_SCHEMA = `
CREATE TABLE IF NOT EXISTS check_state (
  check_id TEXT PRIMARY KEY, status TEXT NOT NULL, fail_streak INTEGER NOT NULL, slow_streak INTEGER NOT NULL,
  ok_streak INTEGER NOT NULL, muted_until INTEGER, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS results (
  id INTEGER PRIMARY KEY AUTOINCREMENT, check_id TEXT NOT NULL, at INTEGER NOT NULL, result TEXT NOT NULL,
  latency_ms INTEGER NOT NULL, reason TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS results_check_at ON results(check_id, at);
CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE, check_id TEXT NOT NULL, kind TEXT NOT NULL,
  subject TEXT NOT NULL, opened_at INTEGER NOT NULL, closed_at INTEGER, escalated_at INTEGER, acked_at INTEGER,
  thread_id TEXT, root_message_id TEXT, first_sent_at INTEGER, last_reminder_at INTEGER, reminders INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS incidents_open ON incidents(check_id, closed_at);
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT, incident_id INTEGER, check_id TEXT, event TEXT NOT NULL, suffix TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL, created_at INTEGER NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', last_error TEXT, sent_at INTEGER, request_id TEXT,
  UNIQUE(incident_id, event, suffix)
);
CREATE INDEX IF NOT EXISTS outbox_status ON outbox(status, id);
CREATE TABLE IF NOT EXISTS processed_messages (message_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

test('a database made before rollups existed gets the table on start, loses nothing, and its results are backfilled', async () => {
  const h = await harness();
  try {
    h.store.close();
    let before: string[] = [];
    try {
      // Replace the fresh database with one written by the schema as it was before this table.
      for (const suffix of ['', '-wal', '-shm']) rmSync(h.dbPath + suffix, { force: true });
      const old = new DatabaseSync(h.dbPath);
      try {
        old.exec('PRAGMA journal_mode = WAL;');
        old.exec(OLD_SCHEMA);
        const add = old.prepare('INSERT INTO results(check_id, at, result, latency_ms, reason) VALUES (?, ?, ?, ?, ?)');
        for (const n of [6, 5, 4, 3, 2, 1]) {
          for (let i = 0; i < 24; i++) add.run('api', dayStartMs(ago(n)) + i * HOUR + 5 * MIN, n === 4 && i < 6 ? 'fail' : 'ok', 40, 'status 200');
        }
        add.run('api', T0 - MIN, 'ok', 40, 'status 200');
        old.prepare("INSERT INTO check_state(check_id, status, fail_streak, slow_streak, ok_streak, updated_at) VALUES ('api', 'up', 0, 0, 7, ?)").run(T0);
        old.prepare("INSERT INTO incidents(ref, check_id, kind, subject, opened_at, closed_at) VALUES ('abc123', 'api', 'down', '[down] API health #abc123', ?, ?)").run(T0 - 4 * DAY_MS, T0 - 4 * DAY_MS + HOUR);
        old.prepare("INSERT INTO meta(key, value) VALUES ('daemon_started_at', ?)").run(String(T0 - 6 * DAY_MS));
        before = (old.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name);
      } finally { old.close(); }
    } finally {
      // `restart` closes the store it holds and opens the file again, as a new process would.
      h.store = new Store(':memory:');
      h.restart();
    }
    assert.ok(before.includes('results') && !before.includes('daily_rollups'), 'the old database really has no rollup table');
    h.monitor.maintain();
    assert.deepEqual(h.store.dailyRollups('api', ago(89), TODAY).map((r) => [r.day, r.results, r.fails]),
      [[ago(6), 24, 0], [ago(5), 24, 0], [ago(4), 24, 6], [ago(3), 24, 0], [ago(2), 24, 0], [ago(1), 24, 0]]);
    assert.equal(rawCount(h.dbPath), 6 * 24 + 1, 'every raw result is still there');
    assert.equal(h.store.getState('api').okStreak, 7);
    assert.equal(h.store.closedIncidents(0, 10)[0]!.ref, 'abc123');
    assert.equal(h.store.getMeta<number>('daemon_started_at'), T0 - 6 * DAY_MS);
    const days = checkHistory(h.store, CHECK, h.clock.now()).slice(-7).map((d) => d.state);
    assert.deepEqual(days, ['operational', 'operational', 'major_outage', 'operational', 'operational', 'operational', 'operational']);
  } finally { await h.cleanup(); }
});

test('the table itself refuses a day with no results, so an empty row can never stand for a day', () => {
  const w = world();
  try {
    const db = new DatabaseSync(w.dbPath);
    try {
      const insert = db.prepare('INSERT INTO daily_rollups(check_id, day, results, fails, slow, median_ms, first_at, last_at, hours) VALUES (?, ?, ?, 0, 0, NULL, 0, 0, 0)');
      assert.throws(() => insert.run('api', ago(1), 0), /CHECK constraint/);
      insert.run('api', ago(1), 1);
    } finally { db.close(); }
  } finally { w.cleanup(); }
});
