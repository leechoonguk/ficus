import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { BranchEntry } from "../lib/hook-publish-consent.ts";
import { publishConsent, releaseConsent } from "../lib/hook-publish-consent.ts";
import { recordedBlocks } from "../lib/hook-metrics.ts";
import { commandRunsOutsideProject, eventWithCwd } from "../lib/hook-project-root.ts";

/**
 * Publishing without being asked, blocked at the tool boundary.
 *
 * `strict-verified-git.ts` answers "is this tree green"; this answers "did
 * anyone ask for it". They are different failures: this session published five
 * commits nobody requested, every one of them green.
 *
 * Both routes are covered because both are bash commands: the raw `git commit` /
 * `git push`, and the `make commit` / `make push` targets that own the verify
 * prerequisite. A publish that never reaches the bash tool - a user running make
 * in their own terminal - is the user's own action and needs no gate.
 *
 * A release (`make release`, and its rollback `make unrelease`) needs release
 * words in the current turn: a request to commit is not a request to publish
 * binaries to every user. Raw tag and GitHub-release commands never get this far
 * as an agent action — `strict-release-route.ts` sends them through make.
 */

// A shell command starts after a separator. In an eval body the command sits inside a string
// literal (execSync("git push")), where a quote or backtick also starts one — but not in bash,
// where `echo "git push is listed"` is prose.
const START = String.raw`(?:^|[\n&|;()]\s*)`;
const EVAL_START = String.raw`(?:^|[\n&|;()"'\x60]\s*)`;

function commands(start: string): { release: RegExp; publish: RegExp } {
  return {
    release: new RegExp(`${start}make\\s+(?:-\\S+\\s+)*(?:release|unrelease)\\b`),
    publish: new RegExp(
      `${start}(?:sudo\\s+)?(?:git(?:\\s+-\\S+(?:\\s+\\S+)?)*\\s+(?:commit|push)|make\\s+(?:-\\S+\\s+)*(?:commit|push)\\b)`,
    ),
  };
}

const SHELL_COMMANDS = commands(START);
const EVAL_COMMANDS = commands(EVAL_START);

export default function strictPublishConsent(pi: ExtensionAPI): void {
  type PublishEvent = { toolName?: string; cwd?: string; input?: Record<string, unknown> };
  type PublishContext = { cwd?: string; sessionManager?: { getBranch?: () => BranchEntry[] } };

  // Deciding consent needs the session branch (sessionManager.getBranch) — not on the event.
  // Every access is optional chaining, so it cannot throw (?? null below).
  pi.on("tool_call", recordedBlocks("strict-publish-consent", (event: PublishEvent, ctx: PublishContext) => {
    // bash is not the only channel — a push also leaves through an eval body (subprocess.run/
    // execSync; a sandbox audit found 32% of routing bypasses in eval). Same decision on both.
    if (event.toolName !== "bash" && event.toolName !== "eval") return;
    // A command that runs in a sibling project is that project's consent business.
    if (commandRunsOutsideProject(event.input, eventWithCwd(event, ctx))) return;
    const body = String(event.input?.command ?? event.input?.code ?? "");
    // An argv list (subprocess.run(["git","push"…])) is not one string — decide on an exec
    // function together with the target tokens (the same contract as strict-verified-git).
    const evalPublish = event.toolName === "eval"
      && /\b(execSync|exec|spawnSync|spawn|subprocess\.(?:run|call|check_call|Popen)|os\.system|popen)\b/.test(body)
      && /["'`]git["'`]/.test(body)
      && /["'`](commit|push)\b/.test(body);
    const { release: RELEASE, publish: PUBLISH } = event.toolName === "eval" ? EVAL_COMMANDS : SHELL_COMMANDS;
    // A dry run (`make release … DRY_RUN=1`) checks and prints, it publishes nothing.
    const release = RELEASE.test(body) && !(/\bmake\s[^\n;&|]*\brelease\b[^\n;&|]*\bDRY_RUN=1\b/.test(body) && !/\bunrelease\b/.test(body));
    if (!PUBLISH.test(body) && !evalPublish && !release) return;

    const entries = ctx.sessionManager?.getBranch?.() ?? null;
    if (entries === null) {
      return {
        block: true,
        reason:
          "publish blocked: the session history is unreadable, so consent cannot be established — " +
          "ask the user to confirm, or let them run `make commit` / `make push` themselves",
      };
    }

    if (release) {
      const verdict = releaseConsent(entries);
      if (verdict.granted) return;
      return {
        block: true,
        reason:
          `release blocked: ${verdict.reason}. Report what would be released and ask; ` +
          "when the user asks for a release, `make release bump=patch|minor|major` runs the gate and the checks first.",
      };
    }

    const verdict = publishConsent(entries);
    if (verdict.granted) return;

    return {
      block: true,
      reason:
        `publish blocked: ${verdict.reason}. Report the work and ask; ` +
        "when the user asks, `make commit m=\"...\"` and `make push` run the gate first.",
    };
  }));
}
