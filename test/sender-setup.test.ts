// `setup` and `doctor` for the two senders: which mailbox sends the owner's alerts, which one
// sends subscriber mail, what setup may create, and what it must never touch.
// What the running monitor does with them is in senders.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeMolted, type FakeMailbox } from './fake-molted.ts';
import { tmpDir } from './helpers.ts';
import { runDoctor, runSetup } from './setup-run.ts';
import { parseConfig, type Config } from '../src/config.ts';
import { MoltedClient } from '../src/molted.ts';
import { ensureSubscriberSetup } from '../src/subscriber-setup.ts';
import { Store } from '../src/store.ts';

type StepLike = { id: string; status: string; owner: string; why: string; do?: string };

async function world(over: { mailbox?: string; subscribers?: Record<string, unknown> | null; title?: string } = {}) {
  const fake = new FakeMolted();
  await fake.start();
  const tmp = tmpDir();
  const dataDir = join(tmp.dir, 'data');
  const env: Record<string, string | undefined> = { MOLTED_BASE_URL: fake.baseUrl };
  const configPath = join(tmp.dir, 'pinger.config.json');
  let shape = { mailbox: over.mailbox, subscribers: over.subscribers === undefined ? { enabled: true } : over.subscribers, title: over.title ?? 'Acme status' };
  let config!: Config;
  const write = () => {
    const raw = {
      alertTo: 'dev@corp.io',
      ...(shape.mailbox ? { mailbox: shape.mailbox } : {}),
      public: { title: shape.title, ...(shape.subscribers ? { subscribers: shape.subscribers } : {}) },
      checks: [{ id: 'self', name: 'Fake Molted', url: `${fake.baseUrl}/nothing`, expect: { status: [401] }, public: { name: 'API' } }],
    };
    config = parseConfig(raw, env);
    writeFileSync(configPath, JSON.stringify(raw));
  };
  // The fake is listening by now. A config that does not load must not leave it open, or the
  // test file never ends.
  try {
    write();
  } catch (err) {
    await fake.close();
    tmp.cleanup();
    throw err;
  }
  const w = {
    fake, env, dataDir, configPath,
    config: () => config,
    reconfigure: (next: Partial<typeof shape>) => { shape = { ...shape, ...next }; write(); },
    /** A workspace that came with MOLTED_API_KEY: somebody else's, with whatever is in it. */
    brought: () => { env.MOLTED_API_KEY = fake.seedKey({ plan: 'free' }); },
    /** A workspace the pinger signed up, taken over by the developer. The next setup activates Free. */
    signedUp: async () => {
      const a = await runSetup({ email: 'dev@corp.io', env, dataDir });
      assert.equal(a.exitCode, 2);
      fake.completeTakeover();
    },
    setup: async () => {
      const r = await runSetup({ email: 'dev@corp.io', config, env, dataDir });
      return { ...r, step: (id: string) => r.report.steps.find((s) => s.id === id) as StepLike | undefined };
    },
    doctor: async () => {
      const r = await runDoctor({ env, dataDir, configPath });
      return { ...r, step: (id: string) => r.report.steps.find((s) => s.id === id) as StepLike | undefined };
    },
    /** What the pinger wrote to mailboxes, as `POST address` or `PATCH address field,field`. */
    mailboxWrites: () => fake.mailboxWrites.map((x) => (x.method === 'POST' ? `POST ${String(x.body.address)}` : `PATCH ${fake.mailboxes.find((m) => m.id === x.id)?.address} ${Object.keys(x.body).join(',')}`)),
    journeyStep: () => [...fake.journeys.values()][0]?.steps[0],
    /** Subscribe an address through the list, as the page would, and return the confirmation Molted sent. */
    confirmationFor: async (email: string) => {
      const list = [...fake.lists.values()][0]!;
      const key = env.MOLTED_API_KEY ?? [...fake.keys][0]!;
      await new MoltedClient({ baseUrl: fake.baseUrl, apiKey: key }).subscribe(list.id, email);
      return fake.confirmations.find((c) => c.to === email) ?? null;
    },
    cleanup: async () => { await fake.close(); tmp.cleanup(); },
  };
  return w;
}

const snapshot = (boxes: FakeMailbox[]) => boxes.map((m) => `${m.address}|${m.displayName}|${m.status}|${m.chosenDefault}`);

test('a workspace the pinger signed up gets a mailbox named after the page for subscriber mail, once', async () => {
  const w = await world();
  try {
    await w.signedUp();
    const a = await w.setup();
    assert.equal(a.exitCode, 0, JSON.stringify(a.report.steps, null, 1));
    const made = w.fake.mailboxByAddress('acme-status@agent.molted.email');
    assert.ok(made, 'the local part comes from the page title');
    assert.equal(made.displayName, 'Acme status');
    assert.equal(made.status, 'active');
    assert.deepEqual(w.mailboxWrites(), ['PATCH pinger@agent.molted.email displayName', 'POST acme-status@agent.molted.email'], 'the one-time rename of the first mailbox, and one create');
    assert.equal(w.fake.mailboxDisplayName, 'molted-pinger', 'the alert mailbox keeps the name it always got');
    assert.equal(w.fake.defaultMailbox()!.id, w.fake.mailboxId, 'the default of the workspace is not changed');
    assert.equal(a.step('alert_sender')!.status, 'done');
    assert.match(a.step('alert_sender')!.why, /pinger@agent\.molted\.email/);
    const sub = a.step('subscriber_sender')!;
    assert.equal(sub.status, 'done');
    assert.match(sub.why, /Created the mailbox acme-status@agent\.molted\.email/);
    assert.match(sub.why, /"Acme status"/);

    // The confirmation is sent by a journey, and its step names the same mailbox.
    assert.equal(w.journeyStep()!.config.mailboxId, made.id);
    const mail = await w.confirmationFor('reader@example.org');
    assert.ok(mail);
    assert.equal(mail.fromEmail, 'acme-status@agent.molted.email');
    assert.equal(mail.fromName, 'Acme status');

    // The test alert came from the alert mailbox.
    const alert = w.fake.queued().find((s) => s.templateId === '_pinger-test')!;
    assert.equal(alert.mailboxId, w.fake.mailboxId);

    // Again, and again after the database is lost: no second mailbox, and no write at all.
    const before = w.fake.requests.filter((r) => r.method !== 'GET' && !r.path.includes('request-send')).length;
    const b = await w.setup();
    assert.equal(b.exitCode, 0);
    assert.match(b.step('subscriber_sender')!.why, /Nothing had to be created/);
    assert.equal(w.fake.requests.filter((r) => r.method !== 'GET' && !r.path.includes('request-send')).length, before, 'a second run writes nothing to Molted');
    rmSync(join(w.dataDir, 'pinger.db'));
    const c = await w.setup();
    assert.equal(c.exitCode, 0);
    assert.equal(w.fake.mailboxes.length, 2, 'the mailbox is found by its address');
    assert.equal(w.fake.mailboxWrites.filter((x) => x.method === 'POST').length, 1);
  } finally { await w.cleanup(); }
});

test('the address made from the title is taken by someone else: setup takes one with a suffix of its own, the same on every run', async () => {
  const w = await world();
  try {
    w.fake.takenElsewhere.add('acme-status@agent.molted.email');
    await w.signedUp();
    const a = await w.setup();
    assert.equal(a.exitCode, 0, JSON.stringify(a.report.steps, null, 1));
    const made = w.fake.mailboxes[1]!;
    assert.match(made.address, /^acme-status-[0-9a-f]{6}@agent\.molted\.email$/);
    assert.equal(made.displayName, 'Acme status');
    await w.setup();
    rmSync(join(w.dataDir, 'pinger.db'));
    await w.setup();
    assert.equal(w.fake.mailboxes.length, 2);
  } finally { await w.cleanup(); }
});

test('a workspace that came with MOLTED_API_KEY is never renamed, never re-defaulted, and gets no mailbox the config does not name', async () => {
  const w = await world();
  try {
    w.brought();
    w.fake.mailboxDisplayName = 'Acme Ops';
    w.fake.seedMailbox({ address: 'sales@agent.molted.email', displayName: 'Dana at Acme', chosenDefault: true });
    w.fake.seedMailbox({ address: 'acme-status@agent.molted.email', displayName: 'Somebody else entirely' });
    const before = snapshot(w.fake.mailboxes);

    const a = await w.setup();
    assert.equal(a.exitCode, 0, JSON.stringify(a.report.steps, null, 1));
    assert.deepEqual(w.mailboxWrites(), [], 'no create and no change of any mailbox');
    assert.deepEqual(snapshot(w.fake.mailboxes), before);
    // The alerts and the subscriber mail share the workspace default, as before, and setup says so.
    assert.match(a.step('alert_sender')!.why, /sales@agent\.molted\.email/);
    const shared = a.step('subscriber_sender')!;
    assert.equal(shared.status, 'warning');
    assert.match(shared.why, /share/);
    assert.match(shared.do!, /public\.subscribers\.mailbox/);
    // The journey step names no mailbox, so the confirmation follows the default like everything else.
    assert.equal(w.journeyStep()!.config.mailboxId, undefined);
    const d = await w.doctor();
    assert.equal(d.step('subscriber_sender')!.status, 'warning');
    assert.match(d.step('subscriber_sender')!.why, /share/);
    assert.match(d.step('subscriber_sender')!.do!, /public\.subscribers\.mailbox/);

    // Naming mailboxes that exist, with names of their own: used as they are.
    w.reconfigure({ mailbox: 'pinger@agent.molted.email', subscribers: { enabled: true, mailbox: 'acme-status@agent.molted.email' } });
    const b = await w.setup();
    assert.equal(b.exitCode, 0, JSON.stringify(b.report.steps, null, 1));
    assert.deepEqual(w.mailboxWrites(), [], 'an existing mailbox is not renamed to the page title');
    assert.deepEqual(snapshot(w.fake.mailboxes), before);
    assert.match(b.step('subscriber_sender')!.why, /"Somebody else entirely"/, 'the report shows the name it really sends as');
    assert.equal(w.journeyStep()!.config.mailboxId, w.fake.mailboxByAddress('acme-status@agent.molted.email')!.id);
  } finally { await w.cleanup(); }
});

test('a mailbox the config names and Molted does not have is created once, on any workspace, and nothing else is touched', async () => {
  const w = await world({ mailbox: 'acme-ops@agent.molted.email', subscribers: { enabled: true, mailbox: 'acme-status@agent.molted.email' } });
  try {
    w.brought();
    w.fake.mailboxDisplayName = 'Acme Ops';
    const a = await w.setup();
    assert.equal(a.exitCode, 0, JSON.stringify(a.report.steps, null, 1));
    assert.deepEqual(w.mailboxWrites(), ['POST acme-ops@agent.molted.email', 'POST acme-status@agent.molted.email']);
    assert.equal(w.fake.mailboxByAddress('acme-ops@agent.molted.email')!.displayName, 'molted-pinger');
    assert.equal(w.fake.mailboxByAddress('acme-status@agent.molted.email')!.displayName, 'Acme status');
    assert.equal(w.fake.mailboxDisplayName, 'Acme Ops');
    assert.equal(w.fake.defaultMailbox()!.id, w.fake.mailboxId);
    assert.match(a.step('alert_sender')!.why, /Created the mailbox acme-ops@agent\.molted\.email/);
    assert.equal(w.fake.queued().find((s) => s.templateId === '_pinger-test')!.fromEmail, 'acme-ops@agent.molted.email');
    const b = await w.setup();
    assert.equal(b.exitCode, 0);
    assert.equal(w.fake.mailboxWrites.length, 2, 'the second run creates nothing');
    // The page gets a new title: the mailbox setup made follows it. One it did not make would not.
    w.reconfigure({ title: 'Acme uptime' });
    await w.setup();
    assert.equal(w.fake.mailboxByAddress('acme-status@agent.molted.email')!.displayName, 'Acme uptime');
    assert.deepEqual(w.mailboxWrites().slice(2), ['PATCH acme-status@agent.molted.email displayName']);
  } finally { await w.cleanup(); }
});

for (const [what, plant, words] of [
  ['the workspace has not added', (_: FakeMolted) => {}, /has not added|not added/],
  ['Molted has not verified', (f: FakeMolted) => { f.seedDomain('updates.example.com', 'pending'); }, /not verified/],
] as const) {
  test(`the named address is on a domain ${what}: setup creates nothing, says whose move it is, and does not fall back`, async () => {
    const w = await world({ subscribers: { enabled: true, mailbox: 'status@updates.example.com' } });
    try {
      w.brought();
      plant(w.fake);
      const a = await w.setup();
      assert.notEqual(a.exitCode, 0);
      assert.deepEqual(w.mailboxWrites(), [], 'no mailbox that could never send');
      const s = a.step('subscriber_sender')!;
      assert.equal(s.status, 'blocked');
      assert.equal(s.owner, 'human');
      assert.match(s.why, /updates\.example\.com/);
      assert.match(s.why, words);
      assert.match(s.do!, /DNS/);
      assert.match(s.do!, /Molted/);
      // No list, no journey: nobody can subscribe to mail that would come from the wrong sender.
      assert.equal(a.step('subscribers'), undefined);
      assert.equal(w.fake.lists.size, 0);
      // The alerts are a different sender and still work.
      assert.equal(a.step('alert_sender')!.status, 'done');
      assert.equal(a.step('test_alert')!.status, 'done');

      // The developer finishes the DNS part in Molted. Setup then creates the mailbox.
      w.fake.domains.length = 0;
      w.fake.seedDomain('updates.example.com', 'verified');
      const b = await w.setup();
      assert.equal(b.exitCode, 0, JSON.stringify(b.report.steps, null, 1));
      assert.deepEqual(w.mailboxWrites(), ['POST status@updates.example.com']);
      assert.equal(w.fake.mailboxByAddress('status@updates.example.com')!.status, 'active');
    } finally { await w.cleanup(); }
  });
}

test('the alert address is on a domain that is not verified: no test alert leaves from another mailbox', async () => {
  const w = await world({ mailbox: 'ops@updates.example.com', subscribers: null });
  try {
    w.brought();
    w.fake.seedDomain('updates.example.com', 'pending');
    const a = await w.setup();
    assert.equal(a.exitCode, 2);
    assert.equal(a.step('alert_sender')!.status, 'blocked');
    assert.equal(a.step('test_alert'), undefined);
    assert.equal(w.fake.sends.length, 0);
    assert.deepEqual(w.mailboxWrites(), []);
  } finally { await w.cleanup(); }
});

test('the plan allows no more mailboxes: setup says so and whose move it is', async () => {
  const w = await world();
  try {
    await w.signedUp();
    w.fake.mailboxLimit = 1;
    const a = await w.setup();
    assert.notEqual(a.exitCode, 0);
    const s = a.step('subscriber_sender')!;
    assert.equal(s.status, 'blocked');
    assert.equal(s.owner, 'human');
    assert.match(s.why, /Mailbox limit reached \(1\)/, "Molted's own sentence is passed on");
    assert.match(s.do!, /plan/);
    assert.match(s.do!, /public\.subscribers\.mailbox/);
    assert.equal(w.fake.mailboxes.length, 1);
    assert.equal(a.step('subscribers'), undefined);
  } finally { await w.cleanup(); }
});

test('a key that may not create mailboxes: the step says which scope is missing', async () => {
  const w = await world({ subscribers: { enabled: true, mailbox: 'acme-status@agent.molted.email' } });
  try {
    w.brought();
    w.fake.mailboxWritesDenied = true;
    const a = await w.setup();
    assert.equal(a.exitCode, 1);
    assert.equal(a.step('subscriber_sender')!.status, 'error');
    assert.match(a.step('subscriber_sender')!.do!, /admin/);
    assert.equal(w.fake.mailboxes.length, 1);
  } finally { await w.cleanup(); }
});

test('Molted refuses the sender name on its shared domain: setup says so, names the word it can name, and never reports it as done', async () => {
  const w = await world({ title: 'Acme Support' });
  try {
    await w.signedUp();
    const a = await w.setup();
    assert.equal(a.exitCode, 1);
    const s = a.step('subscriber_sender')!;
    assert.equal(s.status, 'error');
    assert.match(s.why, /"Acme Support"/);
    assert.match(s.why, /"support"/, 'the word from the list in the reference');
    assert.match(s.why, /sends as "acme-support"/, 'what the mailbox is called instead');
    assert.match(s.do!, /public\.subscribers\.senderName/);
    assert.match(s.do!, /own domain/);
    const made = w.fake.mailboxByAddress('acme-support@agent.molted.email')!;
    assert.equal(made.displayName, 'acme-support');

    // The same on every run, with no second mailbox.
    const b = await w.setup();
    assert.equal(b.exitCode, 1);
    assert.equal(b.step('subscriber_sender')!.status, 'error');
    assert.equal(w.fake.mailboxes.length, 2);
    const d = await w.doctor();
    assert.equal(d.step('subscriber_sender')!.status, 'error');
    assert.match(d.step('subscriber_sender')!.why, /"Acme Support"/);

    // A name Molted takes.
    w.reconfigure({ subscribers: { enabled: true, senderName: 'Acme status page' } });
    const c = await w.setup();
    assert.equal(c.exitCode, 0, JSON.stringify(c.report.steps, null, 1));
    assert.equal(made.displayName, 'Acme status page');
    assert.equal((await w.doctor()).step('subscriber_sender')!.status, 'done');
  } finally { await w.cleanup(); }
});

test('a refused name that holds none of the words the reference names: setup does not guess one', async () => {
  const w = await world({ subscribers: { enabled: true, senderName: 'acme.example.com status' } });
  try {
    await w.signedUp();
    const a = await w.setup();
    assert.equal(a.exitCode, 1);
    assert.match(a.step('subscriber_sender')!.why, /does not say which/);
  } finally { await w.cleanup(); }
});

for (const status of ['provisioning', 'paused'] as const) {
  test(`the named mailbox exists and is ${status}: setup reports that it cannot send and changes nothing`, async () => {
    const w = await world({ mailbox: 'ops@updates.example.com', subscribers: null });
    try {
      w.brought();
      w.fake.seedDomain('updates.example.com', status === 'paused' ? 'verified' : 'pending');
      w.fake.seedMailbox({ address: 'ops@updates.example.com', status });
      const a = await w.setup();
      assert.equal(a.exitCode, 2);
      const s = a.step('alert_sender')!;
      assert.equal(s.status, 'blocked');
      assert.equal(s.owner, 'human');
      assert.match(s.why, new RegExp(`ops@updates\\.example\\.com.*${status}`));
      assert.deepEqual(w.mailboxWrites(), [], 'no activation and no resume by the pinger');
      assert.equal(w.fake.sends.length, 0);
    } finally { await w.cleanup(); }
  });
}

test('doctor shows both senders, and "could not ask Molted" never reads like "Molted says it cannot send"', async () => {
  const w = await world({ mailbox: 'ops@updates.example.com', subscribers: { enabled: true, mailbox: 'acme-status@agent.molted.email' } });
  try {
    w.brought();
    w.fake.seedDomain('updates.example.com');
    assert.equal((await w.setup()).exitCode, 0);

    const good = await w.doctor();
    const alert = good.step('alert_sender')!;
    assert.equal(alert.status, 'done');
    assert.match(alert.why, /ops@updates\.example\.com/);
    assert.match(alert.why, /"molted-pinger"/);
    assert.match(alert.why, /active/);
    assert.match(alert.why, /updates\.example\.com is verified/);
    const sub = good.step('subscriber_sender')!;
    assert.equal(sub.status, 'done');
    assert.match(sub.why, /acme-status@agent\.molted\.email/);
    assert.match(sub.why, /"Acme status"/);
    assert.match(sub.why, /shared domain/);
    assert.equal(w.fake.requests.filter((r) => r.method !== 'GET' && !r.path.includes('request-send')).length, 2 + 5, 'doctor wrote nothing: two mailboxes and the five subscriber writes are all setup made');

    // Molted cannot be asked.
    w.fake.failMailboxList = 1;
    const blind = await w.doctor();
    const notAsked = blind.step('alert_sender')!;
    assert.equal(notAsked.status, 'error');
    assert.match(notAsked.why, /could not be asked/);
    assert.doesNotMatch(notAsked.why, /cannot send/);
    assert.match(blind.step('subscriber_sender')!.why, /could not be asked/);
    assert.match(blind.report.notChecked.join(' '), /mailbox/);

    // Molted says no: the domain lost its verification.
    w.fake.domains[0]!.status = 'failed';
    const lapsed = await w.doctor();
    const refused = lapsed.step('alert_sender')!;
    assert.equal(refused.status, 'blocked');
    assert.equal(refused.owner, 'human');
    assert.match(refused.why, /Molted says .*cannot send/);
    assert.match(refused.why, /updates\.example\.com/);
    assert.doesNotMatch(refused.why, /could not be asked/);
    assert.notEqual(refused.why, notAsked.why);
    assert.equal(lapsed.step('subscriber_sender')!.status, 'done', 'the other sender is judged on its own');

    // The mailbox itself is paused.
    w.fake.domains[0]!.status = 'verified';
    w.fake.mailboxByAddress('acme-status@agent.molted.email')!.status = 'paused';
    const paused = await w.doctor();
    assert.match(paused.step('subscriber_sender')!.why, /Molted says .*cannot send/);
    assert.match(paused.step('subscriber_sender')!.why, /paused/);
    assert.equal(paused.step('alert_sender')!.status, 'done');

    // The domain list cannot be read: that is "could not ask" as well, for the mailbox on a custom domain only.
    w.fake.mailboxByAddress('acme-status@agent.molted.email')!.status = 'active';
    w.fake.failDomainList = 1;
    const half = await w.doctor();
    assert.match(half.step('alert_sender')!.why, /could not be asked/);
    assert.equal(half.step('subscriber_sender')!.status, 'done');

    // The mailbox is gone.
    w.fake.mailboxByAddress('ops@updates.example.com')!.deleted = true;
    const gone = await w.doctor();
    assert.equal(gone.step('alert_sender')!.status, 'error');
    assert.match(gone.step('alert_sender')!.why, /no mailbox|does not exist/);
  } finally { await w.cleanup(); }
});

test('the owner verifies a domain and switches both addresses: setup creates the two, the confirmation moves with them, and a later run changes nothing', async () => {
  const w = await world();
  try {
    w.brought();
    assert.equal((await w.setup()).exitCode, 0);
    assert.equal(w.journeyStep()!.config.mailboxId, undefined);
    const first = await w.confirmationFor('early@example.org');
    assert.equal(first!.fromEmail, 'pinger@agent.molted.email');

    w.fake.seedDomain('updates.example.com');
    w.reconfigure({ mailbox: 'ops@updates.example.com', subscribers: { enabled: true, mailbox: 'status@updates.example.com' } });
    const a = await w.setup();
    assert.equal(a.exitCode, 0, JSON.stringify(a.report.steps, null, 1));
    assert.deepEqual(w.mailboxWrites(), ['POST ops@updates.example.com', 'POST status@updates.example.com']);
    const status = w.fake.mailboxByAddress('status@updates.example.com')!;
    assert.equal(w.journeyStep()!.config.mailboxId, status.id);
    assert.equal([...w.fake.journeys.values()][0]!.status, 'active', 'the journey is active again after its step was changed');
    assert.equal(w.fake.journeys.size, 1, 'the same journey, not a second one');
    assert.equal(w.fake.lists.size, 1, 'the same list, with its subscribers');
    assert.match(a.step('subscribers')!.why, /sender of the confirmation/);
    const later = await w.confirmationFor('late@example.org');
    assert.equal(later!.fromEmail, 'status@updates.example.com');
    assert.equal(later!.fromName, 'Acme status');
    // A new address gets a test alert of its own, from the new mailbox. The old one is not sent again.
    const tests = w.fake.queued().filter((s) => s.templateId === '_pinger-test');
    assert.deepEqual(tests.map((s) => s.fromEmail), ['pinger@agent.molted.email', 'ops@updates.example.com']);
    assert.equal(w.fake.defaultMailbox()!.id, w.fake.mailboxId, 'the default of the workspace is still the old mailbox');

    const writes = () => w.fake.requests.filter((r) => r.method !== 'GET' && !r.path.includes('request-send')).length;
    const before = writes();
    assert.equal((await w.setup()).exitCode, 0);
    assert.equal(writes(), before, 'a later run writes nothing to Molted');
    assert.equal(w.fake.queued().filter((s) => s.templateId === '_pinger-test').length, 2, 'and no third test alert');

    // And back: the field is removed again.
    w.reconfigure({ mailbox: undefined, subscribers: { enabled: true } });
    assert.equal((await w.setup()).exitCode, 0);
    assert.equal(w.journeyStep()!.config.mailboxId, undefined);
    assert.equal((await w.confirmationFor('back@example.org'))!.fromEmail, 'pinger@agent.molted.email');
  } finally { await w.cleanup(); }
});

test('an install from before the two senders, on a workspace the pinger signed up: it keeps working, doctor says what setup would do, and setup does it', async () => {
  const w = await world();
  try {
    await w.signedUp();
    // What the earlier version left behind: a Free plan, the list, the template and a journey whose step names no mailbox.
    w.reconfigure({ subscribers: null });
    assert.equal((await w.setup()).exitCode, 0);
    w.reconfigure({ subscribers: { enabled: true } });
    const store = new Store(join(w.dataDir, 'pinger.db'));
    try {
      const step = await ensureSubscriberSetup(new MoltedClient({ baseUrl: w.fake.baseUrl, apiKey: [...w.fake.keys][0]! }), w.config(), store, Date.now());
      assert.equal(step.status, 'done');
    } finally { store.close(); }
    assert.equal(w.fake.mailboxes.length, 1);
    assert.equal(w.journeyStep()!.config.mailboxId, undefined);

    const d = await w.doctor();
    assert.equal(d.step('alert_sender')!.status, 'done');
    assert.equal(d.step('subscriber_sender')!.status, 'warning', 'a warning, not an error: mail still goes out as it did');
    assert.match(d.step('subscriber_sender')!.why, /share/);
    assert.match(d.step('subscriber_sender')!.do!, /setup/);
    assert.equal(d.step('subscriber_journey')!.status, 'done');
    assert.equal((await w.confirmationFor('early@example.org'))!.fromEmail, 'pinger@agent.molted.email');

    const a = await w.setup();
    assert.equal(a.exitCode, 0, JSON.stringify(a.report.steps, null, 1));
    const made = w.fake.mailboxByAddress('acme-status@agent.molted.email')!;
    assert.equal(w.journeyStep()!.config.mailboxId, made.id);
    assert.equal(w.fake.lists.size, 1);
    assert.equal((await w.confirmationFor('late@example.org'))!.fromEmail, 'acme-status@agent.molted.email');
    assert.equal((await w.doctor()).step('subscriber_sender')!.status, 'done');
  } finally { await w.cleanup(); }
});

test('the mailbox setup made for subscribers is deleted in Molted: doctor says so and setup does not pick another one', async () => {
  const w = await world();
  try {
    await w.signedUp();
    assert.equal((await w.setup()).exitCode, 0);
    w.fake.mailboxByAddress('acme-status@agent.molted.email')!.deleted = true;
    const d = await w.doctor();
    assert.equal(d.step('subscriber_sender')!.status, 'error');
    assert.match(d.step('subscriber_sender')!.why, /acme-status@agent\.molted\.email/);
    // Molted keeps a deleted address for 14 days, so it cannot be made again yet.
    const a = await w.setup();
    assert.equal(a.exitCode, 1);
    assert.equal(a.step('subscriber_sender')!.status, 'error');
    assert.match(a.step('subscriber_sender')!.do!, /restore|public\.subscribers\.mailbox/i);
    assert.equal(w.fake.mailboxes.filter((m) => !m.deleted).length, 1);
  } finally { await w.cleanup(); }
});

test('a key that may send and may not read the mailbox list: setup and doctor still find the sender, and claim nothing they cannot see', async () => {
  const w = await world({ subscribers: null });
  try {
    w.brought();
    w.fake.mailboxListDenied = true;
    const a = await w.setup();
    assert.equal(a.exitCode, 0, JSON.stringify(a.report.steps, null, 1));
    assert.equal(a.step('alert_sender')!.status, 'done');
    assert.match(a.step('alert_sender')!.why, /pinger@agent\.molted\.email/);
    assert.doesNotMatch(a.step('alert_sender')!.why, /shared domain|is verified|with no sender name/);
    assert.equal(w.fake.queued().find((s) => s.templateId === '_pinger-test')!.mailboxId, w.fake.mailboxId);
    assert.equal((await w.doctor()).step('alert_sender')!.status, 'done');
    assert.deepEqual(w.mailboxWrites(), []);
  } finally { await w.cleanup(); }
});

test('the key moves to MOLTED_API_KEY on a workspace the pinger once signed up: the page keeps its mailbox, and a lost one is not made again', async () => {
  const w = await world();
  try {
    await w.signedUp();
    assert.equal((await w.setup()).exitCode, 0);
    const made = w.fake.mailboxByAddress('acme-status@agent.molted.email')!;
    // From here on the workspace counts as somebody's own.
    w.env.MOLTED_API_KEY = [...w.fake.keys][0]!;
    const writes = w.fake.mailboxWrites.length;
    const a = await w.setup();
    assert.equal(a.exitCode, 0, JSON.stringify(a.report.steps, null, 1));
    assert.equal(a.step('subscriber_sender')!.status, 'done');
    assert.match(a.step('subscriber_sender')!.why, /acme-status@agent\.molted\.email/);
    assert.equal(w.journeyStep()!.config.mailboxId, made.id, 'setup and the running monitor agree on the sender');
    assert.equal(w.fake.mailboxWrites.length, writes);

    made.deleted = true;
    w.fake.takenElsewhere.clear();
    const b = await w.setup();
    assert.equal(b.exitCode, 1);
    assert.equal(b.step('subscriber_sender')!.status, 'error');
    assert.match(b.step('subscriber_sender')!.do!, /public\.subscribers\.mailbox/);
    assert.equal(w.fake.mailboxWrites.length, writes, 'nothing is created on a workspace that came with a key');
    assert.equal(b.step('subscribers'), undefined);
  } finally { await w.cleanup(); }
});
