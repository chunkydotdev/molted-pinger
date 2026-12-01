// Prints the public status page with 90 days of mixed sample history, for a look in a browser.
// Nothing is read from disk and nothing is sent anywhere: the store lives in memory.
//
//   node --disable-warning=ExperimentalWarning test/preview-public.ts > /tmp/pinger-public.html
//
// Add `--json` for the public JSON instead of the page.
import { parseConfig } from '../src/config.ts';
import { buildPublicStatus, renderPublicPage } from '../src/public.ts';
import { DAY_MS, Store, dayStartMs, utcDay } from '../src/store.ts';
import { fill } from './days.ts';

const now = Date.now();
const ago = (n: number) => utcDay(now - n * DAY_MS);
const config = parseConfig({
  alertTo: 'dev@example.com',
  public: { title: 'Acme status', description: 'Live state of the Acme website and API.', url: 'https://acme.example/', accent: '#7c3aed' },
  checks: [
    { id: 'web', name: 'Web', url: 'https://acme.example/', public: { name: 'Website' } },
    { id: 'api', name: 'API', url: 'https://api.acme.example/health', public: { name: 'API', group: 'Platform' } },
    { id: 'queue', name: 'Queue', url: 'https://api.acme.example/queue', public: { name: 'Background jobs with a long name that has to wrap on a phone', group: 'Platform' } },
    { id: 'new', name: 'New', url: 'https://acme.example/new', public: { name: 'Search', group: 'Platform' } },
  ],
}, {});

const store = new Store(':memory:');
store.setMeta('daemon_started_at', now - 90 * DAY_MS);
// Website: the full 90 days. Three days the monitor was off, a morning it started late,
// a few slow days, a day with a handful of failures and a day that was mostly down.
for (let n = 89; n >= 1; n--) {
  if (n >= 40 && n <= 42) continue;
  if (n === 39) fill(store, 'web', ago(n), { ok: 28, fromHour: 10 });
  else if (n === 61) fill(store, 'web', ago(n), { ok: 14, fail: 34 });
  else if (n === 17) fill(store, 'web', ago(n), { ok: 286, fail: 2 });
  else if (n === 70 || n === 8 || n === 7) fill(store, 'web', ago(n), { ok: 40, slow: 8 });
  else fill(store, 'web', ago(n), { ok: 48 });
}
// API: 23 days old, one bad day.
for (let n = 23; n >= 1; n--) fill(store, 'api', ago(n), n === 5 ? { ok: 280, fail: 8 } : { ok: 48 });
// Search: added yesterday. Background jobs: never checked.
fill(store, 'new', ago(1), { ok: 30, fromHour: 9 });
store.rollupClosedDays(now);
store.pruneResults(now - 7 * DAY_MS);
// Today so far, a result every half hour up to now, the last one a few seconds old.
for (const id of ['web', 'api', 'new']) {
  for (let at = dayStartMs(utcDay(now)) + 60_000; at < now - 60_000; at += 1_800_000) store.addResult(id, at, { result: 'ok', latencyMs: 40, reason: 'status 200', status: 200 });
  store.addResult(id, now - 5_000, { result: 'ok', latencyMs: 40, reason: 'status 200', status: 200 });
  store.saveState(id, { status: 'up', failStreak: 0, slowStreak: 0, okStreak: 3 }, now);
}

const status = buildPublicStatus({ config, store, now });
process.stdout.write(process.argv.includes('--json') ? JSON.stringify(status, null, 2) + '\n' : renderPublicPage(status));
store.close();
