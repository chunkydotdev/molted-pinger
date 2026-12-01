// Publishing incidents to the public status page by replying to the alert email.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { MAX_POST_TEXT, cleanText, defaultText, defaultTitle, nameList } from '../src/posts.ts';
import { buildPublicStatus } from '../src/public.ts';
import { parseCommand } from '../src/replies.ts';
import { harness, FAIL, OK, SLOW, type Harness } from './harness.ts';
import { HOUR, MIN } from './helpers.ts';

const OWNER = 'dev@example.com';
const PUBLIC_CONFIG = {
  public: { title: 'Acme status' },
  defaults: { intervalSeconds: 60, failAfter: 3, recoverAfter: 2, slowAfter: 3, remindEveryMinutes: 60 },
  checks: [
    { id: 'api', name: 'API health', url: 'http://127.0.0.1:9/health', public: { name: 'API' } },
    { id: 'cron', name: 'Cron job', url: 'http://127.0.0.1:9/cron' },
  ],
};

async function down(over: Record<string, unknown> = {}, checkId = 'api', results = [FAIL, FAIL, FAIL]) {
  const h = await harness({ ...PUBLIC_CONFIG, ...over });
  await h.feed(results, checkId);
  const inc = h.store.getIncident(h.store.getOpenIncident(checkId)!.id)!;
  return { h, inc, threadId: inc.threadId! };
}

/** One reply from the owner, read and answered. Returns the confirmation text, or null when nothing was sent. */
async function say(h: Harness, threadId: string, text: string, over: Record<string, unknown> = {}): Promise<{ applied: number; answer: string | null }> {
  const before = h.fake.queued().length;
  h.fake.addInbound(threadId, { from: OWNER, text, ...over });
  const applied = await h.poller.poll();
  await h.notifier.flush();
  const sent = h.fake.queued();
  return { applied, answer: sent.length > before ? String(sent.at(-1)!.payload.text) : null };
}

const page = (h: Harness) => buildPublicStatus({ config: h.config, store: h.store, now: h.clock.now() });

// ---- the grammar ----------------------------------------------------------------

test('the publishing grammar: publish, update and resolve, with or without text', () => {
  assert.deepEqual(parseCommand('publish'), { kind: 'publish', text: null, truncated: false });
  assert.deepEqual(parseCommand('  PUBLISH.  '), { kind: 'publish', text: null, truncated: false });
  assert.deepEqual(parseCommand('Publish We are looking into slow logins.'), { kind: 'publish', text: 'We are looking into slow logins.', truncated: false });
  assert.deepEqual(parseCommand('update The database is back, the queue is draining.'), { kind: 'update', status: 'identified', text: 'The database is back, the queue is draining.', truncated: false });
  assert.deepEqual(parseCommand('UPDATE Monitoring  A fix is out. '), { kind: 'update', status: 'monitoring', text: 'A fix is out.', truncated: false });
  assert.deepEqual(parseCommand('update investigating Still looking.'), { kind: 'update', status: 'investigating', text: 'Still looking.', truncated: false });
  assert.deepEqual(parseCommand('update'), { kind: 'update', status: 'identified', text: null, truncated: false });
  assert.deepEqual(parseCommand('update monitoring'), { kind: 'update', status: 'monitoring', text: null, truncated: false });
  assert.deepEqual(parseCommand('resolve'), { kind: 'resolve', text: null, truncated: false });
  assert.deepEqual(parseCommand('resolve!'), { kind: 'resolve', text: null, truncated: false });
  assert.deepEqual(parseCommand('Resolve A bad deploy was rolled back.'), { kind: 'resolve', text: 'A bad deploy was rolled back.', truncated: false });
  // The word has to stand alone: these are not publishing commands.
  for (const s of ['published', 'publishing now', 'updates follow', 'update: on it', 'resolved', 'resolve: done', 'republish', 'please publish', 'publish-now', 'update,x']) {
    assert.equal(parseCommand(s), null, s);
  }
});

test('only the command line is published: nothing from later lines, and quoted text is never a command', () => {
  assert.deepEqual(parseCommand('\n\n publish Logins are slow.\nMy mobile is 555 0100, call me.\n> ack'), { kind: 'publish', text: 'Logins are slow.', truncated: false });
  assert.deepEqual(parseCommand('resolve\n\nOn Fri, 27 Nov 2026 pinger wrote:\n> publish something'), { kind: 'resolve', text: null, truncated: false });
  assert.equal(parseCommand('> publish Everything is on fire'), null);
  assert.equal(parseCommand('thanks\npublish now'), null);
  assert.equal(parseCommand('On Fri, 27 Nov 2026 pinger wrote:\n> update monitoring x'), null);
  // A lone carriage return, a form feed or a Unicode line separator ends the line too.
  for (const sep of ['\r', '\f', '\v', '\u2028', '\u2029', '\u0085']) {
    assert.deepEqual(parseCommand(`publish First part.${sep}zq second part`), { kind: 'publish', text: 'First part.', truncated: false }, JSON.stringify(sep));
  }
});

test('published text is trimmed, stripped of control characters and capped at 500 characters', () => {
  assert.equal(MAX_POST_TEXT, 500);
  assert.deepEqual(cleanText('  two   spaces\tand a tab  ', 500), { text: 'two spaces and a tab', truncated: false });
  assert.deepEqual(cleanText('a\u0000b\u0007c\u001b[31md\u007fe\u009bf', 500), { text: 'abc[31mdef', truncated: false });
  assert.deepEqual(cleanText('safe\u202eevil\u2066x\u2069\ufeff', 500), { text: 'safeevilx', truncated: false }, 'direction overrides are removed');
  assert.deepEqual(cleanText('x'.repeat(500), 500), { text: 'x'.repeat(500), truncated: false });
  assert.deepEqual(cleanText('x'.repeat(501), 500), { text: 'x'.repeat(500), truncated: true });
  const emoji = cleanText('\u{1f600}'.repeat(600), 500);
  assert.equal([...emoji.text].length, 500, 'counted in characters, never cutting one in half');
  assert.equal(emoji.text.isWellFormed(), true);
  assert.deepEqual(cleanText(' \u0000 \t ', 500), { text: '', truncated: false });

  const long = parseCommand(`publish ${'y'.repeat(700)}`);
  assert.deepEqual(long, { kind: 'publish', text: 'y'.repeat(500), truncated: true });
  assert.deepEqual(parseCommand('publish \u0000\u0007'), { kind: 'publish', text: null, truncated: false }, 'text that is nothing but control characters is no text');
  assert.deepEqual(parseCommand('update <b>bold</b> & "quoted"'), { kind: 'update', status: 'identified', text: '<b>bold</b> & "quoted"', truncated: false }, 'markup is kept as written and escaped where it is shown');
});

test('the existing commands parse exactly as before', () => {
  assert.deepEqual(parseCommand('ack'), { kind: 'ack' });
  assert.deepEqual(parseCommand('mute 2h'), { kind: 'mute', ms: 2 * HOUR, label: '2 hours' });
  assert.deepEqual(parseCommand('unmute'), { kind: 'unmute' });
  assert.deepEqual(parseCommand('status'), { kind: 'status' });
  assert.equal(parseCommand('ack\rpublish x'), null, 'a lone carriage return does not make a first line of ack');
  assert.equal(parseCommand('status please'), null);
});

test('default sentences use the public names only', () => {
  assert.equal(nameList(['API']), 'API');
  assert.equal(nameList(['API', 'Website']), 'API and Website');
  assert.equal(nameList(['API', 'Website', 'Search']), 'API, Website and Search');
  assert.equal(defaultText('investigating', ['API']), 'We are investigating an issue with API.');
  assert.equal(defaultText('resolved', ['API']), 'This incident is resolved.');
  assert.equal(defaultTitle('outage', ['API']), 'Outage affecting API');
  assert.equal(defaultTitle('degraded', ['API', 'Website']), 'Degraded performance affecting API and Website');
});

// ---- publishing by reply ----------------------------------------------------------

test('publish creates a post for the incident, and the confirmation quotes what was posted', async () => {
  const { h, inc, threadId } = await down();
  try {
    assert.deepEqual(page(h).incidents, [], 'nothing is public before the owner says so');
    const r = await say(h, threadId, 'publish');
    assert.equal(r.applied, 1);
    const post = h.store.openPostForIncident(inc.id)!;
    assert.match(post.publicId, /^[0-9a-f]{12}$/);
    assert.notEqual(post.publicId, inc.ref);
    assert.ok(!post.publicId.includes(inc.ref));
    assert.equal(post.impact, 'outage');
    assert.equal(post.title, 'Outage affecting API');
    assert.deepEqual(post.components, [{ checkId: 'api', name: 'API' }]);
    assert.equal(post.updates.length, 1);
    assert.equal(post.updates[0]!.status, 'investigating');
    assert.equal(post.updates[0]!.text, 'We are investigating an issue with API.');
    assert.match(post.updates[0]!.id, /^[0-9a-f]{16}$/);
    // The confirmation says where, and quotes the post.
    assert.match(r.answer!, /Posted to the public status page/);
    assert.ok(r.answer!.includes('Outage affecting API'));
    assert.ok(r.answer!.includes('We are investigating an issue with API.'));
    assert.ok(r.answer!.includes(post.publicId));
    assert.equal(h.fake.queued().at(-1)!.threadId, threadId);
    assert.doesNotMatch(r.answer!, /API health.*investigating/, 'the default sentence uses the public name');
    // And it is on the page.
    const s = page(h);
    assert.equal(s.incidents.length, 1);
    assert.equal(s.incidents[0]!.id, post.publicId);
    assert.equal(s.incidents[0]!.resolvedAt, null);
    assert.deepEqual(s.incidents[0]!.components, ['API']);
  } finally { await h.cleanup(); }
});

test('publish with text, then update, update monitoring and resolve', async () => {
  const { h, inc, threadId } = await down();
  try {
    let r = await say(h, threadId, 'publish Logins fail for some customers.\nprivate second line');
    assert.ok(r.answer!.includes('Logins fail for some customers.'));
    assert.ok(!r.answer!.includes('private second line'));
    h.clock.advance(5 * MIN);
    r = await say(h, threadId, 'update A bad deploy. We are rolling back.');
    assert.equal(r.applied, 1);
    assert.match(r.answer!, /identified/);
    assert.ok(r.answer!.includes('A bad deploy. We are rolling back.'));
    h.clock.advance(5 * MIN);
    r = await say(h, threadId, 'update monitoring The rollback is out.');
    assert.match(r.answer!, /monitoring/);
    h.clock.advance(5 * MIN);
    r = await say(h, threadId, 'update investigating It came back.');
    h.clock.advance(5 * MIN);
    r = await say(h, threadId, 'resolve');
    assert.equal(r.applied, 1);
    assert.ok(r.answer!.includes('This incident is resolved.'));
    assert.match(r.answer!, /closed/);

    assert.equal(h.store.openPostForIncident(inc.id), null);
    const s = page(h);
    assert.equal(s.incidents.length, 1);
    const post = s.incidents[0]!;
    assert.ok(post.resolvedAt);
    assert.deepEqual(post.updates.map((u) => [u.status, u.text]), [
      ['resolved', 'This incident is resolved.'],
      ['investigating', 'It came back.'],
      ['monitoring', 'The rollback is out.'],
      ['identified', 'A bad deploy. We are rolling back.'],
      ['investigating', 'Logins fail for some customers.'],
    ], 'newest first');
    assert.equal(new Set(post.updates.map((u) => u.id)).size, 5, 'every update has its own id');
    // The monitor's incident is still open: a post never closes it, and the check is still down.
    assert.equal(h.store.getIncident(inc.id)!.closedAt, null);
  } finally { await h.cleanup(); }
});

test('a slow incident is published as degraded', async () => {
  const { h, inc, threadId } = await down({}, 'api', [SLOW, SLOW, SLOW]);
  try {
    await say(h, threadId, 'publish');
    const post = h.store.openPostForIncident(inc.id)!;
    assert.equal(post.impact, 'degraded');
    assert.equal(post.title, 'Degraded performance affecting API');
  } finally { await h.cleanup(); }
});

test('a reply that is too long is cut to 500 characters and the confirmation says so', async () => {
  const { h, inc, threadId } = await down();
  try {
    const r = await say(h, threadId, `publish ${'word '.repeat(200)}`);
    const post = h.store.openPostForIncident(inc.id)!;
    assert.equal([...post.updates[0]!.text].length <= 500, true);
    assert.match(r.answer!, /cut to 500 characters/);
  } finally { await h.cleanup(); }
});

test('hostile text is stored as written and shown escaped, never as markup', async () => {
  const { h, threadId } = await down();
  try {
    const hostile = '<script>alert("x")</script> <a href="https://evil.test">click</a> [link](https://evil.test) \u0007\u001b[2J';
    await say(h, threadId, `publish ${hostile}`);
    const s = page(h);
    const text = s.incidents[0]!.updates[0]!.text;
    assert.equal(text, '<script>alert("x")</script> <a href="https://evil.test">click</a> [link](https://evil.test) [2J');
    const { renderPublicPage } = await import('../src/public.ts');
    const html = renderPublicPage(s);
    assert.doesNotMatch(html, /<script/i);
    assert.doesNotMatch(html, /<a [^>]*evil\.test/i, 'no link is made');
    assert.ok(html.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'));
    assert.ok(html.includes('[link](https://evil.test)'), 'markdown is shown as typed');
  } finally { await h.cleanup(); }
});

test('nothing is posted without a public section or for a check that is not public, and the reply says why', async () => {
  // No public section at all.
  const a = await harness({ defaults: { remindEveryMinutes: 60 } });
  try {
    await a.feed([FAIL, FAIL, FAIL]);
    const inc = a.store.getIncident(a.store.getOpenIncident('api')!.id)!;
    const r = await say(a, inc.threadId!, 'publish');
    assert.match(r.answer!, /Nothing was posted/);
    assert.match(r.answer!, /no public status page/);
    assert.equal(a.store.openPosts().length, 0);
  } finally { await a.cleanup(); }
  // A public section, but this check has no public block.
  const b = await down({}, 'cron');
  try {
    for (const cmd of ['publish', 'update some text', 'resolve']) {
      const r = await say(b.h, b.threadId, cmd);
      assert.match(r.answer!, /Nothing was posted/, cmd);
      assert.match(r.answer!, /Cron job is not on the public status page/, cmd);
    }
    assert.equal(b.h.store.openPosts().length, 0);
    assert.deepEqual(page(b.h).incidents, []);
  } finally { await b.h.cleanup(); }
});

test('update and resolve need an open post, and an update needs text', async () => {
  const { h, inc, threadId } = await down();
  try {
    for (const cmd of ['update We found it.', 'resolve', 'resolve All good.']) {
      const r = await say(h, threadId, cmd);
      assert.match(r.answer!, /Nothing was posted/, cmd);
      assert.match(r.answer!, /no open post/, cmd);
    }
    assert.equal(h.store.openPosts().length, 0);
    await say(h, threadId, 'publish');
    for (const cmd of ['update', 'update monitoring']) {
      const r = await say(h, threadId, cmd);
      assert.match(r.answer!, /Nothing was posted/, cmd);
      assert.match(r.answer!, /needs text/, cmd);
    }
    assert.equal(h.store.openPostForIncident(inc.id)!.updates.length, 1);
    // After resolve, there is no open post again.
    await say(h, threadId, 'resolve');
    const r = await say(h, threadId, 'update One more thing.');
    assert.match(r.answer!, /no open post/);
    assert.equal(page(h).incidents[0]!.updates.length, 2);
  } finally { await h.cleanup(); }
});

test('a second publish on an incident with an open post is answered, not duplicated', async () => {
  const { h, inc, threadId } = await down();
  try {
    await say(h, threadId, 'publish First.');
    const first = h.store.openPostForIncident(inc.id)!;
    const r = await say(h, threadId, 'publish Second.');
    assert.match(r.answer!, /Nothing new was posted/);
    assert.ok(r.answer!.includes(first.publicId));
    assert.equal(h.store.openPosts().length, 1);
    assert.equal(h.store.openPostForIncident(inc.id)!.updates.length, 1);
    assert.equal(page(h).incidents.length, 1);
  } finally { await h.cleanup(); }
});

test('ack, mute, unmute and status keep working beside a post, and never touch it', async () => {
  const { h, inc, threadId } = await down();
  try {
    await say(h, threadId, 'publish');
    const before = JSON.stringify(h.store.openPostForIncident(inc.id));
    assert.match((await say(h, threadId, 'ack')).answer!, /Acknowledged/);
    assert.ok(h.store.getIncident(inc.id)!.ackedAt);
    assert.match((await say(h, threadId, 'status')).answer!, /Current state of every check/);
    assert.match((await say(h, threadId, 'mute 2h')).answer!, /Muted API health for 2 hours/);
    assert.match((await say(h, threadId, 'unmute')).answer!, /Unmuted API health/);
    assert.equal(JSON.stringify(h.store.openPostForIncident(inc.id)), before);
    // Garbage still gets no answer and posts nothing.
    const r = await say(h, threadId, 'thanks, looking\npublish this');
    assert.deepEqual(r, { applied: 0, answer: null });
  } finally { await h.cleanup(); }
});

// ---- trust -------------------------------------------------------------------------

// The third entry: the message is from the owner's address, in the right thread and unflagged, and
// only the proof of its sender is missing. That one case is answered, once per incident, privately
// (test/refused-reply.test.ts). Everything else is met with silence.
const REFUSED: Array<[string, Record<string, unknown>, boolean]> = [
  ['a stranger', { from: 'mallory@evil.test' }, false],
  ['a lookalike of the owner', { from: 'dev@example.com.evil.test' }, false],
  ['no authentication results at all', { noAuth: true }, true],
  ['authentication results with no DMARC verdict', { dmarc: null }, true],
  ['DMARC none', { dmarc: 'none' }, true],
  ['DMARC fail', { dmarc: 'fail' }, true],
  ['DMARC temperror', { dmarc: 'temperror' }, true],
  ['DMARC written PASS', { dmarc: 'PASS' }, true],
  ['a possible spoof flag', { flags: ['possible_spoofed_reply'], injectionRisk: 'none' }, false],
  ['a thread anomaly flag', { flags: ['thread_anomaly'], injectionRisk: 'none' }, false],
  ['a Reply-To mismatch flag', { flags: ['reply_to_domain_mismatch'], injectionRisk: 'none' }, false],
  ['a flag from the future', { flags: ['some_flag_from_the_future'], injectionRisk: 'none' }, false],
  ['high injection risk', { injectionRisk: 'high' }, false],
];

for (const [what, over, toldOnce] of REFUSED) {
  test(`a publishing command with ${what} posts nothing, leaves no public trace and ${toldOnce ? 'is answered once, privately, without its text' : 'answers nothing'}`, async () => {
    const { h, inc, threadId } = await down();
    try {
      const empty = JSON.stringify(page(h).incidents);
      const told: string[] = [];
      const refused = async (cmd: string) => {
        const r = await say(h, threadId, cmd, over);
        assert.equal(r.applied, 0, `${cmd} with ${what}`);
        if (r.answer !== null) told.push(r.answer);
      };
      for (const cmd of ['publish FORGED-TEXT', 'update FORGED-TEXT', 'resolve FORGED-TEXT']) await refused(cmd);
      assert.equal(h.store.openPosts().length, 0);
      assert.equal(JSON.stringify(page(h).incidents), empty);
      // With a real post open, a forged update or resolve changes nothing either.
      await say(h, threadId, 'publish Real words.');
      const before = JSON.stringify(page(h).incidents);
      for (const cmd of ['publish FORGED-TEXT', 'update FORGED-TEXT', 'update monitoring FORGED-TEXT', 'resolve FORGED-TEXT', 'resolve']) await refused(cmd);
      assert.equal(JSON.stringify(page(h).incidents), before);
      assert.ok(!JSON.stringify(page(h)).includes('FORGED-TEXT'));
      assert.equal(h.store.openPostForIncident(inc.id)!.updates.length, 1);
      // Eight refused commands. At most one of them was answered, and only in the one case above.
      assert.equal(told.length, toldOnce ? 1 : 0, `${told.length} answers with ${what}`);
      for (const answer of told) {
        assert.match(answer, /could not be verified as coming from you, so nothing was posted and nothing was changed\./);
        assert.ok(!answer.includes('FORGED-TEXT'));
      }
      assert.ok(!JSON.stringify(h.fake.sends).includes('FORGED-TEXT'), 'the refused text is in no email at all');
    } finally { await h.cleanup(); }
  });
}

test('the stricter rule is only for publishing: ack without a DMARC verdict still works, as before', async () => {
  for (const over of [{ noAuth: true }, { dmarc: null }, { dmarc: 'none' }]) {
    const { h, inc, threadId } = await down();
    try {
      const r = await say(h, threadId, 'ack', over);
      assert.equal(r.applied, 1, JSON.stringify(over));
      assert.ok(h.store.getIncident(inc.id)!.ackedAt);
    } finally { await h.cleanup(); }
  }
});

test('a publishing command with a DMARC pass and the low injection risk flag is accepted', async () => {
  const { h, inc, threadId } = await down();
  try {
    const r = await say(h, threadId, 'publish\n\nOn Sat, 28 Nov 2026, molted-pinger wrote:\n> Reply to this email with one command on the first line.', { injectionRisk: 'low', dmarc: 'pass' });
    assert.equal(r.applied, 1);
    assert.ok(h.store.openPostForIncident(inc.id));
  } finally { await h.cleanup(); }
});

test('a spoofed publish lands in another thread and is never read', async () => {
  const { h, threadId } = await down();
  try {
    h.fake.addSpoofedReply(threadId, { from: OWNER, text: 'publish FORGED-TEXT' });
    assert.equal(await h.poller.poll(), 0);
    assert.equal(h.store.openPosts().length, 0);
  } finally { await h.cleanup(); }
});

// ---- nothing is automatic ----------------------------------------------------------

test('a failing check publishes nothing by itself, and a recovery resolves nothing by itself', async () => {
  const { h, inc, threadId } = await down();
  try {
    h.clock.advance(2 * HOUR);
    h.monitor.enqueueReminders();
    await h.notifier.flush();
    assert.equal(h.store.openPosts().length, 0, 'an alert and a reminder went out, and nothing was posted');
    assert.deepEqual(page(h).incidents, []);

    await say(h, threadId, 'publish');
    const post = h.store.openPostForIncident(inc.id)!;
    h.clock.advance(11 * MIN);
    await h.feed([OK, OK]);
    assert.ok(h.store.getIncident(inc.id)!.closedAt, 'the monitor incident is closed');
    const still = h.store.getPost(post.publicId)!;
    assert.equal(still.resolvedAt, null, 'the post is still open');
    assert.equal(still.updates.length, 1);
    assert.equal(page(h).incidents[0]!.resolvedAt, null);

    // The recovery email says so in one sentence and names the command.
    const recovery = String(h.fake.queued().at(-1)!.payload.text);
    assert.match(recovery, /API health has recovered/);
    assert.match(recovery, /The post on the public status page is still open, and it stays open until you reply resolve here or run incident resolve [0-9a-f]{12}\./);
    assert.ok(recovery.includes(post.publicId));

    // Resolve in the old thread still works after the recovery.
    h.clock.advance(HOUR);
    const r = await say(h, threadId, 'resolve Fixed by a rollback.');
    assert.equal(r.applied, 1);
    assert.ok(h.store.getPost(post.publicId)!.resolvedAt);
  } finally { await h.cleanup(); }
});

test('a recovery with no open post says nothing about posts', async () => {
  const a = await down();
  try {
    a.h.clock.advance(11 * MIN);
    await a.h.feed([OK, OK]);
    assert.doesNotMatch(String(a.h.fake.queued().at(-1)!.payload.text), /public status page|resolve/);
  } finally { await a.h.cleanup(); }
  // Published and resolved before the recovery: nothing to remind about.
  const b = await down();
  try {
    await say(b.h, b.threadId, 'publish');
    await say(b.h, b.threadId, 'resolve');
    b.h.clock.advance(11 * MIN);
    await b.h.feed([OK, OK]);
    const recovery = String(b.h.fake.queued().at(-1)!.payload.text);
    assert.match(recovery, /has recovered/);
    assert.doesNotMatch(recovery, /public status page/);
  } finally { await b.h.cleanup(); }
});

test('a post outlives the monitor incident: its thread is still read for publishing commands after 24 hours, and for nothing else', async () => {
  const { h, inc, threadId } = await down();
  try {
    await say(h, threadId, 'publish');
    const post = h.store.openPostForIncident(inc.id)!;
    h.clock.advance(11 * MIN);
    await h.feed([OK, OK]);
    h.clock.advance(30 * HOUR);
    // The old commands stay off in a thread this old.
    assert.deepEqual(await say(h, threadId, 'mute 1d'), { applied: 0, answer: null });
    assert.equal(h.store.getState('api').mutedUntil, null);
    const r = await say(h, threadId, 'update monitoring Watching it for another day.');
    assert.equal(r.applied, 1);
    assert.equal((await say(h, threadId, 'resolve')).applied, 1);
    assert.ok(h.store.getPost(post.publicId)!.resolvedAt);
    // With the post closed and the incident long over, the thread is no longer read.
    h.clock.advance(MIN);
    assert.deepEqual(await say(h, threadId, 'publish Again.'), { applied: 0, answer: null });
    assert.equal(h.store.openPosts().length, 0);
  } finally { await h.cleanup(); }
});

// ---- idempotency -------------------------------------------------------------------

test('the same reply is never applied twice, and a restart does not repost', async () => {
  const { h, inc, threadId } = await down();
  try {
    await say(h, threadId, 'publish Once.');
    await say(h, threadId, 'update Also once.');
    const before = JSON.stringify(h.store.getPost(h.store.openPostForIncident(inc.id)!.publicId));
    const sent = h.fake.queued().length;
    for (let i = 0; i < 3; i++) {
      assert.equal(await h.poller.poll(), 0);
      await h.notifier.flush();
    }
    h.restart();
    assert.equal(await h.poller.poll(), 0);
    await h.notifier.flush();
    assert.equal(JSON.stringify(h.store.getPost(h.store.openPostForIncident(inc.id)!.publicId)), before);
    assert.equal(h.fake.queued().length, sent);
    assert.equal(h.store.openPosts().length, 1);
  } finally { await h.cleanup(); }
});

test('even with the processed list lost, a reply message cannot post twice', async () => {
  const { h, inc, threadId } = await down();
  try {
    await say(h, threadId, 'publish Once.');
    await say(h, threadId, 'update Also once.');
    await say(h, threadId, 'resolve');
    const publicId = h.store.getPost(page(h).incidents[0]!.id)!.publicId;
    const before = JSON.stringify(h.store.getPost(publicId));
    // Simulate losing the list of processed message ids.
    const db = new DatabaseSync(h.dbPath);
    db.exec('DELETE FROM processed_messages');
    db.close();
    await h.poller.poll();
    await h.notifier.flush();
    assert.equal(JSON.stringify(h.store.getPost(publicId)), before, 'no update was added twice');
    assert.equal(h.store.openPosts().length, 0, 'and the old publish did not open a second post');
    assert.equal(page(h).incidents.length, 1);
    assert.equal(h.store.openPostForIncident(inc.id), null);
  } finally { await h.cleanup(); }
});

// ---- storage -------------------------------------------------------------------------

test('every update has a stable id, and without subscribers it is stamped as announced the moment it is stored', async () => {
  const { h, threadId } = await down();
  try {
    await say(h, threadId, 'publish');
    await say(h, threadId, 'update More.');
    const db = new DatabaseSync(h.dbPath);
    const rows = db.prepare('SELECT update_id, at, announced_at FROM public_post_updates ORDER BY id').all() as Array<{ update_id: string; at: number; announced_at: number | null }>;
    db.close();
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.announced_at === r.at), 'no update waits for a notice on a page without subscribers');
    assert.deepEqual(h.store.unannouncedUpdates(), []);
    assert.equal(new Set(rows.map((r) => r.update_id)).size, 2);
    const ids = h.store.openPosts()[0]!.updates.map((u) => u.id);
    assert.deepEqual(rows.map((r) => r.update_id), ids);
    h.restart();
    assert.deepEqual(h.store.openPosts()[0]!.updates.map((u) => u.id), ids, 'ids do not change');
  } finally { await h.cleanup(); }
});
