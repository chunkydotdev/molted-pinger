import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeMolted } from './fake-molted.ts';
import { tmpDir } from './helpers.ts';
import { runDoctor, runSetup } from './setup-run.ts';
import { MoltedClient } from '../src/molted.ts';

async function world() {
  const fake = new FakeMolted();
  await fake.start();
  const tmp = tmpDir();
  const env: Record<string, string | undefined> = { MOLTED_BASE_URL: fake.baseUrl };
  const count = (path: string) => fake.requests.filter((r) => r.path.startsWith(path)).length;
  return { fake, env, dataDir: join(tmp.dir, 'data'), dir: tmp.dir, count, cleanup: async () => { await fake.close(); tmp.cleanup(); } };
}
const step = (report: { steps: Array<{ id: string }> }, id: string) => report.steps.find((s) => s.id === id) as Record<string, string> | undefined;

test('path 1, existing key: ready, exit 0, nothing stored, one test alert however often it runs', async () => {
  const w = await world();
  try {
    w.env.MOLTED_API_KEY = w.fake.seedKey({ plan: 'free' });
    const a = await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    assert.equal(a.exitCode, 0);
    assert.equal(a.report.ready, true);
    assert.equal(a.report.next, null);
    // The one step that is not `done` says that this run talks to the fake and not to Molted.
    assert.deepEqual(a.report.steps.filter((s) => s.status !== 'done').map((s) => s.id), ['molted_base_url']);
    assert.equal(existsSync(join(w.dataDir, 'credentials.json')), false);
    assert.equal(w.count('/api/auth/sign-up'), 0);
    assert.equal(w.fake.queued().length, 1);
    assert.equal(w.fake.queued()[0]!.recipientEmail, 'dev@corp.io');
    const b = await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    assert.equal(b.exitCode, 0);
    assert.equal(w.fake.queued().length, 1, 'the test alert is sent once');
    assert.equal(step(b.report, 'test_alert')!.status, 'done');
  } finally { await w.cleanup(); }
});

test('path 2, take-over: sign up once, wait on the human with exit 2, then activate Free and exit 0', async () => {
  const w = await world();
  try {
    const a = await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    assert.equal(a.exitCode, 2);
    assert.equal(a.report.ready, false);
    assert.equal(step(a.report, 'credentials')!.status, 'done');
    const plan = step(a.report, 'plan')!;
    assert.equal(plan.status, 'waiting');
    assert.equal(plan.owner, 'human');
    assert.match(plan.do!, /d•••@corp\.io/);
    assert.match(plan.do!, /set a password/);
    assert.deepEqual(a.report.next, { step: 'plan', owner: 'human', do: plan.do });

    // The key is stored 0600. The password is not stored anywhere.
    const credPath = join(w.dataDir, 'credentials.json');
    assert.equal(statSync(credPath).mode & 0o777, 0o600);
    const cred = readFileSync(credPath, 'utf8');
    assert.ok(w.fake.password && w.fake.password.length >= 24);
    assert.ok(!cred.includes(w.fake.password!));
    assert.ok(!JSON.stringify(a.report).includes(w.fake.password!));
    assert.ok(w.fake.keys.has(JSON.parse(cred).apiKey));
    assert.ok(!JSON.stringify(a.report).includes(JSON.parse(cred).apiKey), 'the report never prints the key');
    // It identifies itself as an agent client, as the Molted CLI does.
    const signup = w.fake.requests.find((r) => r.path === '/api/auth/sign-up/email')!;
    assert.match(String(signup.headers['x-molted-client']), /^molted-pinger\//);
    assert.equal((signup.body as { email: string }).email, 'dev@corp.io');

    // Re-run while the human has not clicked: no second sign-up, no second email, same answer.
    const b = await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    assert.equal(b.exitCode, 2);
    assert.equal(w.count('/api/auth/sign-up'), 1);
    assert.equal(w.count('/v1/me/keys'), 1);
    assert.equal(w.fake.takeoverEmails, 1);
    assert.equal(w.fake.sends.length, 0, 'no send is tried while sends are blocked');

    w.fake.completeTakeover();
    const c = await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    assert.equal(c.exitCode, 0);
    assert.equal(c.report.ready, true);
    assert.equal(w.fake.plan, 'free');
    assert.equal(w.fake.queued().length, 1);

    const d = await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    assert.equal(d.exitCode, 0);
    assert.equal(w.count('/api/auth/sign-up'), 1);
    assert.equal(w.count('/v1/billing/activate-free'), 1);
    assert.equal(w.fake.queued().length, 1);
  } finally { await w.cleanup(); }
});

test('path 3, claim: hand over the link, reuse it on re-runs, finish after the claim', async () => {
  const w = await world();
  try {
    const a = await runSetup({ email: 'pinger-agent@example.com', alertTo: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    assert.equal(a.exitCode, 2);
    const plan = step(a.report, 'plan')!;
    assert.equal(plan.owner, 'human');
    assert.match(plan.do!, /https:\/\/molted\.email\/claim\/[a-z0-9-]+/);
    const b = await runSetup({ email: 'pinger-agent@example.com', alertTo: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    assert.equal(b.exitCode, 2);
    assert.equal(step(b.report, 'plan')!.do, plan.do, 'the same link, not a new one each run');
    assert.equal(w.fake.claimLinks, 1);
    assert.equal(w.count('/api/auth/sign-up'), 1);
    w.fake.completeClaim();
    const c = await runSetup({ email: 'pinger-agent@example.com', alertTo: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    assert.equal(c.exitCode, 0);
    assert.equal(w.fake.queued()[0]!.recipientEmail, 'dev@corp.io');
  } finally { await w.cleanup(); }
});

test('sign-ups closed: exit 2 with the waitlist link for the human, nothing stored', async () => {
  const w = await world();
  try {
    w.fake.signupsClosed = true;
    const a = await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    assert.equal(a.exitCode, 2);
    const cred = step(a.report, 'credentials')!;
    assert.equal(cred.owner, 'human');
    assert.match(cred.do!, /https:\/\/molted\.email\/signup/);
    assert.equal(existsSync(join(w.dataDir, 'credentials.json')), false);
  } finally { await w.cleanup(); }
});

test('errors exit 1: no email and no key, a rejected key, Molted down', async () => {
  const w = await world();
  try {
    const a = await runSetup({ env: w.env, dataDir: w.dataDir });
    assert.equal(a.exitCode, 1);
    assert.match(step(a.report, 'credentials')!.do!, /--email/);
    assert.equal(w.fake.requests.length, 0);

    const b = await runSetup({ email: 'dev@corp.io', env: { ...w.env, MOLTED_API_KEY: 'mm_live_wrong' }, dataDir: w.dataDir });
    assert.equal(b.exitCode, 1);
    assert.equal(step(b.report, 'credentials')!.status, 'error');
    assert.ok(!JSON.stringify(b.report).includes('mm_live_wrong'));

    const key = w.fake.seedKey({ plan: 'free' });
    w.fake.fail5xx = 5;
    const c = await runSetup({ email: 'dev@corp.io', env: { ...w.env, MOLTED_API_KEY: key }, dataDir: w.dataDir });
    assert.equal(c.exitCode, 1);
    assert.equal(c.report.ready, false);
  } finally { await w.cleanup(); }
});

test('sign-up carries the person\'s name, and the mailbox is renamed to molted-pinger', async () => {
  const w = await world();
  try {
    const a = await runSetup({ email: 'dana.lee@corp.io', name: 'Dana Lee', env: w.env, dataDir: w.dataDir });
    assert.equal(a.exitCode, 2);
    assert.equal(w.fake.accountName, 'Dana Lee', 'the account is named after the person');
    assert.equal(w.fake.mailboxDisplayName, 'molted-pinger', 'alerts still come from molted-pinger');
    await runSetup({ email: 'dana.lee@corp.io', name: 'Dana Lee', env: w.env, dataDir: w.dataDir });
    assert.equal(w.fake.requests.filter((r) => r.method === 'PATCH').length, 1, 'renamed once, not on every run');
  } finally { await w.cleanup(); }
});

test('without --name the account takes the part of the address before the @, never the tool\'s name', async () => {
  const w = await world();
  try {
    await runSetup({ email: 'dana.lee+ops@corp.io', env: w.env, dataDir: w.dataDir });
    assert.equal(w.fake.accountName, 'dana.lee');
    assert.equal(w.fake.mailboxDisplayName, 'molted-pinger');
  } finally { await w.cleanup(); }
});

const noSleep = async () => {};
const pendingPath = (dataDir: string) => join(dataDir, 'signup-pending.json');

test('a key call that fails once is retried in the same run', async () => {
  const w = await world();
  try {
    w.fake.keyCreateFails = 1;
    const a = await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir, sleep: noSleep });
    assert.equal(a.exitCode, 2, 'signed up, has its key, waits on the person');
    assert.equal(existsSync(join(w.dataDir, 'credentials.json')), true);
    assert.equal(existsSync(pendingPath(w.dataDir)), false, 'nothing is kept once the key is stored');
    assert.equal(w.count('/api/auth/sign-up'), 1);
  } finally { await w.cleanup(); }
});

test('a sign-up whose key cannot be made is finished by the next run, not stuck', async () => {
  const w = await world();
  try {
    w.fake.keyCreateFails = 99;
    const a = await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir, sleep: noSleep });
    assert.equal(a.exitCode, 1);
    const s = step(a.report, 'credentials')!;
    assert.match(s.why, /account/i);
    assert.match(s.do!, /run setup again/i);
    assert.doesNotMatch(s.do!, /MOLTED_API_KEY/, 'the way out is a re-run, not a hunt for a key');
    assert.equal(existsSync(join(w.dataDir, 'credentials.json')), false);
    assert.equal(statSync(pendingPath(w.dataDir)).mode & 0o777, 0o600);
    assert.ok(!JSON.stringify(a.report).includes(w.fake.password!), 'the kept password never reaches the output');

    w.fake.keyCreateFails = 0;
    const b = await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir, sleep: noSleep });
    assert.equal(b.exitCode, 2, 'the re-run signs in, gets the key and moves on to the hand-over');
    assert.equal(w.count('/api/auth/sign-up'), 1, 'no second sign-up');
    assert.equal(existsSync(join(w.dataDir, 'credentials.json')), true);
    assert.equal(existsSync(pendingPath(w.dataDir)), false);
  } finally { await w.cleanup(); }
});

test('a sign-up whose answer was lost is picked up by the next run', async () => {
  const w = await world();
  try {
    w.fake.dropSignUpAnswer = true;
    const a = await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir, sleep: noSleep });
    assert.equal(a.exitCode, 1);
    assert.equal(w.fake.accountEmail, 'dev@corp.io', 'the account exists on Molted');
    const b = await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir, sleep: noSleep });
    assert.equal(b.exitCode, 2);
    assert.equal(w.count('/api/auth/sign-up'), 1);
    assert.equal(existsSync(pendingPath(w.dataDir)), false);
  } finally { await w.cleanup(); }
});

test('a refused sign-up keeps no password behind', async () => {
  const w = await world();
  try {
    w.fake.accountEmail = 'dev@corp.io';
    const a = await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir, sleep: noSleep });
    assert.equal(a.exitCode, 1);
    assert.equal(existsSync(pendingPath(w.dataDir)), false);
  } finally { await w.cleanup(); }
});

test('MOLTED_USER_NAME names the account, and --name wins over it', async () => {
  const w = await world();
  const w2 = await world();
  try {
    w.env.MOLTED_USER_NAME = 'Dana Lee';
    await runSetup({ email: 'dl@corp.io', env: w.env, dataDir: w.dataDir });
    assert.equal(w.fake.accountName, 'Dana Lee');
    w2.env.MOLTED_USER_NAME = 'Dana Lee';
    await runSetup({ email: 'dl@corp.io', name: 'D. Lee', env: w2.env, dataDir: w2.dataDir });
    assert.equal(w2.fake.accountName, 'D. Lee');
  } finally { await w.cleanup(); await w2.cleanup(); }
});

test('a failed rename does not stop setup, and the next run tries again', async () => {
  const w = await world();
  try {
    w.fake.renameFails = true;
    const a = await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    assert.equal(a.exitCode, 2, 'still waiting on the person, not an error');
    assert.equal(w.fake.mailboxDisplayName, 'dev');
    await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    assert.equal(w.fake.mailboxDisplayName, 'molted-pinger');
  } finally { await w.cleanup(); }
});

test('an existing workspace (MOLTED_API_KEY) is never renamed', async () => {
  const w = await world();
  try {
    w.env.MOLTED_API_KEY = w.fake.seedKey({ plan: 'free' });
    w.fake.mailboxDisplayName = 'Acme Ops';
    await runSetup({ email: 'dev@corp.io', name: 'Dev', env: w.env, dataDir: w.dataDir });
    assert.equal(w.fake.requests.filter((r) => r.method === 'PATCH').length, 0);
    assert.equal(w.fake.mailboxDisplayName, 'Acme Ops');
  } finally { await w.cleanup(); }
});

test('a rate-limited sign-up says wait and retry, and does not send the agent after an API key', async () => {
  const w = await world();
  try {
    w.fake.signupRateLimited = true;
    const a = await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    assert.equal(a.exitCode, 1);
    const s = step(a.report, 'credentials')!;
    assert.match(s.do!, /few minutes/);
    assert.doesNotMatch(s.do!, /MOLTED_API_KEY/);
    assert.equal(existsSync(join(w.dataDir, 'credentials.json')), false);
    w.fake.signupRateLimited = false;
    const b = await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    assert.equal(b.exitCode, 2, 'the same command works once the limit has passed');
  } finally { await w.cleanup(); }
});

test('an address that already has an account is an error with a way out, not a second sign-up loop', async () => {
  const w = await world();
  try {
    w.fake.accountEmail = 'dev@corp.io';
    const a = await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    assert.equal(a.exitCode, 1);
    assert.match(step(a.report, 'credentials')!.do!, /MOLTED_API_KEY/);
  } finally { await w.cleanup(); }
});

test('--wait polls until the human is done, and gives up with exit 2 at the timeout', async () => {
  const w = await world();
  try {
    let sleeps = 0;
    const a = await runSetup({
      email: 'dev@corp.io', env: w.env, dataDir: w.dataDir, wait: true, waitTimeoutMs: 60_000, pollMs: 10,
      sleep: async () => { if (++sleeps === 2) w.fake.completeTakeover(); },
    });
    assert.equal(a.exitCode, 0);
    assert.equal(sleeps, 2);
    assert.equal(w.fake.takeoverEmails, 1);

    const w2 = await world();
    try {
      const b = await runSetup({ email: 'dev@corp.io', env: w2.env, dataDir: w2.dataDir, wait: true, waitTimeoutMs: 30, pollMs: 10, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
      assert.equal(b.exitCode, 2);
    } finally { await w2.cleanup(); }
  } finally { await w.cleanup(); }
});

test('doctor is read-only and reports local facts', async () => {
  const w = await world();
  try {
    await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    const before = w.fake.requests.length;
    const configPath = join(w.dir, 'pinger.config.json');
    writeFileSync(configPath, JSON.stringify({ alertTo: 'dev@corp.io', checks: [{ id: 'self', name: 'Fake Molted', url: `${w.fake.baseUrl}/nothing`, expect: { status: [401] } }] }));
    const d = await runDoctor({ env: w.env, dataDir: w.dataDir, configPath });
    assert.equal(d.exitCode, 2, 'waiting on the human');
    assert.equal(d.report.ready, false);
    assert.equal(step(d.report, 'config')!.status, 'done');
    assert.equal(step(d.report, 'checks')!.status, 'done');
    assert.equal(step(d.report, 'daemon')!.status, 'todo');
    assert.equal(step(d.report, 'plan')!.owner, 'human');
    assert.ok(step(d.report, 'outbox'));
    const calls = w.fake.requests.slice(before).filter((r) => r.headers.authorization);
    assert.ok(calls.length > 0);
    assert.ok(calls.every((r) => r.method === 'GET'), 'doctor only reads from Molted');

    w.fake.completeTakeover();
    await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    const ok = await runDoctor({ env: w.env, dataDir: w.dataDir, configPath });
    assert.equal(ok.report.molted.readyToSend, true);
    // The daemon is not running in this test, and doctor says so.
    assert.equal(ok.exitCode, 1);
    assert.equal(ok.report.next!.step, 'daemon');

    const broken = await runDoctor({ env: w.env, dataDir: w.dataDir, configPath: join(w.dir, 'missing.json') });
    assert.equal(broken.exitCode, 1);
    assert.equal(step(broken.report, 'config')!.status, 'error');
  } finally { await w.cleanup(); }
});

test('under node:test the client refuses any non-loopback base URL', () => {
  assert.throws(() => new MoltedClient({ baseUrl: 'https://mailbox.molted.email', apiKey: 'x' }), /loopback/);
});
