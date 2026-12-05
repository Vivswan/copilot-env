// Which published version the float targets: the newest stable release past the cooldown,
// clamped to the configured bounds; a candidate declaring npm lifecycle scripts is refused, never
// silently swapped for an older one.
import { versionLessThan } from "../../lib/text/semver.ts";
import { configSetCommand } from "../../store/env_config.ts";
import { formatReleaseAge, PROXY_VERSION_ENV, type ProjectConfig } from "./policy.ts";
import type { ProxyRegistryDoc } from "./registry.ts";
import { PROXY_PACKAGE_NAME } from "./version.ts";

/** `pinned` is only minted by the pin path; `selectProxyVersion` returns the other three. */
export type ProxySelection =
  | { kind: "pinned"; version: string }
  | { kind: "resolved"; version: string; publishedAtMs: number; reason: string }
  | { kind: "refused"; version: string; lifecycleScripts: string[]; reason: string }
  | { kind: "unavailable"; reason: string };

export type RegistrySelection = Exclude<ProxySelection, { kind: "pinned" }>;

/** A plain `x.y.z` release: no `v`, no prerelease or build suffix. */
function isStableVersion(v: string): boolean {
  return /^\d+\.\d+\.\d+$/.test(v);
}

/** The newest stable version published at or before `nowMs - minimumAgeMs`; isStableVersion skips
 *  prereleases and the packument's bookkeeping keys. */
export function pickAgedVersion(
  publishedAtMs: ReadonlyMap<string, number>,
  minimumAgeMs: number,
  nowMs: number,
): string | null {
  const cutoff = nowMs - minimumAgeMs;
  let best: string | null = null;
  for (const [version, published] of publishedAtMs) {
    if (!isStableVersion(version)) continue;
    if (published > cutoff) continue;
    if (best === null || versionLessThan(best, version)) best = version;
  }
  return best;
}

/** A candidate that declares lifecycle scripts is `refused`, never silently swapped for an older
 *  one: the window or a reviewed pin is the escape hatch, not an implicit downgrade. */
export function selectProxyVersion(
  doc: ProxyRegistryDoc,
  config: ProjectConfig,
  cooldownSeconds: number,
  nowMs: number,
): RegistrySelection {
  const publishedAtMs = new Map<string, number>();
  for (const release of doc.releases.values()) {
    publishedAtMs.set(release.version, release.publishedAtMs);
  }
  const aged = pickAgedVersion(publishedAtMs, cooldownSeconds * 1000, nowMs);

  let candidate: string;
  let reason: string;
  if (aged === null) {
    candidate = config.proxyMinVersion;
    reason = `no ${formatReleaseAge(cooldownSeconds)} release -> floor ${config.proxyMinVersion}`;
  } else if (versionLessThan(aged, config.proxyMinVersion)) {
    candidate = config.proxyMinVersion;
    reason = `${aged} < floor ${config.proxyMinVersion}`;
  } else if (config.proxyMaxVersion !== null && versionLessThan(config.proxyMaxVersion, aged)) {
    candidate = config.proxyMaxVersion;
    reason = `${aged} > ceiling ${config.proxyMaxVersion}`;
  } else {
    candidate = aged;
    reason = `latest >=${formatReleaseAge(cooldownSeconds)} release ${aged}`;
  }

  const release = doc.releases.get(candidate);
  if (release === undefined) {
    return {
      kind: "unavailable",
      reason: `target ${candidate} (${reason}) is not published in the npm registry`,
    };
  }
  if (release.lifecycleScripts.length > 0) {
    return {
      kind: "refused",
      version: candidate,
      lifecycleScripts: release.lifecycleScripts,
      reason: reason,
    };
  }
  return {
    kind: "resolved",
    version: candidate,
    publishedAtMs: release.publishedAtMs,
    reason: reason,
  };
}

export function refusalMessage(sel: Extract<ProxySelection, { kind: "refused" }>): string {
  return (
    `${PROXY_PACKAGE_NAME}@${sel.version} declares npm lifecycle scripts (${sel.lifecycleScripts.join(
      ", ",
    )}), ` +
    `which never run in the proxy home's install and would misbehave silently; refusing it. ` +
    `Review the release, then pin it (${PROXY_VERSION_ENV} or \`${configSetCommand(
      "daemon.version",
      "<version>",
    )}\`) ` +
    `or cap PROXY_MAX_VERSION in copilot-env.config below it.`
  );
}
