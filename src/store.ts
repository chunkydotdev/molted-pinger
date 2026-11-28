// SQLite storage through node:sqlite. Times are epoch milliseconds.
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

function toOutbox(r: Row): OutboxItem {
  return {
    id: r.id as number, incidentId: r.incident_id as number | null, checkId: r.check_id as string | null, event: r.event as OutboxEvent,
    suffix: r.suffix as string, text: r.text as string, createdAt: r.created_at as number, attempt: r.attempt as number,
    tries: r.tries as number, nextAttemptAt: r.next_attempt_at as number, status: r.status as OutboxStatus,
    lastError: r.last_error as string | null, sentAt: r.sent_at as number | null, requestId: r.request_id as string | null,
  };
}

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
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

  pruneResults(olderThan: number): void {
    this.db.prepare('DELETE FROM results WHERE at < ?').run(olderThan);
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
