// What the pinger says about email notices before they leave. Two rules:
//   1. No sentence built from a stored count says as a fact that nobody will be emailed. It
//      says what was read and when, and that the list is read again when the notices leave.
//   2. An update inside its hold is visible in `doctor`, apart from the notices that wait.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FAIL, type Harness } from './harness.ts';
import { buildPublicStatus } from '../src/public.ts';
import { checkSubscriberSetup } from '../src/subscriber-setup.ts';
import { noticeHealth, noticePlanText, subscriberStats } from '../src/subscribers.ts';
import { MIN, OWNER, SECOND, world } from './subscribers-world.ts';

const HOLD = 120 * SECOND;

async function down(subs: Record<string, unknown> = {}) {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200, ...subs });
  await w.h.feed([FAIL, FAIL, FAIL]);
  const inc = w.h.store.getIncident(w.h.store.getOpenIncident('api')!.id)!;
  return { w, h: w.h, threadId: inc.threadId! };
}

async function say(h: Harness, threadId: string, text: string): Promise<string | null> {
  const before = h.fake.queued().filter((s) => s.recipientEmail === OWNER).length;
  h.fake.addInbound(threadId, { from: OWNER, text });
  await h.poller.poll();
  await h.notifier.flush();
  const sent = h.fake.queued().filter((s) => s.recipientEmail === OWNER);
  return sent.length > before ? String(sent.at(-1)!.payload.text) : null;
}

/** The sentence the command line prints, built the way `incident publish` builds it: from the store alone. */
function cliPlan(h: Harness, updateId: string): string {
  const found = h.store.getUpdate(updateId)!;
  return noticePlanText(h.config, h.store, found.update, 'cli', h.clock.now());
}

const NEVER_SAID = /Nobody has confirmed|no email goes out|nobody (is|will be) emailed|The list has \d+ confirmed/i;

test('the command line: a stored count of zero is reported with its age, never as "nobody gets it"', async () => {
  const w = await world();
  try {
    // The monitor read the list while it was empty. Three minutes later one person has confirmed.
    await w.h.subscribers!.refreshStats();
    assert.equal(subscriberStats(w.h.store)!.active, 0);
    w.h.clock.advance(3 * MIN);
    const [reader] = w.seed(1);
    const before = w.h.fake.requests.length;
    const said = cliPlan(w.h, w.publish().updateId);
    assert.equal(w.h.fake.requests.length, before, 'the command line asks Molted nothing');
    assert.doesNotMatch(said, NEVER_SAID);
    assert.equal(said, 'Subscribers get this by email in 2 minutes, at about 2026-11-27 12:05 UTC. At the last check, 3 minutes ago, no address had confirmed. '
      + 'The list is read again when the notices leave, and every address that has confirmed by then gets one. Run incident undo with the post id before then to take it back and send nothing.');
    // And the notice does go out, to the person the stored count did not know about.
    w.h.clock.advance(HOLD);
    await w.run(2);
    assert.deepEqual([...w.noticesTo().keys()], [reader]);
  } finally { await w.cleanup(); }
});

test('the command line: a count that was never read says so, and a stored one says how many and when', async () => {
  const w = await world();
  try {
    const never = cliPlan(w.h, w.publish().updateId);
    assert.doesNotMatch(never, NEVER_SAID);
    assert.match(never, /The number of confirmed addresses has not been read from Molted yet, so how many people get it is not known\. The list is read again when the notices leave/);
    w.seed(1);
    await w.h.subscribers!.refreshStats();
    assert.match(cliPlan(w.h, w.publish('Second.').updateId), /At the last check, just now, 1 address had confirmed\. The list is read again/);
    w.seed(2, 'more');
    await w.h.subscribers!.refreshStats();
    w.h.clock.advance(61 * MIN);
    assert.match(cliPlan(w.h, w.publish('Third.').updateId), /At the last check, 1 hour 1 minute ago, 3 addresses had confirmed\./);
  } finally { await w.cleanup(); }
});

test('by reply: publish, update and resolve read the count from Molted at that moment', async () => {
  const { w, h, threadId } = await down();
  try {
    // The stored count is old and says nobody. The reply reader holds the key, so it asks.
    await h.subscribers!.refreshStats();
    h.clock.advance(9 * MIN);
    w.seed(1);
    const posted = await say(h, threadId, 'publish We are looking into it.');
    assert.doesNotMatch(posted!, NEVER_SAID);
    assert.match(posted!, /Subscribers get this by email in 2 minutes, at about 2026-11-27 12:1\d UTC\. At the last check, just now, 1 address had confirmed\. The list is read again when the notices leave, and every address that has confirmed by then gets one\. Reply undo before then to take it back and send nothing\./);
    w.seed(1, 'second');
    assert.match((await say(h, threadId, 'update Found it.'))!, /At the last check, just now, 2 addresses had confirmed\./);
    assert.match((await say(h, threadId, 'resolve'))!, /At the last check, just now, 2 addresses had confirmed\./);
    const reads = h.fake.requests.filter((r) => /\/lists\/[^/]+\/stats$/.test(r.path));
    assert.ok(reads.length >= 3 && reads.every((r) => r.method === 'GET'), 'one read per publishing reply, and only reads');
  } finally { await w.cleanup(); }
});

test('by reply: when Molted cannot be asked, the answer falls back to the stored count with its age, or says it was never read', async () => {
  const { w, h, threadId } = await down();
  try {
    h.fake.failStats = true;
    const never = await say(h, threadId, 'publish');
    assert.doesNotMatch(never!, NEVER_SAID);
    assert.match(never!, /The number of confirmed addresses has not been read from Molted yet, so how many people get it is not known\./);
    h.fake.failStats = false;
    await h.subscribers!.refreshStats();
    h.clock.advance(4 * MIN);
    h.fake.failStats = true;
    assert.match((await say(h, threadId, 'update Still looking.'))!, /At the last check, 4 minutes ago, no address had confirmed\. The list is read again/);
  } finally { await w.cleanup(); }
});

test('undo speaks of what was read when the notices were queued, not of a stored count', async () => {
  const { w, h, threadId } = await down();
  try {
    await say(h, threadId, 'publish');
    h.clock.advance(HOLD);
    await w.run(2);
    const undone = await say(h, threadId, 'undo');
    assert.match(undone!, /The list was read when the hold ended and no address had confirmed then, so no email went out\./);
  } finally { await w.cleanup(); }
});

test('doctor shows an update inside its hold: how many, to about how many addresses, and when the first leaves', async () => {
  const w = await world();
  try {
    w.seed(2);
    const idle = await checkSubscriberSetup(w.h.molted, w.h.config, w.h.store, w.h.clock.now());
    assert.equal(idle.report!.notices.held, null, 'nothing is held when nothing was published');

    const first = w.publish();
    w.h.clock.advance(30 * SECOND);
    w.update(first.publicId, 'Found it.');
    await w.run(2);
    const d = await checkSubscriberSetup(w.h.molted, w.h.config, w.h.store, w.h.clock.now());
    const n = d.report!.notices;
    assert.equal(n.waiting, 0, 'nothing is queued yet, as before');
    assert.deepEqual(n.held, { updates: 2, firstLeavesAt: '2026-11-27T12:02:00.000Z', recipients: 2, recipientsReadAt: new Date(w.h.clock.now()).toISOString() });
    const step = d.steps.find((s) => s.id === 'notices')!;
    assert.equal(step.status, 'done', 'a hold is normal, not a problem');
    assert.match(step.why, /^2 published updates are inside their hold and not emailed yet\. The first notices leave at about 2026-11-27 12:02 UTC, in 1 minute\. At the last check, just now, 2 addresses had confirmed\. The list is read again when the notices leave\. Run incident undo with the post id before then and nobody is emailed\. No notice is waiting\./);
    // The public page says nothing about a normal hold.
    assert.equal(buildPublicStatus({ config: w.h.config, store: w.h.store, now: w.h.clock.now() }).notices, null);

    // Without a key doctor cannot ask, and says what the monitor last stored, or that nothing was.
    const blind = await checkSubscriberSetup(null, w.h.config, w.h.store, w.h.clock.now());
    assert.deepEqual(blind.report!.notices.held, { updates: 2, firstLeavesAt: '2026-11-27T12:02:00.000Z', recipients: null, recipientsReadAt: null });
    assert.match(blind.steps.find((s) => s.id === 'notices')!.why, /The number of confirmed addresses has not been read from Molted yet\./);

    // After the hold the notices are queued and sent, and nothing is held any more.
    w.h.clock.advance(HOLD);
    await w.run(3);
    assert.equal(noticeHealth(w.h.store, w.h.config, w.h.clock.now()).held, null);
  } finally { await w.cleanup(); }
});

test('doctor says so when a hold is over and the monitor has not queued the notices', async () => {
  const w = await world();
  try {
    w.seed(1);
    w.publish();
    w.h.clock.advance(HOLD + 5 * MIN);
    const d = await checkSubscriberSetup(w.h.molted, w.h.config, w.h.store, w.h.clock.now());
    assert.equal(d.report!.notices.held!.updates, 1);
    assert.match(d.steps.find((s) => s.id === 'notices')!.why, /^1 published update is past its hold and not emailed yet\. Its hold ended at 2026-11-27 12:02 UTC, 5 minutes ago\. The running monitor queues the notices within seconds, so it may not be running\./);
  } finally { await w.cleanup(); }
});
