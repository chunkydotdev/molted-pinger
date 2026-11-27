// Run one HTTP check. The reason strings are built here from fixed words, a
// status code and numbers. They never include the URL, a header or the body.
import { statusMatches, type CheckConfig } from './config.ts';

export interface CheckResult {
  result: 'ok' | 'slow' | 'fail';
  latencyMs: number;
  reason: string;
  status: number | null;
}

const MAX_BODY_BYTES = 1_000_000;

const NETWORK_REASONS: Record<string, string> = {
  ECONNREFUSED: 'connection refused',
  ECONNRESET: 'connection reset',
  ENOTFOUND: 'host not found',
  EAI_AGAIN: 'host lookup failed',
  ETIMEDOUT: 'connection timed out',
  EHOSTUNREACH: 'host unreachable',
  ENETUNREACH: 'network unreachable',
  EPIPE: 'connection closed',
  UND_ERR_SOCKET: 'connection closed',
  UND_ERR_CONNECT_TIMEOUT: 'connection timed out',
  CERT_HAS_EXPIRED: 'TLS certificate expired',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'TLS certificate is self-signed',
  SELF_SIGNED_CERT_IN_CHAIN: 'TLS certificate chain is not trusted',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'TLS certificate chain is not trusted',
  ERR_TLS_CERT_ALTNAME_INVALID: 'TLS certificate does not match the host',
};

function networkReason(err: unknown): string {
  // fetch wraps the cause, sometimes twice (AggregateError for dual-stack hosts).
  let e: unknown = err;
  for (let depth = 0; depth < 4 && e; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') {
      if (NETWORK_REASONS[code]) return NETWORK_REASONS[code];
      if (/^[A-Z0-9_]{3,40}$/.test(code)) return `network error (${code})`;
    }
    const errors = (e as { errors?: unknown[] }).errors;
    e = (e as { cause?: unknown }).cause ?? (Array.isArray(errors) ? errors[0] : undefined);
  }
  return 'network error';
}

async function readBody(res: Response, limit: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  return Buffer.concat(chunks).toString('utf8');
}

export async function runCheck(check: CheckConfig): Promise<CheckResult> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), check.timeoutMs);
  try {
    const res = await fetch(check.url, {
      method: check.method,
      headers: check.headers,
      body: check.body !== null && check.method !== 'GET' && check.method !== 'HEAD' ? check.body : undefined,
      signal: controller.signal,
      redirect: 'follow',
    });
    const status = res.status;
    if (!statusMatches(check.expect.status, status)) {
      await res.body?.cancel().catch(() => {});
      return { result: 'fail', latencyMs: elapsed(), reason: `status ${status}`, status };
    }
    if (check.expect.bodyIncludes !== null) {
      const body = await readBody(res, MAX_BODY_BYTES);
      if (!body.includes(check.expect.bodyIncludes)) {
        return { result: 'fail', latencyMs: elapsed(), reason: `status ${status}, but the body does not include the expected text`, status };
      }
    } else {
      await res.body?.cancel().catch(() => {});
    }
    const latencyMs = elapsed();
    if (latencyMs > check.slowMs) {
      return { result: 'slow', latencyMs, reason: `status ${status}, slower than ${check.slowMs} ms`, status };
    }
    return { result: 'ok', latencyMs, reason: `status ${status}`, status };
  } catch (err) {
    const latencyMs = elapsed();
    if (controller.signal.aborted) {
      return { result: 'fail', latencyMs, reason: `timed out after ${check.timeoutMs} ms`, status: null };
    }
    return { result: 'fail', latencyMs, reason: networkReason(err), status: null };
  } finally {
    clearTimeout(timer);
  }
}
