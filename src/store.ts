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

// ---- public incident posts: types and schema (the publishing slice) ----------------
//
// What the owner publishes to the public status page. A post is never a view of a monitor
// incident: it has its own random id, its own words, and at most a link to the incident it
// was written about. `update_id` is stable and unique, and `announced_at` stays NULL until a
// later slice has told subscribers about that update, so "not announced yet" is
// `WHERE announced_at IS NULL ORDER BY id`.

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
    this.db.exec(POSTS_SCHEMA);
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
  }): PublicPost | 'incident_has_open_post' | 'duplicate_message' {
    return this.postTx(() => {
      if (p.sourceMessageId && this.hasUpdateFromMessage(p.sourceMessageId)) return 'duplicate_message';
      if (p.incidentId !== null && this.db.prepare('SELECT 1 FROM public_posts WHERE incident_id = ? AND resolved_at IS NULL').get(p.incidentId)) return 'incident_has_open_post';
      const publicId = randomBytes(6).toString('hex');
      const row = this.db.prepare('INSERT INTO public_posts(public_id, title, impact, incident_id, created_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING *')
        .get(publicId, p.title, p.impact, p.incidentId, p.at, p.status === 'resolved' ? p.at : null) as Row;
      const addComponent = this.db.prepare('INSERT INTO public_post_components(post_id, position, check_id, name) VALUES (?, ?, ?, ?)');
      p.components.forEach((c, i) => addComponent.run(row.id as number, i, c.checkId, c.name));
      this.db.prepare('INSERT INTO public_post_updates(update_id, post_id, status, text, at, source, source_message_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(randomBytes(8).toString('hex'), row.id as number, p.status, p.text, p.at, p.source, p.sourceMessageId ?? null);
      return this.loadPost(row);
    });
  }

  /** Add an update to an open post. A `resolved` update closes it. Updates are never edited or deleted. */
  addPostUpdate(u: { publicId: string; status: PostStatus; text: string; at: number; source: PostSource; sourceMessageId?: string | null }): PublicPost | 'not_found' | 'already_resolved' | 'duplicate_message' {
    return this.postTx(() => {
      if (u.sourceMessageId && this.hasUpdateFromMessage(u.sourceMessageId)) return 'duplicate_message';
      const row = this.db.prepare('SELECT * FROM public_posts WHERE public_id = ?').get(u.publicId) as Row | undefined;
      if (!row) return 'not_found';
      if (row.resolved_at !== null) return 'already_resolved';
      this.db.prepare('INSERT INTO public_post_updates(update_id, post_id, status, text, at, source, source_message_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(randomBytes(8).toString('hex'), row.id as number, u.status, u.text, u.at, u.source, u.sourceMessageId ?? null);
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
