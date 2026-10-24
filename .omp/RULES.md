# Sticky Rules

## Publishing

Never commit, push, tag or release unless the user explicitly asks in the current
turn. This is mechanical: `strict-publish-consent.ts` reads the session's own entries
and blocks the command, `strict-verified-git.ts` runs `make verify` before any
commit/push, and `strict-release-route.ts` refuses raw `git tag`, tag pushes and
`gh release` writes. Publish with `make commit m="…"` / `make push` (the `commit`
skill); release with `make release bump=patch|minor|major` (the `release` skill).

## Harness Integrity

Never modify `.omp/` files without explicit user request. When modifying the harness
(`.omp/` files, hooks, rules), read the OMP documentation (`omp://`) first.

## Language

- Reply in the user's language; repository files keep the project's file language.
- Documentation and code comments are English (rule://english; `check-english` in
  `make verify`). A proper noun that must keep its script goes on that rule's
  allowed list.

## Workflow

- Run `make verify` from the project root before declaring work done. Never truncate
  gate output with `head`/`tail`/`grep` — a pipe returns the filter's exit code. Run it
  bare and read the `artifact://`, or `make verify > /tmp/verify.log 2>&1; echo EXIT=$?`.
- Go runs through make: `make test` (hermetic: C locale, temporary HOME and cache),
  `make build` (writes `bin/`, never a binary into the repository root).
  `strict-command-routing.ts` blocks `go test` and a `go build` without `-o`.
- An additive task must not wipe existing code: targeted edits over full-file
  rewrites, never truncate a file with `>`.
- After a write through anything but the edit tool (redirect, script), re-read before
  the next anchored edit; never `sed -i` code.
- A reference the user names (a product, an app, a repo) is read or measured before the
  implementation it describes.
- A user-visible fix names which copy the user runs (installed vs build) and installs it
  when asked.

## Environment

- No global installs (brew, npm -g, pip) without asking; record what was installed;
  remove it when done and nothing else (never `brew autoremove`); never run an installer
  or setup against the real `$HOME` — use `HOME=$(mktemp -d)`; subagent prompts carry the
  same cleanup duty.
