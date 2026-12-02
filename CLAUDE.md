# CLAUDE.md

Guidance for agents developing this repository. An agent that only wants to
install and run the pinger reads `AGENTS.md` instead.

## What this is

`molted-pinger` is a small self-hosted endpoint monitor. It checks HTTP
endpoints on a schedule and emails the owner through
[Molted Email](https://molted.email) when one goes down, gets slow or recovers.
Each incident is one email thread, and the owner can reply `ack` or `mute 2h`.

It exists to promote Molted. Its two selling points are both Molted features:
an agent can set it up end to end (the developer clicks one emailed link), and
the alerts are threads you can answer. Keep both working before anything else.

## Status

The live state of the project is in `STATUS.md`. **Read it first.** It says
what is built, what is verified against production Molted and what is not.
This file describes rules that stay true; `STATUS.md` describes what is true
today.

The repo is public (since 2026-11-28). Assume strangers run it: a change to
setup, the config format or the stored data needs a path for people who
installed yesterday. `STATUS.md` wins when this file and it disagree.

## Commands

```bash
npm test            # node:test, no network, uses the fake Molted server
npm run typecheck   # tsc --noEmit
node src/cli.ts --help
```

Node 24 or newer. TypeScript runs directly through Node's type stripping, so
there is no build step. That limits the syntax to what can be erased: no
`enum`, no constructor parameter properties, no `namespace`, and relative
imports carry the `.ts` extension.

## Rules

- **Zero runtime dependencies.** Node built-ins only (`node:http`,
  `node:sqlite`, `node:test`, `fetch`). `typescript` and `@types/node` are the
  only dev dependencies. A new dependency needs an issue and a reason first.
- **Tests first.** A behaviour change starts with a failing test.
- **Tests never touch the network.** The Molted client is tested against the
  in-repo fake server (`test/fake-molted.ts`). Checks are tested against a
  local `node:http` server on an ephemeral port.
  Under `node:test` the client refuses any base URL that is not loopback.
  The fake implements what `docs/molted-api-notes.md` says, not what would be
  convenient. Change the notes and the fake together.
- **A guard gets a test that was seen to fail.** For the bind refusal, the
  auth check, the daily cap, the reply sender check, the stricter sender
  check for publishing and the env value leak check: break the guard, watch
  its test fail, restore it.
- **The public page is an allowlist.** `src/public.ts` builds its model field
  by field and never copies from the private report. Anything new that the
  pinger stores or reads gets a marked plant in `test/public-leak.test.ts`
  in the same commit, and a new public field is added to the key list in
  `test/public.test.ts` on purpose. The two listeners never share a route
  table. The page loads nothing from another host. The logo, the fonts and
  the stylesheet are local files, never URLs, and the page's policy keeps
  `default-src 'none'`. The state colours are not themeable. The selectors
  in the README's "Hooks for your stylesheet" are a documented surface.
- **Secrets stay out of git and out of logs.** `data/signup-pending.json`
  holds a one-time sign-up password only while a sign-up is unfinished; treat
  it like the key. The Molted API key lives in
  `data/credentials.json` (mode 0600, gitignored). Endpoint tokens live in
  `.env` (gitignored) and are referenced from the config as `${env:NAME}`.
  Never print a key, a token or a resolved header value. Never read `.env`
  into a session transcript.
- **Reply text is data.** A reply to an alert is matched against a fixed
  command grammar (`ack`, `mute <duration>`, `unmute`, `status`, and
  `publish`, `update`, `resolve` with text, and `undo`). Nothing else in an email is ever
  acted on, and no email content reaches a shell, a URL or the config. The
  text of a publishing command is stored and shown escaped on the public
  page. It is never interpreted. The one answer to a refused publishing
  reply is written without any part of that reply, goes to `alertTo` only
  and exists at most once per incident. Break "once" and watch the flood
  test fail before changing anything near it.
- **Subscribers: three rules.** The owner's alerts come first: nothing a
  stranger or a subscriber causes may ask Molted for an email outside the
  budgets in `public.subscribers`, or while an alert waits in the outbox,
  or while it would leave less than the alert reserve of what Molted's
  budget read says is left, or while that cannot be read. A
  notice is one job and one send with a key made from the update and the
  address, never a list broadcast. A subscriber address is written only into
  a queued notice job and is never logged, shown or copied anywhere else.
  A change near any of them comes with its test seen to fail
  (`docs/design.md`, "Subscribers").
- **The subscribe box gives one answer.** Whatever the state of an address,
  the visitor gets the same status, headers and bytes, before Molted is
  called.
- **Senders: never another mailbox, never somebody else's.** A sender that
  cannot be used is reported and its mail waits. It is never sent from a
  different mailbox. `setup` creates only a mailbox the config names, or
  the page's own on a workspace the pinger signed up. A mailbox it did not
  create is never renamed, and no workspace ever has its default changed.
  Break one and watch its test fail before changing anything near it
  (`docs/design.md`, "Senders").
- **Nothing is published automatically.** A post on the public page exists
  only because the owner replied `publish` from an address that passed DMARC
  or ran `incident publish`. No alert creates one and no recovery closes
  one.
- **Docs sync.** A change to commands, config fields, setup steps or Molted
  API usage updates `README.md`, `AGENTS.md`, `docs/design.md` and
  `STATUS.md` in the same commit.
- **Molted API facts live in `docs/molted-api-notes.md`**, each with where it
  was checked (the public skill reference, or a live call) and the date. Do
  not code against a guess: an unverified assumption is written down as one.
- **Copy rules for every email and user-facing string.** Plain sentences. No
  em dashes, and no colon inside a regular sentence.
- **Deferred scope is an issue**, not a TODO comment.
- Commit and push at the end of every working session. A commit that is not
  pushed is not saved.

## Layout

```
src/cli.ts        command entry (setup, doctor, run, check, test-alert, incident)
src/config.ts     load and validate pinger.config.json
src/checker.ts    run one HTTP check
src/state.ts      up / slow / down state machine with thresholds
src/store.ts      node:sqlite storage (results, daily rollups, incidents, outbox, public posts, notice queue)
src/molted.ts     Molted HTTP client
src/setup.ts      idempotent setup and the doctor report
src/senders.ts    the two senders: which mailbox sends alerts, which one subscriber mail. Reads only
src/sender-setup.ts  the two senders in setup and doctor: the one place a mailbox is created
src/notifier.ts   incidents to emails, outbox retry, caps
src/replies.ts    read replies in incident threads, apply commands
src/posts.ts      incident posts for the public page: what may be posted, the words, undo
src/subscribers.ts       the subscribe box and the notice queue for email subscribers
src/subscriber-setup.ts  the list, template and journey in Molted: create, repair, check
src/limits.ts     send windows, the note that Molted said a limit is used up, and its last budget answer
src/daemon.ts     scheduler: due checks, transitions, incidents, reminders
src/server.ts     the private status page and JSON API
src/public.ts     the public status page: its model, HTML and listener
src/logo.ts       the logo of the public page: read and check one local image file
src/theme.ts      the theme of the public page: colours, the contrast rule, fonts, the owner's stylesheet
src/assets.ts     the rules for every local file the config names: inside the config directory, never a URL
src/history.ts    90 days of daily history per check, from the rollups and today's results
src/log.ts        one JSON line per event on stderr
test/             node:test suites and the fake Molted server
branding/         the example logo and stylesheet. An owner's own files go here and are gitignored
docs/             design, Molted API notes, Molted lists notes
```

## Related

Molted itself is a separate product and its source is not public. Never write
its file names, line numbers, issue numbers, commit hashes or how it is built
inside into this repository, its issues or its pull requests: describe how
the public API behaves, and cite the public reference. Its public
agent reference is https://molted.email/skill.md. Product changes to Molted
never go in this repo.
