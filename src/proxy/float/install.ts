// Every install happens in a sibling stage, is verified, and is swapped in by rename, so
// `<rootHome>/proxy/install/` is only ever a complete tree; a running daemon keeps the swap waiting.
import { basename, join } from "node:path";
import * as fs from "../../lib/fs/facade.ts";
import { caught, scannable } from "../../lib/terminal/message.ts";
import { allDaemonHomes, DEFAULT_PROFILE_DIR } from "../../store/paths.ts";
import {
  agentStartCommand,
  agentStopCommand,
  type Profile,
  parseProfileName,
} from "../../store/profile.ts";
import { daemonLockHold } from "../daemon/daemon_lock.ts";
import {
  installCacheDir,
  proxyBunCacheDir,
  proxyInstallDir,
  renderDaemonBunfig,
  renderProxyManifest,
  retiredDir,
  stagingDir,
} from "./home.ts";
import {
  type FloatContext,
  floatContext,
  logger,
  type ProxyFloatDeps,
  resolveMinimumReleaseAgeSeconds,
} from "./policy.ts";
import {
  installedTreeVersion,
  readResolvedVersionRecord,
  recordResolution,
  shimDependenciesInstalled,
  treeLook,
} from "./record.ts";
import { PROXY_PACKAGE_NAME } from "./version.ts";

/** A swap that died between its two renames left the tree aside: put it back before anything
 *  judges the install dir, so every float entry runs this first (the looks that decide whether to
 *  install at all read the tree in place, and a refusal path may never install). Then the record
 *  follows the tree: one that names another version keeps its resolution time; none at all (a
 *  write the swap outran) gets the tree's version with no known time, so the next verify look
 *  re-checks; one this process cannot write is named and left. Debris goes last and best-effort: the stage of an interrupted attempt, and a
 *  retired tree still beside a complete one (kept only until the record was written), neither of
 *  which may stand between the tree and a record that agrees with it. */
export function recoverInterruptedSwap(rootHome: string): void {
  const current = proxyInstallDir(rootHome);
  const retired = retiredDir(rootHome);
  if (!fs.exists(current) && fs.exists(retired)) fs.rename(retired, current);
  const record = readResolvedVersionRecord(rootHome);
  const inPlace = installedTreeVersion(current);
  if (inPlace !== null && record?.version !== inPlace) {
    if (recordResolution(rootHome, inPlace, record?.resolvedAtMs ?? 0)) {
      logger.info(
        record === null
          ? `no record, but the install holds ${PROXY_PACKAGE_NAME}@${inPlace}: the record now names it`
          : `the record named ${PROXY_PACKAGE_NAME}@${record.version} but the install holds ${inPlace}: the record now follows the install`,
      );
    }
  }
  removeDebris(stagingDir(rootHome));
  removeDebris(retired);
}

/** Best effort: a removal the OS refuses (an open handle on Windows) is debris the next float entry
 *  sweeps; it never blocks the tree in place or its record. */
function removeDebris(dir: string): void {
  try {
    fs.rm(dir, { recursive: true, force: true });
  } catch (e) {
    logger.warn(caught(e, (message) => `could not remove ${dir} yet: ${message}`));
  }
}

/**
 * Everything happens in the stage, so a failure before the swap leaves the tree in place runnable.
 * The lock rides along only when the manifest is unchanged: `--frozen-lockfile` then moves no
 * transitive pin and the cache serves the reinstall offline. `version` null builds the shims-only
 * tree.
 */
export function installIntoProxyHome(
  ctx: FloatContext,
  version: string | null,
  cooldownSeconds: number,
): boolean {
  const rootHome = ctx.rootHome;
  const current = proxyInstallDir(rootHome);
  const next = stagingDir(rootHome);
  try {
    recoverInterruptedSwap(rootHome);
    fs.mkdir(next);
    const manifest = renderProxyManifest(version);
    const inPlace = fs.readTextResult(join(current, "package.json"));
    const frozen =
      inPlace.kind === "text" && inPlace.text === manifest && fs.exists(join(current, "bun.lock"));
    if (frozen) fs.copyFile(join(current, "bun.lock"), join(next, "bun.lock"));
    fs.writeText(join(next, "package.json"), manifest, { secretKeys: [] });
    fs.writeText(join(next, "bunfig.toml"), renderDaemonBunfig(cooldownSeconds), {
      secretKeys: [],
    });
    const result = ctx.runner(["install", ...(frozen ? ["--frozen-lockfile"] : [])], {
      cwd: next,
      env: { BUN_BE_BUN: "1", BUN_INSTALL_CACHE_DIR: installCacheDir(rootHome, version) },
    });
    if (result.status !== 0) {
      if (result.stderr.trim()) logger.warn(result.stderr.trimEnd());
      return false;
    }
    if (treeLook(next, version) !== "resolves") {
      logger.warn(
        `bun install reported success, but ${next} is not a complete install; not using it`,
      );
      return false;
    }
    const running = runningDaemon(rootHome);
    if (running !== null) {
      logger.warn(
        scannable({
          headline: "not swapping in the new install: a daemon runs from the one in place.",
          evidence: [running.holder],
          lead: "Then:",
          actions: [
            [agentStopCommand(running.profile), "stop that daemon"],
            [
              agentStartCommand(running.profile),
              "start it again; the float swaps the new install in first",
            ],
          ],
        }),
      );
      return false;
    }
    swapInstallDir(rootHome);
    // The record follows the swap, and the retired tree stays beside the new one until it has: a
    // record this process cannot write leaves the tree as the version that runs (every reader takes
    // the version from the tree), and the next float entry rewrites the record from it.
    const recorded = version === null || recordResolution(rootHome, version, ctx.nowMs);
    if (recorded) removeDebris(retiredDir(rootHome));
    pruneCaches(rootHome, installCacheDir(rootHome, version));
    return true;
  } catch (e) {
    logger.warn(caught(e, (message) => `could not install into ${next}: ${message}`));
    return false;
  } finally {
    fs.rm(next, { recursive: true, force: true });
  }
}

/** A daemon of this root home still running from the tree in place: on POSIX it would lazily import
 *  from the new tree after a swap, on Windows the rename itself fails on its open handles, so the
 *  swap waits until the daemon is gone (`agent stop`; `agent start` runs the floor gate before it
 *  stops daemons and once more after, so a start that replaces the daemon lands the update in that
 *  start). Judged by THIS root home's daemon locks, the liveness signal every stop path reads; a
 *  lock this process cannot read counts as running, since the swap is the irreversible step. */
function runningDaemon(rootHome: string): { holder: string; profile: Profile } | null {
  for (const home of allDaemonHomes(rootHome)) {
    const hold = daemonLockHold(home);
    const name = basename(home);
    const profile = name === DEFAULT_PROFILE_DIR ? null : parseProfileName(name);
    if (hold.kind === "held") return { holder: `pid ${hold.pid ?? "unknown"}, ${home}`, profile };
    if (hold.kind === "unreadable")
      return { holder: `an unreadable daemon.lock in ${home}`, profile };
  }
  return null;
}

/** The retired tree is renamed aside and left there until the record is written (removeDebris in
 *  installIntoProxyHome); a second rename that fails puts the old tree straight back, so the install
 *  dir never stays empty. */
function swapInstallDir(rootHome: string): void {
  const current = proxyInstallDir(rootHome);
  const next = stagingDir(rootHome);
  const retired = retiredDir(rootHome);
  const hadCurrent = fs.exists(current);
  if (hadCurrent) fs.rename(current, retired);
  try {
    fs.rename(next, current);
  } catch (e) {
    if (hadCurrent) fs.rename(retired, current);
    throw e;
  }
}

/** Every other version's cache goes once an install completed: bun's caches are content-addressed
 *  and keep every tarball they ever fetched, so a superseded version's would otherwise stay behind
 *  for good. Best effort throughout: the install is already in place, so a cache the OS will not
 *  remove is named and left, never a failed install. */
function pruneCaches(rootHome: string, keep: string): void {
  let entries: string[];
  try {
    entries = fs.readdir(proxyBunCacheDir(rootHome));
  } catch {
    return;
  }
  for (const name of entries) {
    const dir = join(proxyBunCacheDir(rootHome), name);
    if (dir === keep) continue;
    try {
      fs.rm(dir, { recursive: true, force: true });
    } catch (e) {
      logger.warn(
        caught(e, (message) => `could not remove the superseded cache ${dir} yet: ${message}`),
      );
    }
  }
}

/**
 * A daemon whose entry is a file of its own (COPILOT_API_ENTRY) skips the float, but its preload
 * shims still import the packages only an install puts in the proxy home: on a compiled install
 * nothing else holds them (a checkout resolves them from its own node_modules). Installs them
 * alone, once; the next real float's tree supersedes it.
 */
export async function ensureShimDependencies(deps: ProxyFloatDeps = {}): Promise<void> {
  const ctx = floatContext(deps);
  recoverInterruptedSwap(ctx.rootHome);
  if (shimDependenciesInstalled(proxyInstallDir(ctx.rootHome))) return;
  const cooldownSeconds = deps.cooldownSeconds ?? resolveMinimumReleaseAgeSeconds();
  logger.info(`installing the daemon shims' dependencies into ${proxyInstallDir(ctx.rootHome)}`);
  if (!installIntoProxyHome(ctx, null, cooldownSeconds)) {
    throw new Error(
      `could not install the daemon shims' dependencies into ${proxyInstallDir(ctx.rootHome)} (offline?)`,
    );
  }
}
