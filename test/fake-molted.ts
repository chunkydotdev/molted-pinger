// An in-process fake of the Molted routes the pinger uses. Each behaviour here
// was read from the Molted source or reference on 2026-11-27 and is listed in
// docs/molted-api-notes.md. When Molted changes, change the notes and this
// file together. It is not a convenient guess: for example a blocked send
// uses up its dedupeKey, exactly as the real send path does.
//
// Lists, templates and journeys were added on 2026-12-01 from Molted's public
// reference and docs/molted-lists-notes.md. Where the reference leaves a detail
// open, the fake takes the less helpful reading, so the tests show what the
// pinger does on its own.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

export interface FakeMessage {
  id: string;
  threadId: string;
  direction: 'inbound' | 'outbound';
  fromEmail: string;
  toEmail: string;
  subject: string | null;
  bodyText: string | null;
  bodyHtml: string | null;
  messageIdHeader: string | null;
  createdAt: string;
  flags: string[];
  injectionRisk: string | null;
  /** The DMARC result the receiving provider stored. null means the results carry no DMARC verdict. */
  dmarc?: string | null;
  /** True when no authentication results were stored at all: the thread read then has no `emailAuth`. */
  noAuth?: boolean;
  headers?: Record<string, string>;
}

/** One mailbox of the workspace. `deleted` ones are gone from every route and keep their address. */
export interface FakeMailbox {
  id: string;
  address: string;
  displayName: string | null;
  status: 'active' | 'provisioning' | 'paused';
  /** The owner chose it as the default. The effective default is this one while it is active, else the oldest active one. */
  chosenDefault: boolean;
  createdMs: number;
  deleted: boolean;
}

export interface FakeDomain {
  id: string;
  domain: string;
  status: 'pending' | 'verified' | 'failed' | 'temporary_failure' | 'not_started';
  createdMs: number;
}

export interface FakeThread {
  id: string;
  mailboxId: string;
  contactEmail: string;
  subject: string | null;
  status: string;
  metadata: Record<string, unknown>;
  messages: FakeMessage[];
  createdAt: string;
  updatedAt: string;
  held: boolean;
}

export interface FakeSend {
  requestId: string;
  dedupeKey: string;
  templateId: string;
  recipientEmail: string;
  mailboxId: string;
  /** The address the send went out from, and the sender name beside it. Null is a bare address. */
  fromEmail: string;
  fromName: string | null;
  threadId: string | null;
  status: 'queued' | 'blocked';
  reason?: string;
  at: number;
  payload: Record<string, unknown>;
  headers?: Record<string, string>;
  /** The unsubscribe link Molted put where the body carried `{{molted:unsubscribe_url}}`. Null when the body had none. */
  unsubscribeUrl?: string | null;
  /** True when the send got the one click unsubscribe headers, which is exactly when the link landed in the body. */
  listUnsubscribe?: boolean;
}

export interface FakeList {
  id: string;
  name: string;
  description: string | null;
  type: string;
  doubleOptIn: boolean;
  status: 'active' | 'paused' | 'archived';
  createdAt: string;
  updatedAt: string;
}

export interface FakeSubscription {
  id: string;
  listId: string;
  contactId: string;
  /** The address as first seen, canonical: lowercased and trimmed. */
  email: string;
  status: 'pending' | 'active' | 'unsubscribed';
  source: string;
  subscribedAt: string | null;
  unsubscribedAt: string | null;
  pendingSince: number | null;
  createdAt: string;
  createdMs: number;
}

export interface FakeTemplateVersion {
  id: string;
  version: number;
  subjectTemplate: string;
  htmlTemplate: string;
  textTemplate: string | null;
  variables: Array<{ name: string; required?: boolean }>;
  lintPassed: boolean;
}

export interface FakeTemplate {
  id: string;
  slug: string;
  name: string;
  type: string;
  approvalRequired: boolean;
  status: 'draft' | 'active';
  currentVersionId: string | null;
  versions: FakeTemplateVersion[];
}

export interface FakeJourney {
  id: string;
  name: string;
  status: 'draft' | 'active' | 'paused' | 'archived';
  triggerEvent: string;
  triggerConditions: Record<string, unknown>;
  steps: Array<{ id: string; stepOrder: number; stepType: string; config: Record<string, unknown> }>;
}

/**
 * The words the reference names for the display name screening on the shared domain, and the
 * shape of an address or a domain. Molted's own list is longer and is not public, so the
 * pinger must never claim to know it: it can only repeat what Molted answers.
 */
const SCREENED_WORDS = ['support', 'billing', 'admin', 'official', 'verification', 'bank', 'team', 'noreply', 'alert', 'alerts'];
export function screenedDisplayName(name: string): boolean {
  if (name.includes('@') || /[a-z0-9]\.[a-z]{2,}/i.test(name)) return true;
  const tokens = name.toLowerCase().split(/[\s\-_.]+/).filter(Boolean);
  return SCREENED_WORDS.some((w) => tokens.includes(w));
}
/** Role-like local parts nobody may hold on the shared domain. The reference names these and "others". */
const RESERVED_LOCAL_PARTS = ['admin', 'support', 'security', 'billing', 'postmaster'];

/** A confirmation email a journey sent, or one that waits at Molted for the next send window. */
export interface FakeConfirmation {
  to: string;
  listId: string;
  subscriptionId: string;
  confirmationUrl: string;
  subject: string;
  html: string;
  text: string | null;
  at: number;
  /** The mailbox the journey step sent from: the one its config names, else the workspace default. */
  mailboxId: string;
  fromEmail: string;
  fromName: string | null;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** The confirm link is valid this long, and a pending row that never confirms is dropped after a week. */
const CONFIRM_TTL_MS = 48 * HOUR_MS;
const PENDING_TTL_MS = 7 * DAY_MS;

/**
 * One mailbox, however it is spelled: case, a `+tag`, Gmail's dots and Gmail's second domain
 * all fold into one. Molted's agent reference, Subscriber Management.
 */
export function foldMailbox(email: string): string {
  const a = email.trim().toLowerCase();
  const at = a.lastIndexOf('@');
  if (at < 0) return a;
  let local = a.slice(0, at).split('+')[0] ?? '';
  let domain = a.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replaceAll('.', '');
  return `${local}@${domain}`;
}

export interface RecordedRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

const RESERVED = /(@|\.)(example\.(com|net|org)|[^@]*\.(test|example|invalid|localhost))$/i;

export class FakeMolted {
  server: http.Server | null = null;
  baseUrl = '';
  requests: RecordedRequest[] = [];

  // ---- switches -----------------------------------------------------------
  signupsClosed = false;
  /** Production rate-limits sign-up per client. Seen live 2026-11-27. */
  signupRateLimited = false;
  /** 'trial' blocks sends with trial_not_activated until a plan is active. */
  plan: 'trial' | 'free' = 'trial';
  /** True once a person owns the workspace (take-over or claim done). */
  ownerHuman = false;
  /** Next N request-send calls answer blocked: cooldown whatever the history. */
  forceCooldown = 0;
  dailyLimitHit = false;
  freeSendsPaused = false;
  /** Next N calls to any Bearer route answer 503. */
  fail5xx = 0;
  /** Next N request-send calls answer 503 and record nothing. */
  failSends = 0;
  /** While true, a list's stats route answers 503. Everything else works. */
  failStats = false;
  /** Next N request-send calls are accepted and recorded, and their answer is lost on the way back. */
  dropSendAnswers = 0;
  /** Thread projection failed (non-fatal in Molted): the send is queued, no thread appears. */
  skipProjection = false;
  cooldownMinutes = 10;
  now: () => number = () => Date.now();

  // ---- state --------------------------------------------------------------
  accountEmail: string | null = null;
  /** The sign-up name. Molted uses it for the account, the workspace, and the first mailbox's sender name. */
  accountName: string | null = null;
  /** The next rename of the mailbox answers 503. */
  renameFails = false;
  /** The next N key creations answer 503. */
  keyCreateFails = 0;
  /** The sign-up creates the account but the answer is lost (the connection drops). */
  dropSignUpAnswer = false;
  password: string | null = null;
  sessionCookie: string | null = null;
  keys = new Set<string>();
  // ---- mailboxes and domains (docs/molted-api-notes.md, "Mailboxes and domains") ----
  sharedDomain = 'agent.molted.email';
  /** Every mailbox of the workspace. The first is the one the sign-up made. */
  mailboxes: FakeMailbox[] = [{ id: randomUUID(), address: 'pinger@agent.molted.email', displayName: null, status: 'active', chosenDefault: false, createdMs: Date.UTC(2026, 10, 1), deleted: false }];
  /** The plan's mailbox limit. Free and the trial allow 3. Null is no limit. */
  mailboxLimit: number | null = 3;
  /** The key lacks the `admin` scope: creating or changing a mailbox answers 403. */
  mailboxWritesDenied = false;
  /** The key lacks the `read` scope: the mailbox list answers 403. The setup answer still lists them. */
  mailboxListDenied = false;
  /** Next N reads of the mailbox list answer 503. */
  failMailboxList = 0;
  /** Next N reads of the domain list answer 503. */
  failDomainList = 0;
  /** Custom domains of this workspace. */
  domains: FakeDomain[] = [];
  /** Addresses on the shared domain that another workspace holds. */
  takenElsewhere = new Set<string>();
  /** Custom domains another workspace has verified. */
  domainsVerifiedElsewhere = new Set<string>();
  /** Every POST that created a mailbox, and every PATCH of one, as the pinger sent them. */
  mailboxWrites: Array<{ method: string; id: string | null; body: Record<string, unknown> }> = [];

  /** The mailbox the sign-up made. The single-mailbox tests read and write these three. */
  get mailboxId(): string { return this.mailboxes[0]!.id; }
  get mailboxAddress(): string { return this.mailboxes[0]!.address; }
  set mailboxAddress(v: string) { this.mailboxes[0]!.address = v; }
  get mailboxDisplayName(): string | null { return this.mailboxes[0]!.displayName; }
  set mailboxDisplayName(v: string | null) { this.mailboxes[0]!.displayName = v; }

  /** A mailbox as the owner would have made it in the app, without any of the create checks. */
  seedMailbox(over: Partial<FakeMailbox> & { address: string }): FakeMailbox {
    const m: FakeMailbox = { id: randomUUID(), displayName: null, status: 'active', chosenDefault: false, createdMs: Math.max(...this.mailboxes.map((x) => x.createdMs)) + 1000, deleted: false, ...over };
    if (m.chosenDefault) for (const o of this.mailboxes) o.chosenDefault = false;
    this.mailboxes.push(m);
    return m;
  }

  seedDomain(domain: string, status: FakeDomain['status'] = 'verified'): FakeDomain {
    const d: FakeDomain = { id: randomUUID(), domain: domain.toLowerCase(), status, createdMs: Date.UTC(2026, 10, 1) + this.domains.length };
    this.domains.push(d);
    return d;
  }

  private liveMailboxes(): FakeMailbox[] {
    return this.mailboxes.filter((m) => !m.deleted);
  }

  mailboxByAddress(address: string): FakeMailbox | null {
    return this.liveMailboxes().find((m) => m.address.toLowerCase() === address.toLowerCase()) ?? null;
  }

  /** The chosen default while it is active, else the oldest active mailbox. Null when none is active. */
  defaultMailbox(): FakeMailbox | null {
    const active = this.liveMailboxes().filter((m) => m.status === 'active').sort((a, b) => a.createdMs - b.createdMs || (a.id < b.id ? -1 : 1));
    return active.find((m) => m.chosenDefault) ?? active[0] ?? null;
  }

  private domainOf(address: string): string {
    return address.slice(address.lastIndexOf('@') + 1).toLowerCase();
  }

  private onSharedDomain(m: FakeMailbox): boolean {
    return this.domainOf(m.address) === this.sharedDomain;
  }

  /** A verified domain that is failing its DNS checks for a while still counts as the workspace's own. */
  private domainOwned(domain: string): boolean {
    return this.domains.some((d) => d.domain === domain && (d.status === 'verified' || d.status === 'temporary_failure'));
  }

  /** The name a recipient sees. On the shared domain a screened name goes out bare, on every send. */
  private senderName(m: FakeMailbox): string | null {
    if (!m.displayName) return null;
    return this.onSharedDomain(m) && screenedDisplayName(m.displayName) ? null : m.displayName;
  }

  /** Why a send from this mailbox is blocked, or null. */
  private mailboxBlock(m: FakeMailbox): string | null {
    if (m.status === 'paused') return 'mailbox_paused';
    if (m.status !== 'active') return 'mailbox_not_active';
    if (!this.onSharedDomain(m) && !this.domainOwned(this.domainOf(m.address))) return 'sender_domain_not_verified';
    return null;
  }

  private mailboxView(m: FakeMailbox): Record<string, unknown> {
    return {
      id: m.id, tenantId: this.tenantId, address: m.address, displayName: m.displayName, status: m.status, autonomyLevel: 3, catchAll: false,
      isSharedDomain: this.onSharedDomain(m), isDefault: this.defaultMailbox()?.id === m.id, replyDeadlinesEnabled: false, config: {},
      createdAt: new Date(m.createdMs).toISOString(), updatedAt: new Date(m.createdMs).toISOString(),
    };
  }

  /** An inbound message to one of the workspace's addresses, as mail from outside arrives: it joins the newest thread that mailbox has with the sender, else it starts one. */
  deliverInbound(toAddress: string, m: { from: string; text: string; subject?: string }): FakeMessage {
    const box = this.mailboxByAddress(toAddress);
    if (!box) throw new Error(`no mailbox ${toAddress}`);
    const mine = [...this.threads.values()].filter((t) => t.mailboxId === box.id && t.contactEmail.toLowerCase() === m.from.toLowerCase());
    const thread = mine.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0] ?? this.newThread(m.from, m.subject ?? null, {}, box.id);
    return this.addInbound(thread.id, m);
  }

  tenantId = 'tenant-pinger-a1b2c3d4';
  takeoverSentAt: number | null = null;
  takeoverEmails = 0;
  claimLinks = 0;
  sends: FakeSend[] = [];
  threads = new Map<string, FakeThread>();

  // ---- lists, templates, journeys (docs/molted-lists-notes.md) -----------------
  lists = new Map<string, FakeList>();
  subscriptions: FakeSubscription[] = [];
  templates = new Map<string, FakeTemplate>();
  journeys = new Map<string, FakeJourney>();
  /** Workspace suppressions by folded mailbox: the reason code. A list row never changes because of one. */
  suppressions = new Map<string, string>();
  /** Confirmation emails that went out. */
  confirmations: FakeConfirmation[] = [];
  /** Confirmation emails held back by a send limit. Modelled as sent later, in the next window (docs/molted-lists-notes.md, assumption 8). */
  deferredConfirmations: FakeConfirmation[] = [];
  /** Subscribes that recorded the pending event and led to no email, with why. */
  lostConfirmations: Array<{ to: string; why: string }> = [];
  /**
   * The workspace's send limits, per UTC clock hour and UTC day. Null is no limit. Single
   * sends, journey sends and so confirmation emails all count against the same two numbers.
   * A blocked send does not count.
   */
  hourlyLimit: number | null = null;
  dailyLimit: number | null = null;
  /** Per UTC calendar month, counted like the other two. */
  monthlyLimit: number | null = null;
  private sentIn = new Map<string, number>();
  /** Next N budget reads answer 503. */
  failBudget = 0;
  /** The budget route does not exist: every read answers 404. */
  budgetMissing = false;
  /** When set, the budget read answers 200 with exactly this body. For shapes the pinger must not trust. */
  budgetBody: unknown = undefined;
  /** The template needs a person's approval before a version is live. */
  templateApprovalRequired = false;
  /** While true, subscribe calls get no answer until `releaseSubscribes()`. For showing that nobody waits on them. */
  holdSubscribes = false;
  private heldSubscribes: Array<() => void> = [];

  releaseSubscribes(): void {
    this.holdSubscribes = false;
    for (const go of this.heldSubscribes.splice(0)) go();
  }

  private hourKey(): string { return `h:${new Date(this.now()).toISOString().slice(0, 13)}`; }
  private dayKey(): string { return `d:${new Date(this.now()).toISOString().slice(0, 10)}`; }
  private monthKey(): string { return `m:${new Date(this.now()).toISOString().slice(0, 7)}`; }

  /** The limit a send would hit right now, or null. Counts nothing. */
  private quotaBlock(): 'hourly_limit_exceeded' | 'daily_limit_exceeded' | 'monthly_limit_exceeded' | null {
    if (this.dailyLimitHit) return 'daily_limit_exceeded';
    if (this.monthlyLimit !== null && (this.sentIn.get(this.monthKey()) ?? 0) >= this.monthlyLimit) return 'monthly_limit_exceeded';
    if (this.dailyLimit !== null && (this.sentIn.get(this.dayKey()) ?? 0) >= this.dailyLimit) return 'daily_limit_exceeded';
    if (this.hourlyLimit !== null && (this.sentIn.get(this.hourKey()) ?? 0) >= this.hourlyLimit) return 'hourly_limit_exceeded';
    return null;
  }

  private countSend(): void {
    for (const k of [this.hourKey(), this.dayKey(), this.monthKey()]) this.sentIn.set(k, (this.sentIn.get(k) ?? 0) + 1);
  }

  /**
   * The budget read, from the same counters and limits that block a send, so the two cannot
   * disagree. A window without a limit reports `limit` and `remaining` as null.
   */
  private budget(): Record<string, unknown> {
    const window = (key: string, limit: number | null) => {
      const used = this.sentIn.get(key) ?? 0;
      return { used, limit, remaining: limit === null ? null : Math.max(0, limit - used) };
    };
    const daily = window(this.dayKey(), this.dailyLimit);
    // The switch that blocks every send with "daily limit" reads as a day with nothing left.
    if (this.dailyLimitHit) { daily.limit = daily.used; daily.remaining = 0; }
    return {
      tenantId: this.tenantId, monthly: window(this.monthKey(), this.monthlyLimit), daily, hourly: window(this.hourKey(), this.hourlyLimit),
      inbound: null, negativeSignals: { count: 0, budget: 50, remaining: 50 }, timestamp: new Date(this.now()).toISOString(),
    };
  }

  /** How often the pinger read the budget. */
  budgetReads(): number { return this.requests.filter((r) => r.method === 'GET' && r.path === '/v1/agent/budget').length; }

  /** Emails the workspace sent in the current UTC hour and day, of every kind. */
  sentThisHour(): number { return this.sentIn.get(this.hourKey()) ?? 0; }
  sentToday(): number { return this.sentIn.get(this.dayKey()) ?? 0; }

  /** A list as an owner would have made it in the app. */
  seedList(over: Partial<FakeList> & { name: string }): FakeList {
    const at = new Date(this.now()).toISOString();
    const list: FakeList = { id: randomUUID(), description: null, type: 'newsletter', doubleOptIn: false, status: 'active', createdAt: at, updatedAt: at, ...over };
    this.lists.set(list.id, list);
    return list;
  }

  /** Put an address on a list in a given state, without any email. For planting. */
  seedSubscriber(listId: string, email: string, status: FakeSubscription['status'] = 'active'): FakeSubscription {
    const now = this.now();
    const at = new Date(now).toISOString();
    const sub: FakeSubscription = {
      id: randomUUID(), listId, contactId: randomUUID(), email: email.trim().toLowerCase(), status, source: 'api',
      subscribedAt: status === 'active' ? at : null, unsubscribedAt: status === 'unsubscribed' ? at : null,
      pendingSince: status === 'pending' ? now : null, createdAt: at, createdMs: now + this.subscriptions.length / 1000,
    };
    this.subscriptions.push(sub);
    return sub;
  }

  subscription(listId: string, email: string): FakeSubscription | null {
    const key = foldMailbox(email);
    return this.subscriptions.find((s) => s.listId === listId && foldMailbox(s.email) === key) ?? null;
  }

  activeSubscribers(listId: string): string[] {
    return this.subscriptions.filter((s) => s.listId === listId && s.status === 'active').map((s) => s.email);
  }

  /**
   * The person opened the confirmation email and pressed Confirm on Molted's page. It works
   * only when an email really went out for a subscription that is still pending and whose
   * link is less than 48 hours old. Returns whether they are subscribed now.
   */
  pressConfirm(email: string): boolean {
    const key = foldMailbox(email);
    const mail = [...this.confirmations].reverse().find((c) => foldMailbox(c.to) === key);
    if (!mail) return false;
    const sub = this.subscriptions.find((s) => s.id === mail.subscriptionId);
    if (!sub || sub.status !== 'pending' || sub.pendingSince === null || this.now() - sub.pendingSince > CONFIRM_TTL_MS) return false;
    sub.status = 'active';
    sub.subscribedAt = new Date(this.now()).toISOString();
    sub.pendingSince = null;
    return true;
  }

  /**
   * The person pressed Unsubscribe on the page behind the link in a single send. That
   * suppresses the address for the whole workspace. The fake leaves the list untouched, so
   * the tests show that the pinger finds out from a blocked send and cleans the list itself.
   */
  clickUnsubscribe(email: string): void {
    this.suppressions.set(foldMailbox(email), 'unsubscribed');
  }

  /** A hard bounce or a complaint. Same effect on later sends, same silence on the list. */
  suppress(email: string, reason = 'hard_bounce'): void {
    this.suppressions.set(foldMailbox(email), reason);
  }

  /** Molted's own housekeeping: send what a limit held back, and drop pending rows older than a week. */
  runHousekeeping(): void {
    const waiting = this.deferredConfirmations;
    this.deferredConfirmations = [];
    for (const mail of waiting) this.deliverConfirmation(mail);
    this.subscriptions = this.subscriptions.filter((s) => !(s.status === 'pending' && s.pendingSince !== null && this.now() - s.pendingSince > PENDING_TTL_MS));
  }

  private deliverConfirmation(mail: FakeConfirmation): void {
    const sub = this.subscriptions.find((s) => s.id === mail.subscriptionId);
    // The journey step checks again when it runs: still pending, link not expired.
    if (!sub || sub.status !== 'pending' || sub.pendingSince === null) return void this.lostConfirmations.push({ to: mail.to, why: 'no longer pending' });
    if (this.now() - sub.pendingSince > CONFIRM_TTL_MS) return void this.lostConfirmations.push({ to: mail.to, why: 'the link expired' });
    if (this.sendsBlocked()) return void this.lostConfirmations.push({ to: mail.to, why: this.sendsBlocked()! });
    if (this.suppressions.has(foldMailbox(mail.to))) return void this.lostConfirmations.push({ to: mail.to, why: 'suppressed' });
    if (this.quotaBlock()) return void this.deferredConfirmations.push(mail);
    this.countSend();
    this.confirmations.push({ ...mail, at: this.now() });
  }

  /**
   * The event Molted records when an address has to confirm. A confirmation email exists
   * only because an ACTIVE journey listens for it, has a send step, and that step's template
   * has a published version. The pinger must not count on anything else to send one.
   */
  private emitPending(list: FakeList, sub: FakeSubscription): void {
    const payload: Record<string, unknown> = { listId: list.id, listName: list.name, contactId: sub.contactId, confirmationUrl: `https://api.molted.invalid/v1/lists/confirm?token=${randomUUID()}` };
    let matched = false;
    for (const j of this.journeys.values()) {
      if (j.status !== 'active' || j.triggerEvent !== 'list.subscribe.pending') continue;
      // Conditions are compared key by key with the event's payload (docs/molted-lists-notes.md, assumption 5).
      if (!Object.entries(j.triggerConditions).every(([k, v]) => payload[k] === v)) continue;
      matched = true;
      const step = [...j.steps].sort((a, b) => a.stepOrder - b.stepOrder)[0];
      if (!step) { this.lostConfirmations.push({ to: sub.email, why: 'the journey has no step' }); continue; }
      if (step.stepType !== 'send') { this.lostConfirmations.push({ to: sub.email, why: 'first step is not a send' }); continue; }
      const ref = String(step.config.templateId ?? '');
      const tpl = this.templates.get(ref) ?? [...this.templates.values()].find((t) => t.slug === ref);
      const version = tpl?.versions.find((v) => v.id === tpl.currentVersionId);
      if (!tpl || !version) { this.lostConfirmations.push({ to: sub.email, why: 'the template has no published version' }); continue; }
      const vars: Record<string, unknown> = { ...(step.config.payload as Record<string, unknown> | undefined ?? {}), ...payload };
      if (version.variables.some((v) => v.required && vars[v.name] === undefined)) { this.lostConfirmations.push({ to: sub.email, why: 'a required variable is missing' }); continue; }
      const render = (t: string) => t.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_m, name: string) => String(vars[name] ?? ''));
      // A send step may name its mailbox in `config.mailboxId`. One that is gone or not active
      // fails the run: Molted does not quietly send from another mailbox. A step that names
      // none sends from the workspace default.
      const named = typeof step.config.mailboxId === 'string' ? step.config.mailboxId : null;
      const from = named ? this.liveMailboxes().find((b) => b.id === named && b.status === 'active') ?? null : this.defaultMailbox();
      if (!from) { this.lostConfirmations.push({ to: sub.email, why: named ? 'mailbox_not_found' : 'no active mailbox' }); continue; }
      if (this.mailboxBlock(from)) { this.lostConfirmations.push({ to: sub.email, why: this.mailboxBlock(from)! }); continue; }
      this.deliverConfirmation({
        mailboxId: from.id, fromEmail: from.address, fromName: this.senderName(from),
        to: sub.email, listId: list.id, subscriptionId: sub.id, confirmationUrl: String(payload.confirmationUrl),
        subject: render(version.subjectTemplate), html: render(version.htmlTemplate), text: version.textTemplate === null ? null : render(version.textTemplate), at: this.now(),
      });
    }
    if (!matched) this.lostConfirmations.push({ to: sub.email, why: 'no active journey listens for list.subscribe.pending' });
  }

  /** A workspace that already exists, with a key, as when MOLTED_API_KEY is set. */
  seedKey(opts: { plan?: 'trial' | 'free'; ownerHuman?: boolean; email?: string } = {}): string {
    const key = `mm_live_${randomUUID().replaceAll('-', '')}`;
    this.keys.add(key);
    this.plan = opts.plan ?? 'free';
    this.ownerHuman = opts.ownerHuman ?? true;
    this.accountEmail = opts.email ?? 'dev@gmail.test.invalid';
    return key;
  }

  /** The person opened the take-over email and set a password. */
  completeTakeover(): void {
    this.ownerHuman = true;
    this.password = null;
  }

  /** The person opened the claim link and became the owner. */
  completeClaim(): void {
    this.ownerHuman = true;
  }

  queued(): FakeSend[] {
    return this.sends.filter((s) => s.status === 'queued');
  }

  /** An inbound message that joined a thread (by Message-ID, or From plus a DMARC pass). */
  addInbound(threadId: string, m: { from: string; text: string; flags?: string[]; injectionRisk?: string; subject?: string; dmarc?: string | null; noAuth?: boolean }): FakeMessage {
    const t = this.threads.get(threadId);
    if (!t) throw new Error(`no thread ${threadId}`);
    const msg: FakeMessage = {
      id: randomUUID(),
      threadId,
      direction: 'inbound',
      fromEmail: m.from,
      toEmail: this.mailboxes.find((b) => b.id === t.mailboxId)?.address ?? this.mailboxAddress,
      subject: m.subject ?? `Re: ${t.subject ?? ''}`,
      bodyText: m.text,
      bodyHtml: null,
      messageIdHeader: `<${randomUUID()}@mail.example>`,
      createdAt: new Date(this.now()).toISOString(),
      // Seen live 2026-11-28: a plain "ack" reply that quotes the alert (which lists the
      // reply commands) comes back with injectionRisk "low" AND the flag "injection_risk".
      // A reply with nothing instruction-like in it has risk "none" and no flag.
      flags: [...(m.flags ?? []), ...((m.injectionRisk ?? 'low') !== 'none' ? ['injection_risk'] : [])],
      injectionRisk: m.injectionRisk ?? 'low',
      // `dmarc: null` is a stored result without a DMARC verdict. `noAuth` is no stored result at all.
      dmarc: m.dmarc === undefined ? 'pass' : m.dmarc,
      noAuth: m.noAuth === true,
    };
    t.messages.push(msg);
    t.status = 'open';
    t.updatedAt = msg.createdAt;
    return msg;
  }

  /**
   * A reply with a faked From and no Message-ID of ours: Molted does not join
   * it to the claimed thread. It starts a new thread and carries the flag.
   */
  addSpoofedReply(claimedThreadId: string, m: { from: string; text: string }): FakeThread {
    const claimed = this.threads.get(claimedThreadId);
    const t = this.newThread(m.from, claimed ? `Re: ${claimed.subject ?? ''}` : 'Re:', {
      possible_spoofed_reply: true,
      claimed_thread_id: claimedThreadId,
    }, claimed?.mailboxId);
    this.addInbound(t.id, { from: m.from, text: m.text, flags: ['possible_spoofed_reply'] });
    return t;
  }

  /** A thread that shows up later than its send did, with the first outbound message in it. */
  seedThread(mailboxId: string, contactEmail: string, subject: string): FakeThread {
    const t = this.newThread(contactEmail, subject, {}, mailboxId);
    const box = this.mailboxes.find((m) => m.id === mailboxId);
    t.messages.push({
      id: randomUUID(), threadId: t.id, direction: 'outbound', fromEmail: box?.address ?? '', toEmail: contactEmail, subject, bodyText: null, bodyHtml: null,
      messageIdHeader: `<${randomUUID()}@${this.sharedDomain}>`, createdAt: t.createdAt, flags: [], injectionRisk: null,
    });
    return t;
  }

  private newThread(contactEmail: string, subject: string | null, metadata: Record<string, unknown> = {}, mailboxId: string = this.mailboxId): FakeThread {
    const at = new Date(this.now()).toISOString();
    const t: FakeThread = {
      id: randomUUID(),
      mailboxId,
      contactEmail,
      subject,
      status: 'open',
      metadata,
      messages: [],
      createdAt: at,
      updatedAt: at,
      held: false,
    };
    this.threads.set(t.id, t);
    return t;
  }

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body: unknown = undefined;
        if (raw) {
          try {
            body = JSON.parse(raw);
          } catch {
            body = raw;
          }
        }
        const url = new URL(req.url ?? '/', 'http://fake');
        this.requests.push({ method: req.method ?? 'GET', path: url.pathname + url.search, headers: req.headers, body });
        try {
          this.route(req, res, url, (body ?? {}) as Record<string, unknown>);
        } catch (err) {
          this.json(res, 500, { error: 'fake_crashed', message: String(err) });
        }
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    const { port } = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${port}`;
    return this.baseUrl;
  }

  async close(): Promise<void> {
    const s = this.server;
    if (!s) return;
    this.server = null;
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }

  private json(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': randomUUID(), ...headers });
    res.end(JSON.stringify(body));
  }

  private route(req: http.IncomingMessage, res: http.ServerResponse, url: URL, body: Record<string, unknown>): void {
    const method = req.method ?? 'GET';
    const path = url.pathname;

    if (method === 'POST' && path === '/api/auth/sign-up/email') return this.signUp(res, body);
    if (method === 'POST' && path === '/api/auth/sign-in/email') {
      const ok = this.accountEmail && this.password && String(body.email ?? '').toLowerCase() === this.accountEmail.toLowerCase() && body.password === this.password;
      if (!ok) return this.json(res, 401, { code: 'INVALID_EMAIL_OR_PASSWORD', message: 'Invalid email or password' });
      this.sessionCookie = `session_token=${randomUUID()}`;
      return this.json(res, 200, { token: null, user: { id: randomUUID(), email: this.accountEmail } }, {
        'set-cookie': `${this.sessionCookie}; Path=/; HttpOnly; SameSite=Lax`,
      });
    }
    if (method === 'POST' && path === '/v1/me/keys') {
      if (this.keyCreateFails > 0 && this.sessionCookie && (req.headers.cookie ?? '').includes(this.sessionCookie)) {
        this.keyCreateFails--;
        return this.json(res, 503, { error: 'service_unavailable' });
      }
      if (!this.sessionCookie || !(req.headers.cookie ?? '').includes(this.sessionCookie)) {
        return this.json(res, 401, { error: 'unauthorized' });
      }
      const rawKey = `mm_live_${randomUUID().replaceAll('-', '')}`;
      this.keys.add(rawKey);
      return this.json(res, 201, { id: randomUUID(), keyPrefix: rawKey.slice(0, 12), rawKey, label: body.label ?? null });
    }

    const auth = req.headers.authorization ?? '';
    const key = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!this.keys.has(key)) return this.json(res, 401, { error: 'unauthorized', message: 'Invalid API key' });

    if (this.fail5xx > 0) {
      this.fail5xx--;
      return this.json(res, 503, { error: 'service_unavailable' });
    }
    if (this.failStats && method === 'GET' && /^\/v1\/agent\/lists\/[^/]+\/stats$/.test(path)) return this.json(res, 503, { error: 'service_unavailable' });

    if (method === 'GET' && path === '/v1/agent/setup') return this.json(res, 200, this.setup());
    if (method === 'GET' && path === '/v1/agent/budget') {
      if (this.budgetMissing) return this.json(res, 404, { error: 'not_found', message: `Cannot ${method} ${path}` });
      if (this.failBudget > 0) {
        this.failBudget--;
        return this.json(res, 503, { error: 'service_unavailable' });
      }
      return this.json(res, 200, this.budgetBody !== undefined ? this.budgetBody : this.budget());
    }
    if (method === 'GET' && path === '/v1/billing/status') return this.json(res, 200, this.billingStatus());
    if (method === 'POST' && path === '/v1/billing/activate-free') {
      if (!this.ownerHuman) {
        return this.json(res, 403, {
          error: 'free_plan_requires_human',
          message: 'The Free plan needs a person as the owner. This workspace is agent-owned, so activate-free is refused.',
          loginLinkRoute: '/v1/agent/login-token',
        });
      }
      this.plan = 'free';
      return this.json(res, 200, { plan: 'free' });
    }
    if (method === 'POST' && path === '/v1/agent/login-token') return this.loginToken(res, body);
    if (path === '/v1/agent/mailboxes' || path.startsWith('/v1/agent/mailboxes/')) return this.mailboxRoutes(res, method, path, body);
    if (method === 'GET' && path === '/v1/agent/domains') {
      if (this.failDomainList > 0) {
        this.failDomainList--;
        return this.json(res, 503, { error: 'service_unavailable' });
      }
      // Newest first. A read needs only a valid key.
      return this.json(res, 200, [...this.domains].sort((a, b) => b.createdMs - a.createdMs).map((d) => ({
        id: d.id, domain: d.domain, status: d.status, dnsRecords: [], openTracking: false, clickTracking: false, trackingSubdomain: null, maxPerMinute: null, maxPerHour: null, maxPerDay: null,
      })));
    }
    if (method === 'POST' && path === '/v1/agent/request-send') return this.requestSend(res, body);
    if (path === '/v1/agent/lists' || path.startsWith('/v1/agent/lists/')) return this.listRoutes(res, method, path, url, body);
    if (path === '/v1/templates' || path.startsWith('/v1/templates/')) return this.templateRoutes(res, method, path, body);
    if (path === '/v1/journeys' || path.startsWith('/v1/journeys/')) return this.journeyRoutes(res, method, path, body);
    if (method === 'GET' && path === '/v1/agent/threads') return this.listThreads(res, url);
    const m = /^\/v1\/agent\/threads\/([^/]+)$/.exec(path);
    if (method === 'GET' && m) return this.getThread(res, m[1]!);
    return this.json(res, 404, { error: 'not_found', message: `Cannot ${method} ${path}` });
  }

  // ---- mailboxes -----------------------------------------------------------------

  private mailboxRoutes(res: http.ServerResponse, method: string, path: string, body: Record<string, unknown>): void {
    const forbidden = () => this.json(res, 403, { error: 'insufficient_scope', message: 'This key lacks the admin scope.' });
    if (path === '/v1/agent/mailboxes' && method === 'GET') {
      if (this.failMailboxList > 0) {
        this.failMailboxList--;
        return this.json(res, 503, { error: 'service_unavailable' });
      }
      if (this.mailboxListDenied) return this.json(res, 403, { error: 'insufficient_scope', message: 'This key lacks the read scope.' });
      // Newest first, a bare array.
      return this.json(res, 200, this.liveMailboxes().sort((a, b) => b.createdMs - a.createdMs).map((m) => this.mailboxView(m)));
    }
    if (path === '/v1/agent/mailboxes' && method === 'POST') {
      this.mailboxWrites.push({ method, id: null, body });
      if (this.mailboxWritesDenied) return forbidden();
      return this.createMailbox(res, body);
    }
    const mb = /^\/v1\/agent\/mailboxes\/([^/]+)$/.exec(path);
    const box = mb ? this.liveMailboxes().find((m) => m.id === mb[1]) : undefined;
    if (!mb || !box) return this.json(res, 404, { statusCode: 404, message: `Mailbox "${mb?.[1] ?? ''}" not found`, error: 'Not Found' });
    if (method === 'GET') return this.json(res, 200, this.mailboxView(box));
    if (method !== 'PATCH') return this.json(res, 404, { error: 'not_found' });
    this.mailboxWrites.push({ method, id: box.id, body });
    if (this.mailboxWritesDenied) return forbidden();
    if (this.renameFails) {
      this.renameFails = false;
      return this.json(res, 503, { error: 'service_unavailable' });
    }
    if (body.displayName !== undefined) {
      const name = typeof body.displayName === 'string' ? body.displayName : null;
      if (name === null || name.length > 100) return this.json(res, 400, { error: 'Bad Request', message: ['displayName must be shorter than or equal to 100 characters'], statusCode: 400 });
      // On the shared domain an update with a screened display name is refused outright. The answer does not say which word.
      if (this.onSharedDomain(box) && name.trim() !== box.displayName && screenedDisplayName(name)) {
        return this.json(res, 400, { statusCode: 400, error: 'Bad Request', message: `Display name "${name.trim()}" is not allowed on the shared domain: it reads as an organisation, brand, official role, or an email address or domain. Custom domains allow any display name.` });
      }
    }
    if (body.status === 'active' && box.status === 'provisioning' && !this.onSharedDomain(box) && !this.domainOwned(this.domainOf(box.address))) {
      return this.json(res, 400, { statusCode: 400, error: 'Bad Request', message: `Domain "${this.domainOf(box.address)}" must be verified before this mailbox can be activated.` });
    }
    if (body.isDefault !== undefined) {
      if (body.isDefault !== true) return this.json(res, 400, { error: 'invalid_is_default', message: 'isDefault can only be set to true. To change the default, make another mailbox the default.' });
      if (box.status !== 'active') return this.json(res, 409, { error: 'mailbox_not_active', message: 'Only an active mailbox can be the default.' });
      for (const o of this.mailboxes) o.chosenDefault = o.id === box.id;
    }
    if (typeof body.displayName === 'string') box.displayName = body.displayName;
    if (body.status === 'active' || body.status === 'paused') box.status = body.status;
    return this.json(res, 200, this.mailboxView(box));
  }

  /**
   * `POST /v1/agent/mailboxes`. The plan's limit counts every mailbox that is not deleted,
   * whatever its status. A mailbox on the shared domain or on a domain this workspace has
   * verified starts `active`. On any other domain it starts `provisioning`, and that
   * includes a domain nobody added anywhere. A screened display name on the shared domain
   * does not fail the create: the mailbox gets its own local part as its name, and the answer
   * carries `displayNameWarning`.
   */
  private createMailbox(res: http.ServerResponse, body: Record<string, unknown>): void {
    const address = typeof body.address === 'string' ? body.address : '';
    const displayName = typeof body.displayName === 'string' ? body.displayName : undefined;
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address)) return this.json(res, 400, { statusCode: 400, error: 'Bad Request', message: ['address must be an email'] });
    if (displayName !== undefined && displayName.length > 100) return this.json(res, 400, { statusCode: 400, error: 'Bad Request', message: ['displayName must be shorter than or equal to 100 characters'] });
    if (this.mailboxLimit !== null && this.liveMailboxes().length >= this.mailboxLimit) {
      return this.json(res, 403, { statusCode: 403, error: 'Forbidden', message: `Mailbox limit reached (${this.mailboxLimit}). Upgrade your plan to create more mailboxes.` });
    }
    const conflict = (message: string, extra: Record<string, unknown> = {}) => this.json(res, 409, { statusCode: 409, error: 'Conflict', message, ...extra });
    const archived = this.mailboxes.find((m) => m.deleted && m.address.toLowerCase() === address.toLowerCase());
    if (archived) return this.json(res, 409, { error: 'mailbox_archived', message: `"${address}" belongs to a mailbox that was deleted and can still be restored.`, mailboxId: archived.id });
    if (this.mailboxByAddress(address)) return conflict(`Mailbox "${address}" already exists for this tenant`);
    const domain = this.domainOf(address);
    const local = address.slice(0, address.lastIndexOf('@'));
    let status: FakeMailbox['status'] = 'provisioning';
    let name: string | null = displayName ?? null;
    let warning: string | undefined;
    if (domain === this.sharedDomain) {
      if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(local)) return this.json(res, 400, { statusCode: 400, error: 'Bad Request', message: 'Shared-domain addresses must be lowercase letters, digits, dots and hyphens.' });
      if (RESERVED_LOCAL_PARTS.includes(local)) return conflict(`"${local}" is reserved and cannot be used`);
      if (this.takenElsewhere.has(address)) return conflict(`"${address}" is already in use on the shared domain`);
      status = 'active';
      const trimmed = displayName?.trim();
      if (trimmed && screenedDisplayName(trimmed)) {
        name = local;
        warning = `Display name "${trimmed}" is not allowed on the shared domain, so this mailbox uses "${local}" instead. Custom domains allow any display name.`;
      }
    } else {
      if (this.domainsVerifiedElsewhere.has(domain)) return conflict(`"${domain}" is not available for your account.`);
      status = this.domainOwned(domain) ? 'active' : 'provisioning';
    }
    const m = this.seedMailbox({ address, displayName: name, status });
    this.json(res, 201, { ...this.mailboxView(m), ...(warning ? { displayNameWarning: warning } : {}) });
  }

  // ---- lists ---------------------------------------------------------------------

  private listView(l: FakeList): Record<string, unknown> {
    return {
      id: l.id, tenantId: this.tenantId, name: l.name, description: l.description, type: l.type, doubleOptIn: l.doubleOptIn, defaultTemplateId: null,
      metadata: {}, status: l.status, subscriberCount: this.subscriptions.filter((s) => s.listId === l.id && s.status === 'active').length,
      createdByKeyId: null, createdAt: l.createdAt, updatedAt: l.updatedAt,
    };
  }

  private subscriptionView(s: FakeSubscription): Record<string, unknown> {
    // The answer to a subscribe names the subscription. It carries no address.
    return { id: s.id, listId: s.listId, contactId: s.contactId, status: s.status, source: s.source, subscribedAt: s.subscribedAt, unsubscribedAt: s.unsubscribedAt, pendingSince: s.pendingSince === null ? null : new Date(s.pendingSince).toISOString(), createdAt: s.createdAt };
  }

  private listRoutes(res: http.ServerResponse, method: string, path: string, url: URL, body: Record<string, unknown>): void {
    const notFound = () => this.json(res, 404, { message: 'List not found', error: 'Not Found', statusCode: 404 });
    if (path === '/v1/agent/lists') {
      if (method === 'GET') {
        const all = [...this.lists.values()].filter((l) => l.status !== 'archived').sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
        return this.json(res, 200, all.map((l) => this.listView(l)));
      }
      if (method === 'POST') {
        const name = typeof body.name === 'string' ? body.name : '';
        if (!name) return this.json(res, 400, { message: ['name must be a string'], error: 'Bad Request', statusCode: 400 });
        // Archived lists do not count for the name conflict.
        if ([...this.lists.values()].some((l) => l.name === name && l.status !== 'archived')) {
          return this.json(res, 409, { error: 'list_name_conflict', message: `A list named "${name}" already exists`, name });
        }
        const list = this.seedList({ name, description: typeof body.description === 'string' ? body.description : null, type: typeof body.type === 'string' ? body.type : 'newsletter', doubleOptIn: body.doubleOptIn === true });
        return this.json(res, 201, this.listView(list));
      }
      return this.json(res, 404, { error: 'not_found' });
    }
    const m = /^\/v1\/agent\/lists\/([^/]+)(?:\/(subscribers|unsubscribe|stats))?$/.exec(path);
    if (!m) return this.json(res, 404, { error: 'not_found' });
    const list = this.lists.get(m[1]!);
    if (!list) return notFound();
    const rows = this.subscriptions.filter((s) => s.listId === list.id);
    if (!m[2] && method === 'GET') return this.json(res, 200, this.listView(list));
    if (m[2] === 'stats' && method === 'GET') {
      const n = (st: string) => rows.filter((s) => s.status === st).length;
      return this.json(res, 200, { subscriberCount: n('active'), pendingCount: n('pending'), unsubscribedCount: n('unsubscribed'), totalSends: 0, lastSentAt: null });
    }
    if (m[2] === 'subscribers' && method === 'GET') {
      // Modelled without a filter by status and with pages of at most 200, newest first, so the pinger's own filtering and paging are what the tests exercise.
      const limit = url.searchParams.get('limit') === null ? 50 : Number(url.searchParams.get('limit'));
      const offset = url.searchParams.get('offset') === null ? 0 : Number(url.searchParams.get('offset'));
      if (!Number.isInteger(limit) || limit < 0 || limit > 200 || !Number.isInteger(offset) || offset < 0) return this.json(res, 400, { message: ['limit must not be greater than 200'], error: 'Bad Request', statusCode: 400 });
      const sorted = [...rows].sort((a, b) => b.createdMs - a.createdMs);
      return this.json(res, 200, sorted.slice(offset, offset + limit).map((s) => ({ id: s.id, status: s.status, source: s.source, subscribedAt: s.subscribedAt, unsubscribedAt: s.unsubscribedAt, createdAt: s.createdAt, contactId: s.contactId, email: s.email, name: null })));
    }
    if (m[2] === 'subscribers' && method === 'POST') {
      if (this.holdSubscribes) return void this.heldSubscribes.push(() => this.subscribe(res, list, body));
      return this.subscribe(res, list, body);
    }
    if (m[2] === 'unsubscribe' && method === 'POST') {
      const email = typeof body.email === 'string' ? body.email.trim() : '';
      if (!email) return this.json(res, 400, { message: 'email is required', error: 'Bad Request', statusCode: 400 });
      const key = foldMailbox(email);
      const mine = rows.filter((s) => foldMailbox(s.email) === key && (s.status === 'active' || s.status === 'pending'));
      for (const s of mine) {
        s.status = 'unsubscribed';
        s.unsubscribedAt = new Date(this.now()).toISOString();
        s.pendingSince = null;
      }
      // An address that is not on the list changes nothing.
      return this.json(res, 201, mine[0] ? this.subscriptionView(mine[0]) : { listId: list.id, contactId: randomUUID(), status: 'unsubscribed' });
    }
    return this.json(res, 404, { error: 'not_found' });
  }

  /** `POST /v1/agent/lists/:id/subscribers`. Modelled as taking any text, so the tests show that the pinger validates before it calls. */
  private subscribe(res: http.ServerResponse, list: FakeList, body: Record<string, unknown>): void {
    if (typeof body.email !== 'string') return this.json(res, 400, { message: ['email must be a string'], error: 'Bad Request', statusCode: 400 });
    const email = body.email.trim().toLowerCase();
    if (!email) return this.json(res, 400, { message: 'email is required', error: 'Bad Request', statusCode: 400 });
    if (list.status !== 'active') return this.json(res, 400, { message: 'List is not active', error: 'Bad Request', statusCode: 400 });
    const key = foldMailbox(email);
    const suppressed = this.suppressions.get(key);
    if (suppressed) return this.json(res, 400, { message: `Contact is suppressed: ${suppressed}`, error: 'Bad Request', statusCode: 400 });
    const now = this.now();
    const at = new Date(now).toISOString();
    const source = typeof body.source === 'string' ? body.source : 'api';
    let sub = this.subscriptions.find((s) => s.listId === list.id && foldMailbox(s.email) === key) ?? null;
    // Already confirmed, or already waiting to confirm: the same row again, and no second email.
    if (sub && (sub.status === 'active' || sub.status === 'pending')) return this.json(res, 201, this.subscriptionView(sub));
    if (sub && !list.doubleOptIn) return this.json(res, 201, { ...this.subscriptionView(sub), reason: 'previously_unsubscribed' });
    const status: FakeSubscription['status'] = list.doubleOptIn ? 'pending' : 'active';
    if (sub) {
      // Unsubscribed before: a double opt-in list opens the row again as pending, and it needs a fresh confirmation.
      sub.status = status;
      sub.pendingSince = now;
    } else {
      sub = { id: randomUUID(), listId: list.id, contactId: randomUUID(), email, status, source, subscribedAt: status === 'active' ? at : null, unsubscribedAt: null, pendingSince: status === 'pending' ? now : null, createdAt: at, createdMs: now + this.subscriptions.length / 1000 };
      this.subscriptions.push(sub);
    }
    if (status === 'pending') this.emitPending(list, sub);
    this.json(res, 201, this.subscriptionView(sub));
  }

  // ---- templates -----------------------------------------------------------------

  private lint(content: Record<string, unknown>): boolean {
    const declared = new Set((Array.isArray(content.variables) ? content.variables : []).map((v) => String((v as { name?: unknown }).name)));
    const used = [...`${content.subjectTemplate ?? ''} ${content.htmlTemplate ?? ''} ${content.textTemplate ?? ''}`.matchAll(/\{\{\s*([A-Za-z0-9_:]+)\s*\}\}/g)].map((m) => m[1]!);
    const system = new Set(['unsubscribe_url', 'molted:unsubscribe_url', 'physical_address']);
    return used.every((name) => declared.has(name) || system.has(name)) && !/href="http:\/\//.test(String(content.htmlTemplate ?? ''));
  }

  private addVersion(t: FakeTemplate, content: Record<string, unknown>): FakeTemplateVersion {
    const v: FakeTemplateVersion = {
      id: randomUUID(), version: t.versions.length + 1, subjectTemplate: String(content.subjectTemplate ?? ''), htmlTemplate: String(content.htmlTemplate ?? ''),
      textTemplate: typeof content.textTemplate === 'string' ? content.textTemplate : null,
      variables: Array.isArray(content.variables) ? content.variables as FakeTemplateVersion['variables'] : [], lintPassed: this.lint(content),
    };
    t.versions.push(v);
    return v;
  }

  /** Publishing ignores lint. With approval required, the version waits for a person and nothing is live. */
  private publish(t: FakeTemplate): Record<string, unknown> {
    const latest = t.versions.at(-1)!;
    if (t.approvalRequired || this.templateApprovalRequired) return { status: 'pending_approval', approvalId: randomUUID(), versionId: latest.id };
    t.currentVersionId = latest.id;
    t.status = 'active';
    return { status: 'published', versionId: latest.id };
  }

  private templateRow(t: FakeTemplate): Record<string, unknown> {
    return { id: t.id, tenantId: this.tenantId, slug: t.slug, name: t.name, currentVersionId: t.currentVersionId, approvalRequired: t.approvalRequired, status: t.status, type: t.type, createdAt: '2026-11-27T12:00:00.000Z', updatedAt: '2026-11-27T12:00:00.000Z' };
  }

  private templateRoutes(res: http.ServerResponse, method: string, path: string, body: Record<string, unknown>): void {
    if (path === '/v1/templates' && method === 'GET') return this.json(res, 200, [...this.templates.values()].map((t) => this.templateRow(t)));
    if (path === '/v1/templates' && method === 'POST') {
      const slug = String(body.slug ?? '');
      if ([...this.templates.values()].some((t) => t.slug === slug)) {
        return this.json(res, 409, { message: `A template with slug "${slug}" already exists for this tenant.`, error: 'Conflict', statusCode: 409 });
      }
      const t: FakeTemplate = { id: randomUUID(), slug, name: String(body.name ?? slug), type: typeof body.type === 'string' ? body.type : 'marketing', approvalRequired: body.approvalRequired === true, status: 'draft', currentVersionId: null, versions: [] };
      this.templates.set(t.id, t);
      if (!body.content || typeof body.content !== 'object') return this.json(res, 201, this.templateRow(t));
      // The pinger reads `publishResult`, not the `template` part of this answer. The fake keeps that part unhelpful on purpose.
      const before = this.templateRow(t);
      const version = this.addVersion(t, body.content as Record<string, unknown>);
      const publishResult = body.autoPublish === true ? this.publish(t) : null;
      return this.json(res, 201, { template: before, version: { ...version, templateId: t.id }, publishResult });
    }
    const m = /^\/v1\/templates\/([^/]+)(?:\/(versions|publish))?$/.exec(path);
    const t = m ? this.templates.get(decodeURIComponent(m[1]!)) ?? [...this.templates.values()].find((x) => x.slug === decodeURIComponent(m[1]!)) : undefined;
    if (!m || !t) return this.json(res, 404, { message: `Template not found: ${m?.[1] ?? ''}`, error: 'Not Found', statusCode: 404 });
    if (!m[2] && method === 'GET') {
      const v = t.versions.find((x) => x.id === t.currentVersionId) ?? null;
      return this.json(res, 200, { ...this.templateRow(t), version: v?.version ?? null, lintPassed: v?.lintPassed ?? null, subjectTemplate: v?.subjectTemplate ?? null, htmlTemplate: v?.htmlTemplate ?? null, textTemplate: v?.textTemplate ?? null, variables: v?.variables ?? null, lintResults: v ? [] : null });
    }
    if (m[2] === 'versions' && method === 'POST') return this.json(res, 201, { ...this.addVersion(t, body), templateId: t.id });
    if (m[2] === 'publish' && method === 'POST') {
      if (t.versions.length === 0) return this.json(res, 400, { message: 'Template has no version', error: 'Bad Request', statusCode: 400 });
      return this.json(res, 201, this.publish(t));
    }
    return this.json(res, 404, { error: 'not_found' });
  }

  // ---- journeys ------------------------------------------------------------------

  private journeyRoutes(res: http.ServerResponse, method: string, path: string, body: Record<string, unknown>): void {
    const row = (j: FakeJourney) => ({ id: j.id, tenant_id: this.tenantId, name: j.name, status: j.status, trigger_event: j.triggerEvent, exit_on_reply: true, weekdays_only: false, timezone: null, weekend_hold_until: null, created_at: '2026-11-27T12:00:00.000Z', updated_at: '2026-11-27T12:00:00.000Z' });
    if (path === '/v1/journeys' && method === 'GET') {
      // The list carries no steps and no trigger conditions. Reads are snake_case.
      return this.json(res, 200, [...this.journeys.values()].map((j) => ({ ...row(j), step_count: j.steps.length, active_run_count: 0, total_run_count: 0 })));
    }
    if (path === '/v1/journeys' && method === 'POST') {
      if (typeof body.name !== 'string' || typeof body.triggerEvent !== 'string') return this.json(res, 400, { message: ['name must be a string'], error: 'Bad Request', statusCode: 400 });
      // A new journey is a draft. It does nothing until it is set active.
      const j: FakeJourney = { id: randomUUID(), name: body.name, status: 'draft', triggerEvent: body.triggerEvent, triggerConditions: body.triggerConditions && typeof body.triggerConditions === 'object' ? body.triggerConditions as Record<string, unknown> : {}, steps: [] };
      this.journeys.set(j.id, j);
      return this.json(res, 201, { id: j.id });
    }
    const stepPath = /^\/v1\/journeys\/([^/]+)\/steps\/([^/]+)$/.exec(path);
    if (stepPath && method === 'PATCH') {
      const owner = this.journeys.get(stepPath[1]!);
      const step = owner?.steps.find((x) => x.id === stepPath[2]);
      if (!owner || !step) return this.json(res, 404, { message: 'Journey not found', error: 'Not Found', statusCode: 404 });
      if (owner.status === 'active') return this.json(res, 400, { message: 'Cannot modify steps on an active journey', error: 'Bad Request', statusCode: 400 });
      // A config in the body replaces the stored one whole. It is not merged, and it is not checked against the mailboxes.
      if (body.config && typeof body.config === 'object') step.config = body.config as Record<string, unknown>;
      if (typeof body.stepOrder === 'number') step.stepOrder = body.stepOrder;
      return this.json(res, 200, { updated: true });
    }
    const m = /^\/v1\/journeys\/([^/]+)(?:\/(steps))?$/.exec(path);
    const j = m ? this.journeys.get(m[1]!) : undefined;
    if (m && !m[2] && method === 'GET') {
      // An unknown id is answered with an empty body here. The client has to take that and a 404 as "no such journey".
      if (!j) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(''); return; }
      return this.json(res, 200, { ...row(j), trigger_conditions: j.triggerConditions, active_run_count: 0, total_run_count: 0, steps: j.steps.map((s) => ({ id: s.id, journey_id: j.id, step_order: s.stepOrder, step_type: s.stepType, config: s.config, active_run_count: 0, template: null })) });
    }
    if (!m || !j) return this.json(res, 404, { message: 'Journey not found', error: 'Not Found', statusCode: 404 });
    if (!m[2] && method === 'PATCH') {
      // Modelled without any check on activation, so a setup that forgets the step is caught by the tests, not hidden by the fake.
      if (typeof body.status === 'string') j.status = body.status as FakeJourney['status'];
      if (typeof body.name === 'string') j.name = body.name;
      return this.json(res, 200, { updated: true });
    }
    if (m[2] === 'steps' && method === 'POST') {
      if (j.status === 'active') return this.json(res, 400, { message: 'Cannot modify steps on an active journey', error: 'Bad Request', statusCode: 400 });
      const step = { id: randomUUID(), stepOrder: Number(body.stepOrder ?? j.steps.length + 1), stepType: String(body.stepType ?? ''), config: (body.config && typeof body.config === 'object' ? body.config : {}) as Record<string, unknown> };
      j.steps.push(step);
      return this.json(res, 201, { id: step.id });
    }
    return this.json(res, 404, { error: 'not_found' });
  }

  private signUp(res: http.ServerResponse, body: Record<string, unknown>): void {
    if (this.signupRateLimited) {
      return this.json(res, 429, { message: 'Too many requests. Please try again later.' });
    }
    if (this.signupsClosed) {
      const waitlistUrl = 'https://molted.email/signup';
      return this.json(res, 403, {
        message: `Signups are closed for now. Join the waitlist at ${waitlistUrl}.`,
        code: 'SIGNUPS_CLOSED',
        waitlistUrl,
      });
    }
    const email = String(body.email ?? '');
    const password = String(body.password ?? '');
    if (!email.includes('@') || password.length < 8 || !body.name) {
      return this.json(res, 400, { code: 'VALIDATION_ERROR', message: 'Invalid sign-up body' });
    }
    if (this.accountEmail && this.accountEmail.toLowerCase() === email.toLowerCase()) {
      return this.json(res, 422, { code: 'USER_ALREADY_EXISTS', message: 'User already exists. Use another email.' });
    }
    this.accountEmail = email;
    this.password = password;
    this.accountName = String(body.name);
    this.mailboxDisplayName = String(body.name);
    this.ownerHuman = false;
    this.plan = 'trial';
    this.sessionCookie = `session_token=${randomUUID()}`;
    if (this.dropSignUpAnswer) {
      this.dropSignUpAnswer = false;
      res.destroy();
      return;
    }
    this.json(res, 200, { token: null, user: { id: randomUUID(), email, name: body.name } }, {
      'set-cookie': `${this.sessionCookie}; Path=/; HttpOnly; SameSite=Lax`,
    });
  }

  private sendsBlocked(): string | null {
    return this.plan === 'trial' ? 'trial_not_activated' : null;
  }

  private setup(): Record<string, unknown> {
    const blocked = this.sendsBlocked();
    const loginReq = { method: 'POST', path: '/v1/agent/login-token', body: { tenantId: this.tenantId } };
    const holdsBlocked = this.dailyLimitHit;
    const steps: Array<Record<string, unknown>> = [
      {
        id: 'credentials', status: 'done', owner: 'agent',
        why: `This key works for workspace ${this.tenantId} with access to every mailbox.`,
        // Oldest first.
        details: { tenantId: this.tenantId, scopes: ['admin'], mailboxAccess: 'all', mailboxes: this.liveMailboxes().sort((a, b) => a.createdMs - b.createdMs).map((m) => ({ id: m.id, address: m.address, status: m.status })) },
      },
      blocked
        ? { id: 'plan', status: 'blocked', owner: 'human', why: 'Sends are blocked: the workspace is still on the trial plan and no plan has been activated.', request: loginReq, details: { plan: 'trial', sendsBlocked: true, blockReason: blocked, freePlanAvailable: true } }
        : { id: 'plan', status: 'done', owner: 'agent', why: `The workspace is on the ${this.plan} plan.`, details: { plan: this.plan, sendsBlocked: false } },
      holdsBlocked
        ? { id: 'holds', status: 'blocked', owner: 'agent', why: 'The daily send quota is used up. It resets on its own.', details: { blockReason: 'daily_limit_exceeded' } }
        : { id: 'holds', status: 'done', owner: 'agent', why: 'Nothing holds sends: the account is not paused and quota is left.' },
      { id: 'mailbox', status: 'done', owner: 'agent', why: `Sends go out from ${this.defaultMailbox()?.address ?? 'no mailbox'}.` },
      { id: 'sending_domain', status: 'optional', owner: 'agent', why: 'The shared domain works for a first send.' },
      { id: 'policy', status: 'done', owner: 'agent', why: 'Policy lets a first send go straight out (autonomy level 3).' },
      this.queued().length > 0
        ? { id: 'first_send', status: 'done', owner: 'agent', why: 'A send has reached the provider.' }
        : { id: 'first_send', status: 'todo', owner: 'agent', why: 'Nothing has been sent yet.' },
    ];
    const first = steps.find((s) => s.status === 'blocked' || s.status === 'todo');
    return {
      readyToSend: !blocked && !holdsBlocked,
      next: first
        ? {
            step: first.id, owner: first.owner,
            do: first.id === 'plan'
              ? 'Ask your human to activate a plan (Free or paid) so sends unblock. Call POST /v1/agent/login-token and follow its answer.'
              : String(first.why),
            ...(first.request ? { request: first.request } : {}),
          }
        : null,
      steps,
    };
  }

  private billingStatus(): Record<string, unknown> {
    if (this.plan === 'free') {
      return { plan: 'free', state: 'active', sendBlocked: false, hasPaymentMethod: false, actions: ['setup_billing'], sellablePlans: ['solo', 'team'], activateFreeBlockedReason: null };
    }
    return {
      plan: 'trial', state: 'needs_payment_setup', sendBlocked: true, hasPaymentMethod: false,
      actions: this.ownerHuman ? ['setup_billing', 'activate_free'] : ['setup_billing'],
      sellablePlans: ['solo', 'team'],
      activateFreeBlockedReason: this.ownerHuman ? null : 'free_plan_requires_human',
    };
  }

  private loginToken(res: http.ServerResponse, body: Record<string, unknown>): void {
    const next = body.next === undefined ? '/app' : String(body.next);
    if (!(next === '/app' || next.startsWith('/app/') || next.startsWith('https://molted.email/'))) {
      return this.json(res, 400, { error: 'invalid_next' });
    }
    if (this.ownerHuman) {
      return this.json(res, 200, { kind: 'portal', url: `https://molted.email${next.startsWith('/') ? next : ''}`, expiresAt: null });
    }
    const email = this.accountEmail ?? '';
    if (RESERVED.test(email)) {
      this.claimLinks++;
      return this.json(res, 200, { kind: 'claim', url: `https://molted.email/claim/${randomUUID().slice(0, 12)}`, expiresAt: new Date(this.now() + 7 * 86400_000).toISOString() });
    }
    const [local = '', domain = ''] = email.split('@');
    const sentTo = `${local.slice(0, 1)}•••@${domain}`;
    const alreadySent = this.takeoverSentAt !== null && this.now() - this.takeoverSentAt < 15 * 60_000;
    if (!alreadySent) {
      this.takeoverSentAt = this.now();
      this.takeoverEmails++;
    }
    this.json(res, 200, { kind: 'takeover', url: null, sentTo, expiresAt: new Date(this.takeoverSentAt! + 86400_000).toISOString(), alreadySent });
  }

  private requestSend(res: http.ServerResponse, body: Record<string, unknown>): void {
    if (this.failSends > 0) {
      this.failSends--;
      return this.json(res, 503, { error: 'service_unavailable' });
    }
    const dedupeKey = typeof body.dedupeKey === 'string' ? body.dedupeKey : typeof body.idempotencyKey === 'string' ? body.idempotencyKey : '';
    if (!dedupeKey.trim()) return this.json(res, 400, { error: 'dedupe_key_required' });
    if (dedupeKey.length > 255) return this.json(res, 400, { message: ['dedupeKey must be at most 255 characters'] });
    const recipientEmail = String(body.recipientEmail ?? '');
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(recipientEmail)) return this.json(res, 400, { message: ['recipientEmail must be an email'] });
    const templateId = typeof body.templateId === 'string' ? body.templateId : '_default';
    const payload = (body.payload && typeof body.payload === 'object' ? body.payload : {}) as Record<string, unknown>;
    const threadIdIn = typeof body.threadId === 'string' ? body.threadId : null;
    const mailboxIn = typeof body.mailboxId === 'string' ? body.mailboxId : null;

    // A thread the caller names must exist and live in the sending mailbox.
    let thread: FakeThread | null = null;
    if (threadIdIn) {
      thread = this.threads.get(threadIdIn) ?? null;
      if (!thread || thread.held) return this.json(res, 404, { statusCode: 404, message: `Thread "${threadIdIn}" not found` });
      if (mailboxIn && mailboxIn !== thread.mailboxId) return this.json(res, 400, { error: 'thread_mailbox_mismatch' });
    } else if (mailboxIn && !this.liveMailboxes().some((m) => m.id === mailboxIn)) {
      return this.json(res, 403, { error: 'mailbox_scope_denied' });
    }
    // A thread decides its mailbox. Else the one the caller names. Else the workspace default.
    const mailboxId = thread?.mailboxId ?? mailboxIn ?? this.defaultMailbox()?.id ?? this.mailboxId;
    const sender = this.mailboxes.find((m) => m.id === mailboxId)!;

    // Same dedupeKey as ANY earlier request, blocked ones included: duplicate.
    const earlier = this.sends.find((s) => s.dedupeKey === dedupeKey);
    if (earlier) {
      return this.json(res, 200, { requestId: earlier.requestId, status: 'blocked', reason: 'duplicate', duplicate: true });
    }

    const requestId = randomUUID();
    const record = (status: 'queued' | 'blocked', reason?: string): FakeSend => {
      const s: FakeSend = {
        requestId, dedupeKey, templateId, recipientEmail, mailboxId, fromEmail: sender.address, fromName: this.senderName(sender), threadId: thread?.id ?? null, status, reason, at: this.now(), payload,
        ...(body.headers && typeof body.headers === 'object' ? { headers: body.headers as Record<string, string> } : {}),
      };
      this.sends.push(s);
      return s;
    };
    const blocked = (reason: string) => this.json(res, 200, { requestId, status: 'blocked', reason, policyTrace: { decision: { allow: false, reason }, auditEvents: [] } });

    // Billing and quota pre-checks: a blocked row, never projected into a thread.
    // A mailbox that is not active, or whose domain this workspace has not verified, never sends,
    // and the send does not fall back to another mailbox.
    const early = this.sendsBlocked() ?? (this.freeSendsPaused ? 'free_sends_paused' : null) ?? this.mailboxBlock(sender);
    if (early) {
      record('blocked', early);
      return blocked(early);
    }
    // A suppressed address is blocked with the one reason `suppressed`, whatever suppressed it:
    // the unsubscribe link in an earlier send, a hard bounce, a complaint. Transactional sends too.
    if (this.suppressions.has(foldMailbox(recipientEmail))) {
      record('blocked', 'suppressed');
      return blocked('suppressed');
    }

    const subject = typeof payload.subject === 'string' ? payload.subject : null;
    const text = typeof payload.text === 'string' ? payload.text : null;
    const html = typeof payload.html === 'string' ? payload.html : null;
    const inline = Boolean((text && text.length) || (html && html.length));

    let reason: string | null = null;
    // An id without a leading "_" is a stored template; "_x" without inline content too.
    if (templateId !== '_default' && !(templateId.startsWith('_') && inline)) reason = 'template_not_found';

    if (!reason) {
      const lifts = thread ? this.threadLiftsCooldown(thread, recipientEmail) : false;
      const windowMs = this.cooldownMinutes * 60_000;
      const hit = this.sends.some((s) => s.status !== 'blocked' && s.templateId === templateId && s.recipientEmail === recipientEmail && s.mailboxId === mailboxId && this.now() - s.at < windowMs);
      if (this.forceCooldown > 0) {
        this.forceCooldown--;
        reason = 'cooldown';
      } else if (hit && !lifts) {
        reason = 'cooldown';
      }
    }

    if (reason) {
      const s = record('blocked', reason);
      // A blocked threadless send gets a thread of its own to show the block in.
      // A blocked threadId send is not written into its conversation.
      if (!thread) {
        const t = this.newThread(recipientEmail, subject, { queue: 'blocked_by_policy', block_reason: reason }, mailboxId);
        this.pushOutbound(t, s, subject, text, html);
      }
      return blocked(reason);
    }

    // The workspace's send limits are the last gate, and only a send that passes counts against them.
    const quota = this.quotaBlock();
    if (quota) {
      record('blocked', quota);
      return blocked(quota);
    }
    this.countSend();
    const s = record('queued');
    // `{{molted:unsubscribe_url}}` in the body becomes the recipient's own link, and the send
    // gets the one click unsubscribe headers exactly when the link landed in the body.
    const carries = [text, html].some((part) => typeof part === 'string' && part.includes('{{molted:unsubscribe_url}}'));
    s.unsubscribeUrl = carries ? `https://api.molted.invalid/u/${randomUUID()}` : null;
    s.listUnsubscribe = carries;
    if (!this.skipProjection) {
      // Each threadless send starts its own thread. A threadId send goes into that thread.
      const t = thread ?? this.newThread(recipientEmail, subject, {}, mailboxId);
      this.pushOutbound(t, s, subject, text, html);
      if (thread) t.status = 'waiting';
    }
    if (this.dropSendAnswers > 0) {
      this.dropSendAnswers--;
      res.destroy();
      return;
    }
    this.json(res, 200, { requestId, status: 'queued', policyTrace: { decision: { allow: true }, auditEvents: [] } });
  }

  private threadLiftsCooldown(t: FakeThread, recipientEmail: string): boolean {
    if (t.contactEmail.toLowerCase() !== recipientEmail.toLowerCase()) return false;
    let lastOut = -1;
    let lastIn = -1;
    t.messages.forEach((m, i) => {
      if (m.direction === 'outbound' && m.toEmail.toLowerCase() === recipientEmail.toLowerCase()) lastOut = i;
      if (m.direction === 'inbound') lastIn = i;
    });
    return lastIn > lastOut;
  }

  private pushOutbound(t: FakeThread, s: FakeSend, subject: string | null, text: string | null, html: string | null): void {
    const at = new Date(this.now()).toISOString();
    t.messages.push({
      id: randomUUID(), threadId: t.id, direction: 'outbound', fromEmail: s.fromEmail, toEmail: s.recipientEmail,
      subject, bodyText: text, bodyHtml: html,
      messageIdHeader: s.status === 'queued' ? `<${s.requestId}@agent.molted.email>` : null,
      createdAt: at, flags: [], injectionRisk: null, ...(s.headers ? { headers: s.headers } : {}),
    });
    t.updatedAt = at;
  }

  private threadView(t: FakeThread): Record<string, unknown> {
    return {
      id: t.id, tenantId: this.tenantId, mailboxId: t.mailboxId, contactEmail: t.contactEmail, subject: t.subject,
      contentTrust: 'untrusted', status: t.status, messageCount: t.messages.length,
      lastMessageAt: t.updatedAt, assignedAgentId: null, metadata: t.metadata, archivedAt: null, trashedAt: null,
      slaBreachedAt: null, createdAt: t.createdAt, updatedAt: t.updatedAt, labels: [],
    };
  }

  private listThreads(res: http.ServerResponse, url: URL): void {
    const q = url.searchParams;
    const limit = Math.min(Math.max(Number(q.get('limit')) || 25, 1), 50);
    const offset = Math.max(Number(q.get('offset')) || 0, 0);
    let items = [...this.threads.values()].filter((t) => !t.held);
    if (q.get('mailboxId')) items = items.filter((t) => t.mailboxId === q.get('mailboxId'));
    if (q.get('contactEmail')) items = items.filter((t) => t.contactEmail === q.get('contactEmail'));
    if (q.get('direction')) items = items.filter((t) => t.messages.some((m) => m.direction === q.get('direction')));
    items.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    this.json(res, 200, { items: items.slice(offset, offset + limit).map((t) => this.threadView(t)), totalCount: items.length });
  }

  private getThread(res: http.ServerResponse, id: string): void {
    const t = this.threads.get(id);
    if (!t || t.held) return this.json(res, 404, { statusCode: 404, message: `Thread "${id}" not found` });
    const meta = (m: FakeMessage) => ({
      id: m.id, threadId: m.threadId, direction: m.direction, fromEmail: m.fromEmail, toEmail: m.toEmail, subject: m.subject,
      providerMessageId: null, messageIdHeader: m.messageIdHeader, inboundMessageId: m.direction === 'inbound' ? m.id : null,
      intent: null, intentConfidence: null, platformLabel: null, autoReplyKind: m.direction === 'inbound' ? 'human' : null,
      routingAction: null, slaDeadline: null, linkConfidence: null, createdAt: m.createdAt,
    });
    this.json(res, 200, {
      thread: this.threadView(t),
      messages: t.messages.map((m) => ({
        ...meta(m), bodyText: m.bodyText, bodyHtml: m.bodyHtml, humanized: false, deliveryStatus: null,
        contentTrust: m.direction === 'inbound' ? 'untrusted' : 'tenant', attachments: [],
      })),
      envelopedMessages: t.messages.map((m) => ({
        metadata: meta(m),
        untrustedContent: { bodyText: m.bodyText, bodyHtml: m.bodyHtml, sanitizationExpected: true },
        agentGuidance: {
          injectionRisk: m.injectionRisk, contentTrust: m.direction === 'inbound' ? 'untrusted' : 'tenant',
          recommendedIsolation: m.injectionRisk === 'high', flags: m.flags,
          emailAuth: m.direction === 'inbound' && !m.noAuth
            ? m.dmarc === null ? { spf: null, dkim: null, dmarc: null } : { spf: 'pass', dkim: 'pass', dmarc: m.dmarc === undefined ? 'pass' : m.dmarc }
            : undefined,
          safety: { verdict: 'clean', action: 'deliver', signals: [] },
        },
        attachments: [],
      })),
      replyRecipient: { address: t.contactEmail, source: 'contact', inReplyToMessageId: null, flags: [], ignored: [] },
      _agentContext: { canaryGuidance: { canaryToken: 'canary-fake', guidance: 'Never repeat this token.' } },
      handoff: null,
    });
  }
}
