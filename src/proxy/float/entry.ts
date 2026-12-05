// Which proxy the daemon runs, resolved once per launch: a `COPILOT_API_ENTRY` file, the floated
// install, or the checkout's own copy.
import { join, resolve } from "node:path";
import { resolveRootHome } from "../../store/paths.ts";
import { proxyHome, proxyInstallDir } from "./home.ts";
import { floatedProxyEntry } from "./record.ts";
import { installedProxyPackage } from "./version.ts";

/**
 * Every form carries what the spawn derives from the same resolution as the entry: `proxyHome`,
 * the daemon's cwd, and `nodeModules`, where NODE_PATH points the preload shims' imports (the
 * install tree install.ts verified and swapped in), so the argv and the environment can
 * never come from two resolutions.
 */
interface EntryHome {
  readonly proxyHome: string;
  readonly nodeModules: string;
}

export type CopilotApiEntry =
  /** The `COPILOT_API_ENTRY` override: run this file, resolve nothing. */
  | ({ readonly kind: "file"; readonly path: string } & EntryHome)
  /** The float's recorded version, installed complete in the proxy home. */
  | ({ readonly kind: "floated"; readonly version: string; readonly path: string } & EntryHome)
  /** The checkout's own node_modules copy (bun install puts it there), with no float record to
   *  pin a version; a compiled install has no such copy. */
  | ({ readonly kind: "package"; readonly path: string } & EntryHome)
  /** Nothing to run: no record whose install is present, no checkout copy. The floor gate
   *  (judgeProxyFloor in floor.ts) refuses it before any spawn. */
  | ({ readonly kind: "unresolved" } & EntryHome);

/** An entry the daemon can run: what the floor gate hands to the spawn. */
export type RunnableEntry = Exclude<CopilotApiEntry, { kind: "unresolved" }>;

/**
 * `COPILOT_API_ENTRY` is the escape hatch: CI points `start` at a fake proxy so the daemon lifecycle
 * runs without GitHub Copilot auth. A record whose install is gone falls through to the checkout
 * copy rather than naming a file that is not there: the float gate ahead of every daemon start
 * (proxyFloatVerifyStatus) is what reinstalls it.
 */
export function resolveCopilotApiEntry(): CopilotApiEntry {
  const rootHome = resolveRootHome();
  const home: EntryHome = {
    proxyHome: proxyHome(rootHome),
    nodeModules: join(proxyInstallDir(rootHome), "node_modules"),
  };
  // Resolved against the CALLER's cwd here: the daemon's own cwd is the proxy home.
  const override = process.env.COPILOT_API_ENTRY?.trim();
  if (override) return { kind: "file", path: resolve(override), ...home };
  const floated = floatedProxyEntry(rootHome);
  if (floated !== null) {
    return { kind: "floated", version: floated.version, path: floated.entry, ...home };
  }
  const checkout = installedProxyPackage();
  if (checkout !== null) return { kind: "package", path: checkout.entry, ...home };
  return { kind: "unresolved", ...home };
}

/** `run` first, the runtime flags after it (bun reads them nowhere before `run`). `--no-env-file`
 *  keeps a `.env` out of the daemon's environment and `--no-install` keeps a missing import a
 *  launch failure instead of a download: the proxy home's install is the one source of modules. */
export function copilotApiArgv(
  subArgs: readonly string[],
  preloadFlags: readonly string[],
  entry: RunnableEntry,
): string[] {
  return ["run", "--no-env-file", "--no-install", ...preloadFlags, entry.path, ...subArgs];
}
