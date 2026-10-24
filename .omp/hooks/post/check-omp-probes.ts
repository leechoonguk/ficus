import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
// @ts-expect-error — Node builtin, not project-compiled
import { dirname, join } from "node:path";
// @ts-expect-error — Node builtin, not project-compiled
import { pathToFileURL } from "node:url";
import { registerPostCheck, runCheckCli, type PostCheck } from "../lib/hook-post-check.ts";
import { projectRoot } from "../lib/hook-project-root.ts";
import { readText, walkFiles } from "../lib/hook-repo.ts";

/**
 * Check-Omp-Probes Post Hook
 *
 * A pre hook is a regex over a command line, and every such regex has a false
 * positive nobody has met yet: `echo "git tag is listed"` is not a tag, a dry run
 * publishes nothing, a command in a sibling project is not this project's. Breaking
 * a hook once by hand proves one claim once; the probe table proves them on every
 * `make verify` (rule://omp-conventions):
 *
 *   1. `.omp/hooks/probes.json` is an array of cases
 *      `{ name?, hook, tool, input, cwd?, turn?, expect: "block" | "allow" }`.
 *      `hook` is a file under `hooks/pre/` (without `.ts`); `cwd` is the cwd the
 *      event and the session carry; `turn` is the user's latest message, served
 *      through `sessionManager.getBranch()` for the consent hook.
 *      `$ROOT` and `$SIBLING` in any string stand for this project's root and a
 *      sibling project's directory next to it.
 *   2. Each case runs through the real hook (imported, handler captured from a fake
 *      `pi`) and its verdict must match `expect`.
 *   3. Every pre hook has at least one case, and at least one that expects `allow`:
 *      a hook that only ever blocks has never been shown to let anything through.
 *   4. The table as a whole covers the failure classes every project's table covers,
 *      each a prefix of some case's `name`: `mention` (a command named in prose, not
 *      run), `dry-run`, `sibling-path` (a tool path in a sibling project), `sibling-cwd`
 *      (a command run in a sibling project), `gate-redirect` (`> file 2>&1; echo
 *      EXIT=$?` is allowed), `gate-piped` (a gate piped to a filter is blocked).
 *
 * A probe never runs a verdict that spawns a process: cases for `strict-verified-git`
 * are the ones it must wave through (a mention, a sibling's command) — the verdicts
 * it reaches by running `make verify` are the gate's own, not the hook's regex. The
 * probe is not allowed to run itself recursively through such a spawn.
 */

type Verdict = { block?: boolean; reason?: string } | undefined;
type Handler = (event: unknown, ctx: unknown) => unknown;

interface Probe {
  name?: string;
  hook: string;
  tool: string;
  input: Record<string, unknown>;
  cwd?: string;
  turn?: string;
  expect: "block" | "allow";
}

const PROBES_PATH = ".omp/hooks/probes.json";
const PROBE_KEYS = ["name", "hook", "tool", "input", "cwd", "turn", "expect"];

/** The failure classes every project's table covers — a prefix of some case's `name` each. */
const REQUIRED_CASES = ["mention", "dry-run", "sibling-path", "sibling-cwd", "gate-redirect", "gate-piped"];
const SIBLING = join(dirname(projectRoot), "__probe-sibling__");

/** The real pre hooks, each registered on a fake `pi` that keeps its `tool_call` handler. */
async function loadPreHooks(): Promise<Map<string, Handler | string>> {
  const loaded = new Map<string, Handler | string>();
  for (const path of walkFiles(".omp/hooks/pre").filter((file) => file.endsWith(".ts"))) {
    const name = /([\w-]+)\.ts$/.exec(path)?.[1] ?? path;
    try {
      const module = await import(pathToFileURL(join(projectRoot, path)).href);
      let handler: Handler | undefined;
      module.default({ on: (event: string, fn: Handler) => { if (event === "tool_call") handler = fn; } });
      loaded.set(name, handler ?? `${path}: registered no tool_call handler`);
    } catch (error) {
      loaded.set(name, `${path}: failed to load — ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return loaded;
}

const preHooks = await loadPreHooks();

/** `$ROOT` and `$SIBLING` expanded in every string of a JSON value. */
function expand(value: unknown): unknown {
  if (typeof value === "string") return value.split("$ROOT").join(projectRoot).split("$SIBLING").join(SIBLING);
  if (Array.isArray(value)) return value.map(expand);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item)]));
  }
  return value;
}

export function checkOmpProbes(): string[] {
  if (process.env.OMP_HOOK_PROBE === "1") {
    return [`${PROBES_PATH}: probes started themselves — a probed hook spawned \`make verify\`; fix the probe or the hook`];
  }
  const text = readText(PROBES_PATH);
  if (text === null) return [`${PROBES_PATH}: not found — the pre hooks have no probe table`];
  let table: unknown;
  try {
    table = JSON.parse(text);
  } catch (error) {
    return [`${PROBES_PATH}: not valid JSON — ${error instanceof Error ? error.message : String(error)}`];
  }
  if (!Array.isArray(table)) return [`${PROBES_PATH}: must be a JSON array of probe cases`];

  const issues: string[] = [];
  const perHook = new Map<string, { cases: number; allows: number }>();
  process.env.OMP_HOOK_PROBE = "1";
  try {
    table.forEach((raw: unknown, index: number) => {
      const probe = expand(raw) as Probe;
      const label = `${PROBES_PATH} #${index + 1}${probe?.name ? ` (${probe.name})` : ""}`;
      const unknownKeys = Object.keys((raw ?? {}) as object).filter((key) => !PROBE_KEYS.includes(key));
      if (unknownKeys.length > 0) issues.push(`${label}: unknown field(s) ${unknownKeys.join(", ")}`);
      if (typeof probe?.hook !== "string" || typeof probe.tool !== "string" || typeof probe.input !== "object"
        || (probe.expect !== "block" && probe.expect !== "allow")) {
        issues.push(`${label}: needs hook, tool, input and expect "block" | "allow"`);
        return;
      }
      const entry = perHook.get(probe.hook) ?? { cases: 0, allows: 0 };
      entry.cases += 1;
      if (probe.expect === "allow") entry.allows += 1;
      perHook.set(probe.hook, entry);

      const handler = preHooks.get(probe.hook);
      if (handler === undefined) {
        issues.push(`${label}: hook '${probe.hook}' is not a file under .omp/hooks/pre/`);
        return;
      }
      if (typeof handler === "string") {
        issues.push(`${label}: ${handler}`);
        return;
      }
      const event = { toolName: probe.tool, input: probe.input, ...(probe.cwd === undefined ? {} : { cwd: probe.cwd }) };
      const ctx = {
        ...(probe.cwd === undefined ? {} : { cwd: probe.cwd }),
        sessionManager: { getBranch: () => (probe.turn === undefined ? [] : [{ role: "user", content: probe.turn }]) },
      };
      let verdict: Verdict;
      try {
        verdict = handler(event, ctx) as Verdict;
      } catch (error) {
        issues.push(`${label}: ${probe.hook} threw — ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      const actual = verdict?.block === true ? "block" : "allow";
      if (actual !== probe.expect) {
        const command = String(probe.input.command ?? probe.input.code ?? probe.input.path ?? "").slice(0, 80);
        const why = verdict?.reason ? ` — ${String(verdict.reason).replace(/\s+/g, " ").slice(0, 100)}` : "";
        issues.push(`${label}: ${probe.hook} on ${probe.tool} \`${command}\` expected ${probe.expect}, got ${actual}${why}`);
      }
    });
  } finally {
    delete process.env.OMP_HOOK_PROBE;
  }

  for (const [name, handler] of preHooks) {
    if (typeof handler === "string") issues.push(handler);
    const entry = perHook.get(name);
    if (entry === undefined) issues.push(`${PROBES_PATH}: pre hook '${name}' has no probe case`);
    else if (entry.allows === 0) issues.push(`${PROBES_PATH}: pre hook '${name}' has no case that expects allow`);
  }
  for (const required of REQUIRED_CASES) {
    if (!table.some((raw: unknown) => String((raw as Probe | null)?.name ?? "").startsWith(required))) {
      issues.push(`${PROBES_PATH}: no case named '${required}…' — the table must cover ${REQUIRED_CASES.join(", ")}`);
    }
  }
  return issues;
}

const spec: PostCheck = {
  name: "check-omp-probes",
  check: checkOmpProbes,
  fixHint: "fix the pre hook (or the expectation) so each probe in .omp/hooks/probes.json gets the verdict it names",
  passMessage: "every probe in .omp/hooks/probes.json gets its expected verdict",
  scope: [".omp/hooks/pre", ".omp/hooks/probes.json"],
};

export default function checkOmpProbesHook(pi: ExtensionAPI): void {
  registerPostCheck(pi, spec);
}

runCheckCli(spec);
