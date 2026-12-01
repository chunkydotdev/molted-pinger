// The public status page: its own model, its own HTML and its own listener.
//
// Nothing here is a view of the private report. `buildPublicStatus` writes a new object
// field by field from what the owner declared public, so a field added to the private side
// can never appear here by accident. The listener has its own route table and shares none
// with the private server in `server.ts`.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Config } from './config.ts';
import { LOGO_PATH, type Logo } from './logo.ts';
import { ENDS_STYLE, FONT_PATH, type PageStyle } from './theme.ts';
import { checkHistory, coverageText, percentText, uptimeOver, type DayState } from './history.ts';
import { CSS, EXT, LOGO, MOLTED_URL, REPO_URL, STARTED_KEY, esc, freshness, type RunningServer } from './server.ts';
import type { PublicPost, Store } from './store.ts';
import { noticeHealth, noticesLive } from './subscribers.ts';

export type ComponentState = 'operational' | 'degraded' | 'outage' | 'unknown';
export type OverallState = 'operational' | 'degraded' | 'partial_outage' | 'major_outage' | 'unknown';

/**
 * One day of a component's history. `no_data` is a day the monitor has nothing for, and it
 * is never shown as operational. No response time and no time of day is ever in here.
 */
export interface PublicDay {
  /** The UTC day as `YYYY-MM-DD`. */
  day: string;
  state: DayState;
  /** Share of the day's checks that did not fail, 0 to 100. Null on a day without data. */
  uptime: number | null;
  failures: number;
  /** The monitor ran for only part of the day. */
  partial: boolean;
}

/** Uptime over the days that have data. `daysWithoutData` are left out of the percentage. */
export interface PublicUptime {
  percent: number;
  days: number;
  daysWithoutData: number;
}

export interface PublicComponent {
  name: string;
  state: ComponentState;
  /** 90 days, oldest first, today last. Empty when `liveStates` is off. */
  history: PublicDay[];
  /** Null when no day has data, and when `liveStates` is off. Never 100% by default. */
  uptime: PublicUptime | null;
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
  /** `logo` is the path this listener serves the owner's logo at, or null. Never where the file came from. */
  page: { title: string; description: string | null; url: string | null; accent: string | null; attribution: boolean; logo: string | null };
  overall: { state: OverallState; text: string };
  /** In the order the groups first appear in the config. `name` is null for components without a group. */
  groups: Array<{ name: string | null; components: PublicComponent[] }>;
  incidents: PublicIncident[];
  /** True when the page offers the subscribe box: the owner switched subscribers on and setup has run. */
  subscribe: boolean;
  /** Email notices that are still waiting, and why in one fixed word. Null when none waits. Never an address. */
  notices: PublicNotices | null;
}

export interface PublicNotices {
  waiting: number;
  reason: 'sending' | 'hourly_limit' | 'daily_limit' | 'delayed' | 'reserve' | 'budget_unreadable';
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
/** How many days of history the page shows. */
export const PUBLIC_HISTORY_DAYS = 90;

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
    let history: PublicDay[] = [];
    let uptime: PublicUptime | null = null;
    if (pub.liveStates) {
      const last = store.recentResults(check.id, 1)[0] ?? null;
      const fresh = last !== null && !freshness(check, last.at, startedAt, now).stale;
      state = fresh ? LIVE_STATE[store.getState(check.id).status] ?? 'unknown' : 'unknown';
      // The daily history, copied field by field. The store also holds a median response
      // time and the first and last result time of each day. None of those is taken.
      const days = checkHistory(store, check, now, PUBLIC_HISTORY_DAYS);
      history = days.map((d) => ({ day: d.day, state: d.state, uptime: d.percent, failures: d.fails, partial: d.partial }));
      const over = uptimeOver(days);
      uptime = over ? { percent: over.percent, days: over.days, daysWithoutData: over.daysWithoutData } : null;
    } else {
      state = publishedState(check.id, published);
    }
    // With live states, an open post can only make a component look worse, never better.
    if (pub.liveStates) state = worseState(state, publishedState(check.id, published));
    const component: PublicComponent = { name: check.public.name, state, history, uptime };
    const groupName = check.public.group;
    const group = groups.find((g) => g.name === groupName);
    if (group) group.components.push(component);
    else groups.push({ name: groupName, components: [component] });
  }

  return {
    generatedAt: new Date(now).toISOString(),
    page: { title: pub.title, description: pub.description, url: pub.url, accent: pub.accent, attribution: pub.attribution, logo: pub.logo ? pub.logo.path : null },
    overall: overallOf(groups.flatMap((g) => g.components.map((c) => c.state))),
    groups,
    // Only what the owner published: open posts first, then the ones resolved in the last 14 days.
    // The monitor's own incidents are private and never go here.
    incidents: [...posts.open, ...posts.resolved].map(toPublicIncident),
    subscribe: noticesLive(config, store),
    notices: publicNotices(config, store, now),
  };
}

/** The waiting notices as the public may see them: a count and one of six fixed words. */
function publicNotices(config: Config, store: Store, now: number): PublicNotices | null {
  if (!noticesLive(config, store)) return null;
  const h = noticeHealth(store, config, now);
  if (!Number.isInteger(h.waiting) || h.waiting <= 0) return null;
  const reason = h.reason === 'sending' ? 'sending' : h.reason === 'hourly_limit' ? 'hourly_limit' : h.reason === 'daily_limit' || h.reason === 'monthly_limit' ? 'daily_limit'
    : h.reason === 'hourly_reserve' || h.reason === 'daily_reserve' || h.reason === 'monthly_reserve' ? 'reserve' : h.reason === 'budget_unreadable' ? 'budget_unreadable' : 'delayed';
  return { waiting: h.waiting, reason };
}

export { pageStyleOf, type PageStyle } from './theme.ts';

// ---- the page -----------------------------------------------------------------
//
// The class names and attributes an owner's stylesheet may rely on are listed in README.md
// under "Hooks for your stylesheet". Changing one of those is a change to a documented surface.

const PUBLIC_CSS = `
.brand .dot { width: 12px; height: 12px; border-radius: 50%; background: var(--accent, var(--fg)); flex: none; }
.accented { border-top: 3px solid var(--accent); }
.state.operational::before { background: var(--ok); } .state.degraded::before { background: var(--slow); } .state.outage::before { background: var(--down); }
.days { display: flex; align-items: flex-end; gap: 2px; height: 28px; margin: 12px 0 0; padding: 0; list-style: none; }
.days li { flex: 1 1 0; min-width: 0; height: 100%; border-radius: 1px; background: var(--ok); }
.days .operational { background: var(--ok); } .days .degraded { background: var(--slow); }
.days .minor_outage { background: #e8998d; } .days .major_outage { background: var(--down); }
.days .partial { height: 60%; }
.days .no_data { height: 4px; background: #cfcfcf; }
.vh { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.ends { display: flex; justify-content: space-between; gap: 12px; margin-top: 6px; font-size: 11.5px; }
.figure { margin-top: 4px; }
.key { margin: 12px 0 0; font-size: 13px; }
.card .row > .name { min-width: 0; overflow-wrap: anywhere; }
footer.plain { display: block; }
.post .title { font-weight: 600; overflow-wrap: anywhere; }
.post .affects { margin-top: 2px; overflow-wrap: anywhere; }
.post .update { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line, #e5e5e5); }
.post .update p { margin: 4px 0 0; overflow-wrap: anywhere; }
.post .tag { text-transform: uppercase; letter-spacing: 0.04em; font-size: 12px; }
`;

/** The style of the logo. It is on the page only when there is one. */
const LOGO_CSS = `.brand .logo { height: 28px; width: auto; max-width: 180px; display: block; object-fit: contain; }
`;

/** The styles of the subscribe box. They are on the page only when the box is. */
const SUBSCRIBE_CSS = `
.subscribe form { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
.subscribe input[type=email] { flex: 1 1 220px; min-width: 0; font: inherit; padding: 8px 10px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--fg); }
.subscribe button { font: inherit; padding: 8px 16px; border: 1px solid var(--fg); border-radius: 6px; background: var(--fg); color: var(--bg); cursor: pointer; }
.subscribe .trap { position: absolute; left: -10000px; width: 1px; height: 1px; overflow: hidden; }
.notice-line { margin: 8px 0 0; font-size: 13px; }
.answer { padding: 72px 0 24px; } .answer h1 { font-size: clamp(30px, 6vw, 44px); }
`;

const PUBLIC_CSS_SMALL = `
@media (max-width: 480px) { main { padding: 20px 16px 40px; } .hero { padding: 48px 0 32px; } .days { gap: 1px; } }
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

const DAY_STATES = new Set<string>(['operational', 'degraded', 'minor_outage', 'major_outage']);

/** A day as the renderer will show it. Anything it cannot vouch for is a day without data. */
function safeDay(d: PublicDay): { day: string; state: Exclude<DayState, 'no_data'>; uptime: number; failures: number; partial: boolean } | { day: string; state: 'no_data' } {
  const day = typeof d?.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.day) ? d.day : 'unknown day';
  if (!DAY_STATES.has(d?.state) || typeof d.uptime !== 'number' || !Number.isFinite(d.uptime)) return { day, state: 'no_data' };
  const failures = Number.isInteger(d.failures) && d.failures > 0 ? d.failures : 0;
  return { day, state: d.state as Exclude<DayState, 'no_data'>, uptime: d.uptime, failures, partial: d.partial === true };
}

/**
 * One day in words, for the bar's title and for a screen reader: "2026-11-30, 99.31% up,
 * 12 failures", "2026-11-12, no data". `today` is the open day, which is still being counted.
 */
export function dayLabel(d: PublicDay, today: string): string {
  const safe = safeDay(d);
  const parts = [safe.day];
  if (safe.day === today) parts.push('today so far');
  if (safe.state === 'no_data') return [...parts, 'no data'].join(', ');
  parts.push(`${percentText(safe.uptime)}% up`);
  if (safe.failures > 0) parts.push(`${safe.failures} failure${safe.failures === 1 ? '' : 's'}`);
  else if (safe.state === 'degraded') parts.push('slow at times');
  if (safe.partial) parts.push('partial data');
  return parts.join(', ');
}

/** "99.95% uptime over 23 days of data, 2 days without data". The period is always named. */
export function uptimeLabel(u: PublicUptime, windowDays: number): string {
  return `${percentText(u.percent)}% uptime ${coverageText(u, windowDays)}`;
}

function renderDays(c: PublicComponent, today: string): string {
  if (!Array.isArray(c.history) || c.history.length === 0) return '';
  const bars = c.history.map((d) => {
    const safe = safeDay(d);
    const label = esc(dayLabel(d, today));
    return `<li class="${safe.state}${safe.state !== 'no_data' && safe.partial ? ' partial' : ''}" title="${label}"><span class="vh">${label}</span></li>`;
  }).join('');
  const u = c.uptime;
  const sound = u && [u.percent, u.days, u.daysWithoutData].every((n) => typeof n === 'number' && Number.isFinite(n)) && u.days > 0;
  const figure = sound ? esc(uptimeLabel(u, c.history.length)) : 'No data yet.';
  return `
      <ol class="days" aria-label="Daily history, oldest day first">${bars}</ol>
      <div class="ends dim mono"><span>${c.history.length} days ago</span><span>Today</span></div>
      <div class="figure dim mono">${figure}</div>`;
}

/**
 * `style` is the theme and the owner's stylesheet as CSS, appended after everything built in.
 * Without it the page is the built-in one. It is never part of the model, so the public JSON
 * does not carry it.
 */
export function renderPublicPage(s: PublicStatus, style?: PageStyle | null): string {
  // Checked again here, although the config already did: CSS that could end the style element is dropped whole.
  const extra = style && typeof style.css === 'string' && !ENDS_STYLE.test(style.css) ? style.css : '';
  const overallState = Object.hasOwn(OVERALL_TEXT, s.overall.state) ? s.overall.state : 'unknown';
  const accent = s.page.accent && SAFE_COLOUR.test(s.page.accent) ? s.page.accent.toLowerCase() : null;
  // The logo is an image from this listener and from nowhere else. Anything that is not one of
  // its own paths is dropped, and the page then shows the accent dot as it always did.
  const logo = typeof s.page.logo === 'string' && LOGO_PATH.test(s.page.logo) ? s.page.logo : null;
  const mark = logo ? `<img class="logo" src="${logo}" alt="${esc(s.page.title)}" height="28">` : '<i class="dot"></i>';
  const icon = logo && /\.(png|svg)$/.test(logo) ? `<link rel="icon" type="${logo.endsWith('.svg') ? 'image/svg+xml' : 'image/png'}" href="${logo}">` : '';
  const link = safeLink(s.page.url);
  const onlyUngrouped = s.groups.length === 1 && s.groups[0]!.name === null;
  const today = String(s.generatedAt).slice(0, 10);
  const groups = s.groups.map((g) => `
<h2>${esc(g.name ?? (onlyUngrouped ? 'Components' : 'Other'))}</h2>${g.components.map((c) => {
    const state = STATES.has(c.state) ? c.state : 'unknown';
    return `
    <div class="card component" data-state="${state}">
      <div class="row"><span class="name">${esc(c.name)}</span><span class="state mono ${state}">${STATE_LABEL[state]}</span></div>${renderDays(c, today)}
    </div>`;
  }).join('')}`).join('');
  const key = s.groups.some((g) => g.components.some((c) => Array.isArray(c.history) && c.history.length > 0))
    ? '\n<p class="key dim">Each bar is one day in UTC. A short grey bar is a day without data. A shorter bar is a day with partial data.</p>'
    : '';
  // A post is text and nothing else: every value is escaped, nothing becomes a link, and a
  // status or impact outside the fixed words falls back to a fixed word.
  const when = (iso: unknown) => `${esc(String(iso ?? '').slice(0, 16).replace('T', ' '))} UTC`;
  const post = (i: PublicIncident) => {
    const impact = i.impact === 'outage' ? 'outage' : 'degraded';
    const updates = i.updates.map((u) => `
      <div class="update" data-status="${UPDATE_LABEL.has(u.status) ? u.status : 'update'}"><div class="row"><span class="tag mono">${UPDATE_LABEL.get(u.status) ?? 'Update'}</span><span class="dim mono">${when(u.at)}</span></div><p>${esc(u.text)}</p></div>`).join('');
    return `
    <div class="card post" data-state="${i.resolvedAt ? 'resolved' : 'open'}" data-impact="${impact}">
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
  // The subscribe box: a plain form, no script. It posts to this listener and nowhere else.
  const noticeLine = s.notices && Number.isInteger(s.notices.waiting) && s.notices.waiting > 0 ? `
      <p class="notice-line dim">${esc(noticesSentence(s.notices))}</p>` : '';
  const subscribe = s.subscribe === true ? `
<h2>Subscribe</h2>
    <div class="card subscribe">
      <div>Get an email when an incident is posted, updated or resolved.</div>
      <form method="post" action="/subscribe">
        <label class="vh" for="subscribe-email">Email address</label>
        <input id="subscribe-email" type="email" name="email" required maxlength="254" autocomplete="email" placeholder="you@example.com">
        <div class="trap" aria-hidden="true"><label>Leave this field empty <input type="text" name="website" tabindex="-1" autocomplete="off"></label></div>
        <button type="submit">Subscribe</button>
      </form>
      <p class="notice-line dim">We send a confirmation link first. Every email has an unsubscribe link.</p>${noticeLine}
    </div>` : '';
  const footer = s.page.attribution
    ? `<footer>${LOGO}<div>Open source status page by <a href="${MOLTED_URL}" ${EXT}>molted.email</a>. <a href="${REPO_URL}" ${EXT}>Source on GitHub</a>. This page refreshes every minute.</div></footer>`
    : '<footer class="plain">This page refreshes every minute.</footer>';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="60"><meta name="robots" content="index, follow"><meta name="referrer" content="no-referrer"><title>${esc(s.overall.text)} · ${esc(s.page.title)}</title>${icon}<style>${CSS}${PUBLIC_CSS}${logo ? LOGO_CSS : ''}${subscribe ? SUBSCRIBE_CSS : ''}${PUBLIC_CSS_SMALL}${accent ? `:root { --accent: ${accent}; }` : ''}${extra ? `\n${extra}` : ''}</style></head>
<body${accent ? ' class="accented"' : ''} data-state="${overallState}"><main>
<nav class="top"><span class="brand">${mark}<span>${esc(s.page.title)}</span></span>${link ? `<a class="oss" href="${esc(link.href)}" ${EXT}>${esc(link.host)}</a>` : ''}</nav>
<section class="hero"><p class="eyebrow mono">Status at ${esc(s.generatedAt.slice(0, 19).replace('T', ' '))} UTC</p><h1 class="display">${esc(s.overall.text)}.</h1>${s.page.description ? `<p class="sub">${esc(s.page.description)}</p>` : ''}</section>${current}${groups}${key}
<h2>Past incidents</h2>${incidents}${subscribe}
${footer}
</main></body></html>`;
}

const NOTICE_WHY: Record<PublicNotices['reason'], string> = {
  sending: 'Sending continues now.',
  hourly_limit: 'Sending continues next hour, because of the hourly sending limit.',
  daily_limit: 'Sending continues tomorrow, because of the daily sending limit.',
  delayed: 'Sending is delayed and continues as soon as possible.',
  reserve: 'Sending is paused for now, because the rest of the sending allowance is kept for service alerts.',
  budget_unreadable: 'Sending is paused, because the sending allowance could not be checked. It continues when it can be checked again.',
};

/** "212 email notices about recent updates are still waiting. Sending continues tomorrow, because of the daily sending limit." */
export function noticesSentence(n: PublicNotices): string {
  const why = Object.hasOwn(NOTICE_WHY, n.reason) ? NOTICE_WHY[n.reason] : NOTICE_WHY.delayed;
  const waiting = Number.isInteger(n.waiting) && n.waiting > 0 ? n.waiting : 0;
  return `${waiting === 1 ? '1 email notice about a recent update is' : `${waiting} email notices about recent updates are`} still waiting. ${why}`;
}

function smallPage(title: string, heading: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>${CSS}${PUBLIC_CSS}${SUBSCRIBE_CSS}${PUBLIC_CSS_SMALL}</style></head>
<body><main>
<section class="answer"><h1 class="display">${esc(heading)}</h1><p class="sub">${esc(body)}</p><p class="sub"><a href="/">Back to the status page</a></p></section>
</main></body></html>`;
}

/**
 * The page after a use of the subscribe box. It is one constant string: no name, no
 * address and no state goes into it, so two visitors can never get different bytes.
 */
export const SUBSCRIBE_ANSWER_PAGE = smallPage('Check your inbox', 'Check your inbox.', 'The link is valid for two days. If no email arrives within a few minutes, look in your spam folder. An address that is already subscribed gets no second email.');
const SUBSCRIBE_INVALID_PAGE = smallPage('Not an email address', 'That is not an email address.', 'Go back and enter an address such as you@example.com.');

// ---- the listener -------------------------------------------------------------

const csp = (formAction: string) => `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action ${formAction}; frame-ancestors 'none'`;
const HEADERS = { 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'content-security-policy': csp("'none'") };
/**
 * The policy of the logo itself, for someone who opens its address directly. `sandbox` on top
 * of the page's policy: no script runs and nothing is loaded, whatever the owner's SVG holds.
 */
const LOGO_CSP = `${csp("'none'")}; sandbox`;

/** The largest body the subscribe route reads. An address is at most 254 characters. */
const SUBSCRIBE_BODY_MAX = 2048;

/** What the listener hands to the subscribe handler. `client` is who is asking, for the per client limit. */
export interface SubscribeRequest {
  email: unknown;
  honeypot: unknown;
  client: string;
}

function takeSubscribe(req: http.IncomingMessage, res: http.ServerResponse, sub: NonNullable<Parameters<typeof startPublicServer>[0]['subscribe']>): void {
  let done = false;
  const end = (status: number, type: string, body: string) => {
    if (done) return;
    done = true;
    // One request per connection here: a refused body is never read, so the connection is not reused.
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', connection: 'close', ...HEADERS });
    res.end(body);
  };
  const refuse = (status: number, why: string) => end(status, 'text/plain; charset=utf-8', `${why}\n`);
  const page = (status: number, html: string) => end(status, 'text/html; charset=utf-8', html);

  // Refused before a byte of the body is read: the wrong type, no length, or too long.
  const type = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded') return refuse(415, 'Unsupported media type.');
  const declared = Number(req.headers['content-length']);
  if (req.headers['transfer-encoding'] !== undefined || !Number.isInteger(declared) || declared < 0) return refuse(411, 'Length required.');
  if (declared > SUBSCRIBE_BODY_MAX) return refuse(413, 'Too large.');

  const chunks: Buffer[] = [];
  let size = 0;
  req.on('error', () => refuse(400, 'Bad request.'));
  req.on('data', (c: Buffer) => {
    size += c.length;
    if (size > SUBSCRIBE_BODY_MAX) {
      refuse(413, 'Too large.');
      req.destroy();
    } else {
      chunks.push(c);
    }
  });
  req.on('end', () => {
    if (done) return;
    const raw = Buffer.concat(chunks).toString('latin1');
    // A urlencoded body is printable ASCII. Anything else is not from the form.
    if (!/^[\x20-\x7e]*$/.test(raw)) return refuse(400, 'Bad request.');
    const fields = new URLSearchParams(raw);
    const emails = fields.getAll('email');
    if (emails.length !== 1) return refuse(400, 'Bad request.');
    let result: 'ok' | 'invalid' = 'ok';
    try {
      // Two fields are read. Everything else in the body is ignored.
      result = sub.handle({ email: emails[0], honeypot: fields.get('website') ?? '', client: clientOf(req, sub.trustProxy) });
    } catch {
      // Whatever went wrong is not the visitor's to read, and they get the usual answer.
      result = 'ok';
    }
    return result === 'invalid' ? page(400, SUBSCRIBE_INVALID_PAGE) : page(200, SUBSCRIBE_ANSWER_PAGE);
  });
}

/**
 * Who is asking. The socket address, unless the owner said the listener sits behind a proxy
 * they trust (`PINGER_TRUST_PROXY=1`). Only then is a forwarded header believed:
 * `CF-Connecting-IP`, then the last entry of `X-Forwarded-For`, which is the one the nearest
 * proxy added. On a listener that anyone can reach directly these headers are the caller's
 * own words, and believing them would let one caller pose as many.
 */
export function clientOf(req: http.IncomingMessage, trustProxy: boolean): string {
  const socket = req.socket.remoteAddress ?? 'unknown';
  if (!trustProxy) return socket;
  const one = (v: string | string[] | undefined): string => (Array.isArray(v) ? v.at(-1) ?? '' : v ?? '');
  const plain = (v: string): string | null => (/^[0-9a-fA-F:.]{2,45}$/.test(v) ? v.toLowerCase() : null);
  return plain(one(req.headers['cf-connecting-ip']).trim())
    ?? plain((one(req.headers['x-forwarded-for']).split(',').at(-1) ?? '').trim())
    ?? socket;
}

/**
 * The public listener. Three routes and nothing else: `/`, `/api/status` and `/healthz`.
 * With a logo there is a fourth, the logo's own path, which answers with bytes that were
 * read when the config was loaded. No request ever reaches the file system.
 * There is no password and no bind guard, because everything it can say is public. It only
 * ever sees a `PublicStatus`, so it has nothing private to serve by mistake.
 *
 * The status is built at most once per `cacheMs`: anyone can call this, and it should not
 * be a way to make the database work.
 */
export async function startPublicServer(opts: {
  host: string; port: number; status: () => PublicStatus; cacheMs?: number;
  /** The subscribe box. Without it the listener takes no input at all, exactly as before the subscriber slice. */
  subscribe?: { open: () => boolean; handle: (r: SubscribeRequest) => 'ok' | 'invalid'; trustProxy: boolean };
  /** The owner's logo, already read and checked. Without it the listener serves no image at all. */
  logo?: Logo;
  /** The theme and the owner's stylesheet, and the font files to serve. Without it the page is the built-in one. */
  style?: PageStyle | null;
}): Promise<RunningServer> {
  const style = opts.style ?? null;
  // Fonts, by their exact paths. Each is the bytes that were read when the config was loaded.
  const fonts = new Map((style?.fonts ?? []).filter((f) => FONT_PATH.test(f.path)).map((f) => [f.path, f.body]));
  // Checked once more here: the path is compared exactly, and it has to be one of a logo's own.
  const logo = opts.logo && LOGO_PATH.test(opts.logo.path) ? opts.logo : null;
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
    const path = (req.url ?? '/').split('?')[0];
    // The one route that takes input. It exists only while the subscribe box is shown.
    let boxOpen = false;
    try {
      boxOpen = opts.subscribe !== undefined && opts.subscribe.open();
    } catch {
      boxOpen = false;
    }
    if (req.method === 'POST' && path === '/subscribe' && boxOpen) return takeSubscribe(req, res, opts.subscribe!);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, text, 'Method not allowed.\n', { allow: 'GET, HEAD' });
    if (path === '/healthz') return send(200, 'application/json', '{"ok":true}');
    if (logo && path === logo.path) {
      // The hash of the bytes is in the path, so the answer for this path never changes.
      res.writeHead(200, { ...HEADERS, 'content-type': logo.contentType, 'content-length': String(logo.body.length), 'cache-control': 'public, max-age=31536000, immutable', 'content-security-policy': LOGO_CSP });
      res.end(req.method === 'HEAD' ? undefined : logo.body);
      return;
    }
    const font = fonts.get(path ?? '');
    if (font) {
      res.writeHead(200, { ...HEADERS, 'content-type': 'font/woff2', 'content-length': String(font.length), 'cache-control': 'public, max-age=31536000, immutable', 'content-security-policy': LOGO_CSP });
      res.end(req.method === 'HEAD' ? undefined : font);
      return;
    }
    if (path !== '/' && path !== '/api/status') return send(404, text, 'Not found.\n');
    let body: string;
    try {
      const status = current();
      body = path === '/' ? renderPublicPage(status, style) : JSON.stringify(status);
    } catch {
      // Whatever went wrong is not the public's to read.
      return send(500, text, 'Could not build the status.\n');
    }
    return send(200, path === '/' ? 'text/html; charset=utf-8' : 'application/json', body, {
      'cache-control': 'public, max-age=30',
      // The page may post its one form to this listener, and only while the box is shown.
      // It may load an image from this listener, and only when there is a logo, and a font
      // from this listener, and only when there is a font file. Nothing else is ever allowed in,
      // whatever the owner's stylesheet asks for.
      ...(path === '/' && (boxOpen || logo || fonts.size > 0) ? { 'content-security-policy': `${csp(boxOpen ? "'self'" : "'none'")}${logo ? "; img-src 'self'" : ''}${fonts.size > 0 ? "; font-src 'self'" : ''}` } : {}),
    });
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
