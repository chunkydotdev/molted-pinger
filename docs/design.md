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
in the thread.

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

`node src/cli.ts setup --email <address>` is idempotent and safe to re-run:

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
   `MOLTED_API_KEY` is never renamed.
2. `GET /v1/agent/setup`. If the plan step blocks: `activate-free` when
   billing status offers it, otherwise `POST /v1/agent/login-token` and report
   what the developer has to do (open the take-over email, or open a claim
   link). A claim link is stored next to the key and reused, because Molted
   gives out 5 an hour.
3. When ready: send one test alert to `alertTo`. Its dedupe key is derived
   from the address, so a re-run never sends a second one.

Output is JSON with `ready`, `steps[]` (`id`, `status`, `owner` agent or
human, `why`, `do`) and `next`. Step ids are `credentials`, `plan` and
`test_alert`. Statuses are `done`, `todo`, `waiting`, `blocked`, `warning`
and `error`. Exit code 0 when ready, 2 when waiting on the human, 1 on error.
The report never contains the key or the password.

`--wait` polls until the human step is done or a timeout passes (10 minutes,
`--wait-timeout <seconds>` changes it). It polls with two reads (setup and
billing status), not with the whole setup, so waiting never asks Molted for
another take-over email.

`doctor` is read-only (it only sends GET requests to Molted) and adds local
facts: config valid, each check run once, daemon running (a heartbeat in the
database younger than 30 seconds), outbox depth and last send error. A check
that fails during doctor is a `warning`, not an error: the endpoint may really
be down. `doctor` lists what it did not look at in `notChecked` (whether mail
reaches the inbox, and the Cloudflare Tunnel).

Other commands: `run` (the daemon: scheduler, notifier, reply poller, HTTP
server), `check` (run every check once and print results, no alerts),
`test-alert`.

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
the incidents the owner posts to it. Email subscribers are not built yet.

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
    "accent": "#7c3aed"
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
  "page": { "title": "Acme status", "description": null, "url": null, "accent": null, "attribution": true },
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
thin rule along the top. The page may be indexed (`robots` is `index,
follow`; the private page stays `noindex`), refreshes itself every 60
seconds, loads nothing from another host, and its outbound links carry
`rel="noreferrer noopener"`.

With `attribution` on, the footer reads "Open source status page by
molted.email" with links to molted.email and the repository. With it off the
page does not mention Molted at all.

The renderer checks the accent and the product link again before it writes
them, although the config already did. It is exported and takes a model, so
it does not trust where the model came from.

### The public listener

Its own listener with its own route table, in `src/public.ts`.
`PINGER_PUBLIC_HOST` (default `127.0.0.1`) and `PINGER_PUBLIC_PORT` (default
8378). It is started by `run` only when the config has a `public` section.

- `GET /` is the page, `GET /api/status` is the model above as JSON, and
  `GET /healthz` answers `{"ok":true}`. `HEAD` works on all three. Any other
  path is 404 and any other method is 405. Paths are matched exactly.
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
post is open until it has a `resolved` update. Updates are never edited or
deleted in this slice, and neither are posts.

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
  with an index for it. Nothing reads or writes that column today. One thing
  the next slice has to decide: updates that exist before it ships are all
  NULL, and it must mark them as announced when it first runs, or it would
  email old news.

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

A refused publishing command gets no post, no answer and no public trace.
The only trace is the log line `reply_ignored` with the reason. It is not
answered because the point of the refusal is that nobody knows who wrote it.
The cost is that an owner whose mail does not pass DMARC hears nothing when
they reply `publish`. `README.md` and `AGENTS.md` say so and point to the
command line. Nothing was loosened for the other commands.

The four facts about this check:

1. **How it was driven to fail.** With the rule switched off, loosened to
   "anything but a fail", and made to let missing authentication results
   through, one at a time. Each time the tests for the refused cases failed
   (four, four and one of them) and so did both reply tests of the leak
   guard, on the forged text reaching the page. Answering a refused command
   was tried as a break too and failed five tests.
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
   the guard does not plant: subscriber addresses in the next slice are the
   first. A new column on a post or an update that `toPublicIncident` starts
   to copy. A change to what Molted reports in `emailAuth`, which the
   stricter trust rule reads and the fake only imitates. A new field in the public
   model, a new route or a new response header on the public listener. A
   second test pins the exact key list of the model, so a new field fails
   until someone adds it there on purpose. The guard calls
   `buildPublicStatus` itself. That `run` wires the same function to the
   listener is covered by a lighter test of the running process.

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
  `/config/pinger.config.json`. The container listens on `0.0.0.0`, so it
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
instead of polling for replies. Of the public status page, subscribers
and a logo are later slices. Charts of response time and scheduled
maintenance are not part of it.
