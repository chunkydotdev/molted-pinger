# Molted lists notes

What the status page's subscriber feature (#16) relies on in Molted's lists,
and the design that follows from it. This answers #19.

"Reference" is Molted's public agent reference (https://molted.email/skill.md),
cited by section. "CLI help" is the help text of the published `molted` CLI.
"Confirmed with Molted" means the behaviour was checked with Molted's
maintainers. Nothing here has been run against production yet.

## What the design relies on

| Fact | Checked | Date |
|---|---|---|
| A list can require double opt-in. Subscribing an address then stores it as `pending`, and it becomes `active` only when the person confirms. | Reference, Email Lists | 2026-12-01 |
| The confirmation email is not sent by the subscribe call. Subscribing records the event `list.subscribe.pending`, which carries a `confirmationUrl`. The email is sent by a journey on that event, with a stored template that uses `{{confirmationUrl}}`. The workspace has to have that journey, active. | CLI help (lists). Reference, Journeys and Templates | 2026-12-01 |
| The confirm link opens a page on Molted's host with one button. Only pressing the button confirms. | Reference, Subscriber Management | 2026-12-01 |
| The link is valid for 48 hours. An address that never confirms is dropped after 7 days. While it is pending, subscribing it again sends no second email. | CLI help (lists). Confirmed with Molted | 2026-12-01 |
| The subscribe box should call `POST /v1/agent/lists/:id/subscribers`. The capture route is meant for a different job (collecting a contact with an optional note to them) and its email is not the confirmation. | Reference, Email Lists and Email Capture | 2026-12-01 |
| Whether someone confirmed or unsubscribed is read by listing the list's subscribers, each with a `status`, or from the list's stats. There is no event for it. | Reference, Email Lists | 2026-12-01 |
| A list broadcast (`POST /v1/agent/lists/:id/send`) is one pass over up to 500 active subscribers. It is not built to be resumed: a recipient held back by a send limit is not retried, and calling it again sends to everyone again. | CLI help (lists). Confirmed with Molted | 2026-12-01 |
| A single send (`request-send`) with a `_` template id and inline content is transactional and is idempotent on the caller's `dedupeKey`. This is how the pinger already sends alerts. | `docs/molted-api-notes.md`, Sending | 2026-12-01 |
| A single send whose body contains `{{molted:unsubscribe_url}}` gets a signed unsubscribe link and the one click unsubscribe headers. That unsubscribe covers every send from the workspace, not one list, and only a person can undo it. | Reference, System Variables, and Agents may tighten, never loosen | 2026-12-01 |
| The pinger can also unsubscribe an address from the list itself with `POST /v1/agent/lists/:id/unsubscribe`. | Reference, Subscriber Management | 2026-12-01 |
| Send limits (monthly, daily, hourly) are per workspace. Confirmation emails, notices and the owner's own alerts share them. Free allows 3,000 a month, 100 a day and 40 an hour, and a new Free workspace starts lower (20 a day in its first week, 50 in its second). | Reference, Activate billing | 2026-12-01 |
| Free sends from Molted's shared domain. A sender address on the product's own domain needs a paid plan. | Reference, Activate billing | 2026-12-01 |
| An agent key that reaches the whole workspace can create the list, the template and the journey and activate it. No person is needed for any of it. | Reference, Email Lists, Templates and Journeys | 2026-12-01 |
| Confirm and unsubscribe pages are Molted's own pages. They do not carry the status page's branding and do not link back to it. | Confirmed with Molted | 2026-12-01 |

## Assumptions (not settled)

1. That the whole flow works in production: template, journey, the pending
   event, the confirmation email, the button, the row turning `active`.
2. That a journey can be limited to one list with a trigger condition on the
   list id.
3. That mail clients show a one click unsubscribe for these notices.
4. That a status notice counts as transactional mail where the page owner
   lives. Subscribers asked for exactly these emails and confirmed. It is the
   owner's call.

## What this means for the design

The epic said notices are "sent through Molted lists". That changes: the list
is where subscribers live, and the pinger sends the notices itself.

1. One Molted list with double opt-in is the subscriber register. The pinger
   keeps no subscriber addresses of its own on disk beyond the send queue.
2. `setup` creates four things: the list, a transactional confirmation
   template, a journey on `list.subscribe.pending` for that list, and its
   activation. `doctor` checks all four and shows how many addresses are
   pending. A missing or paused journey means nobody can confirm, so it is an
   error, not a warning.
3. The subscribe box calls the list's subscribe route and always gives the
   visitor the same answer ("Check your inbox. The link is valid for two
   days."), whatever the state of the address.
4. A public form lets a stranger spend the workspace's send allowance, which
   the owner's alerts also need. So the pinger limits subscribes per address
   and per client, caps confirmations per hour and per day well below the
   plan, and always serves the owner's alerts first.
5. On publish, the pinger reads the active subscribers and queues one job per
   subscriber and update in its own outbox.
6. Each job is one `request-send` with a `_` bucket id per update and the
   dedupe key `notice:<update id>:<address>`. That makes a notice resumable
   after a restart and never sent twice.
7. The pinger paces the queue under the hourly and daily limits. When a limit
   holds notices back, the page and `doctor` say how many are waiting and why.
8. Every notice carries `{{molted:unsubscribe_url}}`. An address Molted
   reports as unsubscribed or suppressed is removed from the list and skipped.
9. The docs say plainly: confirm and unsubscribe pages are Molted's, an
   unsubscribe from a notice stops all mail from that workspace to that
   address, and a new Free workspace can send 20 emails a day in its first
   week, so a page with many subscribers needs a paid plan.
