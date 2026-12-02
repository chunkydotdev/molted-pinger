// The two senders in `setup` and `doctor`: the mailbox the owner's alerts leave from, and
// the one subscriber mail leaves from. `setup` is the only thing that ever creates a
// mailbox, and only one the config names, or the one for the page on a workspace the pinger
// signed up. `doctor` reads with GET requests only.
//
// Three rules (docs/design.md, "Senders"):
//   1. A sender that cannot be used is reported. Nothing is sent from another mailbox instead.
//   2. A mailbox setup did not create is never renamed, and the default of a workspace is
//      never changed. The pinger sends a mailbox exactly one kind of write: a sender name,
//      to a mailbox it made itself.
//   3. "Molted could not be asked" and "Molted says this mailbox cannot send" are different
//      sentences with different statuses.
import { createHash } from 'node:crypto';
import { SETUP_COMMAND } from './commands.ts';
import type { Config } from './config.ts';
import { MoltedError, type DomainInfo, type MailboxInfo, type MoltedClient } from './molted.ts';
import { SENDERS_KEY, confirmationMailboxId, derivedLocalPart, pickAlertSender, pickSubscriberSender, readMailboxes, senderRecord, type SenderPick, type SenderRecord } from './senders.ts';
import type { Step } from './setup.ts';
import type { Store } from './store.ts';

/** What the recipient sees as the sender of an alert, when the pinger names the mailbox. */
export const SENDER_NAME = 'molted-pinger';

type Who = 'alert' | 'subscriber';
const STEP_ID: Record<Who, string> = { alert: 'alert_sender', subscriber: 'subscriber_sender' };
const FIELD: Record<Who, string> = { alert: 'mailbox', subscriber: 'public.subscribers.mailbox' };
const MAIL: Record<Who, string> = { alert: 'Your alerts are', subscriber: 'Subscriber mail is' };
const WHAT: Record<Who, string> = { alert: 'your alerts', subscriber: 'subscriber mail' };

/** A domain in one of these states sends. Molted counts a verified domain whose DNS check fails for a while as still verified. */
const SENDING_DOMAIN = new Set(['verified', 'temporary_failure']);
/** The words Molted's reference names for its sender name screening. Its own list is longer and not public. */
const NAMED_WORDS = ['support', 'billing', 'admin', 'official', 'verification', 'bank', 'team', 'noreply'];

const RERUN = `Run \`${SETUP_COMMAND}\` again.`;
const OWN_DOMAIN_DOC = 'README, "Send from your own domain"';

function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase();
}

function describe(err: unknown): string {
  return err instanceof MoltedError ? err.message : 'unexpected error';
}

function sameAddress(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** A problem that ends the work on one sender. It carries the step to report. */
class SenderProblem extends Error {
  step: Step;
  constructor(step: Step) {
    super(step.why);
    this.step = step;
  }
}

function nameOf(m: MailboxInfo): string {
  // A key that may not read the mailbox list does not learn the sender name. Then none is claimed.
  if (m.partial) return 'under the sender name it has in Molted';
  return m.displayName ? `as "${m.displayName}"` : 'with no sender name';
}

/** One sentence on where a sender stands, for a mailbox that can send. */
function standing(who: Who, m: MailboxInfo, how: string): string {
  const where = m.partial ? 'The mailbox is active. This key may not read more about it.'
    : m.isSharedDomain ? "The mailbox is active, on Molted's shared domain." : `The mailbox is active and its domain ${domainOf(m.address)} is verified.`;
  return `${MAIL[who]} sent from ${m.address} ${nameOf(m)}${how}. ${where}`;
}

function dnsDo(domain: string, then: string): string {
  return `Ask the developer to open the Molted app, Settings, Domains, and to add the DNS records it shows for ${domain} at their DNS provider. The DNS records are theirs to add, and Molted shows the domain as verified once they are in place (\`molted domains verify\` asks it to look again). ${then}`;
}

/** "Molted says this mailbox cannot send", for a mailbox that exists. Whose move it is depends on why. */
function cannotSend(who: Who, m: MailboxInfo, domain: DomainInfo | null | undefined): Step {
  const d = domainOf(m.address);
  const head = `Molted says ${m.address} cannot send.`;
  const tail = who === 'alert' ? 'No alert is sent from another mailbox in its place, so alerts wait in the outbox.' : 'No notice and no confirmation email is sent from another mailbox in its place.';
  if (m.status === 'paused') {
    return { id: STEP_ID[who], status: 'blocked', owner: 'human', why: `${head} The mailbox is paused. ${tail}`, do: 'Ask the developer to resume the mailbox in the Molted app. Resuming a mailbox is a person\'s decision in Molted. Then run doctor again.' };
  }
  if (m.status !== 'active') {
    return { id: STEP_ID[who], status: 'blocked', owner: 'human', why: `${head} The mailbox is ${m.status || 'not active'}, which means its domain ${d} is not verified for this workspace. ${tail}`, do: dnsDo(d, 'Then they activate the mailbox in the Molted app. After that, run setup again.') };
  }
  const state = domain ? `is ${domain.status || 'not verified'} in Molted, not verified` : 'is not among the domains of this Molted workspace';
  return { id: STEP_ID[who], status: 'blocked', owner: 'human', why: `${head} The mailbox is active, but its domain ${d} ${state}, and Molted blocks every send from it. ${tail}`, do: dnsDo(d, 'Then run doctor again.') };
}

function notAsked(who: Who, err: unknown, again: string): Step {
  return { id: STEP_ID[who], status: 'error', owner: 'agent', why: `Molted could not be asked which mailbox sends ${WHAT[who]}, or whether it can send. ${describe(err)}`, do: again };
}

function sharedWarning(who: Who, m: MailboxInfo, how: string, fix: string): Step {
  return {
    id: STEP_ID[who], status: 'warning', owner: 'agent',
    why: `${standing(who, m, how)} Subscriber mail and your own alerts share this one mailbox. Subscribers see that sender, and what they write back, their out of office answers included, lands beside the threads your reply commands are read from. Nothing a subscriber writes is read as a command.`,
    do: fix,
  };
}

const NAME_OWN = 'Set public.subscribers.mailbox in pinger.config.json to an address of its own and run setup again. Setup creates the mailbox when it does not exist yet and its domain allows it (' + OWN_DOMAIN_DOC + ').';
const SETUP_MAKES_ONE = `Run \`${SETUP_COMMAND}\`. On a workspace the pinger signed up it creates one mailbox for subscriber mail, named after the page. To choose the address yourself, set public.subscribers.mailbox first.`;

/** Molted did not take the sender name on its shared domain. It never says which word it objects to. */
function nameRefused(m: MailboxInfo, want: string): Step {
  const lower = want.toLowerCase().split(/[\s\-_.]+/);
  const known = NAMED_WORDS.filter((w) => lower.includes(w));
  const which = known.length > 0
    ? `Of the examples its reference names, this name contains ${known.map((w) => `"${w}"`).join(' and ')}.`
    : 'Molted does not say which part of a name it objects to, and its full list is not public.';
  return {
    id: STEP_ID.subscriber, status: 'error', owner: 'agent',
    why: `Molted did not accept "${want}" as a sender name on its shared domain. It screens names there for words that read as a role, a brand or an official sender, and for anything shaped like an address or a domain. ${which} The mailbox ${m.address} exists and sends ${nameOf(m)} until this is settled.`,
    do: `Ask the developer for another sender name, set it as public.subscribers.senderName in pinger.config.json and run setup again. Or send from the developer's own domain, where Molted does not screen names (${OWN_DOMAIN_DOC}).`,
  };
}

interface Work {
  client: MoltedClient;
  boxes: MailboxInfo[];
  domains: DomainInfo[] | null;
}

async function domainsOf(w: Work): Promise<DomainInfo[]> {
  w.domains ??= await w.client.listDomains();
  return w.domains;
}

/** The shared domain, read off a mailbox that is on it. Null when the workspace has none there. */
function sharedDomainOf(boxes: MailboxInfo[]): string | null {
  const b = boxes.find((x) => x.isSharedDomain);
  return b ? domainOf(b.address) : null;
}

/** Throws when an existing mailbox cannot send. A mailbox on a custom domain is checked against the domain list. */
async function mustSend(w: Work, who: Who, m: MailboxInfo): Promise<void> {
  if (m.status !== 'active') throw new SenderProblem(cannotSend(who, m, undefined));
  // With only the setup answer to go by, the status is all that is known. Molted blocks the send itself when the domain is not right.
  if (m.isSharedDomain || m.partial) return;
  const d = (await domainsOf(w)).find((x) => x.domain === domainOf(m.address)) ?? null;
  if (!d || !SENDING_DOMAIN.has(d.status)) throw new SenderProblem(cannotSend(who, m, d));
}

/** Create a mailbox, or throw the step that says why Molted would not. `fallback` is tried once when the address is taken. */
async function create(w: Work, who: Who, address: string, displayName: string, fallback: string | null = null): Promise<MailboxInfo & { displayNameWarning: string | null }> {
  try {
    const made = await w.client.createMailbox(address, displayName);
    w.boxes.push(made);
    return made;
  } catch (err) {
    const status = err instanceof MoltedError ? err.status : -1;
    const code = err instanceof MoltedError ? err.code ?? '' : '';
    const id = STEP_ID[who];
    const why = `Molted refused to create the mailbox ${address}. ${describe(err)}`;
    if (status === 409 && code === 'mailbox_archived') {
      throw new SenderProblem({ id, status: 'error', owner: 'agent', why: `${why} That address belongs to a mailbox that was deleted, and Molted keeps it for 14 days.`, do: `Ask the developer to restore the mailbox in the Molted app, or name another address with ${FIELD[who]} in pinger.config.json. Then run setup again.` });
    }
    if (status === 409 && fallback) return create(w, who, fallback, displayName);
    if (status === 409) {
      throw new SenderProblem({ id, status: 'error', owner: 'agent', why, do: `Name another address with ${FIELD[who]} in pinger.config.json and run setup again.` });
    }
    if (status === 403 && /mailbox limit/i.test(describe(err))) {
      throw new SenderProblem({
        id, status: 'blocked', owner: 'human', why: `${why} Nothing is sent from another mailbox in its place.`,
        do: `The plan is the developer's to change, in the Molted app under Settings, Plan. Free allows 3 mailboxes, Solo 10 and Team 50. Or name a mailbox that already exists with ${FIELD[who]} in pinger.config.json. Then run setup again.`,
      });
    }
    if (status === 403) {
      throw new SenderProblem({ id, status: 'error', owner: 'agent', why, do: 'Creating a mailbox needs a key with the admin scope that reaches the whole workspace. Create such a key in the Molted app, set MOLTED_API_KEY and run setup again. Or ask the developer to create the mailbox in the Molted app, and run setup again.' });
    }
    if (status === 400) {
      throw new SenderProblem({ id, status: 'error', owner: 'agent', why, do: `Name another address with ${FIELD[who]} in pinger.config.json and run setup again. On Molted's shared domain an address is lowercase letters, digits, dots and hyphens.` });
    }
    throw new SenderProblem({ id, status: 'error', owner: 'agent', why: `Creating the mailbox ${address} did not finish. ${describe(err)}`, do: `${RERUN} It looks for the mailbox first and never makes a second one.` });
  }
}

/**
 * The mailbox for an address the config names: the one that exists, or a new one when its
 * domain can send. A domain the workspace has not verified gets no mailbox at all, because
 * Molted would create one that can never send and that still counts toward the plan's limit.
 */
async function named(w: Work, who: Who, address: string, displayName: string): Promise<{ mailbox: MailboxInfo & { displayNameWarning?: string | null }; created: boolean }> {
  const existing = w.boxes.filter((b) => sameAddress(b.address, address)).sort((a, b) => (a.id < b.id ? -1 : 1))[0];
  if (existing) {
    await mustSend(w, who, existing);
    return { mailbox: existing, created: false };
  }
  const domain = domainOf(address);
  if (domain !== sharedDomainOf(w.boxes)) {
    const d = (await domainsOf(w)).find((x) => x.domain === domain) ?? null;
    const nothing = `Nothing was created, and nothing is sent from another mailbox in its place.`;
    if (!d) {
      throw new SenderProblem({
        id: STEP_ID[who], status: 'blocked', owner: 'human',
        why: `The config names ${address} as ${FIELD[who]}, and this Molted workspace has not added the domain ${domain}. ${nothing}`,
        do: `Ask the developer to add ${domain} in the Molted app under Settings, Domains (or with \`molted domains add ${domain}\`), to add the DNS records Molted shows at their DNS provider, and to wait until Molted shows the domain as verified. A custom domain needs a paid Molted plan. Then run setup again and it creates the mailbox (${OWN_DOMAIN_DOC}).`,
      });
    }
    if (!SENDING_DOMAIN.has(d.status)) {
      throw new SenderProblem({
        id: STEP_ID[who], status: 'blocked', owner: 'human',
        why: `The config names ${address} as ${FIELD[who]}, and its domain ${domain} is not verified in Molted yet (Molted says ${d.status || 'no status'}). ${nothing}`,
        do: dnsDo(domain, 'Then run setup again and it creates the mailbox.'),
      });
    }
  }
  const made = await create(w, who, address, displayName);
  if (made.status !== 'active') throw new SenderProblem(cannotSend(who, made, undefined));
  return { mailbox: made, created: true };
}

export interface SenderSetup {
  steps: Step[];
  /** The mailbox alerts leave from. Null when it cannot be used: then no test alert is sent. */
  alert: MailboxInfo | null;
  /** The mailbox subscriber mail leaves from. Null when subscribers are off or it cannot be used. */
  subscriber: MailboxInfo | null;
  /** What the journey step for the confirmation email should name. Null means it names no mailbox. */
  subscriberStepMailboxId: string | null;
}

/**
 * Find or create the two senders. Every run reads first and creates only a mailbox that is
 * missing, so it can run as often as you like. `signedUp` is true when the workspace is one
 * the pinger signed up itself: only then is a mailbox made that the config does not name.
 * `store` may be null when subscribers are off.
 */
export async function ensureSenders(client: MoltedClient, opts: { config: Config | null; store: Store | null; signedUp: boolean }): Promise<SenderSetup> {
  const { config, store } = opts;
  const out: SenderSetup = { steps: [], alert: null, subscriber: null, subscriberStepMailboxId: null };
  const wantSubscribers = config?.public?.subscribers.enabled === true && store !== null;
  let w: Work;
  try {
    w = { client, boxes: await readMailboxes(client), domains: null };
  } catch (err) {
    out.steps.push(notAsked('alert', err, 'Run setup again in a minute.'));
    if (wantSubscribers) out.steps.push(notAsked('subscriber', err, 'Run setup again in a minute.'));
    return out;
  }

  // 1. The alert sender.
  let alertPick: SenderPick = pickAlertSender(w.boxes, config);
  try {
    if (config?.mailbox) {
      const r = await named(w, 'alert', config.mailbox, SENDER_NAME);
      out.alert = r.mailbox;
      alertPick = { ok: true, mailbox: r.mailbox, how: 'config' };
      out.steps.push({ id: STEP_ID.alert, status: 'done', owner: 'agent', why: `${standing('alert', r.mailbox, '')} ${r.created ? `Created the mailbox ${r.mailbox.address}.` : 'Nothing had to be created.'}` });
    } else if (alertPick.ok) {
      await mustSend(w, 'alert', alertPick.mailbox);
      out.alert = alertPick.mailbox;
      out.steps.push({ id: STEP_ID.alert, status: 'done', owner: 'agent', why: standing('alert', alertPick.mailbox, ', the default mailbox of this Molted workspace') });
    } else {
      out.steps.push({ id: STEP_ID.alert, status: 'error', owner: 'agent', why: 'Molted lists no active mailbox for this key, so there is nothing to send alerts from.', do: 'Run doctor for details. A mailbox can be named with mailbox in pinger.config.json.' });
    }
  } catch (err) {
    out.steps.push(err instanceof SenderProblem ? err.step : notAsked('alert', err, 'Run setup again in a minute.'));
  }
  if (!wantSubscribers || !config?.public || !store) return out;

  // 2. The subscriber sender.
  const sub = config.public.subscribers;
  const want = sub.senderName ?? config.public.title;
  const record = senderRecord(store);
  const save = (next: SenderRecord) => store.setMeta(SENDERS_KEY, next);
  try {
    let mailbox: MailboxInfo & { displayNameWarning?: string | null };
    let created = false;
    let how = '';
    if (sub.mailbox) {
      const r = await named(w, 'subscriber', sub.mailbox, want);
      mailbox = r.mailbox;
      created = r.created;
      if (created) save({ ...record, created: [...record.created, mailbox.id] });
    } else if (opts.signedUp || record.own) {
      // The page gets a mailbox of its own on Molted's shared domain. Found again by the id
      // setup stored, then by its address, so a lost database never makes a second one.
      const shared = sharedDomainOf(w.boxes);
      const oldest = [...w.boxes].sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt < b.createdAt ? -1 : 1))[0];
      const local = derivedLocalPart(config.public.title);
      const candidates = shared && oldest ? [`${local}@${shared}`, `${local}-${createHash('sha256').update(oldest.id).digest('hex').slice(0, 6)}@${shared}`] : [];
      const alertId = alertPick.ok ? alertPick.mailbox.id : null;
      let found = record.own ? w.boxes.find((b) => b.id === record.own!.mailboxId) : undefined;
      found ??= candidates.map((c) => w.boxes.find((b) => sameAddress(b.address, c) && b.id !== alertId)).find((b) => b !== undefined);
      if (found) {
        await mustSend(w, 'subscriber', found);
        mailbox = found;
      } else if (!opts.signedUp) {
        // The key is somebody's own now. The mailbox an earlier setup made here is gone, and nothing is created in its place.
        throw new SenderProblem({ id: STEP_ID.subscriber, status: 'error', owner: 'agent', why: `The mailbox ${record.own!.address}, which an earlier setup made for subscriber mail, is gone from this Molted workspace. No notice and no confirmation email is sent until that is settled.`, do: NAME_OWN });
      } else if (candidates.length === 0) {
        throw new SenderProblem({ id: STEP_ID.subscriber, status: 'error', owner: 'agent', why: "This workspace has no mailbox on Molted's shared domain, so setup cannot tell where to make the mailbox for subscriber mail.", do: NAME_OWN });
      } else {
        mailbox = await create(w, 'subscriber', candidates[0]!, want, candidates[1]!);
        created = true;
      }
      if (record.own?.mailboxId !== mailbox.id || !record.created.includes(mailbox.id)) {
        save({ own: { mailboxId: mailbox.id, address: mailbox.address }, created: [...new Set([...record.created, mailbox.id])] });
      }
      how = ', the mailbox setup made for this page';
    } else {
      // A workspace that came with a key: nothing is created that the config does not name.
      if (!out.alert) return out;
      out.subscriber = out.alert;
      out.subscriberStepMailboxId = confirmationMailboxId(config, { ok: true, mailbox: out.alert, how: 'alert' });
      out.steps.push(sharedWarning('subscriber', out.alert, '', NAME_OWN));
      return out;
    }

    out.subscriber = mailbox;
    out.subscriberStepMailboxId = mailbox.id;
    // Only a mailbox setup made gets the page's name. One that was there before keeps its own.
    const mine = created || senderRecord(store).created.includes(mailbox.id);
    let refused = created && mailbox.displayNameWarning ? true : false;
    let renamed = false;
    if (mine && !refused && mailbox.displayName !== want) {
      try {
        await client.renameMailbox(mailbox.id, want);
        mailbox.displayName = want;
        renamed = true;
      } catch (err) {
        if (!(err instanceof MoltedError && err.status === 400)) throw err;
        refused = true;
      }
    }
    if (refused) {
      out.steps.push(nameRefused(mailbox, want));
    } else if (out.alert && out.alert.id === mailbox.id) {
      out.steps.push(sharedWarning('subscriber', mailbox, how, NAME_OWN));
    } else {
      const made = created ? `Created the mailbox ${mailbox.address}.` : renamed ? `Gave it the sender name "${want}". Nothing had to be created.` : 'Nothing had to be created.';
      const kept = !mine && mailbox.displayName !== want ? ' Setup did not create this mailbox, so it keeps its own sender name.' : '';
      out.steps.push({ id: STEP_ID.subscriber, status: 'done', owner: 'agent', why: `${standing('subscriber', mailbox, how)} ${made}${kept}` });
    }
  } catch (err) {
    out.steps.push(err instanceof SenderProblem ? err.step : notAsked('subscriber', err, 'Run setup again in a minute.'));
  }
  return out;
}

export interface SenderCheck {
  steps: Step[];
  /** What the journey step should name. Undefined when the subscriber sender could not be worked out. */
  subscriberStepMailboxId: string | null | undefined;
}

/** The read-only check for `doctor`. GET requests only, and never a write to Molted. */
export async function checkSenders(client: MoltedClient | null, config: Config, store: Store | null, opts: { signedUp: boolean }): Promise<SenderCheck> {
  const wantSubscribers = config.public?.subscribers.enabled === true;
  const out: SenderCheck = { steps: [], subscriberStepMailboxId: undefined };
  if (!client) return out;
  const again = 'Try again in a minute.';
  let w: Work;
  try {
    w = { client, boxes: await readMailboxes(client), domains: null };
  } catch (err) {
    out.steps.push(notAsked('alert', err, again));
    if (wantSubscribers) out.steps.push(notAsked('subscriber', err, again));
    return out;
  }
  // The domain list is read once and only when a sender is on a custom domain. When it cannot
  // be read, that is "could not ask" for exactly those senders.
  let domainError: unknown = null;
  const judge = async (who: Who, pick: SenderPick): Promise<Step | null> => {
    if (!pick.ok) {
      if (pick.problem === 'not_active' && pick.mailbox) return cannotSend(who, pick.mailbox, undefined);
      if (pick.problem === 'none') return { id: STEP_ID[who], status: 'error', owner: 'agent', why: `Molted lists no active mailbox for this key, so there is nothing to send ${WHAT[who]} from.`, do: `Run \`${SETUP_COMMAND}\` and follow what it says.` };
      const named = who === 'alert' || config.public?.subscribers.mailbox;
      return {
        id: STEP_ID[who], status: 'error', owner: 'agent',
        why: named
          ? `The config names ${pick.address} as ${FIELD[who]}, and this Molted workspace has no mailbox with that address. ${who === 'alert' ? 'Alerts wait in the outbox until it exists.' : 'No notice and no confirmation email is sent until it exists.'}`
          : `The mailbox ${pick.address}, which setup made for subscriber mail, is gone from this Molted workspace. No notice and no confirmation email is sent until that is settled.`,
        do: `Run \`${SETUP_COMMAND}\`. It creates the mailbox when its domain allows it, and says what is missing when it does not.`,
      };
    }
    const m = pick.mailbox;
    if (!m.isSharedDomain && !m.partial) {
      if (domainError === null && w.domains === null) {
        try { await domainsOf(w); } catch (err) { domainError = err; }
      }
      if (domainError !== null) return notAsked(who, domainError, again);
      const d = w.domains!.find((x) => x.domain === domainOf(m.address)) ?? null;
      if (!d || !SENDING_DOMAIN.has(d.status)) return cannotSend(who, m, d);
    }
    return null;
  };

  const alertPick = pickAlertSender(w.boxes, config);
  const alertHow = alertPick.ok && alertPick.how === 'default' ? ', the default mailbox of this Molted workspace' : '';
  out.steps.push(await judge('alert', alertPick) ?? { id: STEP_ID.alert, status: 'done', owner: 'agent', why: standing('alert', (alertPick as Extract<SenderPick, { ok: true }>).mailbox, alertHow) });
  if (!wantSubscribers || !config.public) return out;

  const record = senderRecord(store);
  const pick = pickSubscriberSender(w.boxes, config, record.own);
  if (pick.ok) out.subscriberStepMailboxId = confirmationMailboxId(config, pick);
  const how = pick.ok && pick.how === 'own' ? ', the mailbox setup made for this page' : '';
  const problem = await judge('subscriber', pick);
  if (problem) {
    out.steps.push(problem);
    return out;
  }
  const m = (pick as Extract<SenderPick, { ok: true }>).mailbox;
  const want = config.public.subscribers.senderName ?? config.public.title;
  const mine = record.created.includes(m.id) || record.own?.mailboxId === m.id;
  if (mine && m.displayName !== want) {
    out.steps.push({
      id: STEP_ID.subscriber, status: 'error', owner: 'agent',
      why: `${m.address} sends ${nameOf(m)} and not as "${want}", the name the config asks for. Either setup has not run since the name changed, or Molted did not accept the name on its shared domain.`,
      do: `Run \`${SETUP_COMMAND}\`. It sets the name, or says why Molted refuses it.`,
    });
  } else if (alertPick.ok && alertPick.mailbox.id === m.id) {
    // On a workspace the pinger signed up, setup makes the second mailbox by itself. Anywhere else the owner names one.
    out.steps.push(sharedWarning('subscriber', m, how, opts.signedUp && !config.public.subscribers.mailbox ? SETUP_MAKES_ONE : NAME_OWN));
  } else {
    out.steps.push({ id: STEP_ID.subscriber, status: 'done', owner: 'agent', why: standing('subscriber', m, how) });
  }
  return out;
}
