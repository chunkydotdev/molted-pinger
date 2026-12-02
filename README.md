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

![The public status page with a logo and its own accent colour, an open incident, 90 days of history per component and the subscribe box](docs/public-status-page.png)

The page above is the public one, with sample data, a sample logo and a
teal accent and glow set in the config. The private page, for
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
  daily history, your logo, colours and fonts, and the incidents you post.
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
cp .env.example .env                               # optional here. Your name, an existing Molted key, endpoint tokens
node --env-file-if-exists=.env src/cli.ts setup --email you@your-address.example
# open the email from Molted, set a password, then run the same command again
cp pinger.config.example.json pinger.config.json   # edit alertTo and the checks
node --env-file-if-exists=.env src/cli.ts check    # run every check once
npm start                                          # status page on http://127.0.0.1:8377
```

The addresses in these examples end in `.example` so that nobody copies a
real one. Use your own. `setup`, `doctor` and `check` warn when the alert
address is on a domain that cannot receive mail.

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
| `alertTo` | required | Where alerts go. Only replies from this address are obeyed. An address on a domain reserved for examples and tests (`example.com`, `.example`, `.test` and the like) is accepted with a warning, because nobody reads mail there |
| `mailbox` | the default mailbox of the Molted workspace | The address alerts are sent from, and where replies are read. See "Send from your own domain" |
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
| `public.pageUrl` | none | The address of the status page itself, `http` or `https`. Email notices link to it. With subscribers on and no `pageUrl`, `check` and `doctor` warn that the notices carry no link. Leave it out until the hostname exists |
| `public.logo` | none | A local image file, relative to the config file. PNG, SVG, WebP or JPEG, at most 200 KB. Never a URL. See "Make it yours" |
| `public.accent` | none | A hex colour such as `#7c3aed`, used for a thin rule along the top and for the dot beside the title when there is no logo |
| `public.theme` | none | Colours and fonts: `background`, `text`, `muted`, `card`, `border`, `glow`, `font`, `fontFile`, `headingFontFile`. See "Make it yours" |
| `public.customCss` | none | A local `.css` file of at most 100 KB, added after the built-in styles. Never a URL. See "Make it yours" |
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
| `MOLTED_USER_NAME` | part of the address before the `@` | Your full name, for the Molted account `setup` signs up. `--name` wins over it. Read only by the run that signs up. Alerts are sent as `molted-pinger` either way |
| `MOLTED_BASE_URL` | `https://mailbox.molted.email` | Only for testing against a stand-in for Molted, such as the fake server in this repository. Leave it unset for a real install. While it is set, `setup` and `doctor` say so in a step named `molted_base_url` |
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
   `http://pinger:8378`. With plain Node and a `cloudflared` of your own on
   the same machine, it is `http://127.0.0.1:8378` (see "Expose it with a
   Cloudflare Tunnel").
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
  still waiting to be sent. The JSON has the same as `notices`, which is
  `null` when none waits and otherwise a count and one fixed word, for
  example `{ "waiting": 212, "reason": "daily_limit" }`. An update that is
  still inside its two minutes of hold is not shown as waiting.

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
- where the logo, the font files and the stylesheet live on your disk.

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
- **History comes from the checks, never from your posts.** An outage you
  post for something the monitor did not see fail leaves that day's bar
  green and its uptime at 100%.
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
  `/`, `/api/status` and `/healthz`, one path each for your logo and your
  font files when there are any, and with subscribers on the one route that
  takes the subscribe form. The private page keeps its password rule.
- **What you write is published.** `title`, `description`, `url`, the
  public names and the text of your posts are shown as written, escaped,
  and never turned into links or markup.
- No script, nothing loaded from another host, and it may be indexed by
  search engines.

### Make it yours

The page can carry your logo, your colours and your fonts, and beyond that
your own stylesheet. All of it is in `pinger.config.json`, is checked when
the monitor starts, and stops the start with an error that names the field
when something is wrong. With none of it set, the page looks as it does out
of the box.

```json
"public": {
  "title": "Acme status",
  "logo": "branding/logo.svg",
  "accent": "#0d9488",
  "theme": {
    "background": "#ffffff",
    "text": "#0f172a",
    "muted": "#475569",
    "card": "#ffffff",
    "border": "#e2e8f0",
    "glow": false,
    "font": "system",
    "fontFile": "branding/text.woff2",
    "headingFontFile": "branding/heading.woff2"
  },
  "customCss": "branding/status.css"
}
```

**Files.** The logo, the fonts and the stylesheet are files on your disk,
named by a path relative to the config file. Put them in the `branding`
directory next to the config. With Docker they have to be there, because
`docker-compose.yml` mounts `./branding` beside the config in the
container. Files in `branding/` are gitignored, apart from the examples.
A file has to be inside the config's directory, and **it is never a URL**.
The page loads nothing from another host, and that includes your logo and
your fonts. Each file is read once at start and served from memory at a
path that contains a hash of its content, so restart the monitor after you
replace one.

**Logo.** `public.logo`, a PNG, SVG, WebP or JPEG of at most 200 KB. The
type is read from the content of the file and has to match the ending of
its name. It is shown 28 pixels high beside the title, with the title as
its alternative text. A PNG or SVG is also used as the favicon. Without a
logo the page shows a dot in the accent colour. An SVG is served so that it
cannot run script or load anything, even when someone opens its address
directly.

**Colours.** Every colour is a hex value, `#rgb`, `#rrggbb` or `#rrggbbaa`.
Nothing else is taken, no colour names and no functions.

| Field | What it colours | Out of the box |
|---|---|---|
| `public.accent` | A thin rule along the top, and the dot beside the title when there is no logo. `#rgb` or `#rrggbb` | none |
| `public.theme.background` | The page. It cannot be see-through | `#ffffff` |
| `public.theme.text` | Text | `#0a0a0a` |
| `public.theme.muted` | Secondary text, such as times and labels | `#737373` |
| `public.theme.card` | The boxes that components and incidents sit in | the background |
| `public.theme.border` | The lines around and inside those boxes | `#e5e5e5` |
| `public.theme.glow` | The soft light behind the headline. A colour, or `false` for none | a lilac |

**Fonts.** `public.theme.font` is one of four named stacks.

| `font` | Text and headline |
|---|---|
| `default` | A sans-serif for text and a serif for the headline, from the fonts the visitor's system has |
| `system` | The system's own interface font for both |
| `serif` | A serif for both |
| `mono` | A monospace for both |

For a face of your own, name a font file. `public.theme.fontFile` is used
for the text and the headline. `public.theme.headingFontFile` is used for
the headline alone. Both are WOFF2 files of at most 300 KB each, which is
room for one weight of a text face. The named stack stays behind the file
as the fallback and shows until the file has loaded. Times, labels and
figures keep their monospace.

**What cannot be themed, and why.** The colours of the states are fixed.
Green is operational, amber is degraded, red is an outage and grey is a day
without data, on every page that runs this tool, so a visitor does not have
to learn your page. The theme also has to leave them visible. If your
background or your cards put text below a contrast of 4.5 to 1, or the
green, amber or red below 3 to 1, the monitor does not start, and the error
names the two colours and the ratio.

```text
Config error. public.theme puts the colour for outage #c8321f on the background #1f2937 at a contrast of 2.75 to 1, and a state needs at least 3 to 1 to be seen. The state colours are fixed, so choose a lighter or a darker colour behind them
```

In practice a background from white down to about `#eaeaea` works, and a
dark one up to about `#212121`. The greys in between hide a state. The
check looks at the named settings only. The glow and whatever your
stylesheet does are not part of it.

#### Your own stylesheet

`public.customCss` names a `.css` file of at most 100 KB. Its rules are
added to the page after the built-in ones and after the theme, so a rule of
yours wins. This is how you get a gradient, another layout for the header,
or a coloured edge on a component that is down.

![The top of a status page with a gradient behind the headline and a coloured edge on a degraded component](docs/public-status-page-styled.png)

The picture above is this config and this stylesheet, which is
`branding/example.css` in the repository.

```json
"theme": { "glow": false, "font": "system" },
"customCss": "branding/example.css"
```

```css
/* A gradient behind the headline, in place of the built-in glow.
   "display: block" brings the layer back when the config says "glow": false. */
.hero::before {
  display: block;
  inset: 0;
  filter: none;
  border-radius: 16px;
  background: linear-gradient(120deg, #ccfbf1 0%, #e0f2fe 55%, #ede9fe 100%);
}
.hero { margin-top: 20px; padding-left: 28px; padding-right: 28px; }

/* A coloured edge on a component that is not operational. */
.component[data-state="outage"] { border-left: 4px solid #c8321f; }
.component[data-state="degraded"] { border-left: 4px solid #b7791f; }
```

Rules for the file.

- **It cannot load anything from another host.** The page is sent with a
  policy that allows its own styles, and images and fonts from the page's
  own address, and nothing else. A line such as
  `background: url(https://example.com/x.png)`, an `@font-face` with a
  remote `src` or an `@import` simply does nothing. For a font, use
  `fontFile`. This was checked once in a real browser (`STATUS.md`).
- **It cannot contain `</style`**, in any spelling and not even inside a
  comment, and it cannot contain tags or HTML comments. A file that does is
  refused at start.
- It has to be UTF-8 text.
- It changes the public page only. The private page never changes.
- The contrast check does not look at it. If you change a background here,
  the states and the text staying readable is yours to check.

#### Hooks for your stylesheet

These names are the surface your stylesheet may rely on. They stay as they
are from one version to the next, and a change to one of them is announced
as a breaking change.

| Selector | What it is |
|---|---|
| `body` | The page. `data-state` is the overall state: `operational`, `degraded`, `partial_outage`, `major_outage` or `unknown`. `class="accented"` when `public.accent` is set |
| `main` | The wrapper, one centred column |
| `nav.top` | The header, with `.brand` (the logo or the dot, and the title) and `a.oss` (the link to your product) |
| `.brand .logo`, `.brand .dot` | Your logo, or the dot when there is none |
| `.hero` | The headline area. `.hero::before` is the layer behind it that holds the glow |
| `.hero h1` | The headline, the overall state in words |
| `.hero .eyebrow`, `.hero .sub` | The time line above the headline, and your description under it |
| `h2` | The heading of each section: "Current incidents", each group of components, "Past incidents", "Subscribe" |
| `.card` | Any box |
| `.card.component` | One component. `data-state` is `operational`, `degraded`, `outage` or `unknown` |
| `.component .name`, `.component .state` | Its name, and its state in words with a dot before it |
| `.days`, `.days li` | The 90 daily bars. Each `li` has one class of `operational`, `degraded`, `minor_outage`, `major_outage` or `no_data`, and `partial` on a day with partial data |
| `.component .figure` | The uptime line under the bars |
| `.card.post` | One incident. `data-state` is `open` or `resolved`, `data-impact` is `outage` or `degraded` |
| `.post .title`, `.post .affects` | Its title, and the line that names the components |
| `.post .update` | One update. `data-status` is `investigating`, `identified`, `monitoring` or `resolved` |
| `.card.subscribe` | The subscribe box, with its `form`, `input[type=email]` and `button` |
| `footer` | The footer |
| `--bg`, `--fg`, `--dim`, `--line`, `--accent` | The page's colours as custom properties, which the theme sets |
| `--ok`, `--slow`, `--down` | The state colours. Read them if you like. Changing them is on you |

Anything that is not in this table can change without notice. That
includes the other class names, the order and nesting of elements inside a
box, and the built-in rules themselves.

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
incident already has an open post). A reply that fails the sender check
below is different. The first one of an incident gets one private answer in
the alert thread, which says that it could not be verified, that nothing
was posted, and which `incident` command does the same. Later ones of that
incident are ignored without an answer. The reason is in the log each time
(`reply_ignored`).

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

If the page has no hostname yet, leave `pageUrl` out and add it later.
`check` and `doctor` then warn that the notices carry no link to the page.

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
  says when, and how many addresses had confirmed at the last check and
  how long ago that was. That count is a reading, not a promise. The list
  is read again when the notices leave, so someone who confirmed in
  between still gets one. While an update is inside its hold, `doctor`
  says so in its `notices` step, with a count it reads at that moment.
  Reply `undo` or run `incident undo` before then and nobody is emailed. After that `undo` still removes the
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
- **The last sends of every hour, day and month are kept for your own
  alerts.** Before it sends notices or asks for a confirmation email, the
  pinger reads from Molted what the workspace may still send, and stops
  while fewer than 5 would be left for the hour, 10 for the day or 20 for
  the month. So in the first week of a Free workspace, at 20 a day, ten go
  to subscribers and ten stay free. When Molted cannot say what is left,
  no subscriber mail goes out until it can, and the page and `doctor` say
  so in words of their own. Alerts are never held back by this.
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
| `mailbox` | see "Send from your own domain" | The address confirmation emails and notices are sent from |
| `senderName` | the page title | The sender name of that mailbox, when `setup` created it |
| `holdSeconds` | 120 | 0 to 3600 |
| `noticesPerHour`, `noticesPerDay` | 20, 50 | Notices the pinger sends per UTC hour and day |
| `confirmationsPerHour`, `confirmationsPerDay` | 5, 10 | Uses of the subscribe box that may reach Molted |
| `alertReserveHour`, `alertReserveDay`, `alertReserveMonth` | 5, 10, 20 | Sends that stay free for your alerts, of what Molted says is left |

## Send from your own domain

By default every email leaves from Molted's shared domain. Your alerts come
from the mailbox of your workspace, and on a workspace the pinger signed up
`setup` makes a second mailbox for subscriber mail, named after the page
(`acme-status@agent.molted.email`, sender name "Acme status"). To send from
your own domain instead, the domain is added in Molted, you add its DNS
records, and two config fields name the addresses.

**What your Molted plan has to allow.** A custom domain needs a paid plan.

| Plan | Mailboxes | Custom domains |
|---|---|---|
| Free | 3 | none |
| Solo, $19 a month | 10 | 3 |
| Team, $79 a month | 50 | 10 |

A paid plan starts with a 3 day trial that allows 3 mailboxes and 1 custom
domain. The plan is yours to choose, in the Molted app under Settings, Plan.

**Use a subdomain that carries no other mail**, such as
`updates.example.com`. Molted's records for a domain include a record for
incoming mail on the domain itself, and that record replaces whatever
receives mail there today. On `example.com` that would be your own
mailboxes. On a subdomain nothing else is touched. Incoming mail matters
for the alerts: `ack`, `mute`, `publish` and the other reply commands work
only when your reply reaches Molted, so the alert mailbox needs that record
in place.

**The mail domain and the name of the status page are different names.**
When the page is reached through a tunnel or any other CNAME, say
`status.example.com`, that name cannot also carry mail records, because a
name with a CNAME can hold no other record. So the page lives at
`status.example.com` and mail comes from `updates.example.com`.

**Add and verify the domain in Molted.** The pinger has no command for this.
In the Molted app it is under Settings, Domains. With the Molted CLI it is
`molted domains add updates.example.com`, then `molted domains verify <id>`
once the records are in. Molted shows the DNS records. Adding them at your
DNS provider is yours to do. Wait until Molted shows the domain as verified.

**Then name the two addresses and run setup.**

```json
{
  "alertTo": "you@your-real-address.example",
  "mailbox": "alerts@updates.example.com",
  "public": {
    "title": "Acme status",
    "pageUrl": "https://status.example.com/",
    "subscribers": {
      "enabled": true,
      "mailbox": "status@updates.example.com",
      "senderName": "Acme status"
    }
  },
  "checks": [
    { "id": "website", "name": "Website", "url": "https://example.com/", "public": { "name": "Website" } }
  ]
}
```

| Field | Default | Meaning |
|---|---|---|
| `mailbox` | the default mailbox of the Molted workspace | The address your alerts are sent from. Replies to it are where the reply commands are read. It is private and never on the public page |
| `public.subscribers.mailbox` | on a workspace the pinger signed up, a mailbox `setup` makes from the page title. On a workspace you brought with `MOLTED_API_KEY`, the alert mailbox | The address confirmation emails and notices are sent from |
| `public.subscribers.senderName` | `public.title` | The sender name of that mailbox, when `setup` created it |

```bash
node --env-file-if-exists=.env src/cli.ts setup --email you@example.com
```

`setup` creates a mailbox the config names when it does not exist yet, sends
one test alert from a newly named alert mailbox, and points the
confirmation email at the subscriber mailbox. Restart the monitor
afterwards, because it reads the config when it starts. `doctor` then shows
both senders, each with its address, its sender name and whether it can
send.

```json
{
  "id": "alert_sender",
  "status": "done",
  "owner": "agent",
  "why": "Your alerts are sent from alerts@updates.example.com as \"molted-pinger\". The mailbox is active and its domain updates.example.com is verified."
}
```

What `setup` does when something is in the way:

- **The domain is not added, or not verified yet.** `setup` creates nothing,
  exits 2 and says which domain waits on you. It never sends from another
  mailbox instead. While the config names a mailbox that cannot send,
  alerts wait in the outbox and notices wait in their queue. So verify the
  domain first and set the fields after.
- **The plan allows no more mailboxes.** `setup` passes on what Molted said
  and exits 2. Change the plan, or name a mailbox that already exists.
- **Molted refuses the sender name.** On its shared domain Molted screens
  sender names for words that read as a role, a brand or an official sender
  (`support`, `billing`, `admin`, `team` and others), and for anything
  shaped like an address or a domain. `setup` says so and exits 1. Set
  another name with `public.subscribers.senderName`, or send from your own
  domain, where names are not screened.

Three more things to know.

- **Switching later works.** Incidents that are open keep their thread in
  the old mailbox, and replies there are still read until they close. New
  incidents start in the new mailbox. Notices that were already queued
  leave from the new subscriber mailbox, each once.
- **A workspace you brought is never rearranged.** With `MOLTED_API_KEY` the
  pinger creates only a mailbox the config names. It never renames a
  mailbox it did not create and never changes the default of the workspace.
  Without the two fields, alerts and subscriber mail share the default
  mailbox, and `doctor` says so in a warning.
- **Do not put a status page in a workspace that sends your product's other
  mail.** When a subscriber unsubscribes from a notice, Molted stops all
  mail from that workspace to that address, your product's included. Give
  the status page a workspace of its own.

A config with both fields is in `pinger.config.own-domain.example.json`.
None of this has been run against production Molted yet (see `STATUS.md`).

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
and 1 on an error. `"ready"` in their JSON is `true` exactly when the exit
code is 0. A step with the status `warning` changes neither. It says that
something works and is probably not what you want. There are three. An
alert address on a domain that cannot receive mail, subscribers without
`public.pageUrl`, and `MOLTED_BASE_URL` pointing the run at a stand-in for
Molted. `check` prints the first two as well, as `warnings` in its JSON
and on stderr.
`doctor` says "The monitor is not running" and exits 1 while it is not. `setup` reports a config file that does not load as a `config`
step and exits 1. A config file that does not exist yet is fine on the
first run.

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
your mail passes DMARC. When it does not, you get one answer per incident
that says nothing was posted. "Posting incidents" and "Security notes" have the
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
  post from the command line instead. The pinger tells you so once per
  incident, in the alert thread: the reply could not be verified, nothing
  was posted, and which `incident` command does the same. It never repeats
  what the refused reply said, never answers anyone but `alertTo`, and
  stays silent for every later refused reply of that incident.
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

   `pinger` is the name of the container on the compose network, so these
   two work for the `cloudflared` container of this compose file and
   nowhere else. If you run plain Node and a `cloudflared` of your own on
   the same machine, the services are `http://127.0.0.1:8378` and
   `http://127.0.0.1:8377`, and steps 3 and 4 do not apply. Set
   `PINGER_PASSWORD` before you point a hostname at 8377. On `127.0.0.1`
   the private page has no password until you set one.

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
  pinger tells you once per incident and the command line is the way to
  post.
- **One location, one process.** The states, the history and the uptime
  figures are what this one monitor saw from where it runs. If it is off,
  those days are "no data".
- **A new Free Molted workspace is small.** 20 emails a day in its first
  week, 50 in its second, then 100 a day and 40 an hour, shared by your
  alerts, confirmation emails and notices. The pinger keeps the last 5 of
  an hour, 10 of a day and 20 of a month free for your alerts, so in the
  first week ten a day go to subscribers. Enough for a few dozen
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
  per-component subscriptions, no RSS or webhooks, one page per install.
  The confirm and unsubscribe pages cannot be themed, because they are
  Molted's.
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
node test/preview-public.ts --theme --subscribe > /tmp/pinger-public.html   # with the example logo, a teal accent and glow, and the subscribe box
node test/preview-public.ts --css > /tmp/pinger-public.html                 # with branding/example.css, the gradient
node test/preview-public.ts --dark > /tmp/pinger-public.html                # a dark theme
```

How to contribute is in `CONTRIBUTING.md`. Rules for contributors and agents are in `CLAUDE.md`. The design is in
`docs/design.md`, and what is known about Molted's API is in
`docs/molted-api-notes.md`.

## License

MIT
