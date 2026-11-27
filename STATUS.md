# Status

Last updated: 2026-11-27

## Where it stands

- **Repo:** private, `chunkydotdev/molted-pinger`. Goes public after a fresh
  agent completes the setup end to end (see the go-public issue).
- **Built:** rails only (this file, `CLAUDE.md`, `docs/design.md`). v1 is in
  progress.
- **Deployed:** nowhere. No real user runs it.
- **Verified against production Molted:** nothing yet.

## Premises checked

| Premise | Result | Checked |
|---|---|---|
| An agent can sign up and get an API key alone | Yes | molted-mail `apps/portal/public/skill.md`, 2026-11-27 |
| A fresh agent-owned workspace can send | No. It is on trial with sends blocked | same |
| Free plan can be activated by the agent's key | Only after a person owns the workspace (take-over email or claim link) | same |
| A reply with a spoofed From can join an incident thread | No. Without our Message-ID it needs a DMARC pass, else it starts a new thread | same |

## Assumptions not yet verified

- Any template id starting with `_` works as a cooldown bucket with inline
  content (the reference names `_default` and `_followup`).
- How a send response exposes the thread id, and whether two sends to the same
  recipient from the same mailbox land in one thread or two.
- The whole flow against production: sign-up, take-over click, activate Free,
  first alert, reply `ack`.

## Next

1. Build v1 per `docs/design.md`.
2. Live end-to-end run with a real account (needs one click from Magnus).
3. Go-public checklist.
