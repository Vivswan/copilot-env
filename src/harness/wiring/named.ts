// The write half of a NAMED profile: every harness from the store slot (the source of truth), the
// direct identity resolved once and baked into each. The harness list is the registry's.
import { caught, type Message, ScannableError } from "../../lib/terminal/message.ts";
import type { ProfileMode } from "../../store/env_state.ts";
import { type ProfileName, profileLabel } from "../../store/profile.ts";
import type { AgentAdapter, ManagedMode } from "../adapter.ts";
import { managedAgents } from "../registry.ts";
import {
  type CredentialWiring,
  proxyOnlyWrite,
  resolveCredentialWiring,
  resolvedDirectToken,
} from "./credential.ts";
import { type DirectResolution, directWiringFor, resolveDirectWiring } from "./direct.ts";

/** The optional knobs of one profile wiring: the credential the caller already holds (so no second
 *  gh-cli spawn). */
export interface ProfileWiringOptions {
  credentialToken?: string | null;
}

/** Every adapter runs even after one throws, and the collected failures then fail the wiring as
 *  a whole. Direct resolves the client identity ONCE into the ManagedWrite (from
 *  `credentialToken` when the caller already holds the credential), so every agent and their
 *  derived surfaces bake the same value without re-probing. The credential is per agent (the
 *  `static-key` scope) and resolved from the store at most once: the first static resolution's
 *  token feeds the next agent's and the identity probe. */
export function wireManagedAgents(
  name: ProfileName,
  mode: ProfileMode,
  quiet: boolean,
  direct: DirectResolution,
  options: ProfileWiringOptions = {},
): Promise<void> {
  return wireProfileAgents(name, mode, quiet, direct, managedAgents(), options);
}

/** wireManagedAgents over `agents` alone: `agent profile <name> sync --<agent>` re-renders one
 *  agent's files from the same slot the same way. A landing (a credential, a mode) always takes
 *  every agent, so it goes through wireManagedAgents. */
export async function wireProfileAgents(
  name: ProfileName,
  mode: ProfileMode,
  quiet: boolean,
  direct: DirectResolution,
  agents: readonly AgentAdapter[],
  options: ProfileWiringOptions = {},
): Promise<void> {
  const { credentialToken } = options;
  let token = credentialToken;
  // A proxy-only agent's write needs no identity and is typed as the proxy write alone, so it is
  // bound in full here, inside the narrowed arm. A Direct-capable one waits for the identity
  // resolved once below, and only when such a write is among the selected.
  const writes: { agent: AgentAdapter; run: (identity: ManagedMode) => void | Promise<void> }[] =
    [];
  for (const agent of agents) {
    if (!agent.directCapable) {
      writes.push({
        agent,
        run: () => agent.configureProfile(name, proxyOnlyWrite(name), { quiet }),
      });
      continue;
    }
    const credential: CredentialWiring = resolveCredentialWiring(agent.id, mode, name, token);
    token ??= resolvedDirectToken(mode, credential);
    writes.push({
      agent,
      run: (identity) => agent.configureProfile(name, { ...identity, credential }, { quiet }),
    });
  }
  // A probing wiring that ends in a definitive refusal throws here, after the credential landed,
  // and the files keep the previous pair: a credential refused under every identity works under
  // none, the error names the repair, and the next credential landing probes again. Deleting the
  // files would take the user's own keys in settings-<name>.json and the Desktop entry with them.
  // A selection of proxy-only agents alone (`sync --<id>`) makes no request.
  const needsIdentity = mode === "direct" && agents.some((agent) => agent.directCapable);
  const identity: ManagedMode = needsIdentity
    ? {
        mode: "direct",
        direct: await (direct === "probe"
          ? directWiringFor(name, token, "land")
          : resolveDirectWiring(name, token)),
      }
    : { mode: "proxy" };
  const failures: Message[] = [];
  for (const { agent, run } of writes) {
    try {
      await run(identity);
    } catch (e) {
      failures.push(caught(e, (message) => `${agent.label}: ${message}`));
    }
  }
  if (failures.length > 0) {
    throw new ScannableError({
      headline: `could not wire ${profileLabel(name)}:`,
      evidence: failures,
    });
  }
}
