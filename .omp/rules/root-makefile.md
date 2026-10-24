---
description: Makefile is the command index — every target has ## help and a row here that says the same thing, every post check is a verify prerequisite, harness docs only cite real targets
globs:
  - Makefile
  - .omp/**/*.md
alwaysApply: false
---

# Makefile

Every command an agent or a human runs is a target. Machine-checked by
`check-makefiles` (target table both ways, a row's purpose contains the first clause
of the target's `## help` text, `.PHONY`, verify membership, `make <target>`
references in `.omp/`, CI running `make verify`).

| Target | What it does |
|---|---|
| `make all` | Build `bin/ficus` and `bin/ficus-carapace` (same as `make build`; the default target) |
| `make help` | List targets with their descriptions (the `##` text) |
| `make generate` | Generate carapace's completer registry (every Go build needs it) |
| `make build` | Build `bin/ficus` and `bin/ficus-carapace` for this machine, version from `git describe`; Go from `scripts/go.sh` (Go 1.21+ on PATH with `GOTOOLCHAIN=auto`, else the `go.mod` version downloaded into `.cache/`). Never `go build` without `-o`: it writes a binary into the repository root |
| `make test` | Run the Go tests (engine, config, setup, termq, shell integrations) in a C locale with a temporary HOME and cache, so no host locale, home directory or `FICUS_*` setting leaks in. Never `go test` directly (`strict-command-routing`) |
| `make lint` | gofmt (no unformatted file) and `go vet` |
| `make verify` | The gate: check-makefiles + check-omp-hooks + check-omp-rules + check-omp-skills + check-omp-probes + check-release + check-english + lint + test; CI runs it |
| `make dist` | Build every release file into `dist/` without publishing (GoReleaser snapshot) |
| `make install` | Install `bin/` from `make build`, else the latest release via `install.sh` (`v=vX.Y.Z` pins one), into `$(PREFIX)/bin` (default `~/.local/bin`), then `ficus setup` (`SHELLS="zsh bash"`); never builds, prints which it installed |
| `make uninstall` | Undo install: `ficus setup --remove`, delete the binaries and the candidate cache |
| `make demo` | Re-record `docs/demo.gif` from `docs/demo.tape` in a throwaway repository under `/tmp` (needs vhs) |
| `make clean` | Remove `bin/` and `dist/` |
| `make check-makefiles` | Check Makefile targets, `.PHONY`, verify membership, this table and its help texts, CI running `make verify` |
| `make check-omp-hooks` | Check hook shapes, imports, `disabledExtensions`, the project root and block recording (rule://omp-conventions) |
| `make check-omp-rules` | Check rule frontmatter, delivery channels and the check→rule mapping |
| `make check-omp-skills` | Check skills are discoverable and cite real hooks (`enforced-by`, flow or block list) |
| `make check-omp-probes` | Check every pre hook gives the verdict `.omp/hooks/probes.json` names for each probe |
| `make check-release` | Check release config, release script, installers and workflows name the same files (rule://release) |
| `make check-english` | Check documentation and code comments are English (rule://english) |
| `make hook-report` | Report pre-hook blocks and what the post hooks cost |
| `make commit` | Commit the verified worktree: `verify`, then commit everything (`m=` or `f=`) — only when asked |
| `make push` | Push the current branch after the gate passes (`verify` first) — only when asked |
| `make release` | Tag the next version and publish it: `verify`, then tag `bump=patch\|minor\|major`, publish, check the files, install on 3 OSes (`DRY_RUN=1` to only check) — only when asked |
| `make unrelease` | Delete a published release and its tag (`v=vX.Y.Z`) — only when asked |

## Conventions

- A new command is a target with a `## help` line, a `.PHONY` entry and a row above whose
  purpose starts from the help text.
- A new post check `.omp/hooks/post/check-<x>.ts` gets `check-<x>: ## …` running
  `node .omp/hooks/post/check-<x>.ts`, joins `verify`'s prerequisites and the
  `make verify` row, and is listed in `.omp/config.yml` `disabledExtensions`.
- Never pipe a gate (`make verify | tail`): the pipe's exit code replaces the gate's.
  Run it bare and read the `artifact://`, or `make verify > /tmp/verify.log 2>&1; echo EXIT=$?`
  (`strict-command-routing`).
- `make test` is hermetic by construction (`LC_ALL=C`, temporary `HOME`/`XDG_*`, `FICUS_*`
  unset); a test that needs the real home or locale is a bug in the test.
