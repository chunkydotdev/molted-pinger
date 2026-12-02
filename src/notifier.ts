// Incidents to emails. Every email goes through the outbox table, so a block,
// a crash or a Molted outage delays an alert and never loses or doubles it.
import { CLI_COMMAND } from './commands.ts';
import type { CheckConfig, Config } from './config.ts';
import type { CheckResult } from './checker.ts';
import { limitOf, noteMoltedLimit, noteSpend } from './limits.ts';
import { log } from './log.ts';
import { MoltedError, type MoltedClient, type SendAnswer, type SendBody } from './molted.ts';
import { Senders, alertMailboxes, noteAlertMailbox } from './senders.ts';
import type { Incident, OutboxEvent, OutboxItem, Store } from './store.ts';

const MIN = 60_000;
/** Molted's default cooldown per (template bucket, recipient, mailbox). */
const COOLDOWN_MS = 10 * MIN + 5_000;
/** How long a follow-up waits for the incident's thread to show up before it starts a new one. */
const THREAD_WAIT_MS = 5 * MIN;

// Blocks that clear on their own or once a person acts. The email stays in the outbox.
export const RETRYABLE = new Set([
  'cooldown', 'hourly_limit_exceeded', 'daily_limit_exceeded', 'budget_exceeded', 'monthly_limit_exceeded',
  'monthly_budget_exceeded', 'free_sends_paused', 'tenant_paused', 'mailbox_paused', 'mailbox_not_active',
  'trial_not_activated', 'subscription_expired', 'domain_throttled', 'warmup_limit', 'lease_conflict',
  // The sender's domain lost its verification, or never had it. It clears when the DNS records are right again.
  'sender_domain_not_verified',
  'domain_minute_limit_exceeded', 'domain_hourly_limit_exceeded', 'domain_daily_limit_exceeded',
]);

/**
 * The outbox suffix of the answer to an unverified publishing reply. A confirmation's suffix is
 * made of the letters and digits of a message id from Molted, so the hyphen keeps the two apart.
 */
export const NOT_VERIFIED_SUFFIX = 'not-verified';

export interface AlertingHealth {
  outboxDepth: number;
  lastError: { at: string; message: string } | null;
  lastSentAt: string | null;
  sentToday: number;
  maxEmailsPerDay: number;
  capReached: boolean;
}

export function utcMidnight(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export function formatUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (s < 60) return plural(s, 'second');
  const m = Math.floor(s / 60);
  if (m < 60) return plural(m, 'minute');
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${plural(h, 'hour')} ${plural(m % 60, 'minute')}` : plural(h, 'hour');
  return plural(Math.floor(h / 24), 'day');
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function toHtml(text: string): string {
  return `<pre style="font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 14px; white-space: pre-wrap;">${escapeHtml(text)}</pre>`;
}

/** The alerting part of the status page and of doctor. A monitor that cannot alert must say so. */
export function alertingHealth(store: Store, config: Config, now: number): AlertingHealth {
  const err = store.getMeta<{ at: number; message: string }>('last_send_error');
  const lastSent = store.getMeta<number>('last_sent_at');
  const sentToday = store.sentCountSince(utcMidnight(now));
  const pending = store.pendingOutbox().length;
  // An error older than the last accepted send with nothing waiting is history, not a problem.
  const stale = err && lastSent !== null && lastSent > err.at && pending === 0;
  return {
    outboxDepth: pending,
    lastError: err && !stale ? { at: new Date(err.at).toISOString(), message: err.message } : null,
    lastSentAt: lastSent !== null ? new Date(lastSent).toISOString() : null,
    sentToday,
    maxEmailsPerDay: config.limits.maxEmailsPerDay,
    capReached: sentToday >= config.limits.maxEmailsPerDay,
  };
}

const COMMANDS_HELP = [
  'Reply to this email with one command on the first line.',
  '  ack        stop reminders for this incident',
  '  mute 2h    no emails for this check for 2 hours (m, h or d)',
  '  unmute     undo a mute',
  '  status     the state of every check',
].join('\n');

const PUBLISHING_HELP = [
  'This check is on your public status page. Nothing is posted there unless you say so.',
  '  publish            post this incident to the public page',
  '  update <text>      add an update to the post',
  '  resolve            close the post',
  '  undo               take back the last thing you posted',
].join('\n');

/** One direct test email, outside the outbox. `key` makes it idempotent: the same key is sent once. */
export async function sendTestAlert(molted: MoltedClient, alertTo: string, mailboxId: string, key: string): Promise<SendAnswer> {
  const text = [
    'This is a test alert from molted-pinger. Alerting works.',
    'Real alerts arrive like this one. Each incident is one thread, and you can answer it.',
    COMMANDS_HELP,
    'Sent by molted-pinger.',
  ].join('\n\n');
  return molted.requestSend({
    recipientEmail: alertTo, templateId: '_pinger-test', dedupeKey: `pinger-test-${key}`,
    payload: { subject: '[pinger] Test alert', text, html: toHtml(text) },
    mailboxId, sendReason: 'molted-pinger test alert',
  });
}

export class Notifier {
  private config: Config;
  private store: Store;
  private molted: MoltedClient;
  private now: () => number;
  private senders: Senders;
  private flushing = false;

  constructor(opts: { config: Config; store: Store; molted: MoltedClient; now?: () => number }) {
    this.config = opts.config;
    this.store = opts.store;
    this.molted = opts.molted;
    this.now = opts.now ?? Date.now;
    this.senders = new Senders({ molted: opts.molted, now: this.now });
  }

  // ---- what the emails say --------------------------------------------------

  private recentLines(check: CheckConfig): string {
    const rows = this.store.recentResults(check.id, 5).reverse();
    if (rows.length === 0) return '';
    const lines = rows.map((r) => `  ${new Date(r.at).toISOString().slice(11, 19)}  ${r.result.padEnd(4)}  ${String(r.latencyMs).padStart(6)} ms  ${r.reason}`);
    return `Last results, times in UTC.\n${lines.join('\n')}`;
  }

  private footer(incident: Incident): string {
    return `${COMMANDS_HELP}${this.publishingHelp(incident.checkId)}\n\nIncident ${incident.ref}. Sent by molted-pinger.`;
  }

  /** The publishing commands, listed only for a check that is on the public status page. */
  private publishingHelp(checkId: string): string {
    const check = this.config.checks.find((c) => c.id === checkId);
    if (!this.config.public || !check?.public) return '';
    return `\n${PUBLISHING_HELP}`;
  }

  /** One sentence for the recovery email when the owner's post about this incident is still open. Nothing closes a post but the owner. */
  private openPostReminder(incident: Incident): string {
    const post = this.store.openPostForIncident(incident.id);
    if (!post) return '';
    return `The post on the public status page is still open, and it stays open until you reply resolve here or run incident resolve ${post.publicId}.`;
  }

  incidentOpened(incident: Incident, check: CheckConfig, result: CheckResult): void {
    const head = incident.kind === 'down'
      ? `${check.name} is down.\n\nThe last check said ${result.reason}.`
      : `${check.name} is slow.\n\nIt still answers as expected, but the last check took ${result.latencyMs} ms and the limit is ${check.slowMs} ms.`;
    const text = [head, `It started at ${formatUtc(incident.openedAt)}.`, `Checked URL ${check.displayUrl}`, this.recentLines(check), this.footer(incident)].filter(Boolean).join('\n\n');
    this.store.enqueue({ incidentId: incident.id, checkId: check.id, event: 'opened', text, now: this.now() });
  }

  incidentEscalated(incident: Incident, check: CheckConfig, result: CheckResult): void {
    const text = [
      `${check.name} was slow and is now down.\n\nThe last check said ${result.reason}.`,
      `The incident started at ${formatUtc(incident.openedAt)}.`,
      this.recentLines(check),
      this.footer(incident),
    ].filter(Boolean).join('\n\n');
    this.store.enqueue({ incidentId: incident.id, checkId: check.id, event: 'escalated', text, now: this.now() });
  }

  /** Returns false when nothing was ever sent for the incident: then nothing is sent now either. */
  incidentRecovered(incident: Incident, check: CheckConfig): boolean {
    if (this.store.sentCountForIncident(incident.id) === 0) {
      const dropped = this.store.dropPendingForIncident(incident.id, 'the incident closed before its alert was sent');
      log('alert_dropped', { check: check.id, incident: incident.ref, dropped });
      return false;
    }
    const closedAt = incident.closedAt ?? this.now();
    const text = [
      `${check.name} has recovered.\n\nIt was ${incident.kind === 'down' || incident.escalatedAt ? 'down' : 'slow'} for ${formatDuration(closedAt - incident.openedAt)}, from ${formatUtc(incident.openedAt)} to ${formatUtc(closedAt)}.`,
      this.recentLines(check),
      this.openPostReminder(incident),
      `Incident ${incident.ref} is closed. Sent by molted-pinger.`,
    ].filter(Boolean).join('\n\n');
    // Reminders that did not go out yet are pointless now.
    this.store.dropPendingForIncident(incident.id, 'the incident closed');
    this.store.enqueue({ incidentId: incident.id, checkId: check.id, event: 'recovered', text, now: this.now() });
    return true;
  }

  reminder(incident: Incident, check: CheckConfig): void {
    const n = incident.reminders + 1;
    const state = incident.kind === 'down' ? 'down' : 'slow';
    const last = this.store.recentResults(check.id, 1)[0];
    const text = [
      `${check.name} is still ${state}.\n\nIt has been ${state} for ${formatDuration(this.now() - incident.openedAt)}, since ${formatUtc(incident.openedAt)}.${last ? ` The last check said ${last.reason}.` : ''}`,
      this.recentLines(check),
      this.footer(incident),
    ].filter(Boolean).join('\n\n');
    const row = this.store.enqueue({ incidentId: incident.id, checkId: check.id, event: 'reminder', suffix: String(n), text, now: this.now() });
    if (row) this.store.updateIncident(incident.id, { reminders: n, lastReminderAt: this.now() });
  }

  /** A one-line confirmation of a reply command, in the incident's thread. */
  reply(incident: Incident, messageId: string, text: string): void {
    this.store.enqueue({
      incidentId: incident.id, checkId: incident.checkId, event: 'reply', suffix: messageId.replace(/[^A-Za-z0-9]/g, '').slice(0, 32),
      text: `${text}\n\nIncident ${incident.ref}. Sent by molted-pinger.`, now: this.now(),
    });
  }

  /**
   * The one private answer to a publishing reply that could not be verified. It says what
   * happened and how to do the same from the command line. Every word of it is the pinger's
   * own: nothing of the refused reply is passed in, so nothing of it can be passed on.
   *
   * At most one per incident, however many such replies arrive. The outbox allows one row per
   * incident, event and suffix, and this one's suffix is fixed, so the second call writes
   * nothing. Returns whether this call queued it. It goes to `alertTo` like every outbox row,
   * in the incident's thread, and counts toward the daily cap.
   */
  publishingNotVerified(incident: Incident): boolean {
    // With the env file, as the monitor is started: the command reads the config, and a config
    // that names a value from .env does not load without it.
    const cli = `${CLI_COMMAND} incident`;
    const text = [
      'A reply in this thread asked to change the public status page. It could not be verified as coming from you, so nothing was posted and nothing was changed.',
      'Publishing by reply works only when Molted reports that your mail provider passed the DMARC check for the message, and it did not report that for this one. The same can be done from the command line, on the machine the pinger runs on.',
      [
        `  ${cli} publish --check ${incident.checkId}`,
        `  ${cli} list`,
        `  ${cli} update <post id> --text "<what changed>"`,
        `  ${cli} resolve <post id>`,
        `  ${cli} undo <post id>`,
      ].join('\n'),
      'If you did not send that reply, someone else used your address. Nothing was changed. The commands ack, mute, unmute and status still work by reply.',
      'This is the only answer of this kind for this incident. Later replies that cannot be verified are ignored without one.',
      `Incident ${incident.ref}. Sent by molted-pinger.`,
    ].join('\n\n');
    return this.store.enqueue({ incidentId: incident.id, checkId: incident.checkId, event: 'reply', suffix: NOT_VERIFIED_SUFFIX, text, now: this.now() }) !== null;
  }

  // ---- sending --------------------------------------------------------------

  /**
   * The mailbox a new thread starts in: the address the config names, else the default of
   * the workspace. It throws when that mailbox cannot be used, and the email then waits in
   * the outbox. It is never sent from another mailbox instead.
   */
  private async getMailboxId(): Promise<string> {
    const id = (await this.senders.alert(this.config)).id;
    noteAlertMailbox(this.store, id);
    return id;
  }

  private noteError(message: string): void {
    this.store.setMeta('last_send_error', { at: this.now(), message });
  }

  /** What an answer from request-send means for the outbox row. */
  classify(answer: SendAnswer): 'sent' | 'retry' | 'failed' {
    if (answer.status === 'queued' || answer.status === 'scheduled' || answer.status === 'pending_approval') return 'sent';
    if (answer.status === 'blocked') {
      // Our own key again: Molted already has this send. Counting it as sent can never double an email.
      if (answer.reason === 'duplicate') return 'sent';
      if (answer.reason && RETRYABLE.has(answer.reason)) return 'retry';
      return 'failed';
    }
    return 'retry';
  }

  private blockedDelay(attempt: number): number {
    return Math.min(2 * MIN * 2 ** attempt, 15 * MIN);
  }

  private transportDelay(tries: number): number {
    return Math.min(30_000 * 2 ** tries, 10 * MIN);
  }

  /** The Molted thread whose first message has this subject, skipping threads Molted made for blocked sends. */
  private async findThread(subject: string): Promise<string | null> {
    // The alert may have left from an earlier mailbox, when the owner changed the address
    // since. Its thread is there, so every mailbox the alerts have left from is looked at,
    // the newest first. Almost always that is one mailbox and one read.
    const known = alertMailboxes(this.store);
    const ids = known.length > 0 ? known : [await this.getMailboxId()];
    for (const mailboxId of ids) {
      const items = await this.molted.listThreads({ mailboxId, contactEmail: this.config.alertTo, limit: 50 });
      const hits = items
        .filter((t) => t.subject === subject && !(t.metadata && typeof t.metadata === 'object' && (t.metadata as Record<string, unknown>).queue))
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      if (hits[0]) return hits[0].id;
    }
    return null;
  }

  private async threadingHeaders(incident: Incident): Promise<Record<string, string> | undefined> {
    let root = incident.rootMessageId;
    if (!root && incident.threadId) {
      const t = await this.molted.getThread(incident.threadId);
      root = t.envelopedMessages.find((m) => m.metadata.direction === 'outbound' && m.metadata.messageIdHeader)?.metadata.messageIdHeader ?? null;
      if (root && /^<[^<>\s]{1,300}>$/.test(root)) this.store.updateIncident(incident.id, { rootMessageId: root });
      else root = null;
    }
    return root ? { 'In-Reply-To': root, References: root } : undefined;
  }

  private dedupeKey(item: OutboxItem, incident: Incident | null): string {
    const scope = incident ? incident.ref : `x${item.id}`;
    return `pinger-${scope}-${item.event}${item.suffix ? `-${item.suffix}` : ''}-a${item.attempt}`;
  }

  private bucket(event: OutboxEvent, checkId: string | null): string {
    return checkId ? `_pinger-${event}-${checkId}` : `_pinger-${event}`;
  }

  private async sendCapNotice(day: number): Promise<void> {
    const dayKey = new Date(day).toISOString().slice(0, 10);
    if (this.store.getMeta<string>('cap_notice_day') === dayKey) return;
    const max = this.config.limits.maxEmailsPerDay;
    const text = [
      `molted-pinger has sent ${max} emails today, which is the daily limit in its config.`,
      'Alerts are paused until midnight UTC. Checks keep running and the status page stays current.',
      'Alerts for incidents that are still open go out after midnight. Raise limits.maxEmailsPerDay in pinger.config.json if this limit is too low.',
      'Sent by molted-pinger.',
    ].join('\n\n');
    const answer = await this.molted.requestSend({
      recipientEmail: this.config.alertTo, templateId: '_pinger-cap', dedupeKey: `pinger-cap-${dayKey}`,
      payload: { subject: `[pinger] Daily email limit reached, alerts paused until midnight UTC`, text, html: toHtml(text) },
      mailboxId: await this.getMailboxId(), sendReason: 'molted-pinger daily cap notice',
    });
    if (this.classify(answer) === 'sent') {
      noteSpend(this.store);
      this.store.setMeta('cap_notice_day', dayKey);
      log('cap_reached', { max });
    } else {
      this.noteError(`Molted blocked the daily limit notice (${answer.reason ?? answer.status})`);
    }
  }

  /** Try every due outbox row once. Safe to call as often as you like. */
  async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      // Rows of one incident go out in order. A row that has to wait holds the later ones back.
      const held = new Set<number>();
      for (const item of this.store.pendingOutbox()) {
        const scope = item.incidentId ?? -item.id;
        if (held.has(scope)) continue;
        const done = await this.sendItem(item).catch((err: unknown) => {
          this.transportFailure(item, err);
          return false;
        });
        if (!done) held.add(scope);
      }
    } finally {
      this.flushing = false;
    }
  }

  private transportFailure(item: OutboxItem, err: unknown): void {
    const message = err instanceof MoltedError ? err.message : 'unexpected error while sending';
    this.store.updateOutbox(item.id, { tries: item.tries + 1, nextAttemptAt: this.now() + this.transportDelay(item.tries), lastError: message });
    this.noteError(message);
    log('send_failed', { outbox: item.id, event: item.event, check: item.checkId, error: message });
  }

  /** Returns true when the row is finished (sent, dropped or failed), false when it still waits. */
  private async sendItem(item: OutboxItem): Promise<boolean> {
    const now = this.now();
    if (item.nextAttemptAt > now) return false;
    let incident = item.incidentId !== null ? this.store.getIncident(item.incidentId) : null;
    const isAlert = item.event !== 'reply' && item.event !== 'test';

    if (isAlert && item.checkId) {
      const mutedUntil = this.store.getState(item.checkId).mutedUntil;
      if (mutedUntil !== null && mutedUntil > now) {
        this.store.updateOutbox(item.id, { status: 'dropped', lastError: 'the check is muted' });
        return true;
      }
    }

    // The pinger's own hard cap, whatever Molted would allow.
    const midnight = utcMidnight(now);
    if (item.event !== 'test' && this.store.sentCountSince(midnight) >= this.config.limits.maxEmailsPerDay) {
      await this.sendCapNotice(midnight);
      this.store.updateOutbox(item.id, { nextAttemptAt: midnight + 24 * 60 * MIN, lastError: 'daily email limit reached' });
      return false;
    }

    // Molted would block a second email in the same bucket within 10 minutes, and file a blocked
    // thread for it. Wait it out here instead. A reply to a message they sent is exempt in Molted.
    if (item.event !== 'reply') {
      const last = this.store.lastSentAt(item.event, item.checkId);
      if (last !== null && now - last < COOLDOWN_MS) {
        this.store.updateOutbox(item.id, { nextAttemptAt: last + COOLDOWN_MS });
        return false;
      }
    }

    let threadId = incident?.threadId ?? null;
    if (incident && !threadId && incident.firstSentAt !== null) {
      // An earlier email of this incident went out but its thread was not found yet.
      threadId = await this.findThread(incident.subject);
      if (threadId) {
        this.store.updateIncident(incident.id, { threadId });
        incident = { ...incident, threadId };
      } else if (now - incident.firstSentAt < THREAD_WAIT_MS) {
        this.store.updateOutbox(item.id, { nextAttemptAt: now + 30_000 });
        return false;
      }
    }

    const subject = incident
      ? threadId ? `Re: ${incident.subject}` : incident.subject
      : `[pinger] Test alert`;
    const body: SendBody = {
      recipientEmail: this.config.alertTo,
      templateId: this.bucket(item.event, item.checkId),
      dedupeKey: this.dedupeKey(item, incident),
      payload: { subject, text: item.text, html: toHtml(item.text) },
      sendReason: `molted-pinger ${item.event}${incident ? ` for incident ${incident.ref}` : ''}`,
    };
    if (threadId && incident) {
      body.threadId = threadId;
      const headers = await this.threadingHeaders(incident);
      if (headers) body.headers = headers;
    } else {
      body.mailboxId = await this.getMailboxId();
    }

    let answer: SendAnswer;
    try {
      answer = await this.molted.requestSend(body);
    } catch (err) {
      if (err instanceof MoltedError && incident && threadId && (err.status === 404 || err.status === 409)) {
        // The thread is gone, held for review or taken over by a person. Start a new one next time.
        this.store.updateIncident(incident.id, { threadId: null, rootMessageId: null, firstSentAt: null });
        this.store.updateOutbox(item.id, { tries: item.tries + 1, nextAttemptAt: now + 30_000, lastError: err.message });
        this.noteError(`${err.message}. The next email for incident ${incident.ref} starts a new thread.`);
        return false;
      }
      throw err;
    }

    const verdict = this.classify(answer);
    if (verdict === 'retry') {
      const why = `Molted blocked the send (${answer.reason ?? answer.status})`;
      this.store.updateOutbox(item.id, { attempt: item.attempt + 1, nextAttemptAt: now + this.blockedDelay(item.attempt), lastError: why });
      this.noteError(why);
      // The workspace's allowance is used up. Until the window ends, the subscribe box and the
      // notice queue ask Molted for nothing, so the next window belongs to this alert first.
      const limit = limitOf(answer.reason);
      if (limit) noteMoltedLimit(this.store, limit, now);
      log('send_blocked', { outbox: item.id, event: item.event, check: item.checkId, reason: answer.reason ?? answer.status });
      return false;
    }
    if (verdict === 'failed') {
      const why = `Molted refused the send for good (${answer.reason ?? answer.status})`;
      this.store.updateOutbox(item.id, { status: 'failed', lastError: why, requestId: answer.requestId });
      this.noteError(why);
      log('send_refused', { outbox: item.id, event: item.event, check: item.checkId, reason: answer.reason ?? answer.status });
      return true;
    }

    this.store.updateOutbox(item.id, { status: 'sent', sentAt: now, requestId: answer.requestId, lastError: null });
    this.store.setMeta('last_sent_at', now);
    // Taken off what the last budget read said was left, so the notice queue sees it before the next read.
    noteSpend(this.store);
    if (answer.status === 'pending_approval') {
      this.noteError(`Molted is holding an email for approval (${answer.reason ?? 'pending_approval'}). Approve it in the Molted app.`);
    }
    log('sent', { outbox: item.id, event: item.event, check: item.checkId, status: answer.status });
    if (incident && !threadId) {
      this.store.updateIncident(incident.id, { firstSentAt: incident.firstSentAt ?? now });
      const found = await this.findThread(incident.subject).catch(() => null);
      if (found) this.store.updateIncident(incident.id, { threadId: found });
    }
    return true;
  }

  /** One direct email outside the outbox, for `test-alert`. Not counted against the cap. */
  async sendTest(key: string): Promise<SendAnswer> {
    return sendTestAlert(this.molted, this.config.alertTo, await this.getMailboxId(), key);
  }

  health(): AlertingHealth {
    return alertingHealth(this.store, this.config, this.now());
  }
}
