// A pinger with a public page and subscribers switched on, set up against the fake Molted,
// for the subscriber tests. Nothing here touches the network beyond loopback.
import assert from 'node:assert/strict';
import { publishPost, updatePost } from '../src/posts.ts';
import { buildPublicStatus, startPublicServer } from '../src/public.ts';
import type { RunningServer } from '../src/server.ts';
import { ensureSubscriberSetup } from '../src/subscriber-setup.ts';
import { subscriberSetup, type SubscriberSetup } from '../src/subscribers.ts';
import { harness, type Harness } from './harness.ts';

export const PAGE_URL = 'https://status.acme.example/';
export const OWNER = 'dev@example.com';

export interface World {
  h: Harness;
  setup: SubscriberSetup;
  listId: string;
  /** Put confirmed subscribers on the list, as if each had pressed Confirm. */
  seed: (n: number, prefix?: string) => string[];
  /** The public listener with the subscribe box wired in. Closed by `cleanup`. */
  serve: (opts?: { trustProxy?: boolean }) => Promise<RunningServer>;
  /** Publish a post for the one public check, from the CLI path. Returns the update's id and the post's id. */
  publish: (text?: string) => { updateId: string; publicId: string };
  update: (publicId: string, text: string, status?: string) => string;
  /** Alerts first, then one pass of the notice queue, `n` times. */
  run: (n?: number) => Promise<void>;
  /** Notices Molted accepted, per recipient. */
  noticesTo: () => Map<string, number>;
  /** Every request-send the pinger made for a notice, accepted or not. */
  noticeRequests: () => Array<{ recipientEmail: string; dedupeKey: string; status: string; reason?: string; templateId: string }>;
  /** Calls to the list's subscribe route. */
  subscribeCalls: () => Array<{ email: string; source: string }>;
  cleanup: () => Promise<void>;
}

export async function world(subs: Record<string, unknown> = {}, pub: Record<string, unknown> = {}, opts: { setup?: boolean } = {}): Promise<World> {
  const h = await harness({
    alertTo: OWNER,
    public: { title: 'Acme status', pageUrl: PAGE_URL, subscribers: { enabled: true, ...subs }, ...pub },
    checks: [
      { id: 'api', name: 'API health', url: 'http://127.0.0.1:9/health', public: { name: 'API' } },
      { id: 'web', name: 'Web internal', url: 'http://127.0.0.1:9/web', public: { name: 'Website' } },
    ],
  });
  if (opts.setup !== false) {
    const step = await ensureSubscriberSetup(h.molted, h.config, h.store, h.clock.now());
    assert.equal(step.status, 'done', step.why);
  }
  const setup = subscriberSetup(h.store) ?? { listId: '', listName: '', templateId: '', templateSlug: '', journeyId: '', at: 0 };
  const servers: RunningServer[] = [];
  const isNotice = (s: { templateId: string }) => s.templateId.startsWith('_pinger-notice-');
  const w: World = {
    h, setup, listId: setup.listId,
    seed: (n, prefix = 'reader') => {
      const made: string[] = [];
      for (let i = 0; i < n; i++) made.push(h.fake.seedSubscriber(setup.listId, `${prefix}${i}@example.com`).email);
      return made;
    },
    serve: async (o = {}) => {
      const server = await startPublicServer({
        host: '127.0.0.1', port: 0, cacheMs: 0, status: () => buildPublicStatus({ config: h.config, store: h.store, now: h.clock.now() }),
        // Through `h`, so a restart in the middle of a test swaps the handler like a real one does.
        ...(h.subscribers ? { subscribe: { open: () => h.subscribers!.open(), handle: (r) => h.subscribers!.subscribe(r), trustProxy: o.trustProxy === true } } : {}),
      });
      servers.push(server);
      return server;
    },
    publish: (text = 'Requests to the API fail.') => {
      const r = publishPost(h.store, h.config, { checkIds: ['api'], impact: 'outage', text, now: h.clock.now(), source: 'cli' });
      assert.ok(r.ok, r.ok ? '' : r.message);
      return { updateId: r.update.id, publicId: r.post.publicId };
    },
    update: (publicId, text, status = 'identified') => {
      const r = updatePost(h.store, { publicId, status, text, now: h.clock.now(), source: 'cli', config: h.config });
      assert.ok(r.ok, r.ok ? '' : r.message);
      return r.update.id;
    },
    run: async (n = 1) => {
      for (let i = 0; i < n; i++) {
        await h.notifier.flush();
        await h.subscribers!.tick();
      }
    },
    noticesTo: () => {
      const per = new Map<string, number>();
      for (const s of h.fake.queued().filter(isNotice)) per.set(s.recipientEmail, (per.get(s.recipientEmail) ?? 0) + 1);
      return per;
    },
    noticeRequests: () => h.fake.sends.filter(isNotice),
    subscribeCalls: () => h.fake.requests
      .filter((r) => r.method === 'POST' && /^\/v1\/agent\/lists\/[^/]+\/subscribers$/.test(r.path))
      .map((r) => r.body as { email: string; source: string }),
    cleanup: async () => {
      await h.subscribers?.idle();
      for (const s of servers) await s.close();
      await h.cleanup();
    },
  };
  return w;
}

export interface Answer {
  status: number;
  body: string;
  /** Every header but the date, sorted. */
  headers: string;
}

/** Use the subscribe box. `fields` is the form, or a raw body. */
export async function postForm(url: string, fields: Record<string, string> | string, headers: Record<string, string> = {}, path = '/subscribe'): Promise<Answer> {
  const body = typeof fields === 'string' ? fields : new URLSearchParams(fields).toString();
  const res = await fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body });
  const shown = [...res.headers.entries()].filter(([k]) => k !== 'date').map(([k, v]) => `${k}: ${v}`).sort().join('\n');
  return { status: res.status, body: await res.text(), headers: shown };
}

/** A different client for every call, as a trusted proxy would report it. */
let nextClient = 0;
export function client(): Record<string, string> {
  nextClient++;
  return { 'x-forwarded-for': `10.${(nextClient >> 16) & 255}.${(nextClient >> 8) & 255}.${nextClient & 255}` };
}

export const SECOND = 1000;
export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
