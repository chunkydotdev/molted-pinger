# molted-pinger

A small self-hosted endpoint monitor with a public status page. It checks
your HTTP endpoints and emails you when one goes down, gets slow or recovers.
Alerts are sent through [Molted Email](https://molted.email), so each
incident is one thread and you can answer it. Reply `ack` to stop reminders,
`mute 2h` to silence a check, or `publish` to post the incident to a status
page your users can read and subscribe to.

Your coding agent can set it up for you. You click one link in an email.

> **Status:** early. The monitor and its alerts are verified against
> production Molted. The public status page, publishing and email
> subscribers are tested against a local fake of Molted only. `STATUS.md`
> lists what has been verified and what has not. Read it before you rely on
> this.

![The public status page with a logo, an open incident, 90 days of history per component and the subscribe box](docs/public-status-page.png)

The page above is the public one, with sample data. The private page, for
you alone, looks like this.

![The private status page with one check down, one slow and one up](docs/status-page.png)

## What you get

- HTTP checks on a schedule, with status, body text, timeout and slowness
  expectations.
- One email thread per incident. It opens, escalates from slow to down,
  reminds you and closes with the total duration.
- Reply commands in that thread: `ack`, `mute 2h`, `unmute`, `status`.
- A private status page and a JSON API on your own machine, with uptime and
  typical response time per check, uptime over 30 and 90 days once there is
  that much history, recent incidents, and a warning when a check has
  stopped producing results.
- A public status page for your product, on its own port. It shows only the
  checks you mark as public, under the names you choose, with 90 days of
  daily history, your logo and colour, and the incidents you post.
- Incident posts written by you, never by the monitor. Reply `publish` to
  the alert email, or use the command line.
- Email subscribers with double opt-in. Each update you publish is emailed
  to them after a short hold in which you can still take it back.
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

For a public status page, add this to the prompt or send it afterwards:

```text
Also set up a public status page as AGENTS.md describes, for
status.<your domain>. Ask me which checks are public and what to call them.
```

The agent asks you what is public, writes the config and stops at the steps
that are yours. Those are the hostname in your Cloudflare account, a look at
the page from outside, and your own first subscription.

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

The seven from `intervalSeconds` to `remindEveryMinutes` can be set under
`defaults` for every check, or on one check. An unknown field is an error.

Everything under `public` belongs to the public status page and is described
in "Public status page" below. Without a `public` section there is no public
page and no second port.

| Field | Default | Meaning |
|---|---|---|
| `public.title` | required in `public` | The name of the public status page. One line, at most 80 characters |
| `public.description` | none | One line under the headline, at most 300 characters |
| `public.url` | none | Your product's site, `http` or `https`. Shown as a link |
| `public.pageUrl` | none | The address of the status page itself, `http` or `https`. Email notices link to it |
| `public.logo` | none | A local image file, relative to the config file. PNG, SVG, WebP or JPEG, at most 200 KB. Never a URL. See "Logo and colour" |
| `public.accent` | none | A hex colour such as `#7c3aed`, used for a thin rule along the top and for the dot beside the title when there is no logo |
| `public.liveStates` | `true` | Show what the monitor sees. `false` shows every component as operational until you post an incident, and hides the history |
| `public.attribution` | `true` | The footer line "Open source status page by molted.email". `false` removes it |
| `public.subscribers.enabled` | `false` | Email subscribers. See "Email subscribers" for this and the other fields under `public.subscribers` |
| `checks[].public.name` | required in the block | The component's name on the public page, at most 100 characters. A check without a `public` block is never shown there |
| `checks[].public.group` | none | A heading to list the component under, at most 60 characters |

`pinger.config.public.example.json` uses every one of them.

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
| `PINGER_PUBLIC_HOST` | `127.0.0.1` | Bind address of the public status page. Read only when the config has a `public` section |
| `PINGER_PUBLIC_PORT` | `8378` | Port of the public status page. It must differ from `PINGER_PORT` |
| `PINGER_TRUST_PROXY` | none | Set to `1` only when the public page is reached through a proxy you run, such as the Cloudflare Tunnel. See "Email subscribers" |
| `PINGER_CONFIG` | `./pinger.config.json` | Config file |
| `PINGER_DATA_DIR` | `./data` | Database and Molted key |
| `MOLTED_API_KEY` | none | Use an existing Molted workspace. `setup` then signs nothing up |
| `MOLTED_USER_NAME` | part of the address before the `@` | Your full name, for the Molted account `setup` signs up. `--name` wins over it. Alerts are sent as `molted-pinger` either way |
| `TUNNEL_TOKEN` | none | Only for the Docker tunnel profile |
| `PINGER_PUBLISH_PORT`, `PINGER_PUBLIC_PUBLISH_PORT` | `8377`, `8378` | Docker only. The ports on the host that the two pages are published on |

## Public status page

The page described so far is yours and sits behind a password. A second page
can be shown to your users, for example on `status.example.com`. It shows
your components, their state, 90 days of history and the incidents you post
to it, and visitors can subscribe by email.

**Run it somewhere other than what it reports on.** A status page on the
same server, cluster or network as your product goes down with the product,
at the one moment people look at it.

### Quickstart

1. Add a `public` section to `pinger.config.json`, and a `public` block to
   each check that belongs on the page.

   ```json
   {
     "alertTo": "you@your-address.example",
     "public": { "title": "Acme status", "url": "https://example.com/", "accent": "#7c3aed" },
     "checks": [
       { "id": "api-health", "name": "API health", "url": "https://api.example.com/health",
         "public": { "name": "API", "group": "Platform" } },
       { "id": "internal-queue", "name": "Queue depth", "url": "https://api.example.com/internal/queue" }
     ]
   }
   ```

2. Check it with `node --env-file-if-exists=.env src/cli.ts check`, then
   restart the monitor. `npm start` now also serves
   `http://127.0.0.1:8378`. With Docker the same port is published on
   `127.0.0.1` of the host.
3. Look at `http://127.0.0.1:8378`. The same model is at `/api/status` as
   JSON.
4. Put it on a hostname. With the Docker tunnel, point the hostname at
   `http://pinger:8378` (see "Expose it with a Cloudflare Tunnel").
5. If you want them, switch on email subscribers (see "Email subscribers").

`pinger.config.public.example.json` is a full example. `AGENTS.md` has the
same path step by step, with what each command prints.

### What the public page shows, and what it never shows

It shows:

- the title, the description and the link to your product, as you wrote
  them, and your logo;
- each component you marked, by its public name and group, as one of
  operational, degraded, outage or unknown;
- 90 daily bars per component and one uptime figure that says what it
  covers, for example "99.95% uptime over 23 days of data, 2 days without
  data";
- the incidents you posted, with your words and the time of each update.
  Open ones are at the top. Resolved ones stay for 14 days;
- with subscribers on, a subscribe box, and a line when email notices are
  still waiting to be sent.

It never shows:

- a check without a `public` block, in any form;
- the URL of a check, its internal name or its `id`;
- an error message, a status code, a response time or a time of day of a
  result;
- a header, a token or any value from `.env`. `${env:NAME}` is not filled in
  anywhere under `public`;
- your address, the alert emails, mutes, acks or anything else about
  alerting;
- the monitor's own incidents. An incident appears only when you post it;
- a subscriber's address;
- where the logo file lives on your disk.

The public model is built field by field from an allowlist and is never a
copy of the private report. A test plants one of everything private and
fails if any of it reaches the page, its JSON, a header or an error
(`docs/design.md`, "The leak guard", says what the test does not cover).

How it behaves:

- **The state is live.** A failing check shows as an outage on the public
  page as soon as the monitor sees it, before you have said anything. Set
  `public.liveStates` to `false` if you do not want that. Every component
  then reads operational until you post an incident that names it, and the
  history bars are hidden.
- **Incidents are yours to post.** Nothing is ever posted automatically. A
  failing check emails you, and the page gets an incident only when you
  reply `publish` or run `incident publish`. A recovery does not close your
  post either. The recovery email reminds you that it is still open.
- **Unknown means unknown.** A component with no fresh result is shown as
  unknown, never as operational.
- **One bar per day, in UTC.** Green is a day with no failed check, amber a
  day with slow answers, light red a day with a few failures, red a day on
  which fewer than 95% of the checks passed. Hover or tap a bar for the
  date, the percentage and the number of failures.
- **History starts on the day the monitor first ran.** Days before that, and
  days on which the monitor was off, are short grey bars that read "no
  data". They are never shown as up and never counted in the uptime figure.
  A day the monitor ran for only part of is a shorter bar marked "partial
  data". A component with no data shows no percentage at all.
- **History belongs to the check `id`.** Rename an `id` and that component
  starts a new history. Remove a check and its history is kept until it is
  90 days old, so it is still there if the check comes back under the same
  `id`.
- **No password.** The public page has none, on any address, because it has
  nothing private to show. It is a separate listener with its own routes:
  `/`, `/api/status` and `/healthz`, the logo's own path when there is a
  logo, and with subscribers on the one route that takes the subscribe
  form. The private page keeps its password rule.
- **What you write is published.** `title`, `description`, `url`, the
  public names and the text of your posts are shown as written, escaped,
  and never turned into links or markup.
- No script, nothing loaded from another host, and it may be indexed by
  search engines.

### Logo and colour

```json
"public": {
  "title": "Acme status",
  "logo": "branding/logo.svg",
  "accent": "#7c3aed"
}
```

- `logo` is the path of an image file, relative to the config file. Put it
  in the `branding` directory next to the config. With Docker it has to be
  there, because `docker-compose.yml` mounts `./branding` beside the config
  in the container. Files in `branding/` are gitignored, apart from the
  example.
- PNG, SVG, WebP or JPEG, at most 200 KB. The type is read from the content
  of the file and has to match the ending of its name.
- **Never a URL.** The page loads nothing from another host, and that
  includes your logo.
- A logo that is missing, too large, outside the config's directory or not
  the image its name says stops the start with a config error that names
  `public.logo`. You do not get a broken image on a live page.
- It is shown 28 pixels high beside the title, with the title as its
  alternative text. A PNG or SVG is also used as the favicon. Without a
  logo the page shows a dot in the accent colour.
- The file is read once at start and served from memory at a path that
  contains a hash of its content, so browsers may keep it for a long time
  and a new logo gets a new address. Restart the monitor after you replace
  the file.
- An SVG is served so that it cannot run script or load anything, even when
  someone opens its address directly.
- `accent` is a hex colour. It is used for a thin rule along the top of the
  page, and for the dot when there is no logo.
- `branding/example-logo.svg` is a placeholder for the example config.

### Posting incidents

A post has a title, the components it affects, an impact (`outage` or
`degraded`) and a list of updates. Each update has a status
(`investigating`, `identified`, `monitoring` or `resolved`), your text and a
time. Open posts are at the top of the page. Resolved ones stay under "Past
incidents" for 14 days. Updates are never edited. The newest one can be
taken back with `undo`.

**By reply.** Answer the alert email of an incident whose check has a
`public` block:

| Reply | Effect |
|---|---|
| `publish` | Posts the incident, with the sentence "We are investigating an issue with API." |
| `publish <text>` | Posts it with your text |
| `update <text>` | Adds an update with the status `identified` |
| `update monitoring <text>` | Adds an update with the status `monitoring`. `update investigating <text>` works the same way |
| `resolve` or `resolve <text>` | Adds the last update and closes the post. Without text it says "This incident is resolved." |
| `undo` | Takes back the newest update of the post, or the whole post when it has only one. Undoing a `resolve` opens the post again |

The text is the rest of that one line, at most 500 characters. Nothing from
later lines or from the quoted email is posted. Keep it on one line: a mail
program that wraps long lines cuts the text at the wrap. The answer in the
thread quotes exactly what was posted, so you see it at once. A slow
incident is posted as `degraded` and a down one as `outage`.

Every publishing reply is answered. If nothing was posted, the answer says
why (the check has no `public` block, there is no open post to update, the
incident already has an open post). The one exception is a reply that fails
the sender check below. That one is ignored without an answer, and the
reason is in the log (`reply_ignored`).

**From the command line**, for agents, and for incidents the monitor did not
see:

```text
node --env-file-if-exists=.env src/cli.ts incident publish --check <id> [--check <id>] [--impact outage|degraded] [--title <text>] [--text <text>]
node --env-file-if-exists=.env src/cli.ts incident update <post id> [--status investigating|identified|monitoring] --text <text>
node --env-file-if-exists=.env src/cli.ts incident resolve <post id> [--text <text>]
node --env-file-if-exists=.env src/cli.ts incident undo <post id>
node --env-file-if-exists=.env src/cli.ts incident list [--json] [--all]
```

The commands read the config, so they need `.env` the same way the monitor
does when the config has a `${env:NAME}` in it.

`publish`, `update` and `resolve` print the post as JSON (its `id` is what
`update`, `resolve` and `undo` take) and exit 0. When nothing was posted they exit 1
and the JSON has `ok: false`, an `error` code and a `message`. `--impact` can
be left out when the check has an open monitor incident: the post then takes
its impact from it and is linked to it, so `update` and `resolve` by reply
work on it too. These commands need no Molted key and send nothing. They
write to the same database the running monitor reads, so a post shows on the
page within a few seconds, with no restart. With Docker, run them in the
running container: `docker compose exec pinger node src/cli.ts incident list`.

### Email subscribers

Off by default, and not yet proven against production Molted (see "Limits"
below). Switch it on in the `public` section:

```json
"public": {
  "title": "Acme status",
  "pageUrl": "https://status.example.com/",
  "subscribers": { "enabled": true }
}
```

Then run `setup` again (it is safe to re-run) and restart the monitor.
`setup` creates four things in your Molted workspace: a list with double
opt-in, a confirmation email template, a journey that sends it when someone
subscribes, and the journey's activation. `doctor` checks all four and shows
how many people have confirmed and how many have not yet.

What happens then:

- **The page gets a subscribe box.** A visitor enters an address and is
  told "Check your inbox. The link is valid for two days." They get that
  answer whatever the state of the address, so the box never tells anyone
  whether an address is subscribed.
- **Nobody is subscribed until they confirm.** Molted emails a link. It
  opens a page with one button, and only pressing the button subscribes.
- **Each update you publish is emailed** to the confirmed subscribers, one
  email each, with the update text exactly as you published it, the
  affected components, a link to `public.pageUrl` and an unsubscribe link.
  Without `pageUrl` the email has no link to the page.
- **Two minutes of hold.** Notices leave `holdSeconds` (default 120) after
  you publish. The confirmation of every `publish`, `update` and `resolve`
  says when, and to how many people. Reply `undo` or run `incident undo`
  before then and nobody is emailed. After that `undo` still removes the
  update from the page and tells you plainly that the emails are out. Raise
  `holdSeconds` if you publish by reply and want more time: replies are read
  once a minute.
- **History is never emailed.** Only an update published while subscribers
  are on is sent. Posts from before, or from a time subscribers were off,
  never are.

What you have to know:

- **The confirm page and the unsubscribe page are Molted's own.** They do
  not carry your page's name or colours and do not link back to it.
- **Unsubscribing from a notice stops all mail from your Molted workspace to
  that address**, not only status notices, and only a person can undo it in
  the Molted app. If you send other mail from the same workspace, consider a
  workspace of its own for the status page.
- **Subscriber mail shares your workspace's send limits with your own
  alerts.** Molted's Free plan allows 100 emails a day and 40 an hour, and a
  new Free workspace starts at 20 a day in its first week and 50 in its
  second. The pinger keeps subscriber mail inside budgets of its own so that
  alerts always have room: by default 10 confirmation emails and 50 notices
  a day (5 and 20 an hour).
- **That is enough for a few dozen subscribers.** With 300 subscribers one
  update takes six days to reach everyone at 50 a day. The page and `doctor`
  say how many notices are waiting and why. A list of a few hundred needs a
  paid Molted plan and higher `noticesPerHour` and `noticesPerDay`. Keep
  the sum of both daily budgets and `limits.maxEmailsPerDay` under what
  your plan allows in a day.
- **In the first two weeks of a Free workspace, lower `noticesPerDay`** (to
  5, then 25). Otherwise your own notices can use up the day and a later
  alert waits until midnight UTC.
- **The form is limited** per address (one try a day), per visitor (5 an
  hour) and by the confirmation budget. A visitor turned away by a limit
  still sees "Check your inbox" and gets no email.
- **Behind the Cloudflare Tunnel, set `PINGER_TRUST_PROXY=1`** in `.env`.
  The pinger then tells visitors apart by the address Cloudflare reports.
  Without it every visitor looks like the tunnel and they share 5 tries an
  hour. Do not set it when the public port can be reached directly: the
  header could then be made up and the per visitor limit would stop nothing.
- Subscriber addresses live in Molted. The pinger keeps one only while a
  notice to it is waiting, and never shows or logs it.

| Field under `public.subscribers` | Default | |
|---|---|---|
| `enabled` | `false` | |
| `listName` | the title plus " updates" | The name of the Molted list |
| `holdSeconds` | 120 | 0 to 3600 |
| `noticesPerHour`, `noticesPerDay` | 20, 50 | Notices the pinger sends per UTC hour and day |
| `confirmationsPerHour`, `confirmationsPerDay` | 5, 10 | Uses of the subscribe box that may reach Molted |

## Commands

```text
node src/cli.ts setup --email <address> [--name <your name>] [--wait]
                                                   get a Molted key and make sending work, safe to re-run
node src/cli.ts doctor                             read-only health report as JSON
node src/cli.ts check [--json]                     run every check once, send nothing
node src/cli.ts test-alert [--json]                send one test email
node src/cli.ts incident publish|update|resolve|undo|list
                                                   post to the public status page, see "Posting incidents"
npm start                                          run the monitor, and the public page if the config has one
```

Run them as `node --env-file-if-exists=.env src/cli.ts <command>` when you
keep values in `.env`. `npm start` does that by itself. With subscribers
switched on, `setup` also creates the subscriber list in Molted and `doctor`
checks it.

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

An alert for a check that is on your public status page also lists
`publish`, `update <text>`, `resolve` and `undo`.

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
| `publish` | Post this incident to the public status page, with the sentence "We are investigating an issue with" and the component's name |
| `publish <text>` | Post it with your text |
| `update <text>` | Add an update to the post, with the status `identified` |
| `update monitoring <text>` | Add an update with the status `monitoring`. `update investigating <text>` works the same way |
| `resolve` or `resolve <text>` | Add the last update and close the post |
| `undo` | Take back the newest update, or the whole post when it has only one |

The last six work only for a check with a `public` block, and only when
your mail passes DMARC. "Posting incidents" and "Security notes" have the
details. With subscribers on, each of them is also emailed to your
subscribers after the hold.

Replies are read once a minute. A command gets a short confirmation in the
thread. Anything else in a reply is ignored.

## Security notes

- **The status page binds to 127.0.0.1.** Any other address needs
  `PINGER_PASSWORD`, or the process refuses to start. With a password, every
  route except `/healthz` asks for HTTP Basic auth. Any username works.
- **Use HTTPS in front of it if you expose it.** Basic auth over plain HTTP
  sends the password in the clear. The pinger does not do TLS itself.
- **Reply text is data.** A reply is compared against a short list of fixed
  commands. Nothing in an email ever reaches a shell, a URL or the config.
  The text after `publish`, `update` or `resolve` is stored and shown on the
  public page as plain text, escaped. It is never read as a command, a link
  or markup.
- **Who can send commands.** A reply counts only if it is in the incident's
  own thread, comes from `alertTo`, and Molted put no warning flag on it.
  Molted links a message into a thread by the alert's own Message-ID or with
  a DMARC pass for the sender, so a reply with a forged From lands elsewhere
  and is never read. The worst a forged `ack` or `mute` could do is silence
  alerts, which is why `mute` is capped at 30 days and the page shows mutes.
- **Who can publish.** A forged `publish` would deface a page anyone can
  read, so those three commands need more. On top of the rule above, Molted
  has to report that your mail provider's DMARC check for the message came
  out as `pass`. A missing result is a refusal, not a maybe. If your replies
  are refused for this, your address's domain does not pass DMARC at Molted:
  post from the command line instead.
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

Optional, Docker only. A tunnel makes a page reachable from the internet
without opening a port. One tunnel can carry both pages, each on its own
hostname.

1. In the Cloudflare Zero Trust dashboard, open Networks, then Tunnels, and
   create a Cloudflared tunnel. It gives you a token.
2. Add a public hostname to it. Which page it shows depends on the service
   you give it.

   | Service | Page |
   |---|---|
   | `http://pinger:8378` | The public status page, for example on `status.example.com`. No password |
   | `http://pinger:8377` | The private page, behind `PINGER_PASSWORD` |

3. Put the token in `.env` as `TUNNEL_TOKEN=...`.
4. Run `docker compose --profile tunnel up -d`.

**A hostname you call public points at 8378, never at 8377.** After it is
up, open the hostname from outside. You should see your status page and no
password prompt. A password prompt means the hostname points at the private
port.

**For the private page, `PINGER_PASSWORD` is the only gate.** Put
[Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/)
in front of that hostname if you want a second one.

With email subscribers on, also put `PINGER_TRUST_PROXY=1` in `.env` (see
"Email subscribers"). Set it only when port 8378 cannot be reached any
other way than through the tunnel.

Steps 1 and 2 happen in your Cloudflare account. Your agent can do them only
if you gave it access to that account. Otherwise they are yours. The tunnel
needs no host port, and plain `docker compose up -d` stays as it was.
`doctor` does not check the tunnel. Open the hostname to see that it works.

## Limits

What is proven and what is not, as of the date in `STATUS.md`.

- **The public page, publishing and subscribers are tested against a local
  fake of Molted only.** No incident has been published by a real reply, no
  real confirmation email was sent and no notice was delivered. A live run
  against production Molted is the next step and will be recorded in
  `STATUS.md`. Until then, treat subscribers as untested with real mail.
- **The monitor and its alerts are verified against production**, with the
  details in `STATUS.md`.
- **The confirm page and the unsubscribe page are Molted's own.** They do
  not carry your page's name, logo or colours and do not link back to it.
- **Unsubscribing from a notice stops all mail from your Molted workspace to
  that address**, not only status notices.
- **Publishing by reply needs your mail to pass DMARC.** If it does not, the
  command line is the way to post.
- **One location, one process.** The states, the history and the uptime
  figures are what this one monitor saw from where it runs. If it is off,
  those days are "no data".
- **A new Free Molted workspace is small.** 20 emails a day in its first
  week, 50 in its second, then 100 a day and 40 an hour, shared by your
  alerts, confirmation emails and notices. Enough for a few dozen
  subscribers.
- **Not run in Docker end to end.** The compose file is validated and the
  image was built once. The tunnel container was never started by this
  project.

## What this is not

- **Not a hosted service.** It runs where you run it. If that machine is
  down, nothing alerts you. Run it somewhere other than the thing it watches.
- **Not an uptime SLA tool.** One location, one process. Single results are
  kept for a week and a daily summary for 90 days. The uptime figures on
  the pages are what this one monitor saw, nothing more.
- **Not a full status page product.** No scheduled maintenance, no
  per-component subscriptions, no RSS or webhooks, no themes beyond a logo
  and one colour, one page per install.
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
node test/preview-public.ts > /tmp/pinger-public.html   # the public page with sample history and posts, to open in a browser
node test/preview-public.ts --logo --subscribe > /tmp/pinger-public.html   # the same with the example logo and the subscribe box
```

How to contribute is in `CONTRIBUTING.md`. Rules for contributors and agents are in `CLAUDE.md`. The design is in
`docs/design.md`, and what is known about Molted's API is in
`docs/molted-api-notes.md`.

## License

MIT
