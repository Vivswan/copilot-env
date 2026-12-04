// The AgentAdapter contract and the pure default write behind `agent profile sync --codex` / `agent profile sync --claude` /
// `agent init`. This module imports NEITHER src/codex/ nor src/claude/: each agent file builds its
// own adapter, and the default profile's writers (configure_defaults.ts) drive it, so the dependency
// edge points one way (agent file -> here <- writers) and cannot cycle.
import { CopilotApiConfig } from "../copilot_api/config.ts";
import { Credential } from "../copilot_api/credential.ts";
import { CopilotEnvConfig, configSetCommand } from "../copilot_api/env_config.ts";
import type { IdentityAndHost } from "../copilot_api/integration_identity.ts";
import { wiringPortFor } from "../copilot_api/port.ts";
import {
  agentAuthCommand,
  type Profile,
  type ProfileName,
  profileLabel,
} from "../copilot_api/profile.ts";
import { bold } from "../utils/ansi.ts";
import { assertNever } from "../utils/assert.ts";
import { createStderrLogger } from "../utils/logger.ts";
import { caught, ScannableError } from "../utils/message.ts";
import type { ManagedAgentMode, RequestedMode } from "./provider_mode.ts";

const logger = createStderrLogger();

/** The two Direct facts a wiring bakes, resolved ONCE above the writers and handed down, so no
 *  writer probes. Producible only through directWiring(): a probe's answer (directWiringFor in
 *  src/codex/config.ts) or the slot's rendered pair (renderDirectWiring in profile_wiring.ts); a
 *  hand-built literal cannot carry the brand, so no writer can bake a pair of its own making. */
export interface DirectWiring {
  /** The probed `Copilot-Integration-Id` to bake, or null to send none. */
  readonly directIntegrationId: string | null;

  /** The Copilot host to bake as the base URL (selectDirectIdentityAndHost). */
  readonly directBaseUrl: string;

  /** The brand: DIRECT_WIRING is unexported, so only this module's directWiring() can mint one. */
  readonly [DIRECT_WIRING]: true;
}

const DIRECT_WIRING: unique symbol = Symbol("DirectWiring");

/** A Direct landing selects its identity and host with the credential; with none, the selection
 *  would run no request and hand back the fallback pair, which a landing then stores as state and
 *  every re-render replays. So the landing is refused before any write, and the user is asked to
 *  log in (configureClaudeConfig refuses a named Direct profile the same way). */
export function directNeedsCredentialError(profile: Profile): Error {
  const authCommand = agentAuthCommand(profile);
  return new ScannableError({
    headline: `a Direct wiring needs a credential and none resolves for ${profileLabel(profile)}.`,
    evidence: ["without one, the fallback identity and host baked as state"],
    lead: "Fix:",
    actions: [[authCommand, "log in first, then retry"]],
  });
}

/** The one constructor; the module boundary is the funnel (see DirectWiring). */
export function directWiring(integrationId: string | null, baseUrl: string): DirectWiring {
  return { directIntegrationId: integrationId, directBaseUrl: baseUrl, [DIRECT_WIRING]: true };
}

/**
 * `direct: null` is a write that needs no probe (a scratch or replayed write): no header, the
 * generic host. The pair is resolved above the writers, by configure_defaults.ts for the default
 * slot and wireManagedAgents for a named profile.
 */
export type ManagedMode =
  | { mode: "direct"; direct: DirectWiring | null }
  | { mode: "proxy"; direct?: never };

/**
 * How one agent obtains the credential at request time (the `static-key` scope names the agents
 * that bake it).
 *
 *   command -> the config names a copilot-env command that prints the credential (the default)
 *   static  -> the value itself is written into the config; the agent spawns nothing of ours
 */
export type CredentialWiring = { kind: "command" } | { kind: "static"; token: string };

/** `credential` is required, never defaulted: resolveCredentialWiring is its ONE constructor, so a
 *  writer can never fall back to the command shape when the preference asked for the value. */
export type ManagedWrite = ManagedMode & { credential: CredentialWiring };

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
    return { kind: "static", token: CopilotApiConfig.forProfile(profile).ensureApiKey() };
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

  /** The launcher's re-render reuses a derived list a landing would refresh (ModelListPolicy). */
  modelList?: ModelListPolicy;
}

/** What a write does with a derived model list: `refresh` fetches the catalog (a landing, a sync),
 *  `reuse` keeps a stored one and fetches only when none is stored (the launcher's hot path). */
export type ModelListPolicy = "refresh" | "reuse";

/** Knobs of one write; the mode and direct identity travel in the ManagedWrite beside it.
 *  `directToken` is reused by the Codex catalog seed and Claude Desktop's discovery: a string
 *  spares a second gh-cli spawn, null (none stored) leaves Desktop's discovery to resolve for
 *  itself, and absent (a named profile) a static Direct write's own token stands in
 *  (resolvedDirectToken). */
interface AgentProfileWriteOptions {
  /** Threaded to Claude Desktop's wire as its launcher hot path: no discovery, no notices. */
  quiet: boolean;

  /** The default writers' already-resolved GitHub credential, so gh-cli is never spawned twice. */
  directToken?: string | null;

  /** Absent = refresh: a landing and a sync fetch, the launcher passes `reuse`. */
  modelList?: ModelListPolicy;

  /** The Direct pair this landing chose, for a catalog fetched before the pair is committed (the
   *  default's landing stores it after every write); absent, the stored pair or a probe. */
  catalogPair?: IdentityAndHost;
}

/** DefaultAgentRequest is indexed by this union (configure_defaults.ts), so a new agent is a
 *  compile error there until the request names it. managedAgents' list is an AgentAdapter[], where
 *  a missing adapter still compiles. */
export type ManagedAgentId = DirectCapableAgentId | "antigravity";

/** The agents that can take Copilot Direct, and so the ones the `static-key` scope can single out
 *  and the Direct verdict consults; Antigravity reaches Copilot through the proxy alone. */
export type DirectCapableAgentId = "codex" | "claude";

export interface RemoveProfileOptions {
  /** Leaves the Desktop entry to a caller removing it itself (uninstall). */
  keepDesktopEntry?: boolean;

  /** The caller's planned Claude files to remove (claudeProfileArtifacts); absent = resolve now. */
  claudeArtifacts?: readonly string[];
}

/**
 * One CLI agent's wiring surface; the config.toml / settings.json mechanics stay in src/codex/
 * and src/claude/. One write method serves the default (`null`) and a named profile alike; what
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
  readonly id: ManagedAgentId;

  /** The capitalized user-facing label ("Codex"/"Claude") for narration and errors. */
  readonly label: string;

  /** Prints the configured provider and sets the exit code (providerModeExitCode). Per-agent
   *  because the printed fields are (CODEX_HOME + config.toml vs settings.json + apiKeyHelper). */
  check(): void;

  /** Never probes: the identity arrives inside `write`. Async when the adapter also refreshes
   *  a derived surface (Claude's Desktop config library). */
  configureProfile(
    profile: Profile,
    write: ManagedWrite,
    options: AgentProfileWriteOptions,
  ): void | Promise<void>;

  /** The profile's removal: the files it takes (the settings file, the provider table's keys, the
   *  Desktop entry) go now, each named on stderr. `keepDesktopEntry` leaves the Claude Desktop
   *  entry to a caller that removes it itself (uninstall). */
  removeProfile(name: ProfileName, options?: RemoveProfileOptions): void;
}

// The Direct probe behind "auto" (detectDirect): can `ghToken` use Direct from this machine? The
// scratch config bakes `direct` (identity and host) so the smoke call sends the same request the
// real wiring would; without it a PAT that needs `copilot-developer-cli` fails the probe. It
// authenticates with `credential`: the resolver command for the default profile, a named profile's
// token baked (ProbeSubject). `ghToken` feeds the Copilot smoke (src/copilot_api/endpoint_smoke.ts)
// that picks the probe's model and, with no CLI on the machine, pings the wire itself; null
// (nothing stored) is the proxy verdict. The identity selection (resolveDirectWiring) sits on the
// adapter because this module must not import the per-agent probe machinery.
interface DirectCapableArm {
  /** One of the two ids the `static-key` scope and the Direct verdict know. */
  readonly id: DirectCapableAgentId;

  /** The discriminant: this arm carries the probe and the identity selection. */
  readonly directCapable: true;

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
}

export type DirectCapableAdapter = Extract<AgentAdapter, { directCapable: true }>;

/** The adapters the Direct verdict consults and the profile's mode describes. */
export function directCapable(adapters: readonly AgentAdapter[]): DirectCapableAdapter[] {
  return adapters.filter((adapter): adapter is DirectCapableAdapter => adapter.directCapable);
}

/** A proxy-only agent's write, whatever the profile's mode: the daemon's own API key baked, since
 *  such an agent carries the key in its environment and runs no resolver command of ours. Minted
 *  here when absent, as the `static-key` proxy write mints it. */
export function proxyOnlyWrite(profile: Profile): ManagedWrite {
  return {
    mode: "proxy",
    credential: { kind: "static", token: CopilotApiConfig.forProfile(profile).ensureApiKey() },
  };
}

/** Every "Configuring X for <backend> ..." line goes through here so the backend phrasing
 *  cannot drift between the default flows and `agent profile`. */
export function configuringLine(subject: string, mode: ManagedAgentMode, suffix = ""): string {
  return `  Configuring ${subject} for ${
    mode === "direct" ? "GitHub Copilot Direct" : "the local copilot-api proxy"
  }${suffix} ...`;
}

/**
 * ONE agent's default write: the credential wiring is resolved once here and handed down with the
 * already-resolved mode, so the probe, the write, and every derived surface bake the same values.
 * A proxy-only agent takes proxyOnlyWrite whatever mode the Direct-capable pair chose. Writes no
 * store state: the default record and pair have one writer, commitDefaultWiring in
 * configure_defaults.ts, which runs after every agent's write.
 */
export async function writeDefaultAgent(
  adapter: AgentAdapter,
  chosen: ManagedMode,
  ghToken: string | null,
  modelList?: ModelListPolicy,
  catalogPair?: IdentityAndHost,
): Promise<void> {
  const options: AgentProfileWriteOptions = {
    quiet: false,
    directToken: ghToken,
    modelList,
    catalogPair,
  };
  if (!adapter.directCapable) {
    logger.log(configuringLine(adapter.label, "proxy"));
    await adapter.configureProfile(null, proxyOnlyWrite(null), options);
    return;
  }
  logger.log(configuringLine(adapter.label, chosen.mode));
  const credential = resolveCredentialWiring(adapter.id, chosen.mode, null, ghToken);
  const write: ManagedWrite =
    chosen.mode === "direct" ? { ...chosen, credential } : { mode: "proxy", credential };
  await adapter.configureProfile(null, write, options);
}

/** Whose Direct access the probe judges: how its pair is selected (the default's adapter selection,
 *  or a named slot's own), and what the throwaway config the agent CLI runs against authenticates
 *  with (the default's resolver command; a named profile's token baked, since a fresh name has no
 *  slot a command could read). */
export interface ProbeSubject {
  resolveDirect: (adapter: DirectCapableAdapter) => Promise<DirectWiring>;
  credential: CredentialWiring;
}

function defaultProbeSubject(ghToken: string | null): ProbeSubject {
  return {
    resolveDirect: (adapter) => adapter.resolveDirectWiring(ghToken),
    credential: { kind: "command" },
  };
}

/**
 * An all-agents auto request (`agent init`, `agent profile <name> add --auto`) decides ONE mode
 * before any write: every Direct-capable agent's probe runs first, Direct only when each accepts,
 * else proxy for all. So a profile is never left with one agent wired and the other refused when
 * the two probes disagree. A proxy-only agent is proxy either way and runs no probe. Every probe
 * line the agents print comes out under the one header printed here.
 */
export async function decideDefaultMode(
  adapters: readonly AgentAdapter[],
  ghToken: string | null,
  subject: ProbeSubject = defaultProbeSubject(ghToken),
): Promise<Map<ManagedAgentId, ManagedMode>> {
  logger.log("");
  logger.log(bold("▸ Copilot Direct probe (one mode for the Direct-capable agents)"));
  const verdicts = new Map<ManagedAgentId, ManagedMode>();
  for (const adapter of adapters) {
    verdicts.set(adapter.id, await resolveDefaultMode(adapter, "auto", ghToken, subject));
  }
  if (probedVerdict(verdicts, adapters) === "direct") return verdicts;
  if ([...verdicts.values()].some((v) => v.mode === "direct")) {
    logger.log("  the Direct probes disagree → every agent uses the local proxy");
  }
  return new Map(
    [...verdicts.keys()].map((id): [ManagedAgentId, ManagedMode] => [id, { mode: "proxy" }]),
  );
}

/** The one mode the Direct-capable agents landed: Direct only when each of them did. */
export function probedVerdict(
  chosen: ReadonlyMap<ManagedAgentId, ManagedMode>,
  adapters: readonly AgentAdapter[],
): ManagedAgentMode {
  const judged = directCapable(adapters);
  return judged.length > 0 && judged.every((adapter) => chosen.get(adapter.id)?.mode === "direct")
    ? "direct"
    : "proxy";
}

/**
 * The mode one agent LANDS for a request, with its Direct wiring freshly probed for `subject` (the
 * default by default): explicit flag > live probe of the stored credential. The identity and host
 * come BEFORE the probe: a credential rejected under every known identity cannot use Direct, which
 * under "auto" is the proxy verdict, not a failure, while `--direct` surfaces it. A proxy-only
 * agent lands proxy for every request, `--direct` included: Direct is the pair's mode, not its.
 */
export async function resolveDefaultMode(
  adapter: AgentAdapter,
  mode: RequestedMode,
  ghToken: string | null,
  subject: ProbeSubject = defaultProbeSubject(ghToken),
): Promise<ManagedMode> {
  if (mode === "proxy" || !adapter.directCapable) return { mode: "proxy" };
  // Refused for `auto` too: a proxy landing on a credential that does not resolve serves nothing.
  if (ghToken === null) throw directNeedsCredentialError(null);
  let direct: DirectWiring;
  try {
    direct = await subject.resolveDirect(adapter);
  } catch (e) {
    if (mode === "direct") throw e;
    logger.log(
      caught(
        e,
        (message) => `  Copilot Direct rejects this credential → using the local proxy\n${message}`,
      ),
    );
    return { mode: "proxy" };
  }
  // "auto" always probes: a stored credential is not evidence of Direct access (not every account
  // or token can use it), so the probe judges the credential the command boundary just ensured.
  switch (mode) {
    case "direct":
      return { mode: "direct", direct };
    case "auto":
      return (await adapter.detectDirect(direct, ghToken, subject.credential))
        ? { mode: "direct", direct }
        : { mode: "proxy" };
    default:
      return assertNever(mode);
  }
}
