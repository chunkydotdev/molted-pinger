import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeMolted } from './fake-molted.ts';
import { startTarget, tmpDir } from './helpers.ts';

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
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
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
