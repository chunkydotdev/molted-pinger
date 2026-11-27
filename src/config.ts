// Load and validate pinger.config.json. Errors name the field and never print
// a value that came out of the environment.
import { readFileSync } from 'node:fs';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface StatusRange {
  from: number;
  to: number;
}

export interface CheckConfig {
  id: string;
  name: string;
  /** Resolved. Never log or display this. */
  url: string;
  /** The url as written in the config, with userinfo and query removed. Safe to show. */
  displayUrl: string;
  method: string;
  /** Resolved values. Never log or display these. */
  headers: Record<string, string>;
  /** Resolved. Never log or display this. */
  body: string | null;
  expect: { status: StatusRange[]; bodyIncludes: string | null };
  intervalSeconds: number;
  timeoutMs: number;
  slowMs: number;
  failAfter: number;
  recoverAfter: number;
  slowAfter: number;
  remindEveryMinutes: number;
}

export interface Config {
  alertTo: string;
  limits: { maxEmailsPerDay: number };
  checks: CheckConfig[];
}

type Env = Record<string, string | undefined>;

const TUNABLES = {
  intervalSeconds: { def: 60, min: 10, max: 86_400 },
  timeoutMs: { def: 10_000, min: 100, max: 120_000 },
  slowMs: { def: 2_000, min: 1, max: 120_000 },
  failAfter: { def: 3, min: 1, max: 100 },
  recoverAfter: { def: 2, min: 1, max: 100 },
  slowAfter: { def: 3, min: 1, max: 100 },
  // 0 turns reminders off. Under 15 minutes they would run into Molted's 10 minute cooldown.
  remindEveryMinutes: { def: 360, min: 15, max: 10_080, zeroOk: true },
} as const;
type Tunable = keyof typeof TUNABLES;
const TUNABLE_KEYS = Object.keys(TUNABLES) as Tunable[];

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const CHECK_KEYS = new Set(['id', 'name', 'url', 'method', 'headers', 'body', 'expect', ...TUNABLE_KEYS]);
const ENV_REF = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function fail(field: string, problem: string): never {
  throw new ConfigError(`${field} ${problem}`);
}

function noUnknownKeys(obj: Record<string, unknown>, allowed: Set<string> | string[], prefix: string): void {
  const set = allowed instanceof Set ? allowed : new Set(allowed);
  for (const k of Object.keys(obj)) {
    if (!set.has(k)) fail(`${prefix}${k}`, 'is not a known field');
  }
}

/** Replace ${env:NAME}. The error names the field and the variable, never a value. */
function resolveEnv(template: string, env: Env, field: string): string {
  return template.replace(ENV_REF, (_m, name: string) => {
    const v = env[name];
    if (v === undefined || v === '') {
      fail(field, `needs the environment variable ${name}, which is not set`);
    }
    return v;
  });
}

function tunable(raw: unknown, key: Tunable, field: string): number | undefined {
  if (raw === undefined) return undefined;
  const t = TUNABLES[key];
  const zeroOk = 'zeroOk' in t && t.zeroOk && raw === 0;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || (!zeroOk && (raw < t.min || raw > t.max))) {
    fail(field, `must be a whole number from ${t.min} to ${t.max}${'zeroOk' in t ? ', or 0 for off' : ''}`);
  }
  return raw;
}

function parseStatus(raw: unknown, field: string): StatusRange[] {
  if (raw === undefined) return [{ from: 200, to: 299 }];
  if (!Array.isArray(raw) || raw.length === 0) fail(field, 'must be a list of status codes or ranges such as "2xx"');
  return raw.map((item, i) => {
    if (typeof item === 'number' && Number.isInteger(item) && item >= 100 && item <= 599) return { from: item, to: item };
    if (typeof item === 'string') {
      const range = /^([1-5])xx$/i.exec(item);
      if (range) return { from: Number(range[1]) * 100, to: Number(range[1]) * 100 + 99 };
      if (/^[1-5][0-9][0-9]$/.test(item)) return { from: Number(item), to: Number(item) };
    }
    return fail(`${field}[${i}]`, 'must be a status code from 100 to 599 or a range such as "2xx"');
  });
}

export function statusMatches(ranges: StatusRange[], status: number): boolean {
  return ranges.some((r) => status >= r.from && status <= r.to);
}

/** The url as written, without userinfo, query or fragment. ${env:} references stay as written. */
function displayUrlOf(template: string): string {
  return template
    .replace(/[?#].*$/s, '')
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, '$1');
}

export function parseConfig(raw: unknown, env: Env): Config {
  if (!isObject(raw)) throw new ConfigError('config must be a JSON object');
  noUnknownKeys(raw, ['alertTo', 'defaults', 'limits', 'checks'], '');

  if (typeof raw.alertTo !== 'string' || !EMAIL.test(raw.alertTo)) fail('alertTo', 'must be one email address');
  const alertTo = raw.alertTo;

  const defaultsRaw = raw.defaults ?? {};
  if (!isObject(defaultsRaw)) fail('defaults', 'must be an object');
  noUnknownKeys(defaultsRaw, TUNABLE_KEYS, 'defaults.');
  const defaults = {} as Record<Tunable, number>;
  for (const key of TUNABLE_KEYS) {
    defaults[key] = tunable(defaultsRaw[key], key, `defaults.${key}`) ?? TUNABLES[key].def;
  }

  const limitsRaw = raw.limits ?? {};
  if (!isObject(limitsRaw)) fail('limits', 'must be an object');
  noUnknownKeys(limitsRaw, ['maxEmailsPerDay'], 'limits.');
  const cap = limitsRaw.maxEmailsPerDay ?? 30;
  if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < 1 || cap > 1000) {
    fail('limits.maxEmailsPerDay', 'must be a whole number from 1 to 1000');
  }

  if (!Array.isArray(raw.checks) || raw.checks.length === 0) fail('checks', 'must be a list with at least one check');
  const seen = new Set<string>();
  const checks = raw.checks.map((c: unknown, i: number): CheckConfig => {
    const f = `checks[${i}]`;
    if (!isObject(c)) fail(f, 'must be an object');
    noUnknownKeys(c, CHECK_KEYS, `${f}.`);

    if (typeof c.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(c.id)) {
      fail(`${f}.id`, 'must be a slug of lowercase letters, digits and dashes, at most 63 characters');
    }
    if (seen.has(c.id)) fail(`${f}.id`, 'must be unique, and another check already uses it');
    seen.add(c.id);

    if (typeof c.name !== 'string' || !c.name.trim() || c.name.length > 100 || /[\r\n]/.test(c.name)) {
      fail(`${f}.name`, 'must be one line of text, at most 100 characters');
    }

    if (typeof c.url !== 'string') fail(`${f}.url`, 'must be an http or https URL');
    const url = resolveEnv(c.url, env, `${f}.url`);
    let parsed: URL | null = null;
    try {
      parsed = new URL(url);
    } catch {
      parsed = null;
    }
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) fail(`${f}.url`, 'must be an http or https URL');

    const method = c.method === undefined ? 'GET' : c.method;
    if (typeof method !== 'string' || !METHODS.includes(method.toUpperCase())) fail(`${f}.method`, `must be one of ${METHODS.join(', ')}`);

    const headers: Record<string, string> = {};
    if (c.headers !== undefined) {
      if (!isObject(c.headers)) fail(`${f}.headers`, 'must be an object of header names to values');
      for (const [name, value] of Object.entries(c.headers)) {
        if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) fail(`${f}.headers`, 'has a name that is not a valid header name');
        if (typeof value !== 'string') fail(`${f}.headers.${name}`, 'must be a string');
        const resolved = resolveEnv(value, env, `${f}.headers.${name}`);
        if (/[\r\n]/.test(resolved)) fail(`${f}.headers.${name}`, 'must not contain a line break');
        headers[name] = resolved;
      }
    }

    let body: string | null = null;
    if (c.body !== undefined) {
      if (typeof c.body !== 'string') fail(`${f}.body`, 'must be a string');
      body = resolveEnv(c.body, env, `${f}.body`);
    }

    const expectRaw = c.expect ?? {};
    if (!isObject(expectRaw)) fail(`${f}.expect`, 'must be an object');
    noUnknownKeys(expectRaw, ['status', 'bodyIncludes'], `${f}.expect.`);
    const status = parseStatus(expectRaw.status, `${f}.expect.status`);
    const bodyIncludes = expectRaw.bodyIncludes;
    if (bodyIncludes !== undefined && (typeof bodyIncludes !== 'string' || !bodyIncludes)) fail(`${f}.expect.bodyIncludes`, 'must be a non-empty string');

    const t = {} as Record<Tunable, number>;
    for (const key of TUNABLE_KEYS) t[key] = tunable(c[key], key, `${f}.${key}`) ?? defaults[key];

    return {
      id: c.id,
      name: c.name.trim(),
      url,
      displayUrl: displayUrlOf(c.url),
      method: method.toUpperCase(),
      headers,
      body,
      expect: { status, bodyIncludes: bodyIncludes ?? null },
      ...t,
    };
  });

  return { alertTo, limits: { maxEmailsPerDay: cap }, checks };
}

export function loadConfig(path: string, env: Env): Config {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new ConfigError(`cannot read the config file at ${path}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // The parser's own message can quote file content, so it is not passed on.
    throw new ConfigError(`the config file at ${path} is not valid JSON`);
  }
  return parseConfig(raw, env);
}
