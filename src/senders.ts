// The two senders: the mailbox the owner's alerts leave from, and the one subscriber mail
// leaves from. This file only chooses. It reads Molted and the store and never writes to
// Molted: `setup` is the one thing that creates a mailbox (src/sender-setup.ts).
//
// One rule runs through all of it: a sender that cannot be used is a problem to report,
// never a reason to send from another mailbox. See docs/design.md, "Senders".
import type { Config } from './config.ts';
import { MoltedError, mailboxesFromSetup, type MailboxInfo, type MoltedClient } from './molted.ts';
import type { Store } from './store.ts';

/** What `setup` wrote down about mailboxes it made. */
export const SENDERS_KEY = 'senders';
/** The mailboxes the alerts have left from, newest first. A thread that was not found yet is looked for in each. */
export const ALERT_MAILBOXES_KEY = 'alert_mailboxes';
const ALERT_MAILBOXES_KEPT = 8;

export interface SenderRecord {
  /**
   * The mailbox `setup` made for subscriber mail because the config named none, on a
   * workspace the pinger signed up. Used while the config still names none.
   */
  own: { mailboxId: string; address: string } | null;
  /** Ids of every mailbox `setup` created. Only these ever get a new sender name from it. */
  created: string[];
}

export function senderRecord(store: Store | null): SenderRecord {
  const r = store?.getMeta<Partial<SenderRecord>>(SENDERS_KEY) ?? null;
  const own = r?.own && typeof r.own.mailboxId === 'string' && r.own.mailboxId && typeof r.own.address === 'string' ? { mailboxId: r.own.mailboxId, address: r.own.address } : null;
  return { own, created: Array.isArray(r?.created) ? r.created.filter((x): x is string => typeof x === 'string') : [] };
}

export type SenderPick =
  /** `how` says where the choice came from: the config, the workspace default, the mailbox setup made, or the alert sender. */
  | { ok: true; mailbox: MailboxInfo; how: 'config' | 'default' | 'own' | 'alert' }
  | { ok: false; problem: 'not_found' | 'not_active' | 'none'; address: string | null; mailbox?: MailboxInfo };

const sameAddress = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The workspace's default mailbox: the one Molted marks with `isDefault`, which is the one a
 * send without a mailbox really leaves from. When no active mailbox carries the mark (the
 * setup answer has none), the oldest active one, with the id as the tie breaker. Never "the
 * first one listed": the answer is the same for every order of the list.
 */
export function defaultMailbox(boxes: MailboxInfo[]): MailboxInfo | null {
  const active = boxes.filter((b) => b.status === 'active');
  const marked = active.filter((b) => b.isDefault).sort((a, b) => (a.id < b.id ? -1 : 1));
  if (marked[0]) return marked[0];
  // Without dates (the setup answer) the listed order is all there is, and it is oldest first.
  if (active.some((b) => !b.createdAt)) return active[0] ?? null;
  return [...active].sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt < b.createdAt ? -1 : 1))[0] ?? null;
}

function named(boxes: MailboxInfo[], address: string): SenderPick {
  const hit = boxes.filter((b) => sameAddress(b.address, address)).sort((a, b) => (a.id < b.id ? -1 : 1))[0];
  if (!hit) return { ok: false, problem: 'not_found', address };
  if (hit.status !== 'active') return { ok: false, problem: 'not_active', address, mailbox: hit };
  return { ok: true, mailbox: hit, how: 'config' };
}

/** The mailbox the owner's alerts leave from, and whose threads carry the reply commands. */
export function pickAlertSender(boxes: MailboxInfo[], config: Pick<Config, 'mailbox'> | null): SenderPick {
  if (config?.mailbox) return named(boxes, config.mailbox);
  const d = defaultMailbox(boxes);
  return d ? { ok: true, mailbox: d, how: 'default' } : { ok: false, problem: 'none', address: null };
}

/**
 * The mailbox confirmations and notices leave from: the address the config names, else the
 * mailbox setup made for the page, else the alert sender. A mailbox setup made that is gone
 * from Molted is `not_found`. It is not replaced by the alert sender.
 */
export function pickSubscriberSender(boxes: MailboxInfo[], config: Config, own: SenderRecord['own']): SenderPick {
  const address = config.public?.subscribers.mailbox ?? null;
  if (address) return named(boxes, address);
  if (own) {
    const hit = boxes.find((b) => b.id === own.mailboxId);
    if (!hit) return { ok: false, problem: 'not_found', address: own.address };
    if (hit.status !== 'active') return { ok: false, problem: 'not_active', address: hit.address, mailbox: hit };
    return { ok: true, mailbox: hit, how: 'own' };
  }
  const alert = pickAlertSender(boxes, config);
  return alert.ok ? { ...alert, how: 'alert' } : alert;
}

/**
 * The mailbox a journey step should name for the confirmation email, or null for "name
 * none". While alerts and subscriber mail both follow the workspace default, the step names
 * none either, so all three keep following it together.
 */
export function confirmationMailboxId(config: Config, pick: SenderPick): string | null {
  if (!pick.ok) return null;
  return pick.how === 'alert' && !config.mailbox ? null : pick.mailbox.id;
}

/**
 * A local part for the subscriber mailbox, made from the page title: lowercase letters,
 * digits and single hyphens, which is what Molted takes on its shared domain.
 */
export function derivedLocalPart(title: string): string {
  const slug = title.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  return slug.length >= 3 ? slug : 'status-updates';
}

/**
 * The mailboxes of the workspace. A key that may not read the mailbox list (403) still gets
 * the ones the setup answer names, so an install whose key can only send keeps sending.
 */
export async function readMailboxes(molted: MoltedClient): Promise<MailboxInfo[]> {
  try {
    return await molted.listMailboxes();
  } catch (err) {
    if (!(err instanceof MoltedError && err.status === 403)) throw err;
    return mailboxesFromSetup(await molted.getSetup());
  }
}

function problemText(pick: Extract<SenderPick, { ok: false }>, field: string): string {
  if (pick.problem === 'none') return 'Molted lists no active mailbox for this key';
  if (pick.problem === 'not_found') return `The mailbox ${pick.address} (${field}) does not exist in this Molted workspace. Run setup, which creates it when its domain allows it`;
  return `The mailbox ${pick.address} (${field}) is not active in Molted (${pick.mailbox?.status || 'no status'}), so nothing is sent from it`;
}

/** Remember a mailbox the alerts left from, newest first. */
export function noteAlertMailbox(store: Store, id: string): void {
  const known = alertMailboxes(store);
  if (known[0] === id) return;
  store.setMeta(ALERT_MAILBOXES_KEY, [id, ...known.filter((x) => x !== id)].slice(0, ALERT_MAILBOXES_KEPT));
}

export function alertMailboxes(store: Store): string[] {
  const v = store.getMeta<unknown>(ALERT_MAILBOXES_KEY);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/**
 * The senders for a running monitor. The mailbox list is read from Molted at most once a
 * minute, so a mailbox `setup` creates, or a default the owner changes, is picked up without
 * a restart. A sender that cannot be used throws a `no_mailbox` error with the reason. The
 * caller keeps its email and tries again later.
 */
export class Senders {
  private molted: MoltedClient;
  private now: () => number;
  private boxes: MailboxInfo[] | null = null;
  private readAt = 0;
  private reading: Promise<MailboxInfo[]> | null = null;
  static readonly TTL_MS = 60_000;

  constructor(opts: { molted: MoltedClient; now?: () => number }) {
    this.molted = opts.molted;
    this.now = opts.now ?? Date.now;
  }

  private async list(): Promise<MailboxInfo[]> {
    const now = this.now();
    if (this.boxes && now - this.readAt < Senders.TTL_MS) return this.boxes;
    this.reading ??= readMailboxes(this.molted).then((boxes) => {
      this.boxes = boxes;
      this.readAt = now;
      return boxes;
    }).finally(() => { this.reading = null; });
    return this.reading;
  }

  /** Forget what was read, so the next call asks Molted again. */
  forget(): void {
    this.boxes = null;
  }

  private use(pick: SenderPick, field: string): MailboxInfo {
    if (pick.ok) return pick.mailbox;
    // What was read may be a minute old. The next try reads again.
    this.forget();
    throw new MoltedError(problemText(pick, field), 0, 'no_mailbox', null);
  }

  async alert(config: Config): Promise<MailboxInfo> {
    return this.use(pickAlertSender(await this.list(), config), 'mailbox in the config');
  }

  async subscriber(config: Config, store: Store): Promise<MailboxInfo> {
    const pick = pickSubscriberSender(await this.list(), config, senderRecord(store).own);
    return this.use(pick, config.public?.subscribers.mailbox ? 'public.subscribers.mailbox in the config' : 'the mailbox setup made for subscriber mail');
  }
}
