// The status page, the JSON API and /healthz. Read-only: v1 has no route that
// changes anything, and no route that makes the server request a URL.
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { CheckConfig, Config } from './config.ts';
import { checkHistory, coverageText, uptimeOver, type LongUptime } from './history.ts';
import { alertingHealth, type AlertingHealth } from './notifier.ts';
import type { Store } from './store.ts';

export class BindRefusedError extends Error {
  constructor(host: string) {
    super(`Refusing to listen on ${host || 'an empty host'} without PINGER_PASSWORD. Set PINGER_PASSWORD, or bind 127.0.0.1.`);
    this.name = 'BindRefusedError';
  }
}

export interface UptimeFigure {
  /** Share of results that were not failures, 0 to 100, two decimals at most. */
  percent: number;
  /** Median latency of the answers that came back as expected. */
  typicalMs: number | null;
  results: number;
  /** How much data the figure really covers. Less than the window on a young install. */
  coveredHours: number;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
export const STARTED_KEY = 'daemon_started_at';

export interface StatusReport {
  generatedAt: string;
  checks: Array<{
    id: string; name: string; url: string; status: string; lastResult: string | null; lastLatencyMs: number | null;
    lastReason: string | null; lastCheckedAt: string | null; mutedUntil: string | null; history: string[];
    /** No result for several intervals: the state above is old news and the monitor may have stopped. */
    stale: boolean;
    staleMinutes: number | null;
    /** `month` and `quarter` are the last 30 and 90 UTC days, from the daily rollups and today's results. */
    uptime: { day: UptimeFigure | null; week: UptimeFigure | null; month: LongUptime | null; quarter: LongUptime | null };
  }>;
  incidents: Array<{ ref: string; checkId: string; checkName: string; kind: string; openedAt: string; acknowledged: boolean }>;
  /** Closed in the last 7 days, newest first, ten at most. */
  recentIncidents: Array<{ ref: string; checkId: string; checkName: string; kind: string; openedAt: string; closedAt: string; durationMinutes: number }>;
  alerting: AlertingHealth & { moltedReady: boolean | null; moltedWhy: string | null };
}

export function isLoopback(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return h === 'localhost' || h === '::1' || /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(h);
}

/** The bind guard. Any address other than loopback needs a password, and there is no way around it. */
export function assertBindAllowed(host: string, password: string | undefined): void {
  if (!isLoopback(host) && !password) throw new BindRefusedError(host);
}

function passwordMatches(header: string | undefined, password: string): boolean {
  if (!header || !header.startsWith('Basic ')) return false;
  let decoded: string;
  try {
    decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
  } catch {
    return false;
  }
  const colon = decoded.indexOf(':');
  if (colon < 0) return false;
  // Hash both sides so the comparison takes the same time whatever the lengths are.
  const given = createHash('sha256').update(decoded.slice(colon + 1)).digest();
  const wanted = createHash('sha256').update(password).digest();
  return timingSafeEqual(given, wanted);
}

/**
 * Is a check's state still news? Fresh means a result inside a few intervals. A check that
 * has none since the monitor started gets the same grace from the start. Both pages use
 * this, so they can never disagree about what is known.
 */
export function freshness(c: Pick<CheckConfig, 'intervalSeconds' | 'timeoutMs'>, lastAt: number | null, startedAt: number | null, now: number): { stale: boolean; reference: number } {
  const allowed = Math.max(3 * c.intervalSeconds * 1000, c.intervalSeconds * 1000 + c.timeoutMs + 30_000);
  const reference = Math.max(lastAt ?? 0, startedAt ?? 0);
  return { stale: reference > 0 && now - reference > allowed, reference };
}

/** Everything the page and the API show. Only safe fields of the config: id, name and the display url. */
export function buildStatus(opts: { config: Config; store: Store; now: number }): StatusReport {
  const { config, store, now } = opts;
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  const ready = store.getMeta<{ ready: boolean; why: string | null }>('molted_ready');
  const startedAt = store.getMeta<number>(STARTED_KEY);
  return {
    generatedAt: new Date(now).toISOString(),
    checks: config.checks.map((c) => {
      const s = store.getState(c.id);
      const recent = store.recentResults(c.id, 40);
      const last = recent[0] ?? null;
      // A green state nobody has confirmed for that long must not look like a green state.
      const { stale, reference } = freshness(c, last?.at ?? null, startedAt, now);
      const figure = (windowMs: number): UptimeFigure | null => {
        const r = store.resultStats(c.id, now - windowMs);
        if (r.total === 0 || r.oldestAt === null) return null;
        return {
          percent: Math.round((10_000 * (r.total - r.fails)) / r.total) / 100, typicalMs: r.typicalMs, results: r.total,
          coveredHours: Math.round(((now - r.oldestAt) / HOUR_MS) * 100) / 100,
        };
      };
      const days = checkHistory(store, c, now);
      return {
        id: c.id, name: c.name, url: c.displayUrl, status: s.status, lastResult: last?.result ?? null, lastLatencyMs: last?.latencyMs ?? null,
        lastReason: last?.reason ?? null, lastCheckedAt: iso(last?.at ?? null), mutedUntil: s.mutedUntil !== null && s.mutedUntil > now ? iso(s.mutedUntil) : null,
        history: recent.map((r) => r.result).reverse(),
        stale, staleMinutes: stale ? Math.floor((now - reference) / 60_000) : null,
        uptime: { day: figure(DAY_MS), week: figure(WEEK_MS), month: uptimeOver(days.slice(-30)), quarter: uptimeOver(days) },
      };
    }),
    incidents: store.openIncidents().map((i) => ({
      ref: i.ref, checkId: i.checkId, checkName: config.checks.find((c) => c.id === i.checkId)?.name ?? i.checkId,
      kind: i.kind, openedAt: new Date(i.openedAt).toISOString(), acknowledged: i.ackedAt !== null,
    })),
    recentIncidents: store.closedIncidents(now - WEEK_MS, 10).map((i) => ({
      ref: i.ref, checkId: i.checkId, checkName: config.checks.find((c) => c.id === i.checkId)?.name ?? i.checkId, kind: i.kind,
      openedAt: new Date(i.openedAt).toISOString(), closedAt: new Date(i.closedAt ?? i.openedAt).toISOString(),
      durationMinutes: Math.round(((i.closedAt ?? i.openedAt) - i.openedAt) / 60_000),
    })),
    alerting: { ...alertingHealth(store, config, now), moltedReady: ready ? ready.ready : null, moltedWhy: ready?.why ?? null },
  };
}

export function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

// The page wears Molted's look: black on white, hairline borders, a serif display
// face, and lilac only as light behind the one thing that matters (the headline).
// Molted's own fonts (Gambetta, Switzer, JetBrains Mono) are named first and used
// when the machine has them. Nothing is loaded from another host.
export const CSS = `
:root { color-scheme: light; --bg: #fff; --fg: #0a0a0a; --dim: #737373; --line: #e5e5e5; --muted: #f5f5f5; --ok: #1f8a4c; --slow: #b7791f; --down: #c8321f; }
* { box-sizing: border-box; }
html, body { margin: 0; }
html { overflow-x: clip; }
body { background: var(--bg); color: var(--fg); overflow-x: clip; font: 15px/1.55 "Switzer", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; -webkit-font-smoothing: antialiased; }
a { color: inherit; text-underline-offset: 3px; }
main { max-width: 820px; margin: 0 auto; padding: 28px 20px 56px; }
.display { font-family: "Gambetta", "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif; font-weight: 500; letter-spacing: -0.02em; }
.mono { font-family: "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace; font-size: 12.5px; }
.dim { color: var(--dim); }
.top { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
.brand { display: inline-flex; align-items: center; gap: 10px; text-decoration: none; font-weight: 600; letter-spacing: -0.01em; }
.brand svg { width: 26px; height: 26px; display: block; }
.oss { text-decoration: none; border: 1px solid var(--line); border-radius: 999px; padding: 4px 12px; font-size: 13px; color: var(--dim); white-space: nowrap; }
.oss:hover { color: var(--fg); border-color: var(--fg); }
.hero { position: relative; isolation: isolate; padding: 72px 0 44px; }
.hero::before { content: ""; position: absolute; inset: -10px -90px -30px -90px; z-index: -1; pointer-events: none; filter: blur(44px);
  background: radial-gradient(42% 52% at 24% 46%, rgba(177, 150, 255, 0.5), rgba(177, 150, 255, 0) 72%), radial-gradient(30% 40% at 52% 26%, rgba(232, 221, 255, 0.85), rgba(232, 221, 255, 0) 70%), radial-gradient(36% 46% at 76% 62%, rgba(205, 186, 255, 0.55), rgba(205, 186, 255, 0) 72%); }
.eyebrow { margin: 0 0 14px; color: var(--dim); text-transform: uppercase; letter-spacing: 0.1em; font-size: 11.5px; }
h1 { margin: 0; font-size: clamp(38px, 7vw, 60px); line-height: 1.04; }
.sub { margin: 16px 0 0; color: var(--dim); max-width: 56ch; }
h2 { font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.1em; color: var(--dim); margin: 34px 0 10px; font-weight: 500; }
.card { background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 14px 16px; margin-bottom: 8px; }
.row { display: flex; justify-content: space-between; gap: 12px; align-items: center; flex-wrap: wrap; }
.name { font-weight: 600; } .url { word-break: break-all; }
.state { display: inline-flex; align-items: center; gap: 7px; text-transform: uppercase; letter-spacing: 0.08em; font-size: 11.5px; font-weight: 500; white-space: nowrap; }
.state::before, .mark::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--dim); flex: none; }
.warn { margin-top: 8px; padding: 8px 10px; background: var(--muted); border-radius: 6px; font-size: 13.5px; }
.list .row { padding: 7px 0; } .list .row + .row { border-top: 1px solid var(--line); } .card.list { padding: 7px 16px; }
.state.up::before, .mark.good::before { background: var(--ok); } .state.slow::before, .mark.note::before { background: var(--slow); } .state.down::before, .mark.bad::before { background: var(--down); }
.mark { display: flex; align-items: baseline; gap: 10px; } .mark::before { position: relative; top: -1px; }
.mark > div { flex: 1; min-width: 0; }
.strip { display: flex; gap: 2px; margin-top: 12px; height: 16px; } .strip i { flex: 1; max-width: 10px; border-radius: 2px; background: #d9d9d9; }
.strip .slow { background: var(--slow); } .strip .fail { background: var(--down); }
ul { margin: 0; padding-left: 18px; }
footer { margin-top: 56px; padding-top: 20px; border-top: 1px solid var(--line); display: flex; gap: 12px; align-items: flex-start; color: var(--dim); font-size: 13.5px; }
footer svg { width: 20px; height: 20px; flex: none; margin-top: 1px; color: var(--fg); }
footer a { color: var(--fg); }
`;

/** The Molted mark: a circle with the envelope cut out of it. */
export const LOGO = '<svg viewBox="0 0 512 512" role="img" aria-label="Molted"><circle cx="256" cy="256" r="256" fill="currentColor"/><path d="M106 156L256.5 356H106Z M406 156V356H256.5Z" fill="#fff"/></svg>';
export const MOLTED_URL = 'https://molted.email/?ref=molted-pinger';
export const REPO_URL = 'https://github.com/chunkydotdev/molted-pinger';
// No referrer: the address of somebody's status page is not ours to hand to another site.
export const EXT = 'target="_blank" rel="noreferrer noopener"';

/** A length of time in words: "4 minutes", "1 hour 30 minutes", "2 days 3 hours". */
export function span(minutes: number): string {
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return unit(minutes, 'minute');
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? unit(hours, 'hour') : `${unit(hours, 'hour')} ${unit(minutes % 60, 'minute')}`;
  const days = Math.floor(hours / 24);
  return hours % 24 === 0 ? unit(days, 'day') : `${unit(days, 'day')} ${unit(hours % 24, 'hour')}`;
}

function percentText(p: number): string {
  return Number.isInteger(p) ? String(p) : p.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

/** "99.97% up, 182 ms typical in the last 24 hours". Says how much data there is when the window is not full. */
function uptimePart(f: UptimeFigure, windowHours: number, full: string): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const h = f.coveredHours;
  const data = h < 1 ? plural(Math.max(1, Math.round(h * 60)), 'minute') : h < 48 ? plural(Math.round(h), 'hour') : plural(Math.round(h / 24), 'day');
  const covered = h >= 0.9 * windowHours ? full : `over ${data} of data`;
  return `${percentText(f.percent)}% up${f.typicalMs === null ? '' : `, ${f.typicalMs} ms typical`} ${covered}`;
}

function uptimeLine(u: StatusReport['checks'][number]['uptime']): string {
  if (!u.day && !u.week && !u.month && !u.quarter) return '';
  const parts: string[] = [];
  if (u.day) parts.push(uptimePart(u.day, 24, 'in the last 24 hours'));
  // The week figure only when it holds more than the day figure already shows.
  if (u.week && (!u.day || u.week.results > u.day.results)) parts.push(uptimePart(u.week, 168, 'in the last 7 days'));
  // The same rule for the long figures: each one only when it holds more than the one before.
  let shown = Math.max(u.day?.results ?? 0, u.week?.results ?? 0);
  for (const [long, windowDays] of [[u.month, 30], [u.quarter, 90]] as const) {
    if (!long || long.results <= shown) continue;
    parts.push(`${percentText(long.percent)}% up ${coverageText(long, windowDays)}`);
    shown = long.results;
  }
  return `<div class="dim mono">${parts.map(esc).join(' &middot; ')}</div>`;
}

function countPhrase(n: number, state: string): string {
  return `${n} check${n === 1 ? ' is' : 's are'} ${state}`;
}

export function renderPage(s: StatusReport): string {
  const a = s.alerting;
  const down = s.checks.filter((c) => c.status === 'down' && !c.stale).length;
  const slow = s.checks.filter((c) => c.status === 'slow' && !c.stale).length;
  const stale = s.checks.filter((c) => c.stale).length;
  const stalePhrase = `${stale} check${stale === 1 ? ' has' : 's have'} no fresh result`;
  // What is known to be broken comes first. Then what is not known at all: a monitor that
  // has gone blind never gets to say that everything is up.
  const headline = down > 0 ? countPhrase(down, 'down') : stale > 0 ? stalePhrase : slow > 0 ? countPhrase(slow, 'slow') : 'Everything is up';
  const checks = s.checks.map((c) => `
    <div class="card">
      <div class="row">
        <div><span class="name">${esc(c.name)}</span> <span class="dim mono url">${esc(c.url)}</span></div>
        <div class="row">${c.mutedUntil ? `<span class="dim">muted until ${esc(c.mutedUntil.slice(0, 16).replace('T', ' '))} UTC</span>` : ''}<span class="state mono ${c.stale ? 'stale' : esc(c.status)}">${c.stale ? 'no fresh result' : esc(c.status)}</span></div>
      </div>
      <div class="dim mono">${c.lastCheckedAt ? `${esc(c.lastReason)}, ${esc(c.lastLatencyMs)} ms, checked ${esc(c.lastCheckedAt.slice(c.stale ? 0 : 11, 19).replace('T', ' '))} UTC` : 'not checked yet'}</div>
      ${c.stale ? `<div class="warn">No result for ${esc(span(c.staleMinutes ?? 0))}. It was ${esc(c.status)} when last seen. The monitor may have stopped checking.</div>` : ''}
      ${uptimeLine(c.uptime)}
      <div class="strip" title="Recent checks, oldest first">${c.history.map((h) => `<i class="${esc(h)}"></i>`).join('')}</div>
    </div>`).join('');
  const incidents = s.incidents.length === 0
    ? '<div class="card mark good"><div>No open incidents.</div></div>'
    : s.incidents.map((i) => `<div class="card mark ${i.kind === 'slow' ? 'note' : 'bad'}"><div class="row"><div><span class="name">${esc(i.checkName)}</span> is ${esc(i.kind)} since ${esc(i.openedAt.slice(0, 16).replace('T', ' '))} UTC</div><div class="dim mono">#${esc(i.ref)}${i.acknowledged ? ', acknowledged' : ''}</div></div></div>`).join('');
  const recent = s.recentIncidents.length === 0
    ? '<div class="card dim">No incidents in the last 7 days.</div>'
    : `<div class="card list">${s.recentIncidents.map((i) => `<div class="row"><div><span class="name">${esc(i.checkName)}</span> was ${esc(i.kind)} for ${esc(span(i.durationMinutes))}</div><div class="dim mono">${esc(i.openedAt.slice(0, 16).replace('T', ' '))} UTC, #${esc(i.ref)}</div></div>`).join('')}</div>`;
  const notes: string[] = [];
  if (a.moltedReady === false) notes.push(`Molted is not ready to send. ${esc(a.moltedWhy ?? '')}`);
  if (a.moltedReady === null) notes.push('Molted has not been checked yet.');
  if (a.outboxDepth > 0) notes.push(`${a.outboxDepth} email${a.outboxDepth === 1 ? '' : 's'} waiting in the outbox.`);
  if (a.lastError) notes.push(`Last send problem at ${esc(a.lastError.at.slice(0, 16).replace('T', ' '))} UTC. ${esc(a.lastError.message)}`);
  if (a.capReached) notes.push(`The daily limit of ${a.maxEmailsPerDay} emails is reached. Alerts are paused until midnight UTC.`);
  const healthy = notes.length === 0;
  const alerting = `<div class="card mark ${healthy ? 'good' : 'bad'}"><div>
      <div>${healthy ? 'Alerting works. Molted is ready and nothing is waiting.' : `<ul>${notes.map((n) => `<li>${n}</li>`).join('')}</ul>`}</div>
      <div class="dim mono">${a.sentToday} of ${a.maxEmailsPerDay} emails sent today${a.lastSentAt ? `, last one at ${esc(a.lastSentAt.slice(0, 16).replace('T', ' '))} UTC` : ''}</div>
    </div></div>`;
  const watched = `${s.checks.length} check${s.checks.length === 1 ? '' : 's'} watched`;
  const open = s.incidents.length === 0 ? 'no open incidents' : `${s.incidents.length} open incident${s.incidents.length === 1 ? '' : 's'}`;
  const blind = stale > 0 && headline !== stalePhrase ? ` ${stalePhrase}.` : '';
  const sub = `${watched}, ${open}.${blind} ${healthy ? 'Alerts go out by email.' : 'Alerting needs attention, see below.'}`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="30"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>${esc(headline)} · molted-pinger</title><style>${CSS}</style></head>
<body><main>
<nav class="top"><a class="brand" href="${MOLTED_URL}" ${EXT}>${LOGO}<span>molted-pinger</span></a><a class="oss" href="${REPO_URL}" ${EXT}>Open source</a></nav>
<section class="hero"><p class="eyebrow mono">Status at ${esc(s.generatedAt.slice(0, 19).replace('T', ' '))} UTC</p><h1 class="display">${esc(headline)}.</h1><p class="sub">${sub}</p></section>
<h2>Checks</h2>${checks}
<h2>Open incidents</h2>${incidents}
<h2>Recent incidents</h2>${recent}
<h2>Alerting</h2>${alerting}
<footer>${LOGO}<div>molted-pinger is an open source tool from <a href="${MOLTED_URL}" ${EXT}>molted.email</a>, email for AI agents. The alerts for these checks are sent with Molted. <a href="${REPO_URL}" ${EXT}>Source on GitHub</a>.</div></footer>
</main></body></html>`;
}

export interface RunningServer {
  url: string;
  port: number;
  close: () => Promise<void>;
}

export async function startServer(opts: { host: string; port: number; password: string | undefined; status: () => StatusReport }): Promise<RunningServer> {
  assertBindAllowed(opts.host, opts.password);
  const password = opts.password || undefined;

  const server = http.createServer((req, res) => {
    const send = (status: number, type: string, body: string, extra: Record<string, string> = {}) => {
      res.writeHead(status, {
        'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", ...extra,
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    const path = (req.url ?? '/').split('?')[0];
    const readOnly = req.method === 'GET' || req.method === 'HEAD';

    // The only open route. It says nothing but "the process is up".
    if (path === '/healthz' && readOnly) return send(200, 'application/json', '{"ok":true}');

    if (password && !passwordMatches(req.headers.authorization, password)) {
      return send(401, 'text/plain; charset=utf-8', 'Authentication required.\n', { 'www-authenticate': 'Basic realm="molted-pinger", charset="UTF-8"' });
    }
    if (!readOnly) return send(405, 'text/plain; charset=utf-8', 'Method not allowed.\n', { allow: 'GET, HEAD' });
    try {
      if (path === '/') return send(200, 'text/html; charset=utf-8', renderPage(opts.status()));
      if (path === '/api/status') return send(200, 'application/json', JSON.stringify(opts.status()));
    } catch {
      return send(500, 'text/plain; charset=utf-8', 'Could not build the status.\n');
    }
    return send(404, 'text/plain; charset=utf-8', 'Not found.\n');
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
