// The two senders while the monitor runs: which mailbox the owner's alerts leave from, which
// one subscriber mail leaves from, and what happens when the config changes either.
// `setup` and `doctor` are in sender-setup.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { harness, FAIL, OK } from './harness.ts';
import { makeConfig } from './helpers.ts';
import { world } from './subscribers-world.ts';
import type { MailboxInfo } from '../src/molted.ts';
import { Notifier } from '../src/notifier.ts';
import { ReplyPoller } from '../src/replies.ts';
import { defaultMailbox, derivedLocalPart, pickAlertSender, pickSubscriberSender } from '../src/senders.ts';
import { Subscribers } from '../src/subscribers.ts';

const box = (over: Partial<MailboxInfo> & { id: string; address: string }): MailboxInfo => ({ displayName: null, status: 'active', isDefault: false, isSharedDomain: true, createdAt: '2026-11-01T00:00:00.000Z', ...over });

/** Every order a list of four can come in. */
function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((x, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]));
}

test('the default mailbox is the same one whatever order Molted lists the mailboxes in', () => {
  const boxes = [
    box({ id: 'a', address: 'first@agent.molted.email', createdAt: '2026-11-01T00:00:00.000Z' }),
    box({ id: 'b', address: 'second@agent.molted.email', createdAt: '2026-11-02T00:00:00.000Z', isDefault: true }),
    box({ id: 'c', address: 'third@agent.molted.email', createdAt: '2026-11-03T00:00:00.000Z' }),
    box({ id: 'd', address: 'paused@agent.molted.email', createdAt: '2026-10-01T00:00:00.000Z', status: 'paused' }),
  ];
  const config = makeConfig();
  for (const order of permutations(boxes)) {
    assert.equal(defaultMailbox(order)?.id, 'b', 'the one Molted marks as the default');
    const picked = pickAlertSender(order, config);
    assert.ok(picked.ok && picked.mailbox.id === 'b' && picked.how === 'default');
  }
  // No mark at all (an answer that carries none): the oldest active one, never "the first listed".
  const unmarked = boxes.map((b) => ({ ...b, isDefault: false }));
  for (const order of permutations(unmarked)) assert.equal(defaultMailbox(order)?.id, 'a');
  // Two with the same age: the id breaks the tie, so it is still one answer.
  const twins = [box({ id: 'y', address: 'y@agent.molted.email' }), box({ id: 'x', address: 'x@agent.molted.email' })];
  assert.equal(defaultMailbox(twins)?.id, 'x');
  assert.equal(defaultMailbox([...twins].reverse())?.id, 'x');
  // A mark on a mailbox that cannot send is not followed.
  assert.equal(defaultMailbox([box({ id: 'p', address: 'p@agent.molted.email', status: 'paused', isDefault: true }), ...unmarked])?.id, 'a');
  assert.equal(defaultMailbox([box({ id: 'p', address: 'p@agent.molted.email', status: 'provisioning' })]), null);
});

test('a mailbox the config names is found by its address, in any case, and nothing else is ever picked in its place', () => {
  const boxes = [
    box({ id: 'a', address: 'first@agent.molted.email', isDefault: true }),
    box({ id: 'b', address: 'Ops@Updates.Example.com', isSharedDomain: false, createdAt: '2026-11-02T00:00:00.000Z' }),
    box({ id: 'c', address: 'waiting@mail.example.com', isSharedDomain: false, status: 'provisioning' }),
  ];
  for (const order of permutations(boxes)) {
    const named = pickAlertSender(order, makeConfig({ mailbox: 'ops@updates.example.com' }));
    assert.ok(named.ok && named.mailbox.id === 'b' && named.how === 'config');
    const missing = pickAlertSender(order, makeConfig({ mailbox: 'nobody@updates.example.com' }));
    assert.deepEqual(missing, { ok: false, problem: 'not_found', address: 'nobody@updates.example.com' });
    const notActive = pickAlertSender(order, makeConfig({ mailbox: 'waiting@mail.example.com' }));
    assert.ok(!notActive.ok && notActive.problem === 'not_active' && notActive.mailbox?.id === 'c');
  }
});

test('the subscriber sender is the address the config names, else the mailbox setup made, else the alert sender', () => {
  const boxes = [
    box({ id: 'a', address: 'first@agent.molted.email', isDefault: true }),
    box({ id: 'own', address: 'acme-status@agent.molted.email', createdAt: '2026-11-05T00:00:00.000Z' }),
    box({ id: 'named', address: 'status@updates.example.com', isSharedDomain: false, createdAt: '2026-11-06T00:00:00.000Z' }),
  ];
  const pub = (subscribers: Record<string, unknown>) => ({ public: { title: 'Acme status', subscribers: { enabled: true, ...subscribers } }, checks: [{ id: 'api', name: 'API', url: 'http://127.0.0.1:9/', public: { name: 'API' } }] });
  const own = { mailboxId: 'own', address: 'acme-status@agent.molted.email' };
  for (const order of permutations(boxes)) {
    const named = pickSubscriberSender(order, makeConfig(pub({ mailbox: 'status@updates.example.com' })), own);
    assert.ok(named.ok && named.mailbox.id === 'named' && named.how === 'config');
    const made = pickSubscriberSender(order, makeConfig(pub({})), own);
    assert.ok(made.ok && made.mailbox.id === 'own' && made.how === 'own');
    const shared = pickSubscriberSender(order, makeConfig(pub({})), null);
    assert.ok(shared.ok && shared.mailbox.id === 'a' && shared.how === 'alert');
    const sharedNamed = pickSubscriberSender(order, makeConfig({ ...pub({}), mailbox: 'status@updates.example.com' }), null);
    assert.ok(sharedNamed.ok && sharedNamed.mailbox.id === 'named' && sharedNamed.how === 'alert');
  }
  // The mailbox setup made is gone from Molted: that is a problem to report, not a reason to use another one.
  const gone = pickSubscriberSender(boxes.filter((b) => b.id !== 'own'), makeConfig(pub({})), own);
  assert.deepEqual(gone, { ok: false, problem: 'not_found', address: 'acme-status@agent.molted.email' });
});

test('the local part made from a page title is one Molted takes on its shared domain', () => {
  assert.equal(derivedLocalPart('Acme status'), 'acme-status');
  assert.equal(derivedLocalPart('  Ünïcode & Söhne: Status!  '), 'unicode-sohne-status');
  assert.equal(derivedLocalPart('状態'), 'status-updates');
  assert.equal(derivedLocalPart('A'), 'status-updates');
  const long = derivedLocalPart('x'.repeat(30) + ' ' + 'y'.repeat(30));
  assert.ok(long.length <= 40 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(long), long);
});

test('with several mailboxes the alerts leave from the workspace default, on every run', async () => {
  const h = await harness();
  try {
    // The oldest is the sign-up mailbox. The owner chose another one as the default, and made a third after it.
    const chosen = h.fake.seedMailbox({ address: 'ops@agent.molted.email', chosenDefault: true });
    h.fake.seedMailbox({ address: 'newest@agent.molted.email' });
    await h.feed([FAIL, FAIL, FAIL]);
    assert.equal(h.fake.queued().length, 1);
    assert.equal(h.fake.queued()[0]!.mailboxId, chosen.id);
    h.restart();
    h.clock.advance(11 * 60_000);
    await h.feed([OK, OK]);
    assert.equal(h.fake.queued().length, 2, 'the recovery went out');
    assert.ok(h.fake.sends.every((s) => s.mailboxId === chosen.id), 'and from the same mailbox');
  } finally { await h.cleanup(); }
});

test('an install with one mailbox sends from it with no config change, also when the key may not read the mailbox list', async () => {
  const h = await harness();
  try {
    h.fake.mailboxListDenied = true;
    await h.feed([FAIL, FAIL, FAIL]);
    assert.equal(h.fake.queued().length, 1);
    assert.equal(h.fake.queued()[0]!.mailboxId, h.fake.mailboxId);
  } finally { await h.cleanup(); }
});

test('the config names a mailbox that does not exist: the alert waits in the outbox and nothing leaves from another mailbox', async () => {
  const h = await harness({ mailbox: 'ops@updates.example.com' });
  try {
    await h.feed([FAIL, FAIL, FAIL]);
    assert.equal(h.fake.sends.length, 0, 'no send was asked for');
    assert.equal(h.store.pendingOutbox().length, 1);
    assert.match(h.notifier.health().lastError!.message, /ops@updates\.example\.com/);
    assert.match(h.notifier.health().lastError!.message, /does not exist/);
    // The owner verifies the domain and setup creates the mailbox. The same alert then goes out, once.
    h.fake.seedDomain('updates.example.com');
    const made = h.fake.seedMailbox({ address: 'ops@updates.example.com' });
    h.clock.advance(11 * 60_000);
    await h.notifier.flush();
    assert.deepEqual(h.fake.queued().map((s) => s.mailboxId), [made.id]);
    assert.equal(h.store.pendingOutbox().length, 0);
  } finally { await h.cleanup(); }
});

for (const [what, plant, reason] of [
  ['is not active', (f: Awaited<ReturnType<typeof harness>>['fake']) => { f.seedMailbox({ address: 'ops@updates.example.com', status: 'provisioning' }); }, /not active|provisioning/],
  ['is on a domain that is not verified', (f: Awaited<ReturnType<typeof harness>>['fake']) => { f.seedDomain('updates.example.com', 'pending'); f.seedMailbox({ address: 'ops@updates.example.com' }); }, /sender_domain_not_verified/],
] as const) {
  test(`the mailbox the config names ${what}: the alert waits, and it is not sent from another mailbox`, async () => {
    const h = await harness({ mailbox: 'ops@updates.example.com' });
    try {
      plant(h.fake);
      await h.feed([FAIL, FAIL, FAIL]);
      assert.equal(h.fake.queued().length, 0);
      assert.equal(h.store.pendingOutbox().length, 1, 'the alert is kept, not failed for good');
      assert.match(h.notifier.health().lastError!.message, reason);
      // Fixed in Molted: the alert goes out from the named mailbox.
      const named = h.fake.mailboxByAddress('ops@updates.example.com')!;
      named.status = 'active';
      for (const d of h.fake.domains) d.status = 'verified';
      if (h.fake.domains.length === 0) h.fake.seedDomain('updates.example.com');
      h.clock.advance(20 * 60_000);
      await h.notifier.flush();
      assert.deepEqual(h.fake.queued().map((s) => s.mailboxId), [named.id]);
    } finally { await h.cleanup(); }
  });
}

test('the alert address changes while an incident is open: its thread is still read and answered in the old mailbox, the next incident starts in the new one, nothing twice', async () => {
  const h = await harness();
  try {
    const old = h.fake.mailboxId;
    await h.feed([FAIL, FAIL, FAIL]);
    const incident = h.store.getOpenIncident('api')!;
    const thread = h.store.getIncident(incident.id)!.threadId!;
    assert.equal(h.fake.threads.get(thread)!.mailboxId, old);

    // The owner verifies a domain, sets `mailbox` and restarts the monitor.
    h.fake.seedDomain('updates.example.com');
    const next = h.fake.seedMailbox({ address: 'ops@updates.example.com' });
    const config = makeConfig({ mailbox: 'ops@updates.example.com' });
    const notifier = new Notifier({ config, store: h.store, molted: h.molted, now: h.clock.now });
    const poller = new ReplyPoller({ config, store: h.store, molted: h.molted, notifier, now: h.clock.now });

    // A reply in the old thread is still a command, and its answer goes into that thread.
    h.fake.addInbound(thread, { from: 'dev@example.com', text: 'ack' });
    assert.equal(await poller.poll(), 1);
    await notifier.flush();
    assert.ok(h.store.getIncident(incident.id)!.ackedAt !== null);
    const answer = h.fake.queued().at(-1)!;
    assert.equal(answer.threadId, thread);
    assert.equal(answer.mailboxId, old, 'a thread decides its mailbox');

    // The recovery closes it there too.
    h.clock.advance(11 * 60_000);
    notifier.incidentRecovered({ ...h.store.getIncident(incident.id)!, closedAt: h.clock.now() }, config.checks[0]!);
    h.store.updateIncident(incident.id, { closedAt: h.clock.now() });
    await notifier.flush();
    assert.equal(h.fake.queued().at(-1)!.mailboxId, old);

    // The next incident starts in the new mailbox.
    h.clock.advance(11 * 60_000);
    const second = h.store.openIncident('api', 'down', 'API health', h.clock.now());
    notifier.incidentOpened(second, config.checks[0]!, FAIL);
    await notifier.flush();
    const first = h.fake.queued().at(-1)!;
    assert.equal(first.mailboxId, next.id);
    assert.equal(first.fromEmail, 'ops@updates.example.com');
    assert.equal(h.fake.threads.get(h.store.getIncident(second.id)!.threadId!)!.mailboxId, next.id);

    // Nothing went out twice: one accepted send per outbox row, and every key is its own.
    const keys = h.fake.queued().map((s) => s.dedupeKey);
    assert.equal(new Set(keys).size, keys.length);
    assert.equal(keys.length, 4, 'the alert, the ack answer, the recovery and the new alert');
    assert.equal(h.fake.sends.filter((s) => s.status === 'blocked').length, 0);
  } finally { await h.cleanup(); }
});

test('an alert whose thread was not found yet is still looked for in the mailbox it left from, after the address changed', async () => {
  const h = await harness();
  try {
    const old = h.fake.mailboxId;
    // The first alert is accepted and its thread does not show up in time.
    h.fake.skipProjection = true;
    await h.feed([FAIL, FAIL, FAIL]);
    h.fake.skipProjection = false;
    const incident = h.store.getOpenIncident('api')!;
    assert.equal(h.store.getIncident(incident.id)!.threadId, null);
    // Molted files the thread a moment later, in the mailbox the alert left from.
    const sent = h.fake.queued()[0]!;
    h.fake.requests.length = 0;
    const filed = h.fake.seedThread(old, 'dev@example.com', String(sent.payload.subject));

    h.fake.seedDomain('updates.example.com');
    h.fake.seedMailbox({ address: 'ops@updates.example.com' });
    const config = makeConfig({ mailbox: 'ops@updates.example.com' });
    const notifier = new Notifier({ config, store: h.store, molted: h.molted, now: h.clock.now });
    h.clock.advance(11 * 60_000);
    notifier.reminder(h.store.getIncident(incident.id)!, config.checks[0]!);
    await notifier.flush();
    assert.equal(h.store.getIncident(incident.id)!.threadId, filed.id, 'found in the old mailbox');
    assert.equal(h.fake.queued().at(-1)!.threadId, filed.id);
    assert.equal(h.fake.queued().at(-1)!.mailboxId, old);
  } finally { await h.cleanup(); }
});

test('the subscriber address changes with notices in the queue: the rest leave from the new mailbox and nobody gets one twice', async () => {
  const w = await world({ noticesPerHour: 3, holdSeconds: 0 });
  try {
    const { h } = w;
    const old = h.fake.mailboxId;
    const readers = w.seed(6);
    w.publish();
    await w.run(2);
    assert.equal(w.noticeRequests().length, 3, 'the hourly budget lets three out');
    assert.ok(w.noticeRequests().every((s) => s.mailboxId === old));

    // The owner sets public.subscribers.mailbox, runs setup (which made the mailbox) and restarts.
    h.fake.seedDomain('updates.example.com');
    const next = h.fake.seedMailbox({ address: 'status@updates.example.com', displayName: 'Acme status' });
    const config = makeConfig({
      alertTo: h.config.alertTo,
      public: { title: 'Acme status', subscribers: { enabled: true, noticesPerHour: 3, holdSeconds: 0, mailbox: 'status@updates.example.com' } },
      checks: [{ id: 'api', name: 'API health', url: 'http://127.0.0.1:9/health', public: { name: 'API' } }, { id: 'web', name: 'Web internal', url: 'http://127.0.0.1:9/web', public: { name: 'Website' } }],
    });
    const subscribers = new Subscribers({ config, store: h.store, molted: h.molted, now: h.clock.now });
    h.clock.advance(3_600_000);
    await subscribers.tick();
    await subscribers.tick();
    const all = w.noticeRequests();
    assert.equal(all.length, 6);
    assert.deepEqual(all.slice(3).map((s) => s.mailboxId), [next.id, next.id, next.id]);
    assert.ok(all.slice(3).every((s) => s.fromEmail === 'status@updates.example.com' && s.fromName === 'Acme status'));
    assert.deepEqual([...w.noticesTo().entries()].sort(), readers.map((r) => [r, 1] as [string, number]).sort(), 'every reader got exactly one');
    assert.equal(h.store.noticeQueue().waiting, 0);
  } finally { await w.cleanup(); }
});

test('the subscriber mailbox the config names is missing: notices wait, and none leaves from the alert mailbox', async () => {
  const w = await world({ holdSeconds: 0, mailbox: 'status@updates.example.com' });
  try {
    const { h } = w;
    w.seed(2);
    w.publish();
    await w.run(3);
    assert.equal(w.noticeRequests().length, 0);
    assert.equal(h.store.noticeQueue().waiting, 2);
    assert.equal(h.subscribers!.health().reason, 'molted_blocked');
    h.fake.seedDomain('updates.example.com');
    const made = h.fake.seedMailbox({ address: 'status@updates.example.com' });
    h.clock.advance(11 * 60_000);
    await w.run(2);
    assert.deepEqual(w.noticeRequests().map((s) => s.mailboxId), [made.id, made.id]);
  } finally { await w.cleanup(); }
});

test('with two mailboxes, what a subscriber writes back never lands in the mailbox the commands are read from', async () => {
  const w = await world({ holdSeconds: 0, mailbox: 'acme-status@agent.molted.email' });
  try {
    const { h } = w;
    const alerts = h.fake.mailboxId;
    const status = h.fake.seedMailbox({ address: 'acme-status@agent.molted.email', displayName: 'Acme status' });
    await h.feed([FAIL, FAIL, FAIL]);
    const incident = h.store.getOpenIncident('api')!;
    const [reader] = w.seed(1);
    w.publish();
    await w.run(2);
    const notice = w.noticeRequests()[0]!;
    assert.equal(notice.mailboxId, status.id);

    // The subscriber answers the notice with a command word, and their out of office answers too.
    h.fake.deliverInbound(notice.fromEmail, { from: reader!, text: 'ack' });
    h.fake.deliverInbound(notice.fromEmail, { from: reader!, text: 'publish I am out of office until Monday.' });
    assert.equal(await h.poller.poll(), 0);
    assert.equal(h.store.getIncident(incident.id)!.ackedAt, null);
    const inAlerts = [...h.fake.threads.values()].filter((t) => t.mailboxId === alerts);
    assert.ok(inAlerts.length >= 1);
    assert.ok(inAlerts.every((t) => t.contactEmail === 'dev@example.com' && t.messages.every((m) => m.fromEmail !== reader)), 'the alert mailbox holds the owner and nobody else');
    const inStatus = [...h.fake.threads.values()].filter((t) => t.mailboxId === status.id);
    assert.equal(inStatus.flatMap((t) => t.messages).filter((m) => m.direction === 'inbound').length, 2, 'both answers are in the subscriber mailbox');
    // The pinger never asked Molted for a thread of the subscriber mailbox.
    const read = h.fake.requests.filter((r) => r.method === 'GET' && r.path.startsWith('/v1/agent/threads')).map((r) => r.path);
    assert.ok(read.length > 0);
    for (const t of inStatus) assert.ok(read.every((p) => !p.includes(t.id) && !p.includes(status.id)), 'no read of a subscriber thread');
  } finally { await w.cleanup(); }
});

test('with one shared mailbox the same answer does land beside the incident threads, which is what doctor warns about', async () => {
  const w = await world({ holdSeconds: 0 });
  try {
    const { h } = w;
    const [reader] = w.seed(1);
    w.publish();
    await w.run(2);
    const notice = w.noticeRequests()[0]!;
    assert.equal(notice.mailboxId, h.fake.mailboxId);
    h.fake.deliverInbound(notice.fromEmail, { from: reader!, text: 'ack' });
    assert.ok([...h.fake.threads.values()].some((t) => t.mailboxId === h.fake.mailboxId && t.messages.some((m) => m.fromEmail === reader)));
    // It is still not a command: it is not in an incident's thread and it is not from the owner.
    assert.equal(await h.poller.poll(), 0);
  } finally { await w.cleanup(); }
});
