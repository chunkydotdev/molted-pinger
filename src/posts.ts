// Publishing incidents to the public status page. The reply commands and the CLI both end
// here, so there is one place that decides what may be posted and what the words are.
//
// Nothing in this file is automatic. A post exists because the owner said so, in a reply
// that passed the trust check or on the command line of the machine the pinger runs on.
import type { Config } from './config.ts';
import type { Incident, PostImpact, PostSource, PostStatus, PostUpdate, PublicPost, RemovedUpdate, Store } from './store.ts';
import { noticesLive } from './subscribers.ts';

export const MAX_POST_TEXT = 500;
export const MAX_POST_TITLE = 120;
export const POST_IMPACTS: readonly PostImpact[] = ['outage', 'degraded'];
/** The statuses an update can carry while the post stays open. `resolved` closes it. */
export const OPEN_STATUSES: readonly PostStatus[] = ['investigating', 'identified', 'monitoring'];

// Characters that end a line or separate words become one space. Everything else that is a
// control character, or that changes the direction text is drawn in, is removed.
const SPACE_LIKE = /[\t\n\v\f\r\u0085\u2028\u2029]/g;
const REMOVED = /[\p{Cc}\u202a-\u202e\u2066-\u2069\ufeff]/gu;

/**
 * Text as it may be stored and shown: one line, no control characters, trimmed, at most
 * `max` characters. It is never interpreted, here or anywhere else. Escaping happens where
 * it is shown.
 */
export function cleanText(raw: string, max: number): { text: string; truncated: boolean } {
  const cleaned = raw.toWellFormed().replace(SPACE_LIKE, ' ').replace(REMOVED, '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(cleaned);
  if (chars.length <= max) return { text: cleaned, truncated: false };
  return { text: chars.slice(0, max).join('').trim(), truncated: true };
}

/** "API", "API and Website", "API, Website and Search". */
export function nameList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? 'the service';
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** The sentence posted when the owner gives no text. Public names only. */
export function defaultText(status: PostStatus, names: readonly string[]): string {
  if (status === 'resolved') return 'This incident is resolved.';
  if (status === 'monitoring') return `A fix is in place for ${nameList(names)} and we are watching it.`;
  if (status === 'identified') return `We found the cause of the issue with ${nameList(names)} and are working on a fix.`;
  return `We are investigating an issue with ${nameList(names)}.`;
}

export function defaultTitle(impact: PostImpact, names: readonly string[]): string {
  const title = `${impact === 'outage' ? 'Outage' : 'Degraded performance'} affecting ${nameList(names)}`;
  return cleanText(title, MAX_POST_TITLE).text;
}

export type PostError =
  | 'no_public_section' | 'check_required' | 'unknown_check' | 'check_not_public' | 'impact_required' | 'bad_impact'
  | 'text_too_long' | 'title_too_long' | 'text_required' | 'bad_status' | 'already_open' | 'not_found' | 'already_resolved' | 'duplicate_message';

export type PostResult =
  | { ok: true; post: PublicPost; update: PostUpdate }
  | { ok: false; error: PostError; message: string; post?: PublicPost };

const fail = (error: PostError, message: string, post?: PublicPost): PostResult => ({ ok: false, error, message, ...(post ? { post } : {}) });

/** Optional text from a caller. Too long is an error here, never a silent cut: the reply path cuts before it calls. */
function givenText(raw: string | undefined | null, max: number): { text: string | null } | 'too_long' {
  if (raw === undefined || raw === null) return { text: null };
  const { text, truncated } = cleanText(raw, max);
  if (truncated) return 'too_long';
  return { text: text === '' ? null : text };
}

/**
 * Create a post for one or more public components.
 *
 * `incident` links the post to a monitor incident. When it is left out and the post names
 * exactly one check that has an open monitor incident, the post links to that one, so a reply
 * in its alert thread and the recovery email both find it. `incident: null` forces no link.
 */
export function publishPost(store: Store, config: Config, opts: {
  checkIds: readonly string[]; impact?: string; title?: string; text?: string | null; now: number; source: PostSource;
  incident?: Incident | null; messageId?: string;
}): PostResult {
  if (!config.public) return fail('no_public_section', 'This pinger has no public status page. Add a public section to pinger.config.json first.');
  if (opts.checkIds.length === 0) return fail('check_required', 'Name the affected check with --check <id>.');
  const wanted = new Set(opts.checkIds);
  for (const id of wanted) {
    const check = config.checks.find((c) => c.id === id);
    if (!check) return fail('unknown_check', `There is no check with the id ${JSON.stringify(id.slice(0, 63))} in the config.`);
    if (!check.public) return fail('check_not_public', `${check.name} is not on the public status page. Give the check a public block in pinger.config.json first.`);
  }
  // Config order, whatever order the caller named them in.
  const components = config.checks.filter((c) => wanted.has(c.id) && c.public).map((c) => ({ checkId: c.id, name: c.public!.name }));
  const names = components.map((c) => c.name);

  let incident = opts.incident ?? null;
  if (opts.incident === undefined && components.length === 1) incident = store.getOpenIncident(components[0]!.checkId);

  let impact: PostImpact;
  if (opts.impact !== undefined) {
    if (opts.impact !== 'outage' && opts.impact !== 'degraded') return fail('bad_impact', 'The impact is outage or degraded.');
    impact = opts.impact;
  } else if (incident) {
    impact = incident.kind === 'down' ? 'outage' : 'degraded';
  } else {
    return fail('impact_required', 'Say how bad it is with --impact outage or --impact degraded. There is no open monitor incident to take it from.');
  }

  const title = givenText(opts.title, MAX_POST_TITLE);
  if (title === 'too_long') return fail('title_too_long', `The title is longer than ${MAX_POST_TITLE} characters.`);
  const text = givenText(opts.text, MAX_POST_TEXT);
  if (text === 'too_long') return fail('text_too_long', `The text is longer than ${MAX_POST_TEXT} characters.`);

  const made = store.createPost({
    title: title.text ?? defaultTitle(impact, names), impact, incidentId: incident?.id ?? null, components,
    status: 'investigating', text: text.text ?? defaultText('investigating', names), at: opts.now, source: opts.source, sourceMessageId: opts.messageId ?? null,
    // Decided here and now: an update stored while notices are off is never emailed later.
    notify: noticesLive(config, store),
  });
  if (made === 'duplicate_message') return fail('duplicate_message', 'This reply was already posted.');
  if (made === 'incident_has_open_post') {
    const open = store.openPostForIncident(incident!.id) ?? undefined;
    return fail('already_open', `This incident already has an open post${open ? `, ${open.title} (${open.publicId})` : ''}. Add to it with an update, or resolve it.`, open);
  }
  return { ok: true, post: made, update: made.updates[0]! };
}

/** Add an update to an open post. `resolved` closes it and may come without text. Every other status needs text. */
export function updatePost(store: Store, opts: { publicId: string; status: string; text?: string | null; now: number; source: PostSource; messageId?: string; config?: Config }): PostResult {
  const status = opts.status as PostStatus;
  if (status !== 'resolved' && !OPEN_STATUSES.includes(status)) return fail('bad_status', 'The status of an update is investigating, identified or monitoring. Use resolve to close a post.');
  const text = givenText(opts.text, MAX_POST_TEXT);
  if (text === 'too_long') return fail('text_too_long', `The text is longer than ${MAX_POST_TEXT} characters.`);
  if (text.text === null && status !== 'resolved') return fail('text_required', 'An update needs text. Say what changed.');
  const existing = /^[0-9a-f]{12}$/.test(opts.publicId) ? store.getPost(opts.publicId) : null;
  if (!existing) return fail('not_found', 'There is no post with that id. Run incident list to see the open ones.');
  const done = store.addPostUpdate({
    publicId: existing.publicId, status, text: text.text ?? defaultText('resolved', existing.components.map((c) => c.name)),
    at: opts.now, source: opts.source, sourceMessageId: opts.messageId ?? null,
    // Without a config nobody is emailed. With one, only while notices are on right now.
    notify: opts.config ? noticesLive(opts.config, store) : false,
  });
  if (done === 'duplicate_message') return fail('duplicate_message', 'This reply was already posted.');
  if (done === 'not_found') return fail('not_found', 'There is no post with that id. Run incident list to see the open ones.');
  if (done === 'already_resolved') return fail('already_resolved', `That post is already resolved (${existing.title}). Publish a new one if it is back.`, existing);
  return { ok: true, post: done, update: done.updates.at(-1)! };
}

export type UndoResult =
  | { ok: true; removed: RemovedUpdate }
  | { ok: false; error: 'not_found' | 'already_open'; message: string };

/**
 * Take back the newest update of a post, or the whole post when it has only one. It is gone
 * from the page at once. Notices that were queued and not sent are cancelled. A notice that
 * already went out cannot be recalled, and the caller says so.
 */
export function undoPost(store: Store, publicId: string): UndoResult {
  const missing = { ok: false as const, error: 'not_found' as const, message: 'There is no post with that id. Run incident list --all to see every post.' };
  if (!/^[0-9a-f]{12}$/.test(publicId)) return missing;
  const removed = store.removeLastUpdate(publicId);
  if (removed === 'not_found') return missing;
  if (removed === 'incident_has_open_post') {
    return { ok: false, error: 'already_open', message: 'Taking back the update that closed this post would open it again, and its incident already has another open post. Resolve or undo that one first.' };
  }
  return { ok: true, removed };
}

/** The current status of a post: the status of its newest update. */
export function postStatus(post: PublicPost): PostStatus {
  return post.updates.at(-1)?.status ?? 'investigating';
}

/** A post as the CLI prints it. Public fields, plus whether a monitor incident is behind it. Never the incident's ref or thread. */
export function describePost(post: PublicPost): Record<string, unknown> {
  return {
    id: post.publicId, title: post.title, impact: post.impact, components: post.components.map((c) => c.name), status: postStatus(post),
    open: post.resolvedAt === null, monitorIncident: post.incidentId !== null,
    createdAt: new Date(post.createdAt).toISOString(), resolvedAt: post.resolvedAt === null ? null : new Date(post.resolvedAt).toISOString(),
    updates: post.updates.map((u) => ({ id: u.id, status: u.status, text: u.text, at: new Date(u.at).toISOString(), by: u.source })),
  };
}
