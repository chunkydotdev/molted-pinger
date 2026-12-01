// The scheduler: run due checks, feed the state machine, open and close
// incidents, and ask the notifier for emails. `run` in cli.ts drives it.
import { runCheck, type CheckResult } from './checker.ts';
import type { CheckConfig, Config } from './config.ts';
import { log } from './log.ts';
import type { Notifier } from './notifier.ts';
import { step } from './state.ts';
import { HISTORY_DAYS, utcDay, type Store } from './store.ts';

const DAY = 86_400_000;
/** Raw results are kept this long. Daily rollups carry the history after that. */
const RESULT_KEEP_DAYS = 7;

export class Monitor {
  private config: Config;
  private store: Store;
  private notifier: Notifier;
  private check: (c: CheckConfig) => Promise<CheckResult>;
  private now: () => number;
  private lastRun = new Map<string, number>();
  private running = new Set<string>();
  private lastPrune = 0;
  /** The UTC day on which closed days were last rolled up. Null until the first pass. */
  private rolledUpOn: string | null = null;

  constructor(opts: { config: Config; store: Store; notifier: Notifier; check?: (c: CheckConfig) => Promise<CheckResult>; now?: () => number }) {
    this.config = opts.config;
    this.store = opts.store;
    this.notifier = opts.notifier;
    this.check = opts.check ?? runCheck;
    this.now = opts.now ?? Date.now;
  }

  /** Run one check now and apply its result. */
  async runOne(check: CheckConfig): Promise<CheckResult> {
    const result = await this.check(check);
    const now = this.now();
    this.store.addResult(check.id, now, result);
    const prev = this.store.getState(check.id);
    const { state, transition } = step(prev, result.result, check);
    this.store.saveState(check.id, state, now);
    if (!transition) return result;

    log('transition', { check: check.id, transition, from: prev.status, to: state.status });
    const open = this.store.getOpenIncident(check.id);
    if (transition === 'opened-down' || transition === 'opened-slow') {
      // A leftover open incident cannot happen through the state machine. Reuse it rather than alert twice.
      const incident = open ?? this.store.openIncident(check.id, transition === 'opened-down' ? 'down' : 'slow', check.name, now);
      if (!open) this.notifier.incidentOpened(incident, check, result);
    } else if (transition === 'escalated') {
      if (open) {
        this.store.updateIncident(open.id, { kind: 'down', escalatedAt: now });
        this.notifier.incidentEscalated({ ...open, kind: 'down', escalatedAt: now }, check, result);
      } else {
        this.notifier.incidentOpened(this.store.openIncident(check.id, 'down', check.name, now), check, result);
      }
    } else if (transition === 'recovered' && open) {
      this.store.updateIncident(open.id, { closedAt: now });
      this.notifier.incidentRecovered({ ...open, closedAt: now }, check);
    }
    return result;
  }

  /** Queue a reminder for every open, unacknowledged incident whose interval has passed. */
  enqueueReminders(): void {
    const now = this.now();
    for (const incident of this.store.openIncidents()) {
      const check = this.config.checks.find((c) => c.id === incident.checkId);
      if (!check || check.remindEveryMinutes === 0 || incident.ackedAt !== null) continue;
      const mutedUntil = this.store.getState(check.id).mutedUntil;
      if (mutedUntil !== null && mutedUntil > now) continue;
      const since = incident.lastReminderAt ?? incident.openedAt;
      if (now - since >= check.remindEveryMinutes * 60_000) this.notifier.reminder(incident, check);
    }
  }

  /** Close incidents of checks that are no longer in the config, without an email. */
  closeOrphans(): void {
    const now = this.now();
    for (const incident of this.store.openIncidents()) {
      if (this.config.checks.some((c) => c.id === incident.checkId)) continue;
      this.store.updateIncident(incident.id, { closedAt: now });
      this.store.dropPendingForIncident(incident.id, 'the check was removed from the config');
      log('incident_closed_check_removed', { check: incident.checkId, incident: incident.ref });
    }
  }

  /** One pass of the scheduler. Call it every second or so. */
  async tick(): Promise<void> {
    const now = this.now();
    const due = this.config.checks.filter((c) => {
      if (this.running.has(c.id)) return false;
      const last = this.lastRun.get(c.id);
      return last === undefined || now - last >= c.intervalSeconds * 1000;
    });
    await Promise.all(due.map(async (c) => {
      this.running.add(c.id);
      this.lastRun.set(c.id, now);
      try {
        await this.runOne(c);
      } catch (err) {
        log('check_crashed', { check: c.id, error: err instanceof Error ? err.name : 'error' });
      } finally {
        this.running.delete(c.id);
      }
    }));
    this.enqueueReminders();
    this.maintain();
  }

  /**
   * Housekeeping, cheap enough for every pass. Closed days are rolled up on the first pass
   * after a start and on the first pass of every new UTC day, so a monitor that was down at
   * midnight, or for a week, catches up as soon as it runs. Pruning happens once a day and
   * always after a rollup: raw results go only when their day has its row.
   */
  maintain(): void {
    const now = this.now();
    const today = utcDay(now);
    const pruneDue = now - this.lastPrune > DAY;
    if (pruneDue || today !== this.rolledUpOn) {
      const written = this.store.rollupClosedDays(now);
      this.rolledUpOn = today;
      if (written > 0) log('rolled_up', { days: written });
    }
    if (pruneDue) {
      this.lastPrune = now;
      this.store.pruneResults(now - RESULT_KEEP_DAYS * DAY);
      this.store.pruneRollups(utcDay(now - (HISTORY_DAYS - 1) * DAY));
      this.store.pruneOutbox(now - 30 * DAY);
    }
  }
}
