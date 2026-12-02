// Email subscribers of the public status page: the subscribe box and the notices.
//
// Subscribers live in a Molted list with double opt-in. This file never keeps an address
// except inside a queued notice job, which is deleted when the notice is done. Nothing here
// writes an address to a log line, and nothing here is reachable from the public model.
//
// Two rules carry the weight (docs/design.md, "Subscribers"):
//   1. The owner's alerts always come first. A stranger with the subscribe box can make
//      Molted send at most `confirmationsPerHour` and `confirmationsPerDay` emails, notices
//      have a budget of their own, and neither ever goes out while an alert is waiting.
//      Neither goes out either while it would leave the workspace with less than the alert
//      reserve of what Molted itself says may still be sent, or while Molted cannot say.
//   2. A notice is never sent twice and a batch survives a restart. One job per subscriber
//      and update, one send per job, and Molted refuses a second send with the same key.
import { createHmac, createHash, randomBytes } from 'node:crypto';
import type { Config, SubscribersConfig } from './config.ts';
import {
  BUDGET_SCOPES, budgetLeft, budgetNote, budgetReadDue, budgetUsable, dayWindow, hourWindow, limitOf, moltedLimit, nextDay, nextHour, nextMonth,
  noteBudget, noteBudgetFailure, noteMoltedLimit, noteSpend, type BudgetNote, type BudgetScope,
} from './limits.ts';
import { log } from './log.ts';
import { MoltedError, type MoltedClient, type SendAnswer } from './molted.ts';
import { Senders } from './senders.ts';
import { RETRYABLE, formatDuration, formatUtc } from './notifier.ts';
import type { NoticeJob, NoticeRun, PostStatus, PostUpdate, PublicPost, Store } from './store.ts';

const MIN = 60_000;
const DAY = 86_400_000;

// ---- what setup created -----------------------------------------------------------

export const SUBSCRIBERS_KEY = 'subscribers';
const STATS_KEY = 'subscriber_stats';
const HOLD_KEY = 'notice_hold';
const SALT_KEY = 'subscribe_salt';

/** The four things in the owner's Molted workspace that double opt-in needs. Written by `setup`. */
export interface SubscriberSetup {
  listId: string;
  listName: string;
  templateId: string;
  templateSlug: string;
  journeyId: string;
  at: number;
}

export function subscriberSetup(store: Store): SubscriberSetup | null {
  const s = store.getMeta<SubscriberSetup>(SUBSCRIBERS_KEY);
  return s && typeof s.listId === 'string' && s.listId && typeof s.journeyId === 'string' && s.journeyId ? s : null;
}

/** Subscribers are switched on in the config. */
export function subscribersEnabled(config: Config): boolean {
  return config.public?.subscribers.enabled === true;
}

/**
 * Notices are on: the owner switched subscribers on and `setup` has created the list. Only
 * an update published while this is true is ever emailed. Everything else is stamped as
 * announced when it is stored.
 */
export function noticesLive(config: Config, store: Store): boolean {
  return subscribersEnabled(config) && subscriberSetup(store) !== null;
}

/** How many people are on the list, as last read from Molted. Counts only. */
export interface SubscriberStats {
  active: number;
  pending: number;
  at: number;
}

export function subscriberStats(store: Store): SubscriberStats | null {
  const s = store.getMeta<SubscriberStats>(STATS_KEY);
  return s && typeof s.active === 'number' && typeof s.pending === 'number' ? s : null;
}

/**
 * Read the two counts from Molted and store them with the time. One GET, no email. True when
 * the stored counts are fresh now. A failure keeps what was stored and is only logged.
 */
export async function readSubscriberStats(molted: MoltedClient, store: Store, config: Config, now: number): Promise<boolean> {
  const setup = subscriberSetup(store);
  if (!setup || !subscribersEnabled(config)) return false;
  try {
    const s = await molted.listStats(setup.listId);
    store.setMeta(STATS_KEY, { active: s.subscriberCount, pending: s.pendingCount, at: now } satisfies SubscriberStats);
    return true;
  } catch (err) {
    log('subscriber_stats_failed', { status: err instanceof MoltedError ? err.status : -1 });
    return false;
  }
}

/**
 * What is known about how many people a notice reaches, in one or two sentences. A count is
 * a reading with a time, never a promise: the list is read again when the notices are queued,
 * so nothing here may say that nobody will be emailed.
 */
export function confirmedText(stats: SubscriberStats | null, now: number): string {
  if (stats === null) return 'The number of confirmed addresses has not been read from Molted yet';
  const age = now - stats.at;
  const when = age < MIN ? 'just now' : `${formatDuration(age)} ago`;
  const who = stats.active === 0 ? 'no address' : stats.active === 1 ? '1 address' : `${stats.active} addresses`;
  return `At the last check, ${when}, ${who} had confirmed`;
}

// ---- addresses ----------------------------------------------------------------------

// Stricter than the RFC on purpose: letters, digits and . _ + - before the @, a plain
// host name after it. No quotes, no braces, no spaces, nothing a template or a header
// could trip over. An address this refuses can still be put on the list in the Molted app.
const ADDRESS = /^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** The address as it may be sent to Molted, lowercased, or null when it is not a plain address. */
export function parseAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const a = raw.trim().toLowerCase();
  if (a.length < 6 || a.length > 254 || !ADDRESS.test(a)) return null;
  if (a.indexOf('@') > 64) return null;
  return a;
}

/**
 * One key for every spelling of a mailbox that Molted folds into one: a `+tag` is dropped,
 * and Gmail's dots and second domain are ignored. So `a.b+x@googlemail.com` and
 * `ab@gmail.com` share one attempt a day.
 */
export function mailboxKey(address: string): string {
  const at = address.lastIndexOf('@');
  let local = address.slice(0, at).split('+')[0] ?? '';
  let domain = address.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replaceAll('.', '');
  return `${local}@${domain}`;
}

// ---- the words ----------------------------------------------------------------------

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/**
 * The confirmation email, as a Molted template. `{{confirmationUrl}}` is filled in by
 * Molted from the event that the subscribe call records. The page title is the owner's
 * own, written into the template when `setup` creates it.
 */
export function confirmationContent(title: string): { subjectTemplate: string; htmlTemplate: string; textTemplate: string; variables: Array<{ name: string; type: string; required: boolean; description: string }> } {
  const lines = [
    `Someone asked to get email updates from ${title} at this address.`,
    'If that was you, confirm with the link below. It opens a page with one button, and the link is valid for two days.',
    'After you confirm you get an email when an incident is posted, updated or resolved. Nothing else. Every one of them has an unsubscribe link.',
    'If you did not ask for this, ignore this email. You will not be subscribed and you will not hear from us again.',
  ];
  return {
    subjectTemplate: `Confirm your subscription to ${title}`,
    htmlTemplate: [
      `<p>${esc(lines[0]!)}</p>`,
      `<p>${esc(lines[1]!)}</p>`,
      '<p><a href="{{confirmationUrl}}">Confirm subscription</a></p>',
      `<p>${esc(lines[2]!)}</p>`,
      `<p>${esc(lines[3]!)}</p>`,
    ].join('\n'),
    textTemplate: [lines[0], lines[1], '{{confirmationUrl}}', lines[2], lines[3]].join('\n\n'),
    variables: [{ name: 'confirmationUrl', type: 'string', required: true, description: 'The confirm link Molted makes for this subscription.' }],
  };
}

const STATUS_WORD: Record<PostStatus, string> = { investigating: 'Investigating', identified: 'Identified', monitoring: 'Monitoring', resolved: 'Resolved' };

/** Molted replaces this with the recipient's own unsubscribe link and adds the one click unsubscribe headers. */
export const UNSUBSCRIBE_VARIABLE = '{{molted:unsubscribe_url}}';

/**
 * One notice. It says what happened, which components, and the update exactly as it was
 * published. The link goes to `public.pageUrl`, and a page without one gets no link rather
 * than a wrong one. Every value is the owner's public text or a fixed word.
 */
export function noticeContent(config: Config, post: PublicPost, update: PostUpdate): { subject: string; text: string; html: string } {
  const pub = config.public!;
  const word = STATUS_WORD[update.status] ?? 'Update';
  const names = post.components.map((c) => c.name).join(', ');
  const facts: Array<[string, string]> = [['Status', word], ['Affects', names], ['Posted', formatUtc(update.at)]];
  const why = `You get this email because you subscribed to updates from ${pub.title}.`;
  const text = [
    post.title,
    facts.map(([k, v]) => `  ${k.padEnd(7)}  ${v}`).join('\n'),
    update.text,
    pub.pageUrl ? `The status page is at ${pub.pageUrl}` : '',
    `${why}\nUnsubscribe with this link ${UNSUBSCRIBE_VARIABLE}`,
  ].filter(Boolean).join('\n\n');
  const html = [
    `<p><strong>${esc(post.title)}</strong></p>`,
    `<p>${facts.map(([k, v]) => `${k} ${esc(v)}`).join('<br>')}</p>`,
    `<p>${esc(update.text)}</p>`,
    pub.pageUrl ? `<p><a href="${esc(pub.pageUrl)}">Open the status page</a></p>` : '',
    `<p style="color:#737373;font-size:13px">${esc(why)} <a href="${UNSUBSCRIBE_VARIABLE}">Unsubscribe</a></p>`,
  ].filter(Boolean).join('\n');
  return { subject: `[${pub.title}] ${post.title} (${word})`, text, html };
}

/** The key that makes one notice one send. A blocked send uses its key up, so a later try carries the attempt. */
export function noticeDedupeKey(updateId: string, address: string, attempt: number): string {
  const who = createHash('sha256').update(address.toLowerCase()).digest('hex').slice(0, 32);
  return `notice:${updateId}:${who}${attempt > 0 ? `:a${attempt}` : ''}`;
}

/**
 * What a publishing confirmation says about notices: when they leave and to how many
 * people. Empty when notices are off, so a page without subscribers reads as before.
 */
export function noticePlanText(config: Config, store: Store, update: PostUpdate, how: 'reply' | 'cli', now: number): string {
  if (!noticesLive(config, store)) return '';
  const hold = config.public!.subscribers.holdSeconds * 1000;
  const stats = subscriberStats(store);
  // The count is whatever was last stored, so it comes with its age. The command line asks
  // Molted nothing. The reply reader refreshes it a moment before this is called.
  const people = `${confirmedText(stats, now)}${stats === null ? ', so how many people get it is not known' : ''}. The list is read again when the notices leave, and every address that has confirmed by then gets one.`;
  const undo = how === 'reply' ? 'Reply undo before then to take it back and send nothing.' : 'Run incident undo with the post id before then to take it back and send nothing.';
  return `Subscribers get this by email ${hold === 0 ? 'now' : `in ${formatDuration(hold)}`}, at about ${formatUtc(update.at + hold)}. ${people} ${undo}`;
}

/** What `undo` says about the notices of the update it removed. */
export function undoNoticeText(removed: { run: NoticeRun | null; noticesPending: boolean }): string {
  const run = removed.run;
  if (removed.noticesPending) return 'No email was sent to subscribers.';
  if (!run) return '';
  // From the run, which holds what Molted's list said at the moment the notices were queued.
  if (run.sent === 0) return run.recipients === 0 ? 'The list was read when the hold ended and no address had confirmed then, so no email went out.' : `No email had gone out yet. All ${run.recipients} notices were cancelled.`;
  const left = run.cancelled > 0 ? ` The other ${run.cancelled} were cancelled.` : '';
  return `${run.sent} of ${run.recipients} email notices had already been sent and cannot be recalled.${left}`;
}

// ---- how the notice queue is doing -----------------------------------------------

export type NoticeReason = 'idle' | 'sending' | 'hourly_limit' | 'daily_limit' | 'monthly_limit' | 'alerts_first' | 'molted_unreachable' | 'molted_blocked'
  | 'hourly_reserve' | 'daily_reserve' | 'monthly_reserve' | 'budget_unreadable';

// ---- the reserve for the owner's alerts -------------------------------------------

const RESERVE_FIELD: Record<BudgetScope, 'alertReserveHour' | 'alertReserveDay' | 'alertReserveMonth'> = { hour: 'alertReserveHour', day: 'alertReserveDay', month: 'alertReserveMonth' };
const RESERVE_REASON: Record<BudgetScope, NoticeReason> = { hour: 'hourly_reserve', day: 'daily_reserve', month: 'monthly_reserve' };

/**
 * How many emails subscribers may still cause before one of the three windows would be down
 * to its reserve, by the last budget answer. Infinity when no window has a limit. Zero or
 * less means stop. A window the note says nothing about does not count.
 */
export function reserveRoom(note: BudgetNote, sub: SubscribersConfig, now: number): number {
  let room = Infinity;
  for (const scope of BUDGET_SCOPES) {
    const left = budgetLeft(note, scope, now);
    if (typeof left === 'number') room = Math.min(room, left - sub[RESERVE_FIELD[scope]]);
  }
  return room;
}

/** The window whose reserve holds subscriber email back right now, the longest one first. Null when none does. */
export function reserveHold(note: BudgetNote, sub: SubscribersConfig, now: number): { scope: BudgetScope; left: number; reserve: number; limit: number | null } | null {
  for (const scope of BUDGET_SCOPES) {
    const left = budgetLeft(note, scope, now);
    const reserve = sub[RESERVE_FIELD[scope]];
    if (typeof left === 'number' && left - reserve <= 0) return { scope, left, reserve, limit: note[scope].limit };
  }
  return null;
}

/** Published updates whose notices are not queued yet: inside the hold, or past it with no monitor to queue them. */
export interface HeldNotices {
  updates: number;
  /** When the hold of the oldest of them ends, or ended. */
  firstLeavesAt: string;
  /** Confirmed addresses as of `recipientsReadAt`. Null when that was never read. The list is read again when the notices leave. */
  recipients: number | null;
  recipientsReadAt: string | null;
}

export interface NoticeHealth {
  waiting: number;
  /** How many updates the waiting notices belong to. */
  updates: number;
  /** Updates that owe their notices and have none queued yet. Null when there is none. */
  held: HeldNotices | null;
  reason: NoticeReason;
  /** When the queue moves again, when that is known. */
  until: string | null;
  sentThisHour: number;
  sentToday: number;
  perHour: number;
  perDay: number;
  /** Subscribe attempts that reached Molted today, and the ones the budget turned away. */
  confirmationsToday: number;
  confirmationsRefusedToday: number;
  /**
   * What is known of Molted's own numbers. `unreadable` and `ok` are never the same line
   * anywhere: one says how much is left and when it was read, the other says that nobody knows.
   */
  budget: { state: 'ok' | 'unreadable' | 'not_read'; readAt: string | null };
  /** One or two plain sentences for `doctor`. */
  why: string;
}

interface Hold {
  until: number;
  reason: 'molted_unreachable' | 'molted_blocked';
  tries: number;
}

function activeHold(store: Store, now: number): Hold | null {
  const h = store.getMeta<Hold>(HOLD_KEY);
  return h && typeof h.until === 'number' && h.until > now ? h : null;
}

/**
 * Why the queue is not moving right now, or `sending`. Pure: reads the store and the clock.
 * `fresh` is a count the caller read from Molted a moment ago (`doctor` does). Without it the
 * count is the one the monitor last stored, which may be minutes old or missing.
 */
export function noticeHealth(store: Store, config: Config, now: number, fresh?: SubscriberStats | null): NoticeHealth {
  const sub = config.public!.subscribers;
  const q = store.noticeQueue();
  // An update that still owes its notices and is not too old to be emailed at all.
  const owed = noticesLive(config, store) ? store.unannouncedUpdates().filter((u) => now - u.at <= NOTICE_MAX_AGE_MS) : [];
  const stats = fresh ?? subscriberStats(store);
  const firstLeaves = owed.length > 0 ? Math.min(...owed.map((u) => u.at)) + sub.holdSeconds * 1000 : 0;
  const held: HeldNotices | null = owed.length === 0 ? null : {
    updates: owed.length, firstLeavesAt: new Date(firstLeaves).toISOString(),
    recipients: stats ? stats.active : null, recipientsReadAt: stats ? new Date(stats.at).toISOString() : null,
  };
  const some = `${owed.length} published update${owed.length === 1 ? ' is' : 's are'}`;
  const heldWhy = held === null ? ''
    : firstLeaves > now
      ? `${some} inside ${owed.length === 1 ? 'its' : 'their'} hold and not emailed yet. The first notices leave at about ${formatUtc(firstLeaves)}, in ${formatDuration(firstLeaves - now)}. ${confirmedText(stats, now)}. The list is read again when the notices leave. Run incident undo with the post id before then and nobody is emailed. `
      : `${some} past ${owed.length === 1 ? 'its' : 'their'} hold and not emailed yet. ${owed.length === 1 ? 'Its hold' : 'The first hold'} ended at ${formatUtc(firstLeaves)}, ${formatDuration(now - firstLeaves)} ago. The running monitor queues the notices within seconds, so it may not be running. ${confirmedText(stats, now)}. The list is read again when the notices are queued. `;
  const sentThisHour = store.budgetCount('notice', hourWindow(now));
  const sentToday = store.budgetCount('notice', dayWindow(now));
  let reason: NoticeReason = 'idle';
  let until: number | null = null;
  const limit = moltedLimit(store, now);
  const hold = activeHold(store, now);
  const note = budgetNote(store);
  const unread = note !== null && note.failed;
  const reserve = note && !unread ? reserveHold(note, sub, now) : null;
  // A reserve that is not smaller than the whole allowance never lets anything through. Then no time is promised.
  const never = reserve !== null && reserve.limit !== null && reserve.limit <= reserve.reserve;
  if (q.waiting > 0) {
    if (limit) { reason = limit.reason; until = limit.until; }
    else if (hold) { reason = hold.reason; until = hold.until; }
    else if (store.pendingOutbox().length > 0) reason = 'alerts_first';
    else if (sentToday >= sub.noticesPerDay) { reason = 'daily_limit'; until = nextDay(now); }
    else if (sentThisHour >= sub.noticesPerHour) { reason = 'hourly_limit'; until = nextHour(now); }
    else if (unread) reason = 'budget_unreadable';
    else if (reserve) {
      reason = RESERVE_REASON[reserve.scope];
      until = never ? null : reserve.scope === 'hour' ? nextHour(now) : reserve.scope === 'day' ? nextDay(now) : nextMonth(now);
    }
    else reason = 'sending';
  }
  const n = `${q.waiting} notice${q.waiting === 1 ? ' is' : 's are'} waiting`;
  const days = Math.ceil(q.waiting / sub.noticesPerDay);
  const pace = days > 1 ? ` At ${sub.noticesPerDay} a day the queue needs about ${days} more days. A larger list needs a paid Molted plan and higher budgets.` : '';
  const when = until === null ? '' : ` They continue at ${formatUtc(until)}.`;
  const unreadWhy = (): string => `${n}. Molted's send budget could not be read (${note!.failure}), so the pinger cannot tell how much room your own alerts have left and sends no notice until it can.`
    + ` The last try was at ${formatUtc(note!.triedAt)} and the next follows within a minute. ${note!.readAt > 0 ? `It was last read at ${formatUtc(note!.readAt)}.` : 'It has not been read once.'}`;
  const reserveWhy = (): string => {
    const r = reserve!;
    const span = r.scope === 'hour' ? ['this hour', 'an hour'] : r.scope === 'day' ? ['today', 'a day'] : ['this month', 'a month'];
    // A number that nobody refreshed for minutes says so, because then the monitor is probably not running.
    const age = now - note!.readAt;
    const old = age > 5 * MIN ? ` Molted's numbers were read at ${formatUtc(note!.readAt)}, ${formatDuration(age)} ago, so the monitor may not be running.` : '';
    return `${n}. Molted reports ${r.left} send${r.left === 1 ? '' : 's'} left ${span[0]}, and the last ${r.reserve} of ${span[1]} are kept for your own alerts (public.subscribers.${RESERVE_FIELD[r.scope]}).`
      + `${never ? ` The whole allowance of ${span[1]} is ${r.limit}, so no notice can go out while both stay as they are.` : when}${old}`;
  };
  const why = reason === 'idle' ? `No notice is waiting. ${sentToday} of ${sub.noticesPerDay} sent today.`
    : reason === 'budget_unreadable' ? unreadWhy()
    : reason === 'hourly_reserve' || reason === 'daily_reserve' || reason === 'monthly_reserve' ? reserveWhy()
    : reason === 'sending' ? `${n} and going out, at most ${sub.noticesPerHour} an hour and ${sub.noticesPerDay} a day.${pace}`
    : reason === 'alerts_first' ? `${n} behind your own alerts, which are sent first. They continue when the outbox is empty.`
    : reason === 'molted_unreachable' ? `${n}. Molted could not be reached.${when}`
    : reason === 'molted_blocked' ? `${n}. Molted is blocking sends for a reason that is not about one recipient.${when} Run doctor and look at the Molted steps.`
    : limit ? `${n}. Molted says the workspace's ${limit.reason === 'hourly_limit' ? 'hourly' : limit.reason === 'daily_limit' ? 'daily' : 'monthly'} send limit is used up.${when}${pace}`
    : reason === 'daily_limit' ? `${n}. Today's budget of ${sub.noticesPerDay} (public.subscribers.noticesPerDay) is used up.${when}${pace}`
    : `${n}. This hour's budget of ${sub.noticesPerHour} (public.subscribers.noticesPerHour) is used up.${when}${pace}`;
  return {
    waiting: q.waiting, updates: q.updates, held, reason, until: until === null ? null : new Date(until).toISOString(),
    sentThisHour, sentToday, perHour: sub.noticesPerHour, perDay: sub.noticesPerDay,
    // A use of the box that the reserve held back spent its place in the budget and reached nobody.
    confirmationsToday: Math.max(0, store.budgetCount('confirmation', dayWindow(now)) - store.budgetCount('confirmation_unsent', dayWindow(now))),
    confirmationsRefusedToday: store.budgetCount('confirmation_refused', dayWindow(now)),
    budget: { state: note === null ? 'not_read' : unread ? 'unreadable' : 'ok', readAt: note && note.readAt > 0 ? new Date(note.readAt).toISOString() : null },
    why: heldWhy + why,
  };
}

// ---- the subscribe box and the notice queue --------------------------------------

/** How many times one client may use the subscribe box in an hour. */
export const CLIENT_PER_HOUR = 5;
const CLIENT_TABLE_MAX = 5_000;
/** One attempt per mailbox reaches Molted in this time. */
const ADDRESS_WINDOW_MS = DAY;
/** An update older than this is never emailed, whatever kept it waiting. */
export const NOTICE_MAX_AGE_MS = DAY;
const PAGE = 200;
/** Pages overlap, because the list is read newest first and can shift while it is read. */
const PAGE_STEP = 180;
const MAX_PAGES = 600;
const PER_TICK = 10;
const LIST_REFRESH_MS = 10 * MIN;

export class Subscribers {
  private config: Config;
  private sub: SubscribersConfig;
  private store: Store;
  private molted: MoltedClient;
  private now: () => number;
  private clients = new Map<string, { hour: string; n: number }>();
  private chain: Promise<void> = Promise.resolve();
  private ticking = false;
  private senders: Senders;
  private listReadAt = 0;
  private lastLook: (() => Promise<unknown>) | null;
  private budgetRead: Promise<BudgetNote | null> | null = null;

  /**
   * `lastLook` runs once right before an update's notices are queued. The monitor passes the
   * reply reader, so an `undo` that has reached Molted by the end of the hold is seen first.
   */
  constructor(opts: { config: Config; store: Store; molted: MoltedClient; now?: () => number; lastLook?: () => Promise<unknown> }) {
    if (!opts.config.public) throw new Error('no public section');
    this.config = opts.config;
    this.sub = opts.config.public.subscribers;
    this.store = opts.store;
    this.molted = opts.molted;
    this.now = opts.now ?? Date.now;
    this.lastLook = opts.lastLook ?? null;
    this.senders = new Senders({ molted: opts.molted, now: this.now });
  }

  /** The subscribe box is shown and its route answers. */
  open(): boolean {
    return noticesLive(this.config, this.store);
  }

  // ---- the subscribe box ------------------------------------------------------

  private clientAllowed(client: string, now: number): boolean {
    const hour = hourWindow(now);
    const key = client.slice(0, 64);
    const seen = this.clients.get(key);
    if (seen && seen.hour === hour) {
      seen.n++;
      return seen.n <= CLIENT_PER_HOUR;
    }
    if (!seen && this.clients.size >= CLIENT_TABLE_MAX) {
      for (const [k, v] of this.clients) if (v.hour !== hour) this.clients.delete(k);
      // Still full: more clients in one hour than this table holds. Turn the new one away.
      if (this.clients.size >= CLIENT_TABLE_MAX) return false;
    }
    this.clients.set(key, { hour, n: 1 });
    return true;
  }

  private addressHash(address: string): string {
    let salt = this.store.getMeta<string>(SALT_KEY);
    if (!salt) {
      salt = randomBytes(16).toString('hex');
      this.store.setMeta(SALT_KEY, salt);
    }
    return createHmac('sha256', salt).update(mailboxKey(address)).digest('hex');
  }

  /**
   * One use of the subscribe box. It answers at once and does the same work whatever the
   * state of the address: the call to Molted happens after the visitor has their answer,
   * so neither the answer nor the time it takes says anything about the address.
   *
   * `ok` means "show the usual page", whether or not anything was done. `invalid` is the
   * one other answer, for text that is not an address at all.
   */
  subscribe(input: { email: unknown; honeypot: unknown; client: string }): 'ok' | 'invalid' {
    const now = this.now();
    // A filled trap field is a script. It gets the usual page and nothing happens.
    if (typeof input.honeypot === 'string' && input.honeypot !== '') return 'ok';
    const address = parseAddress(input.email);
    if (!address) return 'invalid';
    const setup = subscriberSetup(this.store);
    const hash = this.addressHash(address);
    const hour = hourWindow(now);
    const day = dayWindow(now);
    // Every check runs every time. None of them ends the request early.
    const clientOk = this.clientAllowed(input.client, now);
    const addressOk = !this.store.hasSubscribeMark(hash, now - ADDRESS_WINDOW_MS);
    const budgetOk = this.store.budgetCount('confirmation', hour) < this.sub.confirmationsPerHour
      && this.store.budgetCount('confirmation', day) < this.sub.confirmationsPerDay;
    const moltedOk = moltedLimit(this.store, now) === null;
    if (!setup || !clientOk || !addressOk) return 'ok';
    if (!budgetOk || !moltedOk) {
      this.store.budgetAdd('confirmation_refused', day);
      return 'ok';
    }
    // Spent before the call: a call that fails still used its place in the budget.
    this.store.budgetAdd('confirmation', hour);
    this.store.budgetAdd('confirmation', day);
    this.store.setSubscribeMark(hash, now);
    this.chain = this.chain.then(() => this.forward(setup.listId, address, hash));
    return 'ok';
  }

  // ---- what Molted says is left ------------------------------------------------------

  /**
   * The last budget answer when it may still be used, read again when it may not. Null means
   * the pinger does not know what is left, and then nothing is sent to subscribers: "could
   * not look" is never taken for "plenty left". Molted is asked at most once a minute.
   */
  private async budget(now: number): Promise<BudgetNote | null> {
    const note = budgetNote(this.store);
    if (budgetUsable(note, now)) return note;
    if (!budgetReadDue(note, now)) return null;
    // The notice queue and the subscribe box may ask in the same moment. One read serves both.
    this.budgetRead ??= this.molted.getBudget().then(
      (budget) => noteBudget(this.store, budget, now),
      (err: unknown) => {
        const status = err instanceof MoltedError ? err.status : -1;
        const failure = status > 0 ? `Molted answered ${status}` : err instanceof MoltedError && err.code === 'bad_budget' ? 'the answer was not a budget' : 'Molted could not be reached';
        noteBudgetFailure(this.store, failure, now);
        log('budget_read_failed', { status });
        return null;
      },
    ).finally(() => { this.budgetRead = null; });
    return this.budgetRead;
  }

  /** The call to the list's subscribe route. Only the outcome is logged, never the address. */
  private async forward(listId: string, address: string, hash: string): Promise<void> {
    // The visitor has their answer. Now, and only now, Molted's own numbers are looked at: a
    // confirmation that would eat into the reserve for the owner's alerts is not asked for.
    const now = this.now();
    const note = await this.budget(now).catch(() => null);
    if (!note || reserveRoom(note, this.sub, now) < 1) {
      // Nothing reached Molted, so the person may try again. The place in the budget stays spent.
      this.store.clearSubscribeMark(hash);
      this.store.budgetAdd('confirmation_refused', dayWindow(now));
      this.store.budgetAdd('confirmation_unsent', dayWindow(now));
      log('subscribe_not_forwarded', { why: note ? 'alert_reserve' : 'budget_unreadable' });
      return;
    }
    // Counted before the call, like its place in the budget: a call whose answer is lost may still cost an email.
    noteSpend(this.store);
    try {
      const status = await this.molted.subscribe(listId, address);
      log('subscribe_forwarded', { status });
    } catch (err) {
      const status = err instanceof MoltedError ? err.status : -1;
      // Molted said no to this address (it is suppressed, for one). The mark stays.
      // Anything else was not about the address, so the person may try again today.
      if (!(status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 429)) this.store.clearSubscribeMark(hash);
      log('subscribe_not_forwarded', { status });
    }
  }

  /** Resolves when every subscribe call made so far has been answered. For a clean stop, and for tests. */
  async idle(): Promise<void> {
    await this.chain;
  }

  // ---- reading the list ------------------------------------------------------------

  /** The confirmed subscribers, read page by page. Also refreshes the counts. Throws when Molted cannot be read. */
  private async activeAddresses(listId: string): Promise<Set<string>> {
    const active = new Set<string>();
    const pending = new Set<string>();
    for (let page = 0; page < MAX_PAGES; page++) {
      const rows = await this.molted.listSubscribers(listId, PAGE, page * PAGE_STEP);
      for (const r of rows) {
        const email = r.email.trim();
        if (!email.includes('@') || email.length > 254 || /[\s\u0000-\u001f\u007f<>]/.test(email)) continue;
        if (r.status === 'active') active.add(email);
        else if (r.status === 'pending') pending.add(email);
      }
      if (rows.length < PAGE) break;
    }
    this.listReadAt = this.now();
    this.store.setMeta(STATS_KEY, { active: active.size, pending: pending.size, at: this.listReadAt } satisfies SubscriberStats);
    return active;
  }

  /** Read the counts from Molted, for the confirmation of a publishing command and for the page. */
  async refreshStats(): Promise<void> {
    await readSubscriberStats(this.molted, this.store, this.config, this.now());
  }

  // ---- notices ---------------------------------------------------------------------

  /** One pass: queue the updates whose hold is over, then send what the budgets allow. Safe to call as often as you like. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const setup = subscriberSetup(this.store);
      if (!setup || !subscribersEnabled(this.config)) return;
      await this.queueDue(setup);
      await this.sendDue(setup);
    } catch (err) {
      log('notice_tick_failed', { error: err instanceof Error ? err.name : 'error', status: err instanceof MoltedError ? err.status : -1 });
    } finally {
      this.ticking = false;
    }
  }

  private async queueDue(setup: SubscriberSetup): Promise<void> {
    const now = this.now();
    const hold = this.sub.holdSeconds * 1000;
    let active: Set<string> | null = null;
    const due = this.store.unannouncedUpdates();
    if (this.lastLook && due.some((u) => now >= u.at + hold && now - u.at <= NOTICE_MAX_AGE_MS)) {
      await this.lastLook().catch(() => undefined);
    }
    // Read again: the last look may have removed one.
    for (const u of this.lastLook ? this.store.unannouncedUpdates() : due) {
      if (now - u.at > NOTICE_MAX_AGE_MS) {
        // Old news is not emailed: the monitor was off, or Molted could not be read, for a day.
        this.store.stampAnnounced(u.updateId, now);
        log('notice_skipped_old', { update: u.updateId });
        continue;
      }
      if (now < u.at + hold) continue;
      try {
        active ??= await this.activeAddresses(setup.listId);
      } catch (err) {
        // The update keeps its empty mark and is tried again on the next pass.
        log('subscriber_read_failed', { status: err instanceof MoltedError ? err.status : -1 });
        return;
      }
      const queued = this.store.queueNotices(u.updateId, [...active], now);
      if (queued !== null) log('notices_queued', { update: u.updateId, recipients: queued });
    }
  }

  /**
   * The mailbox notices leave from. It throws when that mailbox cannot be used, and the
   * queue then waits. A notice is never sent from the owner's alert mailbox instead.
   */
  private async getMailboxId(): Promise<string> {
    return (await this.senders.subscriber(this.config, this.store)).id;
  }

  private holdQueue(reason: Hold['reason'], now: number): void {
    const tries = (this.store.getMeta<Hold>(HOLD_KEY)?.tries ?? 0) + 1;
    const wait = reason === 'molted_blocked' ? 10 * MIN : Math.min(30_000 * 2 ** (tries - 1), 10 * MIN);
    this.store.setMeta(HOLD_KEY, { until: now + wait, reason, tries } satisfies Hold);
  }

  private async sendDue(setup: SubscriberSetup): Promise<void> {
    const now = this.now();
    if (this.store.noticeQueue().waiting === 0) return;
    if (moltedLimit(this.store, now) || activeHold(this.store, now)) return;
    // The owner's alerts first. While one waits, for whatever reason, no notice asks Molted for anything.
    if (this.store.pendingOutbox().length > 0) return;
    const hour = hourWindow(now);
    const day = dayWindow(now);
    const fixed = Math.min(
      this.sub.noticesPerHour - this.store.budgetCount('notice', hour),
      this.sub.noticesPerDay - this.store.budgetCount('notice', day),
      PER_TICK,
    );
    if (fixed <= 0) return;
    // The budgets in the config are an upper bound. What Molted says is left, less the reserve
    // for the owner's alerts, is the other one. Not knowing it sends nothing.
    const note = await this.budget(now);
    if (!note) return;
    const room = Math.min(fixed, reserveRoom(note, this.sub, now));
    if (room <= 0) return;

    // A queue can wait for days. Before more of it goes out, drop the people who left the list since.
    if (now - this.listReadAt > LIST_REFRESH_MS) {
      try {
        const active = await this.activeAddresses(setup.listId);
        let gone = 0;
        for (const address of this.store.noticeAddresses()) if (!active.has(address)) gone += this.store.dropNoticesFor(address);
        if (gone > 0) log('notices_dropped', { why: 'no longer subscribed', notices: gone });
      } catch (err) {
        log('subscriber_read_failed', { status: err instanceof MoltedError ? err.status : -1 });
        this.holdQueue('molted_unreachable', now);
        return;
      }
    }

    for (const job of this.store.noticeJobs(room)) {
      if (!(await this.sendOne(setup, job, now))) return;
    }
    this.store.setMeta(HOLD_KEY, { until: 0, reason: 'molted_unreachable', tries: 0 } satisfies Hold);
  }

  /** Returns false when the rest of the queue has to wait. */
  private async sendOne(setup: SubscriberSetup, job: NoticeJob, now: number): Promise<boolean> {
    // The batch was read a moment ago. This job may be gone by now: its recipient turned out
    // to be suppressed earlier in this pass, or an `undo` in another process cancelled it.
    if (!this.store.hasNoticeJob(job.id)) return true;
    const found = this.store.getUpdate(job.updateId);
    if (!found) {
      // The update was undone after its notices were queued.
      this.store.cancelNotices(job.updateId);
      return true;
    }
    const content = noticeContent(this.config, found.post, found.update);
    let answer: SendAnswer;
    try {
      answer = await this.molted.requestSend({
        recipientEmail: job.address,
        templateId: `_pinger-notice-${job.updateId}`,
        dedupeKey: noticeDedupeKey(job.updateId, job.address, job.attempt),
        payload: content,
        mailboxId: await this.getMailboxId(),
        sendReason: `molted-pinger status notice for post ${found.post.publicId}`,
      });
    } catch (err) {
      const status = err instanceof MoltedError ? err.status : -1;
      if (status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 429) {
        // Molted will not take this one request, most likely because of the address. The others go on.
        this.store.finishNotice(job.id, 'dropped');
        log('notice_dropped', { update: job.updateId, why: `status ${status}` });
        return true;
      }
      // The job stays as it is, with the same key: if Molted did take the send, the next try answers "duplicate".
      // The subscriber mailbox is gone or cannot send. That is not an outage. It needs `setup` or the owner.
      const noSender = err instanceof MoltedError && err.code === 'no_mailbox';
      this.holdQueue(status === 401 || status === 403 || noSender ? 'molted_blocked' : 'molted_unreachable', now);
      log('notice_send_failed', { update: job.updateId, status, ...(noSender ? { why: 'no_sender' } : {}) });
      return false;
    }

    if (answer.status === 'queued' || answer.status === 'scheduled' || answer.status === 'pending_approval') {
      this.store.budgetAdd('notice', hourWindow(now));
      this.store.budgetAdd('notice', dayWindow(now));
      noteSpend(this.store);
      this.store.finishNotice(job.id, 'sent');
      return true;
    }
    const reason = answer.reason ?? answer.status;
    // Our own key again: Molted already has this notice. Counting it as sent can never double an email.
    if (answer.status === 'blocked' && reason === 'duplicate') {
      this.store.finishNotice(job.id, 'sent');
      return true;
    }
    if (answer.status === 'blocked' && reason === 'suppressed') {
      // They unsubscribed with the link in a notice, or their mailbox bounced. Molted will not
      // mail them again. The pinger does not expect the list to show that, so it takes them off
      // the list itself and drops their notices.
      await this.molted.unsubscribe(setup.listId, job.address).catch((err: unknown) => {
        log('list_unsubscribe_failed', { status: err instanceof MoltedError ? err.status : -1 });
      });
      const dropped = this.store.dropNoticesFor(job.address);
      log('notices_dropped', { why: 'suppressed', notices: dropped });
      return true;
    }
    const limit = limitOf(answer.reason);
    if (limit || answer.status !== 'blocked' || RETRYABLE.has(reason)) {
      // A blocked send uses its dedupe key up, so the next try is a new attempt.
      this.store.bumpNoticeAttempt(job.id);
      if (limit) noteMoltedLimit(this.store, limit, now);
      else this.holdQueue('molted_blocked', now);
      log('notice_blocked', { update: job.updateId, reason });
      return false;
    }
    this.store.finishNotice(job.id, 'dropped');
    log('notice_dropped', { update: job.updateId, why: reason });
    return true;
  }

  /** Housekeeping, cheap enough to run every few minutes. */
  maintain(): void {
    const now = this.now();
    this.store.pruneSubscribeMarks(now - ADDRESS_WINDOW_MS);
    this.store.pruneBudgets(dayWindow(now - 2 * DAY));
    this.store.pruneNoticeRuns(now - 30 * DAY);
  }

  health(): NoticeHealth {
    return noticeHealth(this.store, this.config, this.now());
  }
}

/**
 * Subscribers are off, or were switched off. Whatever was waiting is cancelled and
 * stamped, so switching them on again later never emails old news.
 */
export function retireNotices(store: Store, now: number): void {
  const cancelled = store.cancelNotices();
  const stamped = store.stampAllAnnounced(now);
  if (cancelled > 0 || stamped > 0) log('notices_retired', { cancelled, stamped });
}
