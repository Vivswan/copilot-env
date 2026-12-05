// The proxy float: `<rootHome>/proxy/install/` is built in a sibling stage, verified, and swapped
// in, so it is only ever a complete install and the one truth for the version that runs (the
// spawn, entry.ts, and health read it); resolved-version.json is a cache the
// installed tree overrides.
//
// bun runs no npm lifecycle scripts for a dependency it does not trust, so a target declaring
// them would misbehave silently at runtime: the default float refuses it, an explicit pin
// (COPILOT_API_VERSION, `daemon.version`) installs it with a warning. The cooldown is the proxy
// home's bunfig `[install] minimumReleaseAge`, so transitive deps get the window too.
import { assertNever } from "../../lib/errors/assert.ts";
import { errMessage } from "../../lib/errors/error.ts";
import { caught, rethrown } from "../../lib/terminal/message.ts";
import { installIntoProxyHome, recoverInterruptedSwap } from "./install.ts";
import {
  type FloatContext,
  floatContext,
  formatReleaseAge,
  isExactVersion,
  logger,
  PROXY_VERSION_ENV,
  type ProxyFloatDeps,
  resolveMinimumReleaseAgeSeconds,
  resolveProxyVersionOverride,
} from "./policy.ts";
import {
  type InstallLook,
  installResolves,
  type ResolvedVersionRecord,
  recordResolution,
  resolutionInPlace,
  usableRecord,
} from "./record.ts";
import { fetchRegistryDoc, type ProxyRegistryDoc } from "./registry.ts";
import { type ProxySelection, refusalMessage, selectProxyVersion } from "./select.ts";
import {
  PROXY_PACKAGE_NAME,
  proxyVersionBoundsStatus,
  proxyVersionFloorStatus,
} from "./version.ts";

function recordFloatResolution(ctx: FloatContext, version: string): void {
  recordResolution(ctx.rootHome, version, ctx.nowMs);
}

/** On a failed install (false) the caller decides what is kept; the install wrote the record. */
function installVersion(ctx: FloatContext, version: string, cooldownSeconds: number): boolean {
  if (!installIntoProxyHome(ctx, version, cooldownSeconds)) return false;
  logger.success(`now using ${PROXY_PACKAGE_NAME}@${version}`);
  return true;
}

function installFailure(
  ctx: FloatContext,
  version: string,
  kept: ResolvedVersionRecord | null,
): Error {
  return new Error(
    `could not install ${PROXY_PACKAGE_NAME}@${version} (offline?); recorded ${
      kept?.version ?? "none"
    } < floor ${ctx.config.proxyMinVersion}`,
  );
}

/** The pin BYPASSES the refusal, so it only warns; the doc may be absent when the registry is
 *  unreachable. */
function warnPinnedLifecycleScripts(doc: ProxyRegistryDoc | null, version: string): void {
  const scripts = doc?.releases.get(version)?.lifecycleScripts ?? [];
  if (scripts.length > 0) {
    logger.warn(
      `pinned ${PROXY_PACKAGE_NAME}@${version} declares npm lifecycle scripts (${scripts.join(
        ", ",
      )}); they will NOT run in the proxy home's install`,
    );
  }
}

async function handlePinnedOverride(ctx: FloatContext, override: string): Promise<void> {
  let target = override;
  let doc: ProxyRegistryDoc | null = null;

  if (isExactVersion(override)) {
    // The tree in place is judged for the pin itself. Only a PROVEN "resolves" earns the fast
    // path; an unproven look falls through to the non-destructive re-warm.
    if (installResolves(ctx, override) === "resolves") {
      recordFloatResolution(ctx, override);
      logger.success(`up to date: ${PROXY_PACKAGE_NAME}@${override} pinned; no install`);
      return;
    }
    try {
      doc = await fetchRegistryDoc(ctx.fetchLike);
    } catch {
      doc = null; // the scripts warning is best-effort
    }
  } else {
    try {
      doc = await fetchRegistryDoc(ctx.fetchLike);
    } catch (e) {
      const kept = usableRecord(ctx);
      if (kept !== null) {
        logger.warn(
          caught(
            e,
            (message) =>
              `could not resolve the '${override}' tag pin (${message}); keeping ${PROXY_PACKAGE_NAME}@${kept.version}`,
          ),
        );
        return;
      }
      throw rethrown(
        e,
        (message) =>
          `failed to resolve ${PROXY_PACKAGE_NAME}@${override} (pinned via ${PROXY_VERSION_ENV}): ${message}`,
      );
    }
    const tagged = doc.distTags[override];
    if (tagged === undefined) {
      throw new Error(
        `the '${override}' tag does not exist for ${PROXY_PACKAGE_NAME} (pinned via ${PROXY_VERSION_ENV})`,
      );
    }
    target = tagged;
  }

  logger.info(`installing pinned ${PROXY_PACKAGE_NAME}@${override} (cooldown bypassed)`);
  warnPinnedLifecycleScripts(doc, target);
  if (installVersion(ctx, target, 0)) return;
  const kept = usableRecord(ctx);
  if (kept !== null) {
    logger.warn(
      `pin failed for ${PROXY_PACKAGE_NAME}@${override}; keeping ${PROXY_PACKAGE_NAME}@${kept.version}`,
    );
    return;
  }
  throw new Error(
    `failed to install ${PROXY_PACKAGE_NAME}@${override} (pinned via ${PROXY_VERSION_ENV}); check the version/tag exists (offline?)`,
  );
}

function handleUnavailable(ctx: FloatContext, reason: string, cooldownSeconds: number): void {
  const record = usableRecord(ctx);
  if (record !== null && proxyVersionFloorStatus(record.version, ctx.config).ok) {
    logger.warn(`update check failed (${reason}); keeping ${PROXY_PACKAGE_NAME}@${record.version}`);
    return;
  }

  const floor = ctx.config.proxyMinVersion;
  logger.warn(`update check failed (${reason}); installing floor ${PROXY_PACKAGE_NAME}@${floor}`);
  if (installVersion(ctx, floor, cooldownSeconds)) return;
  throw installFailure(ctx, floor, record);
}

/** Never installs the refused version. The kept record is reinstalled when its install no longer
 *  resolves (a build change may need packages the old install never had), but only when the doc
 *  CONFIRMS it is script-free: a scripted record left by an explicit pin must not be reinstalled
 *  without the pin's consent. */
function handleRefused(
  ctx: FloatContext,
  sel: Extract<ProxySelection, { kind: "refused" }>,
  cooldownSeconds: number,
  doc: ProxyRegistryDoc,
): void {
  // The tree in place, or a record whose tree could not be verified, is kept (usableRecord: a
  // failed look must not brick a possibly-working install); a recorded version whose tree is
  // gone is reinstalled, the reinstall's failure arm being the loud refusal throw. One resolution
  // policy throughout (resolutionInPlace): a tree in place out of bounds never falls back to a
  // record that lagged it.
  const kept = usableRecord(ctx);
  if (kept !== null && proxyVersionBoundsStatus(kept.version, ctx.config).ok) {
    logger.warn(`${refusalMessage(sel)} Keeping ${PROXY_PACKAGE_NAME}@${kept.version}.`);
    return;
  }
  const inPlace = resolutionInPlace(ctx);
  if (
    inPlace !== null &&
    proxyVersionBoundsStatus(inPlace.version, ctx.config).ok &&
    doc.releases.get(inPlace.version)?.lifecycleScripts.length === 0 &&
    installIntoProxyHome(ctx, inPlace.version, cooldownSeconds)
  ) {
    logger.warn(`${refusalMessage(sel)} Keeping ${PROXY_PACKAGE_NAME}@${inPlace.version}.`);
    return;
  }
  throw new Error(refusalMessage(sel));
}

function handleResolved(
  ctx: FloatContext,
  sel: Extract<ProxySelection, { kind: "resolved" }>,
  cooldownSeconds: number,
): void {
  const inPlace = resolutionInPlace(ctx);
  // The tree in place is judged for the selected version itself, whatever the record names: the
  // tree is the version that runs. Only a PROVEN "resolves" earns the fast path; an unproven look
  // falls through to the non-destructive reinstall, whose failure arm keeps the record via
  // usableRecord.
  const recordedLook: InstallLook = installResolves(ctx, sel.version);
  if (recordedLook === "resolves") {
    // Refresh the record's timestamp (and its version, should it have lagged the tree) so
    // proxyFloatVerifyStatus stays on its offline fast path.
    recordFloatResolution(ctx, sel.version);
    logger.success(`up to date: ${PROXY_PACKAGE_NAME}@${sel.version} (${sel.reason}); no install`);
    return;
  }

  if (recordedLook === "unproven") {
    // The version already matches and only its install could not be verified: never the
    // confident "update needed".
    logger.info(
      `reinstalling ${PROXY_PACKAGE_NAME}@${sel.version}: could not verify its install (its manifest could not be read)`,
    );
  } else {
    logger.info(
      `update needed: ${PROXY_PACKAGE_NAME} ${inPlace?.version ?? "none"} -> ${sel.version} (${sel.reason})`,
    );
  }
  if (installVersion(ctx, sel.version, cooldownSeconds)) return;

  const kept = usableRecord(ctx);
  if (kept !== null && proxyVersionFloorStatus(kept.version, ctx.config).ok) {
    logger.warn(`update failed; keeping ${PROXY_PACKAGE_NAME}@${kept.version}`);
    return;
  }
  throw installFailure(ctx, sel.version, kept);
}

// --- Public float / verify API -----------------------------------------------

export async function floatProxy(deps: ProxyFloatDeps = {}): Promise<void> {
  const ctx = floatContext(deps);
  recoverInterruptedSwap(ctx.rootHome);

  // The cooldown is resolved only on the float path: a bad COPILOT_API_MIN_RELEASE_AGE must not
  // block a pin.
  const override = resolveProxyVersionOverride();
  if (override) {
    await handlePinnedOverride(ctx, override);
    return;
  }

  const cooldownSeconds = deps.cooldownSeconds ?? resolveMinimumReleaseAgeSeconds();
  const range =
    ctx.config.proxyMaxVersion === null
      ? `>=${ctx.config.proxyMinVersion}`
      : `>=${ctx.config.proxyMinVersion} <=${ctx.config.proxyMaxVersion}`;
  logger.info(`checking for proxy update (${range}, >=${formatReleaseAge(cooldownSeconds)})`);

  let doc: ProxyRegistryDoc;
  try {
    doc = await fetchRegistryDoc(ctx.fetchLike);
  } catch (e) {
    handleUnavailable(ctx, errMessage(e), cooldownSeconds);
    return;
  }

  const selection = selectProxyVersion(doc, ctx.config, cooldownSeconds, ctx.nowMs);
  switch (selection.kind) {
    case "resolved":
      handleResolved(ctx, selection, cooldownSeconds);
      break;
    case "refused":
      handleRefused(ctx, selection, cooldownSeconds, doc);
      break;
    case "unavailable":
      handleUnavailable(ctx, selection.reason, cooldownSeconds);
      break;
    default:
      assertNever(selection);
  }
}
