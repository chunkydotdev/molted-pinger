// Idempotent setup, and the read-only doctor. Both print one JSON report.
// Neither ever prints the API key or the sign-up password.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { runCheck } from './checker.ts';
import { CLI_COMMAND, SETUP_COMMAND } from './commands.ts';
import { ConfigError, REAL_ALERT_TO, configWarnings, loadConfig, reservedMailDomain, unreadAddressText, type Config } from './config.ts';
import { DEFAULT_BASE_URL, MoltedClient, MoltedError, mailboxFromSetup, resolveBaseUrl, type SetupAnswer } from './molted.ts';
import { alertingHealth, sendTestAlert } from './notifier.ts';
import { SENDER_NAME, checkSenders, ensureSenders } from './sender-setup.ts';
import { Store } from './store.ts';
import { checkSubscriberSetup, ensureSubscriberSetup, type SubscriberReport } from './subscriber-setup.ts';
import { subscribersEnabled } from './subscribers.ts';

type Env = Record<string, string | undefined>;

export interface Step {
  id: string;
  status: 'done' | 'todo' | 'waiting' | 'blocked' | 'warning' | 'error';
  owner: 'agent' | 'human';
  why: string;
  do?: string;
}

export interface SetupReport {
  /** True exactly when the command exits 0: nothing is left to do, for anyone. */
  ready: boolean;
  steps: Step[];
  next: { step: string; owner: string; do: string | undefined } | null;
}

export interface DoctorReport extends SetupReport {
  /** What Molted says about the workspace alone. `ready` above is about the whole install. */
  molted: { readyToSend: boolean | null };
  alerting: ReturnType<typeof alertingHealth> | null;
  /** Present only when subscribers are switched on. Counts, never an address. */
  subscribers?: SubscriberReport | null;
  notChecked: string[];
}

interface Credentials {
  apiKey: string;
  baseUrl: string;
  email: string;
  createdAt: string;
  claim?: { url: string; expiresAt: string | null };
  /** Set once the mailbox of a workspace this tool signed up carries the sender name below. */
  senderNamed?: boolean;
}

export { SENDER_NAME };

/**
 * The name for a sign-up. Molted uses it for the account, the workspace and the
 * welcome email, and after the take-over the account is the developer's own. So
 * it is their name, or the part of their address before the @, never the tool's.
 */
export function accountNameFor(email: string, name: string | undefined): string {
  const given = (name ?? '').trim();
  const local = (email.split('@')[0] ?? '').split('+')[0] ?? '';
  return (given || local || SENDER_NAME).slice(0, 100);
}

export const HEARTBEAT_KEY = 'daemon_heartbeat';
export const HEARTBEAT_FRESH_MS = 30_000;

function credentialsPath(dataDir: string): string {
  return join(dataDir, 'credentials.json');
}

function readCredentials(dataDir: string): Credentials | null {
  try {
    const c = JSON.parse(readFileSync(credentialsPath(dataDir), 'utf8')) as Credentials;
    return typeof c.apiKey === 'string' && c.apiKey ? c : null;
  } catch {
    return null;
  }
}

function writeCredentials(dataDir: string, c: Credentials): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = credentialsPath(dataDir);
  writeFileSync(path, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
}

/**
 * A sign-up in flight: the address and the random password it used. It exists only between
 * the sign-up call and the moment the API key is stored, so a run that dies in between can
 * be finished by the next one. Mode 0600, in the gitignored data directory.
 */
interface PendingSignUp {
  email: string;
  password: string;
  createdAt: string;
}

function pendingPath(dataDir: string): string {
  return join(dataDir, 'signup-pending.json');
}

function readPending(dataDir: string): PendingSignUp | null {
  try {
    const p = JSON.parse(readFileSync(pendingPath(dataDir), 'utf8')) as PendingSignUp;
    return typeof p.email === 'string' && typeof p.password === 'string' && p.password ? p : null;
  } catch {
    return null;
  }
}

function writePending(dataDir: string, p: PendingSignUp): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = pendingPath(dataDir);
  writeFileSync(path, JSON.stringify(p) + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
}

function clearPending(dataDir: string): void {
  rmSync(pendingPath(dataDir), { force: true });
}

/** Molted answered and said no (not a network failure, a rate limit or a server error). */
function definiteRefusal(err: unknown): boolean {
  return err instanceof MoltedError && err.status >= 400 && err.status < 500 && err.status !== 429;
}

/** The key to use: MOLTED_API_KEY wins, then data/credentials.json. */
export function resolveApiKey(env: Env, dataDir: string): { apiKey: string; source: 'env' | 'file' } | null {
  if (env.MOLTED_API_KEY) return { apiKey: env.MOLTED_API_KEY, source: 'env' };
  const c = readCredentials(dataDir);
  return c ? { apiKey: c.apiKey, source: 'file' } : null;
}

function nextOf(steps: Step[]): SetupReport['next'] {
  const s = steps.find((x) => x.status !== 'done' && x.status !== 'warning');
  return s ? { step: s.id, owner: s.owner, do: s.do } : null;
}

function exitCodeOf(steps: Step[]): 0 | 1 | 2 {
  const s = steps.find((x) => x.status !== 'done' && x.status !== 'warning');
  if (!s) return 0;
  return s.owner === 'human' && (s.status === 'waiting' || s.status === 'blocked') ? 2 : 1;
}

function describe(err: unknown): string {
  return err instanceof MoltedError ? err.message : 'unexpected error';
}

/**
 * The first step of a report when MOLTED_BASE_URL points somewhere else than the real Molted,
 * so that a test run is never read as a live one. Only the host and port are named: a base
 * URL can carry a password or a token, and those never reach a report.
 */
export function standInStep(env: Env): Step | null {
  const base = resolveBaseUrl(env);
  if (base === DEFAULT_BASE_URL) return null;
  let host = 'another server';
  try {
    host = new URL(base).host || host;
  } catch {
    // Not a URL at all. The client will say so. Here it is enough that it is not Molted.
  }
  return {
    id: 'molted_base_url', status: 'warning', owner: 'agent',
    why: `MOLTED_BASE_URL is set, so this run talks to ${host} and not to the real Molted. Nothing in this report is about a live install.`,
    do: 'For a real install, remove MOLTED_BASE_URL from .env and from the environment and run this again.',
  };
}

export interface SetupOptions {
  /** The developer's own address: the account email for sign-up. */
  email?: string;
  /** The developer's name for the Molted account. Defaults to the part of `email` before the @. */
  name?: string;
  /** Where the test alert goes. Defaults to `email`. */
  alertTo?: string;
  /** The config, when there is a valid one. With subscribers switched on, setup also creates what double opt-in needs. */
  config?: Config | null;
  /**
   * Why the config file did not load, when there is a file and it is not valid. Setup reports
   * it and does nothing that needs the config. No file at all is not an error: on a first run
   * the Molted account comes before the config.
   */
  configError?: string;
  env: Env;
  dataDir: string;
  wait?: boolean;
  waitTimeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

async function setupPass(opts: SetupOptions): Promise<{ report: SetupReport; exitCode: 0 | 1 | 2; client: MoltedClient | null }> {
  const steps: Step[] = [];
  const standIn = standInStep(opts.env);
  if (standIn) steps.push(standIn);
  const setCredentials = (s: Step) => { steps[steps.findIndex((x) => x.id === 'credentials')] = s; };
  const finish = (client: MoltedClient | null, done = false) => {
    // A config that does not load is always in the report, after whatever came before it. A
    // step that waits on the person stays first, so `next` still sends the agent to them.
    if (opts.configError && !steps.some((s) => s.id === 'config')) {
      steps.push({ id: 'config', status: 'error', owner: 'agent', why: `The config is not valid. ${opts.configError}.`, do: `Fix pinger.config.json and run setup again. \`${CLI_COMMAND} check --json\` shows the same error without asking Molted anything. A missing \${env:NAME} value belongs in .env.` });
    }
    const exitCode = done ? exitCodeOf(steps) : exitCodeOf(steps) || 1;
    // `ready` and the exit code say the same thing, always.
    return { report: { ready: exitCode === 0, steps, next: nextOf(steps) }, exitCode, client };
  };
  const baseUrl = resolveBaseUrl(opts.env);

  // 1. Credentials.
  let resolved = resolveApiKey(opts.env, opts.dataDir);
  if (resolved) {
    steps.push({ id: 'credentials', status: 'done', owner: 'agent', why: resolved.source === 'env' ? 'Using the key in MOLTED_API_KEY.' : 'Using the key stored in the data directory.' });
  } else if (!opts.email) {
    steps.push({ id: 'credentials', status: 'error', owner: 'agent', why: 'There is no Molted key yet and no address to sign up with.', do: "Run setup again with --email <the developer's own address>. Never invent an address." });
    return finish(null);
  } else {
    const anon = new MoltedClient({ baseUrl });
    let accountExists = false;
    try {
      const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      let cookie: string | null = null;
      // An earlier run may have created the account without getting as far as a key. Its
      // random password was kept for exactly this, so sign in and carry on.
      const pending = readPending(opts.dataDir);
      if (pending && pending.email.toLowerCase() === opts.email.toLowerCase()) {
        try {
          cookie = await anon.signIn(pending.email, pending.password);
          accountExists = true;
        } catch (err) {
          // Refused: that sign-up never created an account, or a person has taken it over since.
          if (!definiteRefusal(err)) throw err;
          clearPending(opts.dataDir);
        }
      }
      if (!cookie) {
        // The password is written down before the call: the account can exist on Molted even
        // when the answer never arrives. It is deleted as soon as the key is stored, and it
        // stops working when the person takes the account over and sets their own.
        const password = randomBytes(24).toString('base64url');
        writePending(opts.dataDir, { email: opts.email, password, createdAt: new Date().toISOString() });
        try {
          cookie = await anon.signUp({ name: accountNameFor(opts.email, opts.name ?? opts.env.MOLTED_USER_NAME), email: opts.email, password });
          accountExists = true;
        } catch (err) {
          if (definiteRefusal(err) || (err instanceof MoltedError && err.status === 429)) clearPending(opts.dataDir);
          throw err;
        }
      }
      let apiKey: string | null = null;
      for (let attempt = 1; apiKey === null; attempt++) {
        try {
          apiKey = await anon.createKey(cookie, 'molted-pinger');
        } catch (err) {
          if (attempt >= 3 || definiteRefusal(err)) throw err;
          await sleep(attempt * 1500);
        }
      }
      writeCredentials(opts.dataDir, { apiKey, baseUrl, email: opts.email, createdAt: new Date().toISOString() });
      clearPending(opts.dataDir);
      resolved = { apiKey, source: 'file' };
      steps.push({ id: 'credentials', status: 'done', owner: 'agent', why: 'Signed up with Molted and stored the key in the data directory (credentials.json, mode 0600).' });
    } catch (err) {
      if (err instanceof MoltedError && err.code === 'SIGNUPS_CLOSED') {
        const url = (err.body as { waitlistUrl?: unknown } | null)?.waitlistUrl;
        steps.push({ id: 'credentials', status: 'blocked', owner: 'human', why: 'Molted sign-ups are paused.', do: `Ask the developer to join the waitlist at ${typeof url === 'string' ? url : 'https://molted.email/signup'}. Run setup again once they have access.` });
      } else if (accountExists) {
        steps.push({ id: 'credentials', status: 'error', owner: 'agent', why: `The Molted account for this address exists, but creating its API key failed. ${describe(err)}`, do: 'Run setup again with the same address. It signs in to the account it created and tries the key again. The developer does not need to do anything yet.' });
      } else if (err instanceof MoltedError && err.status === 0 && readPending(opts.dataDir)) {
        steps.push({ id: 'credentials', status: 'error', owner: 'agent', why: `Molted could not be reached during sign-up, so it is unknown whether the account was created. ${describe(err)}`, do: 'Run setup again with the same address. It finds out and carries on from there.' });
      } else if (err instanceof MoltedError && err.status === 429) {
        steps.push({ id: 'credentials', status: 'error', owner: 'agent', why: `Molted is rate-limiting sign-ups from here. ${describe(err)}`, do: 'Wait a few minutes and run setup again. Nothing was created.' });
      } else {
        steps.push({ id: 'credentials', status: 'error', owner: 'agent', why: `Sign-up failed. ${describe(err)}`, do: 'If this address already has a Molted account, create an API key in the Molted app, set MOLTED_API_KEY and run setup again.' });
      }
      return finish(null);
    }
  }
  const client = new MoltedClient({ baseUrl, apiKey: resolved.apiKey });

  // 2. Can it send? If the plan blocks, activate Free when Molted offers it, else hand over to the person.
  let setup: SetupAnswer;
  try {
    setup = await client.getSetup();
  } catch (err) {
    if (err instanceof MoltedError && (err.status === 401 || err.status === 403)) {
      setCredentials({ id: 'credentials', status: 'error', owner: 'agent', why: `Molted rejected the key. ${describe(err)}`, do: 'Check MOLTED_API_KEY, or remove it to use the stored key.' });
    } else {
      steps.push({ id: 'plan', status: 'error', owner: 'agent', why: `Molted could not be asked. ${describe(err)}`, do: 'Run setup again in a minute.' });
    }
    return finish(client);
  }

  // A workspace this tool signed up is named after the person, so its mailbox would send as
  // them. Give the mailbox the tool's name once. Never touch a workspace that came with
  // MOLTED_API_KEY: its mailbox names are somebody's own. A failure here is not a setup
  // failure. It is tried again on the next run, unless Molted refused the name itself.
  if (resolved.source === 'file') {
    const stored = readCredentials(opts.dataDir);
    const mailboxId = mailboxFromSetup(setup);
    if (stored && !stored.senderNamed && mailboxId) {
      try {
        await client.renameMailbox(mailboxId, SENDER_NAME);
        writeCredentials(opts.dataDir, { ...stored, senderNamed: true });
      } catch (err) {
        const refused = err instanceof MoltedError && err.status >= 400 && err.status < 500 && err.status !== 429;
        if (refused) writeCredentials(opts.dataDir, { ...stored, senderNamed: true });
      }
    }
  }

  if (!setup.readyToSend && setup.steps.find((s) => s.id === 'plan')?.status === 'blocked') {
    try {
      const billing = await client.billingStatus();
      let activated = false;
      if (Array.isArray(billing.actions) && billing.actions.includes('activate_free')) {
        try {
          await client.activateFree();
          activated = true;
          setup = await client.getSetup();
        } catch (err) {
          if (!(err instanceof MoltedError && err.status === 403)) throw err;
        }
      }
      if (!activated) {
        const stored = readCredentials(opts.dataDir);
        const cached = stored?.claim && (!stored.claim.expiresAt || Date.parse(stored.claim.expiresAt) > Date.now()) ? stored.claim : null;
        const token = cached ? { kind: 'claim', url: cached.url } : await client.loginToken('/app/settings#plan');
        // A claim link means the sign-up address gets no mail. While the alerts would go to such
        // an address as well, the hand-over says so, and after it the test alert step does.
        const alertsTo = opts.alertTo ?? opts.email;
        const alertToReminder = alertsTo && reservedMailDomain(alertsTo) ? ' The sign-up address cannot receive mail, so also ask the developer which address the alerts should go to and set it as alertTo in pinger.config.json.' : '';
        if (token.kind === 'takeover') {
          steps.push({
            id: 'plan', status: 'waiting', owner: 'human',
            why: 'A new Molted workspace cannot send until a person owns it and a plan is active. The Free plan is enough.',
            do: `Tell the developer to open the email Molted sent to ${'sentTo' in token && token.sentTo ? token.sentTo : 'their address'} and set a password. The link works once, for 24 hours. Then run setup again and it activates the Free plan by itself.`,
          });
        } else if (token.kind === 'claim' && token.url) {
          if (stored && !cached) writeCredentials(opts.dataDir, { ...stored, claim: { url: token.url, expiresAt: ('expiresAt' in token ? token.expiresAt : null) ?? null } });
          steps.push({
            id: 'plan', status: 'waiting', owner: 'human',
            why: 'A new Molted workspace cannot send until a person owns it and a plan is active. The Free plan is enough.',
            do: `Give the developer this link to claim the workspace with their own email ${token.url} (valid 7 days). Then run setup again and it activates the Free plan by itself.${alertToReminder}`,
          });
        } else {
          steps.push({
            id: 'plan', status: 'waiting', owner: 'human',
            why: `A person owns this workspace but no plan is active${billing.activateFreeBlockedReason ? ` (${billing.activateFreeBlockedReason})` : ''}.`,
            do: `Ask the developer to sign in at ${token.url ?? 'https://molted.email/app/settings#plan'}, verify their email if asked and choose a plan. Then run setup again.`,
          });
        }
        return finish(client);
      }
    } catch (err) {
      steps.push({ id: 'plan', status: 'error', owner: 'agent', why: `Molted could not be asked. ${describe(err)}`, do: 'Run setup again in a minute.' });
      return finish(client);
    }
  }

  if (!setup.readyToSend) {
    const id = setup.next?.step ?? 'plan';
    const s = setup.steps.find((x) => x.id === id);
    steps.push({
      id, status: 'blocked', owner: setup.next?.owner === 'human' ? 'human' : 'agent',
      why: s?.why ?? 'Molted says this workspace is not ready to send.',
      do: setup.next?.do ?? s?.fix ?? 'Run doctor for details.',
    });
    return finish(client);
  }
  steps.push({ id: 'plan', status: 'done', owner: 'agent', why: 'Molted says this workspace is ready to send.' });

  // The config file is there and does not load. Everything below needs it: which address the
  // test alert goes to, and whether subscribers are on. Nothing is done on a guess.
  if (opts.configError) return finish(client);

  // 2b. The senders, and the subscribers of the public page when the owner switched them on.
  // The subscriber list is set up only when its sender can be used: a subscribe box whose
  // confirmation would come from another mailbox is worse than no box.
  const wantSubscribers = opts.config !== null && opts.config !== undefined && subscribersEnabled(opts.config);
  const store = wantSubscribers ? new Store(join(opts.dataDir, 'pinger.db')) : null;
  let mailboxId: string | null = null;
  try {
    const senders = await ensureSenders(client, { config: opts.config ?? null, store, signedUp: resolved.source === 'file' });
    steps.push(...senders.steps);
    mailboxId = senders.alert?.id ?? null;
    if (wantSubscribers && store && senders.subscriber) {
      steps.push(await ensureSubscriberSetup(client, opts.config!, store, Date.now(), { mailboxId: senders.subscriberStepMailboxId }));
    }
  } finally {
    store?.close();
  }

  // 3. One test alert. The dedupe key is derived from the address, so re-running setup never
  // sends a second one. A mailbox the config names gets a test alert of its own, once: a new
  // sender is a new path to the inbox.
  const to = opts.alertTo ?? opts.email;
  if (!to) {
    steps.push({ id: 'test_alert', status: 'todo', owner: 'agent', why: 'No address to send the test alert to.', do: 'Run setup again with --email, or run test-alert once pinger.config.json exists.' });
  } else if (!mailboxId) {
    // The alert sender step above says why. No test alert leaves from another mailbox.
  } else {
    try {
      const sender = opts.config?.mailbox ? `|${mailboxId}` : '';
      const key = `setup-${createHash('sha256').update(to.toLowerCase() + sender).digest('hex').slice(0, 12)}`;
      const answer = await sendTestAlert(client, to, mailboxId, key);
      // Molted takes a send to a reserved address like any other. Nobody reads it, and saying
      // "sent" alone would pass that off as a working alert path.
      const unread = unreadAddressText(to);
      const sent = (why: string): Step => (unread ? { id: 'test_alert', status: 'warning', owner: 'agent', why: `${why} ${unread}`, do: REAL_ALERT_TO } : { id: 'test_alert', status: 'done', owner: 'agent', why });
      if (answer.status === 'blocked' && answer.reason === 'duplicate') {
        steps.push(sent(`The test alert to ${to} was already sent by an earlier run.`));
      } else if (answer.status === 'blocked') {
        steps.push({ id: 'test_alert', status: 'todo', owner: 'agent', why: `Molted blocked the test alert (${answer.reason ?? 'no reason given'}).`, do: `Run \`${CLI_COMMAND} test-alert\` in ten minutes.` });
      } else {
        steps.push(sent(`Sent a test alert to ${to}${answer.status === 'pending_approval' ? ', and Molted holds it for approval in the app' : ''}.`));
      }
    } catch (err) {
      steps.push({ id: 'test_alert', status: 'error', owner: 'agent', why: `The test alert failed. ${describe(err)}`, do: 'Run setup again in a minute.' });
    }
  }
  return finish(client, true);
}

export async function runSetup(opts: SetupOptions): Promise<{ report: SetupReport; exitCode: 0 | 1 | 2 }> {
  let pass = await setupPass(opts);
  if (!opts.wait || pass.exitCode !== 2 || !pass.client) return { report: pass.report, exitCode: pass.exitCode };

  // --wait: poll with two cheap reads until the person is done. A full pass each time would
  // ask Molted for a new take-over email or claim link on every round.
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = Date.now() + (opts.waitTimeoutMs ?? 10 * 60_000);
  while (Date.now() < deadline) {
    await sleep(opts.pollMs ?? 10_000);
    try {
      const client = pass.client as MoltedClient;
      const [setup, billing] = await Promise.all([client.getSetup(), client.billingStatus()]);
      if (setup.readyToSend || (Array.isArray(billing.actions) && billing.actions.includes('activate_free'))) {
        pass = await setupPass(opts);
        if (pass.exitCode !== 2 || !pass.client) break;
      }
    } catch {
      // A failed poll is not an answer. Keep waiting until the deadline.
    }
  }
  return { report: pass.report, exitCode: pass.exitCode };
}

export interface DoctorOptions {
  env: Env;
  dataDir: string;
  configPath: string;
}

/** Read-only: asks Molted with GET only, runs each check once, reads the local database. */
export async function runDoctor(opts: DoctorOptions): Promise<{ report: DoctorReport; exitCode: 0 | 1 | 2 }> {
  const steps: Step[] = [];
  const standIn = standInStep(opts.env);
  if (standIn) steps.push(standIn);
  let moltedReady: boolean | null = null;

  const resolved = resolveApiKey(opts.env, opts.dataDir);
  if (!resolved) {
    steps.push({ id: 'credentials', status: 'error', owner: 'agent', why: 'No Molted key. MOLTED_API_KEY is not set and the data directory has no credentials.json.', do: `Run \`${SETUP_COMMAND}\`.` });
  } else {
    try {
      const setup = await new MoltedClient({ baseUrl: resolveBaseUrl(opts.env), apiKey: resolved.apiKey }).getSetup();
      moltedReady = setup.readyToSend;
      for (const s of setup.steps) {
        if (s.id === 'first_send') continue;
        const ok = s.status === 'done' || s.status === 'optional';
        steps.push({
          id: s.id, status: ok ? 'done' : 'blocked', owner: s.owner === 'human' ? 'human' : 'agent', why: s.why ?? '',
          ...(ok ? {} : { do: s.id === 'plan' ? `Run \`${SETUP_COMMAND}\` and follow what it says.` : s.fix ?? (setup.next?.step === s.id ? setup.next.do : 'See the Molted reference at https://molted.email/skill.md.') }),
        });
      }
      if (!steps.some((s) => s.id === 'credentials')) steps.splice(standIn ? 1 : 0, 0, { id: 'credentials', status: 'done', owner: 'agent', why: 'The key works.' });
    } catch (err) {
      const rejected = err instanceof MoltedError && (err.status === 401 || err.status === 403);
      steps.push({ id: 'credentials', status: 'error', owner: 'agent', why: rejected ? `Molted rejected the key. ${describe(err)}` : `Molted could not be asked. ${describe(err)}`, do: rejected ? 'Check MOLTED_API_KEY, or run setup again.' : 'Try again in a minute.' });
    }
  }

  let config: Config | null = null;
  try {
    config = loadConfig(opts.configPath, opts.env);
    const valid = `The config is valid. It has ${config.checks.length} check${config.checks.length === 1 ? '' : 's'} and alerts go to ${config.alertTo}.`;
    const unread = unreadAddressText(config.alertTo);
    steps.push(unread ? { id: 'config', status: 'warning', owner: 'agent', why: `${valid} ${unread}`, do: REAL_ALERT_TO } : { id: 'config', status: 'done', owner: 'agent', why: valid });
    const page = configWarnings(config).find((w) => w.field === 'public.pageUrl');
    if (page) steps.push({ id: 'page_url', status: 'warning', owner: 'agent', why: page.message, do: page.do });
  } catch (err) {
    steps.push({ id: 'config', status: 'error', owner: 'agent', why: err instanceof ConfigError ? `The config is not valid. ${err.message}.` : 'The config could not be read.', do: 'Fix pinger.config.json. A missing ${env:NAME} value belongs in .env.' });
  }

  if (config) {
    const results = await Promise.all(config.checks.map(async (c) => ({ c, r: await runCheck(c) })));
    const failing = results.filter((x) => x.r.result === 'fail');
    steps.push(failing.length === 0
      ? { id: 'checks', status: 'done', owner: 'agent', why: `Every check answered as expected (${results.map((x) => `${x.c.id} ${x.r.latencyMs} ms`).join(', ')}).` }
      : { id: 'checks', status: 'warning', owner: 'agent', why: `${failing.length} of ${results.length} checks failed just now (${failing.map((x) => `${x.c.id}, ${x.r.reason}`).join('; ')}).`, do: 'If the endpoint is really down, this is the monitor working. Otherwise fix the url, headers or expect of that check.' });
  }

  let alerting: DoctorReport['alerting'] = null;
  let subscribers: SubscriberReport | null | undefined;
  let sendersChecked = false;
  const wantSubscribers = config !== null && subscribersEnabled(config);
  const doctorClient = resolved ? new MoltedClient({ baseUrl: resolveBaseUrl(opts.env), apiKey: resolved.apiKey }) : null;
  const dbPath = join(opts.dataDir, 'pinger.db');
  if (!existsSync(dbPath)) {
    steps.push({ id: 'daemon', status: 'todo', owner: 'agent', why: 'The monitor has never run here. There is no database in the data directory.', do: 'Start it with `npm start` or `docker compose up -d`.' });
  } else {
    const store = new Store(dbPath);
    try {
      const beat = store.getMeta<{ at: number; stopped?: boolean }>(HEARTBEAT_KEY);
      const stopped = beat !== null && beat.stopped === true;
      const fresh = beat !== null && !stopped && Date.now() - beat.at < HEARTBEAT_FRESH_MS;
      steps.push(fresh
        ? { id: 'daemon', status: 'done', owner: 'agent', why: 'The monitor is running.' }
        : { id: 'daemon', status: 'todo', owner: 'agent', why: stopped ? `The monitor is not running. It was stopped at ${new Date(beat.at).toISOString()}.` : beat ? `The monitor is not running. Its last sign of life was at ${new Date(beat.at).toISOString()}.` : 'The monitor is not running.', do: 'Start it with `npm start` or `docker compose up -d`.' });
      if (config) {
        alerting = alertingHealth(store, config, Date.now());
        const trouble = alerting.outboxDepth > 0 || alerting.lastError !== null || alerting.capReached;
        steps.push(trouble
          ? { id: 'outbox', status: 'warning', owner: 'agent', why: [`${alerting.outboxDepth} emails are waiting in the outbox.`, alerting.lastError ? `Last send problem at ${alerting.lastError.at}. ${alerting.lastError.message}.` : '', alerting.capReached ? 'The daily email limit is reached, so alerts are paused until midnight UTC.' : ''].filter(Boolean).join(' '), do: 'Waiting emails are retried on their own. A problem that stays needs a look at the Molted steps above.' }
          : { id: 'outbox', status: 'done', owner: 'agent', why: `Nothing is waiting in the outbox. ${alerting.sentToday} of ${alerting.maxEmailsPerDay} emails sent today.` });
      }
      if (config) {
        const senders = await checkSenders(doctorClient, config, store, { signedUp: resolved?.source === 'file' });
        steps.push(...senders.steps);
        sendersChecked = true;
        if (wantSubscribers) {
          const checked = await checkSubscriberSetup(doctorClient, config, store, Date.now(), senders.subscriberStepMailboxId === undefined ? undefined : { mailboxId: senders.subscriberStepMailboxId });
          steps.push(...checked.steps);
          subscribers = checked.report;
        }
      }
    } finally {
      store.close();
    }
  }
  if (config && !sendersChecked) {
    const senders = await checkSenders(doctorClient, config, null, { signedUp: resolved?.source === 'file' });
    steps.push(...senders.steps);
  }
  if (config && wantSubscribers && subscribers === undefined) {
    const checked = await checkSubscriberSetup(doctorClient, config, null, Date.now());
    steps.push(...checked.steps);
    subscribers = checked.report;
  }
  if (!steps.some((s) => s.id === 'outbox')) steps.push({ id: 'outbox', status: 'done', owner: 'agent', why: 'No outbox yet. Nothing has been queued.' });

  const exitCode = exitCodeOf(steps);
  return {
    report: {
      // The whole install, not Molted alone: true exactly when doctor exits 0.
      ready: exitCode === 0,
      steps,
      next: nextOf(steps),
      molted: { readyToSend: moltedReady },
      alerting,
      ...(subscribers !== undefined ? { subscribers } : {}),
      // Doctor never claims more than it looked at.
      notChecked: [
        ...(wantSubscribers ? ['whether a confirmation email reaches an inbox and its button works (subscribe with an address of your own and look)'] : []),
        ...(config?.mailbox ? ['whether a reply to an alert reaches the mailbox the config names (a mailbox on your own domain gets replies only when the incoming mail of that domain goes to Molted, so reply to the test alert and look for the reply in that mailbox in the Molted app)'] : []),'whether an alert email reaches the inbox (run test-alert and look)', 'the Cloudflare Tunnel, if you use one (open the public hostname yourself)'],
    },
    exitCode,
  };
}
