# molted-pinger

A small self-hosted endpoint monitor. It checks your HTTP endpoints and emails
you when one goes down, gets slow or recovers. Alerts are sent through
[Molted Email](https://molted.email), so each incident is one thread and you
can answer it. Reply `ack` to stop reminders, or `mute 2h` to silence a check.

Your coding agent can set it up for you. You click one link in an email.

> **Status:** early. `STATUS.md` lists what has been verified against
> production Molted and what has not. Read it before you rely on this.

![The status page with one check down, one slow and one up](docs/status-page.png)

## What you get

- HTTP checks on a schedule, with status, body text, timeout and slowness
  expectations.
- One email thread per incident. It opens, escalates from slow to down,
  reminds you and closes with the total duration.
- Reply commands in that thread: `ack`, `mute 2h`, `unmute`, `status`.
- A status page and a JSON API on your own machine, with uptime and typical
  response time per check, recent incidents, and a warning when a check has
  stopped producing results.
- One Node process and one SQLite file. No dependencies to install, no build.

## Quickstart with an agent (60 seconds of your time)

Paste this to your coding agent (Claude Code, Cursor, Codex and the like):

```text
Clone https://github.com/chunkydotdev/molted-pinger and follow its AGENTS.md
to set up endpoint monitoring for me. My email address is <your address>.
Watch these URLs: <your URLs>. Use my real address for the sign-up, never an
invented one. Tell me when you need me to do something.
```

The agent signs up for Molted with your address, writes the config and starts
the monitor. Molted sends you one email. Open it and set a password. That
makes the Molted account yours and lets the agent switch on the Free plan.
A test alert arrives a moment later.

## Quickstart by hand

You need Node 24 or newer.

```bash
git clone https://github.com/chunkydotdev/molted-pinger
cd molted-pinger
node --env-file-if-exists=.env src/cli.ts setup --email you@your-address.example
# open the email from Molted, set a password, then run the same command again
cp pinger.config.example.json pinger.config.json   # edit alertTo and the checks
node --env-file-if-exists=.env src/cli.ts check    # run every check once
npm start                                          # status page on http://127.0.0.1:8377
```

With Docker, write `pinger.config.json` first and put a `PINGER_PASSWORD` in
`.env` (see `.env.example`). Then:

```bash
docker compose build
docker compose run --rm pinger setup --email you@your-address.example
docker compose up -d
```

`AGENTS.md` has every step in detail, including what each command prints.

## Config reference

`pinger.config.json`:

```json
{
  "alertTo": "you@your-address.example",
  "defaults": { "intervalSeconds": 60, "failAfter": 3 },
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

| Field | Default | Meaning |
|---|---|---|
| `alertTo` | required | Where alerts go. Only replies from this address are obeyed |
| `limits.maxEmailsPerDay` | 30 | Hard cap per UTC day. One notice when it is hit, then silence until midnight UTC |
| `checks[].id` | required | Stable slug, lowercase letters, digits and dashes. State is keyed on it |
| `checks[].name` | required | Shown in emails and on the page |
| `checks[].url` | required | `http` or `https` |
| `checks[].method` | `GET` | `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS` |
| `checks[].headers` | none | Header names to values |
| `checks[].body` | none | Request body, a string |
| `checks[].expect.status` | `["2xx"]` | Codes or ranges such as `"2xx"` |
| `checks[].expect.bodyIncludes` | none | Text the response body must contain |
| `intervalSeconds` | 60 | How often to check. Minimum 10 |
| `timeoutMs` | 10000 | A slower answer is a failure |
| `slowMs` | 2000 | A correct answer slower than this is "slow" |
| `failAfter` | 3 | Failures in a row before the check is down |
| `slowAfter` | 3 | Slow answers in a row before the check is slow |
| `recoverAfter` | 2 | Good answers in a row before it is up again |
| `remindEveryMinutes` | 360 | Reminder interval while an incident is open. Minimum 15, 0 for off |

The last seven can be set under `defaults` for every check, or on one check.
An unknown field is an error.

**Secrets.** Write `${env:NAME}` in `url`, a header value or `body`, and put
`NAME=value` in `.env`. A missing variable is an error that names it. The
pinger never logs, emails or displays a resolved value. The page and the
emails show the URL as you wrote it, without its query string or userinfo.

Environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `PINGER_PASSWORD` | none | Password for the status page. Required for any bind address other than loopback |
| `PINGER_HOST` | `127.0.0.1` | Bind address |
| `PINGER_PORT` | `8377` | Port |
| `PINGER_CONFIG` | `./pinger.config.json` | Config file |
| `PINGER_DATA_DIR` | `./data` | Database and Molted key |
| `MOLTED_API_KEY` | none | Use an existing Molted workspace. `setup` then signs nothing up |
| `MOLTED_USER_NAME` | part of the address before the `@` | Your full name, for the Molted account `setup` signs up. `--name` wins over it. Alerts are sent as `molted-pinger` either way |
| `TUNNEL_TOKEN` | none | Only for the Docker tunnel profile |

## Commands

```text
node src/cli.ts setup --email <address> [--name <your name>] [--wait]
                                                   get a Molted key and make sending work, safe to re-run
node src/cli.ts doctor                             read-only health report as JSON
node src/cli.ts check [--json]                     run every check once, send nothing
node src/cli.ts test-alert [--json]                send one test email
npm start                                          run the monitor
```

`setup` and `doctor` exit 0 when ready, 2 when a person has to do something
and 1 on an error.

## What an alert looks like

Plain text, from `molted-pinger`, in one thread per incident.

```text
Subject: [down] API health #a1b2c3

API health is down.

The last check said status 500.

It started at 2026-11-28 09:18 UTC.

Checked URL https://api.example.com/health

Last results, times in UTC.
  09:18:03  ok         9 ms  status 200
  09:18:14  fail       3 ms  status 500
  09:18:24  fail       4 ms  status 500
  09:18:34  fail       5 ms  status 500

Reply to this email with one command on the first line.
  ack        stop reminders for this incident
  mute 2h    no emails for this check for 2 hours (m, h or d)
  unmute     undo a mute
  status     the state of every check

Incident a1b2c3. Sent by molted-pinger.
```

Reminders ("still down") and the recovery arrive as replies in the same
thread.

## Reply commands

Reply to any alert email. The command has to be the first line of your reply.

| Reply | Effect |
|---|---|
| `ack` | No more reminders for this incident. You still hear when it recovers |
| `mute 2h` | No emails for this check for 2 hours, a recovery included. `m`, `h` or `d`, at most 30 days |
| `unmute` | Undo a mute |
| `status` | An answer with the state of every check |

Replies are read once a minute. A command gets a short confirmation in the
thread. Anything else in a reply is ignored.

## Security notes

- **The status page binds to 127.0.0.1.** Any other address needs
  `PINGER_PASSWORD`, or the process refuses to start. With a password, every
  route except `/healthz` asks for HTTP Basic auth. Any username works.
- **Use HTTPS in front of it if you expose it.** Basic auth over plain HTTP
  sends the password in the clear. The pinger does not do TLS itself.
- **Reply text is data.** A reply is compared against four fixed commands.
  Nothing in an email ever reaches a shell, a URL or the config.
- **Who can send commands.** A reply counts only if it is in the incident's
  own thread, comes from `alertTo`, and Molted put no warning flag on it.
  Molted links a message into a thread by the alert's own Message-ID or with
  a DMARC pass for the sender, so a reply with a forged From lands elsewhere
  and is never read. The worst a forged command could do is silence alerts,
  which is why `mute` is capped at 30 days and the page shows mutes.
- **The Molted key** is in `data/credentials.json` (mode 0600, gitignored).
  It is an admin key for a workspace that only this monitor uses. Do not
  reuse a key from a workspace that holds other mail.
  While a sign-up is unfinished, `data/signup-pending.json` (also 0600)
  holds the one-time password it used, so a re-run can finish it. It is
  deleted when the key is stored.
- **The page is read-only.** v1 has no config editor, so the page cannot be
  used to make the server request a URL of someone's choosing.
- The agent that sets this up runs the checks you give it. A URL inside your
  network is requested from the machine the pinger runs on. That is the
  point of a monitor, and it is also why the config is a file and not a form.

### Expose it with a Cloudflare Tunnel

Optional, Docker only. A tunnel makes the status page reachable from the
internet without opening a port.

**With a tunnel, `PINGER_PASSWORD` is the only gate.** Put
[Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/)
in front of the hostname if you want a second one.

1. In the Cloudflare Zero Trust dashboard, open Networks, then Tunnels, and
   create a Cloudflared tunnel. It gives you a token.
2. Add a public hostname to it with the service `http://pinger:8377`.
3. Put the token in `.env` as `TUNNEL_TOKEN=...`.
4. Run `docker compose --profile tunnel up -d`.

Steps 1 and 2 happen in your Cloudflare account. Your agent can do them only
if you gave it access to that account. Otherwise they are yours. The tunnel
needs no host port, and plain `docker compose up -d` stays as it was.
`doctor` does not check the tunnel. Open the hostname to see that it works.

## What this is not

- **Not a hosted service.** It runs where you run it. If that machine is
  down, nothing alerts you. Run it somewhere other than the thing it watches.
- **Not an uptime SLA tool.** One location, one process, no public status
  page, no history beyond a week of results. The uptime figures on the page
  are what this one monitor saw, nothing more.
- **Not a pager.** It sends email, to one address. No SMS, no on-call
  rotation, no escalation to a second person.
- **Not a general check runner.** HTTP and HTTPS only in v1. No TCP, DNS,
  TLS expiry or JSON assertions yet.
- **Not independent of Molted.** If Molted is down or the workspace cannot
  send, alerts wait in an outbox and the status page says so. They are not
  delivered some other way.

## Development

```bash
npm install          # typescript and @types/node, nothing else
npm test             # node:test, no network, against the fake Molted server
npm run typecheck
```

How to contribute is in `CONTRIBUTING.md`. Rules for contributors and agents are in `CLAUDE.md`. The design is in
`docs/design.md`, and what is known about Molted's API is in
`docs/molted-api-notes.md`.

## License

MIT
