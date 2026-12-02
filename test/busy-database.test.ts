// Found by a failing CI run: doctor, started while the monitor was creating its database,
// printed nothing at all and exited 1. Two rules follow. Opening the database waits for
// another process instead of failing, and setup and doctor always print a report.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDir } from './helpers.ts';
import { assertReadyAgrees } from './setup-run.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const STORE = fileURLToPath(new URL('../src/store.ts', import.meta.url));

function runNode(args: string[], env: Record<string, string>): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], { env: { PATH: process.env.PATH ?? '', NODE_TEST_CONTEXT: 'child', ...env }, stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('child did not exit')); }, 20_000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout }); });
  });
}

test('LOAD-BEARING: opening the database waits while another process holds it, and then works', async () => {
  const tmp = tmpDir();
  try {
    const path = join(tmp.dir, 'pinger.db');
    // A brand new file held exclusively by this process, as a monitor creating its tables holds it.
    const holder = new DatabaseSync(path);
    holder.exec('BEGIN EXCLUSIVE; CREATE TABLE held (x INTEGER);');
    const opener = runNode(['-e', `import(${JSON.stringify(STORE)}).then(({ Store }) => { const s = new Store(${JSON.stringify(path)}); s.setMeta('opened', 1); s.close(); process.stdout.write('opened'); })`], {});
    await new Promise((r) => setTimeout(r, 700));
    holder.exec('COMMIT');
    holder.close();
    const out = await opener;
    assert.equal(out.stdout, 'opened', 'the second process waited for the lock and then opened the database');
    assert.equal(out.code, 0);
  } finally { tmp.cleanup(); }
});

for (const command of ['doctor', 'setup']) {
  test(`LOAD-BEARING: ${command} prints a report even when the database cannot be opened`, async () => {
    const tmp = tmpDir();
    try {
      const dataDir = join(tmp.dir, 'data');
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(join(dataDir, 'pinger.db'), 'this is not a database, and it is long enough to be read as a header of one');
      writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({ apiKey: 'mm_test_unused', baseUrl: 'http://127.0.0.1:9', email: 'dev@corp.io', createdAt: '2026-12-01T00:00:00.000Z' }));
      const configPath = join(tmp.dir, 'pinger.config.json');
      writeFileSync(configPath, JSON.stringify({ alertTo: 'dev@corp.io', public: { title: 'T', subscribers: { enabled: true } }, checks: [{ id: 'a', name: 'A', url: 'http://127.0.0.1:9/', public: { name: 'A' } }] }));
      const out = await runNode([CLI, command, ...(command === 'setup' ? ['--email', 'dev@corp.io'] : [])], { PINGER_CONFIG: configPath, PINGER_DATA_DIR: dataDir, MOLTED_BASE_URL: 'http://127.0.0.1:9' });
      assert.notEqual(out.stdout.trim(), '', 'something was printed');
      const report = JSON.parse(out.stdout) as { ready: boolean; steps: Array<{ id: string; status: string; owner: string; why: string; do?: string }>; next: { step: string } | null };
      assertReadyAgrees(report, out.code, command);
      assert.equal(report.ready, false);
      assert.notEqual(out.code, 0);
      assert.ok(report.steps.some((s) => s.status === 'error'), 'a step says what went wrong');
      assert.ok(report.next, 'and next points at it');
      assert.ok(!out.stdout.includes('mm_test_unused'), 'the key is never printed');
    } finally { tmp.cleanup(); }
  });
}
