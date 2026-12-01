import { join } from 'node:path';
import { FakeMolted } from './fake-molted.ts';
import { fakeClock, makeConfig, tmpDir } from './helpers.ts';
import { Store } from '../src/store.ts';
import { MoltedClient } from '../src/molted.ts';
import { Notifier } from '../src/notifier.ts';
import { Monitor } from '../src/daemon.ts';
import { ReplyPoller } from '../src/replies.ts';
import { Subscribers, subscribersEnabled } from '../src/subscribers.ts';
import type { CheckResult } from '../src/checker.ts';
import type { Config } from '../src/config.ts';

export const OK: CheckResult = { result: 'ok', latencyMs: 40, reason: 'status 200', status: 200 };
export const FAIL: CheckResult = { result: 'fail', latencyMs: 55, reason: 'status 500', status: 500 };
export const SLOW: CheckResult = { result: 'slow', latencyMs: 3100, reason: 'slower than 2000 ms', status: 200 };

export interface Harness {
  fake: FakeMolted;
  config: Config;
  store: Store;
  molted: MoltedClient;
  notifier: Notifier;
  monitor: Monitor;
  poller: ReplyPoller;
  /** Null unless the config switches subscribers on. Rebuilt on a restart, like everything else. */
  subscribers: Subscribers | null;
  clock: ReturnType<typeof fakeClock>;
  dbPath: string;
  /** Feed check results for the first check, one per call, and flush the outbox after each. */
  feed: (results: CheckResult[], checkId?: string) => Promise<void>;
  /** Close and reopen the store and everything on it, as a process restart does. */
  restart: () => void;
  cleanup: () => Promise<void>;
}

export async function harness(over: Record<string, unknown> = {}, fakeOpts: { plan?: 'trial' | 'free' } = {}): Promise<Harness> {
  const fake = new FakeMolted();
  await fake.start();
  const key = fake.seedKey({ plan: fakeOpts.plan ?? 'free' });
  const clock = fakeClock();
  fake.now = clock.now;
  const config = makeConfig(over);
  const tmp = tmpDir();
  const dbPath = join(tmp.dir, 'pinger.db');
  const molted = new MoltedClient({ baseUrl: fake.baseUrl, apiKey: key });
  const next: CheckResult[] = [];
  const h = { fake, config, molted, clock, dbPath } as Harness;
  const build = () => {
    h.store = new Store(dbPath);
    h.notifier = new Notifier({ config, store: h.store, molted, now: clock.now });
    h.monitor = new Monitor({ config, store: h.store, notifier: h.notifier, now: clock.now, check: async () => next.shift() ?? OK });
    h.poller = new ReplyPoller({ config, store: h.store, molted, notifier: h.notifier, now: clock.now });
    h.subscribers = subscribersEnabled(config) ? new Subscribers({ config, store: h.store, molted, now: clock.now }) : null;
  };
  build();
  h.feed = async (results, checkId) => {
    const check = config.checks.find((c) => c.id === (checkId ?? config.checks[0]!.id))!;
    for (const r of results) {
      next.push(r);
      await h.monitor.runOne(check);
      await h.notifier.flush();
      clock.advance(1000);
    }
  };
  h.restart = () => {
    h.store.close();
    build();
  };
  h.cleanup = async () => {
    h.store.close();
    await fake.close();
    tmp.cleanup();
  };
  return h;
}
