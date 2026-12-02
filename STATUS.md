# Status

Last updated: 2026-12-02

## Where it stands

- **The public status page, verified against production Molted
  (2026-12-01).** One live run on a real Free workspace, with a person
  doing the human steps from Gmail:
  - `setup` created the list, the confirmation template and the journey,
    and activated it. `doctor` was green, and its budget step read real
    numbers (40 an hour, 20 a day for a workspace in its first week).
  - A subscription through the page's own form reached Molted. The
    confirmation email arrived in the inbox, and pressing Confirm on
    Molted's page made the address active.
  - A forced outage alerted the owner and published nothing by itself.
  - `publish <text>` by reply from Gmail passed the stricter sender check
    and posted. The answer in the thread said when the notice would leave
    and to how many addresses. The notice left after the two minute hold
    and arrived in the inbox.
  - `update monitoring <text>` posted and its notice arrived. `undo`, sent
    after the hold, removed the update from the page and reported that its
    notice had already gone.
  - The recovery did not close the post. `resolve <text>` in the thread of
    the recovered incident closed it, the page read "All systems
    operational", and the third notice arrived.
  - Three notices and one confirmation, all in the Gmail inbox, none in
    spam.
- **Still not verified against production:** `undo` inside the hold (a
  notice cancelled before it leaves), the unsubscribe link of a notice,
  a refused publishing reply and its one private answer, the `incident`
  commands against a running production install, a logo, fonts or a
  stylesheet on a hosted page, a real hostname or tunnel with
  `PINGER_TRUST_PROXY`, the Docker forms, more than one subscriber, and a
  monitor left running across midnight or for days. Where a paragraph
  below says "not verified against production" about something in the
  list above this one, the list above is the newer statement.
- **Repo:** public since 2026-11-28, `chunkydotdev/molted-pinger`.
- **Built:** v1 as in `docs/design.md`. Config, checker, state machine,
  SQLite store, Molted client, outbox notifier, reply commands, `setup`,
  `doctor`, `run`, `check`, `test-alert`, status page, Dockerfile, compose
  file with an optional Cloudflare Tunnel profile, CI workflow.
- **Tested:** 617 tests with `node:test` (99 when v1 was built), all against the in-repo fake Molted
  server and local HTTP servers. No test touches the network. The Docker
  image was built once locally and its `--help`, `check`, bind refusal and
  SQLite access as the `node` user were run by hand.
- **Deployed:** nowhere. No real user runs it.
- **Public status page, first slice (2026-12-01, #14):** built. A `public`
  config section, a public model built from an allowlist, a public listener
  on its own port (`PINGER_PUBLIC_PORT`, default 8378), the page and its
  JSON. Tested against local servers only. The
  leak guard (`test/public-leak.test.ts`) was seen to fail twice, and
  `docs/design.md` says what it does not cover.
- **Publishing incidents (2026-12-01, #15):** built. Stored posts with
  updates, the reply commands `publish`, `update <text>` and `resolve` with
  a stricter sender check (Molted must report a DMARC `pass`), the
  `incident publish | update | resolve | list` commands, posts on the public
  page and in its JSON, component state from open posts, and the recovery
  email's reminder that a post is still open. Nothing is posted or resolved
  automatically. **Tested against the in-repo fake Molted and local servers
  only. Not verified against production**: no real reply has ever published
  anything, and whether a real mail provider's reply arrives with a DMARC
  `pass` for a publishing command is an assumption
  (`docs/molted-api-notes.md`, 10 and 11). The `incident` commands were not
  run in Docker. The stricter sender
  check and the leak guard were each broken on purpose and seen to fail
  (`docs/design.md`, "Publishing incidents" and "The leak guard").
- **Daily rollups and 90 days of history (2026-12-01, #17):** built. One row
  per check and UTC day in a new `daily_rollups` table, written at start and
  when a day closes, kept 90 days. Raw results stay 7 days and are pruned
  only after their day is rolled up. The public page shows 90 daily bars and
  an uptime figure per component, the public JSON carries the same days,
  and the private page has 30 and 90 day figures. A day without results is
  "no data", never up. An existing database gets the table on the next
  start and its stored week is rolled up then. 304 tests in all with
  the publishing slice merged. Both
  load-bearing rules and the new leak guard plants were broken on purpose
  and seen to fail (`docs/design.md`, "History and rollups").
- **Email subscribers (2026-12-01, #16):** built, off by default
  (`public.subscribers.enabled`). `setup` creates a double opt-in list, a
  confirmation template and an active journey in Molted and repairs them on
  a re-run. `doctor` checks all four. The public page gets a subscribe box
  that answers every address the same way. Each update published while
  subscribers are on is emailed to confirmed subscribers after a hold of
  two minutes, one idempotent send each, paced under budgets of its own and
  behind the owner's alerts. `undo` by reply and `incident undo` take back
  the newest update (the first half of #22). 371 tests in all, 67 of them
  new with this slice. Both load-bearing rules and the address leak guard were
  broken on purpose, 18 mutations in all, and each was seen to fail
  (`docs/design.md`, "Subscribers").
- **Two senders (2026-12-02, #31):** built, tested against the fake only,
  **not verified against production**. `mailbox` names the address alerts
  are sent from, and `public.subscribers.mailbox` the address subscriber
  mail is sent from, with `public.subscribers.senderName` beside it. Without
  them, alerts leave from the workspace default (the mailbox Molted marks
  as the default, no longer "the first one listed"), and on a workspace
  the pinger signed up `setup` creates one mailbox for the page, named
  after its title. `setup` creates only a mailbox the config names or that
  one, never renames a mailbox it did not create and never changes a
  workspace's default. The confirmation email's journey step names the
  subscriber mailbox. A sender that cannot be used holds its mail back and
  is never replaced by another mailbox. `doctor` shows both senders.
  `docs/design.md`, "Senders".
  - **For an install from before:** nothing changes with one mailbox. On a
    workspace the pinger signed up with subscribers on, `doctor` shows a
    warning and the next `setup` creates the page's mailbox and moves the
    confirmation email to it. On a brought workspace with several
    mailboxes and a chosen default that is not the oldest, alerts move to
    that default.
  - **Not verified:** everything here against a live workspace. No mailbox
    was created on production, no custom domain was added or verified, no
    journey step with a mailbox ran, and no reply was sent to a mailbox on
    a custom domain. The texts of Molted's refusals (the mailbox limit, a
    refused sender name) are from Molted's reference and source, not from
    a live answer.
- **Logo, docs and the agent path for the public page (2026-12-01, #18,
  the build part):** built. `public.logo` names a local image file (PNG,
  SVG, WebP or JPEG, at most 200 KB, inside the config's directory, never a
  URL). It is checked when the config is loaded, held in memory and served
  by the public listener at one path made from a hash of its bytes. A PNG
  or SVG is also the favicon. Without a logo the page and its headers are
  byte for byte what they were. The compose file mounts `./branding` beside
  the config. `AGENTS.md` has a full path "Set up a public status page"
  (P1 to P9), and `README.md` presents the page as a feature, with a
  screenshot, a config reference for everything under `public` and a
  "Limits" section. A new test loads every example config, and every whole
  config shown in `README.md` and `AGENTS.md`, through the real loader, and
  checks `.env.example` against the variables the commands and the compose
  file read. Every logo guard and the three new leak guard plants were
  broken on purpose, 22 changes in all, and each was seen to fail
  (`docs/design.md`, "Logo").
- **A theme for the public page (2026-12-01, #18):** built. `public.theme`
  takes hex colours for the background, text, secondary text, cards and
  borders, a colour or `false` for the glow, one of four named font stacks
  and WOFF2 font files of at most 300 KB. `public.customCss` names a local
  stylesheet of at most 100 KB that is appended to the page's own styles.
  The state colours are fixed, and a theme that puts text under 4.5 to 1
  or the green, amber or red of the states under 3 to 1 is a config error.
  The page's policy lets nothing in from another host, whatever a
  stylesheet asks for. The markup has documented hooks, listed in the
  README. 512 tests in all at this slice. Every guard was broken on
  purpose, 42 changes in all, and each was seen to fail (`docs/design.md`,
  "Theme").
- **Checked in a real browser for the theme, once, in headless Chrome:**
  a page whose stylesheet names an `@import`, an image and a font on
  another origin sent no request there, and a copy of the page without the
  policy did ask for the image and the font. The other origin was a second
  listener on the same machine. The example stylesheet with its gradient,
  a lightly themed page and a dark theme were each rendered and looked at.
- **Not verified for the theme:** no real font file was ever loaded. The
  fonts in the tests have a valid header and no glyphs. No themed page was
  looked at in another browser or on a phone. "No data" and the light red
  of a day with a few failures are not part of the contrast rule
  (`docs/design.md` says why). Nothing a stylesheet does is checked for
  contrast.
- **How the docs of #18 were checked:** every command and JSON shape in the
  public path of `AGENTS.md` was produced by the real commands against the
  in-repo fake Molted and a local target (`setup` in its three outcomes,
  `doctor` before and after a start, `check`, `run`, `incident` in every
  form and its refusals, the public JSON, the subscribe form). The Docker
  commands in that path were not run. `docker compose config` validates
  with dummy values, with and without the tunnel profile. The Cloudflare
  steps were not run by anyone.
- **Not verified for the logo:** it was never served from a container. It
  was looked at once in headless Chrome at 1100 pixels with the sample
  page, as an SVG. No PNG, WebP or JPEG logo was looked at in a browser,
  and no favicon in a browser tab.
- **The fresh-agent run of #18: done on 2026-12-01, against a stand-in.**
  A fresh agent that had only `README.md` and `AGENTS.md` completed the
  public status page path (the monitor, the public page, subscribers, a
  published incident and its notice) against a stand-in for Molted. It
  reported where the docs made it guess and where the tool said something
  untrue. Those findings are fixed (next point). This was not a run
  against production.
- **The findings of that run, fixed (2026-12-01):** the answer to a
  publish no longer states a stored subscriber count as a fact. It gives
  the count with its age and says the list is read again when the notices
  leave, and the reply reader asks Molted first. `doctor` shows an update
  inside its hold. An `alertTo` on a domain reserved for examples and
  tests, subscribers without `public.pageUrl` and a run with
  `MOLTED_BASE_URL` set are each a `warning` step that does not change
  `ready` or the exit code. `MOLTED_BASE_URL` is in `.env.example`, the
  usage text and the README table, kept in step by a test. `doctor` says
  a cleanly stopped monitor is stopped at once. In `AGENTS.md`, `.env` is
  created before the first `setup`, with what may be read and when, there
  is a sanctioned short run of the monitor that stops the exact process
  it started, and the path says what to do about a colour named in words,
  a hostname that does not exist yet, a tunnel beside plain Node, a test
  of the subscribe form and the private page without a password. Every
  new check was seen to fail first, and `docs/design.md` says what each
  does not cover ("Warnings" and "What a confirmation says about who gets
  it"). 580 tests in all. The commands and JSON in the changed parts of
  the docs were produced by the real commands against the in-repo fake.
  The Docker forms and the Cloudflare steps were again not run, and the
  rule that a later line in `.env` wins was checked with Node only.
- **The live run of #18 is done (2026-12-01).** See the first point of
  this section for what it covered and what it did not.
- **Three faults found while checking the docs against the tool, fixed
  (2026-12-01, #18):** `setup` used to treat a config that did not load as
  a config that was not there, skipped the subscriber step and exited 0. It
  now reports a `config` step with the error and exits 1, and a missing
  file is still fine on a first run. `setup` and `doctor` used to print
  `"ready": true` with exit code 1. `ready` is now true exactly when the
  exit code is 0, and a wrapper checks that on every `setup` and `doctor`
  call of the suite. The `do` texts named `node src/cli.ts setup`, which
  fails on a config with an env value. They now name the command with
  `--env-file-if-exists=.env` and `--email`, and so does the email that
  answers a refused publishing reply. Each had a test that was seen to fail
  first. 562 tests in all after the merge of the alert reserve.
- **Alert reserve from Molted's budget read (2026-12-01, #25):** built.
  Before a batch of notices and before a confirmation the subscribe box
  would cause, the pinger reads `GET /v1/agent/budget` (at most once a
  minute, counting its own sends in between) and stops while fewer than 5
  sends would be left for the hour, 10 for the day or 20 for the month
  (`alertReserveHour`, `alertReserveDay`, `alertReserveMonth`). Alerts are
  never held back. When the budget cannot be read, no subscriber mail goes
  out, and the page and `doctor` say that in words that differ from every
  other state. `doctor` has a `send_budget` step. Fourteen mutations were
  each seen to fail (`docs/design.md`, "The reserve for the owner's
  alerts"). **Tested against the in-repo fake only. The budget read has
  never been called against production Molted.**
- **NOT verified for subscribers. Nothing of it has run against production
  Molted.** Every test uses the in-repo fake. No list, template or journey
  was ever created in a real workspace. No confirmation email was ever
  sent, no Confirm button pressed, no notice delivered, no unsubscribe link
  clicked. Whether the journey really sends the confirmation for a list
  subscription, what the confirm page looks like, whether a notice gets the
  one click unsubscribe in Gmail, and how Molted's limits behave around the
  pinger's budgets are assumptions (`docs/molted-lists-notes.md`,
  Assumptions). The subscribe box was looked at once in headless Chrome at
  900 pixels with the sample page. The "check your inbox" page was not
  looked at in a browser. `PINGER_TRUST_PROXY` was never run behind a real
  proxy or tunnel. The live run of 2026-12-01 settled the first four of
  these for one subscriber (see the top of this section). The unsubscribe
  link and a real proxy are still open.
- **Known limits of subscribers:** the reserve is a number, not a
  forecast, and it sees sends by anything else in the workspace up to a
  minute late. Whether `alertTo` is a verified team address, whose sends
  Molted does not count toward the day or the month, is not checked, so the
  daily and monthly reserve may hold notices back for nothing. A key that
  may not read the budget gets no notices out at all. A visitor turned away by a
  limit is told to check their inbox and gets no email. An address whose
  confirmation email is lost stays pending at Molted for up to a week and
  cannot ask for a new one in that time.
- **A refused publishing reply is answered once (2026-12-01, the second
  half of #22):** built. A `publish`, `update`, `resolve` or `undo` reply
  from `alertTo` in the incident's own thread that lacks a DMARC pass gets
  one private answer per incident: not verified, nothing posted, use the
  `incident` commands. It goes to `alertTo` only, carries no word of the
  refused reply and counts toward the daily cap. A stranger, a flagged
  message and the ordinary commands get what they got before. 415 tests in
  all. Nine mutations were each seen to fail, the flood of three hundred
  forged replies among them (`docs/design.md`, "A refused publishing reply
  is answered once"). **Tested against the fake only. No real reply from a
  domain without DMARC has been through it.**
- **Not verified for the history:** no install has run across a real midnight
  or for 90 real days. Every test moves a clock by hand. The width of the 90
  bars was measured once in headless Chrome at 320, 390 and 820 pixels, on
  one machine, with the sample page. No screen reader was used on the bars.
  The upgrade of an existing database was tested against a copy of the old
  schema, not against a database from a running install.
- **Not verified for the public page:** nobody has run it behind a real
  hostname or a Cloudflare Tunnel. The compose file was validated with
  `docker compose config` and dummy values, the containers were not
  started and the image was not rebuilt. The public listener was never
  bound to a non-loopback address in a test.
- **Verified against production Molted (2026-11-28):** `setup` end to end for
  a real address. Agent sign-up, key creation, the take-over email and click,
  Free activation with the stored key, and the test alert request (accepted by
  Molted). `doctor` green apart from the daemon not running.
- **Also verified against production (2026-11-28):** a forced incident on a
  local endpoint. Down after three failed checks, the alert, seven reminders
  and the recovery all delivered to Gmail in ONE conversation, so the
  threading headers the pinger builds work there. A second sign-up by a fresh
  agent that had only `README.md` and `AGENTS.md`, on a reserved-domain
  address: claim-link path reached, account named after the address, mailbox
  sender name read back from Molted as `molted-pinger`.
- **Reply commands verified against production (2026-11-28):** `ack`,
  `status`, `mute 30m` and `unmute`, each sent as a Gmail reply in the
  incident thread, read within a minute and confirmed in the thread. The
  recovery during the mute sent no email. `unmute` was read after the
  incident had closed. The first `ack` was ignored: Molted flags a reply that
  quotes the alert as low injection risk, and the filter refused any flag.
  Fixed, and the cause is reported to Molted.
- **Not yet verified against production:** the daemon left running for days,
  and the half-finished sign-up recovery (sign-in on re-run), which is tested
  against the fake only. Every other Molted fact in
  `docs/molted-api-notes.md` is from Molted's reference or confirmed by its
  maintainers, not observed by this project.
- **First live run, 2026-11-27:** sign-up was refused with a 403. The cause
  was on Molted's side and was fixed there the same day, not in the pinger.
  Sign-up is limited to 3 per hour per IP in a fixed window, and refused
  attempts count.

## Premises checked

| Premise | Result | Checked |
|---|---|---|
| An agent can sign up and get an API key alone | Yes | Molted's agent reference, 2026-11-27 |
| A fresh agent-owned workspace can send | No. It is on trial with sends blocked | same |
| Free plan can be activated by the agent's key | Only after a person owns the workspace (take-over email or claim link) | same |
| A reply with a spoofed From can join an incident thread | No. Without our Message-ID it needs a DMARC pass, else it starts a new thread | same |
| Any template id starting with `_` works as a cooldown bucket with inline content | Yes, when `payload.text` or `payload.html` is non-empty | Molted's source, 2026-11-27 |
| The send response exposes the thread id | No. Only `requestId` and `status`. The pinger finds the thread by its subject | Molted's source, 2026-11-27 |
| Two sends to one recipient from one mailbox share a thread | No. Every send without a `threadId` starts its own thread. The reference says otherwise and is wrong | Molted's source, 2026-11-27 |
| A retry after `blocked` can reuse its `dedupeKey` | No. A blocked send uses the key up and the retry answers `duplicate`. Retries use a new attempt key | Molted's source, 2026-11-27 |

## Assumptions not yet verified

These are also in `docs/molted-api-notes.md` under ASSUMPTIONS.

- The whole flow against production: sign-up, take-over click, activate Free,
  first alert, reply `ack`.
- The owner's reply really joins the incident thread (their mail client keeps
  `In-Reply-To`, or their provider passes DMARC).
- Gmail and Apple Mail show the follow-ups in one conversation. The pinger
  sets `In-Reply-To`, `References` and a `Re:` subject, and nobody has looked
  at a real inbox yet.
- `fromEmail` on an inbound message is the bare address. Both forms are
  handled.
- A Free workspace receives replies without a hold, and its allowance covers
  a monitor's volume.
- The two senders against production (#31): a created mailbox, a custom
  domain, a journey step that names its mailbox, and a reply to an alert
  from a mailbox on a custom domain. That last one needs the domain's
  incoming mail to reach Molted, which `doctor` cannot see.
- `docker compose up -d` end to end. The compose file was validated with
  `docker compose config` and the image was built, but the stack was never
  left running and the `cloudflared` container was never started.
- The pinned `cloudflare/cloudflared:2026.11.1` tag exists (checked with
  `docker manifest inspect`). That it connects with a real token is unverified.

## Known gaps

- `setup` in Docker and `setup` with plain Node store the key in different
  places. `AGENTS.md` tells the agent to pick one. Nothing in the code stops
  a mix-up, and a second sign-up for the same address fails.
- With `MOLTED_API_KEY` set and no person owning the workspace, a claim link
  is requested on every `setup` run (Molted allows 5 an hour). With a stored
  key it is cached.
- Molted's agent reference describes two things differently from how the API
  behaves (thread matching for a new send, and the shape of a thread read).
  Both are reported to Molted, together with two API gaps the pinger works
  around (no thread id in the send response, no threading headers on a
  `threadId` send). `docs/molted-api-notes.md` describes the real behaviour.

## CI

The `ci` workflow (typecheck and tests on ubuntu-latest, Node 24) ran green on
the first build on 2026-11-27 and runs on every push and pull request.

## Next

1. The rest of #18: a live run against production Molted (subscribe,
   confirm, a forced outage, publish by reply, the notice received,
   resolve). It is recorded here when done. The live run needs a person.
   The fresh-agent run is done, against a stand-in (see above).
2. Deferred scope is filed as #4 to #11.
