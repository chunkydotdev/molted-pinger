// The reserve for the owner's alerts. Before a batch of notices and before a confirmation the
// subscribe box would cause, the pinger reads what the workspace may still send from Molted's
// budget read, and stops while fewer than a reserve would be left. Alerts are never held by it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FAIL, OK } from './harness.ts';
import { BUDGET_KEY, noteMoltedLimit, type BudgetNote } from '../src/limits.ts';
import { MoltedClient, MoltedError } from '../src/molted.ts';
import { buildPublicStatus, renderPublicPage } from '../src/public.ts';
import { checkSubscriberSetup } from '../src/subscriber-setup.ts';
import { DAY, HOUR, MIN, OWNER, SECOND, client, postForm, world, type World } from './subscribers-world.ts';

const HOLD = 120 * SECOND;
const model = (w: World) => buildPublicStatus({ config: w.h.config, store: w.h.store, now: w.h.clock.now() });
const page = (w: World) => renderPublicPage(model(w));
const toOwner = (w: World) => w.h.fake.queued().filter((s) => s.recipientEmail === OWNER);
const blocked = (w: World) => w.h.fake.sends.filter((s) => s.status === 'blocked');
const doctor = async (w: World) => {
  const d = await checkSubscriberSetup(w.h.molted, w.h.config, w.h.store, w.h.clock.now());
  return { step: (id: string) => d.steps.find((s) => s.id === id), report: d.report };
};
/** A pass every five seconds, as the monitor does it, for `ms` of the fake clock. */
const live = async (w: World, ms: number) => {
  for (let t = 0; t < ms; t += 5 * SECOND) {
    await w.run();
    w.h.clock.advance(5 * SECOND);
  }
};

const RESERVE_LINE = 'Sending is paused for now, because the rest of the sending allowance is kept for service alerts.';
const UNREAD_LINE = 'Sending is paused, because the sending allowance could not be checked. It continues when it can be checked again.';

// ---- the budget read ------------------------------------------------------------------

test('the budget read: three windows, numbers or no limit, and anything else is not an answer', async () => {
  const w = await world();
  try {
    const { fake, molted } = w.h;
    assert.deepEqual(await molted.getBudget(), { hourly: { limit: null, remaining: null }, daily: { limit: null, remaining: null }, monthly: { limit: null, remaining: null } });
    fake.hourlyLimit = 40; fake.dailyLimit = 20; fake.monthlyLimit = 3000;
    assert.deepEqual(await molted.getBudget(), { hourly: { limit: 40, remaining: 40 }, daily: { limit: 20, remaining: 20 }, monthly: { limit: 3000, remaining: 3000 } });
    const read = fake.requests.at(-1)!;
    assert.deepEqual([read.method, read.path], ['GET', '/v1/agent/budget']);
    assert.match(String(read.headers.authorization), /^Bearer /);

    const refused = async (what: string) => assert.rejects(() => molted.getBudget(), (err: unknown) => err instanceof MoltedError, what);
    fake.failBudget = 1;
    await refused('a 503');
    fake.budgetMissing = true;
    await refused('a server without the route');
    fake.budgetMissing = false;
    const good = { used: 1, limit: 10, remaining: 9 };
    for (const [what, body] of [
      ['an empty object', {}],
      ['nothing', null],
      ['a list', []],
      ['a window missing', { hourly: good, daily: good }],
      ['a window that is a number', { hourly: good, daily: good, monthly: 5 }],
      ['remaining as text', { hourly: good, daily: good, monthly: { ...good, remaining: '9' } }],
      ['remaining below zero', { hourly: good, daily: { ...good, remaining: -1 }, monthly: good }],
      ['remaining missing', { hourly: { used: 1, limit: 10 }, daily: good, monthly: good }],
      ['a limit with no remaining number', { hourly: { used: 1, limit: 10, remaining: null }, daily: good, monthly: good }],
      ['an error body with status 200', { error: 'service_unavailable' }],
    ] as Array<[string, unknown]>) {
      fake.budgetBody = body;
      await refused(what);
    }
  } finally { await w.cleanup(); }
});

test('the fake is honest: its budget read and its send limits come from the same counters', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200, alertReserveHour: 0, alertReserveDay: 0, alertReserveMonth: 0 });
  try {
    w.h.fake.dailyLimit = 4;
    w.seed(6);
    w.publish();
    w.h.clock.advance(HOLD);
    await w.run(2);
    assert.equal(w.noticesTo().size, 4, 'four taken');
    assert.equal(blocked(w).length, 0, 'the pinger stopped at zero left, before Molted had to say no');
    assert.deepEqual((await w.h.molted.getBudget()).daily, { limit: 4, remaining: 0 });
    // The next send finds out the hard way, with the same number.
    await w.h.feed([FAIL, FAIL, FAIL]);
    assert.deepEqual(blocked(w).map((s) => s.reason), ['daily_limit_exceeded']);
  } finally { await w.cleanup(); }
});

// ---- the rule ---------------------------------------------------------------------------

test('LOAD-BEARING: a workspace at 20 a day with 40 notices queued keeps its last 10 for the alert, its reminder and its recovery', async () => {
  // A Free workspace in its first week, and the default budgets, which are larger than its day.
  const w = await world();
  try {
    w.h.fake.dailyLimit = 20;
    w.h.fake.hourlyLimit = 40;
    w.seed(40);
    w.publish();
    w.h.clock.advance(HOLD);
    await w.run(6);
    assert.equal(w.noticeRequests().length, 10, 'ten notices, and the other ten of the day stay where they are');
    assert.equal(w.h.fake.sentToday(), 10);
    const health = w.h.subscribers!.health();
    assert.equal(health.reason, 'daily_reserve');
    assert.equal(health.waiting, 30);
    assert.equal(health.until, '2026-11-28T00:00:00.000Z');
    assert.match(health.why, /^30 notices are waiting\. Molted reports 10 sends left today, and the last 10 of a day are kept for your own alerts \(public\.subscribers\.alertReserveDay\)\. They continue at 2026-11-28 00:00 UTC\./);
    assert.deepEqual(model(w).notices, { waiting: 30, reason: 'reserve' });
    assert.ok(page(w).includes(`30 email notices about recent updates are still waiting. ${RESERVE_LINE}`));

    // The incident. The alert is the next email of the workspace and Molted takes it at once.
    await w.h.feed([FAIL, FAIL, FAIL]);
    assert.equal(toOwner(w).length, 1, 'the alert went out');
    assert.match(String(toOwner(w)[0]!.payload.text), /API health is down/);
    assert.deepEqual(w.h.store.pendingOutbox(), []);
    // Its reminder, six hours later on the same day, and then its recovery.
    w.h.clock.advance(6 * HOUR);
    w.h.monitor.enqueueReminders();
    await w.run(3);
    await w.h.feed([OK, OK]);
    await w.run(3);
    assert.deepEqual(toOwner(w).map((s) => String(s.payload.text).split('\n')[0]), ['API health is down.', 'API health is still down.', 'API health has recovered.']);
    assert.equal(blocked(w).length, 0, 'Molted blocked nothing all day');
    assert.equal(w.noticeRequests().length, 10, 'and no notice took what the alerts left');
    assert.equal(w.h.fake.sentToday(), 13);

    // The next day has its own twenty, and again only ten of them are for notices.
    w.h.clock.advance(DAY - 6 * HOUR);
    await live(w, 2 * MIN);
    assert.equal(w.noticeRequests().length, 20);
    assert.equal(w.h.subscribers!.health().reason, 'daily_reserve');
    assert.equal(blocked(w).length, 0);
  } finally { await w.cleanup(); }
});

test('LOAD-BEARING: the same at the hourly limit, where the last 5 of an hour stay free', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200 });
  try {
    w.h.fake.hourlyLimit = 12;
    w.seed(30);
    w.publish();
    w.h.clock.advance(HOLD);
    await w.run(6);
    assert.equal(w.noticeRequests().length, 7);
    const health = w.h.subscribers!.health();
    assert.equal(health.reason, 'hourly_reserve');
    assert.equal(health.until, '2026-11-27T13:00:00.000Z');
    assert.match(health.why, /Molted reports 5 sends left this hour, and the last 5 of an hour are kept for your own alerts \(public\.subscribers\.alertReserveHour\)\./);
    assert.deepEqual(model(w).notices, { waiting: 23, reason: 'reserve' });

    await w.h.feed([FAIL, FAIL, FAIL]);
    await w.h.feed([OK, OK]);
    await w.run(3);
    assert.equal(toOwner(w).length, 2, 'the alert and its recovery, in the same hour');
    assert.equal(blocked(w).length, 0);
    assert.equal(w.noticeRequests().length, 7);
    w.h.clock.advance(HOUR);
    await live(w, 2 * MIN);
    assert.equal(w.noticeRequests().length, 14, 'the next hour, seven more');
    assert.equal(blocked(w).length, 0);
  } finally { await w.cleanup(); }
});

test('the month has a reserve too', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200 });
  try {
    w.h.fake.monthlyLimit = 26;
    w.seed(15);
    w.publish();
    w.h.clock.advance(HOLD);
    await w.run(4);
    assert.equal(w.noticeRequests().length, 6);
    const health = w.h.subscribers!.health();
    assert.equal(health.reason, 'monthly_reserve');
    assert.equal(health.until, '2026-12-01T00:00:00.000Z');
    assert.match(health.why, /Molted reports 20 sends left this month, and the last 20 of a month are kept for your own alerts \(public\.subscribers\.alertReserveMonth\)\./);
    assert.deepEqual(model(w).notices, { waiting: 9, reason: 'reserve' });
  } finally { await w.cleanup(); }
});

test('a workspace without limits is not held back, and is not asked more than once a minute either', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200 });
  try {
    const readers = w.seed(25);
    w.publish();
    w.h.clock.advance(HOLD);
    await w.run(4);
    assert.deepEqual([...w.noticesTo().keys()].sort(), [...readers].sort());
    assert.equal(w.h.subscribers!.health().reason, 'idle');
    assert.equal(model(w).notices, null);
    assert.equal(w.h.fake.budgetReads(), 1);
  } finally { await w.cleanup(); }
});

test('alerts are never held back by the reserve, and an idle pinger never reads the budget', async () => {
  const w = await world();
  try {
    // Fewer left than the reserve, all day.
    w.h.fake.dailyLimit = 4;
    w.h.fake.hourlyLimit = 4;
    await w.h.feed([FAIL, FAIL, FAIL]);
    await w.h.feed([OK, OK]);
    await w.run(3);
    assert.equal(toOwner(w).length, 2, 'the alert and the recovery');
    assert.equal(blocked(w).length, 0);
    assert.equal(w.h.fake.budgetReads(), 0, 'no notice waits, so nobody asked');
  } finally { await w.cleanup(); }
});

test('a reserve larger than the whole allowance: nothing goes to subscribers, the page and doctor say why, and alerts still go', async () => {
  const w = await world({ alertReserveDay: 30 });
  try {
    w.h.fake.dailyLimit = 20;
    w.seed(5);
    w.publish();
    w.h.clock.advance(HOLD);
    await live(w, 2 * MIN);
    w.h.clock.advance(DAY);
    await live(w, 2 * MIN);
    assert.equal(w.noticeRequests().length, 0, 'not today and not tomorrow');
    const health = w.h.subscribers!.health();
    assert.equal(health.reason, 'daily_reserve');
    assert.equal(health.until, null, 'no time is promised, because the next day is no different');
    assert.match(health.why, /Molted reports 20 sends left today, and the last 30 of a day are kept for your own alerts \(public\.subscribers\.alertReserveDay\)\. The whole allowance of a day is 20, so no notice can go out while both stay as they are\./);
    assert.doesNotMatch(health.why, /They continue at/);
    assert.ok(page(w).includes(`5 email notices about recent updates are still waiting. ${RESERVE_LINE}`));
    const d = await doctor(w);
    assert.equal(d.step('notices')!.status, 'warning');
    assert.match(d.step('notices')!.do!, /alertReserveDay/);
    await w.h.feed([FAIL, FAIL, FAIL]);
    assert.equal(toOwner(w).length, 1, 'the alert went out');
    assert.equal(blocked(w).length, 0);
  } finally { await w.cleanup(); }
});

// ---- when the budget cannot be read -------------------------------------------------------

for (const [what, breakIt, mendIt, failure] of [
  ['answers 503', (w: World) => { w.h.fake.failBudget = 1000; }, (w: World) => { w.h.fake.failBudget = 0; }, 'Molted answered 503'],
  ['does not exist on the server', (w: World) => { w.h.fake.budgetMissing = true; }, (w: World) => { w.h.fake.budgetMissing = false; }, 'Molted answered 404'],
  ['answers with a shape the pinger does not know', (w: World) => { w.h.fake.budgetBody = { hourly: { remaining: 'plenty' } }; }, (w: World) => { w.h.fake.budgetBody = undefined; }, 'the answer was not a budget'],
] as Array<[string, (w: World) => void, (w: World) => void, string]>) {
  test(`LOAD-BEARING: the budget route ${what}: no notice goes out, "could not look" never reads like "plenty left", and it recovers`, async () => {
    const w = await world({ noticesPerHour: 100, noticesPerDay: 200 });
    try {
      w.h.fake.dailyLimit = 20;
      w.seed(8);
      w.publish();
      w.h.clock.advance(HOLD);
      breakIt(w);
      await live(w, 3 * MIN);
      assert.equal(w.noticeRequests().length, 0, 'not unlimited, and not a guess');
      assert.ok(w.h.fake.budgetReads() <= 4, `asked about once a minute, not on every pass (${w.h.fake.budgetReads()})`);
      const health = w.h.subscribers!.health();
      assert.equal(health.reason, 'budget_unreadable');
      assert.equal(health.until, null);
      assert.ok(health.why.startsWith(`8 notices are waiting. Molted's send budget could not be read (${failure}), so the pinger cannot tell how much room your own alerts have left and sends no notice until it can.`), health.why);
      assert.match(health.why, /The last try was at 2026-11-27 12:0\d UTC and the next follows within a minute\. It has not been read once\./);
      assert.deepEqual(model(w).notices, { waiting: 8, reason: 'budget_unreadable' });
      assert.ok(page(w).includes(`8 email notices about recent updates are still waiting. ${UNREAD_LINE}`));
      assert.ok(!page(w).includes(RESERVE_LINE) && !page(w).includes('Sending continues now.'));
      const sick = await doctor(w);
      assert.equal(sick.step('notices')!.status, 'warning');
      assert.equal(sick.step('send_budget')!.status, 'error');
      assert.match(sick.step('send_budget')!.why, /^Molted's send budget could not be read\. /);
      // An alert does not care.
      await w.h.feed([FAIL, FAIL, FAIL]);
      assert.equal(toOwner(w).length, 1);

      mendIt(w);
      await live(w, 2 * MIN);
      assert.equal(w.noticeRequests().length, 8, 'read again within a minute, and the queue moves');
      assert.equal(blocked(w).length, 0);
      const well = await doctor(w);
      assert.equal(well.step('send_budget')!.status, 'done');
      assert.match(well.step('send_budget')!.why, /^Molted reports no limit this hour, 11 sends left today and no limit this month\./);
      assert.notEqual(well.step('send_budget')!.why, sick.step('send_budget')!.why);
    } finally { await w.cleanup(); }
  });
}

test('the budget fails after it was read once: the old numbers are not used past their minute, and doctor says how old they are', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200 });
  try {
    w.h.fake.dailyLimit = 200;
    w.seed(30);
    w.publish();
    w.h.clock.advance(HOLD);
    await w.run(1);
    assert.equal(w.noticeRequests().length, 10);
    w.h.fake.failBudget = 1000;
    // Inside the minute the numbers still count, with the pinger's own sends taken off.
    await w.run(1);
    assert.equal(w.noticeRequests().length, 20);
    w.h.clock.advance(MIN);
    await live(w, 2 * MIN);
    assert.equal(w.noticeRequests().length, 20, 'a minute later they are old, and the read fails');
    const health = w.h.subscribers!.health();
    assert.equal(health.reason, 'budget_unreadable');
    assert.match(health.why, /It was last read at 2026-11-27 12:02 UTC\.$/);
    assert.equal(health.budget.state, 'unreadable');
    assert.equal(health.budget.readAt, '2026-11-27T12:02:00.000Z');
  } finally { await w.cleanup(); }
});

// ---- the cache ------------------------------------------------------------------------------

test('the budget is read at the start of a batch and at most once a minute, and the pinger counts its own sends in between', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200 });
  try {
    w.h.fake.dailyLimit = 31;
    w.seed(40);
    w.publish();
    w.h.clock.advance(HOLD);
    // Eleven passes in 55 seconds. Molted said "31 left" once, and nobody asked again.
    await live(w, 55 * SECOND);
    assert.equal(w.h.fake.budgetReads(), 1);
    assert.equal(w.noticeRequests().length, 21, 'twenty-one sent on one read, because every one of them was counted');
    assert.equal(blocked(w).length, 0);
    assert.equal(w.h.subscribers!.health().reason, 'daily_reserve');
    const note = w.h.store.getMeta<BudgetNote>(BUDGET_KEY)!;
    assert.equal(note.spent, 21);
    // A whole hour of passes, 720 of them.
    await live(w, HOUR);
    assert.ok(w.h.fake.budgetReads() <= 62, `at most one read a minute, and it was ${w.h.fake.budgetReads()}`);
    assert.ok(w.h.fake.budgetReads() >= 55, 'and it keeps looking while notices wait');
    assert.equal(w.noticeRequests().length, 21);
  } finally { await w.cleanup(); }
});

test('an alert sent between two reads is taken off the cached number', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200 });
  try {
    w.h.fake.dailyLimit = 21;
    w.seed(30);
    w.publish();
    w.h.clock.advance(HOLD);
    await w.run(1);
    assert.equal(w.noticeRequests().length, 10, 'one pass, ten notices, eleven left and room for one more');
    await w.h.feed([FAIL, FAIL, FAIL]);
    assert.equal(toOwner(w).length, 1);
    await w.run(3);
    assert.equal(w.h.fake.budgetReads(), 1, 'still the one read');
    assert.equal(w.noticeRequests().length, 10, 'the alert took the one that was left above the reserve');
    assert.equal(w.h.fake.sentToday(), 11);
  } finally { await w.cleanup(); }
});

test('an answer from Molted that says a limit is hit makes the cached budget stale', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200 });
  try {
    w.h.fake.dailyLimit = 100;
    w.seed(3);
    w.publish();
    w.h.clock.advance(HOLD);
    await w.run(1);
    assert.equal(w.h.store.getMeta<BudgetNote>(BUDGET_KEY)!.stale, false);
    noteMoltedLimit(w.h.store, 'hourly_limit', w.h.clock.now());
    assert.equal(w.h.store.getMeta<BudgetNote>(BUDGET_KEY)!.stale, true);
    // After the window the next batch reads again.
    const reads = w.h.fake.budgetReads();
    w.publish('Second.');
    w.h.clock.advance(HOUR);
    await w.run(2);
    assert.equal(w.h.fake.budgetReads(), reads + 1);
    assert.equal(w.h.store.getMeta<BudgetNote>(BUDGET_KEY)!.stale, false);
  } finally { await w.cleanup(); }
});

test('a restart keeps what was counted: the reserve holds across it', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200 });
  try {
    w.h.fake.dailyLimit = 25;
    w.seed(30);
    w.publish();
    w.h.clock.advance(HOLD);
    await w.run(1);
    w.h.restart();
    await w.run(3);
    assert.equal(w.noticeRequests().length, 15);
    assert.equal(blocked(w).length, 0);
  } finally { await w.cleanup(); }
});

// ---- confirmations -------------------------------------------------------------------------

test('LOAD-BEARING: the subscribe box asks Molted for nothing while a confirmation would eat into the reserve', async () => {
  const w = await world({ confirmationsPerHour: 50, confirmationsPerDay: 100 });
  try {
    w.h.fake.dailyLimit = 13;
    const server = await w.serve({ trustProxy: true });
    const answers = new Set<string>();
    for (let i = 0; i < 12; i++) {
      const a = await postForm(server.url, { email: `visitor${i}@example.com` }, client());
      answers.add(`${a.status}\n${a.headers}\n${a.body}`);
      await w.h.subscribers!.idle();
    }
    assert.equal(w.subscribeCalls().length, 3, 'three confirmations, and ten sends are left for the day');
    assert.equal(w.h.fake.confirmations.length, 3);
    assert.equal(w.h.fake.sentToday(), 3);
    assert.equal(answers.size, 1, 'every visitor got the same answer, held back or not');
    assert.equal(w.h.fake.budgetReads(), 1, 'twelve uses of the box, one read');
    const health = w.h.subscribers!.health();
    assert.equal(health.confirmationsToday, 3, 'only the ones that reached Molted are counted as that');
    assert.equal(health.confirmationsRefusedToday, 9);
    const d = await doctor(w);
    assert.equal(d.step('subscribe_box')!.status, 'warning');
    assert.match(d.step('subscribe_box')!.why, /the reserve for your own alerts/);
    // Somebody who was held back may try again the next day, and gets their email.
    w.h.clock.advance(DAY);
    await postForm(server.url, { email: 'visitor11@example.com' }, client());
    await w.h.subscribers!.idle();
    assert.equal(w.subscribeCalls().length, 4);
    // The incident still finds its room.
    await w.h.feed([FAIL, FAIL, FAIL]);
    assert.equal(toOwner(w).length, 1);
    assert.equal(blocked(w).length, 0);
  } finally { await w.cleanup(); }
});

test('the subscribe box asks Molted for nothing while the budget cannot be read, and answers as always', async () => {
  const w = await world();
  try {
    const server = await w.serve({ trustProxy: true });
    w.h.fake.failBudget = 1000;
    const held = await postForm(server.url, { email: 'ada@example.com' }, client());
    await w.h.subscribers!.idle();
    assert.equal(w.subscribeCalls().length, 0);
    assert.equal(w.h.subscribers!.health().confirmationsRefusedToday, 1);
    w.h.fake.failBudget = 0;
    w.h.clock.advance(MIN);
    const taken = await postForm(server.url, { email: 'ada@example.com' }, client());
    await w.h.subscribers!.idle();
    assert.equal(w.subscribeCalls().length, 1, 'the same address, a minute later, when Molted could be asked');
    assert.deepEqual([held.status, held.headers, held.body], [taken.status, taken.headers, taken.body]);
  } finally { await w.cleanup(); }
});

// ---- doctor ----------------------------------------------------------------------------------

test('doctor reads the budget itself and says what is left beside the reserve', async () => {
  const w = await world();
  try {
    w.h.fake.dailyLimit = 50; w.h.fake.hourlyLimit = 40; w.h.fake.monthlyLimit = 3000;
    let d = await doctor(w);
    assert.equal(d.step('send_budget')!.status, 'done');
    assert.equal(d.step('send_budget')!.why, 'Molted reports 40 sends left this hour, 50 sends left today and 3000 sends left this month. Notices and confirmation emails stop while fewer than 5, 10 and 20 would be left, so that much stays free for your own alerts.');
    w.h.fake.dailyLimit = 8;
    d = await doctor(w);
    assert.equal(d.step('send_budget')!.status, 'warning');
    assert.match(d.step('send_budget')!.why, /^Molted reports 40 sends left this hour, 8 sends left today and 3000 sends left this month\. .* Right now the reserve holds subscriber email back\.$/);
    w.h.fake.dailyLimit = null; w.h.fake.hourlyLimit = null; w.h.fake.monthlyLimit = null;
    d = await doctor(w);
    assert.match(d.step('send_budget')!.why, /^Molted reports no limit this hour, no limit today and no limit this month\./);
    for (const s of ['send_budget', 'notices', 'subscribe_box']) assert.doesNotMatch(`${d.step(s)!.why} ${d.step(s)!.do ?? ''}`, /[—–!]/);
  } finally { await w.cleanup(); }
});

test('the client under test never leaves loopback', () => {
  assert.throws(() => new MoltedClient({ baseUrl: 'https://mailbox.molted.email' }), /loopback/);
});
