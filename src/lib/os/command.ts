// The command look and the child environment every CLI probe and launch share. Its own module
// under lib/, which imports nothing above it, so every layer reaches it with no cycle.
import { spawn } from "node:child_process";
import { delimiter } from "node:path";
import { waitForChild } from "./child_wait.ts";

/** Not TERM: a child ignoring it holds a sync spawn forever; the runtime waits for the exit. */
export const LOOK_KILL_SIGNAL = "SIGKILL";

/** `found` carries the path Bun.which resolved (a relative PATH entry answers relative on Windows,
 *  joined with cwd elsewhere); `absent` is proven: an in-process PATH walk cannot fail to look. */
export type CommandLook = { kind: "found"; path: string } | { kind: "absent" };

export function currentPath(): string {
  return process.env.PATH ?? process.env.Path ?? "";
}

/** Bun.which over `path`: this process's PATH, or the one an installer just changed in the
 *  registry. On Windows it tries .exe, .cmd, .bat, then .com for a bare name, reading no PATHEXT. */
export function findCommand(command: string, path: string = currentPath()): CommandLook {
  const found = Bun.which(command, { PATH: path });
  return found === null ? { kind: "absent" } : { kind: "found", path: found };
}

export function resolveCommand(command: string): string | null {
  const look = findCommand(command);
  return look.kind === "found" ? look.path : null;
}

/** A child's environment: the parent's minus the keys `omit` names, then `extra` on top, with
 *  PATH replaced by `path` (the registry-refreshed one after a Windows install) or led by
 *  `leadPath`. `omit` sees each key upper-cased, since Windows env names are case-insensitive and a
 *  scrub of `CODEX_HOME` must catch an inherited `Codex_Home` too; for the same reason a PATH
 *  override and every `extra` key drop every inherited casing first: a Windows child keeps one
 *  casing of a key, and the runtime's pick could be the inherited one (an inherited
 *  `NPM_CONFIG_CACHE` over the `npm_config_cache` set here). */
export function childEnv(
  opts: {
    path?: string;
    leadPath?: readonly string[];
    extra?: Record<string, string>;
    omit?: (upperKey: string) => boolean;
  } = {},
): Record<string, string> {
  const { path, leadPath = [], extra, omit } = opts;
  const overridesPath = path !== undefined || leadPath.length > 0;
  const replaced = new Set(Object.keys(extra ?? {}).map((key) => key.toUpperCase()));
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (overridesPath && upper === "PATH") continue;
    if (replaced.has(upper)) continue;
    if (omit?.(upper)) continue;
    out[key] = value;
  }
  if (overridesPath) out.PATH = [...leadPath, path ?? currentPath()].join(delimiter);
  if (extra) Object.assign(out, extra);
  return out;
}

export interface CapturedRun {
  exitCode: number;
  stdout: string;
  launchFailed?: true;
}

/** Never rejects. A completed run carries the child's own exit code; a look that never completed
 *  (ENOENT, the timeout's kill, an exit the runtime lost) maps to exit 1, the same code many scans
 *  use for a real "ran, found nothing", so that case also carries `launchFailed`. */
export async function runCaptured(
  file: string,
  args: readonly string[],
  opts: { timeoutMs: number; env?: Record<string, string | undefined> },
): Promise<CapturedRun> {
  // `windowsHide` keeps a no-console Windows parent from flashing a console window.
  const child = spawn(file, args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: opts.env,
    timeout: opts.timeoutMs,
    killSignal: LOOK_KILL_SIGNAL,
  });
  const { end, stdout } = await waitForChild(child, { timeoutMs: opts.timeoutMs });
  if (end.kind === "exited" && end.code !== null) return { exitCode: end.code, stdout };
  return { exitCode: 1, stdout, launchFailed: true };
}

/** runCaptured's shape; a test's fake may ignore `opts`. */
export type ScanExec = (
  file: string,
  args: string[],
  opts: { timeoutMs: number; env?: Record<string, string | undefined> },
) => Promise<CapturedRun>;
