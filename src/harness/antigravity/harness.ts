// Antigravity (`agy`) as a harness: what the registry (../registry.ts) hands every cross-cutting
// site. The mechanics live beside it in this folder. Direct-capable, with the credential value
// always in its environment (no command slot), so its Direct write is the static shape whatever
// the `static-key` preference says.
import { consola } from "consola";
import * as fs from "../../lib/fs/facade.ts";
import { printKeyValue } from "../../lib/terminal/message.ts";
import { copilotApiResolvePort } from "../../proxy/port.ts";
import { OwnershipLedger } from "../../store/ownership.ts";
import type { Profile, ProfileName } from "../../store/profile.ts";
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
import {
  ANTIGRAVITY_GATEWAY_CLAIM,
  antigravityProfileArtifacts,
  configureAntigravityConfig,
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
import { type AntigravityWiringStatus, inspectAntigravityWiring } from "./inspect.ts";
import { antigravityLaunch, antigravityLiveLaunch } from "./launch.ts";
import { antigravityEnvPath, antigravityHome, antigravitySettingsPath } from "./paths.ts";

/** The two files a profile's wiring is read from, three-way each. */
function inspectProfile(
  home: string,
  profile: Profile,
  expectedPort: number,
): { settingsPath: string; envPath: string; status: AntigravityWiringStatus } {
  const settingsPath = antigravitySettingsPath(home);
  const envPath = antigravityEnvPath(profile);
  const status = inspectAntigravityWiring(
    fs.readTextResult(settingsPath),
    fs.readTextResult(envPath),
    expectedPort,
  );
  return { settingsPath, envPath, status };
}

/** The default's rendering and its claim on the gateway key, resolved with the rest of the plan. */
function antigravityUninstall(): UninstallPlan {
  const settingsPath = antigravitySettingsPath();
  const owned = new OwnershipLedger().owns(ANTIGRAVITY_GATEWAY_CLAIM, settingsPath);
  const artifacts = antigravityProfileArtifacts(null);
  return {
    targets: { settingsPath, owned, artifacts },
    apply(): UninstallNarration {
      removeAntigravityDefaultWiring(settingsPath);
      return () => consola.info("Removed the copilot-env Antigravity wiring.");
    },
  };
}

/** `--live` runs only through a WIRED profile (the gateway key in agy's settings AND the profile's
 *  rendering) with a READY picker; anything less is refused by name instead of letting agy answer
 *  through its own sign-in and pass for Copilot, or fail a prompt the `ag` start would refuse. */
function antigravityLiveStart(home: string, profile: Profile): LiveStart {
  const { status } = inspectProfile(home, profile, Number(copilotApiResolvePort(profile)));
  if (!status.wired) {
    const gap = status.providerMode === "other" ? status.otherReason : status.providerMode;
    return {
      kind: "refused",
      detail: `agy is not wired for this profile (${gap}): the prompt would answer through agy's own provider`,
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

/** The key-value report `--check` prints for either target; the exit code is the provider-mode contract. */
function printAntigravityCheck(profile: Profile): void {
  const { settingsPath, envPath, status } = inspectProfile(
    antigravityHome(),
    profile,
    Number(copilotApiResolvePort(profile)),
  );
  printKeyValue("Antigravity provider mode", providerModeDetail(status.providerMode));
  printKeyValue("settings.json", settingsPath);
  printKeyValue("env file", envPath);
  if (status.wired) {
    printKeyValue(GATEWAY_URL_ENV, status.baseUrl);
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
    credentialPolicy: { kind: "always-static" },
    check: () => printAntigravityCheck(null),
    detectDirect: detectAntigravityDirect,
    // The skeleton passes the token it already resolved so gh-cli is not spawned twice.
    resolveDirectWiring: (ghToken) => directWiringFor(null, ghToken, "probe"),
    configureProfile: (profile, write, options) =>
      configureAntigravityConfig(antigravitySettingsPath(), { ...write, profile }, options),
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
      sync: "Re-render Antigravity (agy) alone: its settings key and the environment it reads.",
      check: "Antigravity's settings key and rendered env: 0 Direct, 2 proxy or none, 1 other.",
    },
    // agy's own family and Google's SDK families, any of which could steer the probe off the
    // throwaway home's rendering.
    providerEnvPrefixes: ["AGY_", "GEMINI_", "GOOGLE_"],
    claims: [ANTIGRAVITY_GATEWAY_CLAIM],
    health: { home: () => antigravityHome(), liveStart: antigravityLiveStart },
    uninstall: antigravityUninstall,
    env: managedAntigravityEnv,
    defaultRoute: antigravityDefaultRoute,
    checkNamed: (name: ProfileName) => printAntigravityCheck(name),
  };
}
