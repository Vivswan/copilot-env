// The proxy freshness and floor gate `agent start` runs before any spawn: the float is
// best-effort, the floor a hard contract.
import { consola } from "consola";
import { assertNever } from "../../lib/errors/assert.ts";
import { rootMode } from "../../lib/self/root.ts";
import { caught, rethrown, ScannableError } from "../../lib/terminal/message.ts";
import { type CopilotApiEntry, type RunnableEntry, resolveCopilotApiEntry } from "./entry.ts";
import { floatProxy } from "./float.ts";
import { ensureShimDependencies } from "./install.ts";
import { type ProjectConfig, type ProxyFloatDeps, readProjectConfig } from "./policy.ts";
import { proxyFloatVerifyStatus } from "./verify.ts";
import { installedProxyVersion, PROXY_PACKAGE_NAME, proxyVersionFloorStatus } from "./version.ts";

/** null when the version cannot be known ahead of the launch: nothing resolved, or a file override
 *  that runs whatever the file is (the CI fake has no version at all). */
export function entryProxyVersion(entry: CopilotApiEntry): string | null {
  switch (entry.kind) {
    case "floated":
      return entry.version;
    case "package":
      return installedProxyVersion();
    case "file":
    case "unresolved":
      return null;
    default:
      return assertNever(entry);
  }
}

/**
 * Runs INSIDE the start lock (withStartLock, held by its one caller in commands/run/start.ts) so two
 * concurrent starts never re-warm the float's cache over each other, and BEFORE spawnConfiguredDaemon,
 * which runs the entry judged here. The float is best-effort (offline keeps what is cached), but the
 * floor is a hard contract: fail-closed, before disturbing any running daemon. A `COPILOT_API_ENTRY`
 * override skips both: it runs a file we did not resolve or version. Because the gate runs ahead of
 * the cleanup, the float never swaps under the daemon that is still running (install.ts
 * runningDaemon): the caller runs the gate once more after the cleanup stopped it. `deps` are the
 * float's seams (the registry fetch, the installer), for the tests.
 */
export async function ensureProxyFloor(deps: ProxyFloatDeps = {}): Promise<RunnableEntry> {
  const preflight = resolveCopilotApiEntry();
  if (preflight.kind === "file") {
    // The shims' packages come from the proxy home on a compiled install; a checkout resolves
    // them from its own node_modules, so it installs nothing for a file entry.
    if (rootMode().kind === "compiled") await ensureShimDependencies(deps);
    return preflight;
  }

  const status = await proxyFloatVerifyStatus(deps);
  if (!status.upToDate) {
    consola.info(status.message);
    try {
      await floatProxy(deps);
    } catch (e) {
      consola.warn(
        caught(
          e,
          (message) => `proxy float failed (${message}); checking what is already available`,
        ),
      );
    }
  }

  // A successful float just wrote the record and the install, which moves the entry from the
  // checkout fallback to the floated version.
  return judgeProxyFloor();
}

/** The start preview's floor gate, at the point in the order the live gate holds: the verify look
 *  (read-only) and the same judgment of the resolved entry, without the float that would install
 *  into the real proxy home. A refusal is the live gate's, word for word. */
export async function previewProxyFloor(): Promise<void> {
  if (resolveCopilotApiEntry().kind === "file") return;
  const status = await proxyFloatVerifyStatus();
  if (!status.upToDate) consola.info(status.message);
  judgeProxyFloor();
}

function judgeProxyFloor(): RunnableEntry {
  const entry = resolveCopilotApiEntry();
  const version = entryProxyVersion(entry);
  if (entry.kind === "unresolved" || version === null) {
    throw new ScannableError({
      headline: `${PROXY_PACKAGE_NAME} is not resolved or installed.`,
      lead: "Fix:",
      actions: [["agent start", "re-run online to float it"]],
    });
  }
  let config: ProjectConfig;
  try {
    config = readProjectConfig();
  } catch (e) {
    throw rethrown(
      e,
      (message) => `could not read the proxy floor from copilot-env.config: ${message}`,
    );
  }
  const floorStatus = proxyVersionFloorStatus(version, config);
  if (!floorStatus.ok && floorStatus.reason === "belowFloor") {
    throw new ScannableError({
      headline: `${PROXY_PACKAGE_NAME} ${floorStatus.version} is below the required ${floorStatus.floor} floor.`,
      evidence: [
        "a likely failed proxy float (offline?)",
        "or every agent wired Direct, the float skipped",
      ],
      lead: "Pick one:",
      actions: [
        ["agent start", "re-run online to float the proxy"],
        ["COPILOT_API_VERSION=<version>", "set a known-good release"],
        ["agent init --proxy", "rewire an agent to the proxy first"],
      ],
    });
  }
  return entry;
}
