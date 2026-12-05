// Claude Code as a harness: what the registry (src/agents/registry.ts) hands every cross-cutting
// site. The mechanics live beside it in this folder.
import { consola } from "consola";
import { printClaudeDesktopCheck, reconcileClaudeDesktopWiring } from "../agents/claude_desktop.ts";
import type {
  DefaultRoute,
  DefaultRouteOptions,
  Harness,
  UninstallNarration,
  UninstallPlan,
} from "../agents/harness.ts";
import { providerModeDetail, providerModeExitCode } from "../agents/provider_mode.ts";
import { isDirectBaseUrl } from "../copilot_api/integration_identity.ts";
import { copilotApiResolvePort } from "../copilot_api/port.ts";
import type { ProfileName } from "../copilot_api/profile.ts";
import * as fs from "../lib/fs/facade.ts";
import { caught, printKeyValue, scannable } from "../lib/terminal/message.ts";
import {
  BASE_URL_ENV,
  claudeAdapter,
  inspectClaudeWiring,
  managedClaudeBaseUrl,
  removeClaudeDefaultWiring,
} from "./config.ts";
import { claudeLaunch } from "./launch.ts";
import {
  claudeJsonPath,
  plannedClaudeMcpRemoval,
  removeClaudeMcpRegistration,
} from "./mcp_registration.ts";
import { resolveClaudeHome, settingsPathFor } from "./paths.ts";

/** The default Claude wiring, then the MCP registration once no owned deny remains. An exact-path
 *  OWNED WebSearch deny is stripped even from a foreign-edited config, ownership being the proof;
 *  the MCP registration is the deny's web-search replacement, so it goes only once no owned deny
 *  remains. The profiles' files went with their profiles. */
function claudeUninstall(): UninstallPlan {
  const claudeHome = resolveClaudeHome();
  const mcpRegistration = plannedClaudeMcpRemoval();
  return {
    targets: { claudeHome, mcpRegistration },
    apply(): UninstallNarration {
      const { ownedDenyRemains } = removeClaudeDefaultWiring(claudeHome);
      if (ownedDenyRemains) {
        consola.warn(
          scannable({
            headline: "the copilot-env WebSearch deny could not be removed.",
            evidence: [
              `the file could not be read, parsed, or rewritten: ${settingsPathFor(claudeHome)}`,
              "the copilot-env MCP registration stays as its marker (it stops working once copilot-env is gone)",
            ],
            lead: "Then:",
            actions: [
              ["1.", `remove the deny by hand from ${settingsPathFor(claudeHome)}`],
              ["2.", `remove the copilot-env entry from ${claudeJsonPath()}`],
            ],
          }),
        );
      } else if (mcpRegistration !== null) {
        try {
          removeClaudeMcpRegistration();
        } catch (e) {
          consola.warn(
            caught(e, (message) => `could not remove the copilot-env MCP registration: ${message}`),
          );
        }
      }
      return () => consola.info("Removed the copilot-env Claude wiring.");
    },
  };
}

/** Claude's MODE keys off apiKeyHelper alone, so a direct helper under a base URL at the daemon's
 *  port reads "direct" while its traffic goes to the daemon: the route follows the base URL. */
function claudeDefaultRoute({ home, expectedPort }: DefaultRouteOptions): DefaultRoute {
  const settings = fs.readTextResult(settingsPathFor(home ?? resolveClaudeHome()));
  const wiring = inspectClaudeWiring(settings, expectedPort);
  if (
    wiring.providerMode === "proxy" ||
    (wiring.providerMode === "direct" && wiring.baseUrlMatches)
  ) {
    return { kind: "proxy" };
  }
  if (wiring.providerMode === "direct") {
    return { kind: "direct", exact: wiring.baseUrl !== null && isDirectBaseUrl(wiring.baseUrl) };
  }
  return { kind: "other" };
}

export function claudeHarness(): Harness {
  return {
    id: "claude",
    label: "Claude",
    cli: "claude",
    adapter: claudeAdapter(),
    launch: claudeLaunch,
    flags: {
      sync: "Re-render Claude Code alone.",
      check: "Claude Code's settings file: 0 Direct, 2 proxy or none, 1 other.",
    },
    providerEnvPrefixes: ["ANTHROPIC_", "CLAUDE_"],
    uninstall: claudeUninstall,
    env: (profile) => ({ [BASE_URL_ENV]: managedClaudeBaseUrl(profile) }),
    defaultRoute: claudeDefaultRoute,
    checkNamed(name: ProfileName) {
      const path = settingsPathFor(resolveClaudeHome(), name);
      const status = inspectClaudeWiring(
        fs.readTextResult(path),
        Number(copilotApiResolvePort(name)),
        name,
      );
      printKeyValue("Claude provider mode", providerModeDetail(status.providerMode));
      printKeyValue(`settings-${name}.json`, path);
      process.exitCode = providerModeExitCode(status.providerMode);
    },
    // The default's Desktop entry rode on the write itself; the reconcile covers the named profiles.
    afterDefaultSync: () => reconcileClaudeDesktopWiring(),
    afterNamedSweep: () => reconcileClaudeDesktopWiring({ quiet: true }),
    afterDefaultCheck: printClaudeDesktopCheck,
  };
}
