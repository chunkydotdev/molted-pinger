// The public status page: its own model, its own HTML and its own listener.
//
// Nothing here is a view of the private report. `buildPublicStatus` writes a new object
// field by field from what the owner declared public, so a field added to the private side
// can never appear here by accident. The listener has its own route table and shares none
// with the private server in `server.ts`.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Config } from './config.ts';
import { CSS, EXT, LOGO, MOLTED_URL, REPO_URL, STARTED_KEY, esc, freshness, type RunningServer } from './server.ts';
import type { PublicPost, Store } from './store.ts';

export type ComponentState = 'operational' | 'degraded' | 'outage' | 'unknown';
export type OverallState = 'operational' | 'degraded' | 'partial_outage' | 'major_outage' | 'unknown';

/** One square of a history strip. A single result, so never `unknown`. */
export type HistoryMark = 'operational' | 'degraded' | 'outage';

export interface PublicComponent {
  name: string;
  state: ComponentState;
  /** Recent results, oldest first. Empty when `liveStates` is off. */
  history: HistoryMark[];
}

export type IncidentImpact = 'outage' | 'degraded';
export type UpdateStatus = 'investigating' | 'identified' | 'monitoring' | 'resolved';

/** One update of a published incident. The text is the owner's own words, shown escaped and never interpreted. */
export interface PublicIncidentUpdate {
  /** Random and stable. */
  id: string;
  status: UpdateStatus;
  text: string;
  at: string;
}

/**
 * An incident the owner published. Nothing in it comes from the monitor's own incident: the
 * id is random, the title and the text are the owner's, and the components are public names.
 */
export interface PublicIncident {
  id: string;
  title: string;
  impact: IncidentImpact;
  /** Public names of the affected components, as they were when the post was made. */
  components: string[];
  startedAt: string;
  /** null while the post is open. */
  resolvedAt: string | null;
  /** Newest first. */
  updates: PublicIncidentUpdate[];
}

export interface PublicStatus {
  generatedAt: string;
  page: { title: string; description: string | null; url: string | null; accent: string | null; attribution: boolean };
  overall: { state: OverallState; text: string };
  /** In the order the groups first appear in the config. `name` is null for components without a group. */
  groups: Array<{ name: string | null; components: PublicComponent[] }>;
  incidents: PublicIncident[];
}

/**
 * What the publishing slice hands in: which checks a published incident names, how bad the
 * owner says it is, and whether it is over. Check ids are internal and are only compared
 * here, never shown.
 */
export interface PublishedIncident {
  checkIds: string[];
  impact: 'degraded' | 'outage';
  resolved: boolean;
}

/**
 * The state of a component when the monitor's live state is not shown (`liveStates` off).
 * It is operational unless an unresolved published incident names it, and then it is the
 * worst impact the owner declared.
 */
export function publishedState(checkId: string, published: readonly PublishedIncident[]): ComponentState {
  let state: ComponentState = 'operational';
  for (const incident of published) {
    if (incident.resolved || !incident.checkIds.includes(checkId)) continue;
    if (incident.impact === 'outage') return 'outage';
    state = 'degraded';
  }
  return state;
}

const OVERALL_TEXT = {
  operational: 'All systems operational',
  degraded: 'Degraded performance',
  partial_outage: 'Partial outage',
  major_outage: 'Major outage',
  unknown: 'Status unknown',
} as const;

/**
 * The overall line. What is known to be broken comes first, then what is known to be slow,
 * then what is not known. A page with one blind component never says all is well.
 */
export function overallOf(states: readonly ComponentState[]): { state: OverallState; text: string } {
  const count = (s: ComponentState) => states.filter((x) => x === s).length;
  const say = (state: OverallState, text: string = OVERALL_TEXT[state]) => ({ state, text });
  if (states.length === 0) return say('unknown');
  if (count('outage') === states.length) return say('major_outage');
  if (count('outage') > 0) return say('partial_outage');
  if (count('degraded') > 0) return say('degraded');
  if (count('unknown') === states.length) return say('unknown');
  if (count('unknown') > 0) return say('unknown', 'Status partly unknown');
  return say('operational');
}

/** How long a resolved post stays on the page, and how many of them at most. */
export const PAST_INCIDENT_DAYS = 14;
const PAST_INCIDENT_LIMIT = 50;
const IMPACTS = new Set<string>(['outage', 'degraded']);
const UPDATE_STATUSES = new Set<string>(['investigating', 'identified', 'monitoring', 'resolved']);

// What is known to be wrong comes before what is not known, as in the overall line.
const SEVERITY: Record<ComponentState, number> = { operational: 0, unknown: 1, degraded: 2, outage: 3 };

/** The worse of what the monitor sees and what an open post declares. */
export function worseState(a: ComponentState, b: ComponentState): ComponentState {
  return SEVERITY[b] > SEVERITY[a] ? b : a;
}

/**
 * A stored post as the public sees it, written field by field. The link to the monitor
 * incident, the internal check ids, where the post came from and the reply message behind
 * it stay in the store.
 */
function toPublicIncident(post: PublicPost): PublicIncident {
  const updates: PublicIncidentUpdate[] = [];
  for (let i = post.updates.length - 1; i >= 0; i--) {
    const u = post.updates[i]!;
    updates.push({ id: u.id, status: UPDATE_STATUSES.has(u.status) ? u.status : 'investigating', text: u.text, at: new Date(u.at).toISOString() });
  }
  return {
    id: post.publicId,
    title: post.title,
    impact: IMPACTS.has(post.impact) ? post.impact : 'degraded',
    components: post.components.map((c) => c.name),
    startedAt: new Date(post.createdAt).toISOString(),
    resolvedAt: post.resolvedAt === null ? null : new Date(post.resolvedAt).toISOString(),
    updates,
  };
}

const LIVE_STATE = { up: 'operational', slow: 'degraded', down: 'outage' } as const;
const MARK = { ok: 'operational', slow: 'degraded', fail: 'outage' } as const;
const HISTORY_LENGTH = 40;

/**
 * The public model. An allowlist written out by hand: every value below is either a field
 * of the `public` config, a word from a fixed vocabulary, or the time of this report.
 * A check's id is used to look its results up and goes no further.
 */
export function buildPublicStatus(opts: { config: Config; store: Store; now: number; published?: readonly PublishedIncident[] }): PublicStatus {
  const { config, store, now } = opts;
  const pub = config.public;
  if (!pub) throw new Error('no public section');
  // The owner's posts. Open ones set component states. Open ones and recently resolved ones are listed.
  const posts = store.postsForPage(now - PAST_INCIDENT_DAYS * 86_400_000, PAST_INCIDENT_LIMIT);
  const published: PublishedIncident[] = [
    ...(opts.published ?? []),
    ...posts.open.map((p) => ({ checkIds: p.components.map((c) => c.checkId), impact: p.impact, resolved: false })),
  ];
  const startedAt = store.getMeta<number>(STARTED_KEY);

  const groups: PublicStatus['groups'] = [];
  for (const check of config.checks) {
    if (!check.public) continue;
    let state: ComponentState;
    let history: HistoryMark[] = [];
    if (pub.liveStates) {
      const recent = store.recentResults(check.id, HISTORY_LENGTH);
      const last = recent[0] ?? null;
      const fresh = last !== null && !freshness(check, last.at, startedAt, now).stale;
      state = fresh ? LIVE_STATE[store.getState(check.id).status] ?? 'unknown' : 'unknown';
      for (let i = recent.length - 1; i >= 0; i--) {
        const mark = MARK[recent[i]!.result];
        if (mark) history.push(mark);
      }
    } else {
      state = publishedState(check.id, published);
      history = [];
    }
    // With live states, an open post can only make a component look worse, never better.
    if (pub.liveStates) state = worseState(state, publishedState(check.id, published));
    const component: PublicComponent = { name: check.public.name, state, history };
    const groupName = check.public.group;
    const group = groups.find((g) => g.name === groupName);
    if (group) group.components.push(component);
    else groups.push({ name: groupName, components: [component] });
  }

  return {
    generatedAt: new Date(now).toISOString(),
    page: { title: pub.title, description: pub.description, url: pub.url, accent: pub.accent, attribution: pub.attribution },
    overall: overallOf(groups.flatMap((g) => g.components.map((c) => c.state))),
    groups,
    // Only what the owner published: open posts first, then the ones resolved in the last 14 days.
    // The monitor's own incidents are private and never go here.
    incidents: [...posts.open, ...posts.resolved].map(toPublicIncident),
  };
}

// ---- the page -----------------------------------------------------------------

const PUBLIC_CSS = `
.brand .dot { width: 12px; height: 12px; border-radius: 50%; background: var(--accent, var(--fg)); flex: none; }
.accented { border-top: 3px solid var(--accent); }
.state.operational::before { background: var(--ok); } .state.degraded::before { background: var(--slow); } .state.outage::before { background: var(--down); }
.strip .degraded { background: var(--slow); } .strip .outage { background: var(--down); }
.card .row > .name { min-width: 0; overflow-wrap: anywhere; }
footer.plain { display: block; }
.post .title { font-weight: 600; overflow-wrap: anywhere; }
.post .affects { margin-top: 2px; overflow-wrap: anywhere; }
.post .update { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line, #e5e5e5); }
.post .update p { margin: 4px 0 0; overflow-wrap: anywhere; }
.post .tag { text-transform: uppercase; letter-spacing: 0.04em; font-size: 12px; }
@media (max-width: 480px) { main { padding: 20px 16px 40px; } .hero { padding: 48px 0 32px; } }
`;

const STATE_LABEL: Record<ComponentState, string> = { operational: 'Operational', degraded: 'Degraded', outage: 'Outage', unknown: 'Unknown' };
const STATES = new Set<string>(Object.keys(STATE_LABEL));
const UPDATE_LABEL = new Map<string, string>([['investigating', 'Investigating'], ['identified', 'Identified'], ['monitoring', 'Monitoring'], ['resolved', 'Resolved']]);
const SAFE_COLOUR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** The product link, only when it is a plain http or https address. The config already checks this. The renderer checks again. */
function safeLink(url: string | null): { href: string; host: string } | null {
  if (!url || !/^https?:\/\/[^\s"'<>`\\]+$/.test(url)) return null;
  try {
    const parsed = new URL(url);
    return parsed.username || parsed.password ? null : { href: parsed.href, host: parsed.host };
  } catch {
    return null;
  }
}

export function renderPublicPage(s: PublicStatus): string {
  const accent = s.page.accent && SAFE_COLOUR.test(s.page.accent) ? s.page.accent.toLowerCase() : null;
  const link = safeLink(s.page.url);
  const onlyUngrouped = s.groups.length === 1 && s.groups[0]!.name === null;
  const groups = s.groups.map((g) => `
<h2>${esc(g.name ?? (onlyUngrouped ? 'Components' : 'Other'))}</h2>${g.components.map((c) => {
    const state = STATES.has(c.state) ? c.state : 'unknown';
    const strip = c.history.length === 0 ? '' : `
      <div class="strip" title="Recent checks, oldest first">${c.history.map((h) => `<i class="${STATES.has(h) ? h : 'unknown'}"></i>`).join('')}</div>`;
    return `
    <div class="card">
      <div class="row"><span class="name">${esc(c.name)}</span><span class="state mono ${state}">${STATE_LABEL[state]}</span></div>${strip}
    </div>`;
  }).join('')}`).join('');
  // A post is text and nothing else: every value is escaped, nothing becomes a link, and a
  // status or impact outside the fixed words falls back to a fixed word.
  const when = (iso: unknown) => `${esc(String(iso ?? '').slice(0, 16).replace('T', ' '))} UTC`;
  const post = (i: PublicIncident) => {
    const impact = i.impact === 'outage' ? 'outage' : 'degraded';
    const updates = i.updates.map((u) => `
      <div class="update"><div class="row"><span class="tag mono">${UPDATE_LABEL.get(u.status) ?? 'Update'}</span><span class="dim mono">${when(u.at)}</span></div><p>${esc(u.text)}</p></div>`).join('');
    return `
    <div class="card post">
      <div class="row"><span class="title">${esc(i.title)}</span><span class="state mono ${i.resolvedAt ? 'operational' : impact}">${i.resolvedAt ? 'Resolved' : STATE_LABEL[impact]}</span></div>
      ${i.components.length > 0 ? `<div class="dim affects">Affects ${esc(i.components.join(', '))}</div>` : ''}${updates}
    </div>`;
  };
  const open = s.incidents.filter((i) => !i.resolvedAt);
  const past = s.incidents.filter((i) => i.resolvedAt);
  const current = open.length === 0 ? '' : `
<h2>Current incidents</h2>${open.map(post).join('')}`;
  const incidents = past.length > 0 ? past.map(post).join('')
    : `<div class="card dim">${open.length === 0 ? 'No incidents reported.' : `No resolved incidents in the last ${PAST_INCIDENT_DAYS} days.`}</div>`;
  const footer = s.page.attribution
    ? `<footer>${LOGO}<div>Open source status page by <a href="${MOLTED_URL}" ${EXT}>molted.email</a>. <a href="${REPO_URL}" ${EXT}>Source on GitHub</a>. This page refreshes every minute.</div></footer>`
    : '<footer class="plain">This page refreshes every minute.</footer>';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="60"><meta name="robots" content="index, follow"><meta name="referrer" content="no-referrer"><title>${esc(s.overall.text)} · ${esc(s.page.title)}</title><style>${CSS}${PUBLIC_CSS}${accent ? `:root { --accent: ${accent}; }` : ''}</style></head>
<body${accent ? ' class="accented"' : ''}><main>
<nav class="top"><span class="brand"><i class="dot"></i><span>${esc(s.page.title)}</span></span>${link ? `<a class="oss" href="${esc(link.href)}" ${EXT}>${esc(link.host)}</a>` : ''}</nav>
<section class="hero"><p class="eyebrow mono">Status at ${esc(s.generatedAt.slice(0, 19).replace('T', ' '))} UTC</p><h1 class="display">${esc(s.overall.text)}.</h1>${s.page.description ? `<p class="sub">${esc(s.page.description)}</p>` : ''}</section>${current}${groups}
<h2>Past incidents</h2>${incidents}
${footer}
</main></body></html>`;
}

// ---- the listener -------------------------------------------------------------

const HEADERS = {
  'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/**
 * The public listener. Three routes and nothing else: `/`, `/api/status` and `/healthz`.
 * There is no password and no bind guard, because everything it can say is public. It only
 * ever sees a `PublicStatus`, so it has nothing private to serve by mistake.
 *
 * The status is built at most once per `cacheMs`: anyone can call this, and it should not
 * be a way to make the database work.
 */
export async function startPublicServer(opts: { host: string; port: number; status: () => PublicStatus; cacheMs?: number }): Promise<RunningServer> {
  const cacheMs = opts.cacheMs ?? 5_000;
  let cached: { at: number; value: PublicStatus } | null = null;
  const current = (): PublicStatus => {
    const now = Date.now();
    if (!cached || now - cached.at >= cacheMs) cached = { at: now, value: opts.status() };
    return cached.value;
  };

  const server = http.createServer((req, res) => {
    const send = (status: number, type: string, body: string, extra: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...HEADERS, ...extra });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    const text = 'text/plain; charset=utf-8';
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, text, 'Method not allowed.\n', { allow: 'GET, HEAD' });
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/healthz') return send(200, 'application/json', '{"ok":true}');
    if (path !== '/' && path !== '/api/status') return send(404, text, 'Not found.\n');
    let body: string;
    try {
      const status = current();
      body = path === '/' ? renderPublicPage(status) : JSON.stringify(status);
    } catch {
      // Whatever went wrong is not the public's to read.
      return send(500, text, 'Could not build the status.\n');
    }
    return send(200, path === '/' ? 'text/html; charset=utf-8' : 'application/json', body, { 'cache-control': 'public, max-age=30' });
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const shownHost = opts.host.includes(':') ? `[${opts.host}]` : opts.host;
  return {
    url: `http://${shownHost}:${port}`,
    port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
