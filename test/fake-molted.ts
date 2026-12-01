// An in-process fake of the Molted routes the pinger uses. Each behaviour here
// was read from the Molted source or reference on 2026-11-27 and is listed in
// docs/molted-api-notes.md. When Molted changes, change the notes and this
// file together. It is not a convenient guess: for example a blocked send
// uses up its dedupeKey, exactly as the real send path does.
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
  threadId: string | null;
  status: 'queued' | 'blocked';
  reason?: string;
  at: number;
  payload: Record<string, unknown>;
  headers?: Record<string, string>;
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
  /** Thread projection failed (non-fatal in Molted): the send is queued, no thread appears. */
  skipProjection = false;
  cooldownMinutes = 10;
  now: () => number = () => Date.now();

  // ---- state --------------------------------------------------------------
  accountEmail: string | null = null;
  /** The sign-up name. Molted uses it for the account, the workspace, and the first mailbox's sender name. */
  accountName: string | null = null;
  mailboxDisplayName: string | null = null;
  /** The next rename of the mailbox answers 503. */
  renameFails = false;
  /** The next N key creations answer 503. */
  keyCreateFails = 0;
  /** The sign-up creates the account but the answer is lost (the connection drops). */
  dropSignUpAnswer = false;
  password: string | null = null;
  sessionCookie: string | null = null;
  keys = new Set<string>();
  mailboxId = randomUUID();
  mailboxAddress = 'pinger@agent.molted.email';
  tenantId = 'tenant-pinger-a1b2c3d4';
  takeoverSentAt: number | null = null;
  takeoverEmails = 0;
  claimLinks = 0;
  sends: FakeSend[] = [];
  threads = new Map<string, FakeThread>();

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
      toEmail: this.mailboxAddress,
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
    });
    this.addInbound(t.id, { from: m.from, text: m.text, flags: ['possible_spoofed_reply'] });
    return t;
  }

  private newThread(contactEmail: string, subject: string | null, metadata: Record<string, unknown> = {}): FakeThread {
    const at = new Date(this.now()).toISOString();
    const t: FakeThread = {
      id: randomUUID(),
      mailboxId: this.mailboxId,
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

    if (method === 'GET' && path === '/v1/agent/setup') return this.json(res, 200, this.setup());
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
    const mb = /^\/v1\/agent\/mailboxes\/([^/]+)$/.exec(path);
    if (method === 'PATCH' && mb) {
      if (mb[1] !== this.mailboxId) return this.json(res, 404, { error: 'not_found' });
      if (this.renameFails) {
        this.renameFails = false;
        return this.json(res, 503, { error: 'service_unavailable' });
      }
      // On the shared domain an update with a screened display name is refused (skill.md, mailbox rules).
      const name = typeof body.displayName === 'string' ? body.displayName : null;
      if (name === null || name.length > 100 || /support|billing|admin|alert|team|@/i.test(name)) {
        return this.json(res, 400, { error: 'Bad Request', message: 'display name not allowed' });
      }
      this.mailboxDisplayName = name;
      return this.json(res, 200, { id: this.mailboxId, address: this.mailboxAddress, displayName: name, status: 'active' });
    }
    if (method === 'POST' && path === '/v1/agent/request-send') return this.requestSend(res, body);
    if (method === 'GET' && path === '/v1/agent/threads') return this.listThreads(res, url);
    const m = /^\/v1\/agent\/threads\/([^/]+)$/.exec(path);
    if (method === 'GET' && m) return this.getThread(res, m[1]!);
    return this.json(res, 404, { error: 'not_found', message: `Cannot ${method} ${path}` });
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
        details: { tenantId: this.tenantId, scopes: ['admin'], mailboxAccess: 'all', mailboxes: [{ id: this.mailboxId, address: this.mailboxAddress, status: 'active' }] },
      },
      blocked
        ? { id: 'plan', status: 'blocked', owner: 'human', why: 'Sends are blocked: the workspace is still on the trial plan and no plan has been activated.', request: loginReq, details: { plan: 'trial', sendsBlocked: true, blockReason: blocked, freePlanAvailable: true } }
        : { id: 'plan', status: 'done', owner: 'agent', why: `The workspace is on the ${this.plan} plan.`, details: { plan: this.plan, sendsBlocked: false } },
      holdsBlocked
        ? { id: 'holds', status: 'blocked', owner: 'agent', why: 'The daily send quota is used up. It resets on its own.', details: { blockReason: 'daily_limit_exceeded' } }
        : { id: 'holds', status: 'done', owner: 'agent', why: 'Nothing holds sends: the account is not paused and quota is left.' },
      { id: 'mailbox', status: 'done', owner: 'agent', why: `Sends go out from ${this.mailboxAddress}.` },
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
    const dedupeKey = typeof body.dedupeKey === 'string' ? body.dedupeKey : typeof body.idempotencyKey === 'string' ? body.idempotencyKey : '';
    if (!dedupeKey.trim()) return this.json(res, 400, { error: 'dedupe_key_required' });
    if (dedupeKey.length > 255) return this.json(res, 400, { message: ['dedupeKey must be at most 255 characters'] });
    const recipientEmail = String(body.recipientEmail ?? '');
    if (!recipientEmail.includes('@')) return this.json(res, 400, { message: ['recipientEmail must be an email'] });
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
    } else if (mailboxIn && mailboxIn !== this.mailboxId) {
      return this.json(res, 403, { error: 'mailbox_scope_denied' });
    }
    const mailboxId = thread?.mailboxId ?? mailboxIn ?? this.mailboxId;

    // Same dedupeKey as ANY earlier request, blocked ones included: duplicate.
    const earlier = this.sends.find((s) => s.dedupeKey === dedupeKey);
    if (earlier) {
      return this.json(res, 200, { requestId: earlier.requestId, status: 'blocked', reason: 'duplicate', duplicate: true });
    }

    const requestId = randomUUID();
    const record = (status: 'queued' | 'blocked', reason?: string): FakeSend => {
      const s: FakeSend = {
        requestId, dedupeKey, templateId, recipientEmail, mailboxId, threadId: thread?.id ?? null, status, reason, at: this.now(), payload,
        ...(body.headers && typeof body.headers === 'object' ? { headers: body.headers as Record<string, string> } : {}),
      };
      this.sends.push(s);
      return s;
    };
    const blocked = (reason: string) => this.json(res, 200, { requestId, status: 'blocked', reason, policyTrace: { decision: { allow: false, reason }, auditEvents: [] } });

    // Billing and quota pre-checks: a blocked row, never projected into a thread.
    const early = this.sendsBlocked() ?? (this.freeSendsPaused ? 'free_sends_paused' : null) ?? (this.dailyLimitHit ? 'daily_limit_exceeded' : null);
    if (early) {
      record('blocked', early);
      return blocked(early);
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
        const t = this.newThread(recipientEmail, subject, { queue: 'blocked_by_policy', block_reason: reason });
        this.pushOutbound(t, s, subject, text, html);
      }
      return blocked(reason);
    }

    const s = record('queued');
    if (!this.skipProjection) {
      // Each threadless send starts its own thread. A threadId send goes into that thread.
      const t = thread ?? this.newThread(recipientEmail, subject);
      this.pushOutbound(t, s, subject, text, html);
      if (thread) t.status = 'waiting';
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
      id: randomUUID(), threadId: t.id, direction: 'outbound', fromEmail: this.mailboxAddress, toEmail: s.recipientEmail,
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
