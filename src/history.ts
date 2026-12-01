// Daily history of a check: 90 UTC days, each read from its rollup row, and today counted
// live from the raw results. Both status pages build on this, and the public one copies
// from it field by field.
//
// The rule everything here serves: a day without results is `no_data`. It is never
// operational, it has no percentage, and it is left out of every uptime figure.
import type { CheckConfig } from './config.ts';
import { DAY_MS, HISTORY_DAYS, dayStartMs, utcDay, type Store } from './store.ts';

const HOUR_MS = 3_600_000;

export type DayState = 'no_data' | 'operational' | 'degraded' | 'minor_outage' | 'major_outage';

/** A day is the darker outage shade when fewer than this share of its results were up. */
export const MAJOR_OUTAGE_BELOW_PERCENT = 95;

export interface HistoryDay {
  /** The UTC day as `YYYY-MM-DD`. */
  day: string;
  state: DayState;
  results: number;
  fails: number;
  slow: number;
  /** Median latency of the day's good answers. Private: the public page never shows it. */
  medianMs: number | null;
  /** Share of results that were not failures. Null on a day without data. */
  percent: number | null;
  /** The monitor did not run for the whole day. Always false on a day without data. */
  partial: boolean;
}

/** An uptime figure over several days, and how much of the period it really covers. */
export interface LongUptime {
  percent: number;
  /** Days that have data. */
  days: number;
  /** Closed days without data, counted from the first day that has data. */
  daysWithoutData: number;
  results: number;
}

/**
 * The share of results that were not failures, 0 to 100 with two decimals. Cut, not rounded:
 * a period with a single failure never reads 100%.
 */
export function upPercent(results: number, fails: number): number {
  return Math.floor((10_000 * (results - fails)) / results) / 100;
}

/**
 * The state of a day. No results is no data. Any failure is an outage, the darker shade when
 * fewer than 95% of the results were up. Slow answers without a failure are degraded.
 */
export function dayState(d: { results: number; fails: number; slow: number }): DayState {
  if (d.results <= 0) return 'no_data';
  if (d.fails > 0) return d.fails * 100 > d.results * (100 - MAJOR_OUTAGE_BELOW_PERCENT) ? 'major_outage' : 'minor_outage';
  return d.slow > 0 ? 'degraded' : 'operational';
}

/**
 * Did the monitor miss part of this stretch? `hours` is how many different UTC hours hold a
 * result and `elapsedMs` how much of the day has passed (all of it for a closed day). A check
 * that runs at least every 30 minutes should have a result in every whole hour. A slower one
 * has as many hours as it has runs, and one hour of slack because its schedule drifts.
 */
export function isPartial(hours: number, intervalSeconds: number, elapsedMs: number): boolean {
  const wanted = Math.min(Math.floor(elapsedMs / HOUR_MS), Math.floor(elapsedMs / (intervalSeconds * 1000)));
  return hours < wanted - (intervalSeconds > 1800 ? 1 : 0);
}

/**
 * The last `days` UTC days of a check, oldest first, today last. Closed days come from the
 * rollup rows and from nowhere else. Today is counted from the raw results up to `now`.
 * A day with neither is `no_data`.
 */
export function checkHistory(store: Store, check: Pick<CheckConfig, 'id' | 'intervalSeconds'>, now: number, days: number = HISTORY_DAYS): HistoryDay[] {
  const today = utcDay(now);
  const todayStart = dayStartMs(today);
  const firstDay = utcDay(todayStart - (days - 1) * DAY_MS);
  const rows = new Map(store.dailyRollups(check.id, firstDay, today).map((r) => [r.day, r]));
  const out: HistoryDay[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = utcDay(todayStart - i * DAY_MS);
    // The open day has no row by design. Should one exist, the live count still wins.
    const stats = i === 0 ? store.statsBetween(check.id, todayStart, now + 1) : rows.get(day) ?? null;
    if (!stats || stats.results <= 0) {
      out.push({ day, state: 'no_data', results: 0, fails: 0, slow: 0, medianMs: null, percent: null, partial: false });
      continue;
    }
    out.push({
      day, state: dayState(stats), results: stats.results, fails: stats.fails, slow: stats.slow, medianMs: stats.medianMs,
      percent: upPercent(stats.results, stats.fails),
      partial: isPartial(stats.hours, check.intervalSeconds, i === 0 ? now - todayStart : DAY_MS),
    });
  }
  return out;
}

/**
 * Uptime over a run of days, every result counted once. Days without data add nothing to
 * the percentage. Null when no day has data: there is no figure then, never 100%.
 * `days` must end with the open day, which is not counted as a day without data while it
 * has no result yet.
 */
export function uptimeOver(days: readonly HistoryDay[]): LongUptime | null {
  let results = 0;
  let fails = 0;
  let withData = 0;
  let gaps = 0;
  days.forEach((d, i) => {
    if (d.results > 0) {
      results += d.results;
      fails += d.fails;
      withData++;
    } else if (withData > 0 && i < days.length - 1) {
      gaps++;
    }
  });
  if (results === 0) return null;
  return { percent: upPercent(results, fails), days: withData, daysWithoutData: gaps, results };
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** A percentage as text: "100", "99.9", "99.95". */
export function percentText(p: number): string {
  return Number.isInteger(p) ? String(p) : p.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

/**
 * The period a figure covers, in words. "in the last 90 days" only when every day of the
 * window has data. Otherwise "over 23 days of data", and the days left out are named.
 */
export function coverageText(u: Pick<LongUptime, 'days' | 'daysWithoutData'>, windowDays: number): string {
  if (u.days >= windowDays && u.daysWithoutData === 0) return `in the last ${windowDays} days`;
  return `over ${plural(u.days, 'day')} of data${u.daysWithoutData > 0 ? `, ${plural(u.daysWithoutData, 'day')} without data` : ''}`;
}
