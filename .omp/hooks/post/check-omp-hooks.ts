import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
// @ts-expect-error — Node builtin, not project-compiled
import { existsSync } from "node:fs";
// @ts-expect-error — Node builtin, not project-compiled
import { dirname, join, normalize } from "node:path";
import { registerPostCheck, runCheckCli, type PostCheck } from "../lib/hook-post-check.ts";
import { readText, walkFiles } from "../lib/hook-repo.ts";
import { projectRoot } from "../lib/hook-project-root.ts";

/**
 * Check-Omp-Hooks Post Hook
 *
 * The harness's own structure (rule://omp-conventions):
 *
 *   1. A post hook registers through `registerPostCheck(pi, spec)` and ends with
 *      `runCheckCli(spec)`, and its `spec.name` is its file name — so it runs
 *      inside `guarded()` and as `make <name>`.
 *   2. A pre hook default-exports a function that handles `tool_call`.
 *   3. Every post hook is listed in config.yml `disabledExtensions` (it runs as a
 *      `make verify` prerequisite, not per tool call), and every listed id names
 *      a hook that exists — a stale id disables nothing and hides the drift.
 *   4. Every relative `.ts` import resolves, and every lib is imported by someone:
 *      an unresolved import kills the hook at load; an orphan lib is dead code.
 *   5. A pre hook wraps its `tool_call` handler in `recordedBlocks("<its file name>", …)`,
 *      so every block it issues reaches `make hook-report`.
 *   6. The project root is the location of `lib/hook-project-root.ts` (import.meta.url);
 *      no hook, lib or extension reads the session's working directory for a root.
 */

export function checkOmpHooks(): string[] {
  const issues: string[] = [];
  const files = walkFiles(".omp").filter((path) => path.endsWith(".ts"));
  const config = readText(".omp/config.yml") ?? "";
  const disabled = new Set([...config.matchAll(/^\s*-\s*hook:post:([\w-]+):([\w-]+)\.ts\s*$/gm)].map((m) => m[1]));
  const imported = new Set<string>();

  for (const path of files) {
    const source = readText(path) ?? "";
    const name = /([\w-]+)\.ts$/.exec(path)?.[1] ?? "";

    if (path.startsWith(".omp/hooks/post/")) {
      if (!/\bregisterPostCheck\(pi, spec\)/.test(source) || !/^runCheckCli\(spec\);$/m.test(source)) {
        issues.push(`${path}: must call registerPostCheck(pi, spec) and end with runCheckCli(spec)`);
      }
      if (!new RegExp(`name:\\s*"${name}"`).test(source)) {
        issues.push(`${path}: spec.name must be "${name}" — it is the make target and the warning label`);
      }
      if (!disabled.has(name)) {
        issues.push(`.omp/config.yml: '${name}' is not in disabledExtensions — it would also run on every tool call`);
      }
    }

    if (path.startsWith(".omp/hooks/pre/")) {
      if (!/^export default function \w+\(pi\b/m.test(source) || !source.includes(`"tool_call"`)) {
        issues.push(`${path}: a pre hook default-exports function (pi) and handles "tool_call"`);
      }
      if (!source.includes(`pi.on("tool_call", recordedBlocks("${name}", `)) {
        issues.push(`${path}: wrap the tool_call handler in recordedBlocks("${name}", …) — blocks are recorded for make hook-report`);
      }
    }

    for (const m of source.matchAll(/^import\s[^"']*["'](\.{1,2}\/[^"']+\.ts)["']/gm)) {
      const target = normalize(join(dirname(path), m[1]));
      imported.add(target);
      if (!existsSync(join(projectRoot, target))) issues.push(`${path}: imports ${m[1]}, which does not exist`);
    }
  }

  for (const name of disabled) {
    if (!files.includes(`.omp/hooks/post/${name}.ts`)) {
      issues.push(`.omp/config.yml: disables '${name}', but .omp/hooks/post/${name}.ts does not exist`);
    }
  }
  for (const path of files) {
    // A `.d.ts` is ambient (globals for editors; no gate compiles it), so nothing imports it.
    if (path.startsWith(".omp/hooks/lib/") && !path.endsWith(".d.ts") && !imported.has(path)) {
      issues.push(`${path}: no hook imports it — delete it or wire it`);
    }
  }
  issues.push(...checkProjectRootDerivation(files));
  return issues;
}

/**
 * Project-root contract — a hook judges **its own** project. The root is the location of
 * `lib/hook-project-root.ts`; the session's working directory is where the tool runs, which
 * is another project when a sibling's session loads these hooks. A hook that derives a path
 * from it judges the sibling's files by this project's policy: blocked writes, and state
 * files created in the wrong tree. Only a cwd the *event* carries may be read, as a location,
 * through the helper's `toolPath` / `commandRunsOutsideProject`.
 * The pattern is assembled from pieces so this file does not match itself.
 */
function checkProjectRootDerivation(files: string[]): string[] {
  const issues: string[] = [];
  const sessionCwd = new RegExp("process\\.c" + "wd\\s*\\(|\\b\\w*[cC]tx\\??\\.c" + "wd\\b");
  const helper = ".omp/hooks/lib/hook-project-root.ts";
  for (const path of files) {
    if (!path.startsWith(".omp/hooks/") && !path.startsWith(".omp/extensions/")) continue;
    // Block comments are emptied but keep their newlines, so a reported line is the file's line.
    const code = (readText(path) ?? "").replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ""));
    if (path === helper) {
      if (!/import\.meta\.url/.test(code.replace(/^\s*\/\/.*$/gm, ""))) {
        issues.push(`${path}: the project root must come from this file's own location (import.meta.url), not from the session`);
      }
      continue;
    }
    code.split("\n").forEach((line, index) => {
      if (sessionCwd.test(line.replace(/^\s*\/\/.*$/, ""))) {
        issues.push(
          `${path}:${index + 1}: derives a path from the session's working directory — use projectRoot / ` +
            "toolPath() from lib/hook-project-root.ts; the root is the hook's own location, " +
            "because a sibling project's session loads these hooks too (omp-conventions.md, Project root)",
        );
      }
    });
  }
  if (!files.includes(helper)) issues.push(`${helper}: missing — every hook needs the one project-root helper`);
  return issues;
}

const spec: PostCheck = {
  name: "check-omp-hooks",
  check: checkOmpHooks,
  fixHint: "follow the post/pre hook shape and keep config.yml disabledExtensions in step with .omp/hooks/post/",
  passMessage: "hook shapes, imports and disabledExtensions agree",
  scope: [".omp/"],
};

export default function checkOmpHooksHook(pi: ExtensionAPI): void {
  registerPostCheck(pi, spec);
}

runCheckCli(spec);
