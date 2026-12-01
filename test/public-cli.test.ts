// `run` and the public listener: off without a `public` section, on with one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeMolted } from './fake-molted.ts';
import { closedPort, startTarget, tmpDir } from './helpers.ts';

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');

interface Running {
  stderr: () => string;
  until: (what: string, cond: () => boolean | Promise<boolean>) => Promise<void>;
  exited: Promise<number | null>;
  stop: () => Promise<void>;
}

async function withRun(config: unknown, env: Record<string, string>, body: (r: Running, fake: FakeMolted) => Promise<void>): Promise<void> {
  const tmp = tmpDir();
  const target = await startTarget();
  const fake = new FakeMolted();
  await fake.start();
  const configPath = join(tmp.dir, 'pinger.config.json');
  writeFileSync(configPath, JSON.stringify(config).replaceAll('TARGET', target.url));
  // A clean environment: nothing of the developer's shell reaches the child.
  const child = spawn(process.execPath, [CLI, 'run'], {
    env: {
      PATH: process.env.PATH ?? '', NODE_TEST_CONTEXT: 'child', PINGER_CONFIG: configPath, PINGER_DATA_DIR: join(tmp.dir, 'data'),
      PINGER_HOST: '127.0.0.1', PINGER_PORT: '0', PINGER_PASSWORD: 'pw-for-test', MOLTED_BASE_URL: fake.baseUrl, MOLTED_API_KEY: fake.seedKey(), ...env,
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
    await body({ stderr: () => stderr, until, exited, stop: async () => { child.kill('SIGTERM'); await exited; } }, fake);
  } finally {
    child.kill('SIGKILL');
    await exited;
    await fake.close();
    await target.close();
    tmp.cleanup();
  }
}

const refused = async (port: number): Promise<boolean> => {
  try {
    await fetch(`http://127.0.0.1:${port}/healthz`);
    return false;
  } catch {
    return true;
  }
};

test('run without a public section opens no public listener and logs nothing new', async () => {
  const port = await closedPort();
  await withRun({ alertTo: 'dev@example.com', checks: [{ id: 'api', name: 'API health', url: 'TARGET/health' }] }, { PINGER_PUBLIC_PORT: String(port), PINGER_PUBLIC_HOST: '127.0.0.1' }, async (r) => {
    await r.until('the started line', () => /"event":"started"/.test(r.stderr()));
    // Give a listener that should not exist the time to come up.
    await new Promise((res) => setTimeout(res, 300));
    assert.ok(await refused(port), 'nothing listens on the public port');
    assert.doesNotMatch(r.stderr(), /public/);
    await r.stop();
    assert.equal(await r.exited, 0);
    assert.doesNotMatch(r.stderr(), /public/);
  });
});

test('run with a public section serves the public page without a password, beside the private one', async () => {
  const config = {
    alertTo: 'dev@example.com', defaults: { failAfter: 1 }, public: { title: 'Acme status' },
    checks: [{ id: 'int-api', name: 'Internal API name', url: 'TARGET/health', public: { name: 'API' } }, { id: 'int-cron', name: 'Internal cron name', url: 'TARGET/cron' }],
  };
  await withRun(config, { PINGER_PUBLIC_PORT: '0' }, async (r) => {
    await r.until('the public_started line', () => /"event":"public_started"/.test(r.stderr()));
    const privateUrl = /"event":"started","url":"(http:\/\/127\.0\.0\.1:\d+)"/.exec(r.stderr())![1]!;
    const publicUrl = /"event":"public_started","url":"(http:\/\/127\.0\.0\.1:\d+)"/.exec(r.stderr())![1]!;
    assert.notEqual(privateUrl, publicUrl);
    assert.equal((await fetch(`${privateUrl}/api/status`)).status, 401, 'the private page keeps its password');
    let json: { overall: { state: string }; groups: Array<{ components: Array<{ name: string; state: string }> }> } | null = null;
    await r.until('the first public result', async () => {
      const res = await fetch(`${publicUrl}/api/status`);
      assert.equal(res.status, 200, 'no password on the public listener');
      json = (await res.json()) as typeof json;
      return json!.groups[0]!.components[0]!.state === 'operational';
    });
    assert.deepEqual(json!.groups.flatMap((g) => g.components.map((c) => c.name)), ['API']);
    const page = await (await fetch(`${publicUrl}/`)).text();
    assert.match(page, /Acme status/);
    assert.ok(!/Internal|int-api|int-cron|dev@example\.com/.test(page + JSON.stringify(json)), 'nothing internal on the public side');
    assert.equal((await fetch(`${publicUrl}/healthz`)).status, 200);
    const port = Number(new URL(publicUrl).port);
    await r.stop();
    assert.equal(await r.exited, 0);
    assert.ok(await refused(port), 'the public listener closes with the process');
    assert.ok(!r.stderr().includes('pw-for-test'));
  });
});

test('run refuses a public port that is not a port, or the same as the private one', async () => {
  const config = { alertTo: 'dev@example.com', public: { title: 'Acme status' }, checks: [{ id: 'api', name: 'API', url: 'TARGET/health', public: { name: 'API' } }] };
  await withRun(config, { PINGER_PUBLIC_PORT: 'eighty' }, async (r) => {
    assert.equal(await r.exited, 1);
    assert.match(r.stderr(), /PINGER_PUBLIC_PORT must be a port number/);
    assert.doesNotMatch(r.stderr(), /"event":"started"/);
  });
  const port = await closedPort();
  await withRun(config, { PINGER_PORT: String(port), PINGER_PUBLIC_PORT: String(port) }, async (r) => {
    assert.equal(await r.exited, 1);
    assert.match(r.stderr(), /PINGER_PUBLIC_PORT must differ from PINGER_PORT/);
    assert.doesNotMatch(r.stderr(), /"event":"started"/);
  });
});
