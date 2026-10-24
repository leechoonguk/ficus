/**
 * Project root and tree-walk exclusions — facts every hook shares.
 *
 * The root comes from **this file's location**, never from the session's working
 * directory. A session opened in a sibling project can load this project's hooks
 * (and the other way round); a root derived from the cwd then judges the
 * sibling's files by this project's policy, blocks writes that are not ours, and
 * puts state files in the wrong tree. The hooks live in `<root>/.omp/hooks/lib/`,
 * so the root is three levels up. `check-omp-hooks` enforces that no other hook,
 * lib or extension reads the session's working directory for a root.
 *
 * A cwd is still useful as a *location*: where a relative tool path resolves
 * (`toolPath`) and where a shell command runs (`commandRunsOutsideProject`).
 * Neither makes it a root.
 */

// @ts-expect-error — Node builtin, not project-compiled
import { realpathSync } from "node:fs";
// @ts-expect-error — Node builtin, not project-compiled
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
// @ts-expect-error — Node builtin, not project-compiled
import { fileURLToPath } from "node:url";

/** Existing paths resolve through symlinks; a missing one on its deepest existing parent (macOS `/tmp` → `/private/tmp`). */
export function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(canonical(parent), basename(path));
  }
}

/** This project's root: three levels above this file (`.omp/hooks/lib/`), symlinks resolved. */
export const projectRoot: string = canonical(fileURLToPath(new URL("../../..", import.meta.url)));

/** Whether an absolute path is the project root or below it. Compared as real paths, never as string prefixes. */
export function isInsideProject(absPath: string): boolean {
  const rel: string = relative(projectRoot, canonical(resolve(absPath)));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * The absolute form of a path a tool call names. A relative path resolves against
 * the event's own cwd; without one, against the project root. The session's cwd
 * (`process.cwd()`) is never consulted: it may belong to another project.
 */
export function toolPath(path: string, event: unknown): string {
  const cwd = (event as { cwd?: unknown } | null | undefined)?.cwd;
  const base = typeof cwd === "string" && isAbsolute(cwd) ? cwd : projectRoot;
  return isAbsolute(path) ? resolve(path) : resolve(base, path);
}

/**
 * The event with the handler context's cwd added when the event carries none — where the
 * tool actually runs, which `toolPath` and `commandRunsOutsideProject` read. The context's
 * cwd is read only here, inside a try (a throwing read must not kill the tool call), and is
 * never a root.
 */
export function eventWithCwd(event: unknown, ctx: unknown): unknown {
  try {
    const own = (event as { cwd?: unknown } | null | undefined)?.cwd;
    const cwd = typeof own === "string" && own !== "" ? own : (ctx as { cwd?: unknown } | null | undefined)?.cwd;
    return { ...(event as object), cwd };
  } catch {
    return event;
  }
}

/**
 * True when a shell or eval command runs somewhere outside this project: the call's own
 * `input.cwd`, else the cwd `source` (the event or the extension context) carries. Such a
 * command belongs to another project's policy. Unknown location: false (judge it).
 */
export function commandRunsOutsideProject(input: Record<string, unknown> | undefined, source: unknown): boolean {
  const sourceCwd = (source as { cwd?: unknown } | null | undefined)?.cwd;
  const where = typeof input?.cwd === "string" && input.cwd !== "" ? input.cwd : sourceCwd;
  return typeof where === "string" && where !== "" && !isInsideProject(toolPath(where, source));
}

/** Directories a tree walk skips — not ours (submodules, the downloaded Go toolchain) or generated. */
export const WALK_EXCLUDES: Record<string, true> = {
  ".git": true,
  ".cache": true,
  "third_party": true,
  "bin": true,
  "dist": true,
  "node_modules": true,
};
