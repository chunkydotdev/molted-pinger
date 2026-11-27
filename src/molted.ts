// The Molted HTTP client. Everything goes to one base URL (the mailbox host),
// as the Molted CLI does. See docs/molted-api-notes.md for each fact used here.
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';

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
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

interface RawResponse {
  status: number;
  text: string;
  setCookie: string[];
}

/**
 * One request with node:http(s), not fetch. Node's fetch always adds
 * `sec-fetch-mode: cors`, and Molted's auth routes treat any Sec-Fetch header
 * as a browser and answer 403 INVALID_ORIGIN (seen live on sign-up,
 * 2026-11-27). The Molted CLI uses node:https for the same reason it works.
 * Sends only the headers given. Never follows a redirect.
 */
function rawRequest(target: string, method: string, headers: Record<string, string>, body: string | undefined): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const url = new URL(target);
    const lib = url.protocol === 'https:' ? https : http;
    const payload = body === undefined ? null : Buffer.from(body, 'utf8');
    const all = payload ? { ...headers, 'Content-Length': String(payload.length) } : headers;
    const req = lib.request(url, { method, headers: all, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_RESPONSE_BYTES) {
          req.destroy(new Error('response too large'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8'), setCookie: res.headers['set-cookie'] ?? [] });
      });
      res.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    const timer = setTimeout(() => req.destroy(new Error('timeout')), REQUEST_TIMEOUT_MS);
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    if (payload) req.write(payload);
    req.end();
  });
}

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
  agentGuidance: { injectionRisk: string | null; recommendedIsolation?: boolean; flags: string[] };
}
export interface ThreadAnswer {
  thread: ThreadItem;
  envelopedMessages: EnvelopedMessage[];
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
    let res: RawResponse;
    try {
      res = await rawRequest(this.baseUrl + path, method, headers, opts.body === undefined ? undefined : JSON.stringify(opts.body));
    } catch (err) {
      const timedOut = err instanceof Error && err.message === 'timeout';
      throw new MoltedError(`Molted could not be reached (${timedOut ? 'timeout' : 'network error'})`, 0, null, null);
    }
    let data: unknown = null;
    try {
      data = res.text ? JSON.parse(res.text) : null;
    } catch {
      data = null;
    }
    // A redirect is never followed, so it is an error like any other non-2xx answer.
    if (res.status < 200 || res.status > 299) {
      const code = errorCode(data);
      const detail = [code, errorMessage(data)].filter(Boolean).join(', ');
      throw new MoltedError(`Molted answered ${res.status} on ${method} ${path.split('?')[0]}${detail ? ` (${detail})` : ''}`, res.status, code, data);
    }
    return { data, setCookie: res.setCookie };
  }

  /** Returns the session cookie to send with createKey. The password is the caller's to forget. */
  async signUp(input: { name: string; email: string; password: string }): Promise<string> {
    const { setCookie } = await this.call('POST', '/api/auth/sign-up/email', { body: input, auth: false });
    const cookie = setCookie.map((c) => c.split(';')[0]!.trim()).filter(Boolean).join('; ');
    if (!cookie) throw new MoltedError('Molted returned no session cookie from sign-up', 0, null, null);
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

  async billingStatus(): Promise<BillingStatus> {
    return (await this.call('GET', '/v1/billing/status')).data as BillingStatus;
  }

  async activateFree(): Promise<{ plan: string }> {
    return (await this.call('POST', '/v1/billing/activate-free', { body: {} })).data as { plan: string };
  }

  async loginToken(next: string): Promise<LoginToken> {
    return (await this.call('POST', '/v1/agent/login-token', { body: { next } })).data as LoginToken;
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
}

/** The first active mailbox the key may send from, from the setup answer. */
export function mailboxFromSetup(setup: SetupAnswer): string | null {
  const cred = setup.steps.find((s) => s.id === 'credentials');
  const boxes = cred?.details?.mailboxes;
  if (!Array.isArray(boxes)) return null;
  const active = boxes.find((b) => b && typeof b === 'object' && (b as { status?: unknown }).status === 'active' && typeof (b as { id?: unknown }).id === 'string');
  return active ? ((active as { id: string }).id) : null;
}
