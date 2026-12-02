# Design (v1)

## Goal

A developer tells their agent "watch these URLs and email me when one breaks".
The agent clones this repo, runs one setup command and writes one config file.
The developer clicks one link in an email. After that, alerts arrive as email
threads the developer can answer.

## Shape

One Node 24 process, zero runtime dependencies, SQLite through `node:sqlite`,
TypeScript run by Node's type stripping. Also packaged as one Docker container.

Everything the pinger knows about Molted's API is in `molted-api-notes.md`,
each fact with where it was checked. Where this design depends on one of them
it says so.

## Config: `pinger.config.json`

Written by the agent. Validated on load, with errors that name the field.

```json
{
  "alertTo": "dev@example.com",
  "defaults": {
    "intervalSeconds": 60,
    "timeoutMs": 10000,
    "slowMs": 2000,
    "failAfter": 3,
    "recoverAfter": 2,
    "slowAfter": 3,
    "remindEveryMinutes": 360
  },
  "limits": { "maxEmailsPerDay": 30 },
  "checks": [
    {
      "id": "api-health",
      "name": "API health",
      "url": "https://api.example.com/health",
      "method": "GET",
      "headers": { "Authorization": "Bearer ${env:API_HEALTH_TOKEN}" },
      "expect": { "status": [200], "bodyIncludes": "ok" }
    }
  ]
}
```

- `${env:NAME}` is replaced from the environment in `url`, header values and
  `body`. A missing or empty variable is a config error that names the field
  and the variable, never an empty string. Resolved values are never logged or
  shown in the UI.
- `id` is a stable slug (`[a-z0-9-]`, at most 63 characters, unique). State is
  keyed on it.
- `expect.status` is a list of codes or ranges (`"2xx"`). Default `["2xx"]`.
- Every `defaults` field can be overridden per check.
- Minimum interval 10 seconds.
- `remindEveryMinutes` is at least 15, or 0 for no reminders. Under 15 minutes
  a reminder would run into Molted's 10 minute cooldown.
- `limits.maxEmailsPerDay` is 1 to 1000.
- `mailbox` (optional) is the address alerts are sent from. See "Senders".
- An unknown field is an error, at every level. A typo such as `failafter`
  must not silently fall back to the default.
- **What is safe to show.** Each check has a `displayUrl`: the url as written
  in the config with userinfo, query and fragment removed. `${env:}`
  references in it stay as written. The status page, the API, the emails and
  the `check` command show only that. The resolved `url`, `headers` and `body`
  go to `fetch` and nowhere else.
- A check that is removed from the config has its open incident closed at the
  next start, with no email.

## Check and state machine

A check result is `ok`, `slow` (expectation met, latency over `slowMs`) or
`fail` (wrong status, missing body text, timeout, network or TLS error), with
the latency and a short reason.

The reason is built from fixed words, the status code and numbers (`status
500`, `timed out after 10000 ms`, `connection refused`). It never contains the
URL, a header or any part of the response body, so it is safe to store, log
and email. Redirects are followed. With `bodyIncludes`, at most 1 MB of the
body is read.

Check state is `up`, `slow` or `down`:

- `down` after `failAfter` consecutive `fail` results.
- `slow` after `slowAfter` consecutive `slow` results while `up`.
- back to `up` after `recoverAfter` consecutive `ok` results.
- `slow` to `down` follows the `down` rule. `down` to `slow` is not a
  transition: a down check recovers to `up` first.
- While a check is `down`, a `slow` result counts towards recovery like an
  `ok`. The expectation is met again, and without this a check that comes
  back slow would stay "down" forever. While a check is `slow`, only `ok`
  results count.

A transition out of `up` opens an incident. The transition back to `up` closes
it. State and streaks are saved to SQLite after every result, so a restart
never re-alerts and never loses a streak.

## Alerts

One incident is one email thread:

1. opened: subject `[down] API health #a1b2c3` or `[slow] API health #a1b2c3`,
   with the reason, the last results and the time it started.
2. escalated, when a slow incident turns down.
3. reminder every `remindEveryMinutes` while open and not acknowledged.
4. recovered: with the total duration.

### How one incident becomes one thread

This depends on three Molted facts (`molted-api-notes.md`, Sending, a to c).

- Molted starts a **new thread for every send that names no `threadId`**. So
  the first email of an incident is sent without one and becomes the thread.
- The send response has **no thread id**. The pinger finds the thread by
  listing the threads of its mailbox for the recipient and matching the
  subject. That is why every incident has a six character reference in its
  subject (`#a1b2c3`): the subject is unique per incident. Threads Molted
  made for a blocked send (`metadata.queue`) are skipped.
- Every later email of the incident is sent **with that `threadId`**. Molted
  does not add threading headers on this route, so the pinger sets
  `In-Reply-To` and `References` to the first message's `Message-ID` and uses
  the subject `Re: <first subject>`. The event (escalated, reminder,
  recovered) is in the first line of the body, not in the subject.
- "The first email" is whichever email Molted accepts first. Usually that is
  the opened alert. After a mute it can be a reminder.
- If the thread cannot be found (Molted's projection into a thread is
  best-effort), later emails wait up to 5 minutes and then start a new thread
  that becomes the incident's thread.
- If Molted answers 404 or 409 for the thread (deleted, held for review, or
  taken over by a person), the next email starts a new thread.

### Outbox rules

- Emails go through an **outbox** table. Rows of one incident go out in order.
- A send Molted answers with `status: "blocked"` for a reason that clears on
  its own or once a person acts (`cooldown`, the hourly, daily and monthly
  limits, `free_sends_paused`, `tenant_paused`, `mailbox_paused`,
  `trial_not_activated`, `subscription_expired`, domain throttles) stays in
  the outbox and is retried after 2, 4, 8 and then every 15 minutes. Any
  other block reason (for example `suppressed`) marks the row failed. Both
  show up as the last send error.
- A transport error or a 5xx keeps the row and retries it after 30 seconds,
  doubling up to 10 minutes.
- **Dedupe key:** `pinger-<incident ref>-<event>[-<n>]-a<attempt>`. It is
  deterministic, so a crash and retry never sends twice. `attempt` goes up
  only when Molted answered `blocked`, because a blocked send uses up its
  key in Molted and the same key would answer `duplicate` for ever. A
  transport error retries with the same key. `blocked: duplicate` therefore
  means "Molted already has this send" and the row counts as sent.
- **Cooldown buckets:** the template id is `_pinger-<event>-<check id>`
  (`_pinger-opened-api-health`), with the content inline. Molted's cooldown
  is per bucket, recipient and mailbox for 10 minutes, so a recovery is never
  blocked by the alert before it and one check never blocks another. The one
  case left is the same event for the same check twice within 10 minutes (a
  flapping check). The pinger holds that email itself until the 10 minutes
  are over, because asking Molted would only produce a blocked thread.
- **Dropped alerts:** when an incident closes and no email of it was ever
  accepted, everything it still has in the outbox is dropped and no recovery
  is sent. Nobody was told it was down, so nobody is told it is back. When
  an incident closes, reminders that did not go out yet are dropped too.
- `limits.maxEmailsPerDay` is a hard cap per UTC day (default 30) on
  everything in the outbox, command confirmations included. When it is hit,
  one notice says alerts are paused until midnight UTC, and the status page
  shows it. The notice is the one email over the cap. Held emails go out
  after midnight if their incident is still relevant. `test-alert` is a
  manual action and is not counted.
- `pending_approval` (the mailbox's autonomy level asks for a person) counts
  as sent and is shown as a send problem, since nothing arrives until a
  person approves it in Molted.
- Send failures are visible: the status page and `doctor` show the outbox
  depth and the last send error. A monitor that cannot alert must say so.

## Replies

The pinger polls the threads of open incidents (and incidents closed in the
last 24 hours) for inbound messages, once a minute. The first non-empty line
of the reply text is matched, case-insensitively, against:

- `ack`: stop reminders for this incident.
- `mute <n>m|h|d`: no emails for this check until then. Recovery included.
  At most 30 days.
- `unmute`
- `status`: reply with the current state of every check.
- `publish`, `update <text>` and `resolve`: post to the public status page.
  They take text, need more trust and have their own rules. See "Publishing
  incidents" below.

The line has to be the command and nothing else (one trailing `.` or `!` is
allowed, and it is at most 40 characters). Anything else is ignored, and
ignored replies get no answer. A recognised command gets a short confirmation
in the thread. One ignored reply is answered: a publishing command from
`alertTo` that only lacks the proof of its sender, once per incident (see
"A refused publishing reply is answered once" below).

A message is acted on only when all of this holds:

- it is in the thread of one of our incidents. Molted only links a message
  into a thread by our own Message-ID or with a DMARC pass for the sender. A
  spoofed reply lands in a new thread, which the pinger never reads;
- its direction is `inbound`;
- its sender is `alertTo` (compared without case, a display name is fine);
- Molted put no flag on it other than `injection_risk`, does not recommend
  isolating it, its injection risk is not high and its DMARC result is not
  `fail`. `injection_risk` below high is let through because Molted sets it
  on an honest reply that quotes the alert;
- it was not processed before. Message ids are remembered.

Mute details: a muted check's alerts are dropped when they would be sent, not
queued. The confirmation of the mute itself still goes out. After the mute
ends, an incident that is still open gets its next reminder.

## Setup and doctor

`node src/cli.ts setup --email <address>` is idempotent and safe to re-run.

Three rules hold for `setup` and `doctor` alike.

- **`ready` is true exactly when the exit code is 0.** It is about the
  whole install, not about Molted alone. A subscriber step that failed, a
  test alert that Molted blocked or a monitor that is not running all mean
  `ready: false`. What Molted says about the workspace alone is in the
  doctor report under `molted.readyToSend`. A wrapper in
  `test/setup-run.ts` checks the rule on every `setup` and `doctor` call
  the suite makes, and a test fails if a test file goes around it.
- **`setup` never treats a config that does not load as a config that is
  not there.** When the file exists and is not valid, the report has a
  `config` step with the status `error` and the config error's own text,
  the exit code is 1, and nothing that needs the config is done: no
  subscriber list, and no test alert to an address that would be a guess.
  A step that waits on the person stays ahead of it, so `next` still sends
  the agent to them first. A file that does not exist is not an error,
  because on a first run the Molted account comes before the config.
- **A `do` names a command that works as written**, with
  `--env-file-if-exists=.env` and, for `setup`, `--email <address>`
  (`src/commands.ts`). The same form is in the email that answers a
  refused publishing reply.

The steps of `setup`:

1. Credentials. `MOLTED_API_KEY` in the environment means an existing
   workspace: store nothing. Otherwise the key in `data/credentials.json` is
   used if there is one. Otherwise sign up with the developer's address and a
   random password, create an API key and save it to `data/credentials.json`
   (0600). The password is kept in `data/signup-pending.json` (0600) from
   just before the sign-up call until the key is stored, and deleted then.
   That is what lets the next run finish a sign-up that created the account
   but lost its answer or failed on the key call: it signs in with the kept
   password and carries on. The key call is tried three times in one run. A
   sign-up Molted refuses keeps nothing. The password stops working when the
   person takes the account over and sets their own. The sign-up carries
   `X-Molted-Client`, as the Molted CLI does, which marks it as an agent.
   The sign-up name is the developer's (`--name`, else `MOLTED_USER_NAME`, default the part of the
   address before the `@`), because Molted uses it for the account, the
   workspace and the welcome email, and the account becomes the developer's
   own. The mailbox of a workspace this tool signed up is then renamed once
   to `molted-pinger`, so alerts still show the tool as the sender. Its
   address comes from the person's name. A failed rename never fails setup
   and is tried again on the next run. A workspace that came with
   `MOLTED_API_KEY` is never renamed. Which mailbox sends what, and what
   else `setup` may create, is in "Senders".
2. `GET /v1/agent/setup`. If the plan step blocks: `activate-free` when
   billing status offers it, otherwise `POST /v1/agent/login-token` and report
   what the developer has to do (open the take-over email, or open a claim
   link). A claim link is stored next to the key and reused, because Molted
   gives out 5 an hour.
3. When ready: send one test alert to `alertTo`. Its dedupe key is derived
   from the address, so a re-run never sends a second one.

Output is JSON with `ready`, `steps[]` (`id`, `status`, `owner` agent or
human, `why`, `do`) and `next`. Step ids are `credentials`, `plan` and
`test_alert`, and `molted_base_url` in front of them when that variable is
set. Statuses are `done`, `todo`, `waiting`, `blocked`, `warning`
and `error`. Exit code 0 when ready, 2 when waiting on the human, 1 on error.
The report never contains the key or the password.

`--wait` polls until the human step is done or a timeout passes (10 minutes,
`--wait-timeout <seconds>` changes it). It polls with two reads (setup and
billing status), not with the whole setup, so waiting never asks Molted for
another take-over email.

`doctor` is read-only (it only sends GET requests to Molted) and adds local
facts: config valid, each check run once, daemon running (a heartbeat in the
database younger than 30 seconds, and not marked as a clean stop), outbox
depth and last send error. A check
that fails during doctor is a `warning`, not an error: the endpoint may really
be down. `doctor` lists what it did not look at in `notChecked` (whether mail
reaches the inbox, and the Cloudflare Tunnel).

Other commands: `run` (the daemon: scheduler, notifier, reply poller, HTTP
server), `check` (run every check once and print results, no alerts),
`test-alert`.

### Warnings: what works and is probably not meant

Added on 2026-12-01 after a fresh agent set the public page up from
`README.md` and `AGENTS.md` alone, against a stand-in for Molted. The tool
passed three things in silence. Each is now a step with the status
`warning`. A warning never changes `ready` or the exit code and `next`
never points at it, because tests and demos do all three on purpose. So
the docs tell an agent to read every step that is not `done`, also after
exit code 0.

**An alert address that cannot receive mail.** `reservedMailDomain` in
`src/config.ts` knows `example.com`, `example.net` and `example.org` with
everything under them, the top-level names `.example`, `.test`, `.invalid`
and `.localhost`, and `localhost` itself. For such an `alertTo`, the
`test_alert` step of `setup` and the `config` step of `doctor` are a
`warning` that says mail to it reaches nobody and what to change, and
`check` prints the same under `warnings` and on stderr. The config loader
does not refuse the address. With a claim link, where the sign-up address
is such an address, the `do` of the waiting `plan` step, and so `next.do`,
also says to ask for a real `alertTo`, as long as the alerts would go to a
reserved address. After the claim the `test_alert` step carries it.
`setup` still sends the test alert to the reserved address, as before.

What it does not cover. It is a list of names, not a check that an inbox
exists. A typo on a real domain, a domain without mail, a full mailbox
and an address that belongs to someone else all pass as `done`. After the
claim the reminder is in a `warning` step, and `next` is `null` while it
is there, so an agent that reads only `next` misses it. Whether production
Molted accepts or refuses a send to a reserved address was not looked at.
The fake accepts it.

**Subscribers without `public.pageUrl`.** `configWarnings` in
`src/config.ts` returns it, `check` prints it, and `doctor` has a
`page_url` step for it. Notices then carry no link, which is correct and
is the right state while the hostname does not exist.

What it does not cover. It does not look at the address at all. A
`pageUrl` that is set and wrong, that points at the private port, or that
nobody can reach yet gives no warning. `setup` does not print it.

**A run that talks to a stand-in.** When `MOLTED_BASE_URL` resolves to
anything but the default, the first step of `setup` and of `doctor` is
`molted_base_url`, on every way out of `setup`. It names the host and port
only, because a base URL can carry a password or a token. A claim link
printed in such a run is whatever that server returned and is left as it
is. `.env.example`, the usage text and the README table now all name the
variable, described as for testing, and `test/examples.test.ts` fails when
one of the three places has a variable the others lack, or when the code
reads a variable from the environment that the usage text does not name.

What it does not cover. `check`, `test-alert`, `incident` and `run` do not
say it. `run` logs no line about it. A stand-in reached by other means,
such as a hosts entry or a proxy for the real name, is invisible to it.
The variable test knows two names it lets pass on purpose
(`PINGER_REPLY_POLL_SECONDS`, which only tests shorten, and Node's own
`NODE_TEST_CONTEXT`), and it finds a read only when the code spells it
`env.NAME`.

**A clean stop.** `run` marks its last heartbeat as stopped when it ends
on SIGINT or SIGTERM, and `doctor` then says "The monitor is not running.
It was stopped at" with the time, at once. Before, it said "The monitor
is running." for up to 30 seconds after a stop, which is what an agent
sees when it starts the monitor for a short check and stops it again.

What it does not cover. A monitor that is killed or crashes writes no
mark, so `doctor` still calls it running for up to 30 seconds. `doctor`
reads the database of its own data directory. It says nothing about a
second monitor with another data directory.

Each of these has a test that was seen to fail, and each guard was broken
on purpose once more after it was built (eight changes, each caught), in
`test/honest-setup.test.ts` and `test/examples.test.ts`.

## Status page and auth

This is the private page, for the owner. The public one has its own section
below.

`run` serves a status page (`/`), a JSON API (`/api/status`) and `/healthz`.
The page is server-rendered HTML with no client framework and no script: each
check's state, last latency, a recent history strip, open incidents, and the
alerting health (Molted ready, outbox depth, last error, daily cap). It
reloads itself every 30 seconds.

Three things on the page exist so it cannot mislead:

- **Stale data.** A check with no result for longer than three intervals (or
  one interval plus its timeout plus 30 seconds, whichever is longer) is
  shown as "no fresh result" with how long it has been and what it was when
  last seen. After a start, the same grace runs from the start time. The
  headline never says "Everything is up" while a check is stale: what is
  known to be down comes first, then what is not known. How this was driven
  to fail: with the rule switched off, the two stale tests fail. What it does
  not cover: a dead process serves no page at all, so this catches a stuck
  scheduler or a stuck check, not a stopped monitor. Watch `/healthz` from
  outside for that.
- **Recent incidents.** Incidents closed in the last 7 days, newest first,
  ten at most, each with how long it lasted.
- **Uptime and typical response time** per check for the last 24 hours and
  7 days. Uptime is the share of results that were not failures (slow counts
  as up). Typical is the median latency of answers that came back as
  expected. A window that is not full says how much data it has ("over 5
  hours of data"), and a check with no results shows no figure at all, never
  100%. Raw results are kept for 7 days.
- **Uptime over 30 and 90 days**, from the daily rollups ("History and
  rollups" below) and today's results. Each is shown only when it holds more
  results than the figure before it, so a three day old install does not
  repeat one number four times. It names the days it has ("99.09% up over 28
  days of data, 2 days without data") and reads "in the last 30 days" only
  when every day has data. These two figures carry no typical response time:
  a median of daily medians would not be a median. In `/api/status` they are
  `uptime.month` and `uptime.quarter` (`percent`, `days`, `daysWithoutData`,
  `results`), null without data.

The same fields are in `/api/status` (`stale`, `staleMinutes`, `uptime`,
`recentIncidents`).

The page wears Molted's look and says where it comes from: the Molted mark
beside the name, a headline that states the worst state in words ("1 check is
down."), black on white with hairline cards, lilac only as light behind the
headline, and a footer line that it is an open source tool from molted.email
with a link to the source. It names Molted's fonts first and falls back to
system fonts. It loads nothing from another host (no fonts, scripts or
images), and outbound links send no referrer, so the address of a status page
is never passed on.

- Binds `127.0.0.1` by default (`PINGER_HOST`, `PINGER_PORT`, default 8377).
- Binding any other address requires `PINGER_PASSWORD`. Without it the
  process refuses to start, before it reads the config or opens a socket.
  An empty password counts as none. There is no "first visitor sets the
  password".
- With a password set, every route except `/healthz` requires HTTP Basic auth
  (constant-time compare of the password, any username). Only the exact path
  `/healthz` is open, and it answers `{"ok":true}` and nothing else.
- Only GET and HEAD. v1 has no config editing in the UI, so the UI cannot be
  used to make the server request arbitrary URLs. The editor and its guard
  are a later issue.

## Public status page

A `public` section in the config switches on a second page that anyone may
read: the state of the parts of a product, by the names the owner chose, and
the incidents the owner posts to it. With `public.subscribers.enabled` it also
has a subscribe box and emails subscribers about each update (see
"Subscribers").

Without the section nothing changes: no listener, no log line, and the
variables below are not read.

### Config

```json
{
  "public": {
    "title": "Acme status",
    "description": "Live state of the Acme website and API.",
    "url": "https://acme.example/",
    "liveStates": true,
    "attribution": true,
    "accent": "#7c3aed",
    "logo": "branding/logo.svg"
  },
  "checks": [
    { "id": "api-health", "name": "API health", "url": "https://api.example.com/health",
      "public": { "name": "API", "group": "Platform" } },
    { "id": "internal-queue", "name": "Queue depth", "url": "https://api.example.com/internal/queue" }
  ]
}
```

- A check is public only if it has its own `public` block. A check without
  one never appears, so a new internal check cannot show up by accident.
- `public.title` is required, one line, at most 80 characters.
  `description` is one line of at most 300. `url` is the product's own site,
  `http` or `https`, with no username or password. `accent` is a hex colour,
  `#rgb` or `#rrggbb`, and nothing else: it is written into a style sheet.
  `liveStates` and `attribution` are `true` or `false`, both default `true`.
  `logo` is the path of a local image file (see "Logo").
- A check's `public.name` is required in the block (one line, at most 100
  characters). `public.group` is optional (at most 60).
- Unknown fields are errors here too.

Decisions the issue left open:

- **Public fields are never filled from the environment.** `${env:NAME}` in
  a public field stays as written. Nothing resolved can arrive on the page
  through them.
- **A `public` section needs at least one public check**, and a check's
  `public` block needs the section. Both are config errors. An empty page
  could only say all is well about nothing, and a block without the section
  would be a page the owner thinks exists.
- **A name is unique within its group.** Two components that read the same
  cannot be told apart by a visitor.
- **The example config stays private.** `pinger.config.example.json` has no
  `public` section, because copying an example must not publish anything.
  The public variant is `pinger.config.public.example.json`.

### The model

`buildPublicStatus` in `src/public.ts` writes a new object field by field. It
is never a copy of the private report with fields removed. Every value in it
is a field of the `public` config, a word from a fixed vocabulary, or the time
of the report. A check's id is used to look its results up and goes no
further. The whole shape:

```json
{
  "generatedAt": "2026-12-01T12:00:00.000Z",
  "page": { "title": "Acme status", "description": null, "url": null, "accent": null, "attribution": true, "logo": null },
  "overall": { "state": "partial_outage", "text": "Partial outage" },
  "groups": [
    { "name": "Platform", "components": [ {
      "name": "API", "state": "outage",
      "history": [ { "day": "2026-11-30", "state": "minor_outage", "uptime": 99.31, "failures": 12, "partial": false } ],
      "uptime": { "percent": 99.95, "days": 23, "daysWithoutData": 2 }
    } ] }
  ],
  "incidents": [
    { "id": "3f9a1c2b7d4e", "title": "Outage affecting API", "impact": "outage", "components": ["API"],
      "startedAt": "2026-12-01T11:40:00.000Z", "resolvedAt": null,
      "updates": [ { "id": "8c1d0e5a9b2f4c67", "status": "investigating", "text": "We are investigating an issue with API.", "at": "2026-12-01T11:40:00.000Z" } ] }
  ]
}
```

- **Component state.** `operational` for up, `degraded` for slow, `outage`
  for down, and `unknown` when the check is stale (the same rule as the
  private page, one shared function) or has never produced a result. A state
  nobody has confirmed is never shown as operational.
- **History.** 90 UTC days per component, oldest first, today last. Each
  day is a date, one of `no_data`, `operational`, `degraded`, `minor_outage`
  or `major_outage`, the share of that day's checks that did not fail, the
  number of failures, and whether the monitor ran for only part of the day.
  A day without data has `uptime: null`. No time of day, no response time,
  no reason. "History and rollups" below has the rules.
- **Uptime.** One figure per component over the days that have data, with
  how many days that is and how many were left out. `null` when no day has
  data. Never 100% by default.
- **Groups** come in the order they first appear in the config, and
  components keep config order inside a group. Components without a group
  form one group with the name `null`, shown as "Components" when it is the
  only one and "Other" otherwise.
- **Overall line.** "Major outage" when every public component is down,
  "Partial outage" when some are, then "Degraded performance", then "Status
  unknown" when nothing fresh is known, and "All systems operational" only
  when every component is. One case the issue did not name: some components
  operational and some unknown. That reads "Status partly unknown" (state
  `unknown`), because "All systems operational" would be a claim nobody
  checked. What is known to be wrong comes before what is not known, so a
  slow component beside a blind one reads "Degraded performance".
- **`liveStates` off.** Components show `operational`, an empty `history`
  and `uptime: null`, whatever the monitor sees, until a published incident
  says otherwise. History is hidden as well because bars of failures beside
  the word operational would publish exactly what the switch is there to
  hold back. The rollups are still written, so the history is there the day
  the switch is turned on.
  `publishedState(checkId, published)` takes the open posts and returns the
  worst impact one of them declares for that check.
- **`incidents`** holds only what the owner posted ("Publishing incidents"
  below). The monitor's own incidents are private and are never copied into
  it. A value in a post is one more kind of public value beside the three
  above: words the owner chose to publish.

### The page

Server-rendered HTML with no script, the same look as the private page (black
on white, hairline cards, the serif headline with the lilac light behind it).
The owner's `title` is the page's name and the overall line is the headline.
The accent colour is used in two places only: a dot beside the title and a
thin rule along the top. With a logo, the logo takes the place of the dot.
The page may be indexed (`robots` is `index,
follow`; the private page stays `noindex`), refreshes itself every 60
seconds, loads nothing from another host, and its outbound links carry
`rel="noreferrer noopener"`. The one image it can show is the owner's logo,
from its own listener.

With `attribution` on, the footer reads "Open source status page by
molted.email" with links to molted.email and the repository. With it off the
page does not mention Molted at all.

The renderer checks the accent and the product link again before it writes
them, although the config already did. It is exported and takes a model, so
it does not trust where the model came from.

### Logo

`public.logo` names one image file on disk. `src/logo.ts` reads and checks
it when the config is loaded (the path rules are in `src/assets.ts`, shared
with the fonts and the stylesheet of the theme), and from then on the pinger holds its bytes in
memory. No request ever reaches the file system.

```json
"public": { "title": "Acme status", "logo": "branding/logo.svg" }
```

**It is a file, never a URL.** The page loads nothing from another host, and
a logo is no exception. A value with a scheme, or one that starts with `//`,
is refused.

**What is checked, in this order.** Each refusal is a config error that
starts with `public.logo`, so a bad logo stops `check`, `doctor` and `run`
instead of showing a broken image on a live page.

1. The value is one line of text, not a URL and not an absolute path, and
   its name ends in `.png`, `.svg`, `.webp`, `.jpg` or `.jpeg`.
2. The path as written stays inside the directory of the config file. This
   is decided before the file system is asked anything, so the error for
   `../x.png` is the same whether or not that file exists.
3. The path as the file system resolves it stays inside that directory too,
   so a symlink cannot lead out. A symlink that stays inside is followed.
4. It exists, is a regular file, and is at most 200 KB (204,800 bytes).
5. Its content is what its name says. PNG, JPEG and WebP are recognised by
   their first bytes. An SVG has to be valid UTF-8 whose root element is
   `svg` and is closed, after an optional XML declaration, comments and a
   document type without an internal subset. That is a check of the shape.
   It is not an XML parser, and it does not look inside the drawing.

No error names a directory. The message says what is wrong with the field.

**What is kept.** The bytes, the content type, whether it may be the
favicon, and a path of the form `/logo-<16 hex>.<ext>`, where the hex is
the start of the SHA-256 of the bytes. Where the file lives is not kept
anywhere in the loaded config, so nothing served later can say it.

**How it is served.** The public listener answers `GET` and `HEAD` on that
exact path with the bytes, the content type, `x-content-type-options:
nosniff`, `cache-control: public, max-age=31536000, immutable` (the hash is
in the path, so a new logo has a new address) and a
`content-security-policy` of `default-src 'none'` with `sandbox`. An SVG
that someone opens directly can therefore run no script and load nothing.
The policy still allows inline styles, as the page's own does, because an
SVG may carry a `style` element and nothing can be fetched through one.
Every other path that starts with `/logo` is a 404 like any unknown path.
The private listener has no such route.

**On the page.** `<img class="logo" src="/logo-….svg" alt="the title"
height="28">` beside the title, in place of the accent dot, 28 pixels high
and at most 180 wide. A PNG or SVG is also the favicon (`<link
rel="icon">`). WebP and JPEG are not, because not every browser takes them
as one. With a logo the page's own policy gains `img-src 'self'`, and only
then. The renderer checks the path against the same pattern again and
falls back to the dot for anything else.

**Without a logo nothing changes.** The page and its headers are byte for
byte what they were before logos existed. A test pins that, and it was
compared once against the commit before this slice with a hash of the page
in three shapes.

**In the public model** `page.logo` is that path or `null`.

**Docker.** The compose file mounts `./branding` read-only at
`/config/branding`, beside the config at `/config/pinger.config.json`. So
`"logo": "branding/logo.svg"` is the same line with plain Node and in the
container. `branding/` is gitignored apart from `example-logo.svg`, which
`pinger.config.public.example.json` names so that the example loads.

**Tests** (`test/logo.test.ts`). Every refusal above, the headers, the 404s
around the path, the private listener, the page with and without a logo,
and `check` and `run` as child processes. Each guard was broken on purpose
and seen to fail: 22 changes to `src/logo.ts` and `src/public.ts`, one at a
time, among them each containment check alone, the size limit, the content
check, the URL refusal, the exact path match, `sandbox`, `nosniff`, and
three ways of letting the file's location out, which the leak guard caught.

What this does not cover. The file is checked once at start, so a file
swapped on disk later is not noticed until a restart (the old bytes keep
being served). No
image is decoded, so a file with the right first bytes and a broken rest is
accepted and shows as a broken image. Nobody has looked at a logo in a
browser other than headless Chrome, and the logo was never served from a
container.

### Theme

`public.theme` holds named settings for colours and fonts, and
`public.customCss` names a stylesheet of the owner's own. Both are read and
checked when the config is loaded (`src/theme.ts`). What comes out is one
string of CSS and the bytes of the font files. The renderer appends the
string to the page's one `style` element, after everything built in, and
the listener serves the fonts. Neither is part of the public model, so
`/api/status` is the same with and without a theme.

**Why the config file and not environment variables.** The public settings
already live in the config. Values there are validated with an error that
names the field. A CSS value is awkward to quote in an env file. And the
`${env:NAME}` rule stays simple, because nothing under `public` is ever
filled from the environment.

**Colours.** `background`, `text`, `muted`, `card` and `border` take a hex
colour in the forms `#rgb`, `#rrggbb` and `#rrggbbaa`, and nothing else. No
names, no functions, no `var()`. The value is written into a style sheet,
and a pattern that admits only hex digits is the whole defence against a
value that carries other CSS. `accent` keeps its place directly under
`public` and its own, older rule (`#rgb` or `#rrggbb`), so a config from
before the theme still loads. `background` has to be opaque, because
everything else is drawn on it. `glow` is a hex colour or `false`.

They become the custom properties the built-in styles already use (`--bg`,
`--fg`, `--dim`, `--line`), a `.card` background and a `.hero::before`
rule. A dark background also sets `color-scheme: dark`, so the form
controls of the subscribe box follow.

**The state colours are not themeable.** Operational, degraded, outage and
no data mean the same on every page that runs this tool. The theme has no
field for them.

**Contrast.** An owner must not be able to ship a page on which "outage"
cannot be seen. When the theme sets any of `background`, `card`, `text` or
`muted`, these are checked, with the WCAG formula, and a failure is a
config error under `public.theme` that names the two colours and the ratio.

- Text and secondary text need 4.5 to 1 against the background and against
  the cards. Where the theme sets none, the built-in colour is the one
  judged, so a dark background without `text` is refused with a sentence
  that says which field to set.
- The colours of operational (`#1f8a4c`), degraded (`#b7791f`) and outage
  (`#c8321f`) need 3 to 1 against the background and the cards.
- A see-through card or text colour is judged as it looks on what is
  behind it.

On greys the line falls between `#eaeaea` (passes) and `#e9e9e9` (amber at
2.999), and between `#212121` (passes) and `#222222` (red at 2.98). Tests
pin both sides of each, and of the text line at `#767676` and `#777777` on
white.

Decisions and limits of the check, said plainly.

- **"No data" and the light red of a day with a few failures are not held
  to 3 to 1.** On the built-in white page they are at 1.56 and 2.24, so
  the rule would refuse the default. A day without data is told apart by
  its height, a stub of 4 pixels, and every bar carries its state in words.
  On a dark background both are well above 3.
- The secondary text is checked as text, which the issue did not ask for.
  It is text.
- The built-in page is never judged. With no contrast-bearing field set,
  nothing is checked.
- The glow is not part of the check, and neither is anything the owner's
  stylesheet does. A stylesheet can paint a background on which nothing
  can be read. That is the owner's to look at.

**Fonts.** `font` is one of `default`, `system`, `serif` and `mono`, fixed
stacks of fonts a visitor's system has. Free text is not taken, because a
font family name is a CSS value like any other. `fontFile` and
`headingFontFile` name WOFF2 files, read by the rules every file shares
(below), at most 300 KB each. A static weight of a text face is 20 to
150 KB as WOFF2, and the file is held in memory and sent to every first
visitor. A file is recognised by its signature `wOF2` and by the length its
own header gives, which has to be the length of the file. Nothing more of
the font is parsed. Each is wired in with `@font-face`, under the family
names `pinger-text` and `pinger-heading`, with `font-display: swap`, and
the named stack stays behind it as the fallback. They are served at
`/font-<16 hex>.woff2` with `font/woff2`, `nosniff` and the same year-long
immutable cache life as the logo. With a font file the page's policy gains
`font-src 'self'`, and only then.

**Files.** The logo, the fonts and the stylesheet share one reader,
`src/assets.ts`, and so one set of rules. The value is a path relative to
the config file, never a URL, inside the config's directory as written and as the
file system resolves it, a regular file, under its size limit, read once.
No error names a directory and no path is kept after loading.

**The stylesheet.** `public.customCss` is a `.css` file of at most 100 KB
(the built-in styles are about 6 KB, and the file travels inside every copy
of the page). It has to be UTF-8 without control characters. It is appended
last, so its rules win over the theme's and the built-in ones.

It must not be able to leave the `style` element. Inside that element an
HTML parser looks for exactly one thing, the closing tag, so `</style` is
refused in every spelling, with any capitals and with white space after
`<` or after `/`, and also inside a CSS comment or string, where a CSS
parser would not see it and an HTML parser would. Anything else shaped like
a tag or an HTML comment (`<` followed by a letter, `!`, `/` or `?`) is
refused too. No stylesheet needs one, and `<` followed by a space, as in a
range media query, is left alone. The renderer checks once more and drops
a style that could end the element. The page declares UTF-8 in a header and
in a `meta` element, so there is no other encoding to hide in.

**Nothing from another host, whatever the file says.** That is the job of
the page's `content-security-policy`, not of reading the CSS.
`default-src 'none'` stays. `style-src` is `'unsafe-inline'` with no host,
which stops `@import`. Images may come from the page's own address when
there is a logo, fonts when there is a font file, and otherwise from
nowhere. A test serves a stylesheet with a remote `@import`, a remote
background image and a remote `@font-face` and reads the policy it gets.
The same was looked at once in headless Chrome. A second listener on
another port stood in for the other host and saw no request from the page,
and it did see requests for the image and the font from a copy of the page
served without the policy. An `@import` in the file is dead twice over,
because it comes after other rules.

A stylesheet cannot be stopped from hiding the attribution line, and
nothing tries. `public.attribution: false` is the way to remove it.

**Hooks.** Because owners now write selectors against the page, part of its
markup is a documented surface, listed in the README under "Hooks for your
stylesheet": the elements and class names of each part, and a state as an
attribute where one matters. `body[data-state]` is the overall state,
`.card.component[data-state]` a component's, `.card.post[data-state]` and
`[data-impact]` an incident's, and `.update[data-status]` an update's.
Each attribute takes its value from a fixed vocabulary and never from the
model as handed in. A test pins them. What is not in that table can change.

**The hooks are on every page**, themed or not. A documented surface must
not depend on the config, or a stylesheet written against one install would
not fit another.

**Without a theme** the page is the built-in one. It differs from the page
before this slice in one way only, on purpose. It has the hook attributes
above and the class `component`. The test named "without a theme and a
stylesheet the page is the same bytes" compares the renderer with no style,
with `null` and with the style of an empty theme, all on the current
markup. It does not compare against the page from before the hooks. With those removed it has the same hash as
before, compared once in three shapes. The private page is never touched. A test
renders it with and without a theme and compares.

**Tests** (`test/theme.test.ts`, and the leak guard). Every refusal for a
colour, a font and the stylesheet, the contrast lines from both sides, the
font route and its headers, the policy, the hooks, the private page, and
the example config with a whole theme through the real loader. Each guard
was broken on purpose and seen to fail, 42 changes one at a time, among
them each line of the contrast rule, each part of the closing-tag pattern,
the UTF-8 check, both containment checks, the exact font path, and each
directive of the policy opened to another host. The leak guard plants the
stylesheet and both fonts in a marked directory under marked names and was
seen to catch a file name on the page and a file name inside a served font.

What this does not cover. Nobody has looked at a themed page in a browser
other than headless Chrome, or with a real font file. The fonts in the
tests are 64 bytes with a valid header and no glyphs. The contrast check
knows nothing of the glow or of a stylesheet. The leak guard looks for the
planted names and the planted directory, so it would not notice some other
path of the machine in a response.

### The public listener

Its own listener with its own route table, in `src/public.ts`.
`PINGER_PUBLIC_HOST` (default `127.0.0.1`) and `PINGER_PUBLIC_PORT` (default
8378). It is started by `run` only when the config has a `public` section.

- `GET /` is the page, `GET /api/status` is the model above as JSON, and
  `GET /healthz` answers `{"ok":true}`. `HEAD` works on all three. Any other
  path is 404 and any other method is 405. Paths are matched exactly.
- With a logo there is one more path, the logo's own (see "Logo"), and
  with font files one for each (see "Theme").
- One route takes input, `POST /subscribe`, and only while the subscribe box
  is shown (see "Subscribers"). With subscribers off it does not exist and a
  POST gets the same 405 as before.
- No password and no bind guard, on any address. It can only serve a public
  model, so there is nothing to gate. The private server keeps its rule
  unchanged.
- The two servers share no route table and no handler. Both have a `/`, an
  `/api/status` and a `/healthz`, and each answers with its own shape.
- The model is built at most once every 5 seconds. Anyone can call this
  listener, and it must not be a way to make the database work. Responses
  carry `cache-control: public, max-age=30`.
- An error while building the status answers 500 with a fixed sentence.
- `PINGER_PUBLIC_PORT` equal to `PINGER_PORT` is refused at start. If the
  public port cannot be bound, `run` stops with an error instead of running
  without the page the config asked for.

### Publishing incidents

The page shows an incident only when the owner posts one. A failing check
alerts the owner privately, as it always did, and the public page gets a post
when the owner answers that alert with `publish`, or runs `incident publish`.
Nothing here is automatic, in either direction: no alert creates a post, and
no recovery closes one.

**What a post is.** A public id, a title, the affected public components, an
impact (`outage` or `degraded`), an optional link to the monitor incident it
was written about, and a list of updates. An update has an id, a status
(`investigating`, `identified`, `monitoring`, `resolved`), text and a time. A
post is open until it has a `resolved` update. Updates and posts are never
edited. The newest update can be taken back with `undo` (see "Subscribers",
Undo).

**Storage.** Three tables in the same SQLite file: `public_posts`,
`public_post_components` and `public_post_updates`.

- The public id is 12 random hex characters and an update id is 16. Neither
  is derived from anything. The monitor's incident ref is never used as one:
  the ref is in every alert subject, so it is private.
- A component row holds the internal check id and the public name as it was
  when the post was made. The id is only ever compared, to work out which
  component a post touches. The name is what the page shows. A post keeps
  the name it was published under: when the check is renamed, made private
  or removed from the config later, the post still says what it said. It
  was public when it was written.
- At most one open post per monitor incident. A partial unique index says
  so in the database, so two processes cannot both create one.
- An update made from a reply stores the id of that reply message, unique.
- **For the subscriber slice.** Every update has a stable id and an
  `announced_at` column that is NULL until someone has told subscribers
  about it. "Not announced yet" is `WHERE announced_at IS NULL ORDER BY id`,
  with an index for it. The subscriber slice uses it, and changed one thing:
  the column is NULL only while an update still owes its notices. Updates
  that existed before that slice are stamped on the first start, and an
  update published with notices off is stamped when it is stored
  ("Subscribers", History is never emailed).

**The reply commands.** Read from the first non-empty line of a reply in the
incident's thread, like every other command:

| Line | Effect |
|---|---|
| `publish` or `publish <text>` | Creates the post for the incident's check, with a first update `investigating` |
| `update <text>` | Adds an update, status `identified` |
| `update monitoring <text>`, `update investigating <text>` | Adds an update with that status |
| `resolve` or `resolve <text>` | Adds the `resolved` update and closes the post |

- The word has to stand alone, followed by nothing, by one `.` or `!`, or by
  white space and text. `published`, `update: on it` and `republish` are not
  commands. The 40 character limit of the other commands does not apply.
- **The text is the rest of the command's own line.** Nothing from a later
  line is used, so a signature, a phone number under the command or the
  quoted alert is never posted. A lone carriage return, a form feed, a
  vertical tab and the Unicode line separators end the line as well. One
  cost: a mail program that hard-wraps a long line cuts the text at the
  wrap. The confirmation shows what was posted, so the owner sees it.
- **Cleaning.** Characters that end a line or separate words become one
  space. Every other control character is removed, and so are the characters
  that change the direction text is drawn in and the byte order mark. Runs
  of white space become one space and the ends are trimmed. Then it is cut
  to 500 characters, counted as characters and never through the middle of
  one. Text that is empty after cleaning counts as no text.
- **The text is never interpreted.** It is stored as cleaned and escaped
  where it is shown. An address in it is not made a link and markup is shown
  as typed. The log lines for a post carry the public id and the status,
  never the text.
- **Default words** when no text is given use public names only: "We are
  investigating an issue with API." and "This incident is resolved." With
  several components the names are joined ("API and Website"). The default
  title is "Outage affecting API" or "Degraded performance affecting API".
  A reply cannot set the title. `incident publish --title` can.
- **Impact** of a post made by reply comes from the incident at that moment:
  a down incident is an `outage`, a slow one is `degraded`. It does not
  change afterwards. A slow incident that turns down after it was posted
  keeps a `degraded` post. With `liveStates` on the component shows the
  outage anyway. With it off the owner resolves the post and publishes a new
  one. Changing a post's impact is not built.
- `update` and `update monitoring` with no text are answered with "An update
  needs text" and post nothing. An empty update would say nothing to the
  public. `update identified <text>` is not a form: `identified` is the
  default, and the word would be posted as part of the text.

**Rules, and what the owner hears.** Every publishing command that passes the
trust check is answered in the thread, whether it posted or not:

- No `public` section, or the incident's check has no `public` block:
  "Nothing was posted." and why.
- `update` or `resolve` with no open post for this incident: "Nothing was
  posted. This incident has no open post on the public status page. Reply
  publish first."
- A second `publish` while the incident's post is open: "Nothing new was
  posted", with the title and id of the open post. No duplicate.
- A `publish` after the incident's earlier post was resolved creates a new
  post. So does a `publish` in the thread of an incident that has already
  recovered. The owner may want to post after the fact.
- On success the confirmation says where it went and quotes the post: title,
  affected components, status, the exact text, and the post's id. If the
  text was cut to 500 characters it says so.

`ack`, `mute`, `unmute` and `status` are unchanged, including what counts as
one and who may send it.

**Stricter trust for publishing.** `ack` and `mute` are accepted when the
sender is `alertTo`, the only flag is `injection_risk` below high and the
DMARC result is not `fail`. That is a rule about what is not known to be
forged. A forged `publish` would deface a page anyone reads and, once
subscribers exist, email all of them, so for `publish`, `update` and
`resolve` the pinger additionally requires that Molted reports
`agentGuidance.emailAuth.dmarc` as exactly `pass`. No authentication results,
results without a DMARC verdict, `none`, an error value and `fail` are all
refusals (`molted-api-notes.md`, Threads, says what Molted reports there and
that a pass a message claims about itself is not reported as `pass`).

A refused publishing command gets no post and no public trace, and the log
line `reply_ignored` carries the reason. Nothing was loosened for the other
commands. What the owner hears about it is the next part.

The four facts about this check:

1. **How it was driven to fail.** With the rule switched off, loosened to
   "anything but a fail", and made to let missing authentication results
   through, one at a time. Each time the tests for the refused cases failed
   (four, four and one of them) and so did both reply tests of the leak
   guard, on the forged text reaching the page. Switched off again after
   the private answer below was built, it failed fifteen tests.
2. **What has no branch.** It reads one field. SPF and DKIM are not looked
   at on their own. It does not check that the address DMARC passed for is
   the address in `fromEmail` (`molted-api-notes.md`, assumption 11). A
   medium injection risk passes, as it does for `ack`. Someone who can send
   authenticated mail as `alertTo` (a stolen mailbox, a forwarding rule) can
   publish. That is the owner's account and no check here can tell.
3. **What share of real replies it has run on.** None. Every test uses the
   fake Molted server. No real reply has been through it.
4. **What invalidates it.** Molted changing what `emailAuth.dmarc` means,
   or reporting a pass it did not verify. The fake would keep passing.

**A refused publishing reply is answered once.** An owner whose mail domain
never gets a DMARC pass used to reply `publish` and hear nothing. Now the
pinger answers, privately, under conditions that keep the answer from being
useful to anybody else.

- **When.** The message is in an incident's own thread, its From address
  is `alertTo`, Molted put no flag on it but `injection_risk`, does not
  recommend isolating it, its injection risk is not high, its first line is
  `publish`, `update`, `resolve` or `undo`, and it was refused because
  Molted did not report a DMARC `pass` (no results, no verdict, `none`,
  `fail`, an error value). In short: everything is as it would be for the
  owner, and only the proof of the sender is missing.
- **What.** One email in that thread, to `alertTo`, through the normal
  outbox. It says that a reply asked to change the public page, that it
  could not be verified as coming from the owner, that nothing was posted
  and nothing was changed, and it lists the `incident` commands that do
  the same from the command line, with the check id of this incident.
- **Never the reply's own words.** The function that writes the answer
  takes the incident and nothing else. No part of the refused message is
  passed to it, not even which of the four commands it was. A forged reply
  cannot use the pinger to carry text to the owner.
- **Never to anyone else.** An outbox row has no recipient field. Every
  row goes to `alertTo`. A stranger's address is compared and then dropped.
- **Once per incident.** The answer is an outbox row with the event
  `reply` and the fixed suffix `not-verified`, and the outbox has a unique
  index on incident, event and suffix. The second answer for an incident
  is refused by the database, in whatever process, before or after a
  restart. It needs no new table and no change to an existing database.
- **It counts.** It is an outbox row, so it counts toward
  `limits.maxEmailsPerDay` and waits at the cap like every other email.
- **No answer at all** when the From address is not `alertTo` (a stranger
  gets nothing and learns nothing, with or without a DMARC pass of their
  own), when the message carries any other flag (a possible spoof, a
  thread anomaly, a Reply-To mismatch, a flag this code has never heard
  of), at high injection risk, when Molted sent no guidance, and for
  `ack`, `mute`, `unmute`, `status` and text that is no command, whose
  behaviour did not change in either direction. A thread that is only
  still read for `undo` answers a refused `undo` and no other command,
  because a verified `publish` gets no answer there either.
- The answer is not public. The page, its JSON and the log line carry
  nothing of it but the word `answered` in the log.

The four facts about this rule:

1. **How it was driven to fail.** Nine mutations, each seen red and
   restored. With the suffix made different for every call, "a flood of
   forged publishing replies makes the pinger send one email in all"
   failed with twelve others: three hundred replies, three hundred emails.
   With the sender check removed, the stranger tests failed. With the flag
   check removed, and with the injection risk check removed, the flagged
   tests failed. With any refused command answered, and with refused text
   that is no command answered, the test of the ordinary commands failed.
   With the refused text put into an answer, twenty-nine tests failed,
   both reply tests of the leak guard among them. With the `undo` only
   thread answering every publishing command, that test failed. With the
   answer taken out, thirty failed. Two of the nine first passed unseen,
   and the tests were extended until they did not.
2. **What has no branch.** Whoever can put a message into the incident's
   thread with the owner's From address can cause the one answer. Molted
   links a message into a thread by the alert's own Message-ID or by a
   DMARC pass, so that is someone who has seen the alert email. They can
   do it once per incident, to the owner, with the pinger's words. An
   incident that flaps opens new incidents, and each has its own answer.
   The daily cap is the only bound across incidents. At the cap, the queued
   answer is what makes the pinger send its one cap notice of the day, as
   any queued email would. The answer does not say which command was
   refused or quote it, so an owner with several replies in the thread has
   to work out which one it was. It is sent once: an owner who misses it
   hears nothing for the later replies in that incident. Messages that
   Molted flags are not answered even when they are the owner's own.
3. **What share of real replies it has run on.** None. Every test uses the
   fake Molted server. That a real reply from a domain without DMARC
   reaches the incident's thread with the owner's From address and no
   flag, which is the case this was built for, has not been observed
   (`molted-api-notes.md`, assumptions 2 and 10).
4. **What invalidates it.** A change to the outbox's unique index, or to
   the suffix, between two versions (an incident could then be answered
   again). A second way to enqueue with the same event and a caller's own
   suffix. Molted changing which flags it sets on an honest reply: a new
   flag on every reply would silence the answer, and the tests would keep
   passing against the fake. Passing any part of the message to the
   function that writes the answer.

**Not posting twice.** Two locks. The list of processed message ids, which
every command already had, is written before a reply is acted on and
survives a restart. And every update made from a reply stores that message's
id in a unique column, checked inside the write transaction, so a reply
cannot make a second update even if the first list were lost.

**Recovery.** When the monitor's incident recovers and its post is still
open, the recovery email carries one more sentence: "The post on the public
status page is still open, and it stays open until you reply resolve here or
run incident resolve <id>." The post stays open. A post can outlive its
incident by any length of time.

**Reading old threads.** Replies are normally read in the threads of open
incidents and of incidents closed in the last 24 hours. While an incident's
post is open, its thread keeps being read after those 24 hours too, for the
three publishing commands only, so "reply resolve here" in the recovery
email stays true. `ack` and `mute` in such a thread are ignored, as before.
It is the same thread read the poller already does, one per open post.

**The alert email** of a check with a `public` block lists the three
publishing commands under the others, and says that nothing is posted unless
the owner says so. Alerts of other checks are unchanged.

**From the command line.** For agents, and for posts with no monitor
incident behind them.

```text
incident publish --check <id> [--check <id>] [--impact outage|degraded] [--title <text>] [--text <text>]
incident update <post id> [--status investigating|identified|monitoring] --text <text>
incident resolve <post id> [--text <text>]
incident list [--json] [--all]
```

- `publish`, `update` and `resolve` always print JSON: `{ok: true, post}`
  with the post's public fields and whether a monitor incident is behind it,
  or `{ok: false, error, message}`. Exit code 0 when it was posted, 1 when
  nothing was. The message is on stderr too. `list` prints a table, or JSON
  with `--json`. It shows open posts and those resolved in the last 14 days,
  or every post with `--all`.
- They need the config (to know which checks are public) and the database.
  They need no Molted key and make no network call.
- A check must exist and have a `public` block. `--check` can be repeated.
- When exactly one check is named and it has an open monitor incident, the
  post is linked to that incident. Then `update` and `resolve` by reply work
  on it, the recovery email mentions it, and a second `publish` for it is
  refused with `already_open` and the id of the open post. A post for
  several checks, or for a check with no open incident, has no link, and
  nothing stops a second one.
- `--impact` is required unless the link gives one. A post about something
  the monitor did not see has no state to take it from, and guessing either
  way would be a public claim.
- Text that is too long is an error here (`text_too_long`), not a silent
  cut. A reply is cut because the owner cannot easily retry from an inbox.
  A title is at most 120 characters. `update` needs `--text`.
  `--status resolved` is refused: closing a post is `resolve`.

**Two processes, one database.** The CLI writes while the daemon runs. What
keeps that safe: the database is in WAL mode with a 5 second busy timeout
(both were already set), every post write is one `BEGIN IMMEDIATE`
transaction, so a writer waits for the other instead of failing and a post
with its components and first update appears whole or not at all, and the
page reads the posts inside one read transaction, so it never sees half of
another process's write. The daemon reads the database again every time it
builds the page, at most every 5 seconds, so a post from the CLI is on the
page within that time. How that is known: a test starts the real daemon,
posts from a second process and waits for the post on the daemon's public
listener, then runs twelve CLI writers at once beside the daemon, which
writes results and a heartbeat the whole time. All twelve succeed, every row
is there, `PRAGMA integrity_check` says `ok` and the daemon logs no error.
Not covered: a database on a network file system, where SQLite's locking
is not reliable, and two containers sharing a volume (use `docker compose
exec` to run the command inside the running container).

**On the page and in the JSON.** `incidents` holds open posts first, newest
first, and then posts resolved in the last 14 days, most recently resolved
first, 50 at most. Older posts stay in the database and leave the page. Each
entry has `id`, `title`, `impact`, `components` (public names), `startedAt`,
`resolvedAt` (null while open) and `updates`, newest first, each with `id`,
`status`, `text` and `at`. The page shows open posts under the headline as
"Current incidents", above the components, and resolved ones under "Past
incidents". With no posts at all the past list says "No incidents reported."

**Component state.** With `liveStates` on, a component shows the worse of
what the monitor sees and the worst impact an open post declares for it. The
order is outage, degraded, unknown, operational: a stale component with an
open `degraded` post reads degraded, because what the owner declared comes
before what nobody knows. A post can only make a component look worse than
the monitor says, never better. With `liveStates` off the state comes from
open posts only. The overall line is computed from those states as before.

**Not built.** Editing or deleting a post or an update, changing a post's
impact or title, posts on the private page or in the `status` reply,
scheduled maintenance, RSS, and any email to anyone but the owner.

### The leak guard

`test/public-leak.test.ts`. It builds a config and a database that hold one
of everything private, each with the marker `zq` in it: check URLs with
userinfo, paths and query strings, `${env:}` secrets in a URL, a header and a
body, the header name, the expected body text, `alertTo`, the id and name of
a check that is not public, the internal id and name of a public check, an
error reason with a private hostname, a response time, incident refs (open,
closed, and of a hidden check), an outbox row and its error, the last send
error, the Molted readiness message, a mute and a processed message id. For
the daily history it plants three weeks of rollup rows for every check, the
hidden one included, plus a day of raw results that the store rolls up
itself. Those rows carry three marked numbers: a median response time
(7351946), the time of a day's first result, and a failure count that only the
hidden check has (6143752). It
then asserts that neither a named needle nor the marker itself appears in the
public model, the page, the JSON, a 404, a 405, a 500, `/healthz`, or any
response header.

For the logo it plants a file in a marked directory under a marked name,
inside a temporary directory that stands in for the install, and runs every
scenario once more with that logo. Neither marker and no part of that
directory's path may appear in the model or in any response, the logo's own
included. The loaded config keeps no path at all, so the plant is the config
as written and the file on disk. The stylesheet and the two font files of a
theme are planted the same way, in one more scenario.

Since publishing exists it also plants posts. In every state there is an open
post behind the open incident (whose ref, thread id, root message id and
reply message id are all marked) and a resolved post behind the closed
incident, and an attempt to post about the check that is not public, which
must be refused. A second part runs the reply path against the fake Molted:
a real incident and thread with marked ref and thread id, the owner's `ack`
with a private line under it, a reply that is no command, a `publish` with a
DMARC fail, one from a stranger, one with no authentication results, a
forged `update` and a forged `resolve`, all with marked text, and between
them real `publish`, `update` and `resolve` replies with a marked private
second line. The ids Molted made up (message ids, Message-ID headers, send
request ids, the mailbox address) are looked for as well.

What the owner publishes is public by design, so those texts carry a
different marker and the guard asserts the opposite about them: each appears
exactly once in the page, escaped, and once in the JSON, and never as live
markup or as a link. That is also what proves the page shows posts at all.

The four facts about it:

1. **How it was driven to fail.** Twice. First, before the allowlist existed,
   with a model that copied the private report's row for each check and
   deleted `url` and `id`: all 20 state tests failed on the error reason with
   the private hostname. Second, after the code was done, by breaking it on
   purpose one change at a time: the internal id passed into a component,
   the last error reason passed through, private checks listed, a 404 that
   echoed the path, a response header carrying `alertTo` (each failed all 20
   state tests), and a 500 that echoed the error (failed its own test). A
   first test proves the plants are real: the private report and the config
   do contain the needles. For posts, again by breaking one thing at a time
   after the code was done: the monitor's incident ref used as the public id
   (23 of the guard's 24 tests failed: all 20 state tests, both reply tests
   and the test of the plants), internal check ids listed as a post's components
   (all 22), the internal check name used in the default words (all 22),
   post text written to the page unescaped (all 22), the whole reply body
   taken as the text instead of its first line (both reply tests, on the
   private second line), and the stricter trust rule switched off, or
   loosened to "anything but a fail", or made to let missing authentication
   results through (both reply tests each time, on the forged text). Before
   the code existed the guard could only fail on a missing module, which
   proves nothing, so these breaks are the evidence. For the daily history, six more breaks, one at a
   time: the day's median response time added to a public day, the time of a
   day's first result added, the internal check id put into a day, the id
   written into a bar's label (each failed the 10 state tests that have
   `liveStates` on), a component made for the check without a `public`
   block (failed all 20), and bars shown with `liveStates` off (failed the
   10 tests that have it off).
2. **What has no branch.** The guard only knows the strings it plants. It
   does not read logs or stderr. It cannot see what the owner writes into
   their own public fields: a secret typed into `title` is published. The
   same holds for a post: whatever the owner writes after `publish` on that
   line is public, including a first line that only happens to start with
   "update" or "resolve" while a post is open. The confirmation quotes it,
   and nothing can take it back. A numeric database id would not be caught
   by a marker, since it has none. The exact key list of an incident and of
   an update in `test/public.test.ts` is what stops a new field. Posts made
   from the command line are planted in the store directly, so the guard
   does not run the `incident` command itself. It
   says nothing about what can be inferred: with `liveStates` on, the state
   and the daily bars show a failure before the owner says a word, and
   the number of components is visible. A day's percentage and failure count
   are public on purpose, and together they give away roughly how often the
   check runs. The partial flag and the days without data show when the
   monitor itself was off. It does not start a listener on a
   non-loopback address, and it does not cover the tunnel: a hostname
   pointed at the private port shows a password prompt, and nothing checks
   which port a hostname points at.
3. **What share of states it runs on.** Five states of one public component
   (up, slow, down, stale, never checked) times four switch settings
   (`liveStates` and `attribution` on and off): all 20. Around it the world
   is fixed: a second public component that is always operational, a hidden
   check that is always down, one outbox row, one mute, one open post and
   one resolved post on the first component. Combinations of several
   components in different states are not enumerated, and `description`,
   `url` and `accent` are always set. The reply part runs four stages
   (before any post, published, updated, resolved) with `liveStates` on and
   off, on one down incident. A page with no posts at all is no longer one
   of the 20 states. It is covered by the first stage of the reply part
   and by `test/public.test.ts`. Posts for several components, posts for a
   check that later left the page, and a slow incident are tested for
   behaviour in `test/public-posts.test.ts` and `test/posts.test.ts`, not
   for leaks. The planted days of the daily history are in the store
   in all 20. They can only reach the page in the 10 with `liveStates` on,
   where the guard also checks that they really are shown.
4. **What invalidates it.** Anything new that the pinger stores or reads and
   the guard does not plant. Subscriber addresses were the first, and they
   are planted now ("Subscribers", the address guard). A new column on a post or an update that `toPublicIncident` starts
   to copy. A change to what Molted reports in `emailAuth`, which the
   stricter trust rule reads and the fake only imitates. A new field in the public
   model, a new route or a new response header on the public listener. A
   second test pins the exact key list of the model, so a new field fails
   until someone adds it there on purpose. The guard calls
   `buildPublicStatus` itself. That `run` wires the same function to the
   listener is covered by a lighter test of the running process.

## Subscribers

Visitors of the public page can subscribe by email, confirm with a link, and
then get one email for each incident update the owner publishes. It is off
until the owner sets `public.subscribers.enabled`, and with it off nothing of
this section runs: no route, no box on the page, no call to Molted about
lists, no table that is written to.

The facts about Molted that this stands on are in
`docs/molted-lists-notes.md`. Everything below was built and tested against
the in-repo fake of Molted. None of it has run against production yet.

### Config

```json
{
  "public": {
    "title": "Acme status",
    "pageUrl": "https://status.example.com/",
    "subscribers": {
      "enabled": true,
      "listName": "Acme status updates",
      "holdSeconds": 120,
      "noticesPerHour": 20,
      "noticesPerDay": 50,
      "confirmationsPerHour": 5,
      "confirmationsPerDay": 10,
      "alertReserveHour": 5,
      "alertReserveDay": 10,
      "alertReserveMonth": 20
    }
  }
}
```

| Field | Default | Meaning |
|---|---|---|
| `public.pageUrl` | none | The address of the status page itself, for the link in a notice. `public.url` is the product's site and is never used for that. Without `pageUrl` a notice has no link, rather than a wrong one |
| `enabled` | `false` | An existing public page gains no subscribe box until its owner asks |
| `listName` | the title plus " updates" | The name of the Molted list. Molted's confirm page may show it |
| `holdSeconds` | 120 (0 to 3600) | How long a published update waits before its notices are queued |
| `noticesPerHour`, `noticesPerDay` | 20, 50 | How many notices the pinger sends, per UTC clock hour and UTC day |
| `confirmationsPerHour`, `confirmationsPerDay` | 5, 10 | How many uses of the subscribe box may reach Molted. Each can cost one confirmation email |
| `alertReserveHour`, `alertReserveDay`, `alertReserveMonth` | 5, 10, 20 (0 and up) | How much of what Molted says the workspace may still send stays free for the owner's alerts. See "The reserve for the owner's alerts" |

A per hour number larger than its per day number is a config error.

**Why these numbers.** Molted counts sends per workspace, and confirmation
emails, notices and the owner's own alerts share the count. The Free plan
allows 40 an hour and 100 a day, and a new Free workspace starts at 20 a day
in its first week and 50 in its second (Molted's agent reference, Activate
billing). The monitor caps its own alerts at `limits.maxEmailsPerDay`, 30 by
default.

- 10 confirmations, 50 notices and 30 alerts are 90 of 100 a day.
- 5 confirmations and 20 notices are 25 of 40 an hour, so at least 15 an hour
  stay free for alerts whatever the form and the queue do.
- 10 confirmations a day is half of the 20 a day of a workspace in its first
  week. The form alone can never use up a day, on any plan.
- 50 notices a day is more than a workspace in its first two weeks can send.
  The budgets are fixed numbers and do not know that. The reserve does: it
  reads what is really left from Molted and stops the queue ten sends before
  the day is used up. See "The reserve for the owner's alerts".

### What setup creates, and what doctor checks

Molted sends no confirmation email by itself. Subscribing an address to a
double opt-in list records an event, and an email exists only when an active
journey listens for that event and sends a stored template. So `setup`
creates four things when subscribers are on, after the plan step:

1. A list with double opt-in, type `announcement`, named `listName`.
2. A transactional template `pinger-confirm-<first 8 characters of the list
   id>` with the confirmation email, published.
3. A journey `Status page confirmation <the same 8 characters>` on the event
   `list.subscribe.pending`, with the trigger condition `listId` equal to
   this list, and one `send` step that names the template by its slug.
4. The journey's activation.

Their ids are stored in the `meta` table under `subscribers`. The page shows
the box, and updates are queued for notices, only when that row exists.

The send step also names the mailbox the confirmation comes from, and all
four are created only when that mailbox can be used. See "Senders".

Every run reads first and creates only what is missing:

- The list is found by its stored id, then by its name. An archived list
  counts as missing (Molted has no undo for archiving) and a new one is
  made, with a template and a journey of its own.
- **A list of that name without double opt-in is never adopted and never
  switched over.** It may hold addresses that never confirmed. Setup stops
  with an error that says to choose another `listName`. The same error comes
  when someone switched double opt-in off, or paused the list, after setup.
- The template is found by its slug. When the words differ from what this
  config produces (a new page title), setup adds a version and publishes it.
  A template that is not transactional is an error. A workspace where a
  person has to approve templates gets an error that says so.
- The journey is found by its stored id, then by name and event, and has to
  listen for exactly this list. A journey without the send step gets one
  (it is paused first, because Molted refuses a new step on an active
  journey). A journey with steps setup did not put there is an error.
- After activating, setup reads the journey once more and reports `done`
  only when it is active with its send step.

Tested: idempotency (no write to Molted on a second run), a lost database,
and the repair of each of the four.

`doctor` reads the same four with GET requests only and reports each as a
step: `subscriber_list` (with the confirmed and the pending count),
`subscriber_template`, `subscriber_journey`, `subscriber_journey_active`.
A missing or inactive journey is an **error** with "run setup again",
because then nobody can confirm. Three more steps follow: `send_budget`
(what Molted says is left this hour, today and this month, read by `doctor`
itself, beside the reserve, and an **error** when it cannot be read),
`notices` (how many wait and why) and `subscribe_box` (how many uses of the
box reached Molted today, and how many were turned away). The report
carries the counts under `subscribers`. It never carries an address.

### The confirmation email

Written by the pinger into the template, sent by Molted.

```text
Subject: Confirm your subscription to Acme status

Someone asked to get email updates from Acme status at this address.

If that was you, confirm with the link below. It opens a page with one
button, and the link is valid for two days.

<the confirm link>

After you confirm you get an email when an incident is posted, updated or
resolved. Nothing else. Every one of them has an unsubscribe link.

If you did not ask for this, ignore this email. You will not be subscribed
and you will not hear from us again.
```

The confirm page and its button are Molted's own. They do not carry the
status page's name or colours.

### The subscribe box

A plain HTML form at the bottom of the page, no script, one field. It posts
to `POST /subscribe` on the public listener, the first route there that
takes input. The route exists only while the box is shown (subscribers on
and setup done). Otherwise a POST gets the 405 it always got.

- **What it reads.** Only `application/x-www-form-urlencoded` (else 415),
  only with a `Content-Length` (else 411), at most 2048 bytes (else 413,
  decided from the header before a byte is read, and enforced again while
  reading). The body has to be printable ASCII with exactly one `email`
  field (else 400). Two fields are used, `email` and the trap field
  `website`. Everything else in the body is ignored.
- **The address** is trimmed, lowercased and checked more strictly than the
  RFC: letters, digits and `. _ + -` before the `@`, a plain host name with
  a letters-only top level after it, at most 254 characters. No quotes, no
  braces, no spaces. The pinger does not rely on Molted to refuse text that
  is not an address. Text that is not an address gets a 400 page that
  repeats nothing of what was sent.
- **The same answer.** Every address that passes the check gets status 200
  and one constant page: "Check your inbox. The link is valid for two
  days." New, waiting to confirm, subscribed, unsubscribed, suppressed, over
  a limit, over the budget, Molted down: the status, the headers and the
  bytes are identical. The page is a constant string built at start. No
  value of the request can reach it.
- **The same time.** The route answers before it calls Molted. The call
  happens after the visitor has their page, one at a time. The work before
  the answer is the same for every address: every check runs every time and
  none ends the request early. So neither the answer nor how long it takes
  says whether an address is on the list.
- **The trap field.** A text field named `website`, moved off screen and out
  of the tab order. A person never fills it. When it is filled the usual
  page is the answer and nothing else happens.
- **Per address.** One use per mailbox in 24 hours reaches Molted. The
  mailbox is folded the way Molted folds it (a `+tag` dropped, Gmail's dots
  and second domain ignored), so spellings of one mailbox share the one
  use. What is stored is `HMAC-SHA256(salt, folded address)` and a time, in
  `subscribe_marks`. The salt is random per install. Never the address.
  When the call to Molted fails for a reason that is not about the address
  (unreachable, 5xx, 429), the mark is removed so the person can try again.
- **Per client.** 5 uses an hour per client, counted in memory only. The
  client is the socket address. With `PINGER_TRUST_PROXY=1` it is
  `CF-Connecting-IP`, then the last entry of `X-Forwarded-For` (the one the
  nearest proxy added), then the socket address.
  **Set it when the page is reached only through a proxy you run**, such as
  the Cloudflare Tunnel of the compose file. Without it every visitor
  behind the tunnel looks like one client and they share 5 uses an hour.
  **Do not set it on a listener that can be reached directly.** There the
  header is the caller's own words, one caller can pose as any number of
  clients, and the per client limit stops nothing. The budget below still
  holds in that case.
- **The budget.** `confirmationsPerHour` and `confirmationsPerDay`, counted
  in the database per UTC hour and day, spent before the call is made.
  Beyond it the visitor gets the usual page and no call is made. `doctor`
  shows how many were turned away today.
- **Never the capture route**, and `source` is `form`.

A visitor who is turned away by a limit is told to check their inbox and
gets no email. That is the price of the same answer. The page says so in
general terms: "An address that is already subscribed gets no second email."

The page's `Content-Security-Policy` says `form-action 'self'` only while
the box is shown, and `'none'` otherwise, as before.

### Notices

When an update is published while notices are on, its `announced_at` stays
empty. Every 5 seconds, after the alert outbox was flushed, the monitor:

1. takes the updates with an empty mark whose `holdSeconds` are over;
2. looks at the reply thread once more, so an `undo` that has reached Molted
   is applied first;
3. reads the list's subscribers page by page and keeps the `active` ones
   (the route returns every status, 200 a page, newest first, so pages
   overlap by 20 rows in case the list shifts while it is read);
4. in one transaction, writes one row per address into `notice_jobs`, a row
   of counts into `notice_runs`, and stamps the update.

Then it sends, at most 10 a pass. Each job is one `request-send`:

- template id `_pinger-notice-<update id>`, a bucket per update, so Molted's
  cooldown per recipient and template never holds the next update back;
- dedupe key `notice:<update id>:<32 hex characters of SHA-256 of the
  address>`, and `:a<n>` appended after `n` blocked tries. A hash instead of
  the address keeps the key under Molted's 255 characters for any address;
- inline text and HTML, built at send time from the stored update.

```text
Subject: [Acme status] Outage affecting API (Investigating)

Outage affecting API

  Status   Investigating
  Affects  API
  Posted   2026-12-01 10:02 UTC

<the update text, exactly as published>

The status page is at https://status.example.com/

You get this email because you subscribed to updates from Acme status.
Unsubscribe with this link <Molted's unsubscribe link>
```

The body carries `{{molted:unsubscribe_url}}`, which Molted replaces with
the recipient's own link and for which it adds the one click unsubscribe
headers. In the HTML part the update text is escaped and nothing in it
becomes a link.

What an answer from Molted does to a job:

| Answer | Effect |
|---|---|
| `queued`, `scheduled`, `pending_approval` | Done. The row is deleted and the hour and day counters go up |
| `blocked`, `duplicate` | Done, not counted. Molted already has this send |
| `blocked`, `suppressed` | The address is unsubscribed from the list and every waiting job to it is dropped. The pinger does not expect the list to show that someone used the unsubscribe link of a notice, so this answer is how it learns of it |
| `blocked` with an hourly, daily or monthly limit | The job gets a new attempt number, because a blocked send uses its key up. The whole queue, and the subscribe box, wait for the next UTC hour or day |
| `blocked` with another reason that clears (a pause, a cooldown) | New attempt number, and the queue waits 10 minutes |
| `blocked` with any other reason | The job is dropped and counted |
| 400, 404, 409, 422 | The job is dropped. Molted will not take this request, most likely because of the address |
| no answer, 5xx, 429, 401, 403 | The job stays as it is, with the same key. The queue waits (30 seconds, doubling to 10 minutes) |

Before a batch, when the list was last read more than 10 minutes ago, it is
read again and jobs to addresses that are no longer `active` are dropped. A
queue can wait for days, and somebody who left in that time gets nothing.

An update that has waited more than 24 hours with an empty mark is stamped
and not sent. Old news is not emailed after the monitor was off for a day.

**What the page and doctor say.** The public model has `notices`, null or
`{ waiting, reason }` with one of six fixed words (`sending`,
`hourly_limit`, `daily_limit`, `delayed`, `reserve`, `budget_unreadable`),
and the page has one line in the subscribe box: "250 email notices about recent updates are still
waiting. Sending continues tomorrow, because of the daily sending limit."
`doctor` says the same with the numbers behind it, and how many days the
queue needs at the current budget. 300 subscribers on the default budget
take six days. That is in the test suite, and the README says that a list of
that size needs a paid plan and higher budgets.

### The reserve for the owner's alerts

The budgets above are the pinger's own numbers. What the workspace may
really send is Molted's to say. Its budget read, `GET /v1/agent/budget`,
reports what is used and what remains for the UTC hour, day and month
(`molted-api-notes.md`, Budget), and during a new Free workspace's first
two weeks its daily number is the lower limit of those weeks. The pinger
reads it and keeps a reserve.

- **The rule.** No notice is sent and no confirmation email is asked for
  while that would leave fewer than `alertReserveHour` (5) sends for the
  hour, `alertReserveDay` (10) for the day or `alertReserveMonth` (20) for
  the month. The fixed budgets stay as an upper bound, and the reserve is a
  floor beside them. Whichever allows less decides.
- **Alerts are never held back by it.** The outbox does not read the
  budget. An alert, a reminder, a recovery and a command confirmation are
  sent whatever is left, and Molted decides.
- **When it is read.** At the start of a batch of notices, and after a use
  of the subscribe box has been answered and before Molted is asked for the
  subscription. An answer is used for one minute and the route is asked at
  most once in a minute, plus once when a new clock hour begins. An idle
  pinger never asks. A use of the box that the reserve holds back gets the
  usual page, no call is made, its place in the confirmation budget stays
  spent and its address may try again.
- **Between two reads the pinger counts its own sends.** Every alert,
  notice and forwarded subscribe is taken off the remembered number, for
  all three windows. The answer and the count are one row in the `meta`
  table (`send_budget`), so a restart keeps them and the page and `doctor`
  read the same thing.
- **An answer that contradicts it wins.** When Molted answers any send
  with "limit used up", the remembered budget is marked stale and is not
  used again. The queue and the form already stop for that window, and the
  next batch reads afresh.
- **When the budget cannot be read, nothing is sent to subscribers.** No
  answer, a 5xx, a 404 from a server without the route, and an answer that
  is not three well formed windows all count as "could not look". The
  client refuses a window whose number is missing, negative or not a
  number, and accepts "no limit" only as an explicit `null` for both the
  limit and what remains.
  The other choice was to fall back to the fixed budgets, or half of them.
  That was rejected. The fixed budgets are exactly what breaks the rule in
  a young workspace, half of 50 is still more than its 20 a day, and "the
  budget cannot be read" would then send more than "the budget says 12 are
  left". A notice can wait and an alert cannot. In the commonest cause,
  Molted being unreachable, a send would fail anyway. The cost is a key
  that may never read the budget: then no notice ever goes out, and the
  page and `doctor` say so until someone fixes it.
- **Two states, two texts.** "Plenty left" and "could not look" never
  share a line. The queue's reason is `sending` or `budget_unreadable`.
  The page says "Sending is paused, because the sending allowance could
  not be checked. It continues when it can be checked again." `doctor`'s
  `notices` step names the failure, the time of the last try and when the
  budget was last read, or that it never was. Its `send_budget` step is an
  error. When the reserve is the reason, the page says "Sending is paused
  for now, because the rest of the sending allowance is kept for service
  alerts.", and `doctor` gives the number Molted reported, the reserve, the
  config field and when sending continues. When the reserve is not smaller
  than the whole allowance, `doctor` says that no notice can go out while
  both stay as they are, and promises no time. Numbers that nobody
  refreshed for five minutes are reported with their age, because then the
  monitor is probably not running.
- **A reserve of 0** switches that window's reserve off. The read still
  happens, and the queue then stops when nothing is left instead of being
  told so by a blocked send.

**Sends to the owner may not count at all.** Molted does not count a send
to a verified team address (a workspace member's own verified email, or a
confirmed notification address) toward the daily or the monthly limit, only
toward the hourly one (Molted's agent reference, Verified Team Addresses).
When `alertTo` is such an address, which it is when the owner's account
email and `alertTo` are the same, a day used up by notices never blocked an
alert in the first place, and only the hourly reserve protects anything.
The pinger does not ask Molted which case it is in. It keeps all three
reserves in both, and it takes its own alerts off the daily and monthly
count although Molted may not. Both errors are on the careful side: fewer
notices in a day, never a blocked alert. An owner whose `alertTo` is a
verified team address can set `alertReserveDay` and `alertReserveMonth` to
0. The fake Molted counts every send against every window, the less
helpful case.

The four facts about this rule:

1. *Driven to fail.* Fourteen mutations, each seen red and restored. With
   the reserve taken out of the notice queue, "a workspace at 20 a day with
   40 notices queued" failed with seven others: the queue sent twenty, and
   the alert was blocked. With an unreadable budget treated as no limit,
   the three "could not look" tests and the stale numbers test failed. With
   the pinger's own notices not counted between reads, and with its alerts
   not counted, the cache tests failed. With the form ignoring the reserve,
   and with the form sending while the budget is unreadable, each of the
   two form tests failed. With a missing number read as "no limit", the
   client test failed. With the route asked on every pass, and with a
   failed read retried on every pass, the request counts failed. With
   `budget_unreadable` reported as `sending`, and with the page using the
   reserve's sentence for it, the "could not look" tests failed. With the
   hourly reserve dropped, the hourly test failed. With a limit answer no
   longer marking the budget stale, that test failed. With the outbox made
   to obey the reserve, the alert tests failed.
2. *What has no branch.* The pinger trusts a well formed answer. If Molted
   answered with numbers that are not the workspace's real ones, nothing
   here could tell, and only a blocked send would correct it. Sends by
   anything else in the same workspace are seen at the next read, up to a
   minute late, and so is a confirmation email Molted holds back and sends
   in a later window. Two monitors on one workspace each keep the reserve
   and do not know of each other's sends in between. The reserve is a
   number, not a forecast: an incident with more than ten emails in a day
   in which notices took the rest still runs out, and a reply that is not
   an alert spends from it too. On a plan that lets a workspace send past
   its monthly allowance, the budget read reports nothing remaining for the
   month, and notices stop at the monthly reserve although Molted would
   take them (set `alertReserveMonth` to 0 there). The test alert of
   another process is not counted between reads. Whether `alertTo` is a
   verified team address is not checked.
3. *What share of cases it runs on.* Every notice goes through the one
   `sendDue` and every use of the form through the one `forward`, and both
   ask the same function. There is no other sender of subscriber mail. It
   runs on no alert, by design.
4. *What invalidates it.* A change at Molted to what the budget read
   counts, to its windows being UTC clock windows, or to what `null`
   means. A new sender of subscriber mail that does not ask. A second
   process that sends from the same database. A read that is true when it
   is made says nothing about the next minute: the count of the pinger's
   own sends is what keeps it true, and only for the pinger's own sends.
   Nothing of this has run against production Molted. Every test uses the
   in-repo fake.

### History is never emailed

- Whether an update is ever emailed is decided once, when it is stored.
  `publishPost` and `updatePost` leave `announced_at` empty only when
  subscribers are on in the config **and** setup has created the list.
  Otherwise the update is stamped with its own time.
- A database from before this slice holds updates with an empty mark. The
  first time the new code opens it, all of them are stamped, once (`meta`
  key `subscribers_history_stamped`).
- When `run` starts with subscribers off, waiting jobs are cancelled and
  waiting updates are stamped. Switching subscribers on again later sends
  none of it.
- The 24 hour rule above.

This changes one thing the publishing slice had written down: `announced_at`
is no longer empty for every update. It is empty only while an update still
owes its notices.

### Undo

`undo`, alone on the first line of a reply in the alert thread, or
`incident undo <post id>` on the command line. It removes the newest update
of the post, or the whole post when that was its only update. Removing the
update that closed a post opens the post again. Notices of that update that
were queued and not sent are cancelled in the same transaction.

- By reply it needs what `publish` needs: the owner's address, the
  incident's own thread, and a DMARC pass reported by Molted. A forged
  `undo` could hide a real incident.
- It works on the newest post of the incident, open or closed. A thread
  whose post was closed is read for one more hour for `undo` and nothing
  else, so the closing update can be taken back.
- The answer says what was removed and what happened to the notices, in one
  of four ways: "No email was sent to subscribers." (inside the hold), "3 of
  3 email notices had already been sent and cannot be recalled.", "2 of 7
  email notices had already been sent and cannot be recalled. The other 5
  were cancelled.", or nothing when the page has no subscribers.
- The confirmation of `publish`, `update` and `resolve` says when the
  notices leave and what is known about who gets them: "Subscribers get
  this by email in 2 minutes, at about 2026-12-01 10:04 UTC. At the last
  check, 3 minutes ago, 212 addresses had confirmed. The list is read
  again when the notices leave, and every address that has confirmed by
  then gets one. Reply undo before then to take it back and send nothing."
  The command line prints the same sentence under `notices`. See "What a
  confirmation says about who gets it" below.
- When the notices were queued for nobody, `undo` says "The list was read
  when the hold ended and no address had confirmed then, so no email went
  out." That comes from the stored run of the update, which holds what the
  list said at that moment, and not from a count.

### What a confirmation says about who gets it

The first version said "Nobody has confirmed a subscription yet, so no
email goes out." when the stored count was zero. The count is a reading
the monitor refreshes every 10 minutes. In the docs test of 2026-12-01 an
agent got that sentence seconds after `doctor` had shown one confirmed
address, and two minutes later a notice went out. The rule since then
is this.

**No sentence built from a stored count states as a fact that nobody will
be emailed.** `confirmedText` in `src/subscribers.ts` is the one place
that turns a count into words, and it always gives the count with its age
("At the last check, 3 minutes ago, no address had confirmed"). The
sentence after it says that the list is read again when the notices
leave. A count that was never read is "The number of confirmed addresses
has not been read from Molted yet, so how many people get it is not
known".

Where the count comes from.

- **By reply.** The reply reader holds the key and is about to answer, so
  it reads the list's two counts from Molted first (`readSubscriberStats`,
  one GET) and the answer says "just now". When that read fails, the
  answer uses the stored count with its age, or says it was never read.
- **On the command line.** `incident` is documented as needing no Molted
  key and making no call, and that stays so. It prints the stored count
  with its age. `doctor` is the command for a fresh one.
- **In `doctor`.** It has read the counts a moment before it builds the
  `notices` step, and uses those.

**An update inside its hold is visible in `doctor`.** Before, the two
minutes between a publish and its notices showed as "0 waiting", with no
sign that mail was about to leave. `noticeHealth` now also returns
`held`: how many published updates still owe their notices and have none
queued, when the hold of the oldest ends, and the count with the time it
was read. The `notices` step puts that first in its sentence and stays
`done`, because a hold is normal. When the hold has ended and the notices
are still not queued, the sentence says that the monitor may not be
running. The public page and its JSON are not changed. Their `notices`
is about queued notices only, and a visitor is not told about a normal
hold.

What these do not cover.

- The fresh count by reply is fresh at the moment of the answer. Someone
  can still confirm or leave in the two minutes after it. The sentence
  says so and cannot do more.
- The count on the command line is as old as the monitor's last read, and
  older than 10 minutes when the monitor is not running. It carries its
  age, and nothing warns when that age is large.
- The count is Molted's `subscriberCount`. An address on the list that
  Molted suppresses still counts and gets no notice, so the number can be
  higher than the emails that leave.
- `held` counts updates, not emails. Its `recipients` is every confirmed
  address, the same for each update, and says nothing about the budgets
  or the reserve that may hold the emails back after the hold.
- An update older than a day is never emailed and is not in `held`.
- Nothing of this has run against production Molted.

The tests are in `test/notice-honesty.test.ts`. Each was seen to fail
first, and three further changes that break the rule were each caught.

Two minutes is short for email. Replies are read once a minute, and mail
takes its time. The last look in step 2 above catches an `undo` that has
reached Molted when the hold ends. One that arrives later is an undo after
the hold. Owners who publish by reply and want a real chance to take
something back should raise `holdSeconds`.

This is the first half of issue #22. The second half, a private answer to a
publishing reply that was refused, is in "Publishing incidents", under "A
refused publishing reply is answered once". A refused `undo` is answered
the same way.

### Storage

Four new tables, created on start in any existing database:
`notice_jobs` (update id, address, attempt), `notice_runs` (counts per
update), `subscribe_marks` (hash, time) and `budget_counters` (kind, window,
count). `notice_jobs` is the only place an address is ever written, and a
row lives from the moment the hold ends until its notice is done.

### The two rules that carry the weight, and the address guard

Each with the four facts this project asks of a load-bearing check.

**1. The owner's alerts always come first.** A stranger with the form can
never delay or block an alert.

By construction: the form can make Molted send at most
`confirmationsPerHour` and `confirmationsPerDay` emails, whoever asks and
from however many addresses and clients. Alerts are sent by the outbox,
which is flushed before the notice queue in every pass, and the queue sends
nothing while any alert waits in the outbox. When Molted tells the pinger
that a workspace limit is used up (in answer to an alert or to a notice),
the form and the queue ask Molted for nothing until that window ends, so the
next window starts with the alert.

1. *Driven to fail.* Four mutations, each seen red and restored. With the
   budget check always true, "a stranger floods the form, then an incident
   opens" failed: the fake workspace's 20 a day were gone and the alert was
   blocked. With the outbox check removed from the queue, "a waiting alert
   holds every notice back" failed. With the form ignoring Molted's limit,
   "once Molted says a limit is used up" failed. With the notice day budget
   removed, the pacing test failed.
2. *What has no branch.* The fixed budgets do not know the workspace's real
   limit. They fit into the plan together with `limits.maxEmailsPerDay` on
   Free from the third week on. In a Free workspace's first two weeks (20
   and 50 a day) they are larger than the day, and it is the reserve that
   keeps the **owner's own notices** from using it up ("The reserve for the
   owner's alerts", with its own four facts and what it does not cover).
   Other things that spend the same allowance are not counted by the fixed
   budgets at all: the test alert, the cap notice, anything else the
   workspace sends outside the pinger. The reserve sees them at its next
   read. A confirmation Molted itself holds back and sends in
   a later window is not counted by the pinger a second time. The per client
   limit is in memory and starts again with the process.
3. *What share of cases it runs on.* Every use of the form goes through the
   one `subscribe` function, and every notice through the one `sendDue`.
   There is no other caller of the list's subscribe route or of
   `request-send` for a notice.
4. *What invalidates it.* A config whose budgets do not fit the plan. A
   second route or command that subscribes or sends, or one that does not
   ask for the send budget first. A change at Molted to how sends are
   counted, or to a confirmation being one email per call at
   most. Running two monitors on one workspace: each has its own budgets.

**2. A notice is never sent twice, and a batch survives a restart.**

By construction: the update is stamped in the same transaction that writes
its jobs, so it is queued once. A job is a row in the database, so it
survives a restart. Its dedupe key depends only on the update, the address
and the number of times Molted answered "blocked", and Molted refuses a
second send with a key it has seen. A job whose answer was lost is tried
again with the same key and comes back as "duplicate".

1. *Driven to fail.* With a random part in the key, "Molted fails halfway,
   loses answers and comes back" failed with one reader getting two. With
   the stamp removed from the queueing transaction, the restart test and six
   others failed. With the attempt number not raised after a block, "Molted
   says its own limit is hit" failed: the retry came back as a duplicate and
   the reader got nothing. While writing the tests, one caught a real bug:
   a job dropped for a suppressed address was still sent from the batch
   read a moment earlier.
2. *What has no branch.* A crash after Molted answered "blocked" and before
   the attempt number was written: the next try reuses the key, Molted
   answers "duplicate", and that notice is counted as sent and is lost. The
   design errs toward a missing notice, never a double one. The alert outbox
   has the same gap. Text in an update that looks like a template variable
   (`{{name}}`) is sent as written, and whether Molted leaves it alone in an
   inline body is an assumption. Two daemons on one database are not
   guarded against.
3. *What share of cases it runs on.* Every notice. There is one queue and
   one send function.
4. *What invalidates it.* A change to how the key is built between two
   versions, while jobs wait (a waiting job would get a new key and could be
   sent again). A change at Molted to how long a dedupe key is remembered.
   Deleting `notice_jobs` rows by hand.

**3. No subscriber address on a public surface, the private page or the
log.**

By construction: the public model is still an allowlist and gains two
fields, a boolean and `{ waiting, reason }`. The answer page of the form is
a constant. Log lines of this slice carry counts, statuses, update ids and
reasons. No function that logs takes an address.

1. *Driven to fail.* With the address appended to the answer page, the leak
   guard and the same-answer test failed. With the address added to a log
   line, the leak guard and the end to end test of the real daemon failed.
   With a queued address added to the public model, the leak guard failed.
2. *What it looks at.* `test/public-leak.test.ts` plants marked addresses in
   every state (waiting to confirm, confirmed, in the notice queue, used the
   box twice, suppressed, unsubscribed, turned away by the budget), text
   that is not an address, a trap field value, and the ids of the list, the
   template and the journey. It reads 14 answers of the subscribe route, the
   model, seven other public requests, the private page and its JSON, and
   every log line of a run with a subscribe, a publish, notices, a
   suppressed recipient, a failed send and a limit. The same run has a
   budget read that fails and one that answers with marked strings in every
   field, a notice queue held by "could not look" and one held by the
   reserve, and nothing of those answers may show up anywhere.
   `test/subscribers-cli.test.ts` does the same for the log of a real `run`
   process.
3. *What has no branch.* A message from Molted's own error body is part of
   the error text `setup` and `doctor` print to the owner. The pinger never
   logs it, but it is not filtered. The reverse proxy's or the tunnel's own
   logs see the form body. The database file holds addresses while notices
   wait. The emails themselves go through Molted, which holds every address
   by design.
4. *What invalidates it.* A new log line or a new public field. The guard
   finds a marked string, so an address that is transformed first (encoded,
   hashed) would pass it.

### Decisions the issue left open

- The defaults above, and that budgets are counted in UTC clock windows
  like Molted's own.
- The address is checked more strictly than the RFC asks, and text that is
  not an address gets a page of its own. That page says nothing about any
  subscriber.
- The answer is given before Molted is called, at the price that a visitor
  never learns that Molted was down.
- Limits per client live in memory, so no client address is ever stored.
- The dedupe key carries a hash of the address, not the address.
- A suppressed recipient is also unsubscribed from the list, so the next
  update does not queue them again.
- `undo` also works after the hold and on a closed post, and peels one
  update per use.
- One mail to the owner is not sent: nothing tells the owner by email that
  notices are waiting for days. The page and `doctor` say it.
- The private status page shows nothing about subscribers yet.

## Senders

Two mailboxes can be involved, and each has one job.

- **The alert sender** sends the owner's alerts. Its threads are the ones
  the reply commands are read from.
- **The subscriber sender** sends the confirmation email and the notices.

Before this, everything left from "the first active mailbox the setup read
lists", and on a workspace the pinger signed up that mailbox was named
`molted-pinger`. A product's subscribers then got mail from
"molted-pinger", and what they wrote back landed in the mailbox whose
threads carry the owner's commands. The command reader takes only the
owner, in an incident's own thread, so that was never a hole. Stranger mail
still does not belong there.

### Config

| Field | When absent |
|---|---|
| `mailbox` | The default mailbox of the workspace |
| `public.subscribers.mailbox` | On a workspace the pinger signed up, a mailbox `setup` creates from the page title. On a workspace that came with `MOLTED_API_KEY`, the alert sender |
| `public.subscribers.senderName` | `public.title` |

Each address is one plain address, kept lowercase, and an error names the
field. `${env:NAME}` is not resolved in them: a sender address is not a
secret, and a value from the environment would be treated as one. A config
without the fields loads as before and sends as before.

`senderName` is not in the issue. It exists because Molted can refuse a
sender name on its shared domain, and the answer to that must not be
"change the title of your page".

### Which mailbox, the same on every run

`src/senders.ts` chooses, from the mailbox list (`GET /v1/agent/mailboxes`).

- An address the config names is found by address, without regard to case.
- **The default is the mailbox Molted marks with `isDefault`.** That mark is
  on the one mailbox a send without a mailbox really leaves from: the one
  somebody chose, while it is active, else the oldest active one. When no
  active mailbox carries a mark, the pinger takes the oldest active one
  itself, by creation time and then by id. It never takes "the first one
  listed". A test runs every order a list of four can come in.
- A key that may not read the mailbox list (403) still gets the mailboxes
  the setup answer names, which come oldest first and without a mark. So an
  install whose key can only send keeps sending.
- The subscriber sender is the address the config names, else the mailbox
  `setup` made for the page (stored under `senders` in the `meta` table),
  else the alert sender.

The running monitor reads the list at most once a minute, so a mailbox
`setup` creates or a default the owner changes is picked up without a
restart. A change to the config needs a restart, as every config change
does.

**One behaviour changes for an existing install.** On a workspace with
several mailboxes where somebody chose a default that is not the oldest
one, alerts now leave from that default and no longer from the oldest
mailbox. That is what the field's absence is documented to mean, and
`doctor` shows the address. An install with one mailbox, which is every
install the pinger signed up, sends exactly as before.

### Nothing is sent from another mailbox instead

A sender that cannot be used is a problem to report. It is never a reason
to use a different mailbox, in `setup` or in the running monitor.

- The config names an address that does not exist, or one that is not
  active: the monitor asks Molted for nothing. An alert stays in the outbox
  and the notice queue stops (`molted_blocked`), each with a message that
  names the address, and both go on by themselves once the mailbox can
  send.
- The mailbox is active and its domain is not verified: Molted blocks the
  send with `sender_domain_not_verified`. That reason is now one the
  outbox waits out. Before, it would have failed the alert for good.
- Molted itself does the same: a send from a mailbox that cannot send is
  blocked, not rerouted.

The price is that a mistake in either field holds mail back until someone
looks. `doctor` shows it, and so does the outbox step. The other choice,
quietly sending a product's notices from an operator's private mailbox, is
worse, because nobody would look.

### What setup creates

`setup` is still the only thing that creates anything, and it reads before
it writes.

1. **A mailbox the config names and Molted does not have**, on any
   workspace. The alert mailbox gets the sender name `molted-pinger`, the
   subscriber mailbox gets `senderName`.
2. **The mailbox for the page**, when `public.subscribers.mailbox` is absent
   and the pinger signed the workspace up. Its address is on Molted's
   shared domain, with a local part made from the page title (`Acme status`
   becomes `acme-status`). Addresses there are unique across all of Molted,
   so when that one is taken, `setup` uses the same local part with six
   hex characters derived from the workspace's oldest mailbox. Both
   candidates are the same on every run, and the mailbox is found again by
   its stored id and then by either address. A lost database never leads
   to a second mailbox.

It creates nothing else. In particular it creates nothing on a domain that
is not verified. Molted would accept the create and return a mailbox in
the state `provisioning` that cannot send and still counts toward the
plan's limit, so `setup` reads the domain list first and stops.

`setup` then reports one step per sender, `alert_sender` and
`subscriber_sender`, each with the address, the sender name and what was
created. A step that is not `done`:

| Case | Status, owner, exit code |
|---|---|
| The domain is not added to the workspace, or not verified | `blocked`, human, 2. The DNS records and the plan are the developer's |
| The mailbox exists and is `provisioning` or `paused` | `blocked`, human, 2. The pinger never activates or resumes a mailbox |
| The plan's mailbox limit | `blocked`, human, 2, with Molted's own sentence |
| Molted refuses the sender name | `error`, agent, 1 |
| The key may not create mailboxes, or the address is taken | `error`, agent, 1 |
| Molted could not be asked | `error`, agent, 1 |
| Both senders are one mailbox | `warning`, exit code unchanged |

When the subscriber sender cannot be used, `setup` does not create or
repair the list, the template and the journey. A subscribe box whose
confirmation would come from the wrong sender is worse than no box. When
the alert sender cannot be used, no test alert is sent.

A mailbox the config names gets a test alert of its own, once: the key of
the test alert then includes the mailbox id. A new sender is a new path to
the inbox and deserves one look. An install without the field keeps its
old key and gets no second test alert.

### A refused sender name

On its shared domain Molted screens sender names. On a create it does not
refuse: it creates the mailbox with its own local part as the name and says
so in `displayNameWarning`. On an update it answers 400. Neither says which
word was the problem, and Molted's list is not public.

So `setup` cannot know beforehand, and after a create the mailbox exists
with a name nobody asked for. It reports an `error` step that quotes the
name, says what the mailbox is called for now, and names the word only when
it is one of the eight the public reference gives as examples. Otherwise it
says that Molted does not say. It never reports `done`, on this run or a
later one, until a name is accepted. The rest of the subscriber setup still
runs: the address is the one the owner asked for and the name is degraded
in plain sight.

### The confirmation email

The confirmation is sent by a journey in Molted, not by the pinger. A
journey's send step can name its mailbox (`config.mailboxId`, see
`docs/molted-lists-notes.md`), and a step that names none sends from the
default of the workspace. So the step names the subscriber sender, and the
confirmation and the notices come from the same address.

**The pinger never changes the default mailbox of a workspace**, signed up
or brought. With the step able to name its mailbox there is nothing a
changed default would add, and a default redirects every send in the
workspace that names no mailbox, which is far more than the pinger's own.

While alerts and subscriber mail both follow the workspace default (a
brought workspace with neither field set), the step names no mailbox
either, so all three follow the default together and nothing is written to
a journey that already exists. In every other case the step names the
subscriber mailbox by id.

A step that names a mailbox which is gone or paused fails in Molted and
sends nothing. `doctor` checks that the step names the mailbox subscriber
mail is sent from and reports an error when it does not.

An install from before this (a journey whose step names no mailbox) keeps
working. On a workspace the pinger signed up, `doctor` shows a warning
that both senders share a mailbox, and the next `setup` creates the page's
mailbox and points the existing step at it. Molted refuses a change to a
step of an active journey, so the journey is paused for that one call and
made active again.

### A workspace the pinger did not sign up is never touched

"Signed up by the pinger" means the key comes from `data/credentials.json`.
A key in `MOLTED_API_KEY` means the workspace is somebody's own.

The pinger sends a mailbox exactly two kinds of write. A create, for an
address the config names (any workspace) or for the page's mailbox (a
signed-up workspace only). And a sender name, to a mailbox `setup` created
itself (its id is in `senders.created`) and to the first mailbox of a
workspace it signed up, once, as before. It never sends `isDefault`,
`status` or `address`.

The four facts for this rule (`test/sender-setup.test.ts`, "a workspace
that came with MOLTED_API_KEY is never renamed, never re-defaulted, and
gets no mailbox the config does not name"):

1. *Driven to fail.* Four times. With every mailbox treated as one setup
   made, the test failed on the rename of a mailbox with a name of its own.
   With every workspace treated as signed up, it failed on the created
   mailbox. With the lookup before a create removed, it failed on a second
   create. And for a workspace the pinger once signed up whose key later
   moved to `MOLTED_API_KEY`, a second test failed when the lost page
   mailbox was made again. The fake records every `POST` and `PATCH` to a mailbox, and the
   test asserts that the record is empty and that address, name, status and
   chosen default of every mailbox are what they were.
2. *No branch.* Nothing in the source sends `isDefault`, so "never
   re-defaulted" has no branch to drive. It is covered only by the empty
   write record, which the rename case shows does catch a `PATCH`. A
   key limited to some mailboxes is not tested. A workspace reached
   through `MOLTED_API_KEY` with a leftover `credentials.json` is treated
   as brought, because the environment wins: it keeps the page mailbox an
   earlier setup made and gets no new one.
3. *Share of cases.* The test covers the two shapes that matter: no sender
   field set, and both fields naming mailboxes that exist. A brought
   workspace where the config names a mailbox that does not exist is a
   different rule (it is created) with a test of its own. Everything is
   against the fake. No brought production workspace has been run.
4. *What invalidates it.* A new write to a mailbox anywhere in the source.
   A change to how "signed up" is decided. A Molted that changes a mailbox
   as a side effect of a read or of a journey write, which the fake does
   not model. A workspace the pinger signed up that the developer then
   fills with mailboxes of their own: the one-time rename has already
   happened by then, and the page's mailbox is still created there.

### Changing an address later

The owner verifies a domain and sets one or both fields.

- **Alerts.** A thread decides its mailbox in Molted: a send with a
  `threadId` leaves from the thread's mailbox whatever the config says. So
  an open incident stays in the old mailbox, its replies are read there
  (the reader goes by thread id, not by mailbox) and its recovery is sent
  there. The next incident starts in the new mailbox.
- **A thread that was not found yet.** Molted does not return a thread id
  for a send, so the pinger looks the thread up by subject. It remembers
  the mailboxes alerts have left from (`alert_mailboxes` in `meta`, the
  newest first, at most eight) and looks in each, so an alert sent just
  before the switch still finds its thread.
- **Notices.** A queued notice has no mailbox until it is sent. After the
  restart the rest of a queue leaves from the new mailbox.
- **Nothing twice.** The dedupe key of an alert and of a notice does not
  contain the mailbox, and Molted compares keys across the whole
  workspace.
- **The confirmation.** `setup` points the journey step at the new
  mailbox.

Tested: the alert switch with an open incident, the thread that is found
late, the notice queue across a switch, and `setup` across a switch and
back.

### Doctor

`doctor` shows `alert_sender` always and `subscriber_sender` when
subscribers are on, with GET requests only. Each says the address, the
sender name, and that the mailbox is active and on the shared domain or on
a verified domain of the workspace.

Two things must never read alike. "Molted could not be asked which mailbox
sends your alerts, or whether it can send" is an `error` for the agent
with "try again". "Molted says X cannot send" is `blocked` for the
developer, with the reason Molted gave: paused, provisioning, or a domain
that is pending, failed or not among the workspace's domains. The domain
list is read only for a mailbox on a custom domain, and when it cannot be
read that is "could not be asked" for exactly that sender.

`doctor` cannot see whether a reply reaches a mailbox on the developer's
own domain. That depends on the domain's incoming mail record. It says so
under `notChecked` when `mailbox` is set.

### Privacy

The alert mailbox's address is the owner's. The subscriber mailbox's
address is visible to subscribers in their mail, and still has no place on
the page. Neither address, neither mailbox id, the remembered earlier
mailbox and the sender name are planted in `test/public-leak.test.ts`,
with the send error that quotes the address stored at the time the page is
read. The guard was seen to fail with the address added to the page title.
The public model has no field for any of them.

### Decisions the issue left open

- `senderName` as a third field, for the reason above.
- The alert mailbox the pinger creates is named `molted-pinger`, on any
  workspace. It is the pinger's mailbox and the name says what sends.
- A mailbox `setup` created follows a changed title or `senderName`. One
  it did not create keeps its name, and the step shows that name.
- When the two fields name the same address, that is allowed and is the
  same warning as sharing by default.
- A refusal at the plan's limit and a refusal for a missing scope are both
  a 403. They are told apart by the words of Molted's message. Whatever the
  words, Molted's sentence is passed on.
- The numbers per plan are written into one `do` text and into the docs.
  They are Molted's and can change. Molted's own sentence is always shown
  beside them.
- No domain commands. Adding a domain is a paid decision with DNS work
  that belongs to the developer, and Molted's app and CLI already do it.

## History and rollups

Raw results are kept for 7 days. A public page usually shows 90. So each
check gets one row per UTC day in `daily_rollups`, and both pages read their
long history from those rows. The code is `src/store.ts` (the table),
`src/daemon.ts` (`Monitor.maintain`, when it runs) and `src/history.ts` (what
a page reads).

### The table

`daily_rollups(check_id, day, results, fails, slow, median_ms, first_at,
last_at, hours)`, primary key `(check_id, day)`.

- `day` is the UTC day as `YYYY-MM-DD`. A result one millisecond before
  midnight UTC belongs to the day that is ending.
- `results`, `fails` and `slow` are counts. `median_ms` is the median latency
  of the answers that came back as expected (ok or slow), null on a day of
  nothing but failures.
- `first_at` and `last_at` are the times of the day's first and last result.
  `hours` is how many different UTC hours hold at least one result, 24 on a
  day the monitor ran throughout.
- `results` must be above zero. The table has a `CHECK` for it. **A day
  without results has no row.**

An existing database gets the table the next time it is opened, and nothing
else in it is touched.

### When rollups are written

`Monitor.maintain` runs on every pass of the scheduler and once at start,
before either page is served. It rolls up:

- on the first pass after a start,
- on the first pass of every new UTC day,
- and once more right before each daily prune.

A rollup pass writes a row for every closed day that has raw results and no
row yet, for every check id found in the results. That one rule is the
whole backfill. A monitor that was not running at midnight, was restarted,
or was down for three days catches up on its next start, and an install from
before this table has its existing week of results rolled up on the first
start after the update.

- **A row is written once and never rewritten.** A closed day gets no new
  results, and its raw results may be half pruned by the time anyone looks
  again. Rolling up twice changes nothing.
- **The open day is never rolled up.** Today is counted live from the raw
  results each time a page is built.
- **Closed days are read from the rows and from nowhere else.** A closed day
  whose raw results are not rolled up yet (for the second or so between
  midnight and the next pass) reads as no data. That errs on the safe side.
- **Rows are kept for 90 days**: today and the 89 days before it. Older rows
  are deleted in the daily prune.
- **A check removed from the config keeps its rows** until they age out, and
  its last days are still rolled up. A check that comes back with the same
  `id` continues its history. Renaming an `id` starts a new history: the
  old rows stay under the old id and nothing links the two.
- A rollup failure is not swallowed. The pass throws, the prune behind it
  does not run, and the next pass tries again.

### What a page reads

`checkHistory` returns 90 days, oldest first, today last.

- **No data.** A day with no row (or today with no result yet) is `no_data`.
  It has no percentage, it is never operational, and it adds nothing to any
  uptime figure. This is the first load-bearing rule of this section.
- **A check newer than 90 days** has `no_data` for the days before it
  existed. Those days are not counted as gaps.
- **A day's state.** Any failure makes the day an outage. It is
  `major_outage` when fewer than 95% of the day's results were up (more than
  72 minutes of a full day at any interval) and `minor_outage` otherwise.
  With no failure, any slow result makes it `degraded`. Otherwise it is
  `operational`. One slow result is enough for `degraded` and one failure for
  `minor_outage`: a bar that hides a failure would be the wrong kind of
  simple, and the label gives the numbers.
- **A day's percentage** is the share of results that were not failures (slow
  counts as up), with two decimals. It is cut, not rounded, so a day with a
  failure never reads 100%. The 24 hour and 7 day figures of the private
  page are older and still round.
- **Partial days.** A day is partial when the monitor missed at least one
  whole UTC hour of it. A check that runs at least every 30 minutes should
  have a result in each of the 24 hours. A slower check should have as many
  hours as it has runs in a day, with one hour of slack because its schedule
  drifts. A check that runs once a day is never partial. The interval used is
  the one in the config today, which matters only for checks slower than an
  hour. Counting hours and not results was chosen on purpose: during an
  outage with long timeouts a check runs less often than its interval says,
  and that must not read as the monitor being off. A partial day keeps the
  state its results give it and is marked as partial.
- **Today** is held to the whole hours that have passed, and is lenient by
  one hour, because the hour in progress counts when it has a result.
- **An uptime figure** over several days counts every result once. A partial
  day weighs less than a full one, and a check whose interval changed weighs
  its busier days more. `days` is the number of days with data.
  `daysWithoutData` counts closed days without data from the first day that
  has any. Today is not counted as a gap while its first result is still to
  come. With no data at all there is no figure.

### On the public page

The strip of recent results is replaced by 90 bars per component, one per
day. Operational is green, degraded amber, a minor outage light red and a
major outage red. It does not rely on colour alone: a day without data is a
short grey stub, a partial day is a shorter bar, and every bar has a `title`
and the same words as hidden text for a screen reader ("2026-11-30, 99.31% up,
12 failures", "2026-11-12, no data", "2026-12-01, today so far, 100% up",
with "slow at times" and "partial data" where they apply). Under the bars are
"90 days ago" and "Today", then the figure: "99.95% uptime in the last 90
days" when every day has data, otherwise "99.95% uptime over 23 days of data,
2 days without data". A component with no data reads "No data yet." and shows
no percentage. One line under the components explains the bars.

It is still server-rendered with no script. The bars are a flex row whose
items may shrink to nothing, so 90 of them fit any width. Measured in headless
Chrome with the sample page of `test/preview-public.ts`: at 390 pixels each bar
is 2.6 pixels wide with a 1 pixel gap, at 320 pixels 1.8, at 820 pixels 6.3
with a 2 pixel gap, and in all three no element reaches past the edge of the
window.

**What is published and what is not.** Per day: the date, the state, the
percentage, the number of failures and the partial flag. Not published: the
median response time, the times of the first and last result, and the counts
of results and slow results. An owner who lists a component did not ask to
publish its performance, so response times stay in the store for the
private side. The `history` field of the public JSON changed shape with this
(it was a list of words for one day after the first slice shipped), and
`uptime` is new. With `liveStates` off neither bars nor figure are shown.

### The two rules that carry the weight

**Rule 1. A day without results is never shown as up.** A monitor that was
off must not paint 90 green days.

1. *How it was driven to fail.* Three breaks, one at a time. A day without a
   row painted operational: 24 tests failed, among them the three named
   `LOAD-BEARING` for this rule and the 10 leak guard tests that count the
   planted days. A 100% figure returned when no day has data: 5 failed. A
   fallback to operational only for recent closed days without a row: 20
   failed.
2. *What has no branch.* The monitor cannot tell its own outage from the
   target's: a day on which the monitor ran but had no network is a day of
   failures, not a day without data. A day with a single result is coloured
   by that one result (and marked partial). The partial rule is approximate
   for checks slower than 30 minutes, and lenient by an hour for today. Bad
   system time at the moment of a result files it under the wrong day. Rows
   are trusted as written: nothing re-derives a row from raw results.
3. *What share of cases it runs on.* Every day of the 90, for every public
   component, on the page and in the JSON, and both long figures of the
   private page. All of them go through `checkHistory` and `uptimeOver`.
   With `liveStates` off the public page shows no history at all.
4. *What invalidates it.* A second writer to `daily_rollups` that inserts a
   row for a day nobody checked (the `CHECK` stops an empty row, not a made
   up one). A read path that fills gaps, for example a renderer that treats a
   missing day as fine. A database restored from a backup or edited by hand.
   A green bar says that the results this monitor recorded that day were
   good, not that the product was up for people.

**Rule 2. Raw results are pruned only after their day is rolled up.**
Otherwise the 7 day prune would delete history for good.

It holds twice. `Monitor.maintain` always rolls up before it prunes. And
`Store.pruneResults` deletes only results whose day has its row, so a caller
that gets the order wrong keeps the results instead of losing the day.

1. *How it was driven to fail.* Four breaks. The store guard removed: its own
   test failed (a prune with no rollup deleted 96 results). The rollup call
   removed from the monitor with the guard on: 6 tests failed, no row was
   written. Prune first and rollup after with the guard off: 3 failed, the
   days of a ten day outage were gone. The same order with the guard on: 2
   failed, and nothing was lost (the old results simply stayed for another
   day), which is the guard doing its job.
2. *What has no branch.* Results that disappear some other way: a deleted or
   corrupt database file, a manual `DELETE`. Rollup rows themselves are
   deleted after 90 days by design. If rolling up keeps failing, raw results
   are never pruned and the database grows. Nothing alerts on that. An
   install from before this table already pruned by time alone, so the
   oldest of its 7 days may be half gone when it is first rolled up. That
   day is recorded as it is, and is marked partial when at least an hour of
   it is missing.
3. *What share of cases it runs on.* Every prune. There is one call site, and
   the guard is inside the only statement that deletes results. It covers
   every check id in the results, including ones the config no longer has.
4. *What invalidates it.* A new statement that deletes from `results`. A
   change to how a day is named in SQL without the same change in
   `utcDay` (one test compares the two at a midnight). Results written with a
   clock that later jumps back: a row already written for that day is not
   updated with the late results, and they are pruned with the rest.

## Docker and the tunnel

- `Dockerfile`: `node:24.22.1-alpine`, no install step, user `node`, `/data`
  is a volume, the config is mounted read-only at
  `/config/pinger.config.json` and `./branding` (the logo) at
  `/config/branding`. The container listens on `0.0.0.0`, so it
  does not start without `PINGER_PASSWORD`.
- `docker-compose.yml` publishes the port on `127.0.0.1` only and refuses to
  start without `PINGER_PASSWORD`. It publishes the public page's port 8378
  the same way, and the image sets `PINGER_PUBLIC_HOST=0.0.0.0`. Nothing
  listens on 8378 unless the config has a `public` section. Data is in the named volume `pinger-data`,
  so `setup`, `doctor` and `test-alert` run inside the container
  (`docker compose run --rm pinger setup --email ...`).
- **Cloudflare Tunnel (optional).** `docker compose --profile tunnel up -d`
  adds `cloudflare/cloudflared:2026.11.1` running `tunnel --no-autoupdate
  run` with `TUNNEL_TOKEN` from the environment. It reaches the pinger at
  `http://pinger:8377` on the compose network and needs no host port. The
  tunnel puts the status page on the internet, so `PINGER_PASSWORD` is the
  only gate unless Cloudflare Access is put in front of the hostname.
  Creating the tunnel and its public hostname happens in the developer's
  Cloudflare account. The pinger does not check that the tunnel works.
- **A hostname for the public status page** points at `http://pinger:8378`.
  One tunnel can carry both: `status.example.com` to 8378 with no gate, and
  another hostname to 8377 behind the password. Pointing the public hostname
  at 8377 by mistake shows a password prompt, not private data.
- A missing `TUNNEL_TOKEN` fails in a small `tunnel-token-check` service that
  `cloudflared` waits for, with a clear message. A required-variable check
  (`${TUNNEL_TOKEN:?}`) on the `cloudflared` service itself was tried and
  rejected: Compose resolves variables for every service whatever profiles
  are active, so it also broke plain `docker compose up -d`.

## Out of scope for v1

Tracked as issues: UI config editor, npm package, published Docker image, more
check types (TCP, DNS, TLS expiry, JSON assertions), several recipients, SSE
instead of polling for replies. Not part of subscribers: per-component subscriptions, digest
emails, RSS or webhooks, a confirm page of the pinger's own. Charts of response time and scheduled
maintenance are not part of it.

## A busy database, and a report whatever happens

Found by a failing CI run on 2026-12-02. `doctor`, started while the monitor
was creating its database, printed nothing and exited 1. About one run in a
hundred did this on a fast machine.

Two rules follow.

- **Opening the database waits.** The wait for a busy database is set before
  the journal mode is switched and the tables are created, and the whole
  start is tried again for up to ten seconds when SQLite answers "locked"
  at once. How it was driven to fail: a test holds a new database
  exclusively for 700 milliseconds while a second process opens it. Before
  the fix the second process failed. What has no branch: a database that
  stays locked for more than ten seconds still fails, by design. What share
  of cases it runs on: every open, in every command. What would invalidate
  it: a file system where SQLite's locks do not work (some network mounts).
- **`setup` and `doctor` always print a report.** Any fault that is not
  handled further in ends as a JSON report with one `internal` step in
  `error`, `ready: false` and a non-zero exit code. The fault's text is
  never printed, only its class and code, because an unknown error can
  carry a URL or a header. A test gives both commands a file that is not a
  database. Not covered: a process killed from outside prints nothing.
