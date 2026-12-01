// Helpers for tests of daily history: fill a UTC day with results, count what is stored.
import { DatabaseSync } from 'node:sqlite';
import { dayStartMs, type Store } from '../src/store.ts';
import { FAIL, OK, SLOW } from './harness.ts';
import { HOUR } from './helpers.ts';

/**
 * Results spread evenly over part of a day. 48 over a whole day puts two in every hour.
 * Failures come first, then slow answers, then good ones.
 */
export function fill(store: Store, id: string, day: string, n: { ok?: number; slow?: number; fail?: number; fromHour?: number; toHour?: number; okMs?: number }): void {
  const from = dayStartMs(day) + (n.fromHour ?? 0) * HOUR;
  const span = ((n.toHour ?? 24) - (n.fromHour ?? 0)) * HOUR;
  const kinds = [...Array<typeof FAIL>(n.fail ?? 0).fill(FAIL), ...Array<typeof SLOW>(n.slow ?? 0).fill(SLOW), ...Array<typeof OK>(n.ok ?? 0).fill({ ...OK, latencyMs: n.okMs ?? OK.latencyMs })];
  kinds.forEach((r, i) => store.addResult(id, Math.floor(from + ((i + 0.5) * span) / kinds.length), r));
}

/** Raw results in the database file, counted through a second connection. */
export function rawCount(dbPath: string, where = '1 = 1'): number {
  const db = new DatabaseSync(dbPath);
  try {
    return Number((db.prepare(`SELECT COUNT(*) AS n FROM results WHERE ${where}`).get() as { n: number }).n);
  } finally { db.close(); }
}
