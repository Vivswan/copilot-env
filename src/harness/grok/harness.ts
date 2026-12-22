// Grok (`grok`) as a harness: what the registry (../registry.ts) hands every cross-cutting site.
// The mechanics live beside it in this folder. Direct-capable, with the credential value always
// in its environment (grok 1.0.106 ran its command slot in none of the probe's starts), so its
// Direct write is the static shape whatever the `static-key` preference says.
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
import { tomlMcpRegistrar } from "../wiring/mcp_toml_file.ts";
import { pickerCallable } from "../wiring/picker.ts";
import {
  configureGrokConfig,
  GROK_MODELS_CLAIM,
  GROK_SWITCHES_CLAIM,
  GROK_TABLES_CLAIM,
  grokProfileArtifacts,
  removeGrokDefaultWiring,
  removeGrokProfile,
  saveGrokToml,
} from "./config.ts";
import { detectGrokDirect } from "./direct_probe.ts";
import { GROK_API_KEY_ENV } from "./env.ts";
import { grokRouteExpectation, inspectGrokProfile, MODELS_KEY } from "./inspect.ts";
import {
  envChoice,
  GROK_SCRUB_ENV,
  GROK_UPDATER_OFF_ENV,
  grokLaunch,
  grokLaunchable,
  grokLiveLaunch,
} from "./launch.ts";
import { GROK_MCP_FILE } from "./mcp_registration.ts";
import { GROK_PICKER_WIRES, grokPickerReadiness } from "./models.ts";
import {
  defaultGrokHome,
  GROK_HOME_ENV,
  grokConfigPath,
  grokEnvPath,
  grokHomeFor,
  isManagedGrokHome,
} from "./paths.ts";

/** The default's wiring out of its config.toml and its rendering, both paths resolved with the
 *  plan and closed over by its apply. */
function grokUninstall(): UninstallPlan {
  const configPath = grokConfigPath(defaultGrokHome());
  const envPath = grokEnvPath(null);
  const artifacts = grokProfileArtifacts(null);
  return {
    targets: { configPath, artifacts },
    apply(): UninstallNarration {
      removeGrokDefaultWiring(configPath, envPath);
      return () => consola.info("Removed the copilot-env Grok wiring.");
    },
  };
}

/** `--live` runs only through a profile the `gk` start would take (the start's own verdict);
 *  anything less is refused by name instead of letting grok answer through its own provider and
 *  pass for Copilot, or fail a prompt the start would refuse. */
function grokLiveStart(_home: string, profile: Profile): LiveStart {
  const launchable = grokLaunchable(profile);
  if ("refused" in launchable) {
    return { kind: "refused", detail: `grok is not wired for this profile: ${launchable.refused}` };
  }
  return { kind: "launch", launch: grokLiveLaunch(launchable) };
}

/** The route follows the selected table's base_url: the daemon's OpenAI-wire base, or the slot's
 *  Copilot host (exact: the table carries the host alone, and the inspector judged it the slot's). */
function grokDefaultRoute({ home, expectedPort }: DefaultRouteOptions): DefaultRoute {
  const expected = { ...grokRouteExpectation(null), port: expectedPort };
  const { status } = inspectGrokProfile(home ?? defaultGrokHome(), null, expected);
  if (status.providerMode === "proxy") return { kind: "proxy" };
  if (status.providerMode === "direct") return { kind: "direct", exact: status.baseUrlMatches };
  return { kind: "other" };
}

/** The key-value report `--check` prints for either target; the exit code is the provider-mode contract. */
function printGrokCheck(profile: Profile): void {
  const home = grokHomeFor(profile);
  const { configPath, envPath, status } = inspectGrokProfile(home, profile);
  printKeyValue("Grok provider mode", providerModeDetail(status.providerMode));
  printKeyValue(GROK_HOME_ENV, home);
  printKeyValue("config.toml", configPath);
  printKeyValue("env file", envPath);
  if (status.wired) {
    printKeyValue("base_url", displayUrl(status.baseUrl));
    // What the selected table sends as its identity: the id its `extra_headers` carry.
    if (status.providerMode === "direct") {
      printKeyValue("identity", status.integrationId ?? "(no integration id)");
    }
    printKeyValue(`[${MODELS_KEY}] default`, status.defaultModel ?? "(unset)");
  }
  const picker = grokPickerReadiness(status.models, profile);
  printKeyValue(
    "models",
    picker.kind === "ready" ? picker.models.join(",") : `(none: ${picker.line})`,
  );
  process.exitCode = providerModeExitCode(status.providerMode);
}

/** A shell GROK_HOME naming one of our homes is ours to clear; anything else is the user's. */
function managedHomeClear(): ManagedEnvValue {
  const shellHome = process.env[GROK_HOME_ENV];
  return shellHome !== undefined && isManagedGrokHome(shellHome) ? { unset: true } : null;
}

/** The `agent profile env` directives: while the wiring is one the start would take (the shell's
 *  GROK_DEFAULT_MODEL judged as the start judges it), the home (a named profile's own; the default
 *  keeps grok's) and the rendered credential set, grok's auto-updater off (GROK_UPDATER_OFF_ENV,
 *  as the `gk` plan, the health live probe, and the Direct detect set it), and every other
 *  variable the start scrubs cleared, so a bare `grok` after the eval runs what `gk` runs.
 *  Otherwise a clear of the credential variable (ours by name) and of a GROK_HOME that names one
 *  of our homes (ours by shape), nothing else, and the reason on stderr (the wrappers silence
 *  startup stderr; by hand it shows): the empty picker in its own words, any other refusal in the
 *  start's. Nothing of ours yet is the state before the first wiring and says nothing. */
function managedGrokEnv(profile: Profile): Record<string, ManagedEnvValue> {
  const { status } = inspectGrokProfile(grokHomeFor(profile), profile);
  const picker = grokPickerReadiness(status.models, profile);
  if (status.credential === "static" && picker.kind === "empty") consola.warn(`${picker.line}.`);
  const launchable = grokLaunchable(profile, envChoice(profile));
  if ("refused" in launchable) {
    const unwired = status.providerMode === "none" && status.credential === "none";
    const saidPicker = status.credential === "static" && picker.kind === "empty";
    if (!unwired && !saidPicker) consola.warn(launchable.refused);
    const clearKey: ManagedEnvValue =
      process.env[GROK_API_KEY_ENV] === undefined ? null : { unset: true };
    return { [GROK_HOME_ENV]: managedHomeClear(), [GROK_API_KEY_ENV]: clearKey };
  }
  const directives: Record<string, ManagedEnvValue> = {};
  for (const name of GROK_SCRUB_ENV) directives[name] = { unset: true };
  directives[GROK_HOME_ENV] =
    profile === null ? managedHomeClear() : { value: launchable.env[GROK_HOME_ENV] };
  directives[GROK_API_KEY_ENV] = { value: launchable.env[GROK_API_KEY_ENV] };
  for (const [name, value] of Object.entries(GROK_UPDATER_OFF_ENV)) directives[name] = { value };
  return directives;
}

function grokAdapter(): DirectCapableAdapterOf<AlwaysStaticPolicy> {
  return withPlannedWrite<AlwaysStaticPolicy>({
    id: "grok",
    label: "Grok",
    directCapable: true,
    credentialPolicy: { kind: "always-static", carrier: "environment" },
    check: () => printGrokCheck(null),
    detectDirect: detectGrokDirect,
    // The skeleton passes the token it already resolved so gh-cli is not spawned twice.
    resolveDirectWiring: (ghToken) => directWiringFor(null, ghToken, "probe"),
    configureProfile: (profile, write, options) =>
      configureGrokConfig({ ...write, profile }, options),
    removeProfile: (name) => removeGrokProfile(name),
    planProfileRemoval(name) {
      const artifacts = grokProfileArtifacts(name);
      return {
        targets: { artifacts },
        apply: () => removeGrokProfile(name, artifacts),
      };
    },
  });
}

export function grokHarness(): Harness {
  return {
    id: "grok",
    label: "Grok",
    cli: "grok",
    adapter: grokAdapter(),
    launch: grokLaunch,
    flags: {
      check: "Grok's config.toml and rendering: 0 Direct, 2 proxy or none, 1 other.",
    },
    // grok's own family and xAI's, either of which could steer the probe off the throwaway home.
    providerEnvPrefixes: ["XAI_", "GROK_"],
    claims: [GROK_TABLES_CLAIM, GROK_MODELS_CLAIM, GROK_SWITCHES_CLAIM],
    mcp: tomlMcpRegistrar(GROK_MCP_FILE, saveGrokToml),
    health: { home: defaultGrokHome, liveStart: grokLiveStart },
    uninstall: grokUninstall,
    env: managedGrokEnv,
    defaultRoute: grokDefaultRoute,
    callable: (catalog) => pickerCallable(catalog, GROK_PICKER_WIRES),
    checkNamed: (name: ProfileName) => printGrokCheck(name),
  };
}
