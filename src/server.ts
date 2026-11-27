// The status page, the JSON API and /healthz. Read-only: v1 has no route that
// changes anything, and no route that makes the server request a URL.
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Config } from './config.ts';
import { alertingHealth, type AlertingHealth } from './notifier.ts';
import type { Store } from './store.ts';

export class BindRefusedError extends Error {
  constructor(host: string) {
    super(`Refusing to listen on ${host || 'an empty host'} without PINGER_PASSWORD. Set PINGER_PASSWORD, or bind 127.0.0.1.`);
    this.name = 'BindRefusedError';
  }
}

export interface StatusReport {
  generatedAt: string;
  checks: Array<{
    id: string; name: string; url: string; status: string; lastResult: string | null; lastLatencyMs: number | null;
    lastReason: string | null; lastCheckedAt: string | null; mutedUntil: string | null; history: string[];
  }>;
  incidents: Array<{ ref: string; checkId: string; checkName: string; kind: string; openedAt: string; acknowledged: boolean }>;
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

/** Everything the page and the API show. Only safe fields of the config: id, name and the display url. */
export function buildStatus(opts: { config: Config; store: Store; now: number }): StatusReport {
  const { config, store, now } = opts;
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  const ready = store.getMeta<{ ready: boolean; why: string | null }>('molted_ready');
  return {
    generatedAt: new Date(now).toISOString(),
    checks: config.checks.map((c) => {
      const s = store.getState(c.id);
      const recent = store.recentResults(c.id, 40);
      const last = recent[0] ?? null;
      return {
        id: c.id, name: c.name, url: c.displayUrl, status: s.status, lastResult: last?.result ?? null, lastLatencyMs: last?.latencyMs ?? null,
        lastReason: last?.reason ?? null, lastCheckedAt: iso(last?.at ?? null), mutedUntil: s.mutedUntil !== null && s.mutedUntil > now ? iso(s.mutedUntil) : null,
        history: recent.map((r) => r.result).reverse(),
      };
    }),
    incidents: store.openIncidents().map((i) => ({
      ref: i.ref, checkId: i.checkId, checkName: config.checks.find((c) => c.id === i.checkId)?.name ?? i.checkId,
      kind: i.kind, openedAt: new Date(i.openedAt).toISOString(), acknowledged: i.ackedAt !== null,
    })),
    alerting: { ...alertingHealth(store, config, now), moltedReady: ready ? ready.ready : null, moltedWhy: ready?.why ?? null },
  };
}

function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const CSS = `
:root { color-scheme: light dark; --bg: #fbfaf8; --fg: #1d1b19; --dim: #6f6a64; --line: #e4e0da; --card: #fff; --ok: #2e8b57; --slow: #c98a12; --down: #c8402f; }
@media (prefers-color-scheme: dark) { :root { --bg: #151413; --fg: #ece8e2; --dim: #9a948c; --line: #2b2927; --card: #1c1b19; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 860px; margin: 0 auto; padding: 32px 20px 64px; }
h1 { font-size: 20px; margin: 0; letter-spacing: -0.01em; }
h2 { font-size: 13px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--dim); margin: 32px 0 10px; font-weight: 600; }
header { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; flex-wrap: wrap; }
.dim { color: var(--dim); } .mono { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 13px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; margin-bottom: 10px; }
.row { display: flex; justify-content: space-between; gap: 12px; align-items: center; flex-wrap: wrap; }
.name { font-weight: 600; } .url { word-break: break-all; }
.pill { display: inline-block; padding: 1px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; color: #fff; text-transform: uppercase; letter-spacing: 0.04em; }
.up, .ok { background: var(--ok); } .slow { background: var(--slow); } .down, .fail { background: var(--down); }
.strip { display: flex; gap: 2px; margin-top: 10px; height: 18px; } .strip i { flex: 1; max-width: 12px; border-radius: 2px; opacity: 0.85; }
.note { border-left: 3px solid var(--slow); } .bad { border-left: 3px solid var(--down); } .good { border-left: 3px solid var(--ok); }
ul { margin: 0; padding-left: 18px; }
`;

export function renderPage(s: StatusReport): string {
  const a = s.alerting;
  const worst = s.checks.some((c) => c.status === 'down') ? 'down' : s.checks.some((c) => c.status === 'slow') ? 'slow' : 'up';
  const checks = s.checks.map((c) => `
    <div class="card">
      <div class="row">
        <div><span class="name">${esc(c.name)}</span> <span class="dim mono url">${esc(c.url)}</span></div>
        <div>${c.mutedUntil ? `<span class="dim">muted until ${esc(c.mutedUntil.slice(0, 16).replace('T', ' '))} UTC</span> ` : ''}<span class="pill ${esc(c.status)}">${esc(c.status)}</span></div>
      </div>
      <div class="dim mono">${c.lastCheckedAt ? `${esc(c.lastReason)}, ${esc(c.lastLatencyMs)} ms, checked ${esc(c.lastCheckedAt.slice(11, 19))} UTC` : 'not checked yet'}</div>
      <div class="strip" title="Recent checks, oldest first">${c.history.map((h) => `<i class="${esc(h)}"></i>`).join('')}</div>
    </div>`).join('');
  const incidents = s.incidents.length === 0
    ? '<div class="card good">No open incidents.</div>'
    : s.incidents.map((i) => `<div class="card bad"><div class="row"><div><span class="name">${esc(i.checkName)}</span> is ${esc(i.kind)} since ${esc(i.openedAt.slice(0, 16).replace('T', ' '))} UTC</div><div class="dim mono">#${esc(i.ref)}${i.acknowledged ? ', acknowledged' : ''}</div></div></div>`).join('');
  const notes: string[] = [];
  if (a.moltedReady === false) notes.push(`Molted is not ready to send. ${esc(a.moltedWhy ?? '')}`);
  if (a.moltedReady === null) notes.push('Molted has not been checked yet.');
  if (a.outboxDepth > 0) notes.push(`${a.outboxDepth} email${a.outboxDepth === 1 ? '' : 's'} waiting in the outbox.`);
  if (a.lastError) notes.push(`Last send problem at ${esc(a.lastError.at.slice(0, 16).replace('T', ' '))} UTC. ${esc(a.lastError.message)}`);
  if (a.capReached) notes.push(`The daily limit of ${a.maxEmailsPerDay} emails is reached. Alerts are paused until midnight UTC.`);
  const healthy = notes.length === 0;
  const alerting = `<div class="card ${healthy ? 'good' : 'bad'}">
      <div>${healthy ? 'Alerting works. Molted is ready and nothing is waiting.' : `<ul>${notes.map((n) => `<li>${n}</li>`).join('')}</ul>`}</div>
      <div class="dim mono">${a.sentToday} of ${a.maxEmailsPerDay} emails sent today${a.lastSentAt ? `, last one at ${esc(a.lastSentAt.slice(0, 16).replace('T', ' '))} UTC` : ''}</div>
    </div>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="30"><meta name="robots" content="noindex"><title>molted-pinger</title><style>${CSS}</style></head>
<body><main>
<header><h1>molted-pinger <span class="pill ${worst}">${worst === 'up' ? 'all up' : worst}</span></h1><span class="dim mono">${esc(s.generatedAt.slice(0, 19).replace('T', ' '))} UTC</span></header>
<h2>Checks</h2>${checks}
<h2>Open incidents</h2>${incidents}
<h2>Alerting</h2>${alerting}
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
