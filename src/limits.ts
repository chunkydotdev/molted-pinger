// Send windows and the one shared note that Molted said a workspace limit is used up.
//
// Molted counts sends per workspace in UTC clock windows (an hour, a day, a month). The
// pinger's own budgets for subscriber email use the same windows, so "wait for the next
// window" means the same thing on both sides.
import type { Store } from './store.ts';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** `2026-12-01T10`, the UTC clock hour a time falls in. */
export function hourWindow(now: number): string {
  return new Date(now).toISOString().slice(0, 13);
}

/** `2026-12-01`, the UTC day a time falls on. */
export function dayWindow(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function nextHour(now: number): number {
  return Math.floor(now / HOUR_MS) * HOUR_MS + HOUR_MS;
}

export function nextDay(now: number): number {
  return Math.floor(now / DAY_MS) * DAY_MS + DAY_MS;
}

export type LimitReason = 'hourly_limit' | 'daily_limit' | 'monthly_limit';

const LIMIT_BLOCKS: Record<string, LimitReason> = {
  hourly_limit_exceeded: 'hourly_limit',
  daily_limit_exceeded: 'daily_limit',
  monthly_limit_exceeded: 'monthly_limit',
  overage_cap_exceeded: 'monthly_limit',
  // The Free plan's own pause is lifted by Molted, at the earliest on the next day.
  free_sends_paused: 'daily_limit',
};

/** The workspace limit a block reason from Molted names, or null when the block is about something else. */
export function limitOf(reason: string | undefined): LimitReason | null {
  return reason ? LIMIT_BLOCKS[reason] ?? null : null;
}

export const MOLTED_LIMIT_KEY = 'molted_limit';

export interface MoltedLimit {
  until: number;
  reason: LimitReason;
}

/**
 * Molted answered a send with "the workspace's limit is used up". Until the window ends,
 * nothing that strangers or subscribers cause may ask Molted for another email: no
 * subscribe call (its confirmation would wait at Molted and spend the next window) and no
 * notice. The owner's alerts keep their own retry in the outbox and are not held by this.
 * A monthly limit is looked at again the next day.
 */
export function noteMoltedLimit(store: Store, reason: LimitReason, now: number): MoltedLimit {
  const until = reason === 'hourly_limit' ? nextHour(now) : nextDay(now);
  const current = moltedLimit(store, now);
  const limit = current && current.until >= until ? current : { until, reason };
  store.setMeta(MOLTED_LIMIT_KEY, limit);
  return limit;
}

/** The limit Molted last reported, while its window is still running. */
export function moltedLimit(store: Store, now: number): MoltedLimit | null {
  const l = store.getMeta<MoltedLimit>(MOLTED_LIMIT_KEY);
  return l && typeof l.until === 'number' && l.until > now ? l : null;
}
