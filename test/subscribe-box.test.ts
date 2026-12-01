// The subscribe box: the first route on the public listener that takes input.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { FAIL } from './harness.ts';
import { CLIENT_PER_HOUR, mailboxKey, parseAddress } from '../src/subscribers.ts';
import { DAY, HOUR, MIN, OWNER, client, postForm, world } from './subscribers-world.ts';

const ANSWER = /Check your inbox\.[\s\S]*The link is valid for two days\./;

test('an address is accepted only when it is a plain address', () => {
  for (const ok of ['a@example.com', 'First.Last+tag@Sub.Example.co', 'x_y-z@example.io']) assert.ok(parseAddress(ok), ok);
  assert.equal(parseAddress('  Ada@Example.COM '), 'ada@example.com');
  for (const bad of [
    '', 'a', 'a@b', 'a@b.c', '@example.com', 'a@', 'a b@example.com', 'a@exa mple.com', 'a@example', 'a..b@example.com', '.a@example.com', 'a.@example.com',
    'a@-example.com', 'a@example.c0m', '"a b"@example.com', 'a@example.com\nbcc: x@example.com', 'a@example.com,b@example.com', 'Ada <a@example.com>',
    '{{x}}@example.com', 'a<script>@example.com', "a'b@example.com", 'a@[127.0.0.1]', 'ä@example.com', 'a@exämple.com', `${'a'.repeat(65)}@example.com`,
    `a@${'b'.repeat(250)}.com`, null, undefined, 7, ['a@example.com'],
  ]) assert.equal(parseAddress(bad), null, String(bad));
});

test('one mailbox has one key, however it is spelled', () => {
  assert.equal(mailboxKey('a.d.a+news@googlemail.com'), 'ada@gmail.com');
  assert.equal(mailboxKey('ada+x@example.com'), 'ada@example.com');
  assert.equal(mailboxKey('a.da@example.com'), 'a.da@example.com');
});

test('the page shows the box only when subscribers are on and setup has run', async () => {
  const on = await world();
  const notSetUp = await world({}, {}, { setup: false });
  const off = await world({ enabled: false }, {}, { setup: false });
  try {
    const page = async (w: typeof on) => {
      const res = await fetch(`${(await w.serve()).url}/`);
      return { html: await res.text(), csp: res.headers.get('content-security-policy') ?? '' };
    };
    const shown = await page(on);
    assert.match(shown.html, /<form method="post" action="\/subscribe">/);
    assert.match(shown.html, /<input id="subscribe-email" type="email" name="email" required/);
    assert.doesNotMatch(shown.html, /<script/i, 'the box needs no script');
    assert.match(shown.csp, /form-action 'self'/);
    assert.doesNotMatch(shown.csp, /script-src/);
    for (const w of [notSetUp, off]) {
      const hidden = await page(w);
      assert.doesNotMatch(hidden.html, /<form|subscribe|Subscribe/, 'no box, and the page says nothing about it');
      assert.match(hidden.csp, /form-action 'none'/);
      // The route does not exist either: the listener answers as it did before this slice.
      const res = await postForm((await w.serve()).url, { email: 'new@example.com' });
      assert.equal(res.status, 405);
      assert.match(res.headers, /allow: GET, HEAD/);
      assert.equal(w.subscribeCalls().length, 0);
    }
    assert.equal(off.h.subscribers, null);
    assert.equal(off.h.fake.requests.filter((r) => /lists|templates|journeys/.test(r.path)).length, 0, 'with subscribers off, Molted is never asked about lists');
  } finally { await on.cleanup(); await notSetUp.cleanup(); await off.cleanup(); }
});

test('subscribe, confirm by email, subscribed: the whole double opt-in', async () => {
  const w = await world();
  try {
    const server = await w.serve();
    const res = await postForm(server.url, { email: ' Ada@Example.com ' });
    assert.equal(res.status, 200);
    assert.match(res.body, ANSWER);
    await w.h.subscribers!.idle();
    // It called the list's own subscribe route with the cleaned address. Never the capture route.
    assert.deepEqual(w.subscribeCalls(), [{ email: 'ada@example.com', source: 'form' }]);
    assert.equal(w.h.fake.requests.filter((r) => r.path.includes('capture')).length, 0);
    assert.equal(w.h.fake.subscription(w.listId, 'ada@example.com')!.status, 'pending');
    assert.deepEqual(w.h.fake.activeSubscribers(w.listId), [], 'nobody is subscribed before they confirm');

    // The confirmation email, sent by Molted's journey from the template setup made.
    assert.equal(w.h.fake.confirmations.length, 1);
    const mail = w.h.fake.confirmations[0]!;
    assert.equal(mail.to, 'ada@example.com');
    assert.equal(mail.subject, 'Confirm your subscription to Acme status');
    assert.ok(mail.text!.includes(mail.confirmationUrl) && mail.html.includes(`href="${mail.confirmationUrl}"`), 'it carries the confirm link');
    assert.match(mail.text!, /Acme status/);
    assert.match(mail.text!, /ignore this email/);
    assert.match(mail.text!, /posted, updated or resolved/);
    for (const part of [mail.subject, mail.text!, mail.html.replace(/<[^>]+>/g, ' ')]) {
      assert.doesNotMatch(part, /[—–!]/, 'no dashes and no exclamation marks');
      assert.doesNotMatch(part.replace(/https?:\/\/\S+/g, ''), /:/, 'no colon in a sentence');
    }
    assert.ok(w.h.fake.pressConfirm('ada@example.com'));
    assert.deepEqual(w.h.fake.activeSubscribers(w.listId), ['ada@example.com']);
  } finally { await w.cleanup(); }
});

test('the fake is honest: without an active journey with a published template nobody gets a confirmation', async () => {
  const w = await world();
  try {
    const server = await w.serve({ trustProxy: true });
    const journey = w.h.fake.journeys.get(w.setup.journeyId)!;
    journey.status = 'paused';
    await postForm(server.url, { email: 'one@example.com' }, client());
    await w.h.subscribers!.idle();
    journey.status = 'active';
    journey.triggerConditions = { listId: 'another-list' };
    await postForm(server.url, { email: 'two@example.com' }, client());
    await w.h.subscribers!.idle();
    journey.triggerConditions = { listId: w.listId };
    w.h.fake.templates.get(w.setup.templateId)!.currentVersionId = null;
    await postForm(server.url, { email: 'three@example.com' }, client());
    await w.h.subscribers!.idle();
    assert.equal(w.subscribeCalls().length, 3);
    assert.equal(w.h.fake.confirmations.length, 0);
    assert.deepEqual(w.h.fake.lostConfirmations.map((l) => l.why), ['no active journey listens for list.subscribe.pending', 'no active journey listens for list.subscribe.pending', 'the template has no published version']);
    assert.equal(w.h.fake.pressConfirm('one@example.com'), false, 'no email, so no button to press');
    // And the address is stuck as pending: subscribing it again sends nothing either.
    assert.equal(w.h.fake.subscription(w.listId, 'one@example.com')!.status, 'pending');
  } finally { await w.cleanup(); }
});

test('SAME ANSWER: every state of an address gets the same status, headers and bytes', async () => {
  const w = await world({ confirmationsPerHour: 6, confirmationsPerDay: 6 });
  try {
    const server = await w.serve({ trustProxy: true });
    const { fake } = w.h;
    fake.seedSubscriber(w.listId, 'pending@example.com', 'pending');
    fake.seedSubscriber(w.listId, 'active@example.com', 'active');
    fake.seedSubscriber(w.listId, 'left@example.com', 'unsubscribed');
    fake.suppress('bounced@example.com');
    const answers: Array<[string, Awaited<ReturnType<typeof postForm>>]> = [];
    const ask = async (state: string, fields: Record<string, string>, headers = client()) => {
      answers.push([state, await postForm(server.url, fields, headers)]);
      await w.h.subscribers!.idle();
    };
    await ask('new', { email: 'new@example.com' });
    await ask('pending', { email: 'pending@example.com' });
    await ask('active', { email: 'active@example.com' });
    await ask('unsubscribed', { email: 'left@example.com' });
    await ask('suppressed', { email: 'bounced@example.com' });
    assert.equal(w.subscribeCalls().length, 5, 'each of those reached Molted');
    await ask('the same address again', { email: 'new@example.com' });
    await ask('another spelling of it', { email: 'NEW+again@example.com' });
    await ask('a filled trap field', { email: 'bot@example.com', website: 'https://spam.example/' });
    await ask('a filled trap field and no address', { email: 'not an address', website: 'x' });
    const one = client();
    for (let i = 0; i <= CLIENT_PER_HOUR; i++) await ask(`one client, attempt ${i + 1}`, { email: `again${i}@example.com` }, one);
    await ask('over the budget', { email: 'late@example.com' });
    assert.equal(w.subscribeCalls().length, 6, 'the budget of 6 is spent, and nothing after it reached Molted');
    w.h.clock.advance(DAY);
    fake.fail5xx = 1;
    await ask('Molted is down', { email: 'unlucky@example.com' });
    // Extra fields are ignored.
    await ask('extra fields', { email: 'extra@example.com', name: 'Zed', next: 'https://evil.example/' });
    fake.holdSubscribes = true;
    answers.push(['Molted has not answered yet', await postForm(server.url, { email: 'waiting@example.com' }, client())]);

    const [, first] = answers[0]!;
    assert.equal(first.status, 200);
    assert.match(first.body, ANSWER);
    assert.match(first.headers, /cache-control: no-store/);
    for (const [state, a] of answers) {
      assert.equal(a.status, first.status, state);
      assert.equal(a.body, first.body, `${state}: the page is byte for byte the same`);
      assert.equal(a.headers, first.headers, `${state}: so are the headers`);
    }
    for (const address of ['new@', 'pending@', 'active@', 'example.com', 'Zed', 'evil']) assert.ok(!first.body.includes(address), 'the page names nobody');
    fake.releaseSubscribes();
  } finally { await w.cleanup(); }
});

test('the answer does not wait for Molted', async () => {
  const w = await world();
  try {
    const server = await w.serve();
    w.h.fake.holdSubscribes = true;
    const res = await postForm(server.url, { email: 'ada@example.com' });
    assert.equal(res.status, 200);
    assert.equal(w.subscribeCalls().length <= 1, true);
    assert.equal(w.h.fake.subscription(w.listId, 'ada@example.com'), null, 'the visitor had their answer before Molted did anything');
    w.h.fake.releaseSubscribes();
    await w.h.subscribers!.idle();
    assert.equal(w.h.fake.subscription(w.listId, 'ada@example.com')!.status, 'pending');
  } finally { await w.cleanup(); }
});

test('one attempt per mailbox a day reaches Molted, and only a hash of it is kept', async () => {
  const w = await world({ confirmationsPerHour: 50, confirmationsPerDay: 100 });
  try {
    const server = await w.serve({ trustProxy: true });
    for (const email of ['zo.ey@gmail.com', 'zoey@gmail.com', 'ZOEY+x@googlemail.com', 'z.o.e.y@gmail.com']) await postForm(server.url, { email }, client());
    await w.h.subscribers!.idle();
    assert.deepEqual(w.subscribeCalls().map((c) => c.email), ['zo.ey@gmail.com']);
    w.h.clock.advance(23 * HOUR);
    await postForm(server.url, { email: 'zoey@gmail.com' }, client());
    await w.h.subscribers!.idle();
    assert.equal(w.subscribeCalls().length, 1, 'still the same day for this mailbox');
    w.h.clock.advance(HOUR + MIN);
    await postForm(server.url, { email: 'zoey@gmail.com' }, client());
    await w.h.subscribers!.idle();
    assert.equal(w.subscribeCalls().length, 2);

    // What the database holds about it: a keyed hash and a time. No address, in no table.
    const db = new DatabaseSync(w.h.dbPath);
    const marks = db.prepare('SELECT hash, at FROM subscribe_marks').all() as Array<{ hash: string; at: number }>;
    const everything = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
      .map((t) => JSON.stringify(db.prepare(`SELECT * FROM "${t.name}"`).all())).join('\n');
    db.close();
    assert.equal(marks.length, 1);
    assert.match(marks[0]!.hash, /^[0-9a-f]{64}$/);
    assert.doesNotMatch(everything, /gmail|googlemail|zoe|zo\.ey/i, 'no address anywhere in the database after a subscribe');
  } finally { await w.cleanup(); }
});

test('a failed call to Molted frees the address for another try, and a refusal does not', async () => {
  const w = await world({ confirmationsPerHour: 50, confirmationsPerDay: 100 });
  try {
    const server = await w.serve({ trustProxy: true });
    // Somebody else first, so the send budget is read and it is the subscribe call itself that fails next.
    await postForm(server.url, { email: 'first@example.com' }, client());
    await w.h.subscribers!.idle();
    w.h.fake.fail5xx = 1;
    await postForm(server.url, { email: 'ada@example.com' }, client());
    await w.h.subscribers!.idle();
    await postForm(server.url, { email: 'ada@example.com' }, client());
    await w.h.subscribers!.idle();
    assert.equal(w.h.fake.subscription(w.listId, 'ada@example.com')!.status, 'pending', 'the second try got through');
    w.h.fake.suppress('gone@example.com');
    for (let i = 0; i < 3; i++) await postForm(server.url, { email: 'gone@example.com' }, client());
    await w.h.subscribers!.idle();
    assert.equal(w.subscribeCalls().filter((c) => c.email === 'gone@example.com').length, 1, 'Molted said no to that address once, and it is not asked again today');
  } finally { await w.cleanup(); }
});

test('per client: the socket address by default, a forwarded header only when the proxy is trusted', async () => {
  const w = await world({ confirmationsPerHour: 100, confirmationsPerDay: 200 });
  try {
    // Not trusted: the headers are the caller's own words. Every request is one client, the socket.
    const direct = await w.serve();
    for (let i = 0; i < 12; i++) await postForm(direct.url, { email: `direct${i}@example.com` }, { 'x-forwarded-for': `10.9.9.${i}`, 'cf-connecting-ip': `10.8.8.${i}` });
    await w.h.subscribers!.idle();
    assert.equal(w.subscribeCalls().length, CLIENT_PER_HOUR, 'a made-up header does not turn one caller into many');

    // Trusted: each visitor the proxy names has their own allowance, and the tunnel's header wins.
    w.h.restart();
    const proxied = await w.serve({ trustProxy: true });
    const before = w.subscribeCalls().length;
    for (let i = 0; i < 12; i++) await postForm(proxied.url, { email: `proxied${i}@example.com` }, { 'x-forwarded-for': `10.9.9.${i}` });
    await w.h.subscribers!.idle();
    assert.equal(w.subscribeCalls().length - before, 12);
    for (let i = 0; i < 12; i++) await postForm(proxied.url, { email: `tunnel${i}@example.com` }, { 'cf-connecting-ip': '192.0.2.7', 'x-forwarded-for': `10.7.7.${i}` });
    await w.h.subscribers!.idle();
    assert.equal(w.subscribeCalls().length - before, 12 + CLIENT_PER_HOUR, 'CF-Connecting-IP names the visitor, whatever X-Forwarded-For says');
    // The last entry of X-Forwarded-For is the one the nearest proxy added. Entries before it are the caller's.
    for (let i = 0; i < 12; i++) await postForm(proxied.url, { email: `chain${i}@example.com` }, { 'x-forwarded-for': `10.6.6.${i}, 198.51.100.4` });
    await w.h.subscribers!.idle();
    assert.equal(w.subscribeCalls().length - before, 12 + 2 * CLIENT_PER_HOUR);
    // A new hour, a new allowance.
    w.h.clock.advance(HOUR);
    await postForm(proxied.url, { email: 'later@example.com' }, { 'cf-connecting-ip': '192.0.2.7' });
    await w.h.subscribers!.idle();
    assert.equal(w.subscribeCalls().at(-1)!.email, 'later@example.com');
  } finally { await w.cleanup(); }
});

test('the confirmation budget: per hour and per day, whoever asks', async () => {
  const w = await world();
  try {
    const server = await w.serve({ trustProxy: true });
    let n = 0;
    const flood = async (count: number) => {
      for (let i = 0; i < count; i++) await postForm(server.url, { email: `visitor${n++}@example.com` }, client());
      await w.h.subscribers!.idle();
    };
    await flood(20);
    assert.equal(w.subscribeCalls().length, 5, 'confirmationsPerHour is 5');
    w.h.clock.advance(HOUR);
    await flood(20);
    assert.equal(w.subscribeCalls().length, 10, 'confirmationsPerDay is 10');
    for (let hour = 0; hour < 6; hour++) {
      w.h.clock.advance(HOUR);
      await flood(10);
    }
    assert.equal(w.subscribeCalls().length, 10, 'the day is spent');
    const health = w.h.subscribers!.health();
    assert.equal(health.confirmationsToday, 10);
    assert.equal(health.confirmationsRefusedToday, 90, 'and the owner can see how many were turned away');
    w.h.clock.advance(DAY);
    await flood(20);
    assert.equal(w.subscribeCalls().length, 15, 'a new day');
  } finally { await w.cleanup(); }
});

test('LOAD-BEARING: a stranger floods the form, then an incident opens, and the alert goes out at once', async () => {
  // A Free workspace in its first week: 20 emails a day, 40 an hour, for everything.
  const w = await world();
  try {
    w.h.fake.dailyLimit = 20;
    w.h.fake.hourlyLimit = 40;
    const server = await w.serve({ trustProxy: true });
    let n = 0;
    // Eight hours of it, hundreds of addresses from hundreds of clients.
    for (let hour = 0; hour < 8; hour++) {
      for (let i = 0; i < 60; i++) {
        const res = await postForm(server.url, { email: `stranger${n++}@example.com` }, client());
        assert.equal(res.status, 200);
      }
      await w.h.subscribers!.idle();
      w.h.clock.advance(HOUR);
    }
    assert.equal(n, 480);
    assert.equal(w.subscribeCalls().length, 10, 'ten of 480 reached Molted');
    assert.equal(w.h.fake.confirmations.length, 10);
    assert.equal(w.h.fake.deferredConfirmations.length, 0, 'nothing waits at Molted to spend a later window');
    assert.equal(w.h.fake.sentToday(), 10, 'half of the day is still there');

    // The incident. The alert is the next email the workspace sends, and Molted takes it.
    await w.h.feed([FAIL, FAIL, FAIL]);
    const alerts = w.h.fake.queued().filter((s) => s.recipientEmail === OWNER);
    assert.equal(alerts.length, 1, 'the alert went out');
    assert.match(String(alerts[0]!.payload.text), /API health is down/);
    assert.deepEqual(w.h.store.pendingOutbox(), [], 'nothing is waiting in the outbox');
    assert.equal(w.h.fake.sends.filter((s) => s.status === 'blocked').length, 0, 'Molted blocked nothing');
  } finally { await w.cleanup(); }
});

test('once Molted says a limit is used up, the form asks it for nothing until the window ends', async () => {
  const w = await world({ confirmationsPerHour: 50, confirmationsPerDay: 100 });
  try {
    const server = await w.serve({ trustProxy: true });
    w.h.fake.hourlyLimit = 0;
    // The owner's alert is the first to find out.
    await w.h.feed([FAIL, FAIL, FAIL]);
    assert.equal(w.h.store.pendingOutbox().length, 1);
    for (let i = 0; i < 5; i++) await postForm(server.url, { email: `v${i}@example.com` }, client());
    await w.h.subscribers!.idle();
    assert.equal(w.subscribeCalls().length, 0, 'a confirmation asked for now would wait at Molted and take the next hour from the alert');
    w.h.fake.hourlyLimit = 40;
    w.h.clock.advance(HOUR);
    await w.h.notifier.flush();
    assert.equal(w.h.fake.queued().filter((s) => s.recipientEmail === OWNER).length, 1, 'the alert is the first email of the new hour');
    await postForm(server.url, { email: 'v0@example.com' }, client());
    await w.h.subscribers!.idle();
    assert.equal(w.subscribeCalls().length, 1);
  } finally { await w.cleanup(); }
});

test('bodies: small urlencoded forms only, and everything else is refused cheaply', async () => {
  const w = await world();
  try {
    const server = await w.serve();
    const url = server.url;
    assert.equal((await postForm(url, `email=a%40example.com&pad=${'x'.repeat(3000)}`)).status, 413);
    assert.equal((await postForm(url, JSON.stringify({ email: 'a@example.com' }), { 'content-type': 'application/json' })).status, 415);
    assert.equal((await postForm(url, 'email=a%40example.com', { 'content-type': 'multipart/form-data; boundary=x' })).status, 415);
    assert.equal((await postForm(url, 'email=a%40example.com&email=b%40example.com')).status, 400, 'two addresses');
    assert.equal((await postForm(url, 'name=x')).status, 400, 'no address field');
    assert.equal((await postForm(url, 'email=ä%40example.com')).status, 400, 'bytes outside ASCII');
    // A body without a declared length is not read at all.
    const chunked = await fetch(`${url}/subscribe`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, duplex: 'half',
      body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('email=a%40example.com')); c.close(); } }),
    } as RequestInit);
    assert.equal(chunked.status, 411);
    // Text that is not an address gets a page of its own, which repeats nothing of what was sent.
    const bad = await postForm(url, { email: 'zq-not-an-address<script>' });
    assert.equal(bad.status, 400);
    assert.match(bad.body, /That is not an email address\./);
    assert.doesNotMatch(bad.body, /zq|script>/);
    await w.h.subscribers!.idle();
    assert.equal(w.subscribeCalls().length, 0, 'none of that reached Molted');

    // Everything else on the listener is as it was.
    assert.equal((await fetch(`${url}/subscribe`)).status, 404);
    assert.equal((await fetch(`${url}/subscribe`, { method: 'PUT', body: 'email=a%40example.com' })).status, 405);
    assert.equal((await postForm(url, { email: 'a@example.com' }, {}, '/')).status, 405);
    assert.equal((await postForm(url, { email: 'a@example.com' }, {}, '/api/status')).status, 405);
    assert.equal((await postForm(url, { email: 'a@example.com' }, {}, '/subscribe/')).status, 405);
    assert.equal((await postForm(url, { email: 'a@example.com' }, {}, '/subscribe?x=1')).status, 200, 'a query string is ignored');
  } finally { await w.cleanup(); }
});
