// The single place every agent's effective wiring is read together; every "are the agents
// direct?" consumer goes through here so the answer cannot drift. The two predicates at the
// bottom answer two DIFFERENT questions: pick by question, not by name.
import { type ClaudeWiringStatus, inspectClaudeWiring } from "../claude/config.ts";
import { resolveClaudeHome, settingsPathFor } from "../claude/paths.ts";
import { effectiveCodexHome } from "../codex/host.ts";
import { type CodexWiringStatus, inspectCodexWiring } from "../codex/inspect.ts";
import { codexConfigPath } from "../codex/paths.ts";
import { CopilotEnvState } from "../copilot_api/env_state.ts";
import { isDirectBaseUrl } from "../copilot_api/integration_identity.ts";
import { profileHomeNames } from "../copilot_api/paths.ts";
import { copilotApiResolvePort } from "../copilot_api/port.ts";
import type { ProfileName } from "../copilot_api/profile.ts";
import { readTextResult } from "../utils/fs_facade.ts";
import { resolveAgentCli } from "./cli_install.ts";

/** Overrides for tests and callers that already resolved the homes/port; the defaults are the
 *  effective ones (effectiveCodexHome, resolveClaudeHome, copilotApiResolvePort). */
interface AgentWiringOptions {
  /** The Codex home whose config.toml is read; absent = effectiveCodexHome(). */
  codexHome?: string;

  /** The Claude home whose settings.json is read; absent = resolveClaudeHome(). */
  claudeHome?: string;

  /** The proxy port a loopback base URL must name; absent = copilotApiResolvePort(). */
  expectedPort?: number;

  /** Whether an agy is on PATH (a proxy user under every mode); absent = looked up. */
  antigravityInstalled?: boolean;
}

/** Both DEFAULT selections' full wiring statuses, read from the effective homes. */
export function readAgentWirings(opts: AgentWiringOptions = {}): {
  codex: CodexWiringStatus;
  claude: ClaudeWiringStatus;
} {
  const expectedPort = opts.expectedPort ?? Number(copilotApiResolvePort());
  const codexHome = opts.codexHome ?? effectiveCodexHome();
  // Both classifiers take the three-way read themselves: an unreadable config
  // classifies as other/read-error (present but not ours to touch), never as
  // "none", which would let a best-effort caller treat it as free to write over.
  const codex = inspectCodexWiring(
    readTextResult(codexConfigPath(codexHome)),
    null,
    expectedPort,
    false,
  );
  const claudeHome = opts.claudeHome ?? resolveClaudeHome();
  const claude = inspectClaudeWiring(readTextResult(settingsPathFor(claudeHome)), expectedPort);
  return { codex, claude };
}

/** Antigravity reaches Copilot through the proxy under every mode, so an installed agy is a proxy
 *  user whatever the wirings say; absent, it is nobody's concern. */
export function antigravityInstalled(): boolean {
  return resolveAgentCli("agy").kind !== "absent";
}

/**
 * Health's question: when false, a down daemon on that port is not a failure. True when an agy is
 * installed (its proxy is always needed); otherwise false only when both Direct-capable agents are
 * Direct AND Claude's base URL does not point at the local proxy: Claude's MODE
 * keys off apiKeyHelper alone, so a direct helper with a proxy ANTHROPIC_BASE_URL reads "direct"
 * while its traffic goes to the daemon. A base URL routed elsewhere does not count, and named
 * profiles are ignored (a proxy profile runs its own daemon in its own home). For "unused by
 * everything" see proxyUnusedEverywhere.
 */
export function defaultSetupNeedsProxy(opts: AgentWiringOptions = {}): boolean {
  if (opts.antigravityInstalled ?? antigravityInstalled()) return true;
  const { codex, claude } = readAgentWirings(opts);
  return !(
    codex.providerMode === "direct" &&
    claude.providerMode === "direct" &&
    !claude.baseUrlMatches
  );
}

/**
 * The float's question: unused by the default selection AND every named profile, so floating
 * against npm would be wasted work. Stricter than the inverse of defaultSetupNeedsProxy: a named
 * profile's home counts as proxy use unless its slot records Direct (every named wiring makes a
 * home, since agy's key is minted into it, so a Direct slot's home alone proves nothing; a home
 * with no slot keeps counting), an installed agy counts
 * (it reaches Copilot through the proxy under every mode), and Claude must carry exactly the
 * managed Direct base URL. Any read failure counts as "maybe used", so uncertain wiring floats
 * normally.
 */
export function proxyUnusedEverywhere(opts: AgentWiringOptions = {}): boolean {
  try {
    if (opts.antigravityInstalled ?? antigravityInstalled()) return false;
    const state = new CopilotEnvState();
    const homeInUse = (name: ProfileName): boolean => {
      const { exists, slot } = state.profileSlotStatus(name);
      // Only a slot that records Direct explains its home away (the minted agy key); a home with
      // no slot, or a slot still deciding, was made by a daemon start or a deleted profile.
      return !(exists && slot.mode === "direct");
    };
    if (profileHomeNames().some(homeInUse)) return false;
    const { codex, claude } = readAgentWirings(opts);
    return (
      codex.providerMode === "direct" &&
      claude.providerMode === "direct" &&
      claude.baseUrl !== null &&
      isDirectBaseUrl(claude.baseUrl)
    );
  } catch {
    return false;
  }
}
