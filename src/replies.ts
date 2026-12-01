// Read replies in incident threads and apply commands. Reply text is data: it
// is matched against a fixed grammar and nothing else in it is ever used.
import type { Config } from './config.ts';
import { log } from './log.ts';
import { MoltedError, type EnvelopedMessage, type MoltedClient } from './molted.ts';
import type { Notifier } from './notifier.ts';
import { MAX_POST_TEXT, cleanText, publishPost, undoPost, updatePost, type PostResult } from './posts.ts';
import type { Incident, Store } from './store.ts';
import { noticePlanText, noticesLive, readSubscriberStats, undoNoticeText } from './subscribers.ts';

export type BasicCommand =
  | { kind: 'ack' }
  | { kind: 'mute'; ms: number; label: string }
  | { kind: 'unmute' }
  | { kind: 'status' };

/** The commands that write to the public status page. `text` is already cleaned and capped. `undo` takes none. */
export type PublishingCommand =
  | { kind: 'undo' }
  | { kind: 'publish'; text: string | null; truncated: boolean }
  | { kind: 'update'; status: 'identified' | 'monitoring' | 'investigating'; text: string | null; truncated: boolean }
  | { kind: 'resolve'; text: string | null; truncated: boolean };

export type Command = BasicCommand | PublishingCommand;

export function isPublishing(cmd: Command): cmd is PublishingCommand {
  return cmd.kind === 'publish' || cmd.kind === 'update' || cmd.kind === 'resolve' || cmd.kind === 'undo';
}

// A lone carriage return, a form feed or a Unicode line separator ends a line as well. Only the
// publishing commands care: their text is the rest of the command's own line and nothing after it.
const LINE_END = /[\r\v\f\u0085\u2028\u2029]/;

/**
 * `publish`, `update` or `resolve`, alone or followed by white space and text. The word has to
 * stand by itself, so `published` or `update:` is not a command. The text is data: it is
 * cleaned, capped and stored, and nothing in it is ever read as a command, a link or markup.
 */
function parsePublishing(first: string): PublishingCommand | null {
  // Bounded before anything else looks at it: a reply can be very long, and at most 500 characters are kept.
  const line = first.slice(0, 4000).split(LINE_END)[0]!.trim();
  // `undo` stands alone. "undo that please" is a sentence, not a command.
  if (/^undo[.!]?$/i.test(line)) return { kind: 'undo' };
  const m = /^(publish|update|resolve)(?:[.!]|\s+(.*))?$/i.exec(line);
  if (!m) return null;
  const word = m[1]!.toLowerCase() as 'publish' | 'update' | 'resolve';
  let rest = m[2] ?? '';
  let status: 'identified' | 'monitoring' | 'investigating' = 'identified';
  if (word === 'update') {
    const s = /^(monitoring|investigating)(?:[.!]|\s+(.*))?$/i.exec(rest);
    if (s) {
      status = s[1]!.toLowerCase() as 'monitoring' | 'investigating';
      rest = s[2] ?? '';
    }
  }
  const { text, truncated } = cleanText(rest, MAX_POST_TEXT);
  const given = text === '' ? null : text;
  if (word === 'update') return { kind: 'update', status, text: given, truncated };
  return { kind: word, text: given, truncated };
}

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const MAX_MUTE_MS = 30 * UNIT_MS.d;
const DAY = 86_400_000;

/** Only the first non-empty line counts, and it must be a command and nothing else. */
export function parseCommand(text: string | null | undefined): Command | null {
  if (typeof text !== 'string') return null;
  const first = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
  if (!first) return null;
  const publishing = parsePublishing(first);
  if (publishing) return publishing;
  if (first.length > 40) return null;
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

  /**
   * Only the proof of the sender is missing. The message is in an incident's own thread, its
   * From address is `alertTo`, and Molted put no flag on it that says it may be forged, may not
   * belong in this thread or should be kept away from. Then, and only then, a refused
   * publishing command is answered, to `alertTo`. A stranger gets nothing and learns nothing.
   */
  private onlyUnverified(m: EnvelopedMessage): boolean {
    if (bareAddress(m.metadata.fromEmail) !== this.config.alertTo.toLowerCase()) return false;
    const g = m.agentGuidance;
    if (!g || !Array.isArray(g.flags)) return false;
    if (g.flags.some((x) => x !== 'injection_risk')) return false;
    return g.recommendedIsolation !== true && g.injectionRisk !== 'high';
  }

  /**
   * Tell the owner, once per incident, that a publishing reply was not accepted. The text of
   * the refused reply never gets here: this takes the incident and nothing else.
   */
  private tellNotVerified(incident: Incident, m: EnvelopedMessage): boolean {
    if (!this.onlyUnverified(m)) return false;
    return this.notifier.publishingNotVerified(incident);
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

  /**
   * The extra condition for `publish`, `update` and `resolve`, on top of `refusal`. Those three
   * write to a page anyone can read, so "not known to be forged" is not enough: Molted has to
   * say that the receiving mail provider verified the sender's domain, a DMARC `pass` in so
   * many words. No authentication results, a result without a DMARC verdict, `none`, an error
   * and `fail` are all refusals. Molted reports `pass` only for the provider's own verdict. A
   * pass that a message claims about itself in a header is reported as `none`.
   */
  private publishRefusal(m: EnvelopedMessage): string | null {
    const auth = m.agentGuidance?.emailAuth;
    if (!auth || typeof auth !== 'object') return 'publishing needs a DMARC pass and Molted reported no authentication results';
    if (auth.dmarc !== 'pass') return 'publishing needs a DMARC pass';
    return null;
  }

  /** The confirmation of a post or an update: where it went and exactly what it says. */
  private posted(done: Extract<PostResult, { ok: true }>, cmd: Exclude<PublishingCommand, { kind: 'undo' }>): string {
    const { post, update } = done;
    const head = cmd.kind === 'publish' ? 'Posted to the public status page.'
      : cmd.kind === 'resolve' ? 'Posted to the public status page. The post is closed.'
      : 'Added to the post on the public status page.';
    const lines = [
      `  Title    ${post.title}`,
      `  Affects  ${post.components.map((c) => c.name).join(', ')}`,
      `  Status   ${update.status}`,
      `  Text     ${update.text}`,
    ];
    const tail = cmd.kind === 'resolve'
      ? `Post ${post.publicId}. It stays under past incidents on the page for 14 days.`
      : `Post ${post.publicId}. Reply update and your text to add to it, or resolve to close it.`;
    const notices = noticePlanText(this.config, this.store, update, 'reply', this.now());
    return [head, lines.join('\n'), cmd.truncated ? `Your text was cut to ${MAX_POST_TEXT} characters.` : '', notices, tail].filter(Boolean).join('\n\n');
  }

  /**
   * `undo` from the owner: the newest update of this incident's newest post is taken off the
   * page, or the whole post when that was its only update. The answer says plainly whether
   * subscribers were emailed, because a sent notice cannot be recalled.
   */
  private applyUndo(incident: Incident, messageId: string): void {
    const nothing = (why: string) => {
      this.notifier.reply(incident, messageId, `Nothing was removed. ${why}`);
      log('publish_refused', { command: 'undo', check: incident.checkId, incident: incident.ref, why });
    };
    const post = this.store.latestPostForIncident(incident.id);
    if (!post) return nothing('This incident has no post on the public status page.');
    const done = undoPost(this.store, post.publicId);
    if (!done.ok) return nothing(done.message);
    const r = done.removed;
    const head = r.removedPost ? 'Removed from the public status page. The post is gone.'
      : r.reopened ? 'Removed from the public status page. The post is open again.'
      : 'Removed from the public status page. The post keeps its earlier updates.';
    const lines = [`  Title    ${r.post.title}`, `  Status   ${r.update.status}`, `  Text     ${r.update.text}`];
    const tail = r.removedPost ? 'Reply publish to post again.' : `Post ${r.post.publicId}. Reply undo again to take back the update before it.`;
    this.notifier.reply(incident, messageId, [head, lines.join('\n'), undoNoticeText(r), tail].filter(Boolean).join('\n\n'));
    log('unpublished', { check: incident.checkId, incident: incident.ref, post: r.post.publicId, removedPost: r.removedPost, noticesSent: r.run?.sent ?? 0, noticesCancelled: r.cancelled });
  }

  /**
   * `publish`, `update` or `resolve` from the owner. Every outcome is answered in the thread
   * with a plain sentence, so the owner never has to guess whether the page changed.
   */
  private applyPublishing(incident: Incident, messageId: string, cmd: PublishingCommand): void {
    if (cmd.kind === 'undo') return this.applyUndo(incident, messageId);
    // The second lock against posting twice. The first is the list of processed message ids.
    if (this.store.hasUpdateFromMessage(messageId)) {
      log('reply_ignored', { incident: incident.ref, why: 'already posted' });
      return;
    }
    const check = this.config.checks.find((c) => c.id === incident.checkId);
    const now = this.now();
    const nothing = (why: string) => {
      this.notifier.reply(incident, messageId, `Nothing was posted. ${why}`);
      log('publish_refused', { command: cmd.kind, check: incident.checkId, incident: incident.ref, why });
    };
    if (!this.config.public) return nothing('This pinger has no public status page. Add a public section to pinger.config.json first.');
    if (!check || !check.public) {
      return nothing(`${check?.name ?? 'This check'} is not on the public status page. Give the check a public block in pinger.config.json first.`);
    }

    let done: PostResult;
    if (cmd.kind === 'publish') {
      done = publishPost(this.store, this.config, { checkIds: [check.id], text: cmd.text, now, source: 'reply', incident, messageId });
      if (!done.ok && done.error === 'already_open') {
        this.notifier.reply(incident, messageId, `Nothing new was posted. This incident already has an open post${done.post ? `, ${done.post.title} (${done.post.publicId})` : ''}. Reply update and your text to add to it, or resolve to close it.`);
        log('publish_refused', { command: cmd.kind, check: incident.checkId, incident: incident.ref, why: 'already open' });
        return;
      }
    } else {
      const open = this.store.openPostForIncident(incident.id);
      if (!open) return nothing('This incident has no open post on the public status page. Reply publish first.');
      if (cmd.kind === 'update' && cmd.text === null) return nothing('An update needs text. Reply update and say what changed.');
      done = updatePost(this.store, { publicId: open.publicId, status: cmd.kind === 'resolve' ? 'resolved' : cmd.status, text: cmd.text, now, source: 'reply', messageId, config: this.config });
    }
    if (!done.ok) {
      if (done.error === 'duplicate_message') return;
      return nothing(done.message);
    }
    this.notifier.reply(incident, messageId, this.posted(done, cmd));
    // The public id and the status are public. The text is the owner's and stays out of the log.
    log('published', { command: cmd.kind, check: incident.checkId, incident: incident.ref, post: done.post.publicId, status: done.update.status });
  }

  private apply(incident: Incident, messageId: string, cmd: BasicCommand): void {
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
    // A post can outlive its incident. While it is open, the incident's thread is still read,
    // for the publishing commands only: the other commands keep their 24 hour window.
    const recent = this.store.incidentsWithThreads(now - DAY);
    const recentIds = new Set(recent.map((i) => i.id));
    // A post that was just closed is read for one more hour, so `undo` can still take the closing update back.
    // In that hour `undo` is the only command read there.
    const openPosts = this.store.incidentsWithOpenPosts();
    const openIds = new Set(openPosts.map((i) => i.id));
    const late = new Map([...openPosts, ...this.store.incidentsWithRecentPosts(now - 3_600_000)].map((i) => [i.id, i]));
    const lateOnly = [...late.values()].filter((i) => !recentIds.has(i.id));
    for (const incident of [...recent, ...lateOnly]) {
      const publishingOnly = !recentIds.has(incident.id);
      const undoOnly = publishingOnly && !openIds.has(incident.id);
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
          // A DMARC fail on what would have been a publishing command is the one refusal here that
          // the owner hears about. Every other one, and every other command, stays silent as before.
          const wanted = this.onlyUnverified(m) ? parseCommand(m.untrustedContent?.bodyText) : null;
          const answered = wanted !== null && isPublishing(wanted) && !(undoOnly && wanted.kind !== 'undo') && this.tellNotVerified(incident, m);
          log('reply_ignored', { incident: incident.ref, why: refused, ...(answered ? { answered: true } : {}) });
          continue;
        }
        const cmd = parseCommand(m.untrustedContent?.bodyText);
        if (!cmd) {
          log('reply_ignored', { incident: incident.ref, why: 'not a command' });
          continue;
        }
        if (undoOnly && cmd.kind !== 'undo') {
          log('reply_ignored', { incident: incident.ref, why: 'the incident closed more than a day ago and its post is closed' });
          continue;
        }
        if (isPublishing(cmd)) {
          const untrusted = this.publishRefusal(m);
          if (untrusted) {
            // No post and nothing public. The owner is told once per incident, privately, and
            // without a word of the reply. The log has the rest.
            const answered = this.tellNotVerified(incident, m);
            log('reply_ignored', { incident: incident.ref, why: untrusted, command: cmd.kind, ...(answered ? { answered: true } : {}) });
            continue;
          }
          // The confirmation says how many addresses have confirmed. This process holds the key
          // and is about to answer, so it asks Molted now and does not quote a count that may be
          // ten minutes old. One GET. When it fails the answer gives the stored count with its age.
          if (cmd.kind !== 'undo' && noticesLive(this.config, this.store)) await readSubscriberStats(this.molted, this.store, this.config, this.now());
          this.applyPublishing(incident, id, cmd);
          applied++;
          continue;
        }
        if (publishingOnly) {
          log('reply_ignored', { incident: incident.ref, why: 'the incident closed more than a day ago' });
          continue;
        }
        this.apply(incident, id, cmd);
        applied++;
      }
    }
    return applied;
  }
}
