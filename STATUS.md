# Status

Last updated: 2026-11-28

## Where it stands

- **Repo:** private, `chunkydotdev/molted-pinger`. Goes public after a fresh
  agent completes the setup end to end (see the go-public issue).
- **Built:** v1 as in `docs/design.md`. Config, checker, state machine,
  SQLite store, Molted client, outbox notifier, reply commands, `setup`,
  `doctor`, `run`, `check`, `test-alert`, status page, Dockerfile, compose
  file with an optional Cloudflare Tunnel profile, CI workflow.
- **Tested:** 99 tests with `node:test`, all against the in-repo fake Molted
  server and local HTTP servers. No test touches the network. The Docker
  image was built once locally and its `--help`, `check`, bind refusal and
  SQLite access as the `node` user were run by hand.
- **Deployed:** nowhere. No real user runs it.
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
  Fixed in c763aba (chunkydotdev/molted-mail#3206 for the cause).
- **Not yet verified against production:** the daemon left running for days,
  and the half-finished sign-up recovery (sign-in on re-run), which is tested
  against the fake only. Every other Molted fact in
  `docs/molted-api-notes.md` is still read from source, not observed.
- **First live run, 2026-11-27:** sign-up was refused with 403 INVALID_ORIGIN.
  The cause was in Molted (chunkydotdev/molted-mail#3187, fixed and deployed
  in b701392), not in the pinger. Sign-up is limited to 3 per hour per IP in a
  fixed window, and refused attempts count.

## Premises checked

| Premise | Result | Checked |
|---|---|---|
| An agent can sign up and get an API key alone | Yes | molted-mail `apps/portal/public/skill.md`, 2026-11-27 |
| A fresh agent-owned workspace can send | No. It is on trial with sends blocked | same |
| Free plan can be activated by the agent's key | Only after a person owns the workspace (take-over email or claim link) | same |
| A reply with a spoofed From can join an incident thread | No. Without our Message-ID it needs a DMARC pass, else it starts a new thread | same |
| Any template id starting with `_` works as a cooldown bucket with inline content | Yes, when `payload.text` or `payload.html` is non-empty | molted-mail `apps/api/src/modules/send/send.service.ts:860-893`, 2026-11-27 |
| The send response exposes the thread id | No. Only `requestId` and `status`. The pinger finds the thread by its subject | `send.service.ts:2257-2263`, 2026-11-27 |
| Two sends to one recipient from one mailbox share a thread | No. Every send without a `threadId` starts its own thread. The reference (skill.md:3774) says otherwise and is wrong | molted-mail `packages/mail-policy/src/send-gate.ts:435-520`, 2026-11-27 |
| A retry after `blocked` can reuse its `dedupeKey` | No. A blocked send uses the key up and the retry answers `duplicate`. Retries use a new attempt key | `send.service.ts:2262-2296, 2807-2816`, 2026-11-27 |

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
- Molted's reference disagrees with its code in two places (skill.md:3774 on
  thread matching, and the flat response example at skill.md:3975). Filed as
  chunkydotdev/molted-mail#3186, with two API gaps (no thread id in the send
  response, no threading headers on a `threadId` send).

## CI

The `ci` workflow (typecheck and tests on ubuntu-latest, Node 24) ran green on
commit `0c818ee`, 2026-11-27.

## Next

1. Live end-to-end run with a real account (#2, needs one click from Magnus).
2. Look at the alert thread in a real inbox, and reply `ack` to it.
3. Go-public checklist (#3). Deferred scope is filed as #4 to #11.
