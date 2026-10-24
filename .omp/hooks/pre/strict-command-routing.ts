import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { recordedBlocks } from "../lib/hook-metrics.ts";
import { commandRunsOutsideProject, eventWithCwd } from "../lib/hook-project-root.ts";

/**
 * Strict-Command-Routing Pre Hook
 *
 * Every command that has a `make` target runs through it (rule://root-makefile), so
 * every run uses the Go the Makefile resolves (`scripts/go.sh`), the same tags and
 * flags the gate uses, and the same environment:
 *
 *   go test              → make test    (hermetic: C locale, temporary HOME and cache)
 *   go build, no -o      → make build   (a bare `go build ./cmd/ficus` writes a binary
 *                                        into the repository root; `make build` writes bin/)
 *
 * `go build ./...` writes nothing and `go build -o <path>` names its output, so both pass.
 *
 * A full gate (`make verify`, `make test`, `make lint`, `make check-*`) additionally may
 * not have its output truncated by a pipe. Two separate failures come from the same shape:
 * `make verify | tail` returns **tail's** exit code, so a red gate reads green; and the
 * session's own finish gate refuses to count a truncated run as a verification, so the
 * model is asked to verify again after every answer.
 *
 * A command anchors at a command boundary: line start, or after `&&` `||` `;` `|` `(`,
 * with optional `sudo` and `VAR=value` prefixes. `echo "go test is slow"` mentions a
 * command and does not run one. In an eval body the command sits inside a string
 * literal (execSync("go test")), so a quote also starts one there.
 *
 * A command that runs in a sibling project (the call's `cwd` or the session's is outside
 * this project) is that project's routing, not this one's.
 */

/** A project-root gate. */
const FULL_GATE = /\bmake\b[^|;&]*\b(?:verify|test|lint|check-[\w-]+)\b/;

/** The filters that drop a gate's lines and its exit code with them. */
const GATE_TRUNCATION = /\|\s*(?:tail|head|grep|sed|awk|wc)\b/;

const SHELL_START = String.raw`(?:^|[\n&|;()]\s*)(?:sudo\s+)?(?:\w+=\S*\s+)*(?:[^\s&|;()"'\x60]+/)*`;
const EVAL_START = String.raw`(?:^|[\n&|;()"'\x60]\s*)(?:sudo\s+)?(?:\w+=\S*\s+)*(?:[^\s&|;()"'\x60]+/)*`;

/** The functions an eval body shells out with. */
const EVAL_RUNNER = /\b(execSync|exec|spawnSync|spawn|subprocess\.(?:run|call|check_call|check_output|Popen)|os\.system|popen)\b/;

type Route = { pattern: RegExp; unless?: RegExp; what: string; target: string };

function routes(start: string): Route[] {
  return [
    {
      pattern: new RegExp(`${start}go\\s+test\\b`),
      what: "`go test`",
      target: "make test",
    },
    {
      pattern: new RegExp(`${start}go\\s+build\\b`),
      // Named output or a multi-package build that writes nothing.
      unless: /\s-o(?:\s|=)|\s\.\/\.\.\.(?:\s|$)/,
      what: "`go build` without `-o`",
      target: "make build",
    },
  ];
}

const SHELL_ROUTES = routes(SHELL_START);
const EVAL_ROUTES = routes(EVAL_START);

export default function strictCommandRouting(pi: ExtensionAPI): void {
  type RoutingEvent = { toolName?: string; cwd?: string; input?: Record<string, unknown> };
  pi.on("tool_call", recordedBlocks("strict-command-routing", (event: RoutingEvent, ctx: unknown) => {
    // channel: bash + eval — an eval body can shell out (execSync("go test")).
    const tool = String(event.toolName ?? "");
    if (tool !== "bash" && tool !== "eval") return;

    // A command that runs in a sibling project is that project's routing.
    if (commandRunsOutsideProject(event.input, eventWithCwd(event, ctx))) return;
    const cmd = String(event.input?.command ?? event.input?.code ?? "");

    // --- A full gate is never truncated ---
    if (truncatesGate(cmd)) {
      return {
        block: true,
        reason:
          "do not truncate gate output with a pipe — `make verify | tail` returns tail's exit code, " +
          "so a red gate reads green, and the session's finish gate does not count a truncated run " +
          "as a verification, so the same request repeats.\n\n  → two allowed forms:\n" +
          "    1) run `make verify` bare (long output is kept as an artifact:// — read that).\n" +
          "    2) `make verify > /tmp/verify.log 2>&1; echo EXIT=$?` — the output goes to a file and the " +
          "exit code is read on its own (the same form works for every `make <target>`).",
      };
    }

    // --- Direct Go invocations that have a make target ---
    // In an eval body a string that merely names a command is prose: it runs only when an
    // exec function is in the same body.
    if (tool === "eval" && !EVAL_RUNNER.test(cmd)) return;
    for (const route of tool === "eval" ? EVAL_ROUTES : SHELL_ROUTES) {
      const hit = route.pattern.exec(cmd);
      if (hit === null) continue;
      // The command's own segment: up to the next `;`, `&&`, `||`, `|` or newline.
      const segment = cmd.slice(hit.index).split(/;|\|\||&&|\||\n/)[0];
      if (route.unless?.test(segment)) continue;
      return {
        block: true,
        reason: `${route.what} — run it through make, which resolves the Go toolchain and sets the flags the gate uses\n\n  → \`${route.target}\``,
      };
    }
  }));
}

/**
 * The gate's own command segment (up to the next `;`, `&&`, `||` or newline). A gate that
 * redirects its output to a file (`make verify > out 2>&1; echo EXIT=$?`) is not truncated
 * by what the shell does with that file afterwards, and the exit code is read on its own.
 */
function truncatesGate(cmd: string): boolean {
  const gate = FULL_GATE.exec(cmd);
  if (gate === null) return false;
  const segment = cmd.slice(gate.index).split(/;|\|\||&&|\n/)[0];
  return GATE_TRUNCATION.test(segment) && !/(?:^|\s)\d?>>?\s*[^\s&>]/.test(segment.split(/\|/)[0]);
}
