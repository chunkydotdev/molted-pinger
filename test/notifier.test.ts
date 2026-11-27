import { test } from 'node:test';
import assert from 'node:assert/strict';
import { harness, FAIL, OK } from './harness.ts';
import { HOUR, MIN } from './helpers.ts';

test('one incident is one Molted thread, and the next incident gets its own', async () => {
  const h = await harness();
  try {
    await h.feed([FAIL, FAIL, FAIL]);
    h.clock.advance(11 * MIN);
    await h.feed([OK, OK]);
    h.clock.advance(11 * MIN);
    await h.feed([FAIL, FAIL, FAIL]);
    const sent = h.fake.queued();
    assert.equal(sent.length, 3);
    // Molted starts a new thread for every send that names none.
    assert.equal(sent[0]!.threadId, null);
    assert.equal(sent[2]!.threadId, null);
    const threads = [...h.fake.threads.values()];
    assert.equal(threads.length, 2);
    // The recovery went into the first incident's thread, with our own threading headers.
    const first = threads.find((t) => t.messages.length === 2)!;
    assert.equal(sent[1]!.threadId, first.id);
    assert.equal(sent[1]!.headers?.['In-Reply-To'], first.messages[0]!.messageIdHeader);
    assert.match(String(sent[1]!.payload.subject), /^Re: \[down\] API health #/);
  } finally { await h.cleanup(); }
});

test('every send uses an underscore bucket per event and check, with inline content', async () => {
  const h = await harness();
  try {
    await h.feed([FAIL, FAIL, FAIL]);
    h.clock.advance(MIN);
    await h.feed([OK, OK]);
    const [opened, recovered] = h.fake.queued();
    assert.equal(opened!.templateId, '_pinger-opened-api');
    assert.equal(recovered!.templateId, '_pinger-recovered-api');
    assert.equal(recovered!.status, 'queued', 'a recovery is not blocked by the cooldown of the alert that opened the incident');
    assert.ok(typeof opened!.payload.text === 'string' && typeof opened!.payload.html === 'string');
    assert.equal(opened!.recipientEmail, 'dev@example.com');
  } finally { await h.cleanup(); }
});

test('dedupe keys are deterministic per incident, event and attempt', async () => {
  const h = await harness();
  try {
    await h.feed([FAIL, FAIL, FAIL]);
    const inc = h.store.getOpenIncident('api')!;
    assert.equal(h.fake.sends[0]!.dedupeKey, `pinger-${inc.ref}-opened-a0`);
  } finally { await h.cleanup(); }
});

test('blocked: cooldown stays in the outbox and is retried with a new attempt key', async () => {
  const h = await harness();
  try {
    h.fake.forceCooldown = 2;
    await h.feed([FAIL, FAIL, FAIL]);
    assert.equal(h.fake.queued().length, 0);
    assert.equal(h.store.pendingOutbox().length, 1);
    assert.match(h.notifier.health().lastError!.message, /cooldown/);
    // Not due yet: nothing is sent again straight away.
    await h.notifier.flush();
    assert.equal(h.fake.sends.length, 1);
    h.clock.advance(2 * MIN);
    await h.notifier.flush();
    h.clock.advance(5 * MIN);
    await h.notifier.flush();
    assert.equal(h.fake.queued().length, 1);
    assert.equal(h.store.pendingOutbox().length, 0);
    const inc = h.store.getOpenIncident('api')!;
    // A blocked send uses up its dedupeKey in Molted, so each retry needs a fresh one.
    assert.deepEqual(h.fake.sends.map((s) => s.dedupeKey), [`pinger-${inc.ref}-opened-a0`, `pinger-${inc.ref}-opened-a1`, `pinger-${inc.ref}-opened-a2`]);
    // The thread is the one of the accepted send, not one of the blocked ones.
    const t = h.fake.threads.get(h.store.getIncident(inc.id)!.threadId!)!;
    assert.equal(t.metadata.queue, undefined);
  } finally { await h.cleanup(); }
});

test('a flapping check: the second alert waits out the 10 minute bucket locally, then goes out', async () => {
  const h = await harness();
  try {
    await h.feed([FAIL, FAIL, FAIL, OK, OK, FAIL, FAIL, FAIL]);
    // Second "opened" for the same check inside 10 minutes. Molted would block it (same bucket,
    // recipient and mailbox) and file a blocked thread, so the pinger holds it without asking.
    assert.equal(h.fake.sends.filter((s) => s.status === 'blocked').length, 0);
    assert.equal(h.store.pendingOutbox().length, 1);
    for (let i = 0; i < 12; i++) {
      h.clock.advance(MIN);
      await h.notifier.flush();
    }
    assert.equal(h.store.pendingOutbox().length, 0);
    assert.equal(h.fake.sends.filter((s) => s.status === 'blocked').length, 0);
    assert.equal(h.fake.queued().filter((s) => s.templateId === '_pinger-opened-api').length, 2);
  } finally { await h.cleanup(); }
});

test('a 5xx keeps the item and retries with the SAME dedupe key, so nothing is sent twice', async () => {
  const h = await harness();
  try {
    h.fake.fail5xx = 1;
    await h.feed([FAIL, FAIL, FAIL]);
    assert.equal(h.fake.sends.length, 0);
    assert.equal(h.store.pendingOutbox().length, 1);
    assert.match(h.notifier.health().lastError!.message, /503/);
    h.clock.advance(2 * MIN);
    await h.notifier.flush();
    assert.equal(h.fake.queued().length, 1);
    assert.match(h.fake.sends[0]!.dedupeKey, /-opened-a0$/);
  } finally { await h.cleanup(); }
});

test('a crash after Molted accepted the send does not send twice: duplicate counts as sent', async () => {
  const h = await harness();
  try {
    await h.feed([FAIL, FAIL, FAIL]);
    assert.equal(h.fake.queued().length, 1);
    // Simulate the crash: the outbox row never learned it was sent.
    const row = h.store.allOutbox()[0]!;
    h.store.updateOutbox(row.id, { status: 'pending', sentAt: null, nextAttemptAt: 0 });
    h.store.updateIncident(row.incidentId!, { threadId: null, firstSentAt: null });
    h.restart();
    await h.notifier.flush();
    assert.equal(h.fake.queued().length, 1);
    assert.equal(h.store.pendingOutbox().length, 0);
    assert.ok(h.store.getIncident(row.incidentId!)!.threadId, 'the thread is found again');
  } finally { await h.cleanup(); }
});

test('an opened alert that was never sent is dropped with its recovery when the incident closes first', async () => {
  const h = await harness();
  try {
    h.fake.forceCooldown = 99;
    await h.feed([FAIL, FAIL, FAIL]);
    assert.equal(h.store.pendingOutbox().length, 1);
    await h.feed([OK, OK]);
    h.fake.forceCooldown = 0;
    h.clock.advance(HOUR);
    await h.notifier.flush();
    assert.equal(h.fake.queued().length, 0, 'neither the alert nor the recovery goes out');
    assert.equal(h.store.pendingOutbox().length, 0);
    assert.deepEqual(h.store.allOutbox().map((o) => o.status), ['dropped']);
  } finally { await h.cleanup(); }
});

test('a recovery is sent when its alert was sent', async () => {
  const h = await harness();
  try {
    await h.feed([FAIL, FAIL, FAIL]);
    h.fake.forceCooldown = 1;
    await h.feed([OK, OK]);
    assert.equal(h.store.pendingOutbox().length, 1);
    h.clock.advance(5 * MIN);
    await h.notifier.flush();
    assert.equal(h.fake.queued().length, 2);
  } finally { await h.cleanup(); }
});

test('the daily cap is hard: one notice, then nothing until midnight UTC', async () => {
  const checks = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, name: `Check ${id}`, url: 'http://127.0.0.1:9/' }));
  const h = await harness({ limits: { maxEmailsPerDay: 3 }, checks });
  try {
    for (const c of checks) await h.feed([FAIL, FAIL, FAIL], c.id);
    const sent = h.fake.queued();
    assert.equal(sent.filter((s) => s.templateId.startsWith('_pinger-opened-')).length, 3);
    const notices = sent.filter((s) => s.templateId === '_pinger-cap');
    assert.equal(notices.length, 1);
    assert.match(String(notices[0]!.payload.text), /paused until midnight UTC/);
    assert.equal(sent.length, 4);
    assert.equal(h.notifier.health().capReached, true);
    assert.equal(h.store.pendingOutbox().length, 2);
    // Later the same day: still nothing, and no second notice.
    h.clock.advance(6 * HOUR);
    await h.notifier.flush();
    assert.equal(h.fake.queued().length, 4);
    const capCalls = () => h.fake.requests.filter((r) => (r.body as { templateId?: string } | undefined)?.templateId === '_pinger-cap').length;
    assert.equal(capCalls(), 1, 'the notice is asked for once, not on every flush');
    // After midnight UTC the held alerts for incidents still open go out.
    h.clock.advance(7 * HOUR);
    await h.notifier.flush();
    assert.equal(h.fake.queued().filter((s) => s.templateId.startsWith('_pinger-opened-')).length, 5);
    assert.equal(h.notifier.health().capReached, false);
  } finally { await h.cleanup(); }
});

test('a permanent block is marked failed and shown, not retried forever', async () => {
  const h = await harness();
  try {
    await h.feed([FAIL, FAIL, FAIL]);
    // "suppressed" cannot be forced through the fake's switches, so drive the handler directly.
    const res = h.notifier.classify({ requestId: 'r', status: 'blocked', reason: 'suppressed' });
    assert.equal(res, 'failed');
    assert.equal(h.notifier.classify({ requestId: 'r', status: 'blocked', reason: 'cooldown' }), 'retry');
    assert.equal(h.notifier.classify({ requestId: 'r', status: 'blocked', reason: 'daily_limit_exceeded' }), 'retry');
    assert.equal(h.notifier.classify({ requestId: 'r', status: 'blocked', reason: 'free_sends_paused' }), 'retry');
    assert.equal(h.notifier.classify({ requestId: 'r', status: 'blocked', reason: 'duplicate' }), 'sent');
    assert.equal(h.notifier.classify({ requestId: 'r', status: 'queued' }), 'sent');
    assert.equal(h.notifier.classify({ requestId: 'r', status: 'pending_approval', reason: 'autonomy_level' }), 'sent');
  } finally { await h.cleanup(); }
});

test('Molted daily limit: blocked, kept, retried later', async () => {
  const h = await harness();
  try {
    h.fake.dailyLimitHit = true;
    await h.feed([FAIL, FAIL, FAIL]);
    assert.equal(h.fake.queued().length, 0);
    assert.match(h.notifier.health().lastError!.message, /daily_limit_exceeded/);
    h.fake.dailyLimitHit = false;
    h.clock.advance(20 * MIN);
    await h.notifier.flush();
    assert.equal(h.fake.queued().length, 1);
    assert.equal(h.notifier.health().outboxDepth, 0);
  } finally { await h.cleanup(); }
});

test('when the thread cannot be found yet, follow-ups wait and then adopt a new thread', async () => {
  const h = await harness();
  try {
    h.fake.skipProjection = true;
    await h.feed([FAIL, FAIL, FAIL]);
    const inc = h.store.getOpenIncident('api')!;
    assert.equal(h.store.getIncident(inc.id)!.threadId, null);
    h.fake.skipProjection = false;
    await h.feed([OK, OK]);
    assert.equal(h.fake.queued().length, 1, 'the recovery waits for the thread');
    h.clock.advance(6 * MIN);
    await h.notifier.flush();
    assert.equal(h.fake.queued().length, 2);
    assert.ok(h.store.getIncident(inc.id)!.threadId);
  } finally { await h.cleanup(); }
});

test('the test alert goes out threadless with its own bucket', async () => {
  const h = await harness();
  try {
    const r = await h.notifier.sendTest('unit');
    assert.equal(r.status, 'queued');
    assert.equal(h.fake.queued()[0]!.templateId, '_pinger-test');
    // The fake's own cooldown rule (not the forced switch): same bucket, recipient and mailbox within 10 minutes.
    const again = await h.notifier.sendTest('unit-2');
    assert.deepEqual([again.status, again.reason], ['blocked', 'cooldown']);
    h.clock.advance(11 * MIN);
    assert.equal((await h.notifier.sendTest('unit-3')).status, 'queued');
  } finally { await h.cleanup(); }
});
