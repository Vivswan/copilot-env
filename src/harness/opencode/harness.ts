// OpenCode (`opencode`) as a harness: what the registry (../registry.ts) hands every cross-cutting
// site. The mechanics live beside it in this folder. Direct-capable, with the credential value
// always in a key file of ours (OpenCode 2.5.1 has no command slot and reads `{file:}` at every
// config load), so its Direct write is the static shape whatever the `static-key` preference says.
import { consola } from "consola";
import { displayUrl } from "../../lib/net/display_url.ts";
import { printKeyValue } from "../../lib/terminal/message.ts";
import type { Profile, ProfileName } from "../../store/profile.ts";
import type { AlwaysStaticPolicy, DirectCapableAdapterOf } from "../adapter.ts";
import type {
  DefaultRoute,
  DefaultRouteOptions,
  Harness,
  LiveStart,
  ManagedEnvValue,
  UninstallNarration,
  UninstallPlan,
} from "../harness.ts";
import { providerModeDetail, providerModeExitCode } from "../provider_mode.ts";
import { withPlannedWrite } from "../wiring/credential.ts";
import { directWiringFor } from "../wiring/direct.ts";
import { pickerCallable } from "../wiring/picker.ts";
import {
  configureOpencodeConfig,
  loadOpencodeConfig,
  OPENCODE_ENTRY_CLAIM,
  OPENCODE_MODEL_CLAIM,
  opencodeProfileArtifacts,
  removeOpencodeDefaultWiring,
  removeOpencodeProfile,
  saveOpencodeConfig,
} from "./config.ts";
import { detectOpencodeDirect } from "./direct_probe.ts";
import { inspectOpencodeProfile, MODEL_KEY, opencodeRouteExpectation } from "./inspect.ts";
import { opencodeLaunch, opencodeLaunchable, opencodeLiveLaunch } from "./launch.ts";
import { opencodeMcpRegistrar } from "./mcp_registration.ts";
import { OPENCODE_PICKER_WIRES, opencodePickerReadiness } from "./models.ts";
import {
  isManagedOpencodeDb,
  isManagedOpencodeHome,
  OPENCODE_CONFIG_DIR_ENV,
  OPENCODE_DB_ENV,
  opencodeConfigDir,
  opencodeConfigPath,
  opencodeDbPath,
  opencodeKeyPath,
} from "./paths.ts";

/** The default's wiring out of its opencode.json and its key file, both paths resolved with the
 *  plan and closed over by its apply. */
function opencodeUninstall(): UninstallPlan {
  const configPath = opencodeConfigPath(opencodeConfigDir(null));
  const keyPath = opencodeKeyPath(null);
  const artifacts = opencodeProfileArtifacts(null);
  return {
    targets: { configPath, artifacts },
    apply(): UninstallNarration {
      removeOpencodeDefaultWiring(configPath, keyPath);
      return () => consola.info("Removed the copilot-env OpenCode wiring.");
    },
  };
}

/** `--live` runs only through a profile the `oc` start would take (the start's own verdict);
 *  anything less is refused by name instead of letting OpenCode answer through another provider
 *  and pass for Copilot, or fail a prompt the start would refuse. */
function opencodeLiveStart(_home: string, profile: Profile): LiveStart {
  const launchable = opencodeLaunchable(profile);
  if ("refused" in launchable) {
    return {
      kind: "refused",
      detail: `opencode is not wired for this profile: ${launchable.refused}`,
    };
  }
  return { kind: "launch", launch: opencodeLiveLaunch(launchable) };
}

/** The route follows the selected model's effective base: the daemon's OpenAI-wire base, or the
 *  slot's Copilot host (exact: the base is the host the inspector judged the slot's). */
function opencodeDefaultRoute({ home, expectedPort }: DefaultRouteOptions): DefaultRoute {
  const expected = { ...opencodeRouteExpectation(null), port: expectedPort };
  const { status } = inspectOpencodeProfile(home ?? opencodeConfigDir(null), null, expected);
  if (status.providerMode === "proxy") return { kind: "proxy" };
  if (status.providerMode === "direct") return { kind: "direct", exact: status.baseUrlMatches };
  return { kind: "other" };
}

/** The key-value report `--check` prints for either target; the exit code is the provider-mode contract. */
function printOpencodeCheck(profile: Profile): void {
  const configDir = opencodeConfigDir(profile);
  const { configPath, keyPath, status } = inspectOpencodeProfile(configDir, profile);
  printKeyValue("OpenCode provider mode", providerModeDetail(status.providerMode));
  printKeyValue(OPENCODE_CONFIG_DIR_ENV, configDir);
  printKeyValue("opencode.json", configPath);
  printKeyValue("key file", keyPath);
  printKeyValue(OPENCODE_DB_ENV, opencodeDbPath(profile));
  if (status.wired) {
    printKeyValue("baseURL", displayUrl(status.baseUrl));
    // What the entry sends as its identity: the id its `headers` carry.
    if (status.providerMode === "direct") {
      printKeyValue("identity", status.integrationId ?? "(no integration id)");
    }
    printKeyValue(MODEL_KEY, status.defaultModel ?? "(unset)");
  }
  const picker = opencodePickerReadiness(status.models, profile);
  printKeyValue(
    "models",
    picker.kind === "ready" ? picker.models.join(",") : `(none: ${picker.line})`,
  );
  process.exitCode = providerModeExitCode(status.providerMode);
}

/** A shell export naming one of our named homes (the config dir, or the database inside one) is
 *  ours to clear; anything else is the user's. */
function managedClear(variable: string, managed: (value: string) => boolean): ManagedEnvValue {
  const exported = process.env[variable];
  return exported !== undefined && exported !== "" && managed(exported) ? { unset: true } : null;
}

/** The `agent profile env` directives: OpenCode reads its credential from the file the entry
 *  names, so nothing is exported for it; a shell OPENCODE_CONFIG_DIR or OPENCODE_DB that names
 *  one of our named homes (a stale `agent profile <name> env` eval) is cleared, nothing else. A
 *  bare `opencode` then reads the default's own config dir, as `oc` does. */
function managedOpencodeEnv(_profile: Profile): Record<string, ManagedEnvValue> {
  return {
    [OPENCODE_CONFIG_DIR_ENV]: managedClear(OPENCODE_CONFIG_DIR_ENV, isManagedOpencodeHome),
    [OPENCODE_DB_ENV]: managedClear(OPENCODE_DB_ENV, isManagedOpencodeDb),
  };
}

function opencodeAdapter(): DirectCapableAdapterOf<AlwaysStaticPolicy> {
  return withPlannedWrite<AlwaysStaticPolicy>({
    id: "opencode",
    label: "OpenCode",
    directCapable: true,
    credentialPolicy: { kind: "always-static", carrier: "file" },
    check: () => printOpencodeCheck(null),
    detectDirect: detectOpencodeDirect,
    // The skeleton passes the token it already resolved so gh-cli is not spawned twice.
    resolveDirectWiring: (ghToken) => directWiringFor(null, ghToken, "probe"),
    configureProfile: (profile, write, options) =>
      configureOpencodeConfig({ ...write, profile }, options),
    removeProfile: (name) => removeOpencodeProfile(name),
    planProfileRemoval(name) {
      const artifacts = opencodeProfileArtifacts(name);
      return {
        targets: { artifacts },
        apply: () => removeOpencodeProfile(name, artifacts),
      };
    },
  });
}

export function opencodeHarness(): Harness {
  return {
    id: "opencode",
    label: "OpenCode",
    cli: "opencode",
    adapter: opencodeAdapter(),
    launch: opencodeLaunch,
    flags: {
      check: "OpenCode's opencode.json and key file: 0 Direct, 2 proxy or none, 1 other.",
    },
    // OpenCode's own family: a config layered by variable, a home or database moved off the wiring.
    providerEnvPrefixes: ["OPENCODE_"],
    claims: [OPENCODE_ENTRY_CLAIM, OPENCODE_MODEL_CLAIM],
    mcp: opencodeMcpRegistrar({ load: loadOpencodeConfig, save: saveOpencodeConfig }),
    health: { home: () => opencodeConfigDir(null), liveStart: opencodeLiveStart },
    uninstall: opencodeUninstall,
    env: managedOpencodeEnv,
    defaultRoute: opencodeDefaultRoute,
    callable: (catalog) => pickerCallable(catalog, OPENCODE_PICKER_WIRES),
    checkNamed: (name: ProfileName) => printOpencodeCheck(name),
  };
}
