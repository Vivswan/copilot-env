// The write half of a NAMED profile: every harness from the store slot (the source of truth), the
// direct identity resolved once and baked into each. The harness list is the registry's.
import { directOverlay, storeProbedPair } from "../../copilot/direct_pair.ts";
import { isEnoentOrNotdir } from "../../lib/fs/errno.ts";
import * as fs from "../../lib/fs/facade.ts";
import { caught, type Message, ScannableError } from "../../lib/terminal/message.ts";
import { stopTrackedProxy } from "../../proxy/daemon.ts";
import { DAEMON_SIGKILL_GRACE_MS } from "../../proxy/process_scan.ts";
import { CopilotEnvConfig } from "../../store/env_config.ts";
import {
  CopilotEnvState,
  type ProfileMode,
  type ProvisionedCredential,
} from "../../store/env_state.ts";
import { profileHome } from "../../store/paths.ts";
import {
  agentStopCommand,
  type Profile,
  type ProfileName,
  profileLabel,
} from "../../store/profile.ts";
import type { AgentAdapter, ManagedMode, ProfileRemovalPlan } from "../adapter.ts";
import { allAgents, enabledAgents, enabledHarnesses, noAgentOnError } from "../registry.ts";
import { proxyOnlyWrite, resolvedDirectToken } from "./credential.ts";
import {
  type DirectResolution,
  type DirectWiring,
  directWiringFor,
  resolveDirectWiring,
} from "./direct.ts";

/** The optional knobs of one profile wiring: the credential the caller already holds (so no second
 *  gh-cli spawn). */
export interface ProfileWiringOptions {
  /** The credential the caller already holds, so gh-cli is not spawned twice. */
  credentialToken?: string | null;

  /** An explicit sync's refetch of a rendered model list (AgentProfileWriteOptions.refresh). */
  refresh?: boolean;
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
  const agents = enabledAgents();
  if (agents.length === 0) throw noAgentOnError();
  return wireProfileAgents(name, mode, quiet, direct, agents, options);
}

/** wireManagedAgents over `agents` alone: `agent profile <name> set identity --<agent>` re-renders
 *  one agent's files from the same slot the same way. A landing (a credential, a mode) always takes
 *  every managed agent, so it goes through wireManagedAgents. */
export async function wireProfileAgents(
  name: ProfileName,
  mode: ProfileMode,
  quiet: boolean,
  direct: DirectResolution,
  agents: readonly AgentAdapter[],
  options: ProfileWiringOptions = {},
): Promise<void> {
  const { credentialToken, refresh } = options;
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
        run: () => agent.configureProfile(name, proxyOnlyWrite(name), { quiet, refresh }),
      });
      continue;
    }
    const planned = agent.planWrite(name, mode, token);
    token ??= resolvedDirectToken(mode, planned.credential);
    writes.push({ agent, run: (identity) => planned.run(identity, { quiet, refresh }) });
  }
  // A probing wiring that ends in a definitive refusal throws here, after the credential landed,
  // and the files keep the previous pair: a credential refused under every identity works under
  // none, the error names the repair, and the next credential landing probes again. Deleting the
  // files would take the user's own keys in settings-<name>.json and the Desktop entry with them.
  // Proxy-only agents alone (a `set identity --<id>` re-render of one) make no request.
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

/** The wiring of a named profile whose credential resolves: one atomic commit of the whole slot
 *  BEFORE the writes, so the store never holds a half profile; a wiring failure leaves a
 *  complete-but-unwired slot that a re-add or `agent sync` re-derives. `validated` is the Direct
 *  pair a probe already selected and passed: it is stored and rendered as it is, so both agents
 *  bake what was validated; null (a flagged add) selects at the landing. */
export async function landNamedProfile(
  name: ProfileName,
  mode: ProfileMode,
  credential: ProvisionedCredential,
  adapters: readonly AgentAdapter[],
  validated: DirectWiring | null = null,
): Promise<void> {
  new CopilotEnvState().commitProfile(name, { credential, mode });
  if (validated !== null) {
    storeProbedPair(
      name,
      { integrationId: validated.directIntegrationId, apiBase: validated.directBaseUrl },
      directOverlay(name),
    );
  }
  await wireProfileAgents(name, mode, false, validated === null ? "probe" : "stored", adapters);
}

/** A daemon stop that must be CONFIRMED before anything of the profile's is deleted: a kill
 *  survivor, or a stop refused because the pid could not be corroborated as ours, throws
 *  `refusal`, since deleting under a possibly-live daemon would corrupt what it is writing. A dry
 *  run takes the same refusal and otherwise sends no signal (stopTrackedProxy). */
export async function stopDaemonOrThrow(profile: Profile, refusal: () => string): Promise<void> {
  const { stopped } = await stopTrackedProxy(DAEMON_SIGKILL_GRACE_MS, profile);
  if (!stopped) throw new Error(refusal());
}

/** Dependency order: the daemon holds the credential in memory and an unstoppable one throws before
 *  anything is deleted; the store slot goes in one atomic write, credential and mode together.
 *  Every removal goes through the facade, so a dry run names each file and slot key it would take.
 *  Shared with `agent uninstall`, which hands over the `removals` it planned before its first step
 *  (planProfileRemoval); without them each agent removes the profile whole. */
export async function deleteProfileEverywhere(
  name: ProfileName,
  removals?: readonly ProfileRemovalPlan[],
): Promise<void> {
  await stopDaemonOrThrow(
    name,
    () =>
      `${profileLabel(name)}'s proxy daemon did not stop; retry, or stop it manually ` +
      `(\`${agentStopCommand(name)}\`) before deleting`,
  );
  if (removals === undefined) for (const agent of allAgents()) agent.removeProfile(name);
  else for (const removal of removals) removal.apply();
  new CopilotEnvState().deleteProfile(name);
  new CopilotEnvConfig().deleteProfile(name);
  try {
    fs.rm(profileHome(name), { recursive: true, force: true });
  } catch (e) {
    // A lookup under a regular file where `profiles/` should be is ENOTDIR: nothing of the
    // profile's is there to remove.
    if (!isEnoentOrNotdir(e)) throw e;
  }
}

/** Every NAMED profile from its slot, quiet and discovery-free (the launcher's hook); the
 *  default's re-render is `agent sync`'s, which counts it in. One broken profile never blocks the
 *  rest: `onFailure` says each failure as it happens, framed with its profile (the caller's
 *  narration, before the after-sweep hooks say theirs), and the count is the caller's exit code. */
export async function syncNamedProfiles(
  onFailure: (failure: Message) => void,
): Promise<{ synced: number; failed: number }> {
  let synced = 0;
  let failed = 0;
  const state = new CopilotEnvState();
  for (const name of state.profileNames()) {
    const slot = state.readProfileSlot(name);
    if (slot.kind !== "complete") continue;
    try {
      // Quiet (no Desktop discovery: the default's sync did that) but a refresh, as every
      // explicit sync is: a rendered picker is fetched again.
      await wireManagedAgents(name, slot.mode, true, "stored", { refresh: true });
      synced++;
    } catch (e) {
      failed++;
      onFailure(caught(e, (message) => `could not sync ${profileLabel(name)}: ${message}`));
    }
  }
  // Cleanup only: the profile writes above landed their own entries, and the launcher hot path
  // never probes or discovers. Zero complete profiles still sweep.
  for (const harness of enabledHarnesses()) await harness.afterNamedSweep?.();
  return { synced, failed };
}
