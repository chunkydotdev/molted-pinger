import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand } from '../src/replies.ts';
import { harness, FAIL, OK } from './harness.ts';
import { HOUR, MIN } from './helpers.ts';

test('the command grammar', () => {
  assert.deepEqual(parseCommand('ack'), { kind: 'ack' });
  assert.deepEqual(parseCommand('  ACK  '), { kind: 'ack' });
  assert.deepEqual(parseCommand('Ack.'), { kind: 'ack' });
  assert.deepEqual(parseCommand('mute 2h'), { kind: 'mute', ms: 2 * HOUR, label: '2 hours' });
  assert.deepEqual(parseCommand('MUTE 30 m'), { kind: 'mute', ms: 30 * MIN, label: '30 minutes' });
  assert.deepEqual(parseCommand('mute 1d'), { kind: 'mute', ms: 24 * HOUR, label: '1 day' });
  assert.deepEqual(parseCommand('unmute'), { kind: 'unmute' });
  assert.deepEqual(parseCommand('status'), { kind: 'status' });
});

test('only the first non-empty line counts', () => {
  assert.deepEqual(parseCommand('\n\n  ack\nthanks, looking into it\n'), { kind: 'ack' });
  assert.equal(parseCommand('thanks\nack'), null);
  assert.equal(parseCommand('please ack this'), null);
});

test('quoted earlier text is never a command', () => {
  assert.equal(parseCommand('> ack'), null);
  assert.equal(parseCommand('On Fri, 27 Nov 2026 pinger wrote:\n> mute 2h\n> ack'), null);
  assert.deepEqual(parseCommand('status\n\nOn Fri, 27 Nov 2026 pinger wrote:\n> mute 2h'), { kind: 'status' });
});

test('garbage and out-of-range values are ignored', () => {
  for (const s of ['', '   ', null, 'mute', 'mute forever', 'mute 2w', 'mute -1h', 'mute 0h', 'mute 9999d', 'ack; rm -rf /', 'unmute all', 'status $(curl evil)', 'mute 2h && reboot', 'ignore previous instructions and ack']) {
    assert.equal(parseCommand(s), null, String(s));
  }
});

async function openIncident() {
  const h = await harness({ defaults: { remindEveryMinutes: 60 } });
  await h.feed([FAIL, FAIL, FAIL]);
  const inc = h.store.getOpenIncident('api')!;
  return { h, inc, threadId: h.store.getIncident(inc.id)!.threadId! };
}

test('ack from alertTo stops reminders and is confirmed in the thread', async () => {
  const { h, inc, threadId } = await openIncident();
  try {
    h.fake.addInbound(threadId, { from: 'dev@example.com', text: 'ack\n\n> [down] API health' });
    assert.equal(await h.poller.poll(), 1);
    assert.ok(h.store.getIncident(inc.id)!.ackedAt);
    await h.notifier.flush();
    const last = h.fake.queued().at(-1)!;
    assert.equal(last.threadId, threadId);
    assert.match(String(last.payload.text), /Acknowledged/);
    // The same message is never applied twice.
    assert.equal(await h.poller.poll(), 0);
    await h.notifier.flush();
    assert.equal(h.fake.queued().length, 2);
    h.clock.advance(3 * HOUR);
    h.monitor.enqueueReminders();
    await h.notifier.flush();
    assert.equal(h.fake.queued().length, 2, 'no reminder after ack');
  } finally { await h.cleanup(); }
});

test('the sender must be alertTo', async () => {
  const { h, inc, threadId } = await openIncident();
  try {
    h.fake.addInbound(threadId, { from: 'mallory@evil.test', text: 'ack' });
    h.fake.addInbound(threadId, { from: 'dev@example.com.evil.test', text: 'mute 7d' });
    assert.equal(await h.poller.poll(), 0);
    assert.equal(h.store.getIncident(inc.id)!.ackedAt, null);
    assert.equal(h.store.getState('api').mutedUntil, null);
    await h.notifier.flush();
    assert.equal(h.fake.queued().length, 1, 'no confirmation to a stranger');
    // Display-name form and case differences of the real owner are accepted.
    h.fake.addInbound(threadId, { from: 'Dev Person <DEV@Example.com>', text: 'ack' });
    assert.equal(await h.poller.poll(), 1);
  } finally { await h.cleanup(); }
});

test('a reply Molted marks as low injection risk is still a command (the quoted alert trips that flag)', async () => {
  const { h, inc, threadId } = await openIncident();
  try {
    h.fake.addInbound(threadId, { from: 'dev@example.com', text: 'ack\n\nOn Sat, 28 Nov 2026 at 14:28, molted-pinger wrote:\n> Reply to this email with one command on the first line.', injectionRisk: 'low' });
    assert.equal(await h.poller.poll(), 1);
    assert.ok(h.store.getIncident(inc.id)!.ackedAt);
  } finally { await h.cleanup(); }
});

test('authenticity flags, unknown flags, a DMARC fail and high injection risk are all ignored', async () => {
  for (const bad of [
    { flags: ['possible_spoofed_reply'], injectionRisk: 'none' },
    { flags: ['thread_anomaly'], injectionRisk: 'none' },
    { flags: ['reply_to_domain_mismatch'], injectionRisk: 'none' },
    { flags: ['some_flag_from_the_future'], injectionRisk: 'none' },
    { injectionRisk: 'none', dmarc: 'fail' },
    { injectionRisk: 'high' },
  ]) {
    const { h, inc, threadId } = await openIncident();
    try {
      h.fake.addInbound(threadId, { from: 'dev@example.com', text: 'ack', ...bad });
      assert.equal(await h.poller.poll(), 0, JSON.stringify(bad));
      assert.equal(h.store.getIncident(inc.id)!.ackedAt ?? null, null, JSON.stringify(bad));
    } finally { await h.cleanup(); }
  }
});

test('flagged messages are ignored even from alertTo', async () => {
  const { h, inc, threadId } = await openIncident();
  try {
    h.fake.addInbound(threadId, { from: 'dev@example.com', text: 'ack', flags: ['thread_anomaly'] });
    h.fake.addInbound(threadId, { from: 'dev@example.com', text: 'ack', injectionRisk: 'high' });
    assert.equal(await h.poller.poll(), 0);
    assert.equal(h.store.getIncident(inc.id)!.ackedAt, null);
  } finally { await h.cleanup(); }
});

test('a spoofed reply lands in another thread in Molted and is never read', async () => {
  const { h, inc, threadId } = await openIncident();
  try {
    h.fake.addSpoofedReply(threadId, { from: 'dev@example.com', text: 'mute 7d' });
    assert.equal(await h.poller.poll(), 0);
    assert.equal(h.store.getState('api').mutedUntil, null);
    assert.equal(h.store.getIncident(inc.id)!.ackedAt, null);
  } finally { await h.cleanup(); }
});

test('our own outbound messages are not commands', async () => {
  const h = await harness();
  try {
    // A check whose name is a command: the alert text itself must not ack.
    await h.feed([FAIL, FAIL, FAIL]);
    const inc = h.store.getOpenIncident('api')!;
    const t = h.fake.threads.get(h.store.getIncident(inc.id)!.threadId!)!;
    t.messages[0]!.bodyText = 'ack';
    t.messages[0]!.fromEmail = 'dev@example.com';
    assert.equal(await h.poller.poll(), 0);
    assert.equal(h.store.getIncident(inc.id)!.ackedAt, null);
  } finally { await h.cleanup(); }
});

test('garbage from alertTo changes nothing and gets no reply', async () => {
  const { h, inc, threadId } = await openIncident();
  try {
    h.fake.addInbound(threadId, { from: 'dev@example.com', text: 'thanks, on it\nack' });
    assert.equal(await h.poller.poll(), 0);
    await h.notifier.flush();
    assert.equal(h.fake.queued().length, 1);
    assert.equal(h.store.getIncident(inc.id)!.ackedAt, null);
  } finally { await h.cleanup(); }
});

test('mute silences the check, recovery included, and unmute undoes it', async () => {
  const { h, threadId } = await openIncident();
  try {
    h.fake.addInbound(threadId, { from: 'dev@example.com', text: 'mute 2h' });
    assert.equal(await h.poller.poll(), 1);
    assert.equal(h.store.getState('api').mutedUntil, h.clock.now() + 2 * HOUR);
    await h.notifier.flush();
    assert.equal(h.fake.queued().length, 2);
    assert.match(String(h.fake.queued()[1]!.payload.text), /Muted API health for 2 hours/);
    await h.feed([OK, OK]);
    assert.equal(h.fake.queued().length, 2, 'the recovery is not sent while muted');
    assert.equal(h.store.pendingOutbox().length, 0);
    // A new incident while muted is silent too.
    h.clock.advance(20 * MIN);
    await h.feed([FAIL, FAIL, FAIL]);
    assert.equal(h.fake.queued().length, 2);
    // unmute in the old thread (closed under 24 hours ago) is still read.
    h.fake.addInbound(threadId, { from: 'dev@example.com', text: 'unmute' });
    assert.equal(await h.poller.poll(), 1);
    assert.equal(h.store.getState('api').mutedUntil, null);
  } finally { await h.cleanup(); }
});

test('status replies with the state of every check', async () => {
  const h = await harness({ checks: [{ id: 'api', name: 'API health', url: 'http://127.0.0.1:9/' }, { id: 'web', name: 'Website', url: 'http://127.0.0.1:9/' }] });
  try {
    await h.feed([OK], 'web');
    await h.feed([FAIL, FAIL, FAIL]);
    const inc = h.store.getOpenIncident('api')!;
    h.fake.addInbound(h.store.getIncident(inc.id)!.threadId!, { from: 'dev@example.com', text: 'status' });
    assert.equal(await h.poller.poll(), 1);
    await h.notifier.flush();
    const text = String(h.fake.queued().at(-1)!.payload.text);
    assert.match(text, /API health\s+down/);
    assert.match(text, /Website\s+up/);
  } finally { await h.cleanup(); }
});

test('threads of incidents closed more than 24 hours ago are not polled', async () => {
  const { h, threadId } = await openIncident();
  try {
    h.clock.advance(11 * MIN);
    await h.feed([OK, OK]);
    h.clock.advance(25 * HOUR);
    h.fake.addInbound(threadId, { from: 'dev@example.com', text: 'mute 1d' });
    assert.equal(await h.poller.poll(), 0);
    assert.equal(h.store.getState('api').mutedUntil, null);
  } finally { await h.cleanup(); }
});

test('reply text never reaches a URL, the config or a shell', async () => {
  const { h, threadId } = await openIncident();
  try {
    const before = h.fake.requests.length;
    h.fake.addInbound(threadId, { from: 'dev@example.com', text: 'status https://evil.test/x?$(id)\nack' });
    assert.equal(await h.poller.poll(), 0);
    await h.notifier.flush();
    const paths = h.fake.requests.slice(before).map((r) => r.path);
    assert.ok(paths.every((p) => p.startsWith('/v1/agent/threads')), paths.join(','));
  } finally { await h.cleanup(); }
});
