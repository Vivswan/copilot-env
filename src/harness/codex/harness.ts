// Codex as a harness: what the registry (../registry.ts) hands every cross-cutting site.
// The mechanics live beside it in this folder.
import { consola } from "consola";
import * as fs from "../../lib/fs/facade.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { caught, printKeyValue, printWrapped } from "../../lib/terminal/message.ts";
import { parseToml } from "../../lib/text/toml.ts";
import { copilotApiResolvePort, expectedProxyPort } from "../../proxy/port.ts";
import { CopilotEnvRunState } from "../../proxy/run_state.ts";
import type { ProfileName } from "../../store/profile.ts";
import type { DirectCapableAdapterOf, PreferencePolicy } from "../adapter.ts";
import type {
  DefaultRoute,
  DefaultRouteOptions,
  Harness,
  UninstallNarration,
  UninstallPlan,
} from "../harness.ts";
import { providerModeDetail, providerModeExitCode } from "../provider_mode.ts";
import { withPlannedWrite } from "../wiring/credential.ts";
import { directWiringFor } from "../wiring/direct.ts";
import { codexCallable } from "./catalog/file.ts";
import { CODEX_CATALOG_CLAIM } from "./catalog/reference.ts";
import {
  applyCodexConfig,
  codexWriteRequest,
  configureCodexConfig,
  removeCodexDefaultWiring,
  removeCodexProfile,
} from "./config.ts";
import { detectCodexDirect } from "./direct_probe.ts";
import {
  effectiveCodexHome,
  knownCodexHomes,
  managedCodexHome,
  narrateCodexHome,
  resolveCodexHome,
  withCodexHostFarm,
} from "./home.ts";
import { codexHostDrift, codexHostDriftLine, probeCodexFarm } from "./host_farm.ts";
import { codexModeDetail, inspectCodexWiring } from "./inspect.ts";
import { codexLaunch, codexLiveLaunch } from "./launch.ts";
import { codexMcpRegistrar } from "./mcp_registration.ts";
import { codexConfigPath, codexProfileConfigPath } from "./paths.ts";

// The check's failure goes to stderr; its key-value report (printKeyValue) owns stdout.
const logger = createStderrLogger();

/** The farm record proves only that we built a farm there once: the user may have replaced it
 *  since (a `codex.home` change leaves the old farm recorded until the next wiring pass). Only a
 *  path still carrying our managed config.toml is deleted; ownership AND the path come from run
 *  state, so an untracked ~/.codex/hosts/<hostname> someone else created is never swept, and a
 *  farm built under a different HOME is still the one removed. */
function recordedCodexHostFarm(): string | null {
  if (process.platform === "win32") return null;
  const recorded = new CopilotEnvRunState().read().codexHome;
  if (!recorded) return null;
  return probeCodexFarm(recorded).wired ? recorded : null;
}

/** The Codex wiring out of EVERY known home, farm homes included (a profile wired while one was
 *  active left its tables there, and a farm home's config may reference the catalog file the home
 *  sweep removes, which breaks Codex startup), and the host farm with it. */
function codexUninstall(profiles: readonly ProfileName[]): UninstallPlan {
  const { homes, complete: sweepComplete } = knownCodexHomes();
  const hostFarm = recordedCodexHostFarm();
  return {
    targets: { homes, sweepComplete, hostFarm },
    apply(): UninstallNarration {
      for (const home of homes) {
        removeCodexDefaultWiring(home);
        for (const name of profiles) removeCodexProfile(home, name);
      }
      if (hostFarm !== null) {
        fs.rm(hostFarm, { recursive: true, force: true });
        new CopilotEnvRunState().set({ codexHome: null });
      }
      if (!sweepComplete) {
        consola.warn(
          "Could not enumerate every ~/.codex/hosts home; if Codex fails to start there " +
            "later, delete the stale model_catalog_json line from that config.toml.",
        );
      }
      return () => consola.info("Removed the copilot-env Codex wiring.");
    },
  };
}

/** Codex's managed Direct table carries the one Direct base URL, so a direct selection is exact. */
function codexDefaultRoute({ home, expectedPort }: DefaultRouteOptions): DefaultRoute {
  const config = fs.readTextResult(codexConfigPath(home ?? effectiveCodexHome()));
  const wiring = inspectCodexWiring(config, null, expectedPort, false);
  if (wiring.providerMode === "proxy") return { kind: "proxy" };
  if (wiring.providerMode === "direct") return { kind: "direct", exact: true };
  return { kind: "other" };
}

function checkCodexConfig(): void {
  try {
    const codexHome = narrateCodexHome(resolveCodexHome());
    const configPath = codexConfigPath(codexHome);
    const read = fs.readTextResult(configPath);
    const status = inspectCodexWiring(read, null, Number(copilotApiResolvePort()), false);
    printKeyValue("Codex provider mode", `${status.providerMode} (${codexModeDetail(status)})`);
    printKeyValue("CODEX_HOME", codexHome);
    printKeyValue("config.toml", configPath);
    const drift = codexHostDrift();
    if (drift !== null) printWrapped(codexHostDriftLine(drift));
    // "direct" was classified from this very text, so it parses.
    if (status.providerMode === "direct" && read.kind === "text") {
      printKeyValue("service_tier", serviceTierDetail(parseToml(read.text)));
    }
    process.exitCode = providerModeExitCode(status.providerMode);
  } catch (e) {
    logger.error(caught(e, (message) => `Codex provider check failed: ${message}`));
    process.exitCode = 1;
  }
}

// The `service_tier` values Copilot Direct accepts from Codex.
const COPILOT_ACCEPTED_SERVICE_TIERS: ReadonlySet<string> = new Set(["default", "flex"]);

// Codex's fast-mode default; Copilot Direct rejects it ("service_tier is not supported").
const COPILOT_REJECTED_SERVICE_TIER = "priority";

/** The line is the user's knob and is never rewritten; with the opt-in catalog on, its stripped
 *  tier advertisements make Codex send no tier at all, whatever the line says. */
function serviceTierDetail(doc: Record<string, unknown>): string {
  const tier = doc.service_tier;
  if (tier === undefined) return "not pinned";
  if (tier === COPILOT_REJECTED_SERVICE_TIER) {
    return (
      `"${tier}" (Copilot Direct rejects it; the opt-in codex.model-catalog stops Codex from ` +
      `sending any tier, else set service_tier = "default" or "flex" in config.toml)`
    );
  }
  if (typeof tier === "string" && COPILOT_ACCEPTED_SERVICE_TIERS.has(tier)) {
    return `"${tier}" (accepted by Copilot Direct)`;
  }
  return `"${String(tier)}" (unrecognized; left alone)`;
}

export function codexAdapter(): DirectCapableAdapterOf<PreferencePolicy> {
  return withPlannedWrite<PreferencePolicy>({
    id: "codex",
    label: "Codex",
    directCapable: true,
    credentialPolicy: { kind: "preference", agent: "codex" },
    check: checkCodexConfig,
    detectDirect: detectCodexDirect,
    resolveDirectWiring: (ghToken) => directWiringFor(null, ghToken, "probe"),
    async configureProfile(profile, write, options) {
      if (profile !== null) {
        configureCodexConfig(effectiveCodexHome(), codexWriteRequest(write, profile));
        return;
      }
      // The farm derivation records the home only after the write lands in it.
      await withCodexHostFarm((codexHome) =>
        applyCodexConfig(codexHome, write, options.directToken ?? null, null),
      );
    },
    removeProfile(name) {
      removeCodexProfile(effectiveCodexHome(), name);
    },
    planProfileRemoval(name) {
      const codexHome = effectiveCodexHome();
      return { targets: { codexHome }, apply: () => removeCodexProfile(codexHome, name) };
    },
  });
}

export function codexHarness(): Harness {
  return {
    id: "codex",
    label: "Codex",
    cli: "codex",
    adapter: codexAdapter(),
    launch: codexLaunch,
    flags: {
      check: "Codex's config: 0 Direct, 2 proxy or none, 1 other.",
    },
    providerEnvPrefixes: ["OPENAI_", "CODEX_"],
    claims: [CODEX_CATALOG_CLAIM],
    mcp: codexMcpRegistrar(),
    health: {
      home: effectiveCodexHome,
      liveStart: (home, profile) => ({ kind: "launch", launch: codexLiveLaunch(home, profile) }),
    },
    uninstall: codexUninstall,
    env: () => ({ CODEX_HOME: managedCodexHome() }),
    defaultRoute: codexDefaultRoute,
    callable: codexCallable,
    checkNamed(name: ProfileName) {
      const home = effectiveCodexHome();
      const profileToml = codexProfileConfigPath(home, name);
      const status = inspectCodexWiring(
        fs.readTextResult(codexConfigPath(home)),
        null,
        expectedProxyPort(name),
        false,
        {
          profile: name,
          profileToml: fs.readTextResult(profileToml),
        },
      );
      printKeyValue("Codex provider mode", providerModeDetail(status.providerMode));
      printKeyValue(`${name}.config.toml`, profileToml);
      process.exitCode = providerModeExitCode(status.providerMode);
    },
  };
}
