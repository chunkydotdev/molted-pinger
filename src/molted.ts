// The Molted HTTP client. Everything goes to one base URL (the mailbox host),
// as the Molted CLI does. See docs/molted-api-notes.md for each fact used here.
import { readFileSync } from 'node:fs';

export const DEFAULT_BASE_URL = 'https://mailbox.molted.email';
export const VERSION: string = (() => {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
  } catch {
    return '0.0.0';
  }
})();
const CLIENT_ID = `molted-pinger/${VERSION}`;
const REQUEST_TIMEOUT_MS = 20_000;

export class MoltedError extends Error {
  /** 0 for a network failure. */
  status: number;
  code: string | null;
  body: unknown;

  constructor(message: string, status: number, code: string | null, body: unknown) {
    super(message);
    this.name = 'MoltedError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export interface SetupStep {
  id: string;
  status: string;
  owner: string;
  why?: string;
  fix?: string;
  details?: Record<string, unknown>;
}
export interface SetupAnswer {
  readyToSend: boolean;
  next: { step: string; owner: string; do: string } | null;
  steps: SetupStep[];
}
export interface BillingStatus {
  plan: string;
  sendBlocked?: boolean;
  actions?: string[];
  activateFreeBlockedReason?: string | null;
}
export interface LoginToken {
  kind: 'takeover' | 'claim' | 'portal' | string;
  url: string | null;
  sentTo?: string;
  expiresAt?: string | null;
  alreadySent?: boolean;
}
export interface SendBody {
  recipientEmail: string;
  templateId: string;
  dedupeKey: string;
  payload: { subject: string; text: string; html: string };
  mailboxId?: string;
  threadId?: string;
  sendReason?: string;
  headers?: Record<string, string>;
}
export interface SendAnswer {
  requestId: string | null;
  status: string;
  reason?: string;
  duplicate?: boolean;
}
export interface ThreadItem {
  id: string;
  mailboxId: string | null;
  contactEmail: string;
  subject: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}
export interface EnvelopedMessage {
  metadata: { id: string; direction: string; fromEmail: string | null; messageIdHeader: string | null; createdAt: string };
  untrustedContent: { bodyText: string | null };
  agentGuidance: { injectionRisk: string | null; recommendedIsolation?: boolean; flags: string[]; emailAuth?: { spf?: string; dkim?: string; dmarc?: string } | null };
}
export interface ThreadAnswer {
  thread: ThreadItem;
  envelopedMessages: EnvelopedMessage[];
}

/** One send window of the budget read. `null` for both means the window has no limit. */
export interface BudgetWindow {
  limit: number | null;
  remaining: number | null;
}
/** What the workspace may still send, as Molted counts it. */
export interface SendBudget {
  hourly: BudgetWindow;
  daily: BudgetWindow;
  monthly: BudgetWindow;
}

/**
 * One window of the budget read, or null when it is not one. Strict on purpose: a number that
 * is not there must never be read as "no limit". Only an explicit `null` for the limit and for
 * what remains means that.
 */
function toBudgetWindow(v: unknown): BudgetWindow | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const d = v as Record<string, unknown>;
  const count = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0;
  if (d.remaining === null && d.limit === null) return { limit: null, remaining: null };
  if (!count(d.remaining)) return null;
  return { limit: count(d.limit) ? Math.floor(d.limit) : null, remaining: Math.floor(d.remaining) };
}

/** A Molted list, as far as the pinger reads it. */
export interface ListInfo {
  id: string;
  name: string;
  doubleOptIn: boolean;
  status: string;
  subscriberCount: number;
}
export interface ListStats {
  subscriberCount: number;
  pendingCount: number;
  unsubscribedCount: number;
}
export interface TemplateInfo {
  id: string;
  slug: string;
  type: string;
  /** `active` once a version is published. */
  status: string;
  currentVersionId: string | null;
  subjectTemplate: string | null;
  htmlTemplate: string | null;
  textTemplate: string | null;
}
export interface TemplateContent {
  subjectTemplate: string;
  htmlTemplate: string;
  textTemplate: string;
  variables: Array<{ name: string; type: string; required: boolean; description?: string }>;
}
export interface JourneyInfo {
  id: string;
  name: string;
  status: string;
  triggerEvent: string;
  triggerConditions: Record<string, unknown>;
  /** `mailboxId` is the mailbox a send step names. Null means it names none and sends from the workspace default. */
  steps: Array<{ id: string; order: number; type: string; templateId: string | null; mailboxId: string | null }>;
}

/** A mailbox of the workspace, as far as the pinger reads it. */
export interface MailboxInfo {
  id: string;
  address: string;
  /** What a recipient sees beside the address. */
  displayName: string | null;
  /** `active` can send. `provisioning` waits for its domain. `paused` was stopped by a person or by Molted. */
  status: string;
  /** True on the one mailbox a send without a mailbox goes out from right now. */
  isDefault: boolean;
  /** On Molted's shared domain, where sender names are screened. */
  isSharedDomain: boolean;
  /** Empty when the answer carried none. */
  createdAt: string;
  /**
   * True when this came from the setup answer and not from the mailbox list: only the id,
   * the address and the status are known then. Its domain and its sender name are not.
   */
  partial?: boolean;
}
export interface DomainInfo {
  id: string;
  domain: string;
  status: string;
}

function toMailbox(v: unknown): MailboxInfo | null {
  const d = obj(v);
  if (typeof d.id !== 'string' || !d.id || typeof d.address !== 'string' || !d.address) return null;
  return { id: d.id, address: d.address, displayName: strOrNull(d.displayName), status: str(d.status), isDefault: d.isDefault === true, isSharedDomain: d.isSharedDomain === true, createdAt: str(d.createdAt) };
}

function str(v: unknown): string { return typeof v === 'string' ? v : ''; }
function strOrNull(v: unknown): string | null { return typeof v === 'string' ? v : null; }
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
function obj(v: unknown): Record<string, unknown> { return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}; }

function toList(v: unknown): ListInfo | null {
  const d = obj(v);
  if (typeof d.id !== 'string' || !d.id) return null;
  return { id: d.id, name: str(d.name), doubleOptIn: d.doubleOptIn === true, status: str(d.status), subscriberCount: num(d.subscriberCount) };
}

export function resolveBaseUrl(env: Record<string, string | undefined>): string {
  return (env.MOLTED_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

function errorCode(body: unknown): string | null {
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    for (const k of ['code', 'error']) if (typeof b[k] === 'string') return b[k] as string;
  }
  return null;
}

function errorMessage(body: unknown): string {
  if (body && typeof body === 'object') {
    const m = (body as Record<string, unknown>).message;
    if (typeof m === 'string') return m.slice(0, 300);
    if (Array.isArray(m)) return m.join(', ').slice(0, 300);
  }
  return '';
}

export class MoltedClient {
  private baseUrl: string;
  private apiKey: string | null;

  constructor(opts: { baseUrl: string; apiKey?: string | null }) {
    const url = new URL(opts.baseUrl);
    // A test run must never reach a real Molted host, whatever the environment says.
    if (process.env.NODE_TEST_CONTEXT && !isLoopbackHost(url.hostname)) {
      throw new Error('under node:test the Molted base URL must be a loopback address');
    }
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.apiKey = opts.apiKey ?? null;
  }

  private async call(method: string, path: string, opts: { body?: unknown; cookie?: string; auth?: boolean } = {}): Promise<{ data: unknown; setCookie: string[] }> {
    const headers: Record<string, string> = { Accept: 'application/json', 'X-Molted-Client': CLIENT_ID };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.auth !== false && this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    if (opts.cookie) headers.Cookie = opts.cookie;
    let res: Response;
    try {
      res = await fetch(this.baseUrl + path, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: 'error',
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : 'Error';
      throw new MoltedError(`Molted could not be reached (${name === 'TimeoutError' ? 'timeout' : 'network error'})`, 0, null, null);
    }
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const code = errorCode(data);
      const detail = [code, errorMessage(data)].filter(Boolean).join(', ');
      throw new MoltedError(`Molted answered ${res.status} on ${method} ${path.split('?')[0]}${detail ? ` (${detail})` : ''}`, res.status, code, data);
    }
    return { data, setCookie: res.headers.getSetCookie() };
  }

  /** Returns the session cookie to send with createKey. The password is the caller's to forget. */
  async signUp(input: { name: string; email: string; password: string }): Promise<string> {
    const { setCookie } = await this.call('POST', '/api/auth/sign-up/email', { body: input, auth: false });
    const cookie = setCookie.map((c) => c.split(';')[0]!.trim()).filter(Boolean).join('; ');
    if (!cookie) throw new MoltedError('Molted returned no session cookie from sign-up', 0, null, null);
    return cookie;
  }

  /** Password sign-in for an account this tool created. Returns the session cookie for createKey. */
  async signIn(email: string, password: string): Promise<string> {
    const { setCookie } = await this.call('POST', '/api/auth/sign-in/email', { body: { email, password }, auth: false });
    const cookie = setCookie.map((c) => c.split(';')[0]!.trim()).filter(Boolean).join('; ');
    if (!cookie) throw new MoltedError('Molted returned no session cookie from sign-in', 0, null, null);
    return cookie;
  }

  async createKey(cookie: string, label: string): Promise<string> {
    const { data } = await this.call('POST', '/v1/me/keys', { body: { label }, cookie, auth: false });
    const rawKey = (data as { rawKey?: unknown } | null)?.rawKey;
    if (typeof rawKey !== 'string' || !rawKey) throw new MoltedError('Molted returned no key', 0, null, null);
    return rawKey;
  }

  async getSetup(): Promise<SetupAnswer> {
    const { data } = await this.call('GET', '/v1/agent/setup');
    const d = (data ?? {}) as Partial<SetupAnswer>;
    return { readyToSend: d.readyToSend === true, next: d.next ?? null, steps: Array.isArray(d.steps) ? d.steps : [] };
  }

  /** Sets the display name recipients see as the sender. An agent key may do this (skill.md, mailbox rules). */
  async renameMailbox(id: string, displayName: string): Promise<void> {
    await this.call('PATCH', `/v1/agent/mailboxes/${encodeURIComponent(id)}`, { body: { displayName } });
  }

  /**
   * Every mailbox the key can see, in the order Molted lists them. Throws when Molted cannot
   * be asked or answers with anything but a list, so "could not look" is never an empty list.
   */
  async listMailboxes(): Promise<MailboxInfo[]> {
    const { data } = await this.call('GET', '/v1/agent/mailboxes');
    if (!Array.isArray(data)) throw new MoltedError('Molted returned no mailbox list', 0, 'bad_mailboxes', null);
    return data.map(toMailbox).filter((m): m is MailboxInfo => m !== null);
  }

  /**
   * Create a mailbox. `displayNameWarning` is Molted's own sentence when it did not take the
   * sender name and gave the mailbox another one. The mailbox exists either way.
   */
  async createMailbox(address: string, displayName: string): Promise<MailboxInfo & { displayNameWarning: string | null }> {
    const { data } = await this.call('POST', '/v1/agent/mailboxes', { body: { address, displayName } });
    const made = toMailbox(data);
    if (!made) throw new MoltedError('Molted returned no mailbox', 0, null, null);
    return { ...made, displayNameWarning: strOrNull(obj(data).displayNameWarning) };
  }

  /** The custom domains of the workspace. Throws when they cannot be read. */
  async listDomains(): Promise<DomainInfo[]> {
    const { data } = await this.call('GET', '/v1/agent/domains');
    if (!Array.isArray(data)) throw new MoltedError('Molted returned no domain list', 0, 'bad_domains', null);
    return data.map((r) => obj(r)).filter((r) => typeof r.domain === 'string' && r.domain).map((r) => ({ id: str(r.id), domain: (r.domain as string).toLowerCase(), status: str(r.status) }));
  }

  async billingStatus(): Promise<BillingStatus> {
    return (await this.call('GET', '/v1/billing/status')).data as BillingStatus;
  }

  async activateFree(): Promise<{ plan: string }> {
    return (await this.call('POST', '/v1/billing/activate-free', { body: {} })).data as { plan: string };
  }

  async loginToken(next: string): Promise<LoginToken> {
    return (await this.call('POST', '/v1/agent/login-token', { body: { next } })).data as LoginToken;
  }

  /**
   * What the workspace may still send this hour, today and this month. Throws when Molted
   * cannot be asked or answers with anything but three well formed windows, so a caller can
   * never mistake "could not look" for "plenty left".
   */
  async getBudget(): Promise<SendBudget> {
    const d = obj((await this.call('GET', '/v1/agent/budget')).data);
    const hourly = toBudgetWindow(d.hourly);
    const daily = toBudgetWindow(d.daily);
    const monthly = toBudgetWindow(d.monthly);
    if (!hourly || !daily || !monthly) throw new MoltedError('Molted returned no send budget', 0, 'bad_budget', null);
    return { hourly, daily, monthly };
  }

  async requestSend(body: SendBody): Promise<SendAnswer> {
    const { data } = await this.call('POST', '/v1/agent/request-send', { body });
    const d = (data ?? {}) as Record<string, unknown>;
    return {
      requestId: typeof d.requestId === 'string' ? d.requestId : null,
      status: typeof d.status === 'string' ? d.status : 'unknown',
      ...(typeof d.reason === 'string' ? { reason: d.reason } : {}),
      ...(d.duplicate === true ? { duplicate: true } : {}),
    };
  }

  async listThreads(q: { mailboxId: string; contactEmail: string; limit?: number }): Promise<ThreadItem[]> {
    const params = new URLSearchParams({ mailboxId: q.mailboxId, contactEmail: q.contactEmail, limit: String(q.limit ?? 50) });
    const { data } = await this.call('GET', `/v1/agent/threads?${params}`);
    const items = (data as { items?: unknown } | null)?.items;
    return Array.isArray(items) ? (items as ThreadItem[]) : [];
  }

  async getThread(id: string): Promise<ThreadAnswer> {
    const { data } = await this.call('GET', `/v1/agent/threads/${encodeURIComponent(id)}`);
    const d = (data ?? {}) as Partial<ThreadAnswer>;
    return { thread: d.thread as ThreadItem, envelopedMessages: Array.isArray(d.envelopedMessages) ? d.envelopedMessages : [] };
  }

  // ---- lists, templates and journeys (the subscriber slice) ---------------------
  // See docs/molted-lists-notes.md for each fact used here.

  /** A read that answers null for "there is no such thing" (404) and throws for everything else. */
  private async read(path: string): Promise<unknown> {
    try {
      return (await this.call('GET', path)).data;
    } catch (err) {
      if (err instanceof MoltedError && err.status === 404) return null;
      throw err;
    }
  }

  async createList(input: { name: string; description: string }): Promise<ListInfo> {
    const { data } = await this.call('POST', '/v1/agent/lists', { body: { ...input, type: 'announcement', doubleOptIn: true } });
    const list = toList(data);
    if (!list) throw new MoltedError('Molted returned no list', 0, null, null);
    return list;
  }

  async getList(id: string): Promise<ListInfo | null> {
    return toList(await this.read(`/v1/agent/lists/${encodeURIComponent(id)}`));
  }

  /** Lists that are not archived. */
  async listLists(): Promise<ListInfo[]> {
    const { data } = await this.call('GET', '/v1/agent/lists?limit=200');
    return Array.isArray(data) ? data.map(toList).filter((l): l is ListInfo => l !== null) : [];
  }

  async listStats(id: string): Promise<ListStats> {
    const d = obj((await this.call('GET', `/v1/agent/lists/${encodeURIComponent(id)}/stats`)).data);
    return { subscriberCount: num(d.subscriberCount), pendingCount: num(d.pendingCount), unsubscribedCount: num(d.unsubscribedCount) };
  }

  /** One page of a list's subscribers, every status, newest first. */
  async listSubscribers(id: string, limit: number, offset: number): Promise<Array<{ email: string; status: string }>> {
    const { data } = await this.call('GET', `/v1/agent/lists/${encodeURIComponent(id)}/subscribers?limit=${limit}&offset=${offset}`);
    if (!Array.isArray(data)) throw new MoltedError('Molted returned no subscriber list', 0, null, null);
    return data.map((r) => ({ email: str(obj(r).email), status: str(obj(r).status) }));
  }

  /** The list's own subscribe route. Never the capture route. Returns the status of the subscription. */
  async subscribe(listId: string, email: string): Promise<string> {
    const { data } = await this.call('POST', `/v1/agent/lists/${encodeURIComponent(listId)}/subscribers`, { body: { email, source: 'form' } });
    return str(obj(data).status) || 'unknown';
  }

  async unsubscribe(listId: string, email: string): Promise<void> {
    await this.call('POST', `/v1/agent/lists/${encodeURIComponent(listId)}/unsubscribe`, { body: { email } });
  }

  async getTemplate(idOrSlug: string): Promise<TemplateInfo | null> {
    const d = obj(await this.read(`/v1/templates/${encodeURIComponent(idOrSlug)}`));
    if (typeof d.id !== 'string' || !d.id) return null;
    return {
      id: d.id, slug: str(d.slug), type: str(d.type), status: str(d.status), currentVersionId: strOrNull(d.currentVersionId),
      subjectTemplate: strOrNull(d.subjectTemplate), htmlTemplate: strOrNull(d.htmlTemplate), textTemplate: strOrNull(d.textTemplate),
    };
  }

  /** A transactional template with its first version, published in the same call. Returns its id. */
  async createTemplate(input: { slug: string; name: string; content: TemplateContent }): Promise<{ id: string; published: boolean }> {
    const { data } = await this.call('POST', '/v1/templates', { body: { ...input, type: 'transactional', approvalRequired: false, autoPublish: true } });
    const d = obj(data);
    const id = obj(d.template).id;
    if (typeof id !== 'string' || !id) throw new MoltedError('Molted returned no template', 0, null, null);
    return { id, published: obj(d.publishResult).status === 'published' };
  }

  async addTemplateVersion(id: string, content: TemplateContent): Promise<void> {
    await this.call('POST', `/v1/templates/${encodeURIComponent(id)}/versions`, { body: content });
  }

  /** True when the newest version is live now. False when Molted holds it for a person's approval. */
  async publishTemplate(id: string): Promise<boolean> {
    const { data } = await this.call('POST', `/v1/templates/${encodeURIComponent(id)}/publish`, { body: {} });
    return obj(data).status === 'published';
  }

  async createJourney(input: { name: string; triggerEvent: string; triggerConditions: Record<string, string> }): Promise<string> {
    const { data } = await this.call('POST', '/v1/journeys', { body: input });
    const id = obj(data).id;
    if (typeof id !== 'string' || !id) throw new MoltedError('Molted returned no journey', 0, null, null);
    return id;
  }

  /** A journey with its steps. Null when there is none: a 404 and an answer without a journey in it both count. */
  async getJourney(id: string): Promise<JourneyInfo | null> {
    const d = obj(await this.read(`/v1/journeys/${encodeURIComponent(id)}`));
    if (typeof d.id !== 'string' || !d.id) return null;
    const steps = Array.isArray(d.steps) ? d.steps.map((raw) => {
      const st = obj(raw);
      return { id: str(st.id), order: num(st.step_order), type: str(st.step_type), templateId: strOrNull(obj(st.config).templateId), mailboxId: strOrNull(obj(st.config).mailboxId) || null };
    }) : [];
    return { id: d.id, name: str(d.name), status: str(d.status), triggerEvent: str(d.trigger_event), triggerConditions: obj(d.trigger_conditions), steps };
  }

  /** Every journey of the workspace, without steps or conditions. */
  async listJourneys(): Promise<Array<{ id: string; name: string; status: string; triggerEvent: string }>> {
    const { data } = await this.call('GET', '/v1/journeys');
    if (!Array.isArray(data)) return [];
    return data.map((r) => obj(r)).filter((r) => typeof r.id === 'string').map((r) => ({ id: r.id as string, name: str(r.name), status: str(r.status), triggerEvent: str(r.trigger_event) }));
  }

  /** `mailboxId` null leaves the mailbox out: the step then sends from the workspace default. */
  async addJourneySendStep(id: string, templateId: string, dedupeKeyPrefix: string, mailboxId: string | null = null): Promise<void> {
    await this.call('POST', `/v1/journeys/${encodeURIComponent(id)}/steps`, { body: { stepOrder: 1, stepType: 'send', config: { templateId, dedupeKeyPrefix, payload: {}, ...(mailboxId ? { mailboxId } : {}) } } });
  }

  /** Replace the config of a send step. Molted stores what it is given, whole, and refuses while the journey is active. */
  async setJourneySendStep(id: string, stepId: string, templateId: string, dedupeKeyPrefix: string, mailboxId: string | null): Promise<void> {
    await this.call('PATCH', `/v1/journeys/${encodeURIComponent(id)}/steps/${encodeURIComponent(stepId)}`, { body: { config: { templateId, dedupeKeyPrefix, payload: {}, ...(mailboxId ? { mailboxId } : {}) } } });
  }

  async setJourneyStatus(id: string, status: 'active' | 'paused'): Promise<void> {
    await this.call('PATCH', `/v1/journeys/${encodeURIComponent(id)}`, { body: { status } });
  }
}

/**
 * The key's mailboxes as the setup answer lists them, oldest first. It carries no default
 * mark, no sender name and no dates. Used only when the key may not read the mailbox list.
 */
export function mailboxesFromSetup(setup: SetupAnswer): MailboxInfo[] {
  const boxes = setup.steps.find((s) => s.id === 'credentials')?.details?.mailboxes;
  if (!Array.isArray(boxes)) return [];
  return boxes.map((b) => toMailbox(b)).filter((m): m is MailboxInfo => m !== null).map((m) => ({ ...m, partial: true }));
}

/** The first active mailbox the key may send from, from the setup answer. Only the one-time rename after a sign-up uses this. */
export function mailboxFromSetup(setup: SetupAnswer): string | null {
  const cred = setup.steps.find((s) => s.id === 'credentials');
  const boxes = cred?.details?.mailboxes;
  if (!Array.isArray(boxes)) return null;
  const active = boxes.find((b) => b && typeof b === 'object' && (b as { status?: unknown }).status === 'active' && typeof (b as { id?: unknown }).id === 'string');
  return active ? ((active as { id: string }).id) : null;
}
