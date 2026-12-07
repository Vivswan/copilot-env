// How one agent's config obtains the credential at request time: the `static-key` preference, read
// once per write (resolveCredentialWiring), and the port a proxy write reserves right before it lands.
import { Credential } from "../../copilot/auth/credential.ts";
import { ScannableError, type ScannableParts } from "../../lib/terminal/message.ts";
import { wiringPortFor } from "../../proxy/port.ts";
import { ProxyConfig } from "../../proxy/proxy_config.ts";
import { CopilotEnvConfig, configSetCommand } from "../../store/env_config.ts";
import type { ProfileMode } from "../../store/env_state.ts";
import { agentAuthCommand, type Profile, profileLabel } from "../../store/profile.ts";
import type {
  CredentialPolicy,
  CredentialWiringFor,
  DirectCapableAdapterOf,
  ManagedMode,
  ProxyWrite,
} from "../adapter.ts";
import type { HarnessId } from "../harness.ts";
import { harnessDirectWiring } from "./direct.ts";

/**
 * How one agent obtains the credential at request time (the `static-key` scope names the agents
 * that bake it).
 *
 *   command -> the config names a copilot-env command that prints the credential (the default)
 *   static  -> the value itself is written into the config; the agent spawns nothing of ours
 */
export type StaticCredential = { kind: "static"; token: string };

export type CredentialWiring = { kind: "command" } | StaticCredential;

/**
 * The one place the `static-key` preference is read for a write, per agent (its policy says
 * whether the preference applies at all). Proxy bakes the daemon's own API key (minted here if
 * absent, like wiringPortFor reserving the port); direct bakes the GitHub credential,
 * `directToken` when the caller already resolved it. A value that cannot be resolved throws: an
 * unresolvable static credential is a failed write, never a silent command fallback.
 */
export function resolveCredentialWiring<P extends CredentialPolicy>(
  policy: P,
  mode: ProfileMode,
  profile: Profile,
  directToken?: string | null,
): CredentialWiringFor<P> {
  // The one place the policy's promise is made good: the command shape leaves only under the
  // preference, so the conditional type's static arm holds for an always-static policy.
  const command = { kind: "command" } as CredentialWiringFor<P>;
  const config = new CopilotEnvConfig();
  if (policy.kind === "preference" && !config.staticKeyFor(policy.agent, profile)) {
    return command;
  }
  if (mode === "proxy") {
    return { kind: "static", token: ProxyConfig.forProfile(profile).ensureApiKey() };
  }
  const resolved =
    typeof directToken === "string"
      ? { token: directToken, reason: null }
      : new Credential(undefined, profile).resolveWithReason();
  if (resolved.token === null) {
    throw new ScannableError(nothingToBake(policy, profile, config, resolved.reason));
  }
  return { kind: "static", token: resolved.token };
}

/** The refusal when no credential resolves to bake. Under the preference the scope can go back to
 *  the resolver command; an always-static agent has no command slot, so storing one is the repair. */
function nothingToBake(
  policy: CredentialPolicy,
  profile: Profile,
  config: CopilotEnvConfig,
  reason: string,
): ScannableParts {
  const store: [string, string] = [agentAuthCommand(profile), "store a credential to bake"];
  if (policy.kind === "always-static") {
    return {
      headline: "the agent carries the credential value itself, and none resolves to bake.",
      evidence: [reason],
      lead: "Fix:",
      actions: [store],
    };
  }
  return {
    headline: `static-key is ${config.staticKeyScope(profile)} but no credential resolves to bake.`,
    evidence: [reason],
    lead: "Pick one:",
    actions: [
      store,
      [configSetCommand("static-key", "none", profile), "go back to the resolver command"],
    ],
  };
}

/** A write's mode as `harness` takes it: a Direct write under the harness's own identity
 *  (harnessDirectWiring); a proxy write, or a Direct one with no pair, as it came. */
function harnessManagedMode(mode: ManagedMode, harness: HarnessId): ManagedMode {
  if (mode.mode !== "direct" || mode.direct === null) return mode;
  return { mode: "direct", direct: harnessDirectWiring(mode.direct, harness) };
}

/** The ONE constructor of a Direct-capable adapter: `planWrite` is derived here over the arm's
 *  own `configureProfile`, so the credential the policy resolves and the write's credential type
 *  are bound in one closure, and an always-static agent's writer never meets the command shape.
 *  The identity the writer bakes is the harness's own (harnessManagedMode), bound here too, so no
 *  harness's writer reads the per-harness pins itself. */
export function withPlannedWrite<P extends CredentialPolicy>(
  arm: Omit<DirectCapableAdapterOf<P>, "planWrite">,
): DirectCapableAdapterOf<P> {
  return {
    ...arm,
    planWrite(profile, mode, directToken) {
      const credential = resolveCredentialWiring(arm.credentialPolicy, mode, profile, directToken);
      return {
        credential,
        run: (identity, options) =>
          arm.configureProfile(
            profile,
            { ...harnessManagedMode(identity, arm.id), credential },
            options,
          ),
      };
    },
  };
}

/** The GitHub token a static DIRECT wiring already resolved, so the identity probe and Desktop's
 *  discovery reuse it instead of resolving (for gh-cli, spawning) again. Undefined for the command
 *  shape AND for proxy: a proxy static write holds the daemon's API key, which is no GitHub
 *  credential and must never be sent upstream as one. */
export function resolvedDirectToken(
  mode: ProfileMode,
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
