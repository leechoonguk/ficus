---
description: Harness conventions — post checks are pure check() functions on the shared scaffold, pre hooks block at tool_call and record every block, the project root is the hooks' own location, pre-hook verdicts are probed, every check names a rule, skills cite real hooks
globs:
  - .omp/**
alwaysApply: false
---

# Harness Conventions

Machine-checked by `check-omp-hooks`, `check-omp-rules`, `check-omp-skills`,
`check-omp-probes`.

## Hooks

| Kind | Shape | Runs |
|---|---|---|
| Pre (`.omp/hooks/pre/strict-<name>.ts`) | `export default function (pi)` registering `pi.on("tool_call", recordedBlocks("strict-<name>", handler))`; the handler returns `{ block, reason }` | live, every tool call — blocking cannot be done after the fact |
| Post (`.omp/hooks/post/check-<name>.ts`) | `check(): string[]` + `registerPostCheck(pi, spec)` + trailing `runCheckCli(spec)`; `spec.name` = file name | `make check-<name>` and `make verify`; per-call run disabled in `config.yml` (CLI only) |
| Lib (`.omp/hooks/lib/<name>.ts`) | shared logic, imported by at least one hook | — |

- `registerPostCheck` runs the check inside `guarded()`: a crash becomes a visible
  notice and a line in `.omp/state/hook-crash.log`, never a silent dead check.
- A hook never throws on a missing file — it reports it as an issue (fail-open
  for pre hooks, issue for post checks).
- Hooks are TypeScript run by node (24+) directly; no package.json under `.omp/`, so
  nothing type-checks them (`lib/harness-env.d.ts` only declares the globals for
  editors).

## Project root

A hook judges **its own** project. The root is `projectRoot` in
`lib/hook-project-root.ts`: three levels above that file, from `import.meta.url`,
symlinks resolved. The session's working directory is not evidence of the root: a
session opened in a sibling project loads these hooks too, and a root derived from its
cwd made one project's policy block writes in another (about 40 blocks in two days, worked
around with `.staged` files and `mv`). So:

- No hook, lib or extension reads the session's working directory for a root
  (`check-omp-hooks` fails on it; only the helper may, and it does not).
- `isInsideProject(abs)` compares real paths with `path.relative`, never string prefixes;
  `canonical(path)` resolves symlinks of the deepest existing parent (macOS `/tmp`).
- `toolPath(path, event)` resolves a relative tool path against the event's own cwd.
- `commandRunsOutsideProject(input, source)` is true when a shell command's `input.cwd`,
  or the cwd the event or context carries, is outside the project. Pre hooks return no
  verdict for such a command and for any path outside the project: it is another
  project's business.
- Commands the hook itself spawns (`make verify`) run in `projectRoot`.

## Metrics

Every pre hook wraps its handler in `recordedBlocks`, which appends each block (hook,
tool, the head of the reason, ms) to `.omp/state/hook-metrics.jsonl` (gitignored).
`make hook-report` lists blocks per hook and the most frequent reasons: friction the
harness puts on the agent, otherwise visible only in transcripts. Post hooks record
through `guarded()` only when a session enables them per call; they are CLI-only here
(`disabledExtensions`), so the report's post section is normally empty by design.

## Probes

A pre hook is a regex over a command line. `.omp/hooks/probes.json` is the table of
cases (`{ name?, hook, tool, input, cwd?, turn?, expect }`) and `check-omp-probes` feeds
each through the real hook and asserts the verdict. Every pre hook needs a case, one of
them `allow`; the table covers a mention that does not run (`echo "git tag is listed"`),
a dry run, a path and a cwd in a sibling project, a gate redirected to a file, and a piped
gate. A new hook, or a new regex branch, adds its probes in the same change.

## Rules

- Frontmatter with `description` and one channel: `globs` (rulebook, body read via
  `rule://<name>`), `alwaysApply: true` (max 2), or `condition` (TTSR).
- Every post check maps to a rule: `check-<x>` → `<x>.md`, or an entry in
  `RULE_NAME_EXCEPTIONS` (hook-rule-hint.ts). A failing check prints that rule.

## Skills

`.omp/skills/<name>/SKILL.md` with frontmatter `name: <name>`, `description`, and
`enforced-by` (a flow list `[a, b]` or a block list) naming hooks that exist.
