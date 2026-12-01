// Send windows and the one shared note that Molted said a workspace limit is used up.
//
// Molted counts sends per workspace in UTC clock windows (an hour, a day, a month). The
// pinger's own budgets for subscriber email use the same windows, so "wait for the next
// window" means the same thing on both sides.
import type { SendBudget } from './molted.ts';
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

/** `2026-12`, the UTC calendar month a time falls in. */
export function monthWindow(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

export function nextMonth(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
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
  // Whatever the budget read said a moment ago, Molted has just said otherwise.
  const budget = budgetNote(store);
  if (budget && !budget.stale) store.setMeta(BUDGET_KEY, { ...budget, stale: true } satisfies BudgetNote);
  return limit;
}

/** The limit Molted last reported, while its window is still running. */
export function moltedLimit(store: Store, now: number): MoltedLimit | null {
  const l = store.getMeta<MoltedLimit>(MOLTED_LIMIT_KEY);
  return l && typeof l.until === 'number' && l.until > now ? l : null;
}

// ---- what Molted says is left ----------------------------------------------------------
//
// The budgets in the config are the pinger's own numbers. What the workspace may really send
// is Molted's to say, and its budget read says it for the hour, the day and the month. The
// note below is the last answer, kept in the database so that a restart, the page and
// `doctor` all see the same thing. It is read by the notice queue and the subscribe box, and
// never by the alert outbox: an alert is sent whatever is left.

export const BUDGET_KEY = 'send_budget';
/** A budget answer is used for this long. The route is asked at most once in this time. */
export const BUDGET_TTL_MS = 60_000;

export type BudgetScope = 'hour' | 'day' | 'month';
export const BUDGET_SCOPES: readonly BudgetScope[] = ['month', 'day', 'hour'];

export interface BudgetNoteWindow {
  /** The clock window the numbers are about. Numbers of a window that is over mean nothing. */
  window: string;
  limit: number | null;
  /** What Molted said was left when it was read. Null is no limit. */
  remaining: number | null;
}

export interface BudgetNote {
  /** When Molted last answered with numbers. 0 when it never did. */
  readAt: number;
  /** When it was last asked, answered or not. */
  triedAt: number;
  /** The last try failed. Then the numbers below are not used, however fresh they look. */
  failed: boolean;
  /** Why, in fixed words. Never anything from the answer. */
  failure: string;
  /** Molted said "limit used up" in answer to a send after these numbers were read. */
  stale: boolean;
  /** Emails the pinger asked Molted for since `readAt`: alerts, notices and confirmations. */
  spent: number;
  hour: BudgetNoteWindow;
  day: BudgetNoteWindow;
  month: BudgetNoteWindow;
}

export function budgetNote(store: Store): BudgetNote | null {
  const n = store.getMeta<BudgetNote>(BUDGET_KEY);
  if (!n || typeof n !== 'object' || typeof n.readAt !== 'number' || typeof n.triedAt !== 'number' || typeof n.spent !== 'number') return null;
  for (const scope of BUDGET_SCOPES) if (!n[scope] || typeof n[scope].window !== 'string') return null;
  return n;
}

const windowOf = (scope: BudgetScope, now: number): string => (scope === 'hour' ? hourWindow(now) : scope === 'day' ? dayWindow(now) : monthWindow(now));

/** Molted answered. The count of the pinger's own sends starts again from here. */
export function noteBudget(store: Store, budget: SendBudget, now: number): BudgetNote {
  const note: BudgetNote = {
    readAt: now, triedAt: now, failed: false, failure: '', stale: false, spent: 0,
    hour: { window: hourWindow(now), ...budget.hourly },
    day: { window: dayWindow(now), ...budget.daily },
    month: { window: monthWindow(now), ...budget.monthly },
  };
  store.setMeta(BUDGET_KEY, note);
  return note;
}

/** Molted could not be asked, or its answer was not a budget. The old numbers stay for the record and are not used. */
export function noteBudgetFailure(store: Store, failure: string, now: number): BudgetNote {
  const old = budgetNote(store);
  const empty = (scope: BudgetScope): BudgetNoteWindow => ({ window: windowOf(scope, now), limit: null, remaining: null });
  const note: BudgetNote = old
    ? { ...old, triedAt: now, failed: true, failure }
    : { readAt: 0, triedAt: now, failed: true, failure, stale: false, spent: 0, hour: empty('hour'), day: empty('day'), month: empty('month') };
  store.setMeta(BUDGET_KEY, note);
  return note;
}

/**
 * The pinger asked Molted for `n` emails. Counted against the last budget answer, so the
 * number stays right between two reads. Called for every accepted alert, notice and
 * forwarded subscribe.
 */
export function noteSpend(store: Store, n = 1): void {
  const note = budgetNote(store);
  if (note) store.setMeta(BUDGET_KEY, { ...note, spent: note.spent + n } satisfies BudgetNote);
}

/**
 * The numbers may be used: read less than a minute ago, in the hour that is still running, and
 * not contradicted since. A failed try needs no clause of its own here: Molted is only asked
 * again once the numbers are a minute old, so by then they are out by their age.
 */
export function budgetUsable(note: BudgetNote | null, now: number): note is BudgetNote {
  return note !== null && note.readAt > 0 && !note.stale
    && now - note.readAt >= 0 && now - note.readAt < BUDGET_TTL_MS
    && BUDGET_SCOPES.every((scope) => note[scope].window === windowOf(scope, now));
}

/** Molted may be asked again: a minute has passed since the last try, or a new clock hour has begun. */
export function budgetReadDue(note: BudgetNote | null, now: number): boolean {
  return note === null || now - note.triedAt >= BUDGET_TTL_MS || now < note.triedAt || hourWindow(note.triedAt) !== hourWindow(now);
}

/**
 * What is left in one window by the last answer, with the pinger's own sends since taken
 * off. Null is no limit. `undefined` means the note says nothing about the window that is
 * running now.
 */
export function budgetLeft(note: BudgetNote, scope: BudgetScope, now: number): number | null | undefined {
  const w = note[scope];
  if (w.window !== windowOf(scope, now)) return undefined;
  return w.remaining === null ? null : Math.max(0, w.remaining - note.spent);
}
