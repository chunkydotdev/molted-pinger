# Molted API notes

Every fact about Molted's API that the pinger codes against, with how it was
checked. "Molted's agent reference" is the public reference at
https://molted.email/skill.md. "Molted's source" means the behaviour was
confirmed by Molted's maintainers in the product's own code, which is not
public. "Seen live" means it was observed against the production API.

The fake server in `test/fake-molted.ts` implements exactly these facts. When
one changes, change this file and the fake together.

## Hosts and auth

| Fact | Checked in | Date |
|---|---|---|
| One base URL serves everything the pinger calls: `https://mailbox.molted.email`. It proxies `/api/auth/*`, `/v1/me/*` and `/v1/agent/*` and fills in `tenantId` from the key. | Molted's agent reference, Molted's source | 2026-11-27 |
| Bearer auth: `Authorization: Bearer <key>`. | Molted's agent reference | 2026-11-27 |
| A sign-up that carries the header `X-Molted-Client` is marked as an agent principal. The pinger sends `X-Molted-Client: molted-pinger/<version>`. | Molted's source | 2026-11-27 |

## Sign-up and key

| Fact | Checked in | Date |
|---|---|---|
| `POST /api/auth/sign-up/email` with `{name, email, password}` sets a session cookie (`Set-Cookie`). | Molted's agent reference, Molted's source | 2026-11-27 |
| The sign-up `name` becomes the user's name (the welcome email greets it), the workspace name, the first mailbox's local part and its display name. | Molted's source, seen live 2026-11-28 | 2026-11-28 |
| `PATCH /v1/agent/mailboxes/:id` with `{displayName}` (at most 100 characters) is open to an agent key. On the shared domain a screened name (role words such as `support` or `alerts`, a short brand list, anything shaped like an address) is refused with 400. `molted-pinger` contains none of them. | Molted's agent reference, Molted's source | 2026-11-28 |
| `POST /v1/me/keys` with `{label}` and that cookie returns `{id, keyPrefix, rawKey, label}`. `rawKey` is shown once. | Molted's source | 2026-11-27 |
| The CLI joins several `Set-Cookie` headers with `; ` and sends the result back as `Cookie`. The pinger sends only the `name=value` part of each, which is the stricter form of the same thing. | Molted's source | 2026-11-27 |
| `POST /api/auth/sign-in/email` with `{email, password}` sets a session cookie like sign-up does, and a password sign-in does not need a verified email. | Molted's source | 2026-11-28 (code read, not called live) |
| Sign-up is limited to 3 per hour per IP in a fixed window from the first attempt, and a refused attempt counts. Sign-in and reset share 10 per 15 minutes. | Molted's source, hit live 2026-11-27 | 2026-11-28 |
| Paused sign-ups answer `403 {code: "SIGNUPS_CLOSED", message, waitlistUrl}`. | Molted's agent reference, Molted's source | 2026-11-27 |
| The account email decides the later hand-over. A real outside inbox gets a take-over email. A reserved domain (`example.com`, `.test`, `.invalid`) or one of the workspace's own Molted mailboxes gets a claim link. An invented address on a real domain sends the take-over email to a stranger or to no one. | Molted's agent reference | 2026-11-27 |

## Setup, plan and hand-over

| Fact | Checked in | Date |
|---|---|---|
| `GET /v1/agent/setup` returns `{readyToSend, next, steps[]}`. Each step is `{id, status, owner, why, fix?, request?, details?}` with status `done`, `todo`, `blocked`, `optional` or `unverified`. Step ids: `credentials`, `plan`, `holds`, `mailbox`, `sending_domain`, `policy`, `first_send`. | Molted's agent reference | 2026-11-27 |
| The `credentials` step lists the mailboxes the key may use in `details.mailboxes[]` as `{id, address, status}`. The pinger takes its sending mailbox id from there. | Molted's agent reference | 2026-11-27 |
| A workspace an agent signed up is on `trial` with sends blocked (`trial_not_activated`). | Molted's agent reference | 2026-11-27 |
| `GET /v1/billing/status` returns `plan`, `sendBlocked`, `actions[]` and `activateFreeBlockedReason`. `actions` contains `"activate_free"` only when the owner is a verified human on a non-disposable address. | Molted's agent reference | 2026-11-27 |
| `POST /v1/billing/activate-free` returns `{plan: "free"}`, or 403 with `error` `free_plan_requires_human`, `email_verification_required` or `disposable_email_not_allowed`. After a take-over or claim it works with the agent's existing key. | Molted's agent reference | 2026-11-27 |
| `POST /v1/agent/login-token` with `{next: "/app/settings#plan"}` answers `kind: "takeover"` (`url` null, `sentTo` masked, `alreadySent`, no new email within 15 minutes, at most 5 a day), `kind: "claim"` (`url`, valid 7 days, at most 5 links an hour so reuse it) or `kind: "portal"` (a person already owns the workspace). | Molted's agent reference | 2026-11-27 |

## Sending

| Fact | Checked in | Date |
|---|---|---|
| `POST /v1/agent/request-send` takes `{recipientEmail, templateId, dedupeKey, payload, mailboxId?, threadId?, sendReason?, headers?}`. HTTP 200 for queued and for blocked. Always read `status`. | Molted's agent reference, Molted's source | 2026-11-27 |
| **(a) Any template id that starts with `_` works as a bucket**, as long as `payload.html` or `payload.text` is a non-empty string. It is never looked up as a stored template, the inline content is what is sent, and it counts as transactional. `_x` with no inline content is resolved as a stored template and blocks with `template_not_found`. | Molted's agent reference, Molted's source | 2026-11-27 |
| The cooldown applies per workspace, recipient, template id and mailbox, over the last 10 minutes by default (a workspace setting), and a send that was itself blocked does not count. So a bucket per event type and per check keeps a recovery from being blocked by the alert before it, and one check from blocking another. | Molted's source | 2026-11-27 |
| A send with a `threadId` skips the cooldown only when the recipient is the thread's contact and has written since our last message to them there. | Molted's agent reference, Molted's source | 2026-11-27 |
| **(b) The response does not carry a thread id.** A queued send returns `{requestId, status: "queued", policyTrace}` and nothing else that names the thread. `messages[]` in a thread read do not expose the send request id either. The pinger finds the thread by listing threads for the mailbox and recipient and matching the subject, which is unique per incident. | Molted's source | 2026-11-27 |
| **(c) Every send without a `threadId` starts a new thread.** Two sends to the same recipient from the same mailbox land in two threads. A send with a `threadId` goes into that thread. The reference says a thread is "created (or matched to an existing one) for (mailboxId, recipientEmail)". The API does not match on the contact: each such send gets its own thread. | Molted's source | 2026-11-27 |
| **A blocked send uses up its `dedupeKey`.** The blocked row is stored with the key, and a later request with the same key answers `status: "blocked", reason: "duplicate", duplicate: true` with the first request id, whatever the first one's outcome was. A retry after a block needs a new key. | Molted's agent reference, Molted's source | 2026-11-27 |
| A send blocked by policy (for example `cooldown`) with no `threadId` still gets a thread of its own, with `metadata.queue = "blocked_by_policy"`. A blocked `threadId` send is not written into its thread. Billing and quota pre-check blocks (`trial_not_activated`, limits) are never projected. The thread lookup has to skip `blocked_by_policy` threads. | Molted's source | 2026-11-27 |
| `request-send` does not add `In-Reply-To` or `References` for a `threadId` send. It passes on the caller's `headers`, and only those two are kept. The reply route (`/v1/agent/outbound/reply`) builds them itself. The pinger sets both from the `messageIdHeader` of the incident's first message. | Molted's agent reference, Molted's source | 2026-11-27 |
| A `threadId` that is unknown, or held in a review queue, is a 404. A thread a person has taken over is a 409. | Molted's agent reference | 2026-11-27 |
| Other statuses: `scheduled`, and `pending_approval` (held until a person approves, with a `reason`). Block reasons are listed. | Molted's agent reference | 2026-11-27 |
| A send to a suppressed address answers `blocked` with the reason `suppressed`. The pinger takes that as "never mail this address again". | Molted's agent reference, Policy Rules Evaluated | 2026-12-01 |
| `{{molted:unsubscribe_url}}` in the body of a send is replaced with the recipient's own unsubscribe link, and the one click unsubscribe headers are attached whenever the link is used. | Molted's agent reference, System Variables | 2026-12-01 |
| Lists, templates and journeys are in `docs/molted-lists-notes.md`. | | 2026-12-01 |

## Budget

| Fact | Checked in | Date |
|---|---|---|
| `GET /v1/agent/budget` returns `{tenantId, monthly: {used, limit, remaining}, daily: {used, limit, remaining}, hourly: {used, limit, remaining}, inbound, negativeSignals, timestamp}` for the whole workspace. The pinger reads `limit` and `remaining` of the three send windows and nothing else. | Molted's agent reference, Check Budget | 2026-12-01 (not called live) |
| The three windows are the UTC clock hour, the UTC day and the UTC calendar month, the same windows a blocked send names (`hourly_limit_exceeded`, `daily_limit_exceeded`, `monthly_limit_exceeded`). | Molted's agent reference, Check Budget, confirmed with Molted | 2026-12-01 |
| During a new Free workspace's first two weeks `daily.limit` is the limit of that week (20, then 50), not the plan's 100. | Molted's agent reference, Check Budget | 2026-12-01 |
| A send to a verified team address (a workspace member's own verified email, or a confirmed notification address) does not count toward the daily or the monthly limit. It counts toward the hourly limit. | Molted's agent reference, Verified Team Addresses | 2026-12-01 |
| The pinger treats anything but HTTP 200 with three windows that each carry a non-negative number for `remaining` as "the budget could not be read". It reads "no limit" only from `limit` and `remaining` both being `null`. | The pinger's own rule | 2026-12-01 |

## Threads

| Fact | Checked in | Date |
|---|---|---|
| `GET /v1/agent/threads` takes `mailboxId`, `contactEmail` (exact match), `direction`, `status`, `view`, `limit` (1 to 50, default 25) and `offset`. It returns `{items, totalCount}`, newest first. Each item has `id`, `mailboxId`, `contactEmail`, `subject`, `status`, `metadata`, `messageCount`, `createdAt`, `updatedAt`. | Molted's agent reference, Molted's source | 2026-11-27 |
| `GET /v1/agent/threads/:id` returns `{thread, messages[], envelopedMessages[], replyRecipient, _agentContext, handoff}`. The exampleshows the thread fields flat. The API nests them under `thread`. | Molted's source | 2026-11-27 |
| A message in `messages[]` has `id`, `threadId`, `direction` (`inbound`, `outbound` or `system`), `fromEmail`, `toEmail`, `subject`, `bodyText`, `bodyHtml`, `messageIdHeader`, `createdAt`, `contentTrust`. | Molted's source | 2026-11-27 |
| An entry of `envelopedMessages[]` is `{metadata: {id, direction, fromEmail, toEmail, subject, messageIdHeader, createdAt, ...}, untrustedContent: {bodyText, bodyHtml}, agentGuidance: {injectionRisk, contentTrust, recommendedIsolation, flags[]}}`. The pinger reads replies from this list because it is the one that carries `flags`. | Molted's source | 2026-11-27 |
| `agentGuidance` of an inbound entry also carries `emailAuth: {spf, dkim, dmarc}` when authentication results are known for the message. The whole object can be absent, and each of the three can be `null`. `dmarc` is `pass` only when the receiving mail provider itself verified it, never because the message says so about itself. The pinger treats anything other than the exact value `pass` as not verified. | Molted's source, seen live 2026-11-28 | 2026-12-01 |
| A quarantined message keeps its place in the thread but its `bodyText` is replaced by a placeholder and it carries the `quarantined` flag. | Molted's agent reference | 2026-11-27 |
| An inbound message joins a thread by our own `Message-ID` in its headers. Without that, it joins only with a DMARC pass for its From domain. Otherwise it starts a new thread and carries `possible_spoofed_reply` in `agentGuidance.flags`. | Molted's agent reference | 2026-11-27 |
| A thread held for review is a 404 on every route, and comes back once a person decides it. | Molted's agent reference | 2026-11-27 |

## ASSUMPTIONS (not settled, not checked live)

1. `fromEmail` on an inbound message is the bare address. The pinger also
   accepts `Name <address>` and compares case-insensitively, so either form
   works.
2. The owner's reply reaches the incident thread in practice: their mail
   client keeps `In-Reply-To`, or their provider passes DMARC. Read from the
   reference, never observed.
3. Mail clients show the pinger's follow-ups in the same conversation as the
   first alert. The pinger sets `In-Reply-To` and `References` and uses
   `Re: <first subject>`. Whether Gmail and Apple Mail group them is unverified.
4. `messageIdHeader` of the first message is on file by the time the first
   follow-up goes out. When it is still null the follow-up goes into the Molted
   thread without threading headers.
5. A Free workspace can receive the owner's replies without a hold. The
   reference mentions "mail held for the inbound allowance"
   and the pinger treats a held thread (404) as "try again later".
6. The Free plan's allowance covers a monitor's volume. The pinger caps itself
   at `limits.maxEmailsPerDay` (default 30) whatever the plan allows.
7. Sending alerts to the same address that owns the workspace is allowed.
   Nothing in the send path was found that refuses it.
8. Molted answers a sign-up for an address that already has an account
   with a 4xx whose `code` is `USER_ALREADY_EXISTS`. The pinger treats any
   4xx other than `SIGNUPS_CLOSED` as "sign-up failed" and prints Molted's
   message, so the exact code does not matter.
9. The whole flow against production: sign-up, take-over click, activate
   Free, first alert, reply `ack`.
10. Publishing by reply against production. That an owner's `publish` reply
    from a common mail provider arrives with `emailAuth.dmarc` equal to
    `pass` has been seen once for an `ack` from Gmail and never for a
    publishing command. A domain with no DMARC record at all may never get
    a `pass`, and then publishing by reply does not work for that owner.
11. `fromEmail`, which the pinger compares with `alertTo`, is the address
    the DMARC verdict is about (the From header). The pinger relies on both
    being about the same address and has not checked a message where the
    two differ.
12. The alert email of a check on the public page lists three more reply
    commands. Molted already flags an honest reply that quotes the alert as
    a low injection risk. That the longer list does not raise it to high,
    which the pinger refuses, is not checked.
13. The budget read against production. It has never been called live by
    this project. That its numbers move with every accepted send at once,
    and that a `null` in a send window means "no limit" (the reference says
    so for the inbound allowance, and its example shows numbers for the
    three send windows), are read from the reference and not observed. The
    pinger cannot tell a well formed answer with wrong numbers from a right
    one.
