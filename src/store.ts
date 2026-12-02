// SQLite storage through node:sqlite. Times are epoch milliseconds, days are UTC days.
// Nothing resolved from the environment is ever written here.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { initialState, type CheckState } from './state.ts';
import type { CheckResult } from './checker.ts';

export type IncidentKind = 'down' | 'slow';
export type OutboxEvent = 'opened' | 'escalated' | 'reminder' | 'recovered' | 'reply' | 'test';
export type OutboxStatus = 'pending' | 'sent' | 'dropped' | 'failed';

export interface StoredState extends CheckState {
  mutedUntil: number | null;
}

export interface StoredResult {
  at: number;
  result: 'ok' | 'slow' | 'fail';
  latencyMs: number;
  reason: string;
}

export interface Incident {
  id: number;
  ref: string;
  checkId: string;
  kind: IncidentKind;
  /** The subject of the incident's first email. Unique per incident, the thread is found by it. */
  subject: string;
  openedAt: number;
  closedAt: number | null;
  escalatedAt: number | null;
  ackedAt: number | null;
  threadId: string | null;
  rootMessageId: string | null;
  /** When Molted first accepted an email for this incident. */
  firstSentAt: number | null;
  lastReminderAt: number | null;
  reminders: number;
}

export interface OutboxItem {
  id: number;
  incidentId: number | null;
  checkId: string | null;
  event: OutboxEvent;
  /** Distinguishes several emails of one event in one incident (reminder number, reply message). */
  suffix: string;
  text: string;
  createdAt: number;
  /** Times Molted answered "blocked". Part of the dedupe key, because a blocked send uses its key up. */
  attempt: number;
  /** Transport failures. Only drives the backoff. */
  tries: number;
  nextAttemptAt: number;
  status: OutboxStatus;
  lastError: string | null;
  sentAt: number | null;
  requestId: string | null;
}

/** What one check did in one stretch of time. The numbers a daily rollup is made of. */
export interface DayStats {
  results: number;
  fails: number;
  slow: number;
  /** Median latency of the answers that came back as expected (ok or slow). Null when there were none. */
  medianMs: number | null;
  firstAt: number;
  lastAt: number;
  /** How many different UTC hours hold at least one result. 24 on a day the monitor ran throughout. */
  hours: number;
}

/** One closed UTC day of one check. A day without results has no row. */
export interface DailyRollup extends DayStats {
  checkId: string;
  /** The UTC day as `YYYY-MM-DD`. */
  day: string;
}

export const DAY_MS = 86_400_000;
/** How many days of history are kept and shown: today and the 89 days before it. */
export const HISTORY_DAYS = 90;

/** The UTC day a time falls on, as `YYYY-MM-DD`. The SQL below names days the same way. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Midnight UTC at the start of a day. */
export function dayStartMs(day: string): number {
  return Date.parse(`${day}T00:00:00.000Z`);
}

/** The day of a result row, in SQL. Must agree with `utcDay`. */
const SQL_DAY = "strftime('%Y-%m-%d', results.at / 1000, 'unixepoch')";

type Row = Record<string, unknown>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS check_state (
  check_id TEXT PRIMARY KEY, status TEXT NOT NULL, fail_streak INTEGER NOT NULL, slow_streak INTEGER NOT NULL,
  ok_streak INTEGER NOT NULL, muted_until INTEGER, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS results (
  id INTEGER PRIMARY KEY AUTOINCREMENT, check_id TEXT NOT NULL, at INTEGER NOT NULL, result TEXT NOT NULL,
  latency_ms INTEGER NOT NULL, reason TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS results_check_at ON results(check_id, at);
CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE, check_id TEXT NOT NULL, kind TEXT NOT NULL,
  subject TEXT NOT NULL, opened_at INTEGER NOT NULL, closed_at INTEGER, escalated_at INTEGER, acked_at INTEGER,
  thread_id TEXT, root_message_id TEXT, first_sent_at INTEGER, last_reminder_at INTEGER, reminders INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS incidents_open ON incidents(check_id, closed_at);
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT, incident_id INTEGER, check_id TEXT, event TEXT NOT NULL, suffix TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL, created_at INTEGER NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', last_error TEXT, sent_at INTEGER, request_id TEXT,
  UNIQUE(incident_id, event, suffix)
);
CREATE INDEX IF NOT EXISTS outbox_status ON outbox(status, id);
CREATE TABLE IF NOT EXISTS processed_messages (message_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS daily_rollups (
  check_id TEXT NOT NULL, day TEXT NOT NULL, results INTEGER NOT NULL CHECK (results > 0), fails INTEGER NOT NULL, slow INTEGER NOT NULL,
  median_ms INTEGER, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, hours INTEGER NOT NULL,
  PRIMARY KEY (check_id, day)
);
`;

const INCIDENT_COLUMNS: Record<string, string> = {
  kind: 'kind', closedAt: 'closed_at', escalatedAt: 'escalated_at', ackedAt: 'acked_at', threadId: 'thread_id',
  rootMessageId: 'root_message_id', firstSentAt: 'first_sent_at', lastReminderAt: 'last_reminder_at', reminders: 'reminders',
};
const OUTBOX_COLUMNS: Record<string, string> = {
  attempt: 'attempt', tries: 'tries', nextAttemptAt: 'next_attempt_at', status: 'status', lastError: 'last_error',
  sentAt: 'sent_at', requestId: 'request_id',
};

function toIncident(r: Row): Incident {
  return {
    id: r.id as number, ref: r.ref as string, checkId: r.check_id as string, kind: r.kind as IncidentKind, subject: r.subject as string,
    openedAt: r.opened_at as number, closedAt: r.closed_at as number | null, escalatedAt: r.escalated_at as number | null,
    ackedAt: r.acked_at as number | null, threadId: r.thread_id as string | null, rootMessageId: r.root_message_id as string | null,
    firstSentAt: r.first_sent_at as number | null, lastReminderAt: r.last_reminder_at as number | null, reminders: r.reminders as number,
  };
}

// ---- public incident posts: types and schema (the publishing slice) ----------------
//
// What the owner publishes to the public status page. A post is never a view of a monitor
// incident: it has its own random id, its own words, and at most a link to the incident it
// was written about. `update_id` is stable and unique. `announced_at` is NULL only while an
// update still owes its subscribers a notice: an update published with notices switched off
// is stamped the moment it is stored, and one published with them on is stamped when its
// notices are queued. So "still to announce" is `WHERE announced_at IS NULL ORDER BY id`.

export type PostImpact = 'outage' | 'degraded';
export type PostStatus = 'investigating' | 'identified' | 'monitoring' | 'resolved';
export type PostSource = 'reply' | 'cli';

export interface PostUpdate {
  /** Random and stable. Never reused, never derived from anything private. */
  id: string;
  status: PostStatus;
  text: string;
  at: number;
  source: PostSource;
}

export interface PublicPost {
  /** Random. Never the monitor's incident ref. */
  publicId: string;
  title: string;
  impact: PostImpact;
  /** The monitor incident this post was written about, if any. Private. */
  incidentId: number | null;
  createdAt: number;
  resolvedAt: number | null;
  /** `checkId` is internal and only ever compared. `name` is the public name at the time of publishing. */
  components: Array<{ checkId: string; name: string }>;
  /** Oldest first. */
  updates: PostUpdate[];
}

const POSTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS public_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, public_id TEXT NOT NULL UNIQUE, title TEXT NOT NULL, impact TEXT NOT NULL,
  incident_id INTEGER, created_at INTEGER NOT NULL, resolved_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS public_posts_one_open_per_incident ON public_posts(incident_id) WHERE incident_id IS NOT NULL AND resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS public_posts_resolved ON public_posts(resolved_at);
CREATE TABLE IF NOT EXISTS public_post_components (
  post_id INTEGER NOT NULL, position INTEGER NOT NULL, check_id TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (post_id, check_id)
);
CREATE TABLE IF NOT EXISTS public_post_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT, update_id TEXT NOT NULL UNIQUE, post_id INTEGER NOT NULL, status TEXT NOT NULL, text TEXT NOT NULL,
  at INTEGER NOT NULL, source TEXT NOT NULL, source_message_id TEXT UNIQUE, announced_at INTEGER
);
CREATE INDEX IF NOT EXISTS public_post_updates_post ON public_post_updates(post_id, id);
CREATE INDEX IF NOT EXISTS public_post_updates_unannounced ON public_post_updates(id) WHERE announced_at IS NULL;
`;

// ---- subscriber notices: types and schema (the subscriber slice) -------------------
//
// Subscribers live in a Molted list. The only place an address is ever written here is a
// row of `notice_jobs`, and the row is deleted the moment its notice is done. What stays
// is `notice_runs`, which holds counts and no address. `subscribe_marks` holds a keyed hash
// of an address that used the subscribe box in the last day, never the address.

export interface NoticeJob {
  id: number;
  updateId: string;
  address: string;
  /** Times Molted answered "blocked". Part of the dedupe key, because a blocked send uses its key up. */
  attempt: number;
}

/** What became of the notices of one update. Counts only. */
export interface NoticeRun {
  updateId: string;
  queuedAt: number;
  recipients: number;
  sent: number;
  /** Not sent: the address is suppressed or no longer subscribed, or Molted refused it for good. */
  dropped: number;
  /** Not sent: the update was undone, or subscribers were switched off. */
  cancelled: number;
}

/** What `undo` took away. */
export interface RemovedUpdate {
  /** The post as it was before the update was removed. */
  post: PublicPost;
  update: PostUpdate;
  /** True when it was the post's only update, so the whole post is gone. */
  removedPost: boolean;
  /** True when the removed update had closed the post, which is open again now. */
  reopened: boolean;
  /** Null when the update's notices had not been queued yet. */
  run: NoticeRun | null;
  /** True when the update was stored while notices were on and had not been stamped yet. */
  noticesPending: boolean;
  /** Queued notices that had not gone out and never will. */
  cancelled: number;
}

const SUBSCRIBERS_SCHEMA = `
CREATE TABLE IF NOT EXISTS notice_runs (
  update_id TEXT PRIMARY KEY, queued_at INTEGER NOT NULL, recipients INTEGER NOT NULL, sent INTEGER NOT NULL DEFAULT 0,
  dropped INTEGER NOT NULL DEFAULT 0, cancelled INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS notice_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, update_id TEXT NOT NULL, address TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, UNIQUE(update_id, address)
);
CREATE TABLE IF NOT EXISTS subscribe_marks (hash TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS budget_counters (kind TEXT NOT NULL, window TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (kind, window));
`;

/** Set once the updates that existed before notices could be sent were stamped as announced. */
const HISTORY_STAMPED_KEY = 'subscribers_history_stamped';

function toRun(r: Row): NoticeRun {
  return {
    updateId: r.update_id as string, queuedAt: r.queued_at as number, recipients: r.recipients as number, sent: r.sent as number,
    dropped: r.dropped as number, cancelled: r.cancelled as number,
  };
}

function toOutbox(r: Row): OutboxItem {
  return {
    id: r.id as number, incidentId: r.incident_id as number | null, checkId: r.check_id as string | null, event: r.event as OutboxEvent,
    suffix: r.suffix as string, text: r.text as string, createdAt: r.created_at as number, attempt: r.attempt as number,
    tries: r.tries as number, nextAttemptAt: r.next_attempt_at as number, status: r.status as OutboxStatus,
    lastError: r.last_error as string | null, sentAt: r.sent_at as number | null, requestId: r.request_id as string | null,
  };
}

/** SQLite says another connection holds the file right now. Worth waiting for, never a fault. */
function isBusy(err: unknown): boolean {
  const e = err as { errcode?: unknown; message?: unknown } | null;
  const code = typeof e?.errcode === 'number' ? e.errcode & 0xff : null;
  return code === 5 || code === 6 || /database is locked|database table is locked|SQLITE_BUSY/i.test(String(e?.message ?? ''));
}

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    // The wait for a busy database is set before anything that needs a lock. Switching the
    // journal mode and creating the tables both do, and a second process (doctor, the incident
    // command) that opens the file while the monitor is creating it must wait, not fail.
    this.db.exec('PRAGMA busy_timeout = 5000;');
    // The switch to WAL can still answer "locked" at once, without waiting, while another
    // connection is in the middle of the same switch. So the whole start is tried again for a while.
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        this.db.exec('PRAGMA journal_mode = WAL;');
        this.db.exec(POSTS_SCHEMA);
        this.db.exec(SCHEMA);
        this.db.exec(SUBSCRIBERS_SCHEMA);
        break;
      } catch (err) {
        if (!isBusy(err) || Date.now() > deadline) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
    // History is never emailed. A database from before the subscriber slice holds updates
    // with an empty mark, and none of them was published with notices on. Stamp them once.
    if (this.getMeta<number>(HISTORY_STAMPED_KEY) === null) {
      this.postTx(() => {
        this.db.prepare('UPDATE public_post_updates SET announced_at = at WHERE announced_at IS NULL').run();
        this.setMeta(HISTORY_STAMPED_KEY, Date.now());
      });
    }
  }

  close(): void {
    this.db.close();
  }

  private update(table: string, columns: Record<string, string>, id: number, patch: Record<string, unknown>): void {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    for (const [key, value] of Object.entries(patch)) {
      const col = columns[key];
      if (!col) throw new Error(`unknown column ${key}`);
      sets.push(`${col} = ?`);
      values.push(value as string | number | null);
    }
    if (sets.length === 0) return;
    this.db.prepare(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  }

  // ---- check state ----------------------------------------------------------

  getState(checkId: string): StoredState {
    const r = this.db.prepare('SELECT * FROM check_state WHERE check_id = ?').get(checkId) as Row | undefined;
    if (!r) return { ...initialState(), mutedUntil: null };
    return {
      status: r.status as CheckState['status'], failStreak: r.fail_streak as number, slowStreak: r.slow_streak as number,
      okStreak: r.ok_streak as number, mutedUntil: r.muted_until as number | null,
    };
  }

  saveState(checkId: string, s: CheckState, now: number): void {
    this.db.prepare(
      `INSERT INTO check_state(check_id, status, fail_streak, slow_streak, ok_streak, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(check_id) DO UPDATE SET status = excluded.status, fail_streak = excluded.fail_streak,
         slow_streak = excluded.slow_streak, ok_streak = excluded.ok_streak, updated_at = excluded.updated_at`,
    ).run(checkId, s.status, s.failStreak, s.slowStreak, s.okStreak, now);
  }

  setMute(checkId: string, until: number | null, now: number): void {
    const s = this.getState(checkId);
    this.saveState(checkId, s, now);
    this.db.prepare('UPDATE check_state SET muted_until = ? WHERE check_id = ?').run(until, checkId);
  }

  // ---- results --------------------------------------------------------------

  addResult(checkId: string, at: number, r: CheckResult): void {
    this.db.prepare('INSERT INTO results(check_id, at, result, latency_ms, reason) VALUES (?, ?, ?, ?, ?)').run(checkId, at, r.result, r.latencyMs, r.reason);
  }

  /** Newest first. */
  recentResults(checkId: string, limit: number): StoredResult[] {
    const rows = this.db.prepare('SELECT at, result, latency_ms, reason FROM results WHERE check_id = ? ORDER BY id DESC LIMIT ?').all(checkId, limit) as Row[];
    return rows.map((r) => ({ at: r.at as number, result: r.result as StoredResult['result'], latencyMs: r.latency_ms as number, reason: r.reason as string }));
  }

  /**
   * Counts for the uptime figures since `since`. `typicalMs` is the median latency of the
   * answers that came back as expected (ok or slow), null when there were none.
   */
  resultStats(checkId: string, since: number): { total: number; fails: number; oldestAt: number | null; typicalMs: number | null } {
    const r = this.db.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(result = 'fail'), 0) AS fails, MIN(at) AS oldest FROM results WHERE check_id = ? AND at >= ?").get(checkId, since) as Row;
    const total = Number(r.total);
    const fails = Number(r.fails);
    const good = total - fails;
    let typicalMs: number | null = null;
    if (good > 0) {
      const m = this.db.prepare("SELECT latency_ms FROM results WHERE check_id = ? AND at >= ? AND result != 'fail' ORDER BY latency_ms LIMIT 1 OFFSET ?").get(checkId, since, Math.floor((good - 1) / 2)) as Row | undefined;
      typicalMs = m ? Number(m.latency_ms) : null;
    }
    return { total, fails, oldestAt: r.oldest === null || r.oldest === undefined ? null : Number(r.oldest), typicalMs };
  }

  /**
   * Deletes old raw results, but only those whose day already has its rollup. A closed day
   * that was never rolled up keeps its results however old they are, so the order in which
   * a caller rolls up and prunes cannot lose a day.
   */
  pruneResults(olderThan: number): void {
    this.db.prepare(`DELETE FROM results WHERE at < ? AND EXISTS (SELECT 1 FROM daily_rollups d WHERE d.check_id = results.check_id AND d.day = ${SQL_DAY})`).run(olderThan);
  }

  // ---- daily rollups --------------------------------------------------------

  /** What a check did from `from` up to, not including, `to`. Null when it has no result there. */
  statsBetween(checkId: string, from: number, to: number): DayStats | null {
    const r = this.db.prepare(
      `SELECT COUNT(*) AS total, COALESCE(SUM(result = 'fail'), 0) AS fails, COALESCE(SUM(result = 'slow'), 0) AS slow,
         MIN(at) AS first_at, MAX(at) AS last_at, COUNT(DISTINCT at / 3600000) AS hours
       FROM results WHERE check_id = ? AND at >= ? AND at < ?`,
    ).get(checkId, from, to) as Row;
    const results = Number(r.total);
    if (results === 0) return null;
    const fails = Number(r.fails);
    const good = results - fails;
    let medianMs: number | null = null;
    if (good > 0) {
      const m = this.db.prepare("SELECT latency_ms FROM results WHERE check_id = ? AND at >= ? AND at < ? AND result != 'fail' ORDER BY latency_ms LIMIT 1 OFFSET ?").get(checkId, from, to, Math.floor((good - 1) / 2)) as Row | undefined;
      medianMs = m ? Number(m.latency_ms) : null;
    }
    return { results, fails, slow: Number(r.slow), medianMs, firstAt: Number(r.first_at), lastAt: Number(r.last_at), hours: Number(r.hours) };
  }

  /**
   * Writes a rollup for every closed UTC day that has raw results and no row yet, for every
   * check id in the results, whether or not the config still names it. Returns how many rows
   * it wrote. An existing row is never rewritten: a closed day gets no new results, and its
   * raw results may be half pruned by now, so the first rollup is the true one.
   */
  rollupClosedDays(now: number): number {
    const todayStart = dayStartMs(utcDay(now));
    const missing = this.db.prepare(
      `SELECT DISTINCT check_id, ${SQL_DAY} AS day FROM results
       WHERE at < ? AND NOT EXISTS (SELECT 1 FROM daily_rollups d WHERE d.check_id = results.check_id AND d.day = ${SQL_DAY})`,
    ).all(todayStart) as Row[];
    if (missing.length === 0) return 0;
    const insert = this.db.prepare(
      `INSERT INTO daily_rollups(check_id, day, results, fails, slow, median_ms, first_at, last_at, hours) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(check_id, day) DO NOTHING`,
    );
    let written = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const m of missing) {
        const checkId = m.check_id as string;
        const day = m.day as string;
        const start = dayStartMs(day);
        const s = this.statsBetween(checkId, start, start + DAY_MS);
        if (!s) continue;
        written += Number(insert.run(checkId, day, s.results, s.fails, s.slow, s.medianMs, s.firstAt, s.lastAt, s.hours).changes);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return written;
  }

  /** The rollups of one check from `fromDay` to `toDay`, both included, oldest first. */
  dailyRollups(checkId: string, fromDay: string, toDay: string): DailyRollup[] {
    const rows = this.db.prepare('SELECT * FROM daily_rollups WHERE check_id = ? AND day >= ? AND day <= ? ORDER BY day').all(checkId, fromDay, toDay) as Row[];
    return rows.map((r) => ({
      checkId: r.check_id as string, day: r.day as string, results: Number(r.results), fails: Number(r.fails), slow: Number(r.slow),
      medianMs: r.median_ms === null || r.median_ms === undefined ? null : Number(r.median_ms), firstAt: Number(r.first_at), lastAt: Number(r.last_at), hours: Number(r.hours),
    }));
  }

  /** Deletes rollups of days before `beforeDay`. */
  pruneRollups(beforeDay: string): void {
    this.db.prepare('DELETE FROM daily_rollups WHERE day < ?').run(beforeDay);
  }

  // ---- incidents ------------------------------------------------------------

  openIncident(checkId: string, kind: IncidentKind, checkName: string, at: number): Incident {
    const ref = randomBytes(3).toString('hex');
    const subject = `[${kind}] ${checkName} #${ref}`;
    const r = this.db.prepare('INSERT INTO incidents(ref, check_id, kind, subject, opened_at) VALUES (?, ?, ?, ?, ?) RETURNING *').get(ref, checkId, kind, subject, at) as Row;
    return toIncident(r);
  }

  getIncident(id: number): Incident | null {
    const r = this.db.prepare('SELECT * FROM incidents WHERE id = ?').get(id) as Row | undefined;
    return r ? toIncident(r) : null;
  }

  getOpenIncident(checkId: string): Incident | null {
    const r = this.db.prepare('SELECT * FROM incidents WHERE check_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1').get(checkId) as Row | undefined;
    return r ? toIncident(r) : null;
  }

  openIncidents(): Incident[] {
    return (this.db.prepare('SELECT * FROM incidents WHERE closed_at IS NULL ORDER BY id').all() as Row[]).map(toIncident);
  }

  /** Closed incidents, newest first. */
  closedIncidents(closedAfter: number, limit: number): Incident[] {
    return (this.db.prepare('SELECT * FROM incidents WHERE closed_at IS NOT NULL AND closed_at > ? ORDER BY closed_at DESC, id DESC LIMIT ?').all(closedAfter, limit) as Row[]).map(toIncident);
  }

  /** Open incidents, and ones closed after `closedAfter`, that have a thread to read. */
  incidentsWithThreads(closedAfter: number): Incident[] {
    return (this.db.prepare('SELECT * FROM incidents WHERE thread_id IS NOT NULL AND (closed_at IS NULL OR closed_at > ?) ORDER BY id').all(closedAfter) as Row[]).map(toIncident);
  }

  updateIncident(id: number, patch: Partial<Pick<Incident, 'kind' | 'closedAt' | 'escalatedAt' | 'ackedAt' | 'threadId' | 'rootMessageId' | 'firstSentAt' | 'lastReminderAt' | 'reminders'>>): void {
    this.update('incidents', INCIDENT_COLUMNS, id, patch);
  }

  // ---- outbox ---------------------------------------------------------------

  /** Returns null when this incident already has this event and suffix (enqueue is idempotent). */
  enqueue(item: { incidentId: number | null; checkId: string | null; event: OutboxEvent; suffix?: string; text: string; now: number }): OutboxItem | null {
    const r = this.db.prepare(
      `INSERT INTO outbox(incident_id, check_id, event, suffix, text, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(incident_id, event, suffix) DO NOTHING RETURNING *`,
    ).get(item.incidentId, item.checkId, item.event, item.suffix ?? '', item.text, item.now) as Row | undefined;
    return r ? toOutbox(r) : null;
  }

  pendingOutbox(): OutboxItem[] {
    return (this.db.prepare("SELECT * FROM outbox WHERE status = 'pending' ORDER BY id").all() as Row[]).map(toOutbox);
  }

  allOutbox(): OutboxItem[] {
    return (this.db.prepare('SELECT * FROM outbox ORDER BY id').all() as Row[]).map(toOutbox);
  }

  updateOutbox(id: number, patch: Partial<Pick<OutboxItem, 'attempt' | 'tries' | 'nextAttemptAt' | 'status' | 'lastError' | 'sentAt' | 'requestId'>>): void {
    this.update('outbox', OUTBOX_COLUMNS, id, patch);
  }

  /** Emails Molted accepted since `since`. The cap notice itself is not an outbox row. */
  sentCountSince(since: number): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE status = 'sent' AND sent_at >= ?").get(since) as Row).n as number;
  }

  sentCountForIncident(incidentId: number): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE status = 'sent' AND incident_id = ?").get(incidentId) as Row).n as number;
  }

  /** When Molted last accepted an email in this cooldown bucket (event and check). */
  lastSentAt(event: OutboxEvent, checkId: string | null): number | null {
    const r = this.db.prepare("SELECT MAX(sent_at) AS at FROM outbox WHERE status = 'sent' AND event = ? AND check_id IS ?").get(event, checkId) as Row;
    return (r.at as number | null) ?? null;
  }

  dropPendingForIncident(incidentId: number, why: string): number {
    const r = this.db.prepare("UPDATE outbox SET status = 'dropped', last_error = ? WHERE incident_id = ? AND status = 'pending'").run(why, incidentId);
    return Number(r.changes);
  }

  pruneOutbox(olderThan: number): void {
    this.db.prepare("DELETE FROM outbox WHERE status != 'pending' AND created_at < ?").run(olderThan);
  }

  // ---- public incident posts ---------------------------------------------------
  //
  // Every write is one IMMEDIATE transaction, so the daemon and a CLI process writing at the
  // same moment queue up behind each other (busy_timeout) and never see half a post.

  private postTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private loadPost(r: Row): PublicPost {
    const components = this.db.prepare('SELECT check_id, name FROM public_post_components WHERE post_id = ? ORDER BY position').all(r.id as number) as Row[];
    const updates = this.db.prepare('SELECT update_id, status, text, at, source FROM public_post_updates WHERE post_id = ? ORDER BY id').all(r.id as number) as Row[];
    return {
      publicId: r.public_id as string, title: r.title as string, impact: r.impact as PostImpact, incidentId: r.incident_id as number | null,
      createdAt: r.created_at as number, resolvedAt: r.resolved_at as number | null,
      components: components.map((c) => ({ checkId: c.check_id as string, name: c.name as string })),
      updates: updates.map((u) => ({ id: u.update_id as string, status: u.status as PostStatus, text: u.text as string, at: u.at as number, source: u.source as PostSource })),
    };
  }

  /**
   * Store a new post with its first update. Refused when the incident it links to already has
   * an open post, or when the reply message it came from already made an update.
   */
  createPost(p: {
    title: string; impact: PostImpact; incidentId: number | null; components: Array<{ checkId: string; name: string }>;
    status: PostStatus; text: string; at: number; source: PostSource; sourceMessageId?: string | null;
    /** True only when subscriber notices are on right now. Otherwise the update is stamped as announced and never emailed. */
    notify?: boolean;
  }): PublicPost | 'incident_has_open_post' | 'duplicate_message' {
    return this.postTx(() => {
      if (p.sourceMessageId && this.hasUpdateFromMessage(p.sourceMessageId)) return 'duplicate_message';
      if (p.incidentId !== null && this.db.prepare('SELECT 1 FROM public_posts WHERE incident_id = ? AND resolved_at IS NULL').get(p.incidentId)) return 'incident_has_open_post';
      const publicId = randomBytes(6).toString('hex');
      const row = this.db.prepare('INSERT INTO public_posts(public_id, title, impact, incident_id, created_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING *')
        .get(publicId, p.title, p.impact, p.incidentId, p.at, p.status === 'resolved' ? p.at : null) as Row;
      const addComponent = this.db.prepare('INSERT INTO public_post_components(post_id, position, check_id, name) VALUES (?, ?, ?, ?)');
      p.components.forEach((c, i) => addComponent.run(row.id as number, i, c.checkId, c.name));
      this.db.prepare('INSERT INTO public_post_updates(update_id, post_id, status, text, at, source, source_message_id, announced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(randomBytes(8).toString('hex'), row.id as number, p.status, p.text, p.at, p.source, p.sourceMessageId ?? null, p.notify === true ? null : p.at);
      return this.loadPost(row);
    });
  }

  /** Add an update to an open post. A `resolved` update closes it. An update is never edited. Only `removeLastUpdate` takes one away. */
  addPostUpdate(u: { publicId: string; status: PostStatus; text: string; at: number; source: PostSource; sourceMessageId?: string | null; notify?: boolean }): PublicPost | 'not_found' | 'already_resolved' | 'duplicate_message' {
    return this.postTx(() => {
      if (u.sourceMessageId && this.hasUpdateFromMessage(u.sourceMessageId)) return 'duplicate_message';
      const row = this.db.prepare('SELECT * FROM public_posts WHERE public_id = ?').get(u.publicId) as Row | undefined;
      if (!row) return 'not_found';
      if (row.resolved_at !== null) return 'already_resolved';
      this.db.prepare('INSERT INTO public_post_updates(update_id, post_id, status, text, at, source, source_message_id, announced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(randomBytes(8).toString('hex'), row.id as number, u.status, u.text, u.at, u.source, u.sourceMessageId ?? null, u.notify === true ? null : u.at);
      if (u.status === 'resolved') this.db.prepare('UPDATE public_posts SET resolved_at = ? WHERE id = ?').run(u.at, row.id as number);
      return this.loadPost(this.db.prepare('SELECT * FROM public_posts WHERE id = ?').get(row.id as number) as Row);
    });
  }

  getPost(publicId: string): PublicPost | null {
    const r = this.db.prepare('SELECT * FROM public_posts WHERE public_id = ?').get(publicId) as Row | undefined;
    return r ? this.loadPost(r) : null;
  }

  /** The open post written about this monitor incident. There is at most one. */
  openPostForIncident(incidentId: number): PublicPost | null {
    const r = this.db.prepare('SELECT * FROM public_posts WHERE incident_id = ? AND resolved_at IS NULL').get(incidentId) as Row | undefined;
    return r ? this.loadPost(r) : null;
  }

  /** Open posts, newest first. */
  openPosts(): PublicPost[] {
    return (this.db.prepare('SELECT * FROM public_posts WHERE resolved_at IS NULL ORDER BY created_at DESC, id DESC').all() as Row[]).map((r) => this.loadPost(r));
  }

  /** Posts resolved after `resolvedAfter`, most recently resolved first. */
  resolvedPosts(resolvedAfter: number, limit: number): PublicPost[] {
    return (this.db.prepare('SELECT * FROM public_posts WHERE resolved_at IS NOT NULL AND resolved_at > ? ORDER BY resolved_at DESC, id DESC LIMIT ?').all(resolvedAfter, limit) as Row[]).map((r) => this.loadPost(r));
  }

  /** What the public page shows, read in one snapshot so a writer in another process cannot be seen halfway. */
  postsForPage(resolvedAfter: number, limit: number): { open: PublicPost[]; resolved: PublicPost[] } {
    this.db.exec('BEGIN');
    try {
      return { open: this.openPosts(), resolved: this.resolvedPosts(resolvedAfter, limit) };
    } finally {
      this.db.exec('COMMIT');
    }
  }

  /** True when this reply message already made an update. The second lock against posting a reply twice. */
  hasUpdateFromMessage(messageId: string): boolean {
    return this.db.prepare('SELECT 1 FROM public_post_updates WHERE source_message_id = ?').get(messageId) !== undefined;
  }

  /** Incidents with a thread whose post is still open, however long ago the incident itself closed. */
  incidentsWithOpenPosts(): Incident[] {
    return (this.db.prepare(
      'SELECT i.* FROM incidents i JOIN public_posts p ON p.incident_id = i.id WHERE p.resolved_at IS NULL AND i.thread_id IS NOT NULL ORDER BY i.id',
    ).all() as Row[]).map(toIncident);
  }

  /** The newest post written about this monitor incident, open or resolved. `undo` works on this one. */
  latestPostForIncident(incidentId: number): PublicPost | null {
    const r = this.db.prepare('SELECT * FROM public_posts WHERE incident_id = ? ORDER BY id DESC LIMIT 1').get(incidentId) as Row | undefined;
    return r ? this.loadPost(r) : null;
  }

  /**
   * Take the newest update of a post away again, or the whole post when it has only one.
   * Removing the update that closed a post opens the post again, which is refused when the
   * incident behind it has another open post by now. Notices of the update that were queued
   * and not sent are cancelled in the same transaction.
   */
  removeLastUpdate(publicId: string): RemovedUpdate | 'not_found' | 'incident_has_open_post' {
    return this.postTx(() => {
      const row = this.db.prepare('SELECT * FROM public_posts WHERE public_id = ?').get(publicId) as Row | undefined;
      if (!row) return 'not_found';
      const post = this.loadPost(row);
      const last = this.db.prepare('SELECT id, update_id, announced_at FROM public_post_updates WHERE post_id = ? ORDER BY id DESC LIMIT 1').get(row.id as number) as Row | undefined;
      const update = post.updates.at(-1);
      if (!last || !update) return 'not_found';
      const removedPost = post.updates.length === 1;
      const reopened = !removedPost && update.status === 'resolved';
      if (reopened && post.incidentId !== null && this.db.prepare('SELECT 1 FROM public_posts WHERE incident_id = ? AND resolved_at IS NULL AND id != ?').get(post.incidentId, row.id as number)) {
        return 'incident_has_open_post';
      }
      const runRow = this.db.prepare('SELECT * FROM notice_runs WHERE update_id = ?').get(update.id) as Row | undefined;
      const cancelled = this.cancelNoticesInTx(update.id);
      this.db.prepare('DELETE FROM public_post_updates WHERE id = ?').run(last.id as number);
      if (removedPost) {
        this.db.prepare('DELETE FROM public_post_components WHERE post_id = ?').run(row.id as number);
        this.db.prepare('DELETE FROM public_posts WHERE id = ?').run(row.id as number);
      } else if (reopened) {
        this.db.prepare('UPDATE public_posts SET resolved_at = NULL WHERE id = ?').run(row.id as number);
      }
      return {
        post, update, removedPost, reopened, cancelled, noticesPending: last.announced_at === null,
        run: runRow ? { ...toRun(runRow), cancelled: toRun(runRow).cancelled + cancelled } : null,
      };
    });
  }

  // ---- subscriber notices ------------------------------------------------------

  /** Updates that still owe their subscribers a notice, oldest first. */
  unannouncedUpdates(): Array<{ updateId: string; at: number }> {
    return (this.db.prepare('SELECT update_id, at FROM public_post_updates WHERE announced_at IS NULL ORDER BY id').all() as Row[])
      .map((r) => ({ updateId: r.update_id as string, at: r.at as number }));
  }

  /** Mark an update as announced without sending anything. */
  stampAnnounced(updateId: string, now: number): void {
    this.db.prepare('UPDATE public_post_updates SET announced_at = ? WHERE update_id = ? AND announced_at IS NULL').run(now, updateId);
  }

  /** Mark every waiting update as announced without sending anything. Returns how many. */
  stampAllAnnounced(now: number): number {
    return Number(this.db.prepare('UPDATE public_post_updates SET announced_at = ? WHERE announced_at IS NULL').run(now).changes);
  }

  /** An update with the post it belongs to, as they are now. Null once it was undone. */
  getUpdate(updateId: string): { post: PublicPost; update: PostUpdate } | null {
    const r = this.db.prepare('SELECT p.* FROM public_posts p JOIN public_post_updates u ON u.post_id = p.id WHERE u.update_id = ?').get(updateId) as Row | undefined;
    if (!r) return null;
    const post = this.loadPost(r);
    const update = post.updates.find((u) => u.id === updateId);
    return update ? { post, update } : null;
  }

  /**
   * Queue one notice per address for an update and stamp the update, in one transaction.
   * Returns null when the update is gone or was already stamped, so a second call, a
   * restart or an undo in between can never queue an update twice.
   */
  queueNotices(updateId: string, addresses: readonly string[], now: number): number | null {
    return this.postTx(() => {
      const u = this.db.prepare('SELECT id FROM public_post_updates WHERE update_id = ? AND announced_at IS NULL').get(updateId);
      if (!u) return null;
      const add = this.db.prepare('INSERT INTO notice_jobs(update_id, address, created_at) VALUES (?, ?, ?) ON CONFLICT(update_id, address) DO NOTHING');
      let n = 0;
      for (const address of addresses) n += Number(add.run(updateId, address, now).changes);
      this.db.prepare('INSERT INTO notice_runs(update_id, queued_at, recipients) VALUES (?, ?, ?) ON CONFLICT(update_id) DO NOTHING').run(updateId, now, n);
      this.db.prepare('UPDATE public_post_updates SET announced_at = ? WHERE update_id = ?').run(now, updateId);
      return n;
    });
  }

  /** The next notices to send, oldest update first. */
  noticeJobs(limit: number): NoticeJob[] {
    return (this.db.prepare('SELECT id, update_id, address, attempt FROM notice_jobs ORDER BY id LIMIT ?').all(limit) as Row[])
      .map((r) => ({ id: r.id as number, updateId: r.update_id as string, address: r.address as string, attempt: r.attempt as number }));
  }

  /** False once a notice was finished, dropped or cancelled, by this process or by another. */
  hasNoticeJob(jobId: number): boolean {
    return this.db.prepare('SELECT 1 FROM notice_jobs WHERE id = ?').get(jobId) !== undefined;
  }

  /** A notice is done. Its row, and with it the address, is deleted, and the run counts it. */
  finishNotice(jobId: number, outcome: 'sent' | 'dropped'): void {
    this.postTx(() => {
      const r = this.db.prepare('DELETE FROM notice_jobs WHERE id = ? RETURNING update_id').get(jobId) as Row | undefined;
      if (r) this.db.prepare(`UPDATE notice_runs SET ${outcome} = ${outcome} + 1 WHERE update_id = ?`).run(r.update_id as string);
    });
  }

  /** Molted blocked this notice. The next try needs a new dedupe key. */
  bumpNoticeAttempt(jobId: number): void {
    this.db.prepare('UPDATE notice_jobs SET attempt = attempt + 1 WHERE id = ?').run(jobId);
  }

  /** Drop every waiting notice to one address. Returns how many. */
  dropNoticesFor(address: string): number {
    return this.postTx(() => {
      const rows = this.db.prepare('DELETE FROM notice_jobs WHERE address = ? RETURNING update_id').all(address) as Row[];
      for (const r of rows) this.db.prepare('UPDATE notice_runs SET dropped = dropped + 1 WHERE update_id = ?').run(r.update_id as string);
      return rows.length;
    });
  }

  private cancelNoticesInTx(updateId: string | null): number {
    const rows = (updateId === null
      ? this.db.prepare('DELETE FROM notice_jobs RETURNING update_id').all()
      : this.db.prepare('DELETE FROM notice_jobs WHERE update_id = ? RETURNING update_id').all(updateId)) as Row[];
    for (const r of rows) this.db.prepare('UPDATE notice_runs SET cancelled = cancelled + 1 WHERE update_id = ?').run(r.update_id as string);
    return rows.length;
  }

  /** Cancel every waiting notice, of one update or of all. Returns how many. */
  cancelNotices(updateId: string | null = null): number {
    return this.postTx(() => this.cancelNoticesInTx(updateId));
  }

  /** The addresses that still have a notice waiting. Read only to compare with the list, never shown. */
  noticeAddresses(): string[] {
    return (this.db.prepare('SELECT DISTINCT address FROM notice_jobs').all() as Row[]).map((r) => r.address as string);
  }

  /** How many notices wait, and for how many updates. */
  noticeQueue(): { waiting: number; updates: number } {
    const r = this.db.prepare('SELECT COUNT(*) AS waiting, COUNT(DISTINCT update_id) AS updates FROM notice_jobs').get() as Row;
    return { waiting: Number(r.waiting), updates: Number(r.updates) };
  }

  noticeRun(updateId: string): NoticeRun | null {
    const r = this.db.prepare('SELECT * FROM notice_runs WHERE update_id = ?').get(updateId) as Row | undefined;
    return r ? toRun(r) : null;
  }

  pruneNoticeRuns(olderThan: number): void {
    this.db.prepare('DELETE FROM notice_runs WHERE queued_at < ? AND NOT EXISTS (SELECT 1 FROM notice_jobs j WHERE j.update_id = notice_runs.update_id)').run(olderThan);
  }

  // ---- budgets and the subscribe box -------------------------------------------

  /** How often `kind` happened in a window (see limits.ts for the window names). */
  budgetCount(kind: string, window: string): number {
    const r = this.db.prepare('SELECT n FROM budget_counters WHERE kind = ? AND window = ?').get(kind, window) as Row | undefined;
    return r ? Number(r.n) : 0;
  }

  budgetAdd(kind: string, window: string, n = 1): void {
    this.db.prepare('INSERT INTO budget_counters(kind, window, n) VALUES (?, ?, ?) ON CONFLICT(kind, window) DO UPDATE SET n = n + excluded.n').run(kind, window, n);
  }

  /** Windows sort by name, so everything before a day's name is older than that day. */
  pruneBudgets(beforeDay: string): void {
    this.db.prepare('DELETE FROM budget_counters WHERE window < ?').run(beforeDay);
  }

  /** True when this address hash was marked after `since`. */
  hasSubscribeMark(hash: string, since: number): boolean {
    return this.db.prepare('SELECT 1 FROM subscribe_marks WHERE hash = ? AND at > ?').get(hash, since) !== undefined;
  }

  setSubscribeMark(hash: string, now: number): void {
    this.db.prepare('INSERT INTO subscribe_marks(hash, at) VALUES (?, ?) ON CONFLICT(hash) DO UPDATE SET at = excluded.at').run(hash, now);
  }

  clearSubscribeMark(hash: string): void {
    this.db.prepare('DELETE FROM subscribe_marks WHERE hash = ?').run(hash);
  }

  pruneSubscribeMarks(olderThan: number): void {
    this.db.prepare('DELETE FROM subscribe_marks WHERE at < ?').run(olderThan);
  }

  /** Incidents with a thread whose post got an update after `since`. `undo` has to reach these even when the post is closed. */
  incidentsWithRecentPosts(since: number): Incident[] {
    return (this.db.prepare(
      `SELECT DISTINCT i.* FROM incidents i JOIN public_posts p ON p.incident_id = i.id JOIN public_post_updates u ON u.post_id = p.id
       WHERE u.at > ? AND i.thread_id IS NOT NULL ORDER BY i.id`,
    ).all(since) as Row[]).map(toIncident);
  }

  // ---- processed reply messages ---------------------------------------------

  isProcessed(messageId: string): boolean {
    return this.db.prepare('SELECT 1 FROM processed_messages WHERE message_id = ?').get(messageId) !== undefined;
  }

  markProcessed(messageId: string, now: number): void {
    this.db.prepare('INSERT OR IGNORE INTO processed_messages(message_id, at) VALUES (?, ?)').run(messageId, now);
  }

  // ---- meta -----------------------------------------------------------------

  getMeta<T>(key: string): T | null {
    const r = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as Row | undefined;
    if (!r) return null;
    try {
      return JSON.parse(r.value as string) as T;
    } catch {
      return null;
    }
  }

  setMeta(key: string, value: unknown): void {
    this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
  }
}
