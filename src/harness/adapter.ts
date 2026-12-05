// The AgentAdapter contract behind `agent profile sync --codex` / `agent profile sync --claude` /
// `agent init`. This module imports NEITHER codex/ nor claude/: each agent file builds its own
// adapter, and the default profile's writers (landing.ts) drive it, so the dependency edge points
// one way (agent file -> here <- writers) and cannot cycle.

import type { StaticKeyAgent } from "../store/config_registry.ts";
import type { ProfileMode } from "../store/env_state.ts";
import type { Profile, ProfileName } from "../store/profile.ts";
import type { HarnessId } from "./harness.ts";
import type { RequestedMode } from "./provider_mode.ts";
import type { CredentialWiring } from "./wiring/credential.ts";
import type { DirectWiring } from "./wiring/direct.ts";

/**
 * `direct: null` is a write that needs no probe (a scratch or replayed write): no header, the
 * generic host. The pair is resolved above the writers, by landing.ts for the default
 * slot and wireManagedAgents for a named profile.
 */
export type ManagedMode =
  | { mode: "direct"; direct: DirectWiring | null }
  | { mode: "proxy"; direct?: never };

/** `credential` is required, never defaulted: resolveCredentialWiring is its ONE constructor, so a
 *  writer can never fall back to the command shape when the preference asked for the value. */
export type ManagedWrite = ManagedMode & { credential: CredentialWiring };

/** The one write a proxy-only agent can take (proxyOnlyWrite): its arm's write type, so a Direct
 *  write to such an agent does not compile. */
export type ProxyWrite = Extract<ManagedWrite, { mode: "proxy" }>;

/** One agent's run: the `--check` report, or the write of `mode` (`auto` = the recorded mode, or
 *  the probe on a default with none). The verbs' flags arrive parsed (parseModeFlags), so a
 *  contradictory pair is rejected before an action exists. */
export type AgentRunAction = { kind: "check" } | { kind: "configure"; mode: RequestedMode };

/** Cross-cutting knobs of one run (never part of the parsed CLI action). The settings-bundle import
 *  passes its plan's already-resolved token as `ghToken`, so the gh-cli provider is shelled out to
 *  once per import, not once per writer. */
export interface AgentRunOptions {
  /** Pre-resolved Direct credential: skips the store resolve (absent = the writer resolves it). */
  ghToken?: string | null;
}

/** Knobs of one write; the mode and direct identity travel in the ManagedWrite beside it.
 *  `directToken` is reused by the Codex catalog seed and Claude Desktop's discovery: a string
 *  spares a second gh-cli spawn, null (none stored) leaves Desktop's discovery to resolve for
 *  itself, and absent (a named profile) a static Direct write's own token stands in
 *  (resolvedDirectToken). */
export interface AgentProfileWriteOptions {
  /** Threaded to Claude Desktop's wire as its launcher hot path: no discovery, no notices. */
  quiet: boolean;

  /** The default writers' already-resolved GitHub credential, so gh-cli is never spawned twice. */
  directToken?: string | null;
}

/** The agents that can take Copilot Direct, and so the ones the `static-key` scope can single out
 *  and the Direct verdict consults; a proxy-only harness reaches Copilot through the proxy alone. */
export type DirectCapableAgentId = StaticKeyAgent;

/** A named profile's removal under `agent uninstall`, resolved BEFORE any step runs as an
 *  UninstallPlan is: `targets` names what goes (the plan/apply parity tests read them), `apply`
 *  removes it. A derived surface's entries (Claude Desktop's) go with that harness's own uninstall plan. */
export interface ProfileRemovalPlan {
  readonly targets: Readonly<Record<string, unknown>>;
  apply(): void;
}

/**
 * One CLI agent's wiring surface; the config.toml / settings.json mechanics stay in codex/
 * and claude/. One write method serves the default (`null`) and a named profile alike; what
 * differs travels in the options: the default's writers hand over the credential they already
 * resolved, a named profile's carry none (Claude Desktop's discovery resolves that slot itself).
 *
 * The arms are the backends an agent can take. A Direct-capable agent carries the probe and the
 * identity selection the Direct verdict runs; a proxy-only agent carries neither, so no caller can
 * ask it for Direct, and the profile's mode is the Direct-capable agents' alone.
 */
export type AgentAdapter = ManagedAgentAdapter & (DirectCapableArm | ProxyOnlyArm);

interface ManagedAgentAdapter {
  /** Indexes DefaultAgentRequest and the landed-modes map; `label` is what the user sees. */
  readonly id: HarnessId;

  /** The capitalized user-facing label ("Codex"/"Claude") for narration and errors. */
  readonly label: string;

  /** Prints the configured provider and sets the exit code (providerModeExitCode). Per-agent
   *  because the printed fields are (CODEX_HOME + config.toml vs settings.json + apiKeyHelper). */
  check(): void;

  /** The profile's removal: the files it takes (the settings file, the provider table's keys, the
   *  Desktop entry) go now, each named on stderr. */
  removeProfile(name: ProfileName): void;

  /** The same files, resolved now and removed by the plan's apply (uninstall names every target
   *  before its first step); the Desktop entry stays, since the harness's uninstall plan sweeps it. */
  planProfileRemoval(name: ProfileName): ProfileRemovalPlan;
}

// The Direct probe behind "auto" (detectDirect): can `ghToken` use Direct from this machine? The
// scratch config bakes `direct` (identity and host) so the smoke call sends the same request the
// real wiring would; without it a PAT that needs `copilot-developer-cli` fails the probe. It
// authenticates with `credential`: the resolver command for the default profile, a named profile's
// token baked (ProbeSubject). `ghToken` feeds the Copilot smoke (src/copilot/endpoint_smoke.ts)
// that picks the probe's model and, with no CLI on the machine, pings the wire itself; null
// (nothing stored) is the proxy verdict. The identity selection (resolveDirectWiring) sits on the
// adapter because this module must not import the per-agent probe machinery.
interface DirectCapableArm {
  /** One of the two ids the `static-key` scope and the Direct verdict know. */
  readonly id: DirectCapableAgentId;

  /** The discriminant: this arm carries the probe and the identity selection. */
  readonly directCapable: true;

  /** Never probes: the identity arrives inside `write`. Async when the adapter also refreshes
   *  a derived surface (Claude's Desktop config library). */
  configureProfile(
    profile: Profile,
    write: ManagedWrite,
    options: AgentProfileWriteOptions,
  ): void | Promise<void>;

  /** The live Direct probe (the block above); true means Direct, false the proxy. */
  detectDirect(
    direct: DirectWiring,
    ghToken: string | null,
    credential: CredentialWiring,
  ): Promise<boolean>;

  /** The DEFAULT credential's Direct client identity (config pin, else probe) and host. */
  resolveDirectWiring(ghToken: string | null): Promise<DirectWiring>;
}

interface ProxyOnlyArm {
  readonly directCapable: false;

  /** The proxy write alone: the arm's type is what keeps a Direct write away from this agent. */
  configureProfile(
    profile: Profile,
    write: ProxyWrite,
    options: AgentProfileWriteOptions,
  ): void | Promise<void>;
}

export type DirectCapableAdapter = Extract<AgentAdapter, { directCapable: true }>;

/** The adapters the Direct verdict consults and the profile's mode describes. */
export function directCapable(adapters: readonly AgentAdapter[]): DirectCapableAdapter[] {
  return adapters.filter((adapter): adapter is DirectCapableAdapter => adapter.directCapable);
}

/** Every "Configuring X for <backend> ..." line goes through here so the backend phrasing
 *  cannot drift between the default flows and `agent profile`. */
export function configuringLine(subject: string, mode: ProfileMode, suffix = ""): string {
  return `  Configuring ${subject} for ${
    mode === "direct" ? "GitHub Copilot Direct" : "the local copilot-api proxy"
  }${suffix} ...`;
}
