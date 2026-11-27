import { test } from 'node:test';
import assert from 'node:assert/strict';
import { harness, FAIL, OK, SLOW } from './harness.ts';
import { MIN } from './helpers.ts';

test('three fails open one incident and one email, further fails add none', async () => {
  const h = await harness();
  try {
    await h.feed([FAIL, FAIL]);
    assert.equal(h.fake.queued().length, 0);
    assert.equal(h.store.getOpenIncident('api'), null);
    await h.feed([FAIL, FAIL, FAIL]);
    assert.equal(h.fake.queued().length, 1);
    const inc = h.store.getOpenIncident('api')!;
    assert.equal(inc.kind, 'down');
    assert.match(String(h.fake.queued()[0]!.payload.subject), /^\[down\] API health #[a-z0-9]{6}$/);
  } finally { await h.cleanup(); }
});

test('flapping under the threshold sends nothing', async () => {
  const h = await harness();
  try {
    await h.feed([FAIL, FAIL, OK, FAIL, FAIL, OK, FAIL, OK, FAIL, FAIL, OK]);
    assert.equal(h.fake.sends.length, 0);
    assert.equal(h.store.getState('api').status, 'up');
  } finally { await h.cleanup(); }
});

test('recovery closes the incident and reports the duration', async () => {
  const h = await harness();
  try {
    await h.feed([FAIL, FAIL, FAIL]);
    h.clock.advance(12 * MIN);
    await h.feed([OK, OK]);
    assert.equal(h.store.getOpenIncident('api'), null);
    const sent = h.fake.queued();
    assert.equal(sent.length, 2);
    assert.match(String(sent[1]!.payload.text), /recovered/i);
    assert.match(String(sent[1]!.payload.text), /12 minutes/);
  } finally { await h.cleanup(); }
});

test('a restart keeps state and streaks, so it never re-alerts', async () => {
  const h = await harness();
  try {
    await h.feed([FAIL, FAIL]);
    h.restart();
    // The streak survived: one more fail is the third.
    await h.feed([FAIL]);
    assert.equal(h.store.getState('api').status, 'down');
    assert.equal(h.fake.queued().length, 1);
    const id = h.store.getOpenIncident('api')!.id;
    h.restart();
    await h.feed([FAIL, FAIL, FAIL, FAIL]);
    assert.equal(h.fake.queued().length, 1, 'no second alert after a restart');
    assert.equal(h.store.getOpenIncident('api')!.id, id);
    h.restart();
    await h.feed([OK, OK]);
    assert.equal(h.fake.queued().length, 2);
    assert.equal(h.store.getOpenIncident('api'), null);
  } finally { await h.cleanup(); }
});

test('a slow incident that turns down escalates in the same thread', async () => {
  const h = await harness();
  try {
    await h.feed([SLOW, SLOW, SLOW]);
    const inc = h.store.getOpenIncident('api')!;
    assert.equal(inc.kind, 'slow');
    assert.match(String(h.fake.queued()[0]!.payload.subject), /^\[slow\] /);
    await h.feed([FAIL, FAIL, FAIL]);
    assert.equal(h.store.getOpenIncident('api')!.id, inc.id);
    const sent = h.fake.queued();
    assert.equal(sent.length, 2);
    assert.equal(sent[1]!.threadId, h.store.getIncident(inc.id)!.threadId);
    assert.match(String(sent[1]!.payload.text), /now down/);
  } finally { await h.cleanup(); }
});

test('reminders repeat while open and not acknowledged, and stop after ack', async () => {
  const h = await harness({ defaults: { remindEveryMinutes: 60 } });
  try {
    await h.feed([FAIL, FAIL, FAIL]);
    h.clock.advance(59 * MIN);
    h.monitor.enqueueReminders();
    await h.notifier.flush();
    assert.equal(h.fake.queued().length, 1);
    h.clock.advance(2 * MIN);
    h.monitor.enqueueReminders();
    h.monitor.enqueueReminders();
    await h.notifier.flush();
    assert.equal(h.fake.queued().length, 2, 'one reminder, not two');
    assert.match(String(h.fake.queued()[1]!.payload.text), /still down/);
    const inc = h.store.getOpenIncident('api')!;
    h.store.updateIncident(inc.id, { ackedAt: h.clock.now() });
    h.clock.advance(180 * MIN);
    h.monitor.enqueueReminders();
    await h.notifier.flush();
    assert.equal(h.fake.queued().length, 2);
  } finally { await h.cleanup(); }
});

test('tick runs each check when its interval is due', async () => {
  const h = await harness({ checks: [{ id: 'api', name: 'API health', url: 'http://127.0.0.1:9/', intervalSeconds: 30 }, { id: 'web', name: 'Web', url: 'http://127.0.0.1:9/', intervalSeconds: 120 }] });
  try {
    await h.monitor.tick();
    assert.equal(h.store.recentResults('api', 10).length, 1);
    assert.equal(h.store.recentResults('web', 10).length, 1);
    h.clock.advance(31_000);
    await h.monitor.tick();
    assert.equal(h.store.recentResults('api', 10).length, 2);
    assert.equal(h.store.recentResults('web', 10).length, 1);
  } finally { await h.cleanup(); }
});
