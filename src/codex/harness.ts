// Codex as a harness: what the registry (src/agents/registry.ts) hands every cross-cutting site.
// The mechanics live beside it in this folder.
import { consola } from "consola";
import type {
  DefaultRoute,
  DefaultRouteOptions,
  Harness,
  UninstallNarration,
  UninstallPlan,
} from "../agents/harness.ts";
import { providerModeDetail, providerModeExitCode } from "../agents/provider_mode.ts";
import { copilotApiResolvePort } from "../copilot_api/port.ts";
import type { ProfileName } from "../copilot_api/profile.ts";
import { CopilotEnvRunState } from "../copilot_api/run_state.ts";
import * as fs from "../lib/fs/facade.ts";
import { printKeyValue } from "../lib/terminal/message.ts";
import { codexAdapter, removeCodexDefaultWiring, removeCodexProfile } from "./config.ts";
import { effectiveCodexHome, knownCodexHomes, managedCodexHome, probeCodexFarm } from "./host.ts";
import { inspectCodexWiring } from "./inspect.ts";
import { codexLaunch } from "./launch.ts";
import { codexConfigPath, codexProfileConfigPath } from "./paths.ts";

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

export function codexHarness(): Harness {
  return {
    id: "codex",
    label: "Codex",
    cli: "codex",
    adapter: codexAdapter(),
    launch: codexLaunch,
    flags: {
      sync: "Re-render Codex alone.",
      check: "Codex's config: 0 Direct, 2 proxy or none, 1 other.",
    },
    providerEnvPrefixes: ["OPENAI_", "CODEX_"],
    uninstall: codexUninstall,
    env: () => ({ CODEX_HOME: managedCodexHome() }),
    defaultRoute: codexDefaultRoute,
    checkNamed(name: ProfileName) {
      const home = effectiveCodexHome();
      const profileToml = codexProfileConfigPath(home, name);
      const status = inspectCodexWiring(
        fs.readTextResult(codexConfigPath(home)),
        null,
        Number(copilotApiResolvePort(name)),
        false,
        { profile: name, profileToml: fs.readTextResult(profileToml) },
      );
      printKeyValue("Codex provider mode", providerModeDetail(status.providerMode));
      printKeyValue(`${name}.config.toml`, profileToml);
      process.exitCode = providerModeExitCode(status.providerMode);
    },
  };
}
