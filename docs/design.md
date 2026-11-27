# Design (v1)

## Goal

A developer tells their agent "watch these URLs and email me when one breaks".
The agent clones this repo, runs one setup command and writes one config file.
The developer clicks one link in an email. After that, alerts arrive as email
threads the developer can answer.

## Shape

One Node 24 process, zero runtime dependencies, SQLite through `node:sqlite`,
TypeScript run by Node's type stripping. Also packaged as one Docker container.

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
  `body`. A missing variable is a config error that names the variable, never
  an empty string. Resolved values are never logged or shown in the UI.
- `id` is a stable slug (`[a-z0-9-]`, unique). State is keyed on it.
- `expect.status` is a list of codes or ranges (`"2xx"`). Default `["2xx"]`.
- Every `defaults` field can be overridden per check.
- Minimum interval 10 seconds.

## Check and state machine

A check result is `ok`, `slow` (expectation met, latency over `slowMs`) or
`fail` (wrong status, missing body text, timeout, network or TLS error), with
the latency and a short reason.

Check state is `up`, `slow` or `down`:

- `down` after `failAfter` consecutive `fail` results.
- `slow` after `slowAfter` consecutive `slow` results while `up`.
- back to `up` after `recoverAfter` consecutive `ok` results.
- `slow` to `down` follows the `down` rule. `down` to `slow` is not a
  transition: a down check recovers to `up` first.

A transition out of `up` opens an incident. The transition back to `up` closes
it. A restart keeps state (it is in SQLite), so a restart never re-alerts.

## Alerts

One incident is one email thread:

1. opened: `[down] API health` or `[slow] API health`, with the reason, the
   last results and the time it started.
2. escalated, when a slow incident turns down.
3. reminder every `remindEveryMinutes` while open and not acknowledged.
4. recovered: with the total duration.

Rules:

- Emails go through an **outbox** table. A send Molted answers with
  `status: "blocked"` for a retryable reason (`cooldown`, hourly or daily
  limits, `free_sends_paused`) stays in the outbox and is retried. An opened
  alert whose incident closed before it was ever sent is dropped together with
  its recovery.
- Every send has a deterministic `dedupeKey` (`pinger-<incident id>-<event>`),
  so a crash and retry never sends twice.
- Molted's cooldown blocks the same template bucket to the same recipient from
  the same mailbox within 10 minutes. Each event type uses its own `_` bucket
  id so a recovery is not blocked by the alert that opened the incident.
  (Assumption to verify, see `STATUS.md`.)
- `limits.maxEmailsPerDay` is a hard cap (default 30). When it is hit, one
  last email says alerts are paused until midnight UTC, and the status page
  shows it.
- Send failures are visible: the status page and `doctor` show the outbox
  depth and the last send error. A monitor that cannot alert must say so.

## Replies

The pinger polls the threads of open incidents (and incidents closed in the
last 24 hours) for inbound messages. The first non-empty line of the reply
text is matched, case-insensitively, against:

- `ack`: stop reminders for this incident.
- `mute <n>m|h|d`: no emails for this check until then. Recovery included.
- `unmute`
- `status`: reply with the current state of every check.

Anything else is ignored. A recognised command gets a one-line confirmation
in the thread. Trust comes from Molted's thread linking: a message only joins
our thread by our own Message-ID or a DMARC pass for the sender. The pinger
additionally requires the sender to be `alertTo`.

## Setup and doctor

`node src/cli.ts setup --email <address>` is idempotent and safe to re-run:

1. Credentials. `MOLTED_API_KEY` in the environment means an existing
   workspace: store nothing else. Otherwise sign up with the developer's
   address and a random password that is used once and never stored, create
   an API key and save it to `data/credentials.json` (0600).
2. `GET /v1/agent/setup`. If the plan step blocks: try `activate-free` when
   billing status offers it, otherwise `POST /v1/agent/login-token` and report
   what the developer has to do (open the take-over email, or open a claim
   link).
3. When ready: send one test alert to `alertTo`.

Output is JSON with `ready`, `steps[]` (`id`, `status`, `owner` agent or
human, `why`, `do`) and `next`. Exit code 0 when ready, 2 when waiting on the
human, 1 on error. `--wait` polls until the human step is done or a timeout
passes.

`doctor` is the read-only version plus local facts: config valid, each check
reachable once, daemon running, outbox depth, last send error.

Other commands: `run` (the daemon: scheduler, notifier, reply poller, HTTP
server), `check` (run every check once and print results, no alerts),
`test-alert`.

## Status page and auth

`run` serves a status page (`/`), a JSON API (`/api/status`) and `/healthz`.
The page is server-rendered HTML with no client framework: each check's state,
last latency, a recent history strip, open incidents, and the alerting health
(Molted ready, outbox depth, last error, daily cap).

- Binds `127.0.0.1` by default.
- Binding any other address requires `PINGER_PASSWORD`. Without it the
  process refuses to start. There is no "first visitor sets the password".
- With a password set, every route except `/healthz` requires HTTP Basic auth
  (constant-time compare).
- v1 has no config editing in the UI, so the UI cannot be used to make the
  server request arbitrary URLs. The editor and its guard are a later issue.

## Out of scope for v1

Tracked as issues: UI config editor, npm package, published Docker image, more
check types (TCP, DNS, TLS expiry, JSON assertions), public status page,
several recipients, SSE instead of polling for replies.
