// The subscriber slice through the real commands: `setup`, `incident publish`, `incident undo`
// and the `run` daemon, each as a child process against the fake Molted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeMolted } from './fake-molted.ts';
import { startTarget, tmpDir } from './helpers.ts';
import { assertReadyAgrees } from './setup-run.ts';
import { Store } from '../src/store.ts';

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');

interface Ran { code: number | null; stdout: string; stderr: string; json: () => any }

async function place(subscribers: Record<string, unknown> | undefined) {
  const tmp = tmpDir();
  const target = await startTarget();
  const fake = new FakeMolted();
  await fake.start();
  const configPath = join(tmp.dir, 'pinger.config.json');
  const configure = (subs: Record<string, unknown> | undefined) => writeFileSync(configPath, JSON.stringify({
    alertTo: 'dev@example.com',
    public: { title: 'Acme status', pageUrl: 'https://status.acme.example/', ...(subs ? { subscribers: subs } : {}) },
    checks: [{ id: 'api', name: 'Internal API name', url: `${target.url}/health`, public: { name: 'API' } }],
  }));
  configure(subscribers);
  // A clean environment: nothing of the developer's shell reaches the child.
  const env = {
    PATH: process.env.PATH ?? '', NODE_TEST_CONTEXT: 'child', PINGER_CONFIG: configPath, PINGER_DATA_DIR: join(tmp.dir, 'data'),
    PINGER_HOST: '127.0.0.1', PINGER_PORT: '0', PINGER_PUBLIC_PORT: '0', MOLTED_BASE_URL: fake.baseUrl, MOLTED_API_KEY: fake.seedKey(),
  };
  const children: Array<ReturnType<typeof spawn>> = [];
  const cli = (...args: string[]): Promise<Ran> => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`cli ${args.join(' ')} did not exit\n${stdout}\n${stderr}`)); }, 20_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        if (args[0] === 'setup' || args[0] === 'doctor') assertReadyAgrees(JSON.parse(stdout), code, args.join(' '));
        resolve({ code, stdout, stderr, json: () => JSON.parse(stdout) });
      } catch (err) { reject(err); }
    });
  });
  const run = (extra: Record<string, string> = {}) => {
    const child = spawn(process.execPath, [CLI, 'run'], { env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let stderr = '';
    child.stderr!.on('data', (d) => { stderr += d; });
    const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
    const until = async (what: string, cond: () => boolean | Promise<boolean>) => {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        if (await cond()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`timed out waiting for ${what}\n${stderr}`);
    };
    return { stderr: () => stderr, until, stop: async () => { child.kill('SIGTERM'); return exited; } };
  };
  return {
    fake, cli, run, configure, dbPath: join(tmp.dir, 'data', 'pinger.db'),
    cleanup: async () => {
      for (const c of children) c.kill('SIGKILL');
      await fake.close();
      await target.close();
      tmp.cleanup();
    },
  };
}

test('--help names incident undo and PINGER_TRUST_PROXY', async () => {
  const p = await place(undefined);
  try {
    const r = await p.cli('--help');
    assert.equal(r.code, 0);
    for (const s of ['incident undo <post id>', 'PINGER_TRUST_PROXY']) assert.ok(r.stdout.includes(s), s);
  } finally { await p.cleanup(); }
});

test('incident undo from the command line, on a page without subscribers', async () => {
  const p = await place(undefined);
  try {
    const made = await p.cli('incident', 'publish', '--check', 'api', '--impact', 'outage', '--text', 'Wrong window.');
    assert.equal(made.code, 0, made.stderr);
    assert.equal('notices' in made.json(), false, 'no subscribers, so nothing is said about notices');
    const id = made.json().post.id as string;
    const up = await p.cli('incident', 'update', id, '--text', 'Second.');
    assert.equal(up.code, 0);

    const one = await p.cli('incident', 'undo', id);
    assert.equal(one.code, 0, one.stderr);
    assert.deepEqual(one.json().removed, { post: id, title: 'Outage affecting API', status: 'identified', text: 'Second.', wholePost: false, reopened: false });
    assert.equal(one.json().notices.sent, 0);
    assert.deepEqual((await p.cli('incident', 'list', '--json')).json().posts.map((x: any) => x.updates.length), [1]);
    const two = await p.cli('incident', 'undo', id);
    assert.equal(two.json().removed.wholePost, true);
    assert.deepEqual((await p.cli('incident', 'list', '--json', '--all')).json().posts, []);

    const gone = await p.cli('incident', 'undo', id);
    assert.equal(gone.code, 1);
    assert.equal(gone.json().error, 'not_found');
    assert.equal((await p.cli('incident', 'undo')).json().error, 'id_required');
    assert.equal((await p.cli('incident', 'undo', '../../etc/passwd')).json().error, 'not_found');
    assert.equal(p.fake.requests.length, 0, 'none of this talks to Molted');
  } finally { await p.cleanup(); }
});

test('END TO END: setup, a subscribe on the running page, a publish and its notices, and no address in the log of the daemon', async () => {
  const p = await place({ enabled: true, holdSeconds: 0 });
  try {
    const setup = await p.cli('setup', '--email', 'dev@example.com');
    assert.equal(setup.code, 0, setup.stdout);
    assert.equal(setup.json().steps.find((s: any) => s.id === 'subscribers').status, 'done');
    const [list] = [...p.fake.lists.values()];
    for (const who of ['zq-reader-one@example.com', 'zq-reader-two@example.com']) p.fake.seedSubscriber(list!.id, who);
    p.fake.clickUnsubscribe('zq-reader-two@example.com');

    // Published before the monitor starts, with a hold of zero: the first pass of the daemon sends it.
    const made = await p.cli('incident', 'publish', '--check', 'api', '--impact', 'degraded', '--text', 'Slow answers.');
    assert.equal(made.code, 0, made.stderr);
    assert.match(made.json().notices, /^Subscribers get this by email now, at about \d{4}-\d\d-\d\d \d\d:\d\d UTC\. .* Run incident undo with the post id before then to take it back and send nothing\.$/);

    const daemon = p.run({ PINGER_TRUST_PROXY: '1' });
    await daemon.until('the public page', () => /"event":"public_started"/.test(daemon.stderr()));
    assert.match(daemon.stderr(), /"event":"public_started".*"subscribers":"on"/);
    const url = /"event":"public_started","url":"(http:\/\/127\.0\.0\.1:\d+)"/.exec(daemon.stderr())![1]!;
    await daemon.until('the notice', () => p.fake.queued().some((s) => s.recipientEmail === 'zq-reader-one@example.com'));
    await daemon.until('the suppressed reader to be taken off the list', () => p.fake.subscription(list!.id, 'zq-reader-two@example.com')!.status === 'unsubscribed');
    assert.equal(p.fake.sends.filter((s) => s.recipientEmail === 'zq-reader-two@example.com' && s.status === 'queued').length, 0);

    // The running page has the box, and it works. Six visitors behind the proxy, one of them twice.
    assert.match(await (await fetch(`${url}/`)).text(), /<form method="post" action="\/subscribe">/);
    const post = (email: string, ip: string) => fetch(`${url}/subscribe`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': ip }, body: new URLSearchParams({ email }) });
    for (let i = 0; i < 6; i++) assert.equal((await post(`zq-visitor-${i}@example.com`, `10.1.1.${i}`)).status, 200);
    assert.equal((await post('zq-visitor-0@example.com', '10.1.1.99')).status, 200);
    await daemon.until('the subscribe calls', () => p.fake.subscriptions.filter((s) => s.email.startsWith('zq-visitor-')).length === 5);
    assert.equal(p.fake.confirmations.length, 5, 'confirmationsPerHour is 5, and the sixth visitor was told the same');
    assert.ok(p.fake.pressConfirm('zq-visitor-0@example.com'));

    assert.equal(await daemon.stop(), 0);
    const log = daemon.stderr();
    assert.doesNotMatch(log, /zq-|@example\.com/, 'no address in the log of the daemon');
    for (const id of [list!.id, ...p.fake.templates.keys(), ...p.fake.journeys.keys()]) assert.ok(!log.includes(id), 'and no id of the list, the template or the journey');
    for (const event of ['notices_queued', 'notices_dropped', 'subscribe_forwarded']) assert.ok(log.includes(`"event":"${event}"`), `the log has a ${event} line`);
  } finally { await p.cleanup(); }
});

test('run with subscribers switched off again cancels what was waiting, and the page has no box', async () => {
  const p = await place({ enabled: true, holdSeconds: 3600 });
  try {
    assert.equal((await p.cli('setup', '--email', 'dev@example.com')).code, 0);
    const [list] = [...p.fake.lists.values()];
    p.fake.seedSubscriber(list!.id, 'zq-reader-one@example.com');
    assert.equal((await p.cli('incident', 'publish', '--check', 'api', '--impact', 'degraded')).code, 0);
    const waiting = () => {
      const store = new Store(p.dbPath);
      try { return store.unannouncedUpdates().length; } finally { store.close(); }
    };
    assert.equal(waiting(), 1, 'inside its hold');

    // The owner switches subscribers off and starts the monitor.
    p.configure({ enabled: false });
    const daemon = p.run();
    await daemon.until('the public page', () => /"event":"public_started"/.test(daemon.stderr()));
    assert.match(daemon.stderr(), /"event":"notices_retired","cancelled":0,"stamped":1/);
    assert.match(daemon.stderr(), /"event":"public_started".*"subscribers":"off"/);
    const url = /"event":"public_started","url":"(http:\/\/127\.0\.0\.1:\d+)"/.exec(daemon.stderr())![1]!;
    assert.doesNotMatch(await (await fetch(`${url}/`)).text(), /<form|ubscribe/);
    const res = await fetch(`${url}/subscribe`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=zq-visitor%40example.com' });
    assert.equal(res.status, 405);
    assert.equal(await daemon.stop(), 0);
    assert.equal(waiting(), 0, 'switching them on again later will not send it');
    assert.equal(p.fake.sends.filter((s) => s.templateId.startsWith('_pinger-notice-')).length, 0);
    assert.equal(p.fake.subscriptions.length, 1);
  } finally { await p.cleanup(); }
});
