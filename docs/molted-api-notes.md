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
| The `credentials` step lists the mailboxes the key may use in `details.mailboxes[]` as `{id, address, status}`. The pinger took its sending mailbox id from there until the two senders were added. It still does when the key may not read the mailbox list (see "Mailboxes and domains"). | Molted's agent reference | 2026-11-27 |
| A workspace an agent signed up is on `trial` with sends blocked (`trial_not_activated`). | Molted's agent reference | 2026-11-27 |
| `GET /v1/billing/status` returns `plan`, `sendBlocked`, `actions[]` and `activateFreeBlockedReason`. `actions` contains `"activate_free"` only when the owner is a verified human on a non-disposable address. | Molted's agent reference | 2026-11-27 |
| `POST /v1/billing/activate-free` returns `{plan: "free"}`, or 403 with `error` `free_plan_requires_human`, `email_verification_required` or `disposable_email_not_allowed`. After a take-over or claim it works with the agent's existing key. | Molted's agent reference | 2026-11-27 |
| `POST /v1/agent/login-token` with `{next: "/app/settings#plan"}` answers `kind: "takeover"` (`url` null, `sentTo` masked, `alreadySent`, no new email within 15 minutes, at most 5 a day), `kind: "claim"` (`url`, valid 7 days, at most 5 links an hour so reuse it) or `kind: "portal"` (a person already owns the workspace). | Molted's agent reference | 2026-11-27 |

## Mailboxes and domains

Added for the two senders (`mailbox` and `public.subscribers.mailbox`). None
of it has been called against production by this project.

| Fact | Checked in | Date |
|---|---|---|
| `GET /v1/agent/mailboxes` returns a bare array, newest first, of `{id, address, displayName, status, isDefault, isSharedDomain, createdAt, ...}`. It needs a key with the `read` scope, and a key limited to some mailboxes sees only those. | Molted's agent reference, Create a Mailbox, Molted's source | 2026-12-02 |
| **The default mailbox** is the one a send without a `mailboxId` goes out from: the mailbox someone chose (`PATCH` with `{isDefault: true}`, or in the app) while it is active, else the oldest active mailbox. The mailbox of the sign-up starts as the default. `isDefault` is `true` on exactly that mailbox in every mailbox answer, so it follows a paused or deleted default to the mailbox Molted really uses. | Molted's agent reference, The default mailbox | 2026-12-02 |
| The `credentials` step of `GET /v1/agent/setup` lists the key's mailboxes oldest first, without `isDefault`. | Molted's source | 2026-12-02 |
| `POST /v1/agent/mailboxes` with `{address, displayName?}` creates a mailbox and needs the `admin` scope. It answers 201 with the mailbox. `displayName` is at most 100 characters. | Molted's agent reference, Create a Mailbox, Molted's source | 2026-12-02 |
| **What decides whether a new mailbox can send.** On the shared domain, or on a domain this workspace has verified, it starts `active`. On any other domain it is still created, and starts `provisioning`. That includes a domain the workspace added and has not verified, and a domain nobody added at all. Only a domain that another workspace has verified is refused, with 409. A `provisioning` mailbox counts toward the plan's limit. So the pinger reads the domain list first and creates nothing on a domain that is not verified. | Molted's agent reference, Create a Mailbox, Molted's source | 2026-12-02 |
| **The plan's mailbox limit** counts every mailbox that is not deleted, whatever its status. At the limit a create answers 403 with the message `Mailbox limit reached (N). Upgrade your plan to create more mailboxes.` and no error code of its own. The reference names the code `mailbox_limit` for a restore, not for a create. The pinger recognises the create refusal by the status and the words "mailbox limit", and passes Molted's sentence on either way. | Molted's source | 2026-12-02 |
| Per plan: Free 3 mailboxes and no custom domain. Solo ($19 a month) 10 mailboxes and 3 custom domains. Team ($79 a month) 50 and 10. A paid plan's 3 day trial 3 mailboxes and 1 custom domain. | Molted's agent reference, Activate billing | 2026-12-02 |
| **On the shared domain** an address is lowercase letters, digits, dots and hyphens, is unique across every workspace, and role-like local parts (`admin`, `support`, `security`, `billing`, `postmaster` and others) are refused. Each of these is a 409, or a 400 for the characters. An address of a mailbox deleted in the last 14 days answers `409 mailbox_archived`. | Molted's agent reference, Create a Mailbox | 2026-12-02 |
| **Display names are screened on the shared domain only.** Role, brand and security words are refused (the reference names `support`, `billing`, `admin`, `official`, `verification`, `bank`, `team`, `noreply` as examples of a longer list that is not public), and so is anything shaped like an address or a domain. On **create** the mailbox is made anyway, with its own local part as the name, and the answer carries `displayNameWarning`. On **update** the name is refused with 400. Neither answer says which word was the problem. The screening runs again on every send, and a name that fails goes out as a bare address. On a verified custom domain any name is allowed. | Molted's agent reference, Create a Mailbox, Molted's source | 2026-12-02 |
| `PATCH /v1/agent/mailboxes/:id` needs the `admin` scope. The pinger sends `{displayName}` and nothing else, ever. It never sends `isDefault`, `status` or `address`. | The pinger's own rule | 2026-12-02 |
| `GET /v1/agent/domains` returns a bare array of `{id, domain, status, dnsRecords, ...}` and needs only a valid key. A domain can send when its status is `verified`, and still counts as the workspace's own while it is `temporary_failure`. `pending`, `failed` and `not_started` cannot send. | Molted's agent reference, Domain Management, Create a Mailbox | 2026-12-02 |
| A send from a mailbox that is not active is blocked with `mailbox_not_active` (`mailbox_paused` for a paused one). A send from an active mailbox whose domain is neither the shared domain nor verified for this workspace is blocked with `sender_domain_not_verified`. Neither falls back to another sender. | Molted's agent reference, Create a Mailbox | 2026-12-02 |
| A send with a `threadId` goes out from the thread's mailbox, whatever the default is. So an incident that started in one mailbox stays there until it closes. | Molted's agent reference, Send an email | 2026-12-02 |
| Adding a custom domain needs a paid plan, and the pinger has no command for it. It is done in the Molted app or with `molted domains add`, and the DNS records are the developer's. | Molted's agent reference, Domain Management | 2026-12-02 |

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
14. Everything under "Mailboxes and domains" against production. No mailbox
    has been created by this project on a live workspace, no custom domain
    has been added, and no send has gone out from a second mailbox.
15. That the refusal of a create at the plan's mailbox limit keeps the words
    "mailbox limit" in its message. When it does not, `setup` still reports
    Molted's own sentence, as a refusal it does not recognise.
16. That a reply to an alert sent from a mailbox on the developer's own
    domain reaches Molted. That needs the domain's incoming mail records to
    point at Molted, which is why the docs recommend a subdomain used for
    nothing else.
