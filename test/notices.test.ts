// Notices: one email per confirmed subscriber and published update, after a hold, paced
// under the budgets, never twice, and never for history.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { FAIL } from './harness.ts';
import { publishPost } from '../src/posts.ts';
import { buildPublicStatus, renderPublicPage } from '../src/public.ts';
import { Store } from '../src/store.ts';
import { checkSubscriberSetup, ensureSubscriberSetup } from '../src/subscriber-setup.ts';
import { NOTICE_MAX_AGE_MS, noticeDedupeKey, retireNotices, subscriberSetup } from '../src/subscribers.ts';
import { DAY, HOUR, MIN, OWNER, PAGE_URL, SECOND, client, postForm, world, type World } from './subscribers-world.ts';

const HOLD = 120 * SECOND;
const model = (w: World) => buildPublicStatus({ config: w.h.config, store: w.h.store, now: w.h.clock.now() });
const once = (w: World, addresses: string[]) => {
  const per = w.noticesTo();
  assert.deepEqual([...per.keys()].sort(), [...addresses].sort(), 'everybody on the list got it, and nobody else');
  assert.ok([...per.values()].every((n) => n === 1), 'each of them exactly once');
};

test('the hold: nothing is queued or sent until holdSeconds have passed, then one notice per confirmed subscriber', async () => {
  const w = await world();
  try {
    const readers = w.seed(3);
    w.h.fake.seedSubscriber(w.listId, 'notyet@example.com', 'pending');
    w.h.fake.seedSubscriber(w.listId, 'left@example.com', 'unsubscribed');
    const text = 'Logins fail for some users. <b>We</b> are on it & will say more at 14:00, see https://acme.example/x?a=1&b=2';
    const { updateId } = w.publish(text);
    await w.run(3);
    w.h.clock.advance(HOLD - SECOND);
    await w.run(3);
    assert.equal(w.noticeRequests().length, 0);
    assert.deepEqual(w.h.store.noticeQueue(), { waiting: 0, updates: 0 });
    assert.equal(w.h.store.unannouncedUpdates().length, 1, 'the update still owes its notices');

    w.h.clock.advance(SECOND);
    await w.run(2);
    once(w, readers);
    assert.deepEqual(w.h.store.unannouncedUpdates(), []);
    assert.deepEqual(w.h.store.noticeRun(updateId), { updateId, queuedAt: w.h.clock.now(), recipients: 3, sent: 3, dropped: 0, cancelled: 0 });

    const sent = w.h.fake.queued().filter((s) => s.recipientEmail === readers[0])[0]!;
    // A single send with inline content, a bucket of its own for the update, and a key from the update and the address.
    assert.equal(sent.templateId, `_pinger-notice-${updateId}`);
    assert.equal(sent.dedupeKey, noticeDedupeKey(updateId, readers[0]!, 0));
    assert.match(sent.dedupeKey, new RegExp(`^notice:${updateId}:[0-9a-f]{32}$`));
    assert.equal(new Set(w.noticeRequests().map((s) => s.dedupeKey)).size, 3);
    assert.equal(sent.threadId, null);
    assert.equal(w.h.fake.requests.filter((r) => /\/lists\/[^/]+\/send$/.test(r.path)).length, 0, 'never the list broadcast');
    // What it says: what happened, which components, the text exactly as published, and the page.
    const body = String(sent.payload.text);
    assert.equal(sent.payload.subject, '[Acme status] Outage affecting API (Investigating)');
    assert.ok(body.startsWith('Outage affecting API\n'));
    assert.match(body, /Status {3}Investigating/);
    assert.match(body, /Affects {2}API\n/);
    assert.ok(body.includes(`\n\n${text}\n\n`), 'the update text, character for character');
    assert.ok(body.includes(`The status page is at ${PAGE_URL}`));
    assert.match(body, /You get this email because you subscribed to updates from Acme status\./);
    const html = String(sent.payload.html);
    assert.ok(html.includes('Logins fail for some users. &lt;b&gt;We&lt;/b&gt; are on it &amp; will say more'), 'escaped in the HTML part');
    assert.ok(html.includes(`<a href="${PAGE_URL}">`));
    assert.doesNotMatch(html, /href="https:\/\/acme\.example\/x/, 'an address in the text is never made a link');
    // Molted's unsubscribe variable, so the email has a working link and the one click headers.
    assert.ok(body.includes('{{molted:unsubscribe_url}}') && html.includes('<a href="{{molted:unsubscribe_url}}">Unsubscribe</a>'));
    assert.ok(sent.unsubscribeUrl && sent.listUnsubscribe);
    for (const part of [String(sent.payload.subject), body.replace(text, '')]) {
      assert.doesNotMatch(part, /[\u2014\u2013!]/);
      assert.doesNotMatch(part.replace('{{molted:unsubscribe_url}}', '').replace(/https?:\/\/\S+/g, '').replace(/\d\d:\d\d UTC/, ''), /:/, 'no colon in a sentence');
    }

    // Done means gone: no address is left in the database.
    const db = new DatabaseSync(w.h.dbPath);
    const dump = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => JSON.stringify(db.prepare(`SELECT * FROM "${t.name}"`).all())).join('\n');
    db.close();
    assert.doesNotMatch(dump, /reader\d|notyet|left@/, 'the pinger keeps no subscriber address once the notices are out');
  } finally { await w.cleanup(); }
});

test('without public.pageUrl a notice has no link at all, rather than the product site', async () => {
  const w = await world({}, { pageUrl: undefined, url: 'https://acme.example/' });
  try {
    w.seed(1);
    w.publish();
    w.h.clock.advance(HOLD);
    await w.run();
    const sent = w.h.fake.queued()[0]!;
    assert.doesNotMatch(String(sent.payload.text).replace('{{molted:unsubscribe_url}}', ''), /https?:|acme\.example/);
    assert.equal((String(sent.payload.html).match(/<a /g) ?? []).length, 1, 'the unsubscribe link is the only one');
  } finally { await w.cleanup(); }
});

test('an update with no subscribers is announced to nobody and does not come back', async () => {
  const w = await world();
  try {
    w.h.fake.seedSubscriber(w.listId, 'notyet@example.com', 'pending');
    const { updateId } = w.publish();
    w.h.clock.advance(HOLD);
    await w.run(3);
    assert.equal(w.noticeRequests().length, 0);
    assert.deepEqual(w.h.store.unannouncedUpdates(), []);
    assert.equal(w.h.store.noticeRun(updateId)!.recipients, 0);
    // Somebody confirms later. They are not sent what was published before they joined.
    w.seed(1);
    w.h.clock.advance(HOUR);
    await w.run(3);
    assert.equal(w.noticeRequests().length, 0);
    assert.equal(model(w).notices, null);
  } finally { await w.cleanup(); }
});

test('LOAD-BEARING: a restart in the middle of a batch loses nothing and sends nothing twice', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200 });
  try {
    const readers = w.seed(25);
    const { updateId } = w.publish();
    w.h.clock.advance(HOLD);
    await w.run(1);
    assert.equal(w.noticeRequests().length, 10, 'the first pass sent ten');
    assert.equal(w.h.store.noticeQueue().waiting, 15);
    w.h.restart();
    await w.run(1);
    w.h.restart();
    w.h.restart();
    await w.run(5);
    once(w, readers);
    assert.equal(w.noticeRequests().length, 25, 'no request was made twice either');
    assert.deepEqual(w.h.store.noticeQueue(), { waiting: 0, updates: 0 });
    assert.equal(w.h.store.noticeRun(updateId)!.sent, 25);
    // And nothing more, however long it keeps running.
    w.h.restart();
    for (let i = 0; i < 5; i++) { w.h.clock.advance(HOUR); await w.run(2); }
    assert.equal(w.noticeRequests().length, 25);
  } finally { await w.cleanup(); }
});

test('LOAD-BEARING: Molted fails halfway, loses answers and comes back, and every subscriber still gets exactly one', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200 });
  try {
    const readers = w.seed(12);
    w.publish();
    w.h.clock.advance(HOLD);
    // Three sends go through, then Molted answers 503 without taking the send.
    w.h.fake.failSends = 0;
    await w.h.subscribers!.tick();
    assert.equal(w.noticeRequests().length, 10);
    w.h.fake.failSends = 2;
    await w.run(3);
    assert.equal(w.noticeRequests().length, 10, 'after a failure the queue waits instead of hammering');
    assert.equal(w.h.subscribers!.health().reason, 'molted_unreachable');
    assert.equal(w.h.subscribers!.health().waiting, 2);
    w.h.clock.advance(MIN);
    await w.run(1);
    w.h.clock.advance(2 * MIN);
    // Now Molted takes a send and the answer is lost on the way back. Whether it was taken is unknown here.
    w.h.fake.dropSendAnswers = 1;
    await w.run(1);
    assert.equal(w.noticeRequests().length, 11, 'Molted has it');
    assert.equal(w.h.store.noticeQueue().waiting, 2, 'and the pinger does not know yet');
    // A restart on top of it.
    w.h.restart();
    w.h.clock.advance(10 * MIN);
    await w.run(3);
    once(w, readers);
    assert.equal(w.h.fake.queued().filter((s) => s.templateId.startsWith('_pinger-notice-')).length, 12);
    assert.deepEqual(w.h.store.noticeQueue(), { waiting: 0, updates: 0 });
    // The retry of the lost one used the same key, and Molted answered "duplicate" instead of sending again.
    const keys = w.h.fake.requests.filter((r) => r.path === '/v1/agent/request-send').map((r) => (r.body as { dedupeKey: string }).dedupeKey).filter((k) => k.startsWith('notice:'));
    assert.equal(keys.length - new Set(keys).size, 3, 'one notice was offered four times with one key: refused twice, taken once with the answer lost, and answered "duplicate" once');
  } finally { await w.cleanup(); }
});

test('two updates in a row: everybody gets both, each once, in order', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200 });
  try {
    const readers = w.seed(4);
    const { publicId, updateId } = w.publish('First.');
    w.h.clock.advance(30 * SECOND);
    const second = w.update(publicId, 'Second.', 'monitoring');
    w.h.clock.advance(HOLD);
    await w.run(3);
    const sent = w.h.fake.queued();
    assert.equal(sent.length, 8);
    for (const reader of readers) {
      const mine = sent.filter((s) => s.recipientEmail === reader);
      assert.deepEqual(mine.map((s) => s.templateId), [`_pinger-notice-${updateId}`, `_pinger-notice-${second}`]);
      assert.match(String(mine[1]!.payload.subject), /\(Monitoring\)$/);
    }
    assert.equal(w.h.fake.sends.filter((s) => s.status === 'blocked').length, 0, 'a bucket per update, so Molted\'s cooldown never holds the second');
  } finally { await w.cleanup(); }
});

test('pacing: the hourly and daily budgets hold across an hour and a day boundary', async () => {
  const w = await world();
  try {
    const readers = w.seed(60);
    w.publish();
    w.h.clock.advance(HOLD);
    await w.run(6);
    assert.equal(w.noticeRequests().length, 20, 'noticesPerHour is 20');
    let health = w.h.subscribers!.health();
    assert.equal(health.reason, 'hourly_limit');
    assert.equal(health.waiting, 40);
    assert.equal(health.until, '2026-11-27T13:00:00.000Z');
    w.h.clock.advance(57 * MIN);
    await w.run(3);
    assert.equal(w.noticeRequests().length, 20, 'one second before the hour ends, still 20');
    w.h.clock.advance(MIN);
    await w.run(6);
    assert.equal(w.noticeRequests().length, 40);
    w.h.clock.advance(HOUR);
    await w.run(6);
    assert.equal(w.noticeRequests().length, 50, 'noticesPerDay is 50');
    health = w.h.subscribers!.health();
    assert.equal(health.reason, 'daily_limit');
    assert.equal(health.until, '2026-11-28T00:00:00.000Z');
    for (let hour = 0; hour < 9; hour++) { w.h.clock.advance(HOUR); await w.run(2); }
    assert.equal(w.noticeRequests().length, 50, 'no more today, hour after hour');
    w.h.clock.advance(HOUR);
    await w.run(6);
    assert.equal(w.noticeRequests().length, 60);
    once(w, readers);
    assert.equal(w.h.subscribers!.health().reason, 'idle');
  } finally { await w.cleanup(); }
});

test('Molted says its own limit is hit: the queue waits for the next window and retries with a new key', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200 });
  try {
    const readers = w.seed(12);
    w.publish();
    w.h.clock.advance(HOLD);
    await w.run(1);
    assert.equal(w.noticeRequests().length, 10);
    // Something else in the workspace sends in the same minute, and the hour is nearly used up. The
    // pinger read the budget a moment ago and does not know. Molted's answer to a send tells it.
    w.h.fake.hourlyLimit = 11;
    await w.run(4);
    assert.equal(w.noticeRequests().length, 12, 'eleven taken and one blocked, then no more requests this hour');
    const blocked = w.noticeRequests().filter((s) => s.status === 'blocked');
    assert.deepEqual(blocked.map((s) => s.reason), ['hourly_limit_exceeded']);
    const health = w.h.subscribers!.health();
    assert.equal(health.reason, 'hourly_limit');
    assert.match(health.why, /Molted says the workspace's hourly send limit is used up/);
    assert.equal(model(w).notices!.reason, 'hourly_limit');
    w.h.clock.advance(HOUR);
    await w.run(4);
    once(w, readers);
    // The blocked send used its key up. The retry carried a new one, or Molted would have answered "duplicate" and the reader got nothing.
    const again = w.h.fake.queued().find((s) => s.recipientEmail === blocked[0]!.recipientEmail)!;
    assert.equal(again.dedupeKey, `${blocked[0]!.dedupeKey}:a1`);
  } finally { await w.cleanup(); }
});

test('LOAD-BEARING: a waiting alert holds every notice back, and goes first when Molted answers again', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200 });
  try {
    w.seed(3);
    w.publish();
    w.h.clock.advance(HOLD);
    // The incident opens while Molted is failing: the alert waits in the outbox.
    w.h.fake.failSends = 1;
    await w.h.feed([FAIL, FAIL, FAIL]);
    assert.equal(w.h.store.pendingOutbox().length, 1);
    await w.run(3);
    assert.equal(w.noticeRequests().length, 0, 'no notice asks Molted for anything while an alert waits');
    assert.equal(w.h.subscribers!.health().reason, 'alerts_first');
    assert.equal(model(w).notices!.reason, 'delayed');
    w.h.clock.advance(MIN);
    await w.run(2);
    const order = w.h.fake.queued().map((s) => (s.recipientEmail === OWNER ? 'alert' : 'notice'));
    assert.deepEqual(order, ['alert', 'notice', 'notice', 'notice']);
  } finally { await w.cleanup(); }
});

test('a suppressed recipient is taken off the list and their other notices are dropped', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200 });
  try {
    const [a, b, c] = w.seed(3) as [string, string, string];
    // b pressed Unsubscribe on an earlier email. Molted will not mail them. The list in the fake is left as it was.
    w.h.fake.clickUnsubscribe(b);
    assert.equal(w.h.fake.subscription(w.listId, b)!.status, 'active');
    const { publicId, updateId } = w.publish('First.');
    const second = w.update(publicId, 'Second.');
    w.h.clock.advance(HOLD);
    await w.run(3);
    assert.deepEqual([...w.noticesTo().entries()].sort(), [[a, 2], [c, 2]]);
    assert.equal(w.noticeRequests().filter((s) => s.recipientEmail === b).length, 1, 'asked once, told "suppressed", never asked again');
    assert.equal(w.h.fake.subscription(w.listId, b)!.status, 'unsubscribed', 'and off the list, so the next update does not queue them');
    assert.deepEqual([w.h.store.noticeRun(updateId)!.dropped, w.h.store.noticeRun(second)!.dropped], [1, 1]);
    const third = w.update(publicId, 'Third.');
    w.h.clock.advance(HOLD);
    await w.run(3);
    assert.equal(w.h.store.noticeRun(third)!.recipients, 2);
    assert.equal(w.noticeRequests().filter((s) => s.recipientEmail === b).length, 1);
  } finally { await w.cleanup(); }
});

test('somebody who leaves the list while a queue waits is dropped before the next batch', async () => {
  const w = await world({ noticesPerHour: 1, noticesPerDay: 100 });
  try {
    const readers = w.seed(3);
    const { updateId } = w.publish();
    w.h.clock.advance(HOLD);
    await w.run(2);
    assert.equal(w.noticeRequests().length, 1);
    const waiting = readers.filter((r) => !w.noticesTo().has(r));
    // The owner removes one of them in the Molted app.
    w.h.fake.subscription(w.listId, waiting[0]!)!.status = 'unsubscribed';
    w.h.clock.advance(HOUR);
    await w.run(2);
    w.h.clock.advance(HOUR);
    await w.run(2);
    assert.equal(w.noticesTo().has(waiting[0]!), false);
    assert.equal(w.noticesTo().has(waiting[1]!), true);
    assert.deepEqual(w.h.store.noticeRun(updateId), { updateId, queuedAt: w.h.store.noticeRun(updateId)!.queuedAt, recipients: 3, sent: 2, dropped: 1, cancelled: 0 });
  } finally { await w.cleanup(); }
});

test('a recipient Molted refuses for good is dropped, and the others still get theirs', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200 });
  try {
    w.seed(2);
    // An address that got onto the list in the Molted app and is not one Molted will send to.
    w.h.fake.seedSubscriber(w.listId, 'not-an-address@nowhere');
    w.publish();
    w.h.clock.advance(HOLD);
    await w.run(3);
    assert.equal(w.noticesTo().size, 2);
    assert.deepEqual(w.h.store.noticeQueue(), { waiting: 0, updates: 0 });
  } finally { await w.cleanup(); }
});

test('300 subscribers on the default budget: the page and doctor say how many wait and why', async () => {
  const w = await world();
  try {
    w.seed(300);
    w.publish();
    w.h.clock.advance(HOLD);
    await w.run(4);
    assert.equal(w.h.fake.requests.filter((r) => /\/subscribers\?/.test(r.path)).length, 2, 'the list is read in two pages');
    assert.equal(w.noticeRequests().length, 20);
    let m = model(w);
    assert.deepEqual(m.notices, { waiting: 280, reason: 'hourly_limit' });
    assert.ok(renderPublicPage(m).includes('280 email notices about recent updates are still waiting. Sending continues next hour, because of the hourly sending limit.'));
    w.h.clock.advance(HOUR); await w.run(4);
    w.h.clock.advance(HOUR); await w.run(4);
    assert.equal(w.noticeRequests().length, 50);
    m = model(w);
    assert.deepEqual(m.notices, { waiting: 250, reason: 'daily_limit' });
    assert.ok(renderPublicPage(m).includes('250 email notices about recent updates are still waiting. Sending continues tomorrow, because of the daily sending limit.'));

    const doctor = await checkSubscriberSetup(w.h.molted, w.h.config, w.h.store, w.h.clock.now());
    const notices = doctor.steps.find((s) => s.id === 'notices')!;
    assert.equal(notices.status, 'warning');
    assert.match(notices.why, /^250 notices are waiting\. Today's budget of 50 \(public\.subscribers\.noticesPerDay\) is used up\. They continue at 2026-11-28 00:00 UTC\. At 50 a day the queue needs about 5 more days\. A larger list needs a paid Molted plan and higher budgets\.$/);
    assert.equal(doctor.report!.active, 300);
    assert.equal(doctor.report!.notices.waiting, 250);
    assert.doesNotMatch(JSON.stringify(doctor), /reader\d/, 'doctor counts people and names nobody');
    // Six days later everybody has it, once.
    for (let hour = 0; hour < 6 * 24; hour++) { w.h.clock.advance(HOUR); await w.run(3); }
    assert.equal(w.noticesTo().size, 300);
    assert.ok([...w.noticesTo().values()].every((n) => n === 1));
    assert.equal(model(w).notices, null);
  } finally { await w.cleanup(); }
});

// ---- history is never emailed ---------------------------------------------------------

test('HISTORY: a database from before this slice has its updates stamped on the first start, and none is ever sent', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200 });
  try {
    w.seed(2);
    // The posts tables exactly as the publishing slice left them: two updates with an empty mark.
    w.h.store.close();
    const db = new DatabaseSync(w.h.dbPath);
    db.prepare("DELETE FROM meta WHERE key = 'subscribers_history_stamped'").run();
    db.exec('DROP TABLE notice_jobs; DROP TABLE notice_runs; DROP TABLE subscribe_marks; DROP TABLE budget_counters;');
    const at = w.h.clock.now() - 60_000;
    db.prepare("INSERT INTO public_posts(public_id, title, impact, created_at) VALUES ('aaaaaaaaaaaa', 'Old outage', 'outage', ?)").run(at);
    db.prepare("INSERT INTO public_post_components(post_id, position, check_id, name) VALUES (1, 0, 'api', 'API')").run();
    const add = db.prepare("INSERT INTO public_post_updates(update_id, post_id, status, text, at, source) VALUES (?, 1, ?, ?, ?, 'cli')");
    add.run('1111111111111111', 'investigating', 'Published before subscribers existed.', at);
    add.run('2222222222222222', 'identified', 'Also before.', at + 1000);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM public_post_updates WHERE announced_at IS NULL').get() as { n: number }).n, 2);
    db.close();

    w.h.store = new Store(w.h.dbPath);
    w.h.restart();
    assert.deepEqual(w.h.store.unannouncedUpdates(), [], 'stamped when the database was opened');
    assert.equal(w.h.store.getPost('aaaaaaaaaaaa')!.updates.length, 2, 'and nothing was lost');
    w.h.clock.advance(HOLD);
    await w.run(3);
    assert.equal(w.noticeRequests().length, 0);
    // A new update on that old post is a different matter: it was published with subscribers on.
    w.update('aaaaaaaaaaaa', 'New today.');
    w.h.clock.advance(HOLD);
    await w.run(3);
    assert.equal(w.noticeRequests().length, 2);
    assert.ok(w.noticeRequests().every((s) => String(s.templateId) !== '_pinger-notice-1111111111111111' && String(s.templateId) !== '_pinger-notice-2222222222222222'));
  } finally { await w.cleanup(); }
});

test('HISTORY: what is published before setup has made the list is never emailed, not even after setup', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200 }, {}, { setup: false });
  try {
    const r = publishPost(w.h.store, w.h.config, { checkIds: ['api'], impact: 'outage', now: w.h.clock.now(), source: 'cli' });
    assert.ok(r.ok);
    assert.deepEqual(w.h.store.unannouncedUpdates(), [], 'stamped the moment it was stored');
    assert.equal((await ensureSubscriberSetup(w.h.molted, w.h.config, w.h.store, w.h.clock.now())).status, 'done');
    w.h.fake.seedSubscriber(subscriberSetup(w.h.store)!.listId, 'reader@example.com');
    w.h.clock.advance(HOLD);
    await w.run(3);
    assert.equal(w.h.fake.queued().length, 0);
  } finally { await w.cleanup(); }
});

test('HISTORY: an update that waited longer than a day is stamped, not sent', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200 });
  try {
    w.seed(2);
    w.publish();
    // The monitor is off for more than a day. When it comes back the news is old.
    w.h.clock.advance(NOTICE_MAX_AGE_MS + MIN);
    w.h.restart();
    await w.run(3);
    assert.equal(w.noticeRequests().length, 0);
    assert.deepEqual(w.h.store.unannouncedUpdates(), []);
  } finally { await w.cleanup(); }
});

test('HISTORY: Molted cannot be read when the hold ends, so the update keeps waiting and goes out when it can', async () => {
  const w = await world({ noticesPerHour: 100, noticesPerDay: 200 });
  try {
    const readers = w.seed(2);
    w.publish();
    w.h.clock.advance(HOLD);
    w.h.fake.fail5xx = 1;
    await w.run(1);
    assert.equal(w.h.store.unannouncedUpdates().length, 1);
    await w.run(2);
    once(w, readers);
  } finally { await w.cleanup(); }
});

test('HISTORY: switching subscribers off cancels what waits, and switching them on again sends none of it', async () => {
  const w = await world();
  try {
    w.seed(30);
    const { publicId } = w.publish();
    w.h.clock.advance(HOLD);
    await w.run(4);
    assert.equal(w.noticeRequests().length, 20);
    w.update(publicId, 'Inside its hold when the monitor stops.');
    // The owner sets enabled to false and restarts. `run` does this at its start.
    retireNotices(w.h.store, w.h.clock.now());
    assert.deepEqual(w.h.store.noticeQueue(), { waiting: 0, updates: 0 });
    assert.deepEqual(w.h.store.unannouncedUpdates(), []);
    // Enabled again a day later.
    w.h.clock.advance(DAY);
    w.h.restart();
    await w.run(4);
    assert.equal(w.noticeRequests().length, 20, 'nothing old went out');
  } finally { await w.cleanup(); }
});

test('INERT: with subscribers off, or with no public section, nothing of this slice runs', async () => {
  const off = await world({ enabled: false }, {}, { setup: false });
  try {
    assert.equal(off.h.subscribers, null);
    const { updateId } = off.publish();
    assert.deepEqual(off.h.store.unannouncedUpdates(), []);
    assert.equal(off.h.store.noticeRun(updateId), null);
    const m = model(off);
    assert.equal(m.subscribe, false);
    assert.equal(m.notices, null);
    assert.doesNotMatch(renderPublicPage(m), /ubscribe|<form|inbox|notices/i);
    off.h.clock.advance(DAY);
    await off.h.notifier.flush();
    assert.equal(off.h.fake.requests.filter((r) => /lists|templates|journeys/.test(r.path)).length, 0);
    assert.equal(off.h.fake.sends.length, 0);
    // A leftover list id from an earlier setup changes nothing while the switch is off.
    off.h.store.setMeta('subscribers', { listId: 'x', listName: 'x', templateId: 'x', templateSlug: 'x', journeyId: 'x', at: 1 });
    assert.equal(model(off).subscribe, false);
    assert.deepEqual((off.publish(), off.h.store.unannouncedUpdates()), []);
  } finally { await off.cleanup(); }
});

test('a visitor who subscribes and confirms gets the next update, and the form and the notices stay inside their budgets together', async () => {
  const w = await world();
  try {
    const server = await w.serve({ trustProxy: true });
    await postForm(server.url, { email: 'ada@example.com' }, client());
    await w.h.subscribers!.idle();
    assert.ok(w.h.fake.pressConfirm('ada@example.com'));
    const { publicId } = w.publish();
    w.h.clock.advance(HOLD);
    await w.run(2);
    assert.deepEqual([...w.noticesTo().keys()], ['ada@example.com']);
    w.update(publicId, 'Fixed.', 'resolved');
    w.h.clock.advance(HOLD);
    await w.run(2);
    assert.equal(w.noticesTo().get('ada@example.com'), 2);
    assert.match(String(w.h.fake.queued().at(-1)!.payload.subject), /\(Resolved\)$/);
  } finally { await w.cleanup(); }
});
