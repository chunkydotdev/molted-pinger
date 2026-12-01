import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { parseConfig, type Config } from '../src/config.ts';

export function tmpDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'pinger-test-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export interface Target {
  url: string;
  port: number;
  /** What the next requests answer. */
  mode: { status: number; body: string; delayMs: number };
  hits: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: string }>;
  close: () => Promise<void>;
}

/** A local endpoint to check, on an ephemeral port. */
export async function startTarget(): Promise<Target> {
  const t: Target = { url: '', port: 0, mode: { status: 200, body: 'ok', delayMs: 0 }, hits: [], close: async () => {} };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      t.hits.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      const { status, body, delayMs } = t.mode;
      setTimeout(() => {
        res.writeHead(status, { 'content-type': 'text/plain' });
        res.end(body);
      }, delayMs);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.port = (server.address() as AddressInfo).port;
  t.url = `http://127.0.0.1:${t.port}`;
  t.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return t;
}

/** A port nothing listens on. */
export async function closedPort(): Promise<number> {
  const s = http.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

export function makeConfig(over: Record<string, unknown> = {}, env: Record<string, string | undefined> = {}): Config {
  return parseConfig(
    {
      alertTo: 'dev@example.com',
      defaults: { intervalSeconds: 60, failAfter: 3, recoverAfter: 2, slowAfter: 3, remindEveryMinutes: 360 },
      checks: [{ id: 'api', name: 'API health', url: 'http://127.0.0.1:9/health' }],
      ...over,
    },
    env,
  );
}

/** A clock tests move by hand. */
export function fakeClock(start = Date.UTC(2026, 10, 27, 12, 0, 0)): { now: () => number; advance: (ms: number) => void; set: (t: number) => void } {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; }, set: (v) => { t = v; } };
}

export const MIN = 60_000;
export const HOUR = 3_600_000;
