// Load and validate pinger.config.json. Errors name the field and never print
// a value that came out of the environment.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { AssetError } from './assets.ts';
import { LogoError, loadLogo, type Logo } from './logo.ts';
import { ThemeError, loadCustomCss, parseTheme, type ThemeConfig } from './theme.ts';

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
  /** How this check appears on the public status page. Null means it never appears there. */
  public: { name: string; group: string | null } | null;
}

/** The public status page. Every field here is meant to be shown to anyone. */
export interface PublicConfig {
  title: string;
  description: string | null;
  /** The product's own site, http or https, normalised. */
  url: string | null;
  liveStates: boolean;
  attribution: boolean;
  /** A CSS hex colour, lowercase, or null. */
  accent: string | null;
  /** The logo, read from a local file when the config was loaded. Its bytes are public. Where the file lives is not kept. */
  logo: Logo | null;
  /** Colours and fonts. Null means the built-in look. The state colours are never part of it. */
  theme: ThemeConfig | null;
  /** The owner's stylesheet, as text, read from a local file when the config was loaded. Where the file lives is not kept. */
  customCss: string | null;
  /** The address of the status page itself, for the link in a notice. Null means notices carry no link. */
  pageUrl: string | null;
  subscribers: SubscribersConfig;
}

/** Email subscribers of the public page. Off unless the owner switches it on. */
export interface SubscribersConfig {
  enabled: boolean;
  /** The name of the Molted list that holds the subscribers. */
  listName: string;
  /** How long a published update waits before its notices are queued. `undo` cancels them in that time. */
  holdSeconds: number;
  noticesPerHour: number;
  noticesPerDay: number;
  /** How many subscribe attempts may reach Molted. Each can cost one confirmation email. */
  confirmationsPerHour: number;
  confirmationsPerDay: number;
  /**
   * What stays free for the owner's alerts, of what Molted says the workspace may still send
   * in the hour, the day and the month. Notices and confirmations stop while fewer would be left.
   */
  alertReserveHour: number;
  alertReserveDay: number;
  alertReserveMonth: number;
  /**
   * The address confirmations and notices are sent from, lowercase. Null means the mailbox
   * `setup` made for the page on a workspace the pinger signed up, else the alert mailbox.
   * It is visible to subscribers in their mail, and it is still not on the public page.
   */
  mailbox: string | null;
  /** The sender name of that mailbox when `setup` creates it. Null means the page title. */
  senderName: string | null;
}

/**
 * Defaults for the subscriber budgets. Molted's Free plan allows 40 emails an hour and 100
 * a day for the whole workspace, and the monitor's own alerts are capped at
 * `limits.maxEmailsPerDay` (default 30). 10 + 50 + 30 is 90 of 100 a day, and 5 + 20 is 25
 * of 40 an hour, so the alerts keep at least 15 an hour whatever the form and the notice
 * queue do. See docs/design.md, "Subscribers".
 */
const SUBSCRIBER_NUMBERS = {
  holdSeconds: { def: 120, min: 0, max: 3_600 },
  noticesPerHour: { def: 20, min: 1, max: 10_000 },
  noticesPerDay: { def: 50, min: 1, max: 100_000 },
  confirmationsPerHour: { def: 5, min: 1, max: 1_000 },
  confirmationsPerDay: { def: 10, min: 1, max: 10_000 },
  alertReserveHour: { def: 5, min: 0, max: 10_000 },
  alertReserveDay: { def: 10, min: 0, max: 100_000 },
  alertReserveMonth: { def: 20, min: 0, max: 1_000_000 },
} as const;
type SubscriberNumber = keyof typeof SUBSCRIBER_NUMBERS;

export interface Config {
  alertTo: string;
  /**
   * The address the owner's alerts are sent from and whose threads are read for reply
   * commands, lowercase. Null means the default mailbox of the Molted workspace. Private.
   */
  mailbox: string | null;
  limits: { maxEmailsPerDay: number };
  checks: CheckConfig[];
  /** Null means there is no public page and no public listener. */
  public: PublicConfig | null;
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
const CHECK_KEYS = new Set(['id', 'name', 'url', 'method', 'headers', 'body', 'expect', 'public', ...TUNABLE_KEYS]);
const HEX_COLOUR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const ENV_REF = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
// A mailbox address in Molted: a plain local part and a host name with a dot. No display
// name, no quotes, no list. Molted compares addresses without regard to case.
const MAILBOX_ADDRESS = /^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * One of the two sender addresses, lowercase, or null when the field is absent. Taken as
 * written: `${env:NAME}` is not resolved, because a sender address is not a secret and one
 * read from the environment would be treated as one everywhere else.
 */
function senderAddress(raw: unknown, field: string): string | null {
  if (raw === undefined) return null;
  const a = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (a.length > 254 || !MAILBOX_ADDRESS.test(a)) fail(field, 'must be one email address, such as status@updates.example.com');
  return a;
}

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

/** One line of visible text. No control characters, so nothing can break out of a line. */
function oneLine(raw: unknown, max: number, field: string): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > max || /[\u0000-\u001f\u007f]/.test(raw)) {
    fail(field, `must be one line of text, at most ${max} characters`);
  }
  return raw.trim();
}

/**
 * The `public` section. Its values are public by declaration and are taken as written:
 * `${env:NAME}` is never resolved here, so no secret can arrive through them.
 */
/** An http or https address without userinfo, normalised. Used for the two addresses the public section may carry. */
function publicUrl(value: unknown, field: string): string | null {
  if (value === undefined) return null;
  const problem = 'must be an http or https URL without a username or password';
  if (typeof value !== 'string' || value.length > 2000 || /[\s\u0000-\u001f\u007f"'<>`\\]/.test(value)) fail(field, problem);
  let parsed: URL | null = null;
  try {
    parsed = new URL(value);
  } catch {
    parsed = null;
  }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) fail(field, problem);
  return parsed.href;
}

function parseSubscribers(raw: unknown, title: string): SubscribersConfig {
  const given = raw === undefined ? {} : raw;
  if (!isObject(given)) fail('public.subscribers', 'must be an object');
  noUnknownKeys(given, ['enabled', 'listName', 'mailbox', 'senderName', ...Object.keys(SUBSCRIBER_NUMBERS)], 'public.subscribers.');
  if (given.enabled !== undefined && typeof given.enabled !== 'boolean') fail('public.subscribers.enabled', 'must be true or false');
  const number = (key: SubscriberNumber): number => {
    const t = SUBSCRIBER_NUMBERS[key];
    const v = given[key];
    if (v === undefined) return t.def;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < t.min || v > t.max) fail(`public.subscribers.${key}`, `must be a whole number from ${t.min} to ${t.max}`);
    return v;
  };
  const out: SubscribersConfig = {
    enabled: given.enabled === true,
    listName: given.listName === undefined ? `${title} updates` : oneLine(given.listName, 100, 'public.subscribers.listName'),
    holdSeconds: number('holdSeconds'),
    noticesPerHour: number('noticesPerHour'),
    noticesPerDay: number('noticesPerDay'),
    confirmationsPerHour: number('confirmationsPerHour'),
    confirmationsPerDay: number('confirmationsPerDay'),
    alertReserveHour: number('alertReserveHour'),
    alertReserveDay: number('alertReserveDay'),
    alertReserveMonth: number('alertReserveMonth'),
    mailbox: senderAddress(given.mailbox, 'public.subscribers.mailbox'),
    senderName: given.senderName === undefined ? null : oneLine(given.senderName, 100, 'public.subscribers.senderName'),
  };
  if (out.noticesPerHour > out.noticesPerDay) fail('public.subscribers.noticesPerHour', 'must not be larger than noticesPerDay');
  if (out.confirmationsPerHour > out.confirmationsPerDay) fail('public.subscribers.confirmationsPerHour', 'must not be larger than confirmationsPerDay');
  return out;
}

function parsePublic(raw: unknown, dir: string | undefined): PublicConfig {
  if (!isObject(raw)) fail('public', 'must be an object');
  noUnknownKeys(raw, ['title', 'description', 'url', 'pageUrl', 'liveStates', 'attribution', 'accent', 'logo', 'theme', 'customCss', 'subscribers'], 'public.');
  const title = oneLine(raw.title, 80, 'public.title');
  const description = raw.description === undefined ? null : oneLine(raw.description, 300, 'public.description');
  const url = publicUrl(raw.url, 'public.url');
  const pageUrl = publicUrl(raw.pageUrl, 'public.pageUrl');
  const subscribers = parseSubscribers(raw.subscribers, title);

  const flag = (key: 'liveStates' | 'attribution'): boolean => {
    const v = raw[key];
    if (v === undefined) return true;
    if (typeof v !== 'boolean') fail(`public.${key}`, 'must be true or false');
    return v;
  };

  let accent: string | null = null;
  if (raw.accent !== undefined) {
    if (typeof raw.accent !== 'string' || !HEX_COLOUR.test(raw.accent)) fail('public.accent', 'must be a hex colour such as "#7c3aed"');
    accent = raw.accent.toLowerCase();
  }
  // The logo is a file beside the config, never an address. A bad one stops the start with
  // an error that names the field, instead of a broken image on a live page.
  let logo: Logo | null = null;
  if (raw.logo !== undefined) {
    try {
      logo = loadLogo(raw.logo, dir);
    } catch (err) {
      fail('public.logo', err instanceof LogoError ? err.message : 'could not be read');
    }
  }
  // The theme and the stylesheet. Like the logo, a bad one stops the start with the field's name.
  let theme: ThemeConfig | null = null;
  if (raw.theme !== undefined) {
    try {
      theme = parseTheme(raw.theme, dir);
    } catch (err) {
      if (err instanceof ThemeError) fail(err.field, err.message);
      fail('public.theme', 'could not be read');
    }
  }
  let customCss: string | null = null;
  if (raw.customCss !== undefined) {
    try {
      customCss = loadCustomCss(raw.customCss, dir);
    } catch (err) {
      fail('public.customCss', err instanceof AssetError ? err.message : 'could not be read');
    }
  }
  return { title, description, url, liveStates: flag('liveStates'), attribution: flag('attribution'), accent, logo, theme, customCss, pageUrl, subscribers };
}

/**
 * `opts.dir` is the directory of the config file. `public.logo` is the one field that names
 * a file, and its path is relative to that directory.
 */
export function parseConfig(raw: unknown, env: Env, opts: { dir?: string } = {}): Config {
  if (!isObject(raw)) throw new ConfigError('config must be a JSON object');
  noUnknownKeys(raw, ['alertTo', 'mailbox', 'defaults', 'limits', 'checks', 'public'], '');
  const pub = raw.public === undefined ? null : parsePublic(raw.public, opts.dir);

  if (typeof raw.alertTo !== 'string' || !EMAIL.test(raw.alertTo)) fail('alertTo', 'must be one email address');
  const alertTo = raw.alertTo;
  const mailbox = senderAddress(raw.mailbox, 'mailbox');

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
  const seenPublic = new Set<string>();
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

    let shown: CheckConfig['public'] = null;
    if (c.public !== undefined) {
      if (!isObject(c.public)) fail(`${f}.public`, 'must be an object');
      if (!pub) fail(`${f}.public`, 'needs the top-level public section');
      noUnknownKeys(c.public, ['name', 'group'], `${f}.public.`);
      shown = {
        name: oneLine(c.public.name, 100, `${f}.public.name`),
        group: c.public.group === undefined ? null : oneLine(c.public.group, 60, `${f}.public.group`),
      };
      const key = JSON.stringify([shown.group, shown.name]);
      if (seenPublic.has(key)) fail(`${f}.public.name`, 'must be unique within its group, and another check already uses it');
      seenPublic.add(key);
    }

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
      public: shown,
    };
  });

  // A page with nothing on it could only say "all is well" about nothing.
  if (pub && seenPublic.size === 0) fail('public', 'needs at least one check with a public block');

  return { alertTo, mailbox, limits: { maxEmailsPerDay: cap }, checks, public: pub };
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
  return parseConfig(raw, env, { dir: dirname(resolve(path)) });
}

/**
 * The reserved part of an address that can never receive mail, or null. The names are the
 * ones set aside for documentation and testing: example.com, example.net and example.org with
 * everything under them, and the top-level names .example, .test, .invalid and .localhost.
 * This knows nothing about any other address: a typo on a real domain passes.
 */
export function reservedMailDomain(address: string): string | null {
  const domain = address.slice(address.lastIndexOf('@') + 1).trim().toLowerCase().replace(/\.$/, '');
  if (domain === 'localhost') return 'localhost';
  const second = /(?:^|\.)(example\.(?:com|net|org))$/.exec(domain);
  if (second) return second[1]!;
  const top = /\.(example|test|invalid|localhost)$/.exec(domain);
  return top ? `.${top[1]}` : null;
}

/** What `setup`, `doctor` and `check` say about an alert address nobody reads. One wording for all three. */
export function unreadAddressText(address: string): string | null {
  const reserved = reservedMailDomain(address);
  return reserved === null ? null : `Mail to that address reaches nobody, because ${reserved} is reserved for examples and tests. No alert sent there will ever be read.`;
}

export const REAL_ALERT_TO = 'Ask the developer which address should get the alerts, set it as alertTo in pinger.config.json, restart the monitor and run setup again. Setup then sends one test alert there.';

/** Something in a valid config that works and is probably not what the owner wants. Never an error. */
export interface ConfigWarning {
  field: string;
  message: string;
  do: string;
}

export function configWarnings(config: Config): ConfigWarning[] {
  const warnings: ConfigWarning[] = [];
  const unread = unreadAddressText(config.alertTo);
  if (unread) warnings.push({ field: 'alertTo', message: `Mail to ${config.alertTo} reaches nobody, because ${reservedMailDomain(config.alertTo)} is reserved for examples and tests. No alert sent there will ever be read.`, do: REAL_ALERT_TO });
  if (config.public?.subscribers.enabled === true && config.public.pageUrl === null) {
    warnings.push({
      field: 'public.pageUrl',
      message: 'Email subscribers are switched on and public.pageUrl is not set, so the notices carry no link to the status page.',
      do: 'Set public.pageUrl in pinger.config.json to the address visitors open the status page at, and restart the monitor. Leave it out while that address does not exist yet, and never make one up.',
    });
  }
  return warnings;
}
