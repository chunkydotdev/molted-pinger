# Contributing

Thanks for looking. This is a small tool and it should stay small.

## Before you write code

- Read `CLAUDE.md`. It holds the rules, and they apply to people and agents
  alike: zero runtime dependencies, tests first, tests never touch the
  network, secrets never in logs.
- Read `docs/design.md` for how it works and why, and `STATUS.md` for what is
  verified against production Molted and what is not.
- Open an issue first for anything that adds a dependency, a new check type,
  a new command or anything in the web page that writes.

## Working on it

```bash
npm install
npm test
npm run typecheck
```

Node 24 or newer. TypeScript runs through Node's type stripping, so there is
no build.

A change starts with a failing test. Molted is tested through the fake server
in `test/fake-molted.ts`. If you learn something about how Molted really
behaves, write it into `docs/molted-api-notes.md` with where you checked it,
and make the fake behave the same way. A fake that models a guess is worse
than no test.

Never run the tests or your own experiments against `*.molted.email`. A
sign-up there is limited to three an hour per IP and creates a real account.

## Pull requests

- One change per pull request, with the docs it touches in the same commit
  (`README.md`, `AGENTS.md`, `docs/design.md`, `STATUS.md`).
- Say how you saw the new test fail before it passed.
- Emails and page text are plain sentences. No em dashes.

## Security

Found a way to make the pinger leak a token, obey a forged reply or expose
the status page? Please do not open a public issue. Use GitHub's private
vulnerability report on this repository.
