// `setup` and the config file. A config that exists and does not load is an error that
// `setup` reports. A config that does not exist yet is fine: the Molted account comes first.
// Also here: `ready` agrees with the exit code, and every `do` names a command that works.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeMolted } from './fake-molted.ts';
import { tmpDir } from './helpers.ts';
import { assertReadyAgrees, runDoctor, runSetup } from './setup-run.ts';
import { parseConfig } from '../src/config.ts';

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');

interface Report { ready: boolean; steps: Array<{ id: string; status: string; owner: string; why: string; do?: string }>; next: { step: string; owner: string; do?: string } | null }

async function place() {
  const tmp = tmpDir();
  const fake = new FakeMolted();
  await fake.start();
  const configPath = join(tmp.dir, 'pinger.config.json');
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', NODE_TEST_CONTEXT: 'child', PINGER_CONFIG: configPath, PINGER_DATA_DIR: join(tmp.dir, 'data'), MOLTED_BASE_URL: fake.baseUrl, MOLTED_API_KEY: fake.seedKey({ plan: 'free' }) };
  const config = (pub: Record<string, unknown>, header = 'Bearer ${env:API_TOKEN}') => ({
    alertTo: 'dev@example.com', public: { title: 'Acme status', ...pub },
    checks: [{ id: 'api', name: 'API', url: 'http://127.0.0.1:9/health', headers: { Authorization: header }, public: { name: 'API' } }],
  });
  const cli = (args: string[], extra: Record<string, string> = {}) => new Promise<{ code: number | null; report: Report; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`cli ${args.join(' ')} did not exit\n${stdout}\n${stderr}`)); }, 20_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        const report = JSON.parse(stdout) as Report;
        assertReadyAgrees(report, code, args.join(' '));
        resolve({ code, report, stderr });
      } catch (err) { reject(err); }
    });
  });
  return { fake, env, configPath, config, cli, write: (c: unknown) => writeFileSync(configPath, typeof c === 'string' ? c : JSON.stringify(c)), cleanup: async () => { await fake.close(); tmp.cleanup(); } };
}

const step = (r: Report, id: string) => r.steps.find((s) => s.id === id);

test('setup with no config file yet is fine: the account comes before the config', async () => {
  const p = await place();
  try {
    const r = await p.cli(['setup', '--email', 'dev@example.com']);
    assert.equal(r.code, 0, JSON.stringify(r.report));
    assert.equal(step(r.report, 'config'), undefined, 'a config that is not there yet is not an error');
    assert.equal(step(r.report, 'test_alert')?.status, 'done');
    assert.equal(r.report.ready, true);
  } finally { await p.cleanup(); }
});

test('LOAD-BEARING: setup reports a config that exists and does not load, and exits 1', async () => {
  const p = await place();
  try {
    const cases: Array<[string, unknown, Record<string, string>, RegExp]> = [
      ['a missing env value', p.config({ subscribers: { enabled: true } }), {}, /checks\[0\]\.headers\.Authorization needs the environment variable API_TOKEN, which is not set/],
      ['a logo that is not there', p.config({ logo: 'branding/missing.svg' }, 'Bearer x'), {}, /public\.logo names a file that does not exist/],
      ['an unknown field', { ...p.config({}, 'Bearer x'), colour: 'red' }, {}, /colour is not a known field/],
      ['a file that is not JSON', '{ "alertTo": ', {}, /is not valid JSON/],
    ];
    for (const [name, config, extra, expected] of cases) {
      p.write(config);
      const r = await p.cli(['setup', '--email', 'dev@example.com'], extra);
      assert.equal(r.code, 1, `${name}: ${JSON.stringify(r.report)}`);
      assert.equal(r.report.ready, false, name);
      const s = step(r.report, 'config');
      assert.ok(s, `${name}: there is a config step`);
      assert.equal(s.status, 'error', name);
      assert.equal(s.owner, 'agent', name);
      assert.match(s.why, expected, name);
      assert.ok(s.do && /check --json/.test(s.do), `${name}: the step says what to do`);
      assert.deepEqual(r.report.next, { step: 'config', owner: 'agent', do: s.do }, name);
      // Nothing that needs the config was done on a guess.
      assert.equal(step(r.report, 'subscribers'), undefined, name);
      assert.equal(step(r.report, 'test_alert'), undefined, `${name}: no test alert to an address that was guessed`);
    }
    assert.equal(p.fake.sends.length, 0);
    assert.equal(p.fake.lists.size, 0, 'no list was created for a config that did not load');
    // The error names the field and never a value from the environment.
    p.write(p.config({ subscribers: { enabled: true } }, 'Bearer ${env:API_TOKEN}'));
    const withValue = await p.cli(['setup', '--email', 'dev@example.com'], { API_TOKEN: 'tv-secret-9911', OTHER: 'x' });
    assert.equal(withValue.code, 0, 'with the value set the same config loads');
    assert.equal(step(withValue.report, 'subscribers')?.status, 'done');
    assert.ok(!JSON.stringify(withValue.report).includes('tv-secret-9911'));
  } finally { await p.cleanup(); }
});

test('a config error does not hide a step that is the developer\'s: both are in the report, and the person comes first', async () => {
  const tmp = tmpDir();
  const fake = new FakeMolted();
  await fake.start();
  try {
    // A new sign-up on a trial workspace: the person has to take the account over first.
    const r = await runSetup({ email: 'dev@corp.io', config: null, configError: 'public.logo names a file that does not exist', env: { MOLTED_BASE_URL: fake.baseUrl }, dataDir: join(tmp.dir, 'data') });
    assert.equal(r.exitCode, 2);
    assert.equal(r.report.next?.owner, 'human');
    assert.equal(r.report.steps.find((s) => s.id === 'config')?.status, 'error');
  } finally { await fake.close(); tmp.cleanup(); }
});

test('LOAD-BEARING: ready is true exactly when the exit code is 0, in the cases that used to disagree', async () => {
  const p = await place();
  try {
    // 1. setup with a subscriber step that fails: the workspace can send, and setup is not done.
    p.fake.seedList({ name: 'Acme status updates', doubleOptIn: false });
    p.write(p.config({ subscribers: { enabled: true } }, 'Bearer x'));
    const failed = await p.cli(['setup', '--email', 'dev@example.com']);
    assert.equal(failed.code, 1);
    assert.equal(step(failed.report, 'subscribers')?.status, 'error');
    assert.equal(failed.report.ready, false);
    // 2. doctor while the monitor is not running: Molted is ready, the install is not.
    p.write(p.config({}, 'Bearer x'));
    const doctor = await p.cli(['doctor']);
    assert.equal(doctor.code, 1);
    assert.equal(step(doctor.report, 'daemon')?.status, 'todo');
    assert.equal(doctor.report.ready, false);
    assert.equal((doctor.report as unknown as { molted: { readyToSend: boolean } }).molted.readyToSend, true, 'what Molted says is still in the report, under its own name');
    // 3. setup whose test alert Molted blocks.
    p.fake.forceCooldown = 1;
    const blocked = await runSetup({ email: 'other@example.com', config: null, env: p.env, dataDir: p.env.PINGER_DATA_DIR! });
    assert.equal(blocked.report.steps.find((s) => s.id === 'test_alert')?.status, 'todo');
    assert.equal(blocked.exitCode, 1);
    assert.equal(blocked.report.ready, false);
  } finally { await p.cleanup(); }
});

test('every test that runs setup or doctor goes through the check that ready agrees with the exit code', () => {
  const dir = import.meta.dirname;
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts') && f !== 'setup-run.ts')) {
    const text = readFileSync(join(dir, file), 'utf8');
    assert.doesNotMatch(text, /import \{[^}]*\b(runSetup|runDoctor)\b[^}]*\} from '\.\.\/src\/setup\.ts'/, `${file} imports runSetup or runDoctor from src. Import them from ./setup-run.ts`);
    // A file that runs the commands as child processes checks what they print.
    if (/\[?'(setup|doctor)'[,\]]/.test(text) && /spawn\(/.test(text)) assert.match(text, /assertReadyAgrees\(/, `${file} runs setup or doctor as a command and does not check ready against the exit code`);
  }
});

test('every do that names a command names one that works as written', async () => {
  const p = await place();
  try {
    const dos: string[] = [];
    const take = (r: { steps: Array<{ do?: string }> }) => { for (const s of r.steps) if (s.do) dos.push(s.do); };
    const config = parseConfig(p.config({ subscribers: { enabled: true } }, 'Bearer x'), {});
    p.write(p.config({ subscribers: { enabled: true } }, 'Bearer x'));
    const base = { env: p.env, dataDir: p.env.PINGER_DATA_DIR!, configPath: p.configPath };
    take((await runDoctor(base)).report);                                   // subscribers switched on, setup never ran
    await runSetup({ email: 'dev@example.com', config, env: p.env, dataDir: base.dataDir });
    for (const j of p.fake.journeys.values()) j.status = 'paused';
    take((await runDoctor(base)).report);                                   // the journey is not active
    p.fake.journeys.clear();
    p.fake.templates.clear();
    take((await runDoctor(base)).report);                                   // the template and the journey are gone
    p.fake.forceCooldown = 1;
    take((await runSetup({ email: 'second@example.com', config: null, env: p.env, dataDir: base.dataDir })).report);   // a blocked test alert
    take((await runDoctor({ ...base, env: { ...p.env, MOLTED_API_KEY: undefined }, dataDir: join(base.dataDir, 'empty') })).report);   // no key
    const commands = dos.flatMap((d) => [...d.matchAll(/`([^`]*src\/cli\.ts[^`]*)`/g)].map((m) => m[1]!));
    assert.ok(commands.length >= 5, `the scenarios produced commands to look at: ${JSON.stringify(dos)}`);
    for (const c of commands) {
      assert.match(c, /^node --env-file-if-exists=\.env src\/cli\.ts (setup|doctor|test-alert|check)\b/, `${c} reads .env the way the monitor does`);
      if (/ setup\b/.test(c)) assert.match(c, / setup --email <[^>]+>/, `${c} has the address setup needs`);
    }
    assert.ok(commands.some((c) => / setup --email /.test(c)), 'a subscriber step names the setup command');
    // And the command as written is one the tool takes: with an address in place of the placeholder it runs.
    p.fake.forceCooldown = 0;
    const setup = commands.find((c) => / setup --email /.test(c))!;
    const args = setup.replace(/^node --env-file-if-exists=\.env src\/cli\.ts /, '').replace(/<[^>]+>/, 'dev@example.com').split(' ');
    const ran = await p.cli(args);
    assert.equal(ran.code, 0, JSON.stringify(ran.report));
  } finally { await p.cleanup(); }
});
