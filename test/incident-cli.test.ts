// `incident publish | update | resolve | list`: publishing from the command line, for agents
// and for posts with no monitor incident behind them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { FakeMolted } from './fake-molted.ts';
import { startTarget, tmpDir } from './helpers.ts';

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');

interface Ran { code: number | null; stdout: string; stderr: string; json: () => any }

function cli(args: string[], env: Record<string, string>, timeoutMs = 20_000): Promise<Ran> {
  return new Promise((resolve, reject) => {
    // A clean environment: nothing of the developer's shell reaches the child. No Molted key: these commands need none.
    const child = spawn(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH ?? '', NODE_TEST_CONTEXT: 'child', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`cli ${args.join(' ')} did not exit in ${timeoutMs} ms\n${stdout}\n${stderr}`)); }, timeoutMs);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, json: () => JSON.parse(stdout) }); });
  });
}

const CHECKS = [
  { id: 'api', name: 'Internal API name', url: 'http://127.0.0.1:9/api', public: { name: 'API', group: 'Platform' } },
  { id: 'web', name: 'Internal web name', url: 'http://127.0.0.1:9/web', public: { name: 'Website' } },
  { id: 'cron', name: 'Internal cron name', url: 'http://127.0.0.1:9/cron' },
];

function place(config: unknown = { alertTo: 'dev@example.com', public: { title: 'Acme status' }, checks: CHECKS }) {
  const tmp = tmpDir();
  const configPath = join(tmp.dir, 'pinger.config.json');
  writeFileSync(configPath, typeof config === 'string' ? config : JSON.stringify(config));
  const dataDir = join(tmp.dir, 'data');
  const env = { PINGER_CONFIG: configPath, PINGER_DATA_DIR: dataDir };
  return { env, dataDir, dbPath: join(dataDir, 'pinger.db'), run: (...args: string[]) => cli(['incident', ...args], env), cleanup: tmp.cleanup };
}

test('--help lists the incident commands', async () => {
  const r = await cli(['--help'], {});
  assert.equal(r.code, 0);
  for (const c of ['incident publish', 'incident update', 'incident resolve', 'incident list']) assert.ok(r.stdout.includes(c), c);
});

test('incident publish, update, resolve and list: the whole life of a post, as JSON', async () => {
  const p = place();
  try {
    const made = await p.run('publish', '--check', 'api', '--impact', 'outage', '--text', 'Requests to the API fail.');
    assert.equal(made.code, 0, made.stderr);
    const post = made.json().post;
    assert.equal(made.json().ok, true);
    assert.match(post.id, /^[0-9a-f]{12}$/);
    assert.equal(post.title, 'Outage affecting API');
    assert.equal(post.impact, 'outage');
    assert.deepEqual(post.components, ['API']);
    assert.equal(post.status, 'investigating');
    assert.equal(post.open, true);
    assert.equal(post.monitorIncident, false);
    assert.equal(post.resolvedAt, null);
    assert.deepEqual(post.updates.map((u: any) => [u.status, u.text]), [['investigating', 'Requests to the API fail.']]);
    assert.match(post.updates[0].id, /^[0-9a-f]{16}$/);

    const up = await p.run('update', post.id, '--text', 'A certificate expired.');
    assert.equal(up.code, 0, up.stderr);
    assert.equal(up.json().post.status, 'identified');
    const mon = await p.run('update', post.id, '--status', 'monitoring', '--text=The new certificate is live.');
    assert.equal(mon.code, 0, mon.stderr);
    assert.equal(mon.json().post.status, 'monitoring');
    assert.equal(mon.json().post.updates.length, 3);

    const listed = await p.run('list', '--json');
    assert.equal(listed.code, 0);
    assert.deepEqual(listed.json().posts.map((x: any) => [x.id, x.open, x.status]), [[post.id, true, 'monitoring']]);
    const table = await p.run('list');
    assert.equal(table.code, 0);
    assert.ok(table.stdout.includes(post.id) && table.stdout.includes('Outage affecting API') && /open/.test(table.stdout));

    const done = await p.run('resolve', post.id);
    assert.equal(done.code, 0, done.stderr);
    assert.equal(done.json().post.open, false);
    assert.equal(done.json().post.status, 'resolved');
    assert.ok(done.json().post.resolvedAt);
    assert.equal(done.json().post.updates.at(-1).text, 'This incident is resolved.');
    assert.deepEqual((await p.run('list', '--json')).json().posts.map((x: any) => [x.id, x.open]), [[post.id, false]]);
    // Nothing internal in what the commands print about a post.
    for (const r of [made, up, mon, done, listed, table]) assert.ok(!/Internal/.test(r.stdout), 'the internal check name is not part of a post');
  } finally { p.cleanup(); }
});

test('incident publish takes a title, several checks, and cleans the text', async () => {
  const p = place();
  try {
    const r = await p.run('publish', '--check', 'web', '--check', 'api', '--impact', 'degraded', '--title', '  Slow   everywhere ', '--text', 'Pages\u0007 are\tslow. <b>Sorry</b>');
    assert.equal(r.code, 0, r.stderr);
    const post = r.json().post;
    assert.equal(post.title, 'Slow everywhere');
    assert.deepEqual(post.components, ['API', 'Website'], 'public names in config order');
    assert.equal(post.updates[0].text, 'Pages are slow. <b>Sorry</b>');
    const plain = await p.run('publish', '--check', 'web', '--impact', 'outage');
    assert.equal(plain.json().post.updates[0].text, 'We are investigating an issue with Website.');
    const list = (await p.run('list', '--json')).json().posts;
    assert.equal(list.length, 2);
  } finally { p.cleanup(); }
});

test('incident commands exit 1 with a reason, and post nothing, when something is wrong', async () => {
  const p = place();
  try {
    const ok = await p.run('publish', '--check', 'api', '--impact', 'outage');
    const id = ok.json().post.id as string;
    const bad: Array<[string[], string]> = [
      [[], 'usage'],
      [['explode'], 'usage'],
      [['publish'], 'check_required'],
      [['publish', '--check', 'nope', '--impact', 'outage'], 'unknown_check'],
      [['publish', '--check', 'cron', '--impact', 'outage'], 'check_not_public'],
      [['publish', '--check', 'web'], 'impact_required'],
      [['publish', '--check', 'web', '--impact', 'catastrophe'], 'bad_impact'],
      [['publish', '--check', 'web', '--impact', 'outage', '--text', 'x'.repeat(501)], 'text_too_long'],
      [['publish', '--check', 'web', '--impact', 'outage', '--title', 't'.repeat(121)], 'title_too_long'],
      [['update'], 'id_required'],
      [['update', id], 'text_required'],
      [['update', id, '--text', ' \u0007 '], 'text_required'],
      [['update', id, '--status', 'resolved', '--text', 'x'], 'bad_status'],
      [['update', id, '--status', 'nonsense', '--text', 'x'], 'bad_status'],
      [['update', 'ffffffffffff', '--text', 'x'], 'not_found'],
      [['update', '../../etc/passwd', '--text', 'x'], 'not_found'],
      [['resolve'], 'id_required'],
      [['resolve', 'ffffffffffff'], 'not_found'],
      [['resolve', id, '--text', 'x'.repeat(501)], 'text_too_long'],
    ];
    for (const [args, code] of bad) {
      const r = await p.run(...args);
      assert.equal(r.code, 1, `${args.join(' ')} should exit 1`);
      assert.equal(r.json().ok, false, args.join(' '));
      assert.equal(r.json().error, code, args.join(' '));
      assert.ok(r.json().message.length > 10 && r.stderr.includes(r.json().message), 'the reason is on stderr too');
    }
    const after = (await p.run('list', '--json')).json().posts;
    assert.equal(after.length, 1, 'none of those posted anything');
    assert.equal(after[0].updates.length, 1);
    // A resolved post takes no more updates.
    assert.equal((await p.run('resolve', id)).code, 0);
    for (const args of [['update', id, '--text', 'late'], ['resolve', id]]) {
      const r = await p.run(...args);
      assert.equal(r.code, 1);
      assert.equal(r.json().error, 'already_resolved');
    }
  } finally { p.cleanup(); }
});

test('incident commands refuse a config without a public section, and a broken config', async () => {
  const a = place({ alertTo: 'dev@example.com', checks: [{ id: 'api', name: 'API', url: 'http://127.0.0.1:9/' }] });
  try {
    const r = await a.run('publish', '--check', 'api', '--impact', 'outage');
    assert.equal(r.code, 1);
    assert.equal(r.json().error, 'no_public_section');
    assert.equal((await a.run('list', '--json')).code, 0, 'list still works and is empty');
  } finally { a.cleanup(); }
  const b = place('{ not json');
  try {
    const r = await b.run('publish', '--check', 'api', '--impact', 'outage');
    assert.equal(r.code, 1);
    assert.equal(r.json().error, 'config_invalid');
  } finally { b.cleanup(); }
});

test('incident publish for a check with an open monitor incident links to it, takes its impact, and is not duplicated', async () => {
  const p = place();
  try {
    const store = new Store(p.dbPath);
    const inc = store.openIncident('api', 'slow', 'Internal API name', Date.now() - 60_000);
    store.close();
    const r = await p.run('publish', '--check', 'api');
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json().post.impact, 'degraded', 'a slow incident is a degraded post');
    assert.equal(r.json().post.monitorIncident, true);
    assert.ok(!r.stdout.includes(inc.ref), 'the monitor ref is not part of the output');
    const again = await p.run('publish', '--check', 'api');
    assert.equal(again.code, 1);
    assert.equal(again.json().error, 'already_open');
    assert.ok(again.json().message.includes(r.json().post.id), 'the answer names the post that is already open');
    const check = new Store(p.dbPath);
    assert.equal(check.openPosts().length, 1);
    assert.equal(check.openPostForIncident(inc.id)!.publicId, r.json().post.id);
    check.close();
  } finally { p.cleanup(); }
});

// ---- beside a running daemon --------------------------------------------------------

test('a post made from the CLI while the daemon runs shows on its public page, and parallel writers do not corrupt the database', async () => {
  const tmp = tmpDir();
  const target = await startTarget();
  const fake = new FakeMolted();
  await fake.start();
  const configPath = join(tmp.dir, 'pinger.config.json');
  const dataDir = join(tmp.dir, 'data');
  writeFileSync(configPath, JSON.stringify({
    alertTo: 'dev@example.com', defaults: { intervalSeconds: 10 }, public: { title: 'Acme status' },
    checks: [{ id: 'api', name: 'Internal API name', url: `${target.url}/health`, public: { name: 'API' } }, { id: 'web', name: 'Internal web name', url: `${target.url}/web`, public: { name: 'Website' } }],
  }));
  const env = { PINGER_CONFIG: configPath, PINGER_DATA_DIR: dataDir };
  const daemon = spawn(process.execPath, [CLI, 'run'], {
    env: { PATH: process.env.PATH ?? '', NODE_TEST_CONTEXT: 'child', ...env, PINGER_HOST: '127.0.0.1', PINGER_PORT: '0', PINGER_PUBLIC_PORT: '0', MOLTED_BASE_URL: fake.baseUrl, MOLTED_API_KEY: fake.seedKey() },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  daemon.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise<number | null>((resolve) => daemon.on('close', resolve));
  const until = async (what: string, cond: () => boolean | Promise<boolean>, ms = 20_000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (await cond()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`timed out waiting for ${what}\n${stderr}`);
  };
  try {
    await until('the public listener', () => /"event":"public_started"/.test(stderr));
    const publicUrl = /"event":"public_started","url":"(http:\/\/127\.0\.0\.1:\d+)"/.exec(stderr)![1]!;
    const status = async () => (await (await fetch(`${publicUrl}/api/status`)).json()) as { incidents: Array<{ id: string; title: string; resolvedAt: string | null; updates: unknown[] }>; groups: Array<{ components: Array<{ name: string; state: string }> }> };
    await until('the first results', async () => (await status()).groups.flatMap((g) => g.components).every((c) => c.state === 'operational'));
    assert.deepEqual((await status()).incidents, []);

    // One post from another process. It shows within the listener's normal refresh (5 seconds).
    const made = await cli(['incident', 'publish', '--check', 'api', '--impact', 'outage', '--title', 'Made beside the daemon'], env);
    assert.equal(made.code, 0, made.stderr);
    const id = made.json().post.id as string;
    await until('the post on the public page', async () => (await status()).incidents.some((i) => i.id === id), 10_000);
    const s = await status();
    assert.equal(s.groups.flatMap((g) => g.components).find((c) => c.name === 'API')!.state, 'outage', 'the monitor sees the check up, and the open post still counts');
    assert.match(await (await fetch(`${publicUrl}/`)).text(), /Made beside the daemon/);

    // Many writers at once, beside the daemon that writes results and a heartbeat the whole time.
    const jobs: Array<Promise<Ran>> = [];
    for (let i = 0; i < 6; i++) jobs.push(cli(['incident', 'update', id, '--text', `Parallel update ${i}`], env));
    for (let i = 0; i < 6; i++) jobs.push(cli(['incident', 'publish', '--check', 'web', '--impact', 'degraded', '--title', `Parallel post ${i}`], env));
    const results = await Promise.all(jobs);
    for (const r of results) assert.equal(r.code, 0, r.stderr);
    await until('every parallel write on the page', async () => {
      const now = await status();
      return now.incidents.length === 7 && now.incidents.find((i) => i.id === id)!.updates.length === 7;
    }, 10_000);
    const done = await cli(['incident', 'resolve', id], env);
    assert.equal(done.code, 0, done.stderr);
    await until('the resolve on the page', async () => (await status()).incidents.find((i) => i.id === id)!.resolvedAt !== null, 10_000);

    daemon.kill('SIGTERM');
    assert.equal(await exited, 0);
    const db = new DatabaseSync(join(dataDir, 'pinger.db'));
    assert.deepEqual((db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>).map((r) => r.integrity_check), ['ok']);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM public_posts').get() as { n: number }).n, 7);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM public_post_updates').get() as { n: number }).n, 1 + 6 + 6 + 1);
    assert.equal((db.prepare('SELECT COUNT(DISTINCT update_id) AS n FROM public_post_updates').get() as { n: number }).n, 14);
    db.close();
    assert.doesNotMatch(stderr, /loop_error/, 'the daemon never tripped over a writer');
  } finally {
    daemon.kill('SIGKILL');
    await exited;
    await fake.close();
    await target.close();
    tmp.cleanup();
  }
});
