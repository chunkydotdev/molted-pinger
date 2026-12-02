// What double opt-in needs in the owner's Molted workspace, and the check that it is still
// there. `setup` creates four things and `doctor` looks at the same four:
//
//   1. a list with double opt-in, the register of subscribers
//   2. a transactional template with the confirm link
//   3. a journey that sends that template when someone subscribes to that list
//   4. the journey's activation
//
// Molted sends no confirmation email by itself. Without an active journey a person who
// subscribes gets nothing and cannot confirm, so a missing or inactive journey is an error.
// See docs/molted-lists-notes.md for every fact used here.
import type { Config } from './config.ts';
import type { SendBudget } from './molted.ts';
import { MoltedError, type JourneyInfo, type ListInfo, type MoltedClient, type TemplateInfo } from './molted.ts';
import { SETUP_COMMAND } from './commands.ts';
import type { Step } from './setup.ts';
import type { Store } from './store.ts';
import { SUBSCRIBERS_KEY, confirmationContent, noticeHealth, subscriberSetup, type NoticeHealth, type SubscriberSetup } from './subscribers.ts';

/** The event Molted records when an address is subscribed to a double opt-in list and has to confirm. */
export const PENDING_EVENT = 'list.subscribe.pending';

const CONFIRM_PREFIX = 'pinger-confirm';
const RERUN = `Run \`${SETUP_COMMAND}\` again. It creates what is missing and never makes a second copy.`;

class SetupProblem extends Error {
  fix: string;
  constructor(why: string, fix: string) {
    super(why);
    this.fix = fix;
  }
}

function templateSlugFor(listId: string): string {
  return `pinger-confirm-${listId.replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toLowerCase()}`;
}

function journeyNameFor(listId: string): string {
  return `Status page confirmation ${listId.replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toLowerCase()}`;
}

function describe(err: unknown): string {
  return err instanceof MoltedError ? err.message : 'unexpected error';
}

/** What is wrong with a list as the subscriber register, or null. */
function listProblem(list: ListInfo): string | null {
  if (list.status === 'paused') return `The list "${list.name}" is paused in Molted`;
  if (!list.doubleOptIn) return `The list "${list.name}" does not require double opt-in`;
  return null;
}

/** A journey is the right one when it listens for the pending event of exactly this list. */
function journeyFits(j: JourneyInfo, listId: string): boolean {
  return j.triggerEvent === PENDING_EVENT && j.triggerConditions.listId === listId;
}

function sendStep(j: JourneyInfo, template: { id: string; slug: string }): JourneyInfo['steps'][number] | null {
  return j.steps.find((s) => s.type === 'send' && (s.templateId === template.slug || s.templateId === template.id)) ?? null;
}

function sendStepOf(j: JourneyInfo, template: { id: string; slug: string }): boolean {
  return sendStep(j, template) !== null;
}

/**
 * Which mailbox the confirmation email is to come from. `mailboxId` null means the step
 * names none and Molted sends from the default of the workspace. Leaving the whole thing out
 * means "do not look at the step's mailbox", which is what an earlier version did.
 */
export interface ConfirmationSender {
  mailboxId: string | null;
}

function fromRightMailbox(j: JourneyInfo, template: { id: string; slug: string }, sender: ConfirmationSender | undefined): boolean {
  if (!sender) return true;
  const step = sendStep(j, template);
  return step !== null && step.mailboxId === sender.mailboxId;
}

/**
 * Create, find or repair the four things, and store their ids. Every run reads what exists
 * first and creates only what is missing, so it can be run as often as you like.
 */
export async function ensureSubscriberSetup(client: MoltedClient, config: Config, store: Store, now: number, sender?: ConfirmationSender): Promise<Step> {
  const pub = config.public!;
  const sub = pub.subscribers;
  const stored = subscriberSetup(store);
  const made: string[] = [];
  const changed: string[] = [];
  try {
    // 1. The list. An archived list cannot be brought back, so it counts as missing.
    let list = stored ? await client.getList(stored.listId) : null;
    if (list && list.status === 'archived') list = null;
    if (!list) {
      const byName = (await client.listLists()).find((l) => l.name === sub.listName) ?? null;
      if (byName && !byName.doubleOptIn) {
        throw new SetupProblem(
          `A list named "${sub.listName}" already exists in this Molted workspace and does not require double opt-in. The status page never uses a list without it.`,
          'Choose another name with public.subscribers.listName in pinger.config.json, then run setup again.',
        );
      }
      list = byName ?? await client.createList({ name: sub.listName, description: `People who asked for email updates from ${pub.title}. Managed by molted-pinger.` });
      if (!byName) made.push('the list');
    }
    const wrong = listProblem(list);
    if (wrong) throw new SetupProblem(`${wrong}. Nobody can subscribe to the status page until that is undone.`, 'Open the list in the Molted app, make it active with double opt-in on, then run setup again.');

    // 2. The confirmation template, with the words for this page.
    const slug = templateSlugFor(list.id);
    const want = confirmationContent(pub.title);
    let template: TemplateInfo | null = await client.getTemplate(slug);
    let live: boolean;
    if (!template) {
      const created = await client.createTemplate({ slug, name: `${pub.title} subscription confirmation`.slice(0, 120), content: want });
      live = created.published;
      template = { id: created.id, slug, type: 'transactional', status: live ? 'active' : 'draft', currentVersionId: null, subjectTemplate: want.subjectTemplate, htmlTemplate: want.htmlTemplate, textTemplate: want.textTemplate };
      made.push('the confirmation template');
    } else {
      if (template.type !== 'transactional') {
        throw new SetupProblem(`The template ${slug} in Molted is not transactional, so a confirmation sent with it would be treated as marketing mail.`, `Delete the template ${slug} in the Molted app, then run setup again.`);
      }
      const same = template.subjectTemplate === want.subjectTemplate && template.htmlTemplate === want.htmlTemplate && template.textTemplate === want.textTemplate;
      live = template.currentVersionId !== null && template.status === 'active';
      if (!same) {
        await client.addTemplateVersion(template.id, want);
        made.push('a new version of the confirmation template');
      }
      if (!same || !live) live = await client.publishTemplate(template.id);
    }
    if (!live) throw new SetupProblem('Molted holds the confirmation template for a person to approve, so no confirmation email can be sent yet.', 'Ask the developer to approve the template in the Molted app, then run setup again.');

    // 3. The journey for this list. Found by its stored id, or by its name and what it listens for.
    const name = journeyNameFor(list.id);
    let journey = stored ? await client.getJourney(stored.journeyId) : null;
    if (journey && !journeyFits(journey, list.id)) journey = null;
    if (!journey) {
      for (const j of await client.listJourneys()) {
        if (j.name !== name || j.triggerEvent !== PENDING_EVENT) continue;
        const full = await client.getJourney(j.id);
        if (full && journeyFits(full, list.id)) {
          journey = full;
          break;
        }
      }
    }
    if (!journey) {
      const id = await client.createJourney({ name, triggerEvent: PENDING_EVENT, triggerConditions: { listId: list.id } });
      journey = { id, name, status: 'draft', triggerEvent: PENDING_EVENT, triggerConditions: { listId: list.id }, steps: [] };
      made.push('the journey');
    }
    if (!sendStepOf(journey, template)) {
      if (journey.steps.length > 0) {
        throw new SetupProblem(`The journey "${journey.name}" in Molted has steps that setup did not put there, and none of them sends the confirmation template.`, `Delete the journey "${journey.name}" in the Molted app, then run setup again.`);
      }
      // Molted refuses a new step on an active journey.
      if (journey.status === 'active') {
        await client.setJourneyStatus(journey.id, 'paused');
        journey = { ...journey, status: 'paused' };
      }
      await client.addJourneySendStep(journey.id, slug, CONFIRM_PREFIX, sender?.mailboxId ?? null);
      made.push('the journey step that sends the confirmation');
    } else if (!fromRightMailbox(journey, template, sender)) {
      // The owner changed the subscriber address, or this journey is from before a step could
      // name its mailbox. The step is pointed at the right one. Molted refuses that on an
      // active journey, so it is paused for the moment the change takes.
      const wasActive = journey.status === 'active';
      if (wasActive) {
        await client.setJourneyStatus(journey.id, 'paused');
        journey = { ...journey, status: 'paused' };
      }
      await client.setJourneySendStep(journey.id, sendStep(journey, template)!.id, slug, CONFIRM_PREFIX, sender!.mailboxId);
      changed.push('Changed the sender of the confirmation email to the mailbox subscriber mail is sent from.');
      if (wasActive) {
        await client.setJourneyStatus(journey.id, 'active');
        journey = { ...journey, status: 'active' };
      }
    }

    // 4. Its activation, then one read to see that all of it is really there.
    if (journey.status !== 'active') {
      await client.setJourneyStatus(journey.id, 'active');
      made.push('the activation of the journey');
    }
    const check = await client.getJourney(journey.id);
    if (!check || check.status !== 'active' || !journeyFits(check, list.id) || !sendStepOf(check, template) || !fromRightMailbox(check, template, sender)) {
      throw new SetupProblem('The journey that sends the confirmation email is not active after setup tried to make it so.', RERUN);
    }

    store.setMeta(SUBSCRIBERS_KEY, { listId: list.id, listName: list.name, templateId: template.id, templateSlug: slug, journeyId: journey.id, at: stored?.at ?? now } satisfies SubscriberSetup);
    const what = [made.length > 0 ? `Created ${made.join(', ')}.` : changed.length === 0 ? 'Nothing had to be created.' : '', ...changed].filter(Boolean).join(' ');
    return { id: 'subscribers', status: 'done', owner: 'agent', why: `The list "${list.name}" requires double opt-in, and an active journey sends the confirmation email. ${what}` };
  } catch (err) {
    if (err instanceof SetupProblem) return { id: 'subscribers', status: 'error', owner: 'agent', why: err.message, do: err.fix };
    if (err instanceof MoltedError && err.status === 403) {
      return { id: 'subscribers', status: 'error', owner: 'agent', why: `Molted refused to set up the subscriber list. ${describe(err)}`, do: 'The key has to reach the whole workspace with a scope that may manage lists, templates and journeys. Create such a key in the Molted app, set MOLTED_API_KEY and run setup again.' };
    }
    return { id: 'subscribers', status: 'error', owner: 'agent', why: `Setting up the subscriber list did not finish. ${describe(err)}`, do: RERUN };
  }
}

export interface SubscriberReport {
  /** People who confirmed. Null when Molted could not be asked. */
  active: number | null;
  /** People who have not pressed Confirm yet. */
  pending: number | null;
  notices: NoticeHealth;
}

/** The read-only check for `doctor`: the four things, the two counts and the notice queue. GET requests only. */
export async function checkSubscriberSetup(client: MoltedClient | null, config: Config, store: Store | null, now: number, sender?: ConfirmationSender): Promise<{ steps: Step[]; report: SubscriberReport | null }> {
  const stored = store ? subscriberSetup(store) : null;
  if (!store || !stored) {
    return { steps: [{ id: 'subscribers', status: 'error', owner: 'agent', why: 'Subscribers are switched on in the config, but setup has not created the list, the confirmation template and the journey yet. The page shows no subscribe box.', do: RERUN }], report: null };
  }
  // The queue step is built last, when the list has been read: a held update is then reported
  // with the count Molted gave a moment ago, and not with whatever the monitor stored.
  const steps: Step[] = [];
  const nobody = 'Until this is fixed nobody can confirm a subscription.';
  let active: number | null = null;
  let pending: number | null = null;
  const tail = (): { steps: Step[]; notices: NoticeHealth } => {
    // When the list could not be read just now, the count is the one the monitor stored, with its age.
    const notices = noticeHealth(store, config, now, active !== null && pending !== null ? { active, pending, at: now } : null);
    const reserved = notices.reason === 'hourly_reserve' || notices.reason === 'daily_reserve' || notices.reason === 'monthly_reserve';
    const queue: Step = notices.waiting === 0 || notices.reason === 'sending'
      ? { id: 'notices', status: 'done', owner: 'agent', why: notices.why }
      : reserved ? { id: 'notices', status: 'warning', owner: 'agent', why: notices.why, do: 'Nothing, if your alerts should keep that room. To let more notices out, lower public.subscribers.alertReserveHour, alertReserveDay or alertReserveMonth, or move the workspace to a Molted plan with a larger allowance.' }
      : notices.reason === 'budget_unreadable' ? { id: 'notices', status: 'warning', owner: 'agent', why: notices.why, do: 'Run doctor again in a few minutes and look at the send_budget step. The notices go out on their own once Molted answers.' }
      : { id: 'notices', status: 'warning', owner: 'agent', why: notices.why, do: 'Waiting notices go out on their own. Raise the budgets under public.subscribers only if your Molted plan has the room for them and for your own alerts.' };
    const refused = notices.confirmationsRefusedToday;
    const form: Step = refused === 0
      ? { id: 'subscribe_box', status: 'done', owner: 'agent', why: `${notices.confirmationsToday} of ${config.public!.subscribers.confirmationsPerDay} subscribe attempts reached Molted today.` }
      : { id: 'subscribe_box', status: 'warning', owner: 'agent', why: `${refused} subscribe attempt${refused === 1 ? ' was' : 's were'} turned away today because the confirmation budget or a Molted limit was used up, the reserve for your own alerts was reached, or Molted's send budget could not be read. Those visitors were told to check their inbox and got no email.`, do: 'If these are real people, raise public.subscribers.confirmationsPerHour and confirmationsPerDay within what your Molted plan allows. If not, the budget did its job.' };
    return { steps: [queue, form], notices };
  };
  if (!client) {
    const t = tail();
    return { steps: t.steps, report: { active: null, pending: null, notices: t.notices } };
  }


  try {
    const list = await client.getList(stored.listId);
    if (!list || list.status === 'archived') {
      steps.push({ id: 'subscriber_list', status: 'error', owner: 'agent', why: `The subscriber list "${stored.listName}" is gone from Molted, and its subscribers with it.`, do: RERUN });
    } else if (listProblem(list)) {
      steps.push({ id: 'subscriber_list', status: 'error', owner: 'agent', why: `${listProblem(list)}.`, do: 'Open the list in the Molted app and make it active with double opt-in on.' });
    } else {
      const stats = await client.listStats(list.id);
      active = stats.subscriberCount;
      pending = stats.pendingCount;
      steps.push({ id: 'subscriber_list', status: 'done', owner: 'agent', why: `The list "${list.name}" requires double opt-in. ${active} confirmed, ${pending} waiting to confirm.` });
    }

    const template = await client.getTemplate(stored.templateId);
    const templateOk = template !== null && template.currentVersionId !== null && template.status === 'active';
    steps.push(templateOk
      ? { id: 'subscriber_template', status: 'done', owner: 'agent', why: 'The confirmation template is published.' }
      : { id: 'subscriber_template', status: 'error', owner: 'agent', why: `${template ? 'The confirmation template has no published version.' : 'The confirmation template is gone from Molted.'} ${nobody}`, do: RERUN });

    const journey = await client.getJourney(stored.journeyId);
    const fits = journey !== null && journeyFits(journey, stored.listId) && sendStepOf(journey, { id: stored.templateId, slug: stored.templateSlug });
    steps.push(fits && journey !== null && !fromRightMailbox(journey, { id: stored.templateId, slug: stored.templateSlug }, sender)
      ? { id: 'subscriber_journey', status: 'error', owner: 'agent', why: 'The journey would send the confirmation email from another mailbox than the one subscriber mail is sent from. It was set up before the sender changed.', do: RERUN }
      : fits
      ? { id: 'subscriber_journey', status: 'done', owner: 'agent', why: 'A journey sends the confirmation email when someone subscribes to the list.' }
      : { id: 'subscriber_journey', status: 'error', owner: 'agent', why: `${journey ? 'The journey no longer sends the confirmation email for this list.' : 'The journey that sends the confirmation email is gone from Molted.'} ${nobody}`, do: RERUN });
    if (journey) {
      steps.push(journey.status === 'active'
        ? { id: 'subscriber_journey_active', status: 'done', owner: 'agent', why: 'The journey is active.' }
        : { id: 'subscriber_journey_active', status: 'error', owner: 'agent', why: `The journey that sends the confirmation email is ${journey.status || 'not active'}. ${nobody}`, do: RERUN });
    }
  } catch (err) {
    steps.push({ id: 'subscriber_list', status: 'error', owner: 'agent', why: `Molted could not be asked about the subscriber list. ${describe(err)}`, do: 'Try again in a minute.' });
  }
  const budget = await budgetStep(client, config);
  const t = tail();
  return { steps: [...steps, budget, ...t.steps], report: { active, pending, notices: t.notices } };
}

/**
 * `doctor` asks Molted for the send budget itself, so the report shows the real numbers
 * beside the reserve, and shows an error when they cannot be read. The two never look alike.
 */
async function budgetStep(client: MoltedClient, config: Config): Promise<Step> {
  const sub = config.public!.subscribers;
  let budget: SendBudget;
  try {
    budget = await client.getBudget();
  } catch (err) {
    return {
      id: 'send_budget', status: 'error', owner: 'agent',
      why: `Molted's send budget could not be read. ${describe(err)} While that lasts the pinger sends no notice and asks for no confirmation email, because it cannot tell how much room your own alerts have left. Alerts are not held back.`,
      do: 'Run doctor again in a minute. If it stays this way, check that the key may call GET /v1/agent/budget.',
    };
  }
  const left = (n: number | null) => (n === null ? 'no limit' : `${n} send${n === 1 ? '' : 's'} left`);
  const tight = (n: number | null, reserve: number) => n !== null && n <= reserve;
  const held = tight(budget.hourly.remaining, sub.alertReserveHour) || tight(budget.daily.remaining, sub.alertReserveDay) || tight(budget.monthly.remaining, sub.alertReserveMonth);
  const why = `Molted reports ${left(budget.hourly.remaining)} this hour, ${left(budget.daily.remaining)} today and ${left(budget.monthly.remaining)} this month. `
    + `Notices and confirmation emails stop while fewer than ${sub.alertReserveHour}, ${sub.alertReserveDay} and ${sub.alertReserveMonth} would be left, so that much stays free for your own alerts.`;
  return held
    ? { id: 'send_budget', status: 'warning', owner: 'agent', why: `${why} Right now the reserve holds subscriber email back.`, do: 'Nothing, if your alerts should keep that room. It lifts with the next hour, day or month, whichever is short.' }
    : { id: 'send_budget', status: 'done', owner: 'agent', why };
}
