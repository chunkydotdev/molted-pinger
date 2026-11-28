# Molted API notes

Every fact the pinger codes against, with where it was checked. `MM` is the
`chunkydotdev/molted-mail` repo at commit `820aed048` (branch `dev` merged to
`main`, read on 2026-11-27). `skill.md` is `MM/apps/portal/public/skill.md`,
the public agent reference (https://molted.email/skill.md).

**Nothing here was checked against production.** All of it is read from source
and from the reference. The live run is step 2 in `STATUS.md`.

The fake server in `test/fake-molted.ts` implements exactly these facts. When
one changes, change this file and the fake together.

## Hosts and auth

| Fact | Checked in | Date |
|---|---|---|
| One base URL serves everything the pinger calls: `https://mailbox.molted.email`. It proxies `/api/auth/*`, `/v1/me/*` and `/v1/agent/*` and fills in `tenantId` from the key. | `MM/packages/cli/src/commands/auth.ts:452-455`, `MM/packages/cli/src/client.ts:101-104`, skill.md:82-83 | 2026-11-27 |
| Bearer auth: `Authorization: Bearer <key>`. | skill.md:75 | 2026-11-27 |
| A sign-up that carries the header `X-Molted-Client` is marked as an agent principal. The pinger sends `X-Molted-Client: molted-pinger/<version>`. | `MM/packages/cli/src/client.ts:7-16`, `MM/apps/api/src/modules/auth/principal.ts:10,23,28` | 2026-11-27 |

## Sign-up and key

| Fact | Checked in | Date |
|---|---|---|
| `POST /api/auth/sign-up/email` with `{name, email, password}` sets a session cookie (`Set-Cookie`). | `MM/packages/cli/src/commands/auth.ts:457-480`, skill.md:281-292 | 2026-11-27 |
| The sign-up `name` becomes the user's name (the welcome email greets it), the workspace name, the first mailbox's local part and its display name. | `MM/apps/api/src/modules/tenants/tenants.service.ts:495-497, 637-651`; seen live 2026-11-28 (welcome email "Hi molted-pinger", sender `molted-pinger@agent.molted.email`) | 2026-11-28 |
| `PATCH /v1/agent/mailboxes/:id` with `{displayName}` (at most 100 characters) is open to an agent key. On the shared domain a screened name (role words such as `support` or `alerts`, a short brand list, anything shaped like an address) is refused with 400. `molted-pinger` contains none of them. | skill.md:738-744, `MM/packages/mail-policy/src/display-name-floor.ts:36-59` | 2026-11-28 |
| `POST /v1/me/keys` with `{label}` and that cookie returns `{id, keyPrefix, rawKey, label}`. `rawKey` is shown once. | `MM/packages/cli/src/commands/auth.ts:482-501` | 2026-11-27 |
| The CLI joins several `Set-Cookie` headers with `; ` and sends the result back as `Cookie`. The pinger sends only the `name=value` part of each, which is the stricter form of the same thing. | `MM/packages/cli/src/client.ts:118-120,157` | 2026-11-27 |
| `POST /api/auth/sign-in/email` with `{email, password}` sets a session cookie like sign-up does, and a password sign-in does not need a verified email. | `MM/packages/cli/src/commands/auth.ts:569-583`, `MM/apps/api/src/modules/auth/auth.instance.ts:505` | 2026-11-28 (code read, not called live) |
| Sign-up is limited to 3 per hour per IP in a fixed window from the first attempt, and a refused attempt counts. Sign-in and reset share 10 per 15 minutes. | `MM/apps/api/src/modules/auth/auth.instance.ts:300-301`; hit live 2026-11-27 | 2026-11-28 |
| Paused sign-ups answer `403 {code: "SIGNUPS_CLOSED", message, waitlistUrl}`. | `MM/apps/api/src/modules/auth/auth.instance.ts:636-645`, skill.md:27-29 | 2026-11-27 |
| The account email decides the later hand-over. A real outside inbox gets a take-over email. A reserved domain (`example.com`, `.test`, `.invalid`) or one of the workspace's own Molted mailboxes gets a claim link. An invented address on a real domain sends the take-over email to a stranger or to no one. | skill.md:270-279, 390 | 2026-11-27 |

## Setup, plan and hand-over

| Fact | Checked in | Date |
|---|---|---|
| `GET /v1/agent/setup` returns `{readyToSend, next, steps[]}`. Each step is `{id, status, owner, why, fix?, request?, details?}` with status `done`, `todo`, `blocked`, `optional` or `unverified`. Step ids: `credentials`, `plan`, `holds`, `mailbox`, `sending_domain`, `policy`, `first_send`. | skill.md:72-126 | 2026-11-27 |
| The `credentials` step lists the mailboxes the key may use in `details.mailboxes[]` as `{id, address, status}`. The pinger takes its sending mailbox id from there. | skill.md:95 | 2026-11-27 |
| A workspace an agent signed up is on `trial` with sends blocked (`trial_not_activated`). | skill.md:96, 344-346 | 2026-11-27 |
| `GET /v1/billing/status` returns `plan`, `sendBlocked`, `actions[]` and `activateFreeBlockedReason`. `actions` contains `"activate_free"` only when the owner is a verified human on a non-disposable address. | skill.md:348-370 | 2026-11-27 |
| `POST /v1/billing/activate-free` returns `{plan: "free"}`, or 403 with `error` `free_plan_requires_human`, `email_verification_required` or `disposable_email_not_allowed`. After a take-over or claim it works with the agent's existing key. | skill.md:372-411, 542-543 | 2026-11-27 |
| `POST /v1/agent/login-token` with `{next: "/app/settings#plan"}` answers `kind: "takeover"` (`url` null, `sentTo` masked, `alreadySent`, no new email within 15 minutes, at most 5 a day), `kind: "claim"` (`url`, valid 7 days, at most 5 links an hour so reuse it) or `kind: "portal"` (a person already owns the workspace). | skill.md:494-583 | 2026-11-27 |

## Sending

| Fact | Checked in | Date |
|---|---|---|
| `POST /v1/agent/request-send` takes `{recipientEmail, templateId, dedupeKey, payload, mailboxId?, threadId?, sendReason?, headers?}`. HTTP 200 for queued and for blocked. Always read `status`. | skill.md:1420-1479, `MM/apps/api/src/modules/agent/agent.controller.ts:69-121` | 2026-11-27 |
| **(a) Any template id that starts with `_` works as a bucket**, as long as `payload.html` or `payload.text` is a non-empty string. It is never looked up as a stored template, the inline content is what is sent, and it counts as transactional. `_x` with no inline content is resolved as a stored template and blocks with `template_not_found`. | `MM/apps/api/src/modules/send/send.service.ts:860-893` (`isBucketSend`), skill.md:1466 | 2026-11-27 |
| The cooldown key is `(tenant, recipient_email, template_id, mailbox_id)` over the last `cooldown_minutes` (default 10, a per-tenant setting), counting only rows whose status is not `blocked`. So a bucket per event type and per check keeps a recovery from being blocked by the alert before it, and one check from blocking another. | `MM/apps/api/src/modules/send/send.service.ts:617-660` | 2026-11-27 |
| A send with a `threadId` skips the cooldown only when the recipient is the thread's contact and has written since our last message to them there. | `MM/apps/api/src/modules/send/send.service.ts:600-615`, skill.md:1471 | 2026-11-27 |
| **(b) The response does not carry a thread id.** A queued send returns `{requestId, status: "queued", policyTrace}` and nothing else that names the thread. `messages[]` in a thread read do not expose the send request id either. The pinger finds the thread by listing threads for the mailbox and recipient and matching the subject, which is unique per incident. | `MM/apps/api/src/modules/send/send.service.ts:2257-2263` (return), `MM/apps/agentic-mailbox/src/thread/thread.service.ts:192-241` (`toMessage` has no request id) | 2026-11-27 |
| **(c) Every send without a `threadId` starts a new thread.** Two sends to the same recipient from the same mailbox land in two threads. A send with a `threadId` goes into that thread. The reference says a thread is "created (or matched to an existing one) for (mailboxId, recipientEmail)" at skill.md:3774. The code does not match on the contact, and the code wins. | `MM/packages/mail-policy/src/send-gate.ts:435-520` (`projectOutboundSendToThread`: "each threadless send starts its own"), `MM/apps/api/src/modules/send/send.service.ts:276-285, 2199-2225` | 2026-11-27 |
| **A blocked send uses up its `dedupeKey`.** The blocked row is stored with the key, and a later request with the same key answers `status: "blocked", reason: "duplicate", duplicate: true` with the first request id, whatever the first one's outcome was. A retry after a block needs a new key. | `MM/apps/api/src/modules/send/send.service.ts:639-641` (duplicate lookup has no status filter), `2262-2296` (`persistEarlyBlock` stores the key), `2807-2816` (`findExistingRequest`), skill.md:1454, 1499 ("retry later with a new dedupeKey") | 2026-11-27 |
| A send blocked by policy (for example `cooldown`) with no `threadId` still gets a thread of its own, with `metadata.queue = "blocked_by_policy"`. A blocked `threadId` send is not written into its thread. Billing and quota pre-check blocks (`trial_not_activated`, limits) are never projected. The thread lookup has to skip `blocked_by_policy` threads. | `MM/apps/api/src/modules/send/send.service.ts:1924-1945, 2264-2268` | 2026-11-27 |
| `request-send` does not add `In-Reply-To` or `References` for a `threadId` send. It passes on the caller's `headers`, and only those two are kept. The reply route (`/v1/agent/outbound/reply`) builds them itself. The pinger sets both from the `messageIdHeader` of the incident's first message. | `MM/apps/api/src/modules/send/send.service.ts:1867-1871`, `MM/apps/agentic-mailbox/src/outbound/outbound.service.ts:320-324`, skill.md:1476 | 2026-11-27 |
| A `threadId` that is unknown, or held in a review queue, is a 404. A thread a person has taken over is a 409. | skill.md:1471, 1454, 4008 | 2026-11-27 |
| Other statuses: `scheduled`, and `pending_approval` (held until a person approves, with a `reason`). Block reasons are listed at skill.md:1491-1537. | skill.md:1437-1452 | 2026-11-27 |

## Threads

| Fact | Checked in | Date |
|---|---|---|
| `GET /v1/agent/threads` takes `mailboxId`, `contactEmail` (exact match), `direction`, `status`, `view`, `limit` (1 to 50, default 25) and `offset`. It returns `{items, totalCount}`, newest first. Each item has `id`, `mailboxId`, `contactEmail`, `subject`, `status`, `metadata`, `messageCount`, `createdAt`, `updatedAt`. | `MM/apps/agentic-mailbox/src/thread/thread.controller.ts:42-68`, `thread.dto.ts:24-56`, `thread.service.ts:159-182, 394-460`, skill.md:3897-3926 | 2026-11-27 |
| `GET /v1/agent/threads/:id` returns `{thread, messages[], envelopedMessages[], replyRecipient, _agentContext, handoff}`. The example at skill.md:3975-4002 shows the thread fields flat. The code nests them under `thread`, and the code wins. | `MM/apps/agentic-mailbox/src/thread/thread.service.ts:500-511, 777-812`, `thread.controller.ts:106-122` | 2026-11-27 |
| A message in `messages[]` has `id`, `threadId`, `direction` (`inbound`, `outbound` or `system`), `fromEmail`, `toEmail`, `subject`, `bodyText`, `bodyHtml`, `messageIdHeader`, `createdAt`, `contentTrust`. | `MM/apps/agentic-mailbox/src/thread/thread.service.ts:192-241` | 2026-11-27 |
| An entry of `envelopedMessages[]` is `{metadata: {id, direction, fromEmail, toEmail, subject, messageIdHeader, createdAt, ...}, untrustedContent: {bodyText, bodyHtml}, agentGuidance: {injectionRisk, contentTrust, recommendedIsolation, flags[]}}`. The pinger reads replies from this list because it is the one that carries `flags`. | `MM/apps/agentic-mailbox/src/thread/thread.service.ts:262-345` | 2026-11-27 |
| A quarantined message keeps its place in the thread but its `bodyText` is replaced by a placeholder and it carries the `quarantined` flag. | skill.md:3962-3964 | 2026-11-27 |
| An inbound message joins a thread by our own `Message-ID` in its headers. Without that, it joins only with a DMARC pass for its From domain. Otherwise it starts a new thread and carries `possible_spoofed_reply` in `agentGuidance.flags`. | skill.md:3852-3854 | 2026-11-27 |
| A thread held for review is a 404 on every route, and comes back once a person decides it. | skill.md:4008 | 2026-11-27 |

## ASSUMPTIONS (not settled from code, not checked live)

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
   reference mentions "mail held for the inbound allowance" (skill.md:4008)
   and the pinger treats a held thread (404) as "try again later".
6. The Free plan's allowance covers a monitor's volume. The pinger caps itself
   at `limits.maxEmailsPerDay` (default 30) whatever the plan allows.
7. Sending alerts to the same address that owns the workspace is allowed.
   Nothing in the send path was found that refuses it.
8. better-auth answers a sign-up for an address that already has an account
   with a 4xx whose `code` is `USER_ALREADY_EXISTS`. The pinger treats any
   4xx other than `SIGNUPS_CLOSED` as "sign-up failed" and prints Molted's
   message, so the exact code does not matter.
9. The whole flow against production: sign-up, take-over click, activate
   Free, first alert, reply `ack`.
