import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeMolted } from './fake-molted.ts';
import { startTarget, tmpDir } from './helpers.ts';
import { assertReadyAgrees } from './setup-run.ts';

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');

function cli(args: string[], env: Record<string, string>, timeoutMs = 15_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // A clean environment: nothing of the developer's shell (keys, config paths) reaches the child.
    const child = spawn(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH ?? '', NODE_TEST_CONTEXT: 'child', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`cli ${args.join(' ')} did not exit in ${timeoutMs} ms\n${stdout}\n${stderr}`)); }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      // Every setup and doctor run of this file: ready and the exit code agree.
      try {
        if (args[0] === 'setup' || args[0] === 'doctor') assertReadyAgrees(JSON.parse(stdout), code, args.join(' '));
        resolve({ code, stdout, stderr });
      } catch (err) { reject(err); }
    });
  });
}

test('--help lists the commands and exits 0', async () => {
  const r = await cli(['--help'], {});
  assert.equal(r.code, 0);
  for (const c of ['setup', 'doctor', 'run', 'check', 'test-alert']) assert.match(r.stdout, new RegExp(`\\b${c}\\b`));
});

test('an unknown command exits 1', async () => {
  const r = await cli(['explode'], {});
  assert.equal(r.code, 1);
});

test('run refuses a non-loopback bind without PINGER_PASSWORD and exits 1', async () => {
  const tmp = tmpDir();
  const fake = new FakeMolted();
  await fake.start();
  try {
    const configPath = join(tmp.dir, 'pinger.config.json');
    writeFileSync(configPath, JSON.stringify({ alertTo: 'dev@example.com', checks: [{ id: 'a', name: 'A', url: 'http://127.0.0.1:9/' }] }));
    const env = { PINGER_CONFIG: configPath, PINGER_DATA_DIR: join(tmp.dir, 'data'), PINGER_PORT: '0', MOLTED_BASE_URL: fake.baseUrl, MOLTED_API_KEY: fake.seedKey() };
    const r = await cli(['run'], { ...env, PINGER_HOST: '0.0.0.0' });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /PINGER_PASSWORD/);
    assert.equal(fake.requests.length, 0, 'it refused before doing anything');
    const empty = await cli(['run'], { ...env, PINGER_HOST: '0.0.0.0', PINGER_PASSWORD: '' });
    assert.equal(empty.code, 1);
  } finally { await fake.close(); tmp.cleanup(); }
});

test('check --json runs every check once, sends nothing and exits 0 or 1', async () => {
  const tmp = tmpDir();
  const target = await startTarget();
  const fake = new FakeMolted();
  await fake.start();
  try {
    const configPath = join(tmp.dir, 'pinger.config.json');
    writeFileSync(configPath, JSON.stringify({ alertTo: 'dev@example.com', checks: [{ id: 'a', name: 'A', url: `${target.url}/ok`, headers: { 'X-Key': '${env:A_KEY}' } }] }));
    const env = { PINGER_CONFIG: configPath, PINGER_DATA_DIR: join(tmp.dir, 'data'), MOLTED_BASE_URL: fake.baseUrl, A_KEY: 'sek-cli-123' };
    const ok = await cli(['check', '--json'], env);
    assert.equal(ok.code, 0, ok.stderr);
    const out = JSON.parse(ok.stdout);
    assert.equal(out.results[0].id, 'a');
    assert.equal(out.results[0].result, 'ok');
    assert.ok(!ok.stdout.includes('sek-cli-123') && !ok.stderr.includes('sek-cli-123'));
    target.mode = { status: 500, body: '', delayMs: 0 };
    const bad = await cli(['check', '--json'], env);
    assert.equal(bad.code, 1);
    assert.equal(JSON.parse(bad.stdout).results[0].result, 'fail');
    assert.equal(fake.requests.length, 0);

    const missing = await cli(['check', '--json'], { ...env, A_KEY: '' });
    assert.equal(missing.code, 1);
    assert.match(missing.stderr + missing.stdout, /A_KEY/);
  } finally { await fake.close(); await target.close(); tmp.cleanup(); }
});

test('setup prints JSON and uses exit code 2 while it waits on the human', async () => {
  const tmp = tmpDir();
  const fake = new FakeMolted();
  await fake.start();
  try {
    const env = { PINGER_CONFIG: join(tmp.dir, 'none.json'), PINGER_DATA_DIR: join(tmp.dir, 'data'), MOLTED_BASE_URL: fake.baseUrl };
    const r = await cli(['setup', '--email', 'dev@corp.io'], env);
    assert.equal(r.code, 2, r.stderr);
    const report = JSON.parse(r.stdout);
    assert.equal(report.ready, false);
    assert.equal(report.next.owner, 'human');
    const noEmail = await cli(['setup'], { ...env, PINGER_DATA_DIR: join(tmp.dir, 'other') });
    assert.equal(noEmail.code, 1);
    assert.equal(JSON.parse(noEmail.stdout).ready, false);
    fake.completeTakeover();
    const done = await cli(['setup', '--email', 'dev@corp.io'], env);
    assert.equal(done.code, 0, done.stdout);
    const alert = await cli(['test-alert', '--json'], { ...env, PINGER_CONFIG: join(tmp.dir, 'c.json') });
    assert.equal(alert.code, 1, 'test-alert needs a config for alertTo');
  } finally { await fake.close(); tmp.cleanup(); }
});

test('run: checks, alerts through Molted, serves the page with auth, and stops cleanly on SIGTERM', async () => {
  const tmp = tmpDir();
  const target = await startTarget();
  const fake = new FakeMolted();
  await fake.start();
  target.mode = { status: 500, body: 'boom', delayMs: 0 };
  const configPath = join(tmp.dir, 'pinger.config.json');
  writeFileSync(configPath, JSON.stringify({ alertTo: 'dev@example.com', defaults: { failAfter: 1 }, checks: [{ id: 'api', name: 'API health', url: `${target.url}/health` }] }));
  const child = spawn(process.execPath, [CLI, 'run'], {
    env: {
      PATH: process.env.PATH ?? '', NODE_TEST_CONTEXT: 'child', PINGER_CONFIG: configPath, PINGER_DATA_DIR: join(tmp.dir, 'data'),
      PINGER_HOST: '127.0.0.1', PINGER_PORT: '0', PINGER_PASSWORD: 'pw-for-test', MOLTED_BASE_URL: fake.baseUrl, MOLTED_API_KEY: fake.seedKey(),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
  const until = async (what: string, cond: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (await cond()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timed out waiting for ${what}\n${stderr}`);
  };
  try {
    await until('the started line', () => /"event":"started"/.test(stderr));
    const url = /"url":"(http:\/\/127\.0\.0\.1:\d+)"/.exec(stderr)![1]!;
    await until('the alert', () => fake.queued().length === 1);
    assert.match(String(fake.queued()[0]!.payload.subject), /^\[down\] API health #/);
    assert.equal((await fetch(`${url}/api/status`)).status, 401);
    const auth = { authorization: `Basic ${Buffer.from('x:pw-for-test').toString('base64')}` };
    const status = (await (await fetch(`${url}/api/status`, { headers: auth })).json()) as { checks: Array<{ status: string }>; incidents: unknown[]; alerting: { moltedReady: boolean } };
    assert.equal(status.checks[0]!.status, 'down');
    assert.equal(status.incidents.length, 1);
    assert.equal(status.alerting.moltedReady, true);
    assert.equal((await fetch(`${url}/healthz`)).status, 200);
    child.kill('SIGTERM');
    assert.equal(await exited, 0);
    assert.ok(!stderr.includes('pw-for-test'));
  } finally {
    child.kill('SIGKILL');
    await exited;
    await fake.close();
    await target.close();
    tmp.cleanup();
  }
});
