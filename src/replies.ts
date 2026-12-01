// Read replies in incident threads and apply commands. Reply text is data: it
// is matched against a fixed grammar and nothing else in it is ever used.
import type { Config } from './config.ts';
import { log } from './log.ts';
import { MoltedError, type EnvelopedMessage, type MoltedClient } from './molted.ts';
import type { Notifier } from './notifier.ts';
import type { Incident, Store } from './store.ts';

export type Command =
  | { kind: 'ack' }
  | { kind: 'mute'; ms: number; label: string }
  | { kind: 'unmute' }
  | { kind: 'status' };

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const MAX_MUTE_MS = 30 * UNIT_MS.d;
const DAY = 86_400_000;

/** Only the first non-empty line counts, and it must be a command and nothing else. */
export function parseCommand(text: string | null | undefined): Command | null {
  if (typeof text !== 'string') return null;
  const first = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
  if (!first || first.length > 40) return null;
  const line = first.toLowerCase().replace(/[.!]$/, '');
  if (line === 'ack') return { kind: 'ack' };
  if (line === 'unmute') return { kind: 'unmute' };
  if (line === 'status') return { kind: 'status' };
  const mute = /^mute ([0-9]{1,4}) ?([mhd])$/.exec(line);
  if (mute) {
    const ms = Number(mute[1]) * UNIT_MS[mute[2] as keyof typeof UNIT_MS];
    if (ms <= 0 || ms > MAX_MUTE_MS) return null;
    const n = Number(mute[1]);
    const word = { m: 'minute', h: 'hour', d: 'day' }[mute[2] as keyof typeof UNIT_MS];
    return { kind: 'mute', ms, label: `${n} ${word}${n === 1 ? '' : 's'}` };
  }
  return null;
}

/** `Name <a@b.c>` or `a@b.c`, lowercased. */
function bareAddress(from: string | null): string {
  if (!from) return '';
  const angle = /<([^<>]+)>\s*$/.exec(from);
  return (angle ? angle[1]! : from).trim().toLowerCase();
}

export class ReplyPoller {
  private config: Config;
  private store: Store;
  private molted: MoltedClient;
  private notifier: Notifier;
  private now: () => number;

  constructor(opts: { config: Config; store: Store; molted: MoltedClient; notifier: Notifier; now?: () => number }) {
    this.config = opts.config;
    this.store = opts.store;
    this.molted = opts.molted;
    this.notifier = opts.notifier;
    this.now = opts.now ?? Date.now;
  }

  /**
   * Is this inbound message one we act on? Returns why not, or null when it is.
   *
   * What matters is who sent it. Every flag about that (a possible spoof, a new
   * address in the thread, a redirected Reply-To) refuses the message, and so
   * does a flag this code has never heard of, a DMARC fail, or Molted's advice
   * to isolate it.
   *
   * The one flag that is let through is `injection_risk` below "high". Molted
   * sets it on an honest reply too, because the quoted alert lists the reply
   * commands and reads like instructions (seen live 2026-11-28 on a plain
   * "ack": risk "low", DMARC pass). It warns a model not to obey the text. This
   * code obeys nothing in the text: it matches the first line against a fixed
   * grammar, so the warning has nothing to protect here.
   */
  private refusal(m: EnvelopedMessage): string | null {
    if (bareAddress(m.metadata.fromEmail) !== this.config.alertTo.toLowerCase()) return 'sender is not alertTo';
    const g = m.agentGuidance;
    if (!g || !Array.isArray(g.flags)) return 'no guidance from Molted';
    const other = g.flags.filter((x) => x !== 'injection_risk');
    if (other.length > 0) return `flagged ${other.join(', ').slice(0, 80)}`;
    if (g.recommendedIsolation === true || g.injectionRisk === 'high') return 'high injection risk';
    if (g.emailAuth && g.emailAuth.dmarc === 'fail') return 'DMARC fail';
    return null;
  }

  private statusText(): string {
    const width = Math.max(...this.config.checks.map((c) => c.name.length));
    const lines = this.config.checks.map((c) => {
      const s = this.store.getState(c.id);
      const last = this.store.recentResults(c.id, 1)[0];
      const muted = s.mutedUntil !== null && s.mutedUntil > this.now() ? ', muted' : '';
      return `  ${c.name.padEnd(width)}  ${s.status}${muted}${last ? `  (${last.reason}, ${last.latencyMs} ms)` : '  (not checked yet)'}`;
    });
    return `Current state of every check.\n${lines.join('\n')}`;
  }

  private apply(incident: Incident, messageId: string, cmd: Command): void {
    const check = this.config.checks.find((c) => c.id === incident.checkId);
    const name = check?.name ?? incident.checkId;
    const now = this.now();
    if (cmd.kind === 'ack') {
      this.store.updateIncident(incident.id, { ackedAt: now });
      this.notifier.reply(incident, messageId, `Acknowledged. No more reminders for this incident. You still get an email when ${name} recovers.`);
    } else if (cmd.kind === 'mute') {
      this.store.setMute(incident.checkId, now + cmd.ms, now);
      this.notifier.reply(incident, messageId, `Muted ${name} for ${cmd.label}. No emails for this check until then, a recovery included. Reply unmute to undo it.`);
    } else if (cmd.kind === 'unmute') {
      this.store.setMute(incident.checkId, null, now);
      this.notifier.reply(incident, messageId, `Unmuted ${name}. Emails for this check are on again.`);
    } else {
      this.notifier.reply(incident, messageId, this.statusText());
    }
    log('command', { command: cmd.kind, check: incident.checkId, incident: incident.ref });
  }

  /** Read the threads of open incidents and of ones closed in the last 24 hours. Returns the commands applied. */
  async poll(): Promise<number> {
    const now = this.now();
    let applied = 0;
    for (const incident of this.store.incidentsWithThreads(now - DAY)) {
      let messages: EnvelopedMessage[];
      try {
        messages = (await this.molted.getThread(incident.threadId!)).envelopedMessages;
      } catch (err) {
        // 404 also means "held for review by a person". Try again on the next poll.
        log('reply_poll_failed', { incident: incident.ref, status: err instanceof MoltedError ? err.status : 0 });
        continue;
      }
      for (const m of messages) {
        const id = m?.metadata?.id;
        // Only what the owner sent us. Our own outbound messages are never commands.
        if (typeof id !== 'string' || m.metadata.direction !== 'inbound') continue;
        if (this.store.isProcessed(id)) continue;
        this.store.markProcessed(id, now);
        const refused = this.refusal(m);
        if (refused) {
          log('reply_ignored', { incident: incident.ref, why: refused });
          continue;
        }
        const cmd = parseCommand(m.untrustedContent?.bodyText);
        if (!cmd) {
          log('reply_ignored', { incident: incident.ref, why: 'not a command' });
          continue;
        }
        this.apply(incident, id, cmd);
        applied++;
      }
    }
    return applied;
  }
}
