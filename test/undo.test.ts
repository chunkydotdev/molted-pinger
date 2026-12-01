// `undo`: take back what was just posted. Inside the hold nothing was emailed and nothing
// will be. After the hold the page is corrected and the answer says what cannot be recalled.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FAIL, OK, type Harness } from './harness.ts';
import { buildPublicStatus } from '../src/public.ts';
import { parseCommand } from '../src/replies.ts';
import { Subscribers } from '../src/subscribers.ts';
import { DAY, HOUR, MIN, OWNER, SECOND, world, type World } from './subscribers-world.ts';

const HOLD = 120 * SECOND;

/** A world with an open monitor incident on the public check, and its alert thread. */
async function down(subs: Record<string, unknown> = {}, opts: { setup?: boolean } = {}) {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200, ...subs }, {}, opts);
  await w.h.feed([FAIL, FAIL, FAIL]);
  const inc = w.h.store.getIncident(w.h.store.getOpenIncident('api')!.id)!;
  return { w, h: w.h, inc, threadId: inc.threadId! };
}

/** One reply from the owner, read and answered. Returns the confirmation text, or null when nothing was sent. */
async function say(h: Harness, threadId: string, text: string, over: Record<string, unknown> = {}): Promise<{ applied: number; answer: string | null }> {
  const before = h.fake.queued().filter((s) => s.recipientEmail === OWNER).length;
  h.fake.addInbound(threadId, { from: OWNER, text, ...over });
  const applied = await h.poller.poll();
  await h.notifier.flush();
  const sent = h.fake.queued().filter((s) => s.recipientEmail === OWNER);
  return { applied, answer: sent.length > before ? String(sent.at(-1)!.payload.text) : null };
}

const incidents = (w: World) => buildPublicStatus({ config: w.h.config, store: w.h.store, now: w.h.clock.now() }).incidents;

test('the grammar: undo stands alone', () => {
  assert.deepEqual(parseCommand('undo'), { kind: 'undo' });
  assert.deepEqual(parseCommand('  UNDO.  \n> quoted alert'), { kind: 'undo' });
  assert.equal(parseCommand('undo that please'), null, 'a sentence is not a command');
  assert.equal(parseCommand('undone'), null);
  assert.equal(parseCommand('undo the last update'), null);
});

test('the confirmation of a publishing reply says when notices leave and to how many people', async () => {
  const { w, h, threadId } = await down();
  try {
    w.seed(3);
    await h.subscribers!.refreshStats();
    const posted = await say(h, threadId, 'publish We are looking into it.');
    assert.match(posted.answer!, /Subscribers get this by email in 2 minutes, at about 2026-11-27 12:0\d UTC\. At the last check, just now, 3 addresses had confirmed\. The list is read again when the notices leave, and every address that has confirmed by then gets one\. Reply undo before then to take it back and send nothing\./);
    const updated = await say(h, threadId, 'update Found it.');
    assert.match(updated.answer!, /Subscribers get this by email in 2 minutes/);
    const resolved = await say(h, threadId, 'resolve');
    assert.match(resolved.answer!, /Subscribers get this by email in 2 minutes/);
  } finally { await w.cleanup(); }
});

test('the confirmation is honest when nobody has subscribed, and when the count is not known', async () => {
  const { w, h, threadId } = await down();
  try {
    // The reply reader asks Molted before it answers. A count of zero is a reading, not a promise.
    const nobody = await say(h, threadId, 'publish');
    assert.match(nobody.answer!, /At the last check, just now, no address had confirmed\. The list is read again when the notices leave/);
    assert.doesNotMatch(nobody.answer!, /Nobody has confirmed|no email goes out/);
    // When Molted cannot be asked and nothing was ever stored, it says that it does not know.
    h.fake.failStats = true;
    h.store.setMeta('subscriber_stats', null);
    const unknown = await say(h, threadId, 'update Still looking.');
    assert.match(unknown.answer!, /The number of confirmed addresses has not been read from Molted yet, so how many people get it is not known\./);
  } finally { await w.cleanup(); }
});

test('without subscribers the confirmation says nothing about notices, as before', async () => {
  const { w, h, threadId } = await down({ enabled: false }, { setup: false });
  try {
    const posted = await say(h, threadId, 'publish');
    assert.doesNotMatch(posted.answer!, /ubscriber|email|undo before/);
    // `undo` itself works on any public page.
    const undone = await say(h, threadId, 'undo');
    assert.match(undone.answer!, /^Removed from the public status page\. The post is gone\./);
    assert.doesNotMatch(undone.answer!, /ubscriber|email/);
    assert.deepEqual(incidents(w), []);
  } finally { await w.cleanup(); }
});

test('UNDO inside the hold: the first update takes the whole post with it, and nobody is ever emailed', async () => {
  const { w, h, inc, threadId } = await down();
  try {
    w.seed(3);
    await say(h, threadId, 'publish Update on this, call me');
    assert.equal(incidents(w).length, 1, 'a private note became a public post');
    h.clock.advance(MIN);
    const undone = await say(h, threadId, 'undo');
    assert.equal(undone.applied, 1);
    assert.match(undone.answer!, /^Removed from the public status page\. The post is gone\./);
    assert.match(undone.answer!, /Text {5}Update on this, call me/);
    assert.match(undone.answer!, /No email was sent to subscribers\./);
    assert.deepEqual(incidents(w), []);
    assert.equal(h.store.latestPostForIncident(inc.id), null);
    for (let i = 0; i < 5; i++) { h.clock.advance(HOLD); await w.run(2); }
    assert.equal(w.noticeRequests().length, 0, 'the notices were never queued');
    // The incident is free for a new post.
    assert.equal((await say(h, threadId, 'publish The API returns errors.')).applied, 1);
    assert.equal(incidents(w).length, 1);
  } finally { await w.cleanup(); }
});

test('UNDO inside the hold: a later update goes, the earlier ones stay and their notices are untouched', async () => {
  const { w, h, threadId } = await down();
  try {
    const readers = w.seed(2);
    await say(h, threadId, 'publish We are looking into it.');
    h.clock.advance(HOLD);
    await w.run(2);
    assert.equal(w.noticeRequests().length, 2, 'the first update went out');
    await say(h, threadId, 'update wrong thread, sorry');
    const undone = await say(h, threadId, 'undo');
    assert.match(undone.answer!, /The post keeps its earlier updates\./);
    assert.match(undone.answer!, /No email was sent to subscribers\./);
    const post = incidents(w)[0]!;
    assert.deepEqual(post.updates.map((u) => u.text), ['We are looking into it.']);
    h.clock.advance(HOLD);
    await w.run(3);
    assert.deepEqual([...w.noticesTo().entries()].sort(), readers.map((r) => [r, 1]).sort());
  } finally { await w.cleanup(); }
});

test('UNDO of the update that closed a post opens it again, even when the incident is long over', async () => {
  const { w, h, inc, threadId } = await down();
  try {
    w.seed(1);
    await say(h, threadId, 'publish');
    h.clock.advance(HOLD);
    await w.run(2);
    await h.feed([OK, OK]);
    h.clock.advance(30 * HOUR);
    await say(h, threadId, 'resolve All good.');
    assert.equal(h.store.openPostForIncident(inc.id), null);
    h.clock.advance(MIN);
    // The post is closed and the incident ended more than a day ago. `undo` is still read for an hour, and only `undo`.
    assert.equal((await say(h, threadId, 'publish Again.')).applied, 0);
    const undone = await say(h, threadId, 'undo');
    assert.match(undone.answer!, /The post is open again\./);
    assert.match(undone.answer!, /No email was sent to subscribers\./);
    assert.ok(h.store.openPostForIncident(inc.id));
    assert.equal(incidents(w)[0]!.resolvedAt, null);
    h.clock.advance(HOLD);
    await w.run(2);
    assert.equal(w.noticeRequests().length, 1, 'only the first update was ever emailed');
  } finally { await w.cleanup(); }
});

test('UNDO after the hold: the page is corrected, and the answer says plainly that the notices are out', async () => {
  const { w, h, threadId } = await down();
  try {
    w.seed(3);
    await say(h, threadId, 'publish Update on this, call me');
    h.clock.advance(HOLD);
    await w.run(2);
    assert.equal(w.noticeRequests().length, 3);
    const undone = await say(h, threadId, 'undo');
    assert.match(undone.answer!, /^Removed from the public status page\. The post is gone\./);
    assert.match(undone.answer!, /3 of 3 email notices had already been sent and cannot be recalled\./);
    assert.doesNotMatch(undone.answer!, /No email was sent/);
    assert.deepEqual(incidents(w), []);
  } finally { await w.cleanup(); }
});

test('UNDO after the hold with a queue still waiting: what is left is cancelled, and both numbers are told', async () => {
  const { w, h, threadId } = await down({ noticesPerHour: 2, noticesPerDay: 200 });
  try {
    w.seed(7);
    await say(h, threadId, 'publish');
    h.clock.advance(HOLD);
    await w.run(3);
    assert.equal(w.noticeRequests().length, 2);
    const undone = await say(h, threadId, 'undo');
    assert.match(undone.answer!, /2 of 7 email notices had already been sent and cannot be recalled\. The other 5 were cancelled\./);
    for (let i = 0; i < 4; i++) { h.clock.advance(HOUR); await w.run(2); }
    assert.equal(w.noticeRequests().length, 2, 'the cancelled ones never go out');
    assert.deepEqual(h.store.noticeQueue(), { waiting: 0, updates: 0 });
  } finally { await w.cleanup(); }
});

test('an undo that reached Molted before the hold ended is read before the notices are queued', async () => {
  const { w, h, threadId } = await down();
  try {
    w.seed(3);
    // The monitor as `run` builds it: the notice queue takes a last look at the replies.
    const subscribers = new Subscribers({ config: h.config, store: h.store, molted: h.molted, now: h.clock.now, lastLook: () => h.poller.poll() });
    await say(h, threadId, 'publish Update on this, call me');
    h.clock.advance(HOLD - SECOND);
    // The owner's undo is in the thread, and the reply reader has not come round yet.
    h.fake.addInbound(threadId, { from: OWNER, text: 'undo' });
    h.clock.advance(2 * SECOND);
    await subscribers.tick();
    await h.notifier.flush();
    await subscribers.tick();
    assert.equal(w.noticeRequests().length, 0, 'nobody was emailed');
    assert.deepEqual(incidents(w), []);
    assert.match(String(h.fake.queued().at(-1)!.payload.text), /No email was sent to subscribers\./);
  } finally { await w.cleanup(); }
});

test('UNDO has the strict trust of publish: without a DMARC pass nothing is removed, and the owner is told so once', async () => {
  const { w, h, threadId } = await down();
  try {
    await say(h, threadId, 'publish');
    // A stranger and a flagged message first: silence, and they do not use the one answer up.
    for (const forged of [{ from: 'mallory@evil.test' }, { flags: ['possible_spoofed_reply'] }]) {
      assert.deepEqual(await say(h, threadId, 'undo', forged), { applied: 0, answer: null }, JSON.stringify(forged));
    }
    const first = await say(h, threadId, 'undo', { dmarc: 'none' });
    assert.equal(first.applied, 0);
    assert.match(first.answer!, /could not be verified as coming from you, so nothing was posted and nothing was changed\./);
    for (const forged of [{ dmarc: 'none' }, { dmarc: 'fail' }, { noAuth: true }, { dmarc: null }, { from: 'mallory@evil.test' }, { flags: ['possible_spoofed_reply'] }]) {
      assert.deepEqual(await say(h, threadId, 'undo', forged), { applied: 0, answer: null }, JSON.stringify(forged));
    }
    assert.equal(incidents(w).length, 1, 'the post is still there');
  } finally { await w.cleanup(); }
});

test('undo with nothing to undo says so and changes nothing', async () => {
  const { w, h, threadId } = await down();
  try {
    const r = await say(h, threadId, 'undo');
    assert.match(r.answer!, /^Nothing was removed\. This incident has no post on the public status page\./);
    // The same reply is never applied twice.
    await say(h, threadId, 'publish');
    await say(h, threadId, 'undo');
    assert.equal(await h.poller.poll(), 0);
    h.restart();
    assert.equal(await h.poller.poll(), 0);
    assert.deepEqual(incidents(w), []);
    h.clock.advance(DAY);
  } finally { await w.cleanup(); }
});
