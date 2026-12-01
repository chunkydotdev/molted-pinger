// Things `setup`, `doctor` and `check` used to pass in silence and now say as a warning:
// an alert address that cannot receive mail, subscribers without `public.pageUrl`, and a run
// that talks to a stand-in for Molted. A warning never changes `ready` or the exit code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeMolted } from './fake-molted.ts';
import { makeConfig, startTarget, tmpDir } from './helpers.ts';
import { assertReadyAgrees, runDoctor, runSetup } from './setup-run.ts';
import { configWarnings, reservedMailDomain } from '../src/config.ts';

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');

async function world() {
  const fake = new FakeMolted();
  await fake.start();
  const tmp = tmpDir();
  const env: Record<string, string | undefined> = { MOLTED_BASE_URL: fake.baseUrl };
  const configPath = join(tmp.dir, 'pinger.config.json');
  const configure = (over: Record<string, unknown>) => writeFileSync(configPath, JSON.stringify({
    alertTo: 'dev@corp.io', checks: [{ id: 'self', name: 'Fake Molted', url: `${fake.baseUrl}/nothing`, expect: { status: [401] } }], ...over,
  }));
  return { fake, env, dataDir: join(tmp.dir, 'data'), dir: tmp.dir, configPath, configure, cleanup: async () => { await fake.close(); tmp.cleanup(); } };
}
type AnyStep = { id: string; status: string; owner: string; why: string; do?: string };
const step = (report: { steps: AnyStep[] }, id: string) => report.steps.find((s) => s.id === id);

test('reservedMailDomain knows the names that can never receive mail, and no others', () => {
  const reserved: Record<string, string> = {
    'dev@example.com': 'example.com', 'dev@EXAMPLE.org': 'example.org', 'dev@example.net': 'example.net', 'dev@mail.example.com': 'example.com',
    'dev@acme.example': '.example', 'dev@acme.test': '.test', 'dev@a.b.invalid': '.invalid', 'dev@box.localhost': '.localhost', 'dev@localhost': 'localhost',
  };
  for (const [address, part] of Object.entries(reserved)) assert.equal(reservedMailDomain(address), part, address);
  for (const address of ['dev@corp.io', 'dev@example.co', 'dev@myexample.com', 'dev@example.com.au', 'dev@test.com', 'dev@acme.contest', 'example.com@corp.io', 'test@gmail.com']) {
    assert.equal(reservedMailDomain(address), null, address);
  }
});

test('setup: a test alert to a reserved address is a warning that says nobody reads it, and setup is still ready', async () => {
  const w = await world();
  try {
    w.env.MOLTED_API_KEY = w.fake.seedKey({ plan: 'free' });
    const a = await runSetup({ email: 'dev@example.com', env: w.env, dataDir: w.dataDir });
    assert.equal(a.exitCode, 0);
    assert.equal(a.report.ready, true);
    assert.equal(a.report.next, null);
    const alert = step(a.report, 'test_alert')!;
    assert.equal(alert.status, 'warning');
    assert.equal(alert.why, 'Sent a test alert to dev@example.com. Mail to that address reaches nobody, because example.com is reserved for examples and tests. No alert sent there will ever be read.');
    assert.match(alert.do!, /alertTo in pinger\.config\.json/);
    // A second run, where the alert was already sent, says the same.
    const b = await runSetup({ email: 'dev@example.com', env: w.env, dataDir: w.dataDir });
    assert.equal(b.exitCode, 0);
    assert.equal(step(b.report, 'test_alert')!.status, 'warning');
    assert.match(step(b.report, 'test_alert')!.why, /already sent by an earlier run\. Mail to that address reaches nobody/);
    // A real address is as it was.
    const c = await runSetup({ email: 'dev@example.com', alertTo: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    assert.deepEqual(step(c.report, 'test_alert'), { id: 'test_alert', status: 'done', owner: 'agent', why: 'Sent a test alert to dev@corp.io.' });
  } finally { await w.cleanup(); }
});

test('setup, claim link: the reminder to set a real alertTo stays until there is one', async () => {
  const w = await world();
  try {
    const remind = /cannot receive mail.*alertTo in pinger\.config\.json/;
    const a = await runSetup({ email: 'pinger-agent@example.com', env: w.env, dataDir: w.dataDir });
    assert.equal(a.exitCode, 2);
    assert.match(a.report.next!.do!, /https:\/\/molted\.email\/claim\/[a-z0-9-]+/);
    assert.match(a.report.next!.do!, remind, 'while the person has to claim, next says it');
    // With a real alert address in the config there is nothing to remind of.
    const real = await runSetup({ email: 'pinger-agent@example.com', alertTo: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    assert.doesNotMatch(real.report.next!.do!, /alertTo/);

    w.fake.completeClaim();
    const b = await runSetup({ email: 'pinger-agent@example.com', env: w.env, dataDir: w.dataDir });
    assert.equal(b.exitCode, 0, 'a warning does not hold setup back');
    assert.equal(step(b.report, 'test_alert')!.status, 'warning');
    assert.match(step(b.report, 'test_alert')!.do!, /alertTo in pinger\.config\.json/, 'after the claim, the step that names the address says it');
    const again = await runSetup({ email: 'pinger-agent@example.com', alertTo: 'still@acme.test', env: w.env, dataDir: w.dataDir });
    assert.equal(step(again.report, 'test_alert')!.status, 'warning');
    const done = await runSetup({ email: 'pinger-agent@example.com', alertTo: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    assert.equal(step(done.report, 'test_alert')!.status, 'done');
    assert.ok(done.report.steps.every((s) => !/alertTo/.test(`${s.why} ${s.do ?? ''}`)), 'and then nothing reminds any more');
  } finally { await w.cleanup(); }
});

test('doctor: a reserved alertTo turns the config step into a warning and changes neither ready nor the exit code', async () => {
  const w = await world();
  try {
    w.env.MOLTED_API_KEY = w.fake.seedKey({ plan: 'free' });
    w.configure({});
    const real = await runDoctor({ env: w.env, dataDir: w.dataDir, configPath: w.configPath });
    assert.equal(step(real.report, 'config')!.status, 'done');
    w.configure({ alertTo: 'dev@status.example' });
    const d = await runDoctor({ env: w.env, dataDir: w.dataDir, configPath: w.configPath });
    const config = step(d.report, 'config')!;
    assert.equal(config.status, 'warning');
    assert.equal(config.why, 'The config is valid. It has 1 check and alerts go to dev@status.example. Mail to that address reaches nobody, because .example is reserved for examples and tests. No alert sent there will ever be read.');
    assert.match(config.do!, /alertTo in pinger\.config\.json/);
    assert.equal(d.exitCode, real.exitCode);
    assert.equal(d.report.ready, real.report.ready);
    assert.deepEqual(d.report.next, real.report.next);
  } finally { await w.cleanup(); }
});

test('configWarnings: subscribers without public.pageUrl, and nothing for a config that has it or has no subscribers', () => {
  const checks = [{ id: 'api', name: 'API health', url: 'http://127.0.0.1:9/health', public: { name: 'API' } }];
  const of = (pub: Record<string, unknown>) => configWarnings(makeConfig({ alertTo: 'dev@corp.io', public: { title: 'Acme status', ...pub }, checks }));
  assert.deepEqual(of({ subscribers: { enabled: true } }).map((x) => x.field), ['public.pageUrl']);
  assert.match(of({ subscribers: { enabled: true } })[0]!.message, /no link to the status page/);
  assert.deepEqual(of({ subscribers: { enabled: true }, pageUrl: 'https://status.acme.example/' }), []);
  assert.deepEqual(of({}), [], 'without subscribers nothing links to the page, so nothing is missing');
  assert.deepEqual(configWarnings(makeConfig({ alertTo: 'dev@corp.io' })), []);
  assert.deepEqual(configWarnings(makeConfig({ alertTo: 'dev@example.org' })).map((x) => x.field), ['alertTo']);
});

test('doctor: subscribers on without public.pageUrl is a warning step of its own, gone once the field is set', async () => {
  const w = await world();
  try {
    w.env.MOLTED_API_KEY = w.fake.seedKey({ plan: 'free' });
    const pub = { title: 'Acme status', subscribers: { enabled: true } };
    const checks = [{ id: 'self', name: 'Fake Molted', url: `${w.fake.baseUrl}/nothing`, expect: { status: [401] }, public: { name: 'API' } }];
    w.configure({ public: { ...pub, pageUrl: 'https://status.acme.example/' }, checks });
    const withUrl = await runDoctor({ env: w.env, dataDir: w.dataDir, configPath: w.configPath });
    assert.equal(step(withUrl.report, 'page_url'), undefined);
    w.configure({ public: pub, checks });
    const d = await runDoctor({ env: w.env, dataDir: w.dataDir, configPath: w.configPath });
    const s = step(d.report, 'page_url')!;
    assert.equal(s.status, 'warning');
    assert.equal(s.why, 'Email subscribers are switched on and public.pageUrl is not set, so the notices carry no link to the status page.');
    assert.match(s.do!, /public\.pageUrl/);
    assert.equal(d.exitCode, withUrl.exitCode);
    assert.deepEqual(d.report.next, withUrl.report.next);
  } finally { await w.cleanup(); }
});

test('check prints the same warnings, in the JSON and on stderr, and still exits 0', async () => {
  const tmp = tmpDir();
  const target = await startTarget();
  try {
    const configPath = join(tmp.dir, 'pinger.config.json');
    const write = (alertTo: string, pub: Record<string, unknown>) => writeFileSync(configPath, JSON.stringify({
      alertTo, public: { title: 'Acme status', ...pub }, checks: [{ id: 'a', name: 'A', url: `${target.url}/ok`, public: { name: 'API' } }],
    }));
    const run = (args: string[]) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH ?? '', NODE_TEST_CONTEXT: 'child', PINGER_CONFIG: configPath, PINGER_DATA_DIR: join(tmp.dir, 'data') }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`check did not exit\n${stdout}\n${stderr}`)); }, 15_000);
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });
    write('dev@example.com', { subscribers: { enabled: true } });
    const warned = await run(['check', '--json']);
    assert.equal(warned.code, 0, warned.stderr);
    const out = JSON.parse(warned.stdout) as { results: unknown[]; warnings: Array<{ field: string; message: string; do: string }> };
    assert.equal(out.results.length, 1);
    assert.deepEqual(out.warnings.map((x) => x.field), ['alertTo', 'public.pageUrl']);
    assert.match(warned.stderr, /Warning\. Mail to dev@example\.com reaches nobody/);
    assert.match(warned.stderr, /Warning\. Email subscribers are switched on and public\.pageUrl is not set/);
    const plain = await run(['check']);
    assert.equal(plain.code, 0);
    assert.match(plain.stderr, /Warning\. Email subscribers are switched on/);

    write('dev@corp.io', { subscribers: { enabled: true }, pageUrl: 'https://status.acme.example/' });
    const clean = await run(['check', '--json']);
    assert.equal(clean.code, 0);
    assert.deepEqual(Object.keys(JSON.parse(clean.stdout)), ['results'], 'no warnings key when there is nothing to warn about');
    assert.doesNotMatch(clean.stderr, /^Warning\./m);
  } finally { await target.close(); tmp.cleanup(); }
});

test('setup and doctor say in one step that MOLTED_BASE_URL points them away from the real Molted', async () => {
  const w = await world();
  try {
    w.env.MOLTED_API_KEY = w.fake.seedKey({ plan: 'free' });
    w.configure({});
    const host = new URL(w.fake.baseUrl).host;
    const expected = {
      id: 'molted_base_url', status: 'warning', owner: 'agent',
      why: `MOLTED_BASE_URL is set, so this run talks to ${host} and not to the real Molted. Nothing in this report is about a live install.`,
      do: 'For a real install, remove MOLTED_BASE_URL from .env and from the environment and run this again.',
    };
    const s = await runSetup({ email: 'dev@corp.io', env: w.env, dataDir: w.dataDir });
    assert.deepEqual(s.report.steps[0], expected);
    assert.equal(s.exitCode, 0, 'it is a warning, so a test run can still be ready');
    assert.equal(s.report.next, null);
    const d = await runDoctor({ env: w.env, dataDir: w.dataDir, configPath: w.configPath });
    assert.deepEqual(d.report.steps[0], expected);
    assert.notEqual(d.report.next?.step, 'molted_base_url');
    // Every early way out of setup carries it too.
    const early = await runSetup({ env: { MOLTED_BASE_URL: w.fake.baseUrl }, dataDir: join(w.dir, 'empty') });
    assert.equal(early.exitCode, 1);
    assert.equal(early.report.steps[0]!.id, 'molted_base_url');
    // A URL with a password in it never reaches the report.
    const secret = await runDoctor({ env: { MOLTED_BASE_URL: 'http://user:zq-secret@127.0.0.1:9/x?token=zq-secret' }, dataDir: join(w.dir, 'empty'), configPath: w.configPath });
    assert.match(secret.report.steps[0]!.why, /talks to 127\.0\.0\.1:9 and not/);
    assert.doesNotMatch(JSON.stringify(secret.report), /zq-secret/);
  } finally { await w.cleanup(); }
});

test('without MOLTED_BASE_URL, and with it set to the real address, there is no such step', async () => {
  const w = await world();
  try {
    w.configure({});
    // No key, so nothing is asked of anyone.
    for (const env of [{}, { MOLTED_BASE_URL: '' }, { MOLTED_BASE_URL: 'https://mailbox.molted.email/' }]) {
      const d = await runDoctor({ env, dataDir: join(w.dir, 'empty'), configPath: w.configPath });
      assert.equal(step(d.report, 'molted_base_url'), undefined, JSON.stringify(env));
      const s = await runSetup({ env, dataDir: join(w.dir, 'empty') });
      assert.equal(step(s.report, 'molted_base_url'), undefined, JSON.stringify(env));
    }
  } finally { await w.cleanup(); }
});

test('doctor sees a monitor that runs, and after a clean stop it says so at once, not 30 seconds later', async () => {
  const tmp = tmpDir();
  const target = await startTarget();
  const fake = new FakeMolted();
  await fake.start();
  const configPath = join(tmp.dir, 'pinger.config.json');
  writeFileSync(configPath, JSON.stringify({ alertTo: 'dev@corp.io', checks: [{ id: 'a', name: 'A', url: `${target.url}/ok` }] }));
  const env = { PATH: process.env.PATH ?? '', NODE_TEST_CONTEXT: 'child', PINGER_CONFIG: configPath, PINGER_DATA_DIR: join(tmp.dir, 'data'), PINGER_HOST: '127.0.0.1', PINGER_PORT: '0', MOLTED_BASE_URL: fake.baseUrl, MOLTED_API_KEY: fake.seedKey({ plan: 'free' }) };
  const doctor = () => new Promise<{ code: number | null; report: { ready: boolean; steps: AnyStep[]; next: { step: string } | null } }>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'doctor'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('doctor did not exit')); }, 15_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        const report = JSON.parse(stdout);
        assertReadyAgrees(report, code, 'doctor');
        resolve({ code, report });
      } catch (err) { reject(err); }
    });
  });
  // The one process this test starts, stopped by its own pid.
  const monitor = spawn(process.execPath, [CLI, 'run'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    const exited = new Promise<number | null>((resolve) => monitor.on('close', resolve));
    const deadline = Date.now() + 15_000;
    let running = await doctor();
    while (step(running.report, 'daemon')?.status !== 'done') {
      assert.ok(Date.now() < deadline, 'the monitor never showed a sign of life');
      await new Promise((r) => setTimeout(r, 100));
      running = await doctor();
    }
    assert.equal(step(running.report, 'daemon')!.why, 'The monitor is running.');
    assert.equal(running.code, 0);

    monitor.kill('SIGTERM');
    assert.equal(await exited, 0, 'it stops cleanly on SIGTERM');
    const stopped = await doctor();
    const daemon = step(stopped.report, 'daemon')!;
    assert.equal(daemon.status, 'todo');
    assert.match(daemon.why, /^The monitor is not running\. It was stopped at \d{4}-\d\d-\d\dT[\d:.]+Z\.$/);
    assert.equal(stopped.code, 1);
    assert.equal(stopped.report.next!.step, 'daemon');
  } finally {
    monitor.kill('SIGKILL');
    await fake.close();
    await target.close();
    tmp.cleanup();
  }
});
