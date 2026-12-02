#!/usr/bin/env node
// Command entry: setup, doctor, run, check, test-alert, incident.
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runCheck } from './checker.ts';
import { ConfigError, configWarnings, loadConfig, type Config } from './config.ts';
import { Monitor } from './daemon.ts';
import { log } from './log.ts';
import { MoltedClient, MoltedError, VERSION, resolveBaseUrl } from './molted.ts';
import { Notifier } from './notifier.ts';
import { describePost, publishPost, undoPost, updatePost, type PostResult } from './posts.ts';
import { buildPublicStatus, pageStyleOf, startPublicServer } from './public.ts';
import { ReplyPoller } from './replies.ts';
import { STARTED_KEY, BindRefusedError, assertBindAllowed, buildStatus, startServer, type RunningServer } from './server.ts';
import { HEARTBEAT_KEY, resolveApiKey, runDoctor, runSetup } from './setup.ts';
import { Store } from './store.ts';
import { Subscribers, noticePlanText, noticesLive, retireNotices, subscribersEnabled, undoNoticeText } from './subscribers.ts';

const USAGE = `molted-pinger ${VERSION}

Usage: node src/cli.ts <command> [options]

Commands
  setup --email <address>   Get a Molted key and make sending work. Safe to re-run. Prints JSON.
        [--name <name>]     The developer's name for the Molted account. Default is the part of the address before the @.
        [--wait]            Keep polling until the person has done their step (10 minutes at most).
        [--wait-timeout <seconds>]
        With public.subscribers.enabled in the config, setup also creates the subscriber list,
        the confirmation template and the journey that sends it. Safe to re-run as well.
  doctor                    Read-only report: Molted, config, checks, daemon, outbox, subscribers. Prints JSON.
  run                       The monitor: scheduler, alerts, reply reader, status page.
                            With a "public" section in the config, also the public status page.
  check [--json]            Run every check once and print the results. Sends nothing.
  test-alert [--json]       Send one test alert to alertTo.

Publishing to the public status page. Nothing is ever posted automatically. These print JSON.
  incident publish --check <id> [--check <id>] [--impact outage|degraded] [--title <text>] [--text <text>]
                            Post an incident for one or more public checks. Without --impact it is taken
                            from the check's open monitor incident, if there is one.
  incident update <post id> [--status investigating|identified|monitoring] --text <text>
                            Add an update to an open post. The default status is identified.
  incident resolve <post id> [--text <text>]
                            Close a post.
  incident undo <post id>   Take back the newest update of a post, or the whole post when it has only one.
                            Email notices that were not sent yet are cancelled. A sent one cannot be recalled.
  incident list [--json] [--all]
                            Open posts and the ones resolved in the last 14 days. --all for every post.

Exit codes for setup and doctor: 0 ready, 2 waiting on a person, 1 error.
Exit codes for incident: 0 done, 1 nothing was posted (the JSON says why in "error" and "message").

Environment
  MOLTED_API_KEY     Use an existing Molted workspace instead of signing up.
  MOLTED_USER_NAME   The developer's full name for the Molted account at sign-up. --name wins.
  PINGER_CONFIG      Config file. Default ./pinger.config.json
  PINGER_DATA_DIR    Database and credentials. Default ./data
  PINGER_HOST        Bind address. Default 127.0.0.1
  PINGER_PORT        Port. Default 8377
  PINGER_PASSWORD    Required for any bind address other than loopback.
  PINGER_PUBLIC_HOST Bind address of the public status page. Default 127.0.0.1
  PINGER_PUBLIC_PORT Port of the public status page. Default 8378. Used only with a "public" section.
  PINGER_TRUST_PROXY Set to 1 only when the public page is reached through a proxy you run, such as the
                     Cloudflare Tunnel. The subscribe box then limits each visitor by the address the
                     proxy reports. Leave it unset on a listener that can be reached directly.
  MOLTED_BASE_URL    Only for testing against a stand-in for Molted, such as the fake server of this
                     repository. Leave it unset for a real install. Default https://mailbox.molted.email
                     While it is set, setup and doctor say so in a step named molted_base_url.

Agents: read AGENTS.md for the whole setup.
`;

const env = process.env;
const configPath = resolve(env.PINGER_CONFIG || 'pinger.config.json');
const dataDir = resolve(env.PINGER_DATA_DIR || 'data');

function out(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

function flag(args: string[], name: string): boolean {
  return args.includes(name);
}

function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i >= 0) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : undefined;
}

/** Load the config or print why not. The message names the field, never a resolved value. */
function requireConfig(json: boolean): Config | null {
  try {
    return loadConfig(configPath, env);
  } catch (err) {
    const message = err instanceof ConfigError ? err.message : 'the config could not be loaded';
    if (json) out({ error: 'config_invalid', message });
    process.stderr.write(`Config error. ${message}\n`);
    return null;
  }
}

function requireClient(json: boolean): MoltedClient | null {
  const key = resolveApiKey(env, dataDir);
  if (!key) {
    const message = 'No Molted key. Run `node --env-file-if-exists=.env src/cli.ts setup --email <address>` first, or set MOLTED_API_KEY.';
    if (json) out({ error: 'no_credentials', message });
    process.stderr.write(message + '\n');
    return null;
  }
  return new MoltedClient({ baseUrl: resolveBaseUrl(env), apiKey: key.apiKey });
}

async function cmdSetup(args: string[]): Promise<number> {
  const email = option(args, '--email');
  const name = option(args, '--name');
  const timeout = Number(option(args, '--wait-timeout'));
  // No config file yet is fine on a first run. A file that is there and does not load is an
  // error that setup reports: it never carries on as if the file were not there.
  let config: Config | null = null;
  let configError: string | undefined;
  if (existsSync(configPath)) {
    try {
      config = loadConfig(configPath, env);
    } catch (err) {
      configError = err instanceof ConfigError ? err.message : 'the config could not be loaded';
    }
  }
  const { report, exitCode } = await runSetup({
    email, name, alertTo: config?.alertTo ?? email, config, ...(configError ? { configError } : {}), env, dataDir,
    wait: flag(args, '--wait') || Number.isFinite(timeout) && timeout > 0,
    ...(Number.isFinite(timeout) && timeout > 0 ? { waitTimeoutMs: timeout * 1000 } : {}),
  });
  out(report);
  return exitCode;
}

async function cmdDoctor(): Promise<number> {
  const { report, exitCode } = await runDoctor({ env, dataDir, configPath });
  out(report);
  return exitCode;
}

async function cmdCheck(args: string[]): Promise<number> {
  const json = flag(args, '--json');
  const config = requireConfig(json);
  if (!config) return 1;
  const results = await Promise.all(config.checks.map(async (c) => ({ id: c.id, name: c.name, url: c.displayUrl, ...(await runCheck(c)) })));
  // Things that work and are probably not meant, such as an alert address nobody reads. They
  // never change the exit code.
  const warnings = configWarnings(config);
  for (const w of warnings) process.stderr.write(`Warning. ${w.message} ${w.do}\n`);
  if (json) {
    out({ results, ...(warnings.length > 0 ? { warnings } : {}) });
  } else {
    for (const r of results) process.stdout.write(`${r.result.padEnd(4)}  ${String(r.latencyMs).padStart(6)} ms  ${r.id.padEnd(20)}  ${r.reason}\n`);
  }
  return results.some((r) => r.result === 'fail') ? 1 : 0;
}

async function cmdTestAlert(args: string[]): Promise<number> {
  const json = flag(args, '--json');
  const config = requireConfig(json);
  if (!config) return 1;
  const molted = requireClient(json);
  if (!molted) return 1;
  const store = new Store(join(dataDir, 'pinger.db'));
  try {
    const answer = await new Notifier({ config, store, molted }).sendTest(`manual-${Date.now()}`);
    const sent = answer.status !== 'blocked';
    const message = sent
      ? `Molted accepted a test alert to ${config.alertTo} (${answer.status}).`
      : `Molted blocked the test alert (${answer.reason ?? 'no reason given'}).${answer.reason === 'cooldown' ? ' A test alert went out less than ten minutes ago.' : ' Run doctor for details.'}`;
    if (json) out({ sent, status: answer.status, reason: answer.reason ?? null, to: config.alertTo, message });
    else process.stdout.write(message + '\n');
    return sent ? 0 : 1;
  } catch (err) {
    const message = err instanceof MoltedError ? err.message : 'the test alert failed';
    if (json) out({ sent: false, error: message });
    process.stderr.write(message + '\n');
    return 1;
  } finally {
    store.close();
  }
}

/** Every value of an option that may be given more than once: `--check a --check b`, `--check=a`. */
function options(args: string[], name: string): string[] {
  const values: string[] = [];
  args.forEach((a, i) => {
    if (a === name && args[i + 1] !== undefined) values.push(args[i + 1]!);
    else if (a.startsWith(`${name}=`)) values.push(a.slice(name.length + 1));
  });
  return values;
}

const INCIDENT_USAGE = 'Usage: incident publish --check <id> [--impact outage|degraded] [--title <text>] [--text <text>], incident update <post id> [--status <status>] --text <text>, incident resolve <post id> [--text <text>], incident undo <post id>, incident list [--json] [--all].';

/**
 * `incident publish | update | resolve | list`. It writes to the same database the daemon
 * reads, in one transaction per command, and needs no Molted key: nothing is sent.
 */
function cmdIncident(args: string[]): number {
  const [sub, ...rest] = args;
  const refuse = (error: string, message: string): number => {
    out({ ok: false, error, message });
    process.stderr.write(message + '\n');
    return 1;
  };
  let loaded: { config: Config; store: Store } | null = null;
  const answer = (r: PostResult): number => {
    if (!r.ok) return refuse(r.error, r.message);
    // With subscribers on: when the notices leave and to how many people. Without, nothing is said.
    // The count in it is the one the monitor last stored, given with its age. Nothing is asked of Molted here.
    const notices = loaded ? noticePlanText(loaded.config, loaded.store, r.update, 'cli', Date.now()) : '';
    out({ ok: true, post: describePost(r.post), ...(notices ? { notices } : {}) });
    return 0;
  };
  if (sub !== 'publish' && sub !== 'update' && sub !== 'resolve' && sub !== 'undo' && sub !== 'list') return refuse('usage', INCIDENT_USAGE);

  let config: Config;
  try {
    config = loadConfig(configPath, env);
  } catch (err) {
    return refuse('config_invalid', `Config error. ${err instanceof ConfigError ? err.message : 'the config could not be loaded'}`);
  }
  const store = new Store(join(dataDir, 'pinger.db'));
  loaded = { config, store };
  try {
    const now = Date.now();
    if (sub === 'list') {
      const DAY = 86_400_000;
      const posts = [...store.openPosts(), ...store.resolvedPosts(flag(rest, '--all') ? -1 : now - 14 * DAY, flag(rest, '--all') ? 100_000 : 50)];
      if (flag(rest, '--json')) {
        out({ posts: posts.map(describePost) });
      } else if (posts.length === 0) {
        process.stdout.write('No posts.\n');
      } else {
        for (const p of posts) {
          const d = describePost(p);
          process.stdout.write(`${p.publicId}  ${(p.resolvedAt === null ? 'open' : 'resolved').padEnd(8)}  ${String(d.status).padEnd(13)}  ${p.impact.padEnd(8)}  ${p.title}  (${p.components.map((c) => c.name).join(', ')})\n`);
        }
      }
      return 0;
    }
    if (sub === 'publish') {
      const checkIds = options(rest, '--check').flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);
      if (checkIds.length === 0) return refuse('check_required', 'Name the affected check with --check <id>. It has to be a check with a public block.');
      return answer(publishPost(store, config, { checkIds, impact: option(rest, '--impact'), title: option(rest, '--title'), text: option(rest, '--text'), now, source: 'cli' }));
    }
    const publicId = rest[0];
    if (!publicId || publicId.startsWith('--')) return refuse('id_required', `Give the id of the post first. Run incident list to see the open ones. ${INCIDENT_USAGE}`);
    if (sub === 'undo') {
      const done = undoPost(store, publicId);
      if (!done.ok) return refuse(done.error, done.message);
      const r = done.removed;
      out({
        ok: true, removed: { post: r.post.publicId, title: r.post.title, status: r.update.status, text: r.update.text, wholePost: r.removedPost, reopened: r.reopened },
        notices: { sent: r.run?.sent ?? 0, cancelled: r.cancelled, message: undoNoticeText(r) || 'Subscribers were not emailed about it.' },
      });
      return 0;
    }
    if (sub === 'resolve') return answer(updatePost(store, { publicId, status: 'resolved', text: option(rest, '--text'), now, source: 'cli', config }));
    const status = option(rest, '--status') ?? 'identified';
    if (status === 'resolved') return refuse('bad_status', 'The status of an update is investigating, identified or monitoring. Use incident resolve to close a post.');
    return answer(updatePost(store, { publicId, status, text: option(rest, '--text'), now, source: 'cli', config }));
  } finally {
    store.close();
  }
}

async function cmdRun(): Promise<number> {
  const host = env.PINGER_HOST ?? '127.0.0.1';
  const password = env.PINGER_PASSWORD || undefined;
  // First thing, before the config, the key or the network: never come up exposed.
  try {
    assertBindAllowed(host, password);
  } catch (err) {
    process.stderr.write(`${err instanceof BindRefusedError ? err.message : 'Bind refused.'}\n`);
    return 1;
  }
  const port = env.PINGER_PORT === undefined || env.PINGER_PORT === '' ? 8377 : Number(env.PINGER_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    process.stderr.write('PINGER_PORT must be a port number.\n');
    return 1;
  }
  const config = requireConfig(false);
  if (!config) return 1;
  // The public listener exists only when the config has a public section. Without one,
  // its variables are not even read.
  const publicHost = env.PINGER_PUBLIC_HOST || '127.0.0.1';
  const publicPort = env.PINGER_PUBLIC_PORT === undefined || env.PINGER_PUBLIC_PORT === '' ? 8378 : Number(env.PINGER_PUBLIC_PORT);
  if (config.public) {
    if (!Number.isInteger(publicPort) || publicPort < 0 || publicPort > 65535) {
      process.stderr.write('PINGER_PUBLIC_PORT must be a port number.\n');
      return 1;
    }
    if (publicPort !== 0 && publicPort === port) {
      process.stderr.write('PINGER_PUBLIC_PORT must differ from PINGER_PORT. The public page and the private page never share a listener.\n');
      return 1;
    }
  }
  const molted = requireClient(false);
  if (!molted) return 1;

  const store = new Store(join(dataDir, 'pinger.db'));
  const notifier = new Notifier({ config, store, molted });
  const monitor = new Monitor({ config, store, notifier });
  const poller = new ReplyPoller({ config, store, molted, notifier });
  monitor.closeOrphans();
  // Before any page is served: roll up the days that closed while nothing was running.
  monitor.maintain();

  store.setMeta(STARTED_KEY, Date.now());
  const server = await startServer({ host, port, password, status: () => buildStatus({ config, store, now: Date.now() }) });
  log('started', { url: server.url, checks: config.checks.length, auth: password ? 'basic' : 'none (loopback only)' });
  // Subscribers exist only when the owner switched them on. Otherwise nothing of them runs,
  // and whatever a past run left waiting is cancelled so it can never go out late.
  const subscribers = config.public && subscribersEnabled(config) ? new Subscribers({ config, store, molted, lastLook: () => poller.poll() }) : null;
  if (!subscribers) retireNotices(store, Date.now());
  let publicServer: RunningServer | null = null;
  if (config.public) {
    try {
      publicServer = await startPublicServer({
        host: publicHost, port: publicPort, status: () => buildPublicStatus({ config, store, now: Date.now() }),
        ...(config.public.logo ? { logo: config.public.logo } : {}),
        style: pageStyleOf(config.public),
        ...(subscribers ? { subscribe: { open: () => subscribers.open(), handle: (r) => subscribers.subscribe(r), trustProxy: env.PINGER_TRUST_PROXY === '1' } } : {}),
      });
    } catch {
      await server.close();
      store.close();
      process.stderr.write('The public status page could not listen on PINGER_PUBLIC_HOST and PINGER_PUBLIC_PORT. Is the port in use?\n');
      return 1;
    }
    log('public_started', { url: publicServer.url, components: config.checks.filter((c) => c.public).length, logo: config.public.logo ? 'yes' : 'no', theme: pageStyleOf(config.public) ? 'yes' : 'no', subscribers: subscribers ? (noticesLive(config, store) ? 'on' : 'on, waiting for setup') : 'off' });
  }

  const refreshMolted = async () => {
    try {
      const setup = await molted.getSetup();
      const blocking = setup.steps.find((s) => s.id === setup.next?.step);
      store.setMeta('molted_ready', { ready: setup.readyToSend, why: setup.readyToSend ? null : blocking?.why ?? setup.next?.do ?? 'Run doctor for details.', at: Date.now() });
      if (!setup.readyToSend) log('molted_not_ready', { step: setup.next?.step ?? null });
    } catch (err) {
      store.setMeta('molted_ready', { ready: false, why: err instanceof MoltedError ? err.message : 'Molted could not be reached.', at: Date.now() });
    }
  };

  let stopping = false;
  let busy = false;
  let lastFlush = 0;
  let lastPoll = 0;
  let lastMolted = 0;
  let lastStats = 0;
  const pollEvery = Math.max(15, Number(env.PINGER_REPLY_POLL_SECONDS) || 60) * 1000;
  const loop = setInterval(() => {
    if (busy || stopping) return;
    busy = true;
    void (async () => {
      const now = Date.now();
      try {
        if (now - lastMolted >= 10 * 60_000) {
          lastMolted = now;
          await refreshMolted();
        }
        await monitor.tick();
        if (now - lastFlush >= 5_000) {
          lastFlush = now;
          store.setMeta(HEARTBEAT_KEY, { at: now, pid: process.pid });
          await notifier.flush();
          // After the alerts, never before them: notices whose hold is over, as far as the budgets go.
          if (subscribers) await subscribers.tick();
        }
        if (now - lastPoll >= pollEvery) {
          lastPoll = now;
          const applied = await poller.poll();
          if (applied > 0) await notifier.flush();
        }
        if (subscribers && now - lastStats >= 10 * 60_000) {
          lastStats = now;
          await subscribers.refreshStats();
          subscribers.maintain();
        }
      } catch (err) {
        log('loop_error', { error: err instanceof Error ? err.name : 'error' });
      } finally {
        busy = false;
      }
    })();
  }, 1000);

  return new Promise<number>((resolveExit) => {
    const stop = (signal: string) => {
      if (stopping) return;
      stopping = true;
      clearInterval(loop);
      log('stopping', { signal });
      void Promise.all([server.close(), publicServer?.close()]).then(() => {
        const wait = setInterval(() => {
          if (busy) return;
          clearInterval(wait);
          // A clean stop says so, so that doctor does not report this process as running for
          // the 30 seconds its last sign of life would still count.
          store.setMeta(HEARTBEAT_KEY, { at: Date.now(), pid: process.pid, stopped: true });
          store.close();
          resolveExit(0);
        }, 50);
      });
    };
    process.on('SIGINT', () => stop('SIGINT'));
    process.on('SIGTERM', () => stop('SIGTERM'));
  });
}

async function main(): Promise<number> {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(USAGE);
    return 0;
  }
  if (command === '--version' || command === '-v') {
    process.stdout.write(VERSION + '\n');
    return 0;
  }
  switch (command) {
    case 'setup': return cmdSetup(args);
    case 'doctor': return cmdDoctor();
    case 'run': return cmdRun();
    case 'check': return cmdCheck(args);
    case 'test-alert': return cmdTestAlert(args);
    case 'incident': return cmdIncident(args);
    default:
      process.stderr.write(`Unknown command ${JSON.stringify(command.slice(0, 40))}.\n\n${USAGE}`);
      return 1;
  }
}

main().then(
  (code) => { process.exitCode = code; },
  (err: unknown) => {
    // Never print an unknown error object: it could carry a URL or a header.
    const kind = err instanceof Error ? err.name : 'error';
    const code = typeof (err as { code?: unknown } | null)?.code === 'string' ? (err as { code: string }).code : null;
    process.stderr.write(`molted-pinger failed (${kind}).\n`);
    // setup and doctor are read by agents as JSON. Whatever went wrong, they get a report: an
    // empty answer cannot be told apart from a command that never ran.
    const command = process.argv[2];
    if (command === 'setup' || command === 'doctor') {
      const database = code !== null && /SQLITE/i.test(code);
      const step = {
        id: 'internal', status: 'error', owner: 'agent',
        why: database
          ? `The ${command} command could not use its database in the data directory (${code}).`
          : `The ${command} command stopped on an unexpected fault (${kind}${code ? `, ${code}` : ''}) before it could finish.`,
        do: database
          ? 'Run it again in a few seconds. If it keeps failing, check that the data directory is writable and that pinger.db in it is not damaged.'
          : 'Run it again. If it keeps failing, report it with the command you ran.',
      };
      process.stdout.write(JSON.stringify({ ready: false, steps: [step], next: { step: step.id, owner: step.owner, do: step.do } }, null, 2) + '\n');
    }
    process.exitCode = 1;
  },
);
