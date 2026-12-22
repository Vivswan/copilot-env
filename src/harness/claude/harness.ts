// Claude Code as a harness: what the registry (../registry.ts) hands every cross-cutting
// site. The mechanics live beside it in this folder.
import { consola } from "consola";
import { isDirectBaseUrl } from "../../copilot/integration_identity.ts";
import { isClaudeModelId } from "../../copilot/models/model_ids.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import * as fs from "../../lib/fs/facade.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { caught, printKeyValue, scannable } from "../../lib/terminal/message.ts";
import { copilotApiResolvePort, expectedProxyPort } from "../../proxy/port.ts";
import type { ProfileName } from "../../store/profile.ts";
import type { DirectCapableAdapterOf, PreferencePolicy } from "../adapter.ts";
import type {
  DefaultRoute,
  DefaultRouteOptions,
  Harness,
  UninstallNarration,
  UninstallPlan,
} from "../harness.ts";
import {
  type AgentProviderMode,
  MANAGED_MODE_DETAIL,
  providerModeDetail,
  providerModeExitCode,
} from "../provider_mode.ts";
import { resolvedDirectToken, withPlannedWrite } from "../wiring/credential.ts";
import { directWiringFor } from "../wiring/direct.ts";
import { plannedMcpJsonRemoval, removeMcpJsonRegistration } from "../wiring/mcp_json_file.ts";
import {
  CLAUDE_CREDENTIAL_POLICY,
  claudeProfileArtifacts,
  configureClaudeConfig,
  removeClaudeDefaultWiring,
  removeClaudeProfile,
  syncDefaultWebSearch,
} from "./config.ts";
import {
  CLAUDE_DESKTOP_CLAIM,
  listClaudeDesktopOwnedArtifacts,
  removeAllClaudeDesktopWiring,
  removeClaudeDesktopEntry,
  syncClaudeDesktopWiring,
} from "./desktop/entry.ts";
import { printClaudeDesktopCheck, reconcileClaudeDesktopWiring } from "./desktop/reconcile.ts";
import { detectClaudeDirect } from "./direct_probe.ts";
import { AUTH_TOKEN_ENV, BASE_URL_ENV, inspectClaudeWiring } from "./inspect.ts";
import { claudeLaunch, claudeLiveLaunch, managedClaudeBaseUrl } from "./launch.ts";
import { CLAUDE_MCP_FILE, claudeJsonPath, claudeMcpRegistrar } from "./mcp_registration.ts";
import { resolveClaudeHome, settingsPathFor } from "./paths.ts";
import { WEB_SEARCH_DENY_CLAIM } from "./web_search.ts";

/** The take-back's notice, on stderr with the rest of `agent mcp --remove`'s report. */
const logger = createStderrLogger();

/** An exact-path OWNED WebSearch deny is stripped even from a foreign-edited config, ownership
 *  being the proof; the MCP registration is the deny's web-search replacement, so it goes only once
 *  no owned deny remains. Desktop's owned entries are resolved with the rest of the plan, so the
 *  sweep takes exactly what the dry run named. The profiles' files went with their profiles. */
function claudeUninstall(): UninstallPlan {
  const claudeHome = resolveClaudeHome();
  const mcpRegistration = plannedMcpJsonRemoval(CLAUDE_MCP_FILE);
  const desktop = listClaudeDesktopOwnedArtifacts();
  return {
    targets: { claudeHome, mcpRegistration, desktop },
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
          removeMcpJsonRegistration(CLAUDE_MCP_FILE);
        } catch (e) {
          consola.warn(
            caught(e, (message) => `could not remove the copilot-env MCP registration: ${message}`),
          );
        }
      }
      try {
        removeAllClaudeDesktopWiring(desktop);
      } catch (e) {
        consola.warn(
          caught(e, (message) => `could not remove the Claude Desktop entries: ${message}`),
        );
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

function claudeModeDetail(mode: AgentProviderMode): string {
  switch (mode) {
    case "direct":
    case "proxy":
      return MANAGED_MODE_DETAIL[mode];
    case "other":
      return "custom Claude provider (not managed)";
    case "none":
      return "not configured (proxy is the default)";
    default:
      return assertNever(mode);
  }
}

/** Exit-code contract for `--check`, consumed by the `cl` launcher. */
function checkClaudeConfig(): void {
  const claudeHome = resolveClaudeHome();
  const settingsPath = settingsPathFor(claudeHome);
  const status = inspectClaudeWiring(
    fs.readTextResult(settingsPath),
    Number(copilotApiResolvePort()),
  );
  printKeyValue(
    "Claude provider mode",
    `${status.providerMode} (${claudeModeDetail(status.providerMode)})`,
  );
  printKeyValue("settings.json", settingsPath);
  if (status.providerMode === "direct" || status.providerMode === "proxy") {
    if (status.credential === "command") printKeyValue("apiKeyHelper", status.helperPath);
    else printKeyValue("credential", `static ${AUTH_TOKEN_ENV} (static-key; no apiKeyHelper)`);
    printKeyValue(BASE_URL_ENV, String(status.baseUrl));
  }
  process.exitCode = providerModeExitCode(status.providerMode);
}

export function claudeAdapter(): DirectCapableAdapterOf<PreferencePolicy> {
  return withPlannedWrite<PreferencePolicy>({
    id: "claude",
    label: "Claude",
    directCapable: true,
    credentialPolicy: CLAUDE_CREDENTIAL_POLICY,
    check: checkClaudeConfig,
    detectDirect: detectClaudeDirect,
    // The skeleton passes the token it already resolved so gh-cli is not spawned twice.
    resolveDirectWiring: (ghToken) => directWiringFor(null, ghToken, "probe"),
    async configureProfile(profile, write, options) {
      configureClaudeConfig(resolveClaudeHome(), { ...write, profile });
      // Desktop reads its own config library, not settings.json, so every rewire reconciles it.
      // The default's caller hands over the credential it resolved; a static write already holds
      // the token: either way Desktop's discovery must not resolve it again.
      await syncClaudeDesktopWiring({
        ...write,
        profile,
        quiet: options.quiet,
        directToken:
          options.directToken === undefined
            ? resolvedDirectToken(write.mode, write.credential)
            : options.directToken,
      });
    },
    removeProfile(name) {
      removeClaudeProfile(resolveClaudeHome(), name);
      removeClaudeDesktopEntry(name);
    },
    planProfileRemoval(name) {
      const claudeHome = resolveClaudeHome();
      const artifacts = claudeProfileArtifacts(claudeHome, name);
      return {
        targets: { artifacts },
        apply: () => removeClaudeProfile(claudeHome, name, artifacts),
      };
    },
  });
}

export function claudeHarness(): Harness {
  return {
    id: "claude",
    label: "Claude",
    cli: "claude",
    adapter: claudeAdapter(),
    launch: claudeLaunch,
    flags: {
      check: "Claude Code's settings file: 0 Direct, 2 proxy or none, 1 other.",
    },
    providerEnvPrefixes: ["ANTHROPIC_", "CLAUDE_"],
    claims: [WEB_SEARCH_DENY_CLAIM, CLAUDE_DESKTOP_CLAIM],
    // The pair applied in place of a take-back (the key still on) is a registration not removed.
    mcp: claudeMcpRegistrar(() => {
      const home = resolveClaudeHome();
      const { denyRemoved, registration } = syncDefaultWebSearch(home);
      if (denyRemoved && !fs.dryRunActive()) {
        logger.info(`  managed WebSearch deny removed from ${settingsPathFor(home)}`);
      }
      return registration ?? "failed";
    }),
    health: {
      home: () => resolveClaudeHome(),
      liveStart: (home, profile) => ({ kind: "launch", launch: claudeLiveLaunch(home, profile) }),
    },
    uninstall: claudeUninstall,
    env: (profile) => ({ [BASE_URL_ENV]: managedClaudeBaseUrl(profile) }),
    defaultRoute: claudeDefaultRoute,
    callable: () => isClaudeModelId,
    checkNamed(name: ProfileName) {
      const path = settingsPathFor(resolveClaudeHome(), name);
      const status = inspectClaudeWiring(fs.readTextResult(path), expectedProxyPort(name), name);
      printKeyValue("Claude provider mode", providerModeDetail(status.providerMode));
      printKeyValue(`settings-${name}.json`, path);
      process.exitCode = providerModeExitCode(status.providerMode);
    },
    // The default's Desktop entry rode on the write itself; the reconcile covers the named profiles.
    afterDefaultSync: () => reconcileClaudeDesktopWiring(),
    afterNamedSweep: () => reconcileClaudeDesktopWiring({ quiet: true }),
    afterNamedSync: (name) => reconcileClaudeDesktopWiring({ only: name }),
    afterDefaultCheck: printClaudeDesktopCheck,
  };
}
