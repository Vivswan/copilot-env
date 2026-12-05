// The read-only look `agent start` takes before floating: offline while the record is younger
// than the cooldown, the registry re-consulted once it is stale.
import { assertNever } from "../../lib/errors/assert.ts";
import { errMessage } from "../../lib/errors/error.ts";
import { proxyInstallDir } from "./home.ts";
import {
  type FloatContext,
  floatContext,
  isExactVersion,
  PROXY_VERSION_ENV,
  type ProjectConfig,
  type ProxyFloatDeps,
  resolveMinimumReleaseAgeSeconds,
  resolveProxyVersionOverride,
} from "./policy.ts";
import {
  type InstallLook,
  installResolves,
  type ResolvedVersionRecord,
  resolutionInPlace,
} from "./record.ts";
import { fetchRegistryDoc, type ProxyRegistryDoc } from "./registry.ts";
import { type RegistrySelection, refusalMessage, selectProxyVersion } from "./select.ts";
import {
  PROXY_PACKAGE_NAME,
  type ProxyVersionStatus,
  proxyVersionBoundsStatus,
} from "./version.ts";

type ProxyFloatVerifyStatus = {
  upToDate: boolean;
  message: string;
};

/** The two verdicts an install look forces, the same for a pin and for the recorded version. A
 *  failed look is never "not installed"; upToDate:false still hands the decision to the float,
 *  whose failure arms keep rather than discard. */
function installLookStatus(
  ctx: FloatContext,
  look: InstallLook,
  version: string,
): ProxyFloatVerifyStatus | null {
  const dir = proxyInstallDir(ctx.rootHome);
  if (look === "unproven") {
    return {
      upToDate: false,
      message: `install unverified: could not verify ${PROXY_PACKAGE_NAME}@${version} in ${dir}; its manifest could not be read`,
    };
  }
  if (look === "missing") {
    return {
      upToDate: false,
      message: `install needed: ${PROXY_PACKAGE_NAME}@${version} is not installed in ${dir}`,
    };
  }
  return null;
}

/** The verdict under an env pin: a tag pin re-resolves on every float; an exact pin is up to date
 *  once it is the recorded version and its install resolves. */
function pinnedVerifyStatus(
  ctx: FloatContext,
  override: string,
  record: ResolvedVersionRecord | null,
): ProxyFloatVerifyStatus {
  if (!isExactVersion(override)) {
    return {
      upToDate: false,
      message: `update needed: ${PROXY_VERSION_ENV}=${override} is a tag pin; it re-resolves on every float`,
    };
  }
  if (record?.version !== override) {
    return {
      upToDate: false,
      message: `update needed: ${PROXY_VERSION_ENV}=${override}; recorded ${record?.version ?? "none"}`,
    };
  }
  return (
    installLookStatus(ctx, installResolves(ctx, override), override) ?? {
      upToDate: true,
      message: `up to date: ${PROXY_PACKAGE_NAME}@${override} pinned`,
    }
  );
}

/** Why the recorded version falls outside the configured bounds. */
function boundsDetail(
  bounds: Extract<ProxyVersionStatus, { ok: false }>,
  version: string,
  config: ProjectConfig,
): string {
  if (bounds.reason === "belowFloor") {
    return `recorded ${version} < floor ${config.proxyMinVersion}`;
  }
  if (bounds.reason === "aboveCeiling") return `recorded ${version} > ceiling ${bounds.ceiling}`;
  return "recorded version unreadable";
}

/** The registry's pick against the record: an update when it names another version, else up to
 *  date; a refusal or an unavailable registry keeps the recorded version. */
function registryVerifyStatus(
  selection: RegistrySelection,
  record: ResolvedVersionRecord,
): ProxyFloatVerifyStatus {
  switch (selection.kind) {
    case "resolved":
      if (selection.version === record.version) {
        return {
          upToDate: true,
          message: `up to date: ${PROXY_PACKAGE_NAME}@${record.version} (${selection.reason})`,
        };
      }
      return {
        upToDate: false,
        message: `update needed: ${PROXY_PACKAGE_NAME} ${record.version} -> ${selection.version} (${selection.reason})`,
      };
    case "refused":
      return {
        upToDate: true,
        message: `no update: ${refusalMessage(selection)} Keeping ${PROXY_PACKAGE_NAME}@${record.version}.`,
      };
    case "unavailable":
      return {
        upToDate: true,
        message: `no update check: ${selection.reason}; keeping ${PROXY_PACKAGE_NAME}@${record.version}`,
      };
    default:
      return assertNever(selection);
  }
}

/** Offline while the record is younger than the cooldown window; once stale the registry is
 *  re-consulted. Read-only: the record's timestamp only refreshes when the float itself runs. */
export async function proxyFloatVerifyStatus(
  deps: ProxyFloatDeps = {},
): Promise<ProxyFloatVerifyStatus> {
  const ctx = floatContext(deps);
  const record = resolutionInPlace(ctx);

  const override = resolveProxyVersionOverride();
  if (override) return pinnedVerifyStatus(ctx, override, record);

  if (record === null) {
    return {
      upToDate: false,
      message: "install needed: no resolved proxy version is recorded",
    };
  }

  const bounds = proxyVersionBoundsStatus(record.version, ctx.config);
  if (!bounds.ok) {
    return {
      upToDate: false,
      message: `update needed: ${boundsDetail(bounds, record.version, ctx.config)}`,
    };
  }

  const recordedLook = installLookStatus(ctx, installResolves(ctx, record.version), record.version);
  if (recordedLook !== null) return recordedLook;

  const cooldownSeconds = deps.cooldownSeconds ?? resolveMinimumReleaseAgeSeconds();
  const ageMs = ctx.nowMs - record.resolvedAtMs;
  if (ageMs >= 0 && ageMs <= cooldownSeconds * 1000) {
    return {
      upToDate: true,
      message: `up to date: ${PROXY_PACKAGE_NAME}@${record.version} (recorded within the cooldown window)`,
    };
  }

  let doc: ProxyRegistryDoc;
  try {
    doc = await fetchRegistryDoc(ctx.fetchLike);
  } catch (e) {
    return {
      upToDate: true,
      message: `no update check: ${errMessage(e)}; keeping ${PROXY_PACKAGE_NAME}@${record.version}`,
    };
  }

  return registryVerifyStatus(
    selectProxyVersion(doc, ctx.config, cooldownSeconds, ctx.nowMs),
    record,
  );
}
