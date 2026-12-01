// A publishing reply that fails the strict trust check is answered once, privately, to the
// owner. A forged message is exactly what takes this path, so it must not become a way to
// make the pinger send mail on demand: one answer per incident, to alertTo and to nobody
// else, with nothing of the refused reply in it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPublicStatus } from '../src/public.ts';
import { utcMidnight } from '../src/notifier.ts';
import { harness, FAIL, OK, type Harness } from './harness.ts';
import { DAY, HOUR, MIN } from './subscribers-world.ts';

const OWNER = 'dev@example.com';
const CONFIG = {
  public: { title: 'Acme status' },
  defaults: { intervalSeconds: 60, failAfter: 3, recoverAfter: 2, slowAfter: 3, remindEveryMinutes: 0 },
  checks: [
    { id: 'api', name: 'API health', url: 'http://127.0.0.1:9/health', public: { name: 'API' } },
    { id: 'web', name: 'Website', url: 'http://127.0.0.1:9/web', public: { name: 'Website' } },
  ],
};
const MARK = 'FORGED-TEXT-7731';

async function down(over: Record<string, unknown> = {}, checkId = 'api') {
  const h = await harness({ ...CONFIG, ...over });
  await h.feed([FAIL, FAIL, FAIL], checkId);
  const inc = h.store.getIncident(h.store.getOpenIncident(checkId)!.id)!;
  return { h, inc, threadId: inc.threadId! };
}

/** One inbound message, read, and the outbox flushed. Returns what was applied and every email Molted took because of it. */
async function say(h: Harness, threadId: string, text: string, over: Record<string, unknown> = {}) {
  const before = h.fake.sends.length;
  h.fake.addInbound(threadId, { from: OWNER, text, ...over });
  const applied = await h.poller.poll();
  await h.notifier.flush();
  return { applied, sent: h.fake.sends.slice(before) };
}

/** Everything the public page says about incidents, and the state of every component. */
const page = (h: Harness) => {
  const m = buildPublicStatus({ config: h.config, store: h.store, now: h.clock.now() });
  return JSON.stringify([m.incidents, m.overall, m.groups.map((g) => g.components.map((c) => [c.name, c.state]))]);
};
const NOT_VERIFIED = /^A reply in this thread asked to change the public status page\. It could not be verified as coming from you, so nothing was posted and nothing was changed\./;
const answers = (h: Harness) => h.fake.queued().filter((s) => NOT_VERIFIED.test(String(s.payload.text)));

const UNVERIFIED: Array<[string, Record<string, unknown>]> = [
  ['no authentication results at all', { noAuth: true }],
  ['authentication results with no DMARC verdict', { dmarc: null }],
  ['DMARC none', { dmarc: 'none' }],
  ['DMARC fail', { dmarc: 'fail' }],
  ['DMARC temperror', { dmarc: 'temperror' }],
];

for (const [what, over] of UNVERIFIED) {
  test(`a publishing reply from alertTo with ${what} is answered once, in the incident's thread, to the owner`, async () => {
    const { h, inc, threadId } = await down();
    try {
      const empty = page(h);
      const r = await say(h, threadId, `publish ${MARK} this page was defaced\nSecond line ${MARK}`, over);
      assert.equal(r.applied, 0);
      assert.equal(r.sent.length, 1, 'one email');
      const mail = r.sent[0]!;
      assert.equal(mail.status, 'queued');
      assert.equal(mail.recipientEmail, OWNER, 'to alertTo');
      assert.equal(mail.threadId, threadId, "in the incident's own thread");
      assert.equal(mail.templateId, '_pinger-reply-api');
      assert.equal(mail.payload.subject, `Re: ${inc.subject}`);
      const text = String(mail.payload.text);
      assert.match(text, NOT_VERIFIED);
      // It names the way that does work, with the check of this incident.
      assert.match(text, /The same can be done from the command line/);
      assert.ok(text.includes('  node --env-file-if-exists=.env src/cli.ts incident publish --check api\n'));
      assert.ok(text.includes('  node --env-file-if-exists=.env src/cli.ts incident list\n'));
      assert.match(text, /This is the only answer of this kind for this incident\./);
      assert.ok(text.endsWith(`Incident ${inc.ref}. Sent by molted-pinger.`));
      // Nothing of the refused reply is in it, in any part.
      assert.ok(!JSON.stringify(mail).includes(MARK) && !JSON.stringify(mail).includes('defaced'));
      // Copy rules.
      assert.doesNotMatch(text, /[—–!]/);
      assert.doesNotMatch(text.replace(/^ {2}node .*$/gm, ''), /:/, 'no colon in a sentence');
      // And the refused reply did what it did before: nothing.
      assert.equal(h.store.openPosts().length, 0);
      assert.equal(page(h), empty);
      assert.ok(!JSON.stringify(h.store.allOutbox()).includes(MARK));
    } finally { await h.cleanup(); }
  });
}

test('each of the four publishing commands can be the one that is answered, and the next three are not', async () => {
  for (const first of ['publish', 'update Words.', 'resolve', 'undo']) {
    const { h, threadId } = await down();
    try {
      const r = await say(h, threadId, first, { dmarc: 'none' });
      assert.equal(r.sent.length, 1, first);
      assert.match(String(r.sent[0]!.payload.text), NOT_VERIFIED);
      for (const next of ['publish', 'update More words.', 'resolve Done.', 'undo', 'update monitoring Still.']) {
        h.clock.advance(MIN);
        assert.deepEqual(await say(h, threadId, next, { dmarc: 'fail' }), { applied: 0, sent: [] }, `${next} after ${first}`);
      }
      assert.equal(answers(h).length, 1);
    } finally { await h.cleanup(); }
  }
});

test('LOAD-BEARING: a flood of forged publishing replies makes the pinger send one email in all', async () => {
  const { h, threadId } = await down();
  try {
    const before = h.fake.sends.length;
    const kinds = ['publish', `publish ${MARK}`, `update ${MARK}`, 'resolve', 'undo', `update monitoring ${MARK}`, `resolve ${MARK}`];
    const states = [{ dmarc: 'none' }, { dmarc: 'fail' }, { noAuth: true }, { dmarc: null }, { dmarc: 'temperror' }];
    let n = 0;
    // Three hundred of them: in bursts read by one poll, one by one, across restarts, hours and days.
    for (let burst = 0; burst < 10; burst++) {
      for (let i = 0; i < 20; i++) h.fake.addInbound(threadId, { from: OWNER, text: kinds[n % kinds.length]!, ...states[n++ % states.length]! });
      assert.equal(await h.poller.poll(), 0);
      await h.notifier.flush();
      h.clock.advance(burst % 3 === 0 ? 7 * HOUR : 11 * MIN);
      if (burst % 4 === 1) h.restart();
    }
    for (let i = 0; i < 100; i++) {
      const r = await say(h, threadId, kinds[n % kinds.length]!, states[n++ % states.length]!);
      assert.equal(r.sent.length, 0);
      h.clock.advance(i % 10 === 0 ? HOUR : MIN);
    }
    assert.equal(n, 300);
    const caused = h.fake.sends.slice(before);
    assert.equal(caused.length, 1, 'three hundred forged replies, one email');
    assert.equal(caused[0]!.recipientEmail, OWNER);
    assert.match(String(caused[0]!.payload.text), NOT_VERIFIED);
    assert.equal(h.store.allOutbox().filter((o) => o.event === 'reply').length, 1, 'and one row in the outbox, not three hundred');
    assert.equal(h.fake.sends.filter((s) => s.recipientEmail !== OWNER).length, 0);
    assert.ok(!JSON.stringify(h.fake.sends).includes(MARK));
    assert.equal(h.store.openPosts().length, 0);
  } finally { await h.cleanup(); }
});

const SILENT: Array<[string, Record<string, unknown>]> = [
  ['a stranger', { from: 'mallory@evil.test', dmarc: 'none' }],
  ['a stranger whose own domain passes DMARC', { from: 'mallory@evil.test', dmarc: 'pass' }],
  ['a lookalike of the owner', { from: 'dev@example.com.evil.test', dmarc: 'none' }],
  ['the owner as a display name on another address', { from: 'dev@example.com <mallory@evil.test>', dmarc: 'none' }],
  ['a possible spoof flag', { flags: ['possible_spoofed_reply'], injectionRisk: 'none', dmarc: 'none' }],
  ['a thread anomaly flag', { flags: ['thread_anomaly'], injectionRisk: 'none', dmarc: 'none' }],
  ['a Reply-To mismatch flag', { flags: ['reply_to_domain_mismatch'], injectionRisk: 'none', dmarc: 'fail' }],
  ['a flag from the future', { flags: ['some_flag_from_the_future'], injectionRisk: 'none', dmarc: 'none' }],
  ['a flag beside the low injection risk flag', { flags: ['thread_anomaly'], injectionRisk: 'low', dmarc: 'none' }],
  ['high injection risk', { injectionRisk: 'high', dmarc: 'none' }],
];

for (const [what, over] of SILENT) {
  test(`no answer at all to a refused publishing reply with ${what}`, async () => {
    const { h, threadId } = await down();
    try {
      for (const cmd of ['publish', `publish ${MARK}`, 'update Words.', 'resolve', 'undo']) {
        assert.deepEqual(await say(h, threadId, cmd, over), { applied: 0, sent: [] }, cmd);
      }
      assert.equal(h.store.allOutbox().filter((o) => o.event === 'reply').length, 0, 'nothing was even queued');
      assert.equal(h.fake.sends.filter((s) => s.recipientEmail !== OWNER).length, 0, 'and a stranger never gets mail from the pinger');
      // The one answer of this incident was not used up by any of that.
      const r = await say(h, threadId, 'publish', { dmarc: 'none' });
      assert.equal(r.sent.length, 1);
    } finally { await h.cleanup(); }
  });
}

test('a spoofed publishing reply that Molted files in another thread is never read and never answered', async () => {
  const { h, threadId } = await down();
  try {
    const before = h.fake.sends.length;
    h.fake.addSpoofedReply(threadId, { from: OWNER, text: 'publish' });
    assert.equal(await h.poller.poll(), 0);
    await h.notifier.flush();
    assert.equal(h.fake.sends.length, before);
  } finally { await h.cleanup(); }
});

test('the ordinary commands are untouched: what worked still works, and what was ignored is still ignored without an answer', async () => {
  const { h, inc, threadId } = await down();
  try {
    // Ignored before, ignored now, and silently.
    for (const [text, over] of [
      ['ack', { dmarc: 'fail' }], ['mute 2h', { dmarc: 'fail' }], ['unmute', { dmarc: 'fail' }], ['status', { dmarc: 'fail' }],
      ['thanks, looking at it', { dmarc: 'none' }], ['published it on the blog already', { dmarc: 'none' }], ['update: on it', { dmarc: 'none' }],
      ['republish', { dmarc: 'none' }], ['undo that please', { dmarc: 'none' }], ['', { dmarc: 'none' }],
      // The same with a DMARC fail, which is refused one step earlier.
      ['thanks, looking at it', { dmarc: 'fail' }], ['published it on the blog already', { dmarc: 'fail' }], ['undo that please', { dmarc: 'fail' }], ['', { dmarc: 'fail' }],
    ] as Array<[string, Record<string, unknown>]>) {
      assert.deepEqual(await say(h, threadId, text, over), { applied: 0, sent: [] }, text);
    }
    assert.equal(h.store.getIncident(inc.id)!.ackedAt, null);
    // Accepted before without a DMARC verdict, accepted now, with the answer they always had.
    const status = await say(h, threadId, 'status', { dmarc: 'none' });
    assert.equal(status.applied, 1);
    assert.match(String(status.sent[0]!.payload.text), /^Current state of every check\./);
    const mute = await say(h, threadId, 'mute 2h', { noAuth: true });
    assert.match(String(mute.sent[0]!.payload.text), /^Muted API health for 2 hours\./);
    const unmute = await say(h, threadId, 'unmute', { dmarc: null });
    assert.match(String(unmute.sent[0]!.payload.text), /^Unmuted API health\./);
    const ack = await say(h, threadId, 'ack', { dmarc: 'none' });
    assert.match(String(ack.sent[0]!.payload.text), /^Acknowledged\./);
    assert.equal(answers(h).length, 0);
  } finally { await h.cleanup(); }
});

test('a verified publish is answered as before, whether or not an unverified one was answered first', async () => {
  const { h, inc, threadId } = await down();
  try {
    await say(h, threadId, 'publish', { dmarc: 'none' });
    h.clock.advance(MIN);
    const real = await say(h, threadId, 'publish We are looking into it.');
    assert.equal(real.applied, 1);
    assert.match(String(real.sent[0]!.payload.text), /^Posted to the public status page\./);
    assert.ok(h.store.openPostForIncident(inc.id));
    // With a real post open, a forged update, resolve and undo change nothing and are not answered again.
    const open = page(h);
    for (const cmd of [`update ${MARK}`, 'resolve', 'undo']) {
      h.clock.advance(MIN);
      assert.deepEqual(await say(h, threadId, cmd, { dmarc: 'none' }), { applied: 0, sent: [] });
    }
    assert.equal(page(h), open);
    assert.equal(answers(h).length, 1);
  } finally { await h.cleanup(); }
});

test('one answer per incident: another incident, in its own thread, has its own', async () => {
  const { h, threadId } = await down();
  try {
    await h.feed([FAIL, FAIL, FAIL], 'web');
    const other = h.store.getIncident(h.store.getOpenIncident('web')!.id)!;
    assert.notEqual(other.threadId, threadId);
    assert.equal((await say(h, threadId, 'publish', { dmarc: 'none' })).sent.length, 1);
    const second = await say(h, other.threadId!, 'publish', { dmarc: 'none' });
    assert.equal(second.sent.length, 1);
    assert.equal(second.sent[0]!.threadId, other.threadId);
    assert.ok(String(second.sent[0]!.payload.text).includes('  node --env-file-if-exists=.env src/cli.ts incident publish --check web\n'));
    for (const t of [threadId, other.threadId!]) assert.deepEqual(await say(h, t, 'resolve', { dmarc: 'none' }), { applied: 0, sent: [] });
    assert.equal(answers(h).length, 2);
  } finally { await h.cleanup(); }
});

test('the answer counts toward the daily email cap, and at the cap it waits like any other email', async () => {
  const { h, threadId } = await down({ limits: { maxEmailsPerDay: 2 } });
  try {
    const midnight = utcMidnight(h.clock.now());
    assert.equal(h.store.sentCountSince(midnight), 1, 'the alert');
    await say(h, threadId, 'publish', { dmarc: 'none' });
    assert.equal(h.store.sentCountSince(midnight), 2, 'the answer is counted like any other email');
    assert.equal(h.notifier.health().capReached, true);

    // At the cap already: the answer is queued and not sent today.
    const capped = await down({ limits: { maxEmailsPerDay: 1 } });
    try {
      const r = await say(capped.h, capped.threadId, 'publish', { dmarc: 'none' });
      assert.equal(r.sent.filter((s) => NOT_VERIFIED.test(String(s.payload.text))).length, 0, 'not today');
      assert.equal(capped.h.store.pendingOutbox().length, 1);
      assert.equal(capped.h.store.pendingOutbox()[0]!.lastError, 'daily email limit reached');
      capped.h.clock.advance(DAY);
      await capped.h.notifier.flush();
      assert.equal(answers(capped.h).length, 1, 'the next day it goes out');
    } finally { await capped.h.cleanup(); }
  } finally { await h.cleanup(); }
});

test('a thread that is only still read for undo answers a refused undo, and nothing else', async () => {
  const { h, inc, threadId } = await down();
  try {
    await say(h, threadId, 'publish');
    await h.feed([OK, OK]);
    h.clock.advance(30 * HOUR);
    await say(h, threadId, 'resolve All good.');
    assert.equal(h.store.openPostForIncident(inc.id), null);
    h.clock.advance(MIN);
    // The incident is long over and its post is closed. Only `undo` is read here for an hour.
    // A verified `publish` would be ignored without an answer, so an unverified one is too.
    for (const cmd of [`publish ${MARK}`, 'update Words.', 'resolve']) {
      assert.deepEqual(await say(h, threadId, cmd, { dmarc: 'none' }), { applied: 0, sent: [] }, cmd);
      assert.deepEqual(await say(h, threadId, cmd, { dmarc: 'fail' }), { applied: 0, sent: [] }, `${cmd} with a DMARC fail`);
    }
    const r = await say(h, threadId, 'undo', { dmarc: 'fail' });
    assert.equal(r.applied, 0);
    assert.equal(r.sent.length, 1);
    assert.match(String(r.sent[0]!.payload.text), NOT_VERIFIED);
    assert.equal(h.store.openPostForIncident(inc.id), null, 'and the forged undo opened nothing again');
    // After that hour the thread is not read at all.
    h.clock.advance(2 * HOUR);
    assert.deepEqual(await say(h, threadId, 'undo', { dmarc: 'none' }), { applied: 0, sent: [] });
  } finally { await h.cleanup(); }
});
