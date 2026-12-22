// Antigravity (`agy`) as a harness: what the registry (../registry.ts) hands every cross-cutting
// site. The mechanics live beside it in this folder. Direct-capable, with the credential value
// always in its environment (no command slot), so its Direct write is the static shape whatever
// the `static-key` preference says.
import { consola } from "consola";
import * as fs from "../../lib/fs/facade.ts";
import { printKeyValue, scannable } from "../../lib/terminal/message.ts";
import { expectedProxyPort } from "../../proxy/port.ts";
import { agentProfileVerbCommand, type Profile, type ProfileName } from "../../store/profile.ts";
import type { AlwaysStaticPolicy, DirectCapableAdapterOf } from "../adapter.ts";
import type {
  DefaultRoute,
  DefaultRouteOptions,
  Harness,
  LiveStart,
  UninstallNarration,
  UninstallPlan,
} from "../harness.ts";
import { providerModeDetail, providerModeExitCode } from "../provider_mode.ts";
import { withPlannedWrite } from "../wiring/credential.ts";
import { directWiringFor } from "../wiring/direct.ts";
import { plannedMcpJsonRemoval } from "../wiring/mcp_json_file.ts";
import { pickerCallable } from "../wiring/picker.ts";
import {
  ANTIGRAVITY_SETTINGS_CLAIM,
  antigravityProfileArtifacts,
  antigravitySettingsClaim,
  configureAntigravityConfig,
  MANAGED_SETTINGS,
  readAntigravitySettings,
  removeAntigravityDefaultWiring,
  removeAntigravityProfile,
} from "./config.ts";
import { detectAntigravityDirect } from "./direct_probe.ts";
import {
  directGatewayOrigin,
  GATEWAY_MODELS_ENV,
  GATEWAY_URL_ENV,
  managedAntigravityEnv,
  pickerReadiness,
} from "./env.ts";
import {
  type AntigravityWiringStatus,
  bakedAntigravityIntegrationId,
  inspectAntigravityWiring,
} from "./inspect.ts";
import { antigravityLaunch, antigravityLiveLaunch } from "./launch.ts";
import {
  ANTIGRAVITY_MCP_FILE,
  antigravityMcpConfigPath,
  antigravityMcpRegistrar,
} from "./mcp_registration.ts";
import { antigravityEnvPath, antigravityHome, antigravitySettingsPath } from "./paths.ts";

/** The two files a profile's wiring is read from, three-way each; the settings file only when a
 *  pass has business there (readAntigravitySettings). */
function inspectProfile(
  home: string,
  profile: Profile,
  expectedPort: number | null,
): { settingsPath: string; envPath: string; status: AntigravityWiringStatus } {
  const settingsPath = antigravitySettingsPath(home);
  const envPath = antigravityEnvPath(profile);
  const status = inspectAntigravityWiring(
    readAntigravitySettings(settingsPath),
    fs.readTextResult(envPath),
    expectedPort,
  );
  return { settingsPath, envPath, status };
}

/** The default's rendering and the keys we set in the settings file, resolved with the plan. */
function antigravityUninstall(): UninstallPlan {
  const settingsPath = antigravitySettingsPath();
  const artifacts = antigravityProfileArtifacts(null);
  const mcpRegistration = plannedMcpJsonRemoval(ANTIGRAVITY_MCP_FILE);
  return {
    targets: { settingsPath, artifacts, mcpRegistration },
    apply(): UninstallNarration {
      const { mcpRegistrationRemains } = removeAntigravityDefaultWiring(settingsPath);
      // The plan saw the entry (a write failed) or could not (a file it could not read): the
      // first names a leftover, the second a file to check.
      if (mcpRegistrationRemains && mcpRegistration !== null) {
        consola.warn(
          scannable({
            headline: "the copilot-env MCP server could not be removed from agy's MCP config.",
            evidence: [
              `the file could not be rewritten: ${mcpRegistration}`,
              "agy would start a launcher that is gone",
            ],
            lead: "Then:",
            actions: [["1.", `remove the copilot-env entry from ${mcpRegistration}`]],
          }),
        );
      } else if (mcpRegistrationRemains) {
        consola.warn(
          scannable({
            headline: "agy's MCP config could not be checked for the copilot-env MCP server.",
            evidence: [
              `the file, or its MCP server list, could not be read: ${antigravityMcpConfigPath()}`,
            ],
            lead: "Then:",
            actions: [
              [
                "1.",
                `if it holds a copilot-env entry, remove it from ${antigravityMcpConfigPath()}`,
              ],
            ],
          }),
        );
      }
      return () => consola.info("Removed the copilot-env Antigravity wiring.");
    },
  };
}

/** `--live` runs only through a WIRED profile (its rendering, and the settings file at the table)
 *  whose rendering is this profile's own, with a READY picker; anything less is refused by name
 *  instead of letting agy answer through its own sign-in and pass for Copilot, answer at an
 *  endpoint no slot of ours expects, or fail a prompt the `ag` start would refuse. */
function antigravityLiveStart(home: string, profile: Profile): LiveStart {
  const { status } = inspectProfile(home, profile, expectedProxyPort(profile));
  if (!status.wired) {
    const gap = status.providerMode === "other" ? status.otherReason : status.providerMode;
    return {
      kind: "refused",
      detail: `agy is not wired for this profile (${gap}): the prompt would answer through agy's own provider`,
    };
  }
  if (!status.baseUrlMatches) {
    return {
      kind: "refused",
      detail: `agy's rendering is not this profile's wiring (${status.baseUrl}); re-render it with ${agentProfileVerbCommand(profile, "sync")}`,
    };
  }
  const picker = pickerReadiness(status.env, profile);
  if (picker.kind === "empty") return { kind: "refused", detail: picker.line };
  return { kind: "launch", launch: antigravityLiveLaunch(status.env) };
}

/** The route follows the rendering's URL: the daemon's origin, or the Copilot host's `#` form
 *  (exact when that host is a Direct base). */
function antigravityDefaultRoute({ home, expectedPort }: DefaultRouteOptions): DefaultRoute {
  const { status } = inspectProfile(home ?? antigravityHome(), null, expectedPort);
  if (status.providerMode === "proxy") return { kind: "proxy" };
  if (status.providerMode === "direct") {
    return { kind: "direct", exact: directGatewayOrigin(status.baseUrl) !== null };
  }
  return { kind: "other" };
}

/** The key-value report `--check` prints for either target; the exit code is the provider-mode
 *  contract. The settings file is named only while the table manages a key in it. */
function printAntigravityCheck(profile: Profile): void {
  const { settingsPath, envPath, status } = inspectProfile(
    antigravityHome(),
    profile,
    expectedProxyPort(profile),
  );
  printKeyValue("Antigravity provider mode", providerModeDetail(status.providerMode));
  if (status.settings.kind !== "unmanaged") printKeyValue("settings.json", settingsPath);
  printKeyValue("env file", envPath);
  if (status.wired) {
    printKeyValue(GATEWAY_URL_ENV, status.baseUrl);
    // What the rendering sends as its identity: the id its headers carry.
    if (status.providerMode === "direct") {
      printKeyValue("identity", bakedAntigravityIntegrationId(status) ?? "(no integration id)");
    }
    const picker = pickerReadiness(status.env, profile);
    printKeyValue(
      GATEWAY_MODELS_ENV,
      picker.kind === "ready" ? picker.models.join(",") : `(none: ${picker.line})`,
    );
  }
  process.exitCode = providerModeExitCode(status.providerMode);
}

function antigravityAdapter(): DirectCapableAdapterOf<AlwaysStaticPolicy> {
  return withPlannedWrite<AlwaysStaticPolicy>({
    id: "antigravity",
    label: "Antigravity",
    directCapable: true,
    credentialPolicy: { kind: "always-static", carrier: "environment" },
    check: () => printAntigravityCheck(null),
    detectDirect: detectAntigravityDirect,
    // The skeleton passes the token it already resolved so gh-cli is not spawned twice.
    resolveDirectWiring: (ghToken) => directWiringFor(null, ghToken, "probe"),
    configureProfile: (profile, write, options) =>
      configureAntigravityConfig({ ...write, profile }, options),
    removeProfile: (name) => removeAntigravityProfile(name),
    planProfileRemoval(name) {
      const artifacts = antigravityProfileArtifacts(name);
      return {
        targets: { artifacts },
        apply: () => removeAntigravityProfile(name, artifacts),
      };
    },
  });
}

export function antigravityHarness(): Harness {
  return {
    id: "antigravity",
    label: "Antigravity",
    cli: "agy",
    adapter: antigravityAdapter(),
    launch: antigravityLaunch,
    flags: {
      check: "Antigravity's rendered env and settings keys: 0 Direct, 2 proxy or none, 1 other.",
    },
    // agy's own family and Google's SDK families, any of which could steer the probe off the
    // throwaway home's rendering.
    providerEnvPrefixes: ["AGY_", "GEMINI_", "GOOGLE_"],
    claims: [
      ANTIGRAVITY_SETTINGS_CLAIM,
      ...Object.keys(MANAGED_SETTINGS).map(antigravitySettingsClaim),
    ],
    mcp: antigravityMcpRegistrar(),
    health: { home: () => antigravityHome(), liveStart: antigravityLiveStart },
    uninstall: antigravityUninstall,
    env: managedAntigravityEnv,
    defaultRoute: antigravityDefaultRoute,
    callable: pickerCallable,
    checkNamed: (name: ProfileName) => printAntigravityCheck(name),
  };
}
