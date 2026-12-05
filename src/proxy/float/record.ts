// resolved-version.json and the looks over the install tree beside it: the tree in place is
// the version that runs, and the record lends its resolution time when it names that version.
import { join } from "node:path";
import * as v from "valibot";
import * as fs from "../../lib/fs/facade.ts";
import { readTextOrNull } from "../../lib/fs/facade.ts";
import { caught } from "../../lib/terminal/message.ts";
import { proxyInstallDir, renderProxyManifest, resolvedVersionFile } from "./home.ts";
import { type FloatContext, isExactVersion, logger } from "./policy.ts";
import { DAEMON_SHIM_DEPENDENCIES } from "./shims.ts";
import { installedProxyPackage, PROXY_PACKAGE_NAME } from "./version.ts";

export interface ResolvedVersionRecord {
  version: string;
  resolvedAtMs: number;
}

const RECORD_SCHEMA = v.object({
  version: v.pipe(v.string(), v.check(isExactVersion)),
  resolved_at_ms: v.pipe(v.number(), v.finite(), v.minValue(0)),
});

/** Malformed reads as null, the caller's "install needed" path: a corrupt record must never brick.
 */
export function readResolvedVersionRecord(rootHome: string): ResolvedVersionRecord | null {
  const text = readTextOrNull(resolvedVersionFile(rootHome));
  if (text === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = v.safeParse(RECORD_SCHEMA, raw);
  if (!parsed.success) return null;
  return { version: parsed.output.version, resolvedAtMs: parsed.output.resolved_at_ms };
}

export function writeResolvedVersionRecord(rootHome: string, version: string, nowMs: number): void {
  const record = { version: version, resolved_at_ms: nowMs };
  fs.writeText(resolvedVersionFile(rootHome), `${JSON.stringify(record, null, 2)}\n`, {
    secretKeys: [],
  });
}

/** "unproven" is a look that FAILED (a file this process could not read). A string union rather
 *  than a boolean so no call site can flatten it by truthiness. */
export type InstallLook = "resolves" | "missing" | "unproven";

/**
 * Whether `dir` is a complete install for `version` (null: the shims-only tree): this build's
 * manifest for it, the proxy's own manifest at that version naming an entry file on disk, and
 * every shim package present. The float verifies a staged tree with it before the swap, so for
 * the tree in place it is a sanity read of a tree that already passed; health and the spawn read
 * through floatedProxyEntry.
 */
export function treeLook(dir: string, version: string | null): InstallLook {
  const manifest = fs.readTextResult(join(dir, "package.json"));
  if (manifest.kind === "unreadable") return "unproven";
  if (manifest.kind !== "text" || manifest.text !== renderProxyManifest(version)) return "missing";
  if (version !== null) {
    const installed = installedProxyPackage(dir);
    if (installed === null || installed.version !== version || !fs.exists(installed.entry)) {
      return "missing";
    }
  }
  return shimDependenciesInstalled(dir) ? "resolves" : "missing";
}

export function installResolves(ctx: FloatContext, version: string): InstallLook {
  return treeLook(proxyInstallDir(ctx.rootHome), version);
}

/** Every package the preload shims import, present in `dir`'s node_modules. */
export function shimDependenciesInstalled(dir: string): boolean {
  return DAEMON_SHIM_DEPENDENCIES.every((name) =>
    fs.exists(join(dir, "node_modules", name, "package.json")),
  );
}

/** The version the tree in place holds, when it holds it complete (treeLook for the version its own
 *  package names): the one truth for what runs. Null for no tree, an incomplete one, or one this
 *  process cannot read. */
export function installedTreeVersion(dir: string): string | null {
  const version = installedProxyPackage(dir)?.version ?? null;
  if (version === null) return null;
  return treeLook(dir, version) === "resolves" ? version : null;
}

/** The daemon's floated entry: the install tree in place, complete for the version its own package
 *  names. Null is "nothing floated to run": no tree, or one not complete (the float gate ahead of
 *  every start reinstalls it). The ONE verifier health and the spawn share; the record plays no
 *  part, so a record the swap outran, or one this process could not write, never hides a runnable
 *  tree. */
export function floatedProxyEntry(
  rootHome: string,
): { version: string; entry: string; nodeModules: string } | null {
  const dir = proxyInstallDir(rootHome);
  const version = installedTreeVersion(dir);
  if (version === null) return null;
  const installed = installedProxyPackage(dir);
  if (installed === null) return null;
  return { version, entry: installed.entry, nodeModules: join(dir, "node_modules") };
}

/** Every record write the float makes, best effort: the tree in place is what runs whether or not
 *  the record can say so (every reader takes the version from the tree, resolutionInPlace), so a
 *  record this process cannot write is named and never stops the float. False when it failed. */
export function recordResolution(rootHome: string, version: string, atMs: number): boolean {
  try {
    writeResolvedVersionRecord(rootHome, version, atMs);
    return true;
  } catch (e) {
    logger.warn(
      caught(
        e,
        (message) =>
          `the install holds ${PROXY_PACKAGE_NAME}@${version}, but could not write ${resolvedVersionFile(rootHome)}: ${message}; the install is the version that runs`,
      ),
    );
    return false;
  }
}

/** The resolution as every float decision reads it: a complete tree in place IS the version, and
 *  the record lends its time when it names that version (else the time is unknown, 0, so the next
 *  look re-checks); with no complete tree, the record alone, which the looks then judge. */
export function resolutionInPlace(ctx: FloatContext): ResolvedVersionRecord | null {
  const record = readResolvedVersionRecord(ctx.rootHome);
  const inPlace = installedTreeVersion(proxyInstallDir(ctx.rootHome));
  if (inPlace === null) return record;
  return { version: inPlace, resolvedAtMs: record?.version === inPlace ? record.resolvedAtMs : 0 };
}

function warnInstallUnverified(version: string): void {
  logger.warn(
    `could not verify the ${PROXY_PACKAGE_NAME}@${version} install (its manifest could not be read); keeping it`,
  );
}

/** The one notion of "a usable installed proxy" every keep and fallback path shares. An UNPROVEN
 *  look keeps the record too: the null arm feeds destructive recoveries, and a genuinely broken
 *  install still fails honestly at daemon launch. */
/** The version a failed or refused float keeps: the tree in place (resolutionInPlace), or a record
 *  whose tree could not be verified (an unreadable manifest keeps too, rather than reinstalling
 *  over a possibly-working install). Null when nothing complete stands. */
export function usableRecord(ctx: FloatContext): ResolvedVersionRecord | null {
  const resolution = resolutionInPlace(ctx);
  if (resolution === null) return null;
  const look = installResolves(ctx, resolution.version);
  if (look === "unproven") {
    warnInstallUnverified(resolution.version);
    return resolution;
  }
  return look === "resolves" ? resolution : null;
}
