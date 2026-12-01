// `setup` creates what double opt-in needs in the owner's Molted workspace, and `doctor`
// checks that it is still there: the list, the template, the journey and its activation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeMolted } from './fake-molted.ts';
import { tmpDir } from './helpers.ts';
import { runDoctor, runSetup } from './setup-run.ts';
import { parseConfig, type Config } from '../src/config.ts';
import { Store } from '../src/store.ts';
import { subscriberSetup, type SubscriberSetup } from '../src/subscribers.ts';

type StepLike = { id: string; status: string; why: string; do?: string };

async function world(subs: Record<string, unknown> = { enabled: true }, title = 'Acme status') {
  const fake = new FakeMolted();
  await fake.start();
  const tmp = tmpDir();
  const dataDir = join(tmp.dir, 'data');
  const env: Record<string, string | undefined> = { MOLTED_BASE_URL: fake.baseUrl, MOLTED_API_KEY: fake.seedKey({ plan: 'free' }) };
  const raw = (t = title, s = subs) => ({
    alertTo: 'dev@example.com',
    public: { title: t, subscribers: s },
    checks: [{ id: 'self', name: 'Fake Molted', url: `${fake.baseUrl}/nothing`, expect: { status: [401] }, public: { name: 'API' } }],
  });
  const configPath = join(tmp.dir, 'pinger.config.json');
  let config: Config = parseConfig(raw(), env);
  writeFileSync(configPath, JSON.stringify(raw()));
  const w = {
    fake, env, dataDir, configPath,
    /** Change the page title or the subscriber block, as an owner editing the config would. */
    reconfigure: (t: string, s: Record<string, unknown> = subs) => {
      config = parseConfig(raw(t, s), env);
      writeFileSync(configPath, JSON.stringify(raw(t, s)));
    },
    setup: async () => {
      const r = await runSetup({ email: 'dev@example.com', config, env, dataDir });
      return { ...r, step: r.report.steps.find((s) => s.id === 'subscribers') as StepLike | undefined };
    },
    doctor: async () => {
      const r = await runDoctor({ env, dataDir, configPath });
      return { ...r, step: (id: string) => r.report.steps.find((s) => s.id === id) as StepLike | undefined };
    },
    stored: (): SubscriberSetup | null => {
      if (!existsSync(join(dataDir, 'pinger.db'))) return null;
      const store = new Store(join(dataDir, 'pinger.db'));
      try { return subscriberSetup(store); } finally { store.close(); }
    },
    writes: () => fake.requests.filter((r) => r.method !== 'GET' && /^\/v1\/(agent\/lists|templates|journeys)/.test(r.path)).map((r) => `${r.method} ${r.path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id')}`),
    cleanup: async () => { await fake.close(); tmp.cleanup(); },
  };
  return w;
}

test('setup creates the list, the template, the journey and its activation, and stores their ids', async () => {
  const w = await world();
  try {
    const a = await w.setup();
    assert.equal(a.exitCode, 0);
    assert.equal(a.step!.status, 'done');
    assert.match(a.step!.why, /The list "Acme status updates" requires double opt-in, and an active journey sends the confirmation email\. Created the list, the confirmation template, the journey, the journey step that sends the confirmation, the activation of the journey\./);
    assert.deepEqual(w.writes(), ['POST /v1/agent/lists', 'POST /v1/templates', 'POST /v1/journeys', 'POST /v1/journeys/:id/steps', 'PATCH /v1/journeys/:id']);

    const [list] = [...w.fake.lists.values()];
    assert.equal(list!.name, 'Acme status updates');
    assert.equal(list!.doubleOptIn, true, 'double opt-in, always');
    const [template] = [...w.fake.templates.values()];
    assert.equal(template!.type, 'transactional');
    assert.equal(template!.status, 'active');
    assert.ok(template!.currentVersionId, 'a published version');
    assert.equal(template!.versions[0]!.lintPassed, true, 'the confirm link is a declared variable');
    assert.match(template!.versions[0]!.htmlTemplate, /<a href="\{\{confirmationUrl\}\}">Confirm subscription<\/a>/);
    assert.match(template!.versions[0]!.subjectTemplate, /Acme status/);
    const [journey] = [...w.fake.journeys.values()];
    assert.equal(journey!.status, 'active');
    assert.equal(journey!.triggerEvent, 'list.subscribe.pending');
    assert.deepEqual(journey!.triggerConditions, { listId: list!.id }, 'for this list only');
    assert.equal(journey!.steps.length, 1);
    assert.equal(journey!.steps[0]!.stepType, 'send');
    assert.equal(journey!.steps[0]!.config.templateId, template!.slug);

    assert.deepEqual({ ...w.stored()!, at: 0 }, { listId: list!.id, listName: 'Acme status updates', templateId: template!.id, templateSlug: template!.slug, journeyId: journey!.id, at: 0 });
    assert.doesNotMatch(JSON.stringify(a.report), new RegExp(`${list!.id}|${template!.id}|${journey!.id}`), 'the report names the list, not ids');
  } finally { await w.cleanup(); }
});

test('setup is idempotent: run it as often as you like and nothing is created twice', async () => {
  const w = await world();
  try {
    await w.setup();
    const before = w.writes().length;
    const stored = w.stored();
    for (let i = 0; i < 3; i++) {
      const again = await w.setup();
      assert.equal(again.step!.status, 'done');
      assert.match(again.step!.why, /Nothing had to be created\./);
    }
    assert.equal(w.writes().length, before, 'not one write to Molted');
    assert.deepEqual(w.stored(), stored);
    assert.deepEqual([w.fake.lists.size, w.fake.templates.size, w.fake.journeys.size], [1, 1, 1]);
  } finally { await w.cleanup(); }
});

test('setup with a lost database finds what it made before, by name, and adopts it', async () => {
  const w = await world();
  try {
    await w.setup();
    const stored = w.stored()!;
    const store = new Store(join(w.dataDir, 'pinger.db'));
    store.setMeta('subscribers', null);
    store.close();
    const before = w.writes().length;
    const again = await w.setup();
    assert.equal(again.step!.status, 'done');
    assert.equal(w.writes().length, before);
    assert.deepEqual({ ...w.stored()!, at: 0 }, { ...stored, at: 0 });
  } finally { await w.cleanup(); }
});

test('setup repairs each of the four when it is missing or switched off', async () => {
  const w = await world();
  try {
    await w.setup();
    const first = w.stored()!;
    const journey = () => w.fake.journeys.get(w.stored()!.journeyId)!;

    // The journey was paused. Nobody can confirm until it is active again.
    journey().status = 'paused';
    let r = await w.setup();
    assert.match(r.step!.why, /Created the activation of the journey\./);
    assert.equal(journey().status, 'active');

    // Its step was deleted while it stayed active. Molted refuses a new step on an active journey.
    journey().steps = [];
    r = await w.setup();
    assert.match(r.step!.why, /Created the journey step that sends the confirmation, the activation of the journey\./);
    assert.equal(journey().steps.length, 1);
    assert.equal(journey().status, 'active');
    assert.deepEqual(w.writes().slice(-3), ['PATCH /v1/journeys/:id', 'POST /v1/journeys/:id/steps', 'PATCH /v1/journeys/:id'], 'paused, step added, active again');

    // The journey is gone.
    w.fake.journeys.clear();
    r = await w.setup();
    assert.match(r.step!.why, /Created the journey, the journey step that sends the confirmation, the activation of the journey\./);
    assert.notEqual(w.stored()!.journeyId, first.journeyId);
    assert.equal(journey().status, 'active');

    // The template lost its published version.
    const template = w.fake.templates.get(first.templateId)!;
    template.currentVersionId = null;
    template.status = 'draft';
    r = await w.setup();
    assert.equal(r.step!.status, 'done');
    assert.ok(template.currentVersionId);

    // The template is gone. The journey's step names it by slug, so a new one with the same slug fits.
    w.fake.templates.clear();
    r = await w.setup();
    assert.match(r.step!.why, /Created the confirmation template\./);
    assert.equal(w.fake.templates.size, 1);
    assert.equal(w.stored()!.templateSlug, first.templateSlug);

    // The list was archived, which has no undo. A new list needs a template and a journey of its own.
    w.fake.lists.get(first.listId)!.status = 'archived';
    r = await w.setup();
    assert.equal(r.step!.status, 'done');
    assert.match(r.step!.why, /Created the list, the confirmation template, the journey, /);
    const now = w.stored()!;
    assert.notEqual(now.listId, first.listId);
    assert.deepEqual(w.fake.journeys.get(now.journeyId)!.triggerConditions, { listId: now.listId });
    assert.equal(w.fake.journeys.get(now.journeyId)!.status, 'active');
  } finally { await w.cleanup(); }
});

test('setup never uses a list without double opt-in, and never switches somebody else\'s list over', async () => {
  const w = await world();
  try {
    const theirs = w.fake.seedList({ name: 'Acme status updates', doubleOptIn: false });
    w.fake.seedSubscriber(theirs.id, 'imported@example.com');
    const r = await w.setup();
    assert.equal(r.exitCode, 1);
    assert.equal(r.step!.status, 'error');
    assert.match(r.step!.why, /already exists in this Molted workspace and does not require double opt-in/);
    assert.match(r.step!.do!, /public\.subscribers\.listName/);
    assert.equal(theirs.doubleOptIn, false);
    assert.equal(w.stored(), null, 'nothing stored, so the page shows no box');
    assert.deepEqual(w.writes(), []);
    // With a name of its own it works.
    w.reconfigure('Acme status', { enabled: true, listName: 'Acme incidents' });
    assert.equal((await w.setup()).step!.status, 'done');
    assert.equal(w.stored()!.listName, 'Acme incidents');
  } finally { await w.cleanup(); }
});

test('setup stops with a clear step when the list was changed by hand, or the template waits for approval', async () => {
  const w = await world();
  try {
    await w.setup();
    const list = w.fake.lists.get(w.stored()!.listId)!;
    list.doubleOptIn = false;
    let r = await w.setup();
    assert.equal(r.step!.status, 'error');
    assert.match(r.step!.why, /does not require double opt-in/);
    list.doubleOptIn = true;
    list.status = 'paused';
    r = await w.setup();
    assert.match(r.step!.why, /is paused in Molted/);
    list.status = 'active';

    // A workspace where a person has to approve templates.
    w.fake.templateApprovalRequired = true;
    w.reconfigure('Acme Cloud status');
    r = await w.setup();
    assert.equal(r.step!.status, 'error');
    assert.match(r.step!.why, /Molted holds the confirmation template for a person to approve/);
    w.fake.templateApprovalRequired = false;
    r = await w.setup();
    assert.equal(r.step!.status, 'done');
  } finally { await w.cleanup(); }
});

test('a new page title reaches the confirmation email as a new version of the template', async () => {
  const w = await world();
  try {
    await w.setup();
    w.reconfigure('Acme Cloud status');
    const r = await w.setup();
    assert.match(r.step!.why, /Created a new version of the confirmation template\./);
    const [template] = [...w.fake.templates.values()];
    assert.equal(template!.versions.length, 2);
    assert.equal(template!.currentVersionId, template!.versions[1]!.id);
    assert.match(template!.versions[1]!.subjectTemplate, /Acme Cloud status/);
    assert.equal(w.fake.lists.size, 1, 'the list keeps its name and its subscribers');
  } finally { await w.cleanup(); }
});

test('setup leaves Molted alone when subscribers are off, and when Molted is down it says so and can be re-run', async () => {
  const off = await world({ enabled: false });
  const w = await world();
  try {
    const r = await off.setup();
    assert.equal(r.exitCode, 0);
    assert.equal(r.step, undefined);
    assert.equal(off.fake.requests.filter((x) => /lists|templates|journeys/.test(x.path)).length, 0);
    assert.equal(existsSync(join(off.dataDir, 'pinger.db')), false, 'not even a database');

    await w.setup();
    w.fake.journeys.clear();
    // Molted fails in the middle of the repair, after the journey was created.
    const realFetch = globalThis.fetch;
    let seen = 0;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input).includes('/steps') && seen++ === 0) return new Response('{"error":"service_unavailable"}', { status: 503 });
      return realFetch(input, init);
    }) as typeof fetch;
    let broken;
    try { broken = await w.setup(); } finally { globalThis.fetch = realFetch; }
    assert.equal(broken.step!.status, 'error');
    assert.match(broken.step!.do!, /src\/cli\.ts setup --email <[^>]+>` again/);
    assert.equal(w.fake.journeys.size, 1, 'the journey exists as a draft without a step');
    const mended = await w.setup();
    assert.equal(mended.step!.status, 'done');
    assert.equal(w.fake.journeys.size, 1, 'the half-made journey was finished, not made again');
    assert.equal([...w.fake.journeys.values()][0]!.status, 'active');
  } finally { await off.cleanup(); await w.cleanup(); }
});

test('doctor checks all four, only reads, and reports the pending count, the active count and the notice queue', async () => {
  const w = await world();
  try {
    // Switched on and never set up: an error with what to do.
    let d = await w.doctor();
    assert.equal(d.step('subscribers')!.status, 'error');
    assert.match(d.step('subscribers')!.do!, /src\/cli\.ts setup --email <[^>]+>` again/);

    await w.setup();
    const stored = w.stored()!;
    for (let i = 0; i < 4; i++) w.fake.seedSubscriber(stored.listId, `reader${i}@example.com`);
    for (let i = 0; i < 2; i++) w.fake.seedSubscriber(stored.listId, `waiting${i}@example.com`, 'pending');
    const before = w.fake.requests.length;
    d = await w.doctor();
    for (const id of ['subscriber_list', 'subscriber_template', 'subscriber_journey', 'subscriber_journey_active', 'notices', 'subscribe_box']) {
      assert.equal(d.step(id)!.status, 'done', `${id}: ${d.step(id)!.why}`);
    }
    assert.match(d.step('subscriber_list')!.why, /4 confirmed, 2 waiting to confirm\./);
    assert.equal(d.report.subscribers!.active, 4);
    assert.equal(d.report.subscribers!.pending, 2);
    assert.equal(d.report.subscribers!.notices.waiting, 0);
    assert.ok(w.fake.requests.slice(before).filter((r) => r.headers.authorization).every((r) => r.method === 'GET'), 'doctor only reads from Molted');
    assert.doesNotMatch(JSON.stringify(d.report), /reader\d@|waiting\d@/, 'counts, never an address');
    assert.ok(d.report.notChecked.some((n) => /confirmation email/.test(n)));
  } finally { await w.cleanup(); }
});

test('doctor: a missing or inactive journey is an error with a clear do, because then nobody can confirm', async () => {
  const w = await world();
  try {
    await w.setup();
    const stored = w.stored()!;
    const journey = w.fake.journeys.get(stored.journeyId)!;

    journey.status = 'paused';
    let d = await w.doctor();
    assert.equal(d.exitCode, 1);
    assert.equal(d.step('subscriber_journey_active')!.status, 'error');
    assert.match(d.step('subscriber_journey_active')!.why, /is paused\. Until this is fixed nobody can confirm a subscription\./);
    assert.match(d.step('subscriber_journey_active')!.do!, /Run `node --env-file-if-exists=\.env src\/cli\.ts setup --email <[^>]+>` again/);
    assert.equal(d.step('subscriber_journey')!.status, 'done');
    journey.status = 'draft';
    assert.equal((await w.doctor()).step('subscriber_journey_active')!.status, 'error');
    journey.status = 'active';

    journey.steps = [];
    d = await w.doctor();
    assert.equal(d.step('subscriber_journey')!.status, 'error');
    assert.match(d.step('subscriber_journey')!.why, /no longer sends the confirmation email for this list\. Until this is fixed nobody can confirm/);

    w.fake.journeys.clear();
    d = await w.doctor();
    assert.equal(d.step('subscriber_journey')!.status, 'error');
    assert.match(d.step('subscriber_journey')!.why, /is gone from Molted/);
    assert.equal(d.step('subscriber_journey_active'), undefined);

    const template = w.fake.templates.get(stored.templateId)!;
    template.currentVersionId = null;
    d = await w.doctor();
    assert.equal(d.step('subscriber_template')!.status, 'error');
    assert.match(d.step('subscriber_template')!.why, /no published version/);
    w.fake.templates.clear();
    assert.match((await w.doctor()).step('subscriber_template')!.why, /is gone from Molted/);

    const list = w.fake.lists.get(stored.listId)!;
    list.doubleOptIn = false;
    d = await w.doctor();
    assert.equal(d.step('subscriber_list')!.status, 'error');
    assert.match(d.step('subscriber_list')!.why, /does not require double opt-in/);
    list.status = 'archived';
    assert.match((await w.doctor()).step('subscriber_list')!.why, /is gone from Molted/);

    // And setup mends all of it in one run.
    assert.equal((await w.setup()).step!.status, 'done');
    d = await w.doctor();
    for (const id of ['subscriber_list', 'subscriber_template', 'subscriber_journey', 'subscriber_journey_active']) assert.equal(d.step(id)!.status, 'done', id);
  } finally { await w.cleanup(); }
});

test('doctor says nothing about subscribers when they are off', async () => {
  const w = await world({ enabled: false });
  try {
    await w.setup();
    const d = await w.doctor();
    assert.ok(!d.report.steps.some((s) => /subscri|notices/.test(s.id)));
    assert.ok(!('subscribers' in d.report));
    assert.equal(w.fake.requests.filter((x) => /lists|templates|journeys/.test(x.path)).length, 0);
  } finally { await w.cleanup(); }
});
