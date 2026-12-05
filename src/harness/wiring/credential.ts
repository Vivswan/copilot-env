// How one agent's config obtains the credential at request time: the `static-key` preference, read
// once per write (resolveCredentialWiring), and the port a proxy write reserves right before it lands.
import { Credential } from "../../copilot/auth/credential.ts";
import { ScannableError } from "../../lib/terminal/message.ts";
import { wiringPortFor } from "../../proxy/port.ts";
import { ProxyConfig } from "../../proxy/proxy_config.ts";
import { CopilotEnvConfig, configSetCommand } from "../../store/env_config.ts";
import { agentAuthCommand, type Profile, profileLabel } from "../../store/profile.ts";
import type { DirectCapableAgentId, ProxyWrite } from "../adapter.ts";
import type { ManagedAgentMode } from "../provider_mode.ts";

/**
 * How one agent obtains the credential at request time (the `static-key` scope names the agents
 * that bake it).
 *
 *   command -> the config names a copilot-env command that prints the credential (the default)
 *   static  -> the value itself is written into the config; the agent spawns nothing of ours
 */
export type CredentialWiring = { kind: "command" } | { kind: "static"; token: string };

/**
 * The one place the `static-key` preference is read for a write, per agent. Proxy bakes the
 * daemon's own API key (minted here if absent, like wiringPortFor reserving the port); direct
 * bakes the GitHub credential, `directToken` when the caller already resolved it. A value that
 * cannot be resolved throws: an unresolvable static credential is a failed write, never a silent
 * command fallback.
 */
export function resolveCredentialWiring(
  agent: DirectCapableAgentId,
  mode: ManagedAgentMode,
  profile: Profile,
  directToken?: string | null,
): CredentialWiring {
  const config = new CopilotEnvConfig();
  if (!config.staticKeyFor(agent, profile)) return { kind: "command" };
  if (mode === "proxy") {
    return { kind: "static", token: ProxyConfig.forProfile(profile).ensureApiKey() };
  }
  const resolved =
    typeof directToken === "string"
      ? { token: directToken, reason: null }
      : new Credential(undefined, profile).resolveWithReason();
  if (resolved.token === null) {
    const authCommand = agentAuthCommand(profile);
    throw new ScannableError({
      headline: `static-key is ${config.staticKeyScope(profile)} but no credential resolves to bake.`,
      evidence: [resolved.reason],
      lead: "Pick one:",
      actions: [
        [authCommand, "store a credential to bake"],
        [configSetCommand("static-key", "none", profile), "go back to the resolver command"],
      ],
    });
  }
  return { kind: "static", token: resolved.token };
}

/** The GitHub token a static DIRECT wiring already resolved, so the identity probe and Desktop's
 *  discovery reuse it instead of resolving (for gh-cli, spawning) again. Undefined for the command
 *  shape AND for proxy: a proxy static write holds the daemon's API key, which is no GitHub
 *  credential and must never be sent upstream as one. */
export function resolvedDirectToken(
  mode: ManagedAgentMode,
  credential: CredentialWiring,
): string | undefined {
  return mode === "direct" && credential.kind === "static" ? credential.token : undefined;
}

/** A writer PEEKS a proxy profile's port (copilotApiResolvePort) so computing its text writes
 *  nothing; right before its write it RESERVES it here (wiringPortFor, a write path) and refuses a
 *  port that moved in between, which would bake a base URL the text never showed. A writer that
 *  threw before this point left no reservation behind. */
export function reservePlannedPort(profile: Profile, plannedPort: string): void {
  const port = wiringPortFor(profile);
  if (port !== plannedPort) {
    throw new Error(
      `${profileLabel(profile)}'s proxy port moved from ${plannedPort} to ${port} while the ` +
        "wiring was being planned; re-run the command",
    );
  }
}

/** A proxy-only agent's write, whatever the profile's mode: the daemon's own API key baked, since
 *  such an agent carries the key in its environment and runs no resolver command of ours. Minted
 *  here when absent, as the `static-key` proxy write mints it. */
export function proxyOnlyWrite(profile: Profile): ProxyWrite {
  return {
    mode: "proxy",
    credential: { kind: "static", token: ProxyConfig.forProfile(profile).ensureApiKey() },
  };
}
