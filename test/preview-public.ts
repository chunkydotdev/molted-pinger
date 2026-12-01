// Prints the public status page with 90 days of mixed sample history, an open incident post
// and a resolved one, for a look in a browser.
// Nothing is read from disk and nothing is sent anywhere: the store lives in memory.
//
//   node --disable-warning=ExperimentalWarning test/preview-public.ts > /tmp/pinger-public.html
//
// Add `--json` for the public JSON instead of the page, `--subscribe` for the page with the
// subscribe box and a line about waiting notices, `--answer` for the page a visitor sees
// after using the box, or `--logo` for the page with the example logo. A file opened from
// disk has no listener to ask for the image, so `--logo` writes it into the page itself.
// The real page never does that: it names a path on its own listener.
//
// `--theme` is a lightly themed page: the example logo, a teal accent and a teal glow.
// `--css` adds the example stylesheet (branding/example.css) with its gradient, and
// `--dark` is a dark theme, to see that the state colours hold on it.
import { join } from 'node:path';
import { parseConfig } from '../src/config.ts';
import { publishPost, updatePost } from '../src/posts.ts';
import { SUBSCRIBE_ANSWER_PAGE, buildPublicStatus, pageStyleOf, renderPublicPage } from '../src/public.ts';
import { DAY_MS, Store, dayStartMs, utcDay } from '../src/store.ts';
import { fill } from './days.ts';

const now = Date.now();
const ago = (n: number) => utcDay(now - n * DAY_MS);
const has = (flag: string) => process.argv.includes(flag);
const look = {
  accent: has('--theme') || has('--css') ? '#0d9488' : has('--dark') ? '#2dd4bf' : '#7c3aed',
  ...(has('--logo') || has('--theme') || has('--css') || has('--dark') ? { logo: 'branding/example-logo.svg' } : {}),
  ...(has('--dark') ? { theme: { background: '#0b0f14', text: '#f1f5f9', muted: '#a8b3c2', card: '#11161d', border: '#ffffff24', glow: '#2dd4bf', font: 'system' } }
    : has('--css') ? { theme: { glow: false, font: 'system' }, customCss: 'branding/example.css' }
    : has('--theme') ? { theme: { glow: '#5eead4' } } : {}),
};
const config = parseConfig({
  alertTo: 'dev@example.com',
  public: { title: 'Acme status', description: 'Live state of the Acme website and API.', url: 'https://acme.example/', ...look, subscribers: { enabled: process.argv.includes('--subscribe') } },
  checks: [
    { id: 'web', name: 'Web', url: 'https://acme.example/', public: { name: 'Website' } },
    { id: 'api', name: 'API', url: 'https://api.acme.example/health', public: { name: 'API', group: 'Platform' } },
    { id: 'queue', name: 'Queue', url: 'https://api.acme.example/queue', public: { name: 'Background jobs with a long name that has to wrap on a phone', group: 'Platform' } },
    { id: 'new', name: 'New', url: 'https://acme.example/new', public: { name: 'Search', group: 'Platform' } },
  ],
}, {}, { dir: join(import.meta.dirname, '..') });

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

// Posts, in the owner's words. One open on the API with a second update, and one resolved two days ago.
const open = publishPost(store, config, { checkIds: ['api'], impact: 'degraded', title: 'Slow answers from the API', text: 'Some requests take several seconds. We are looking into it.', now: now - 50 * 60_000, source: 'cli' });
if (open.ok) updatePost(store, { publicId: open.post.publicId, status: 'identified', text: 'A database index was missing after last night\'s release. The fix is rolling out.', now: now - 20 * 60_000, source: 'cli' });
const past = publishPost(store, config, { checkIds: ['web', 'api'], impact: 'outage', title: 'Website and API unreachable', text: 'Our provider reported a network fault.', now: now - 2 * DAY_MS, source: 'cli' });
if (past.ok) updatePost(store, { publicId: past.post.publicId, status: 'resolved', text: 'The network is back and everything answers again.', now: now - 2 * DAY_MS + 40 * 60_000, source: 'cli' });

// With `--subscribe`: the list exists, and 212 notices of the newest update still wait for tomorrow.
if (process.argv.includes('--subscribe')) {
  store.setMeta('subscribers', { listId: 'preview-list', listName: 'Acme status updates', templateId: 'preview-template', templateSlug: 'preview', journeyId: 'preview-journey', at: now });
  const fresh = open.ok ? updatePost(store, { publicId: open.post.publicId, status: 'monitoring', text: 'The fix is live and response times are back to normal.', now: now - 5 * 60_000, source: 'cli', config }) : null;
  if (fresh?.ok) store.queueNotices(fresh.update.id, Array.from({ length: 212 }, (_, i) => `reader${i}@example.com`), now);
  store.budgetAdd('notice', new Date(now).toISOString().slice(0, 10), 50);
}

const status = buildPublicStatus({ config, store, now });
const logo = config.public!.logo;
const inline = (html: string) => (logo ? html.replaceAll(`"${logo.path}"`, `"data:${logo.contentType};base64,${logo.body.toString('base64')}"`) : html);
process.stdout.write(process.argv.includes('--answer') ? SUBSCRIBE_ANSWER_PAGE : process.argv.includes('--json') ? JSON.stringify(status, null, 2) + '\n' : inline(renderPublicPage(status, pageStyleOf(config.public!))));
store.close();
