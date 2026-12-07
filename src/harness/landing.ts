// The default profile's writers: one credential, ONE mode, always every agent. The record (`mode`
// in the default slot) and the Direct pair land only after every agent's write succeeded, so a
// half-written default never reads as wired. The mode is the Direct-capable pair's; a proxy-only harness
// rides the proxy under either. The one other writer of the record is the default's
// `add` with no credential yet (src/commands/wire/add.ts), which records the mode alone.

import { Credential } from "../copilot/auth/credential.ts";
import { directOverlay, storeProbedPair } from "../copilot/direct_pair.ts";
import type { IdentityAndHost } from "../copilot/integration_identity.ts";
import { assertNever } from "../lib/errors/assert.ts";
import { bold } from "../lib/terminal/ansi.ts";
import { createStderrLogger } from "../lib/terminal/logger.ts";
import { caught, type Message, ScannableError } from "../lib/terminal/message.ts";
import { CopilotEnvState, type ProfileMode } from "../store/env_state.ts";
import {
  type AgentAdapter,
  type AgentProfileWriteOptions,
  type AgentRunAction,
  type AgentRunOptions,
  configuringLine,
  type DirectCapableAdapter,
  directCapable,
  type ManagedMode,
} from "./adapter.ts";
import { HARNESS_IDS, type HarnessId } from "./harness.ts";
import type { AgentProviderMode, RequestedMode } from "./provider_mode.ts";
import { harnessFor, managedAgents } from "./registry.ts";
import { type CredentialWiring, proxyOnlyWrite } from "./wiring/credential.ts";
import {
  type DirectWiring,
  directNeedsCredentialError,
  directPairIncomplete,
  harnessDirectWiring,
  renderDirectWiring,
} from "./wiring/direct.ts";

// One stderr logger: interleaves in order with the per-agent probe narration, never touches stdout.
const logger = createStderrLogger();

/**
 * ONE agent's default write: the credential wiring is resolved once here and handed down with the
 * already-resolved mode, so the probe, the write, and every derived surface bake the same values.
 * A proxy-only agent takes proxyOnlyWrite whatever mode the Direct-capable pair chose. Writes no
 * store state: the default record and pair have one writer, commitDefaultWiring
 * below, which runs after every agent's write.
 */
export async function writeDefaultAgent(
  adapter: AgentAdapter,
  chosen: ManagedMode,
  ghToken: string | null,
  quiet = false,
): Promise<void> {
  const options: AgentProfileWriteOptions = { quiet, directToken: ghToken };
  if (!adapter.directCapable) {
    logger.log(configuringLine(adapter.label, "proxy"));
    await adapter.configureProfile(null, proxyOnlyWrite(null), options);
    return;
  }
  logger.log(configuringLine(adapter.label, chosen.mode));
  await adapter.planWrite(null, chosen.mode, ghToken).run(chosen, options);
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
): Promise<Map<HarnessId, ManagedMode>> {
  logger.log("");
  logger.log(bold("▸ Copilot Direct probe (one mode for the Direct-capable agents)"));
  const verdicts = new Map<HarnessId, ManagedMode>();
  for (const adapter of adapters) {
    verdicts.set(adapter.id, await resolveDefaultMode(adapter, "auto", ghToken, subject));
  }
  if (probedVerdict(verdicts, adapters) === "direct") return verdicts;
  if ([...verdicts.values()].some((v) => v.mode === "direct")) {
    logger.log("  the Direct probes disagree → every agent uses the local proxy");
  }
  return new Map(
    [...verdicts.keys()].map((id): [HarnessId, ManagedMode] => [id, { mode: "proxy" }]),
  );
}

/** The one mode the Direct-capable agents landed: Direct only when each of them did. */
export function probedVerdict(
  chosen: ReadonlyMap<HarnessId, ManagedMode>,
  adapters: readonly AgentAdapter[],
): ProfileMode {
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
  // The probe runs under the harness's own identity, as its write bakes it; `chosen` keeps the
  // profile's pair, which is what a landing stores.
  switch (mode) {
    case "direct":
      return { mode: "direct", direct };
    case "auto":
      return (await adapter.detectDirect(
        harnessDirectWiring(direct, adapter.id),
        ghToken,
        subject.credential,
      ))
        ? { mode: "direct", direct }
        : { mode: "proxy" };
    default:
      return assertNever(mode);
  }
}

/** The `--<id>` flags that name `adapters` on `agent init`: none when every harness is among them. */
function selectionFlags(adapters: readonly AgentAdapter[]): string[] {
  const ids = adapters.map((adapter) => adapter.id);
  return HARNESS_IDS.every((id) => ids.includes(id)) ? [] : ids.map((id) => `--${id}`);
}

/** The `agent init` spelling of a landing over `adapters`: `agent init --claude --direct`; the
 *  landing's narration and the closing box's repair line spell it through here alone. */
export function initCommand(mode: RequestedMode, adapters: readonly AgentAdapter[]): string {
  const flags = [...selectionFlags(adapters), ...(mode === "auto" ? [] : [`--${mode}`])];
  return ["agent init", ...flags].join(" ");
}

/**
 * One agent's re-render behind `agent profile sync --codex|--claude` and the launchers' proxy
 * re-sync. It never writes the record or the pair: one agent's write cannot set what every agent
 * share, so the two states with nothing to re-render land every adapter in `adapters` (the
 * registry's, or a `sync --<id>` selection's), as `agent init` with the same flags would.
 */
export async function runAgentConfig(
  adapter: AgentAdapter,
  action: AgentRunAction,
  opts: AgentRunOptions = {},
  adapters: readonly AgentAdapter[] = managedAgents(),
): Promise<ProfileMode | null> {
  if (action.kind === "check") {
    adapter.check();
    return null;
  }
  const recorded = new CopilotEnvState().readProfileSlot(null).mode;
  const landAdapters = async (mode: RequestedMode, why: string): Promise<ProfileMode | null> => {
    const scope = selectionFlags(adapters).length === 0 ? "every agent" : "the selected agents";
    logger.log(`  ${why}: wiring ${scope}, as \`${initCommand(mode, adapters)}\` would.`);
    const outcome = await configureDefaultAgents(
      { ...everyAgent(mode), ghToken: opts.ghToken, quiet: opts.quiet },
      adapters,
    );
    if (outcome.failures.length > 0) {
      throw new ScannableError({
        headline: "could not wire the default profile.",
        evidence: outcome.failures,
      });
    }
    const landed = outcome[adapter.id];
    return landed === "direct" || landed === "proxy" ? landed : null;
  };
  if (recorded === null) {
    return await landAdapters(
      action.mode,
      "The default profile has no recorded mode yet, and one agent's write cannot set the mode " +
        "every agent shares",
    );
  }
  // A proxy-only agent's `--proxy` is never a move: proxy is what it takes under either record.
  if (action.mode !== "auto" && action.mode !== recorded && adapter.directCapable) {
    throw new ScannableError({
      headline: `the default profile records ${recorded} as the one mode for every agent.`,
      evidence: [`a ${action.mode} write of ${adapter.id} alone, leaving the others apart`],
      lead: "Fix:",
      actions: [[`agent init --${action.mode}`, "move every agent together"]],
    });
  }
  if (recorded === "direct") {
    if (directPairIncomplete(null)) {
      return await landAdapters(
        "direct",
        "The default profile's Direct pair is not stored (a credential landed since the last " +
          "wiring), and the pair is committed together with the files of the agents it lands",
      );
    }
    // The stored pair is complete, so the render cannot come back null; the overlays render over it.
    const rendered = renderDirectWiring(null);
    if (rendered === null) throw new Error("the default's stored Direct pair did not render");
    const ghToken = opts.ghToken === undefined ? new Credential().resolve() : opts.ghToken;
    await writeDefaultAgent(adapter, { mode: "direct", direct: rendered }, ghToken, opts.quiet);
    return recorded;
  }
  const ghToken = opts.ghToken === undefined ? new Credential().resolve() : opts.ghToken;
  await writeDefaultAgent(adapter, { mode: "proxy" }, ghToken, opts.quiet);
  return recorded;
}

/** One harness's run by id, the registry's adapter behind it. */
export async function runHarness(
  id: HarnessId,
  action: AgentRunAction,
  opts: AgentRunOptions = {},
): Promise<void> {
  await runAgentConfig(harnessFor(id).adapter, action, opts);
}

/** The same request for every harness: what `agent init` and the no-record landing ask. */
export function everyAgent<T>(mode: T): Record<HarnessId, T> {
  return Object.fromEntries(HARNESS_IDS.map((id) => [id, mode])) as Record<HarnessId, T>;
}

/** null leaves that agent alone (its own re-render, or nothing) unless the default has no record,
 *  where the other agent's request is the first landing and wires both. Indexed by `adapter.id`,
 *  so a new agent in managedAgents() is a compile error here until the request names it.
 *    ghToken    -> the pre-resolved default credential for BOTH writers (undefined = each writer
 *                  resolves from the store itself; see AgentRunOptions.ghToken)
 *    onVerdict  -> a both-`auto` request whose probe verdict differs from the recorded mode asks it
 *                  which one lands (the CLI asks the user; a script or a dry run keeps the record);
 *                  absent, the verdict lands, as on a fresh default
 *    quiet      -> every write's launcher hot path (AgentRunOptions.quiet): a launch that lands the
 *                  first wiring makes no catalog request either */
type DefaultAgentRequest = Record<HarnessId, RequestedMode | null> & {
  ghToken?: string | null;
  onVerdict?: (recorded: ProfileMode, verdict: ProfileMode) => Promise<ProfileMode>;
  quiet?: boolean;
};

/** What configureDefaultAgents landed; `failures` keeps each thrown scannable's parts under its
 *  agent's name. */
type DefaultAgentsOutcome = Record<HarnessId, AgentProviderMode> & {
  failures: Message[];
  failedAgents: HarnessId[];
};

/** The both-`auto` landing: the probes' verdict for each agent, or, when the record disagrees and
 *  the request asks, the mode the request picks, re-resolved per agent so the same landing `agent
 *  init --<recorded>` runs, selection included. */
async function probedModes(
  request: DefaultAgentRequest,
  adapters: readonly AgentAdapter[],
  ghToken: string | null,
): Promise<Map<HarnessId, ManagedMode>> {
  const chosen = new Map<HarnessId, ManagedMode>();
  for (const [id, mode] of await decideDefaultMode(adapters, ghToken)) chosen.set(id, mode);
  const verdict = probedVerdict(chosen, adapters);
  const recorded = new CopilotEnvState().readProfileSlot(null).mode;
  const landing =
    recorded === null || recorded === verdict || request.onVerdict === undefined
      ? verdict
      : await request.onVerdict(recorded, verdict);
  if (landing === verdict) return chosen;
  // The record stays: the same landing `agent init --<recorded>` runs, selection included.
  chosen.clear();
  for (const adapter of adapters) {
    chosen.set(adapter.id, await resolveDefaultMode(adapter, landing, ghToken));
  }
  return chosen;
}

/** What every agent's write in one configureDefaultAgents pass shares. */
interface DefaultLanding {
  adapters: readonly AgentAdapter[];
  bothNamed: boolean;
  chosen: Map<HarnessId, ManagedMode>;
  ghToken: string | null;
  quiet: boolean;
}

/** One agent's default write and the mode it landed. With both named, the landing with the mode
 *  chosen for it (resolved here when the probes did not choose one); alone, the agent's own
 *  re-render (runAgentConfig). */
async function landDefaultAgent(
  adapter: AgentAdapter,
  mode: RequestedMode,
  landing: DefaultLanding,
): Promise<AgentProviderMode> {
  if (landing.bothNamed) {
    const resolved =
      landing.chosen.get(adapter.id) ?? (await resolveDefaultMode(adapter, mode, landing.ghToken));
    landing.chosen.set(adapter.id, resolved);
    await writeDefaultAgent(adapter, resolved, landing.ghToken, landing.quiet);
    return resolved.mode;
  }
  const landed = await runAgentConfig(
    adapter,
    { kind: "configure", mode },
    { ghToken: landing.ghToken, quiet: landing.quiet },
    landing.adapters,
  );
  return landed ?? "none";
}

/**
 * Warns per agent and keeps going; `failures` lets a stricter caller (the settings-bundle import)
 * fail the run instead of printing success over a broken wiring. The modes are what each write
 * LANDED, never read back off the agent files: an agent whose write failed reports `none` and is
 * named in `failedAgents`, so a caller can say "unchanged" rather than "not configured".
 */
export async function configureDefaultAgents(
  request: DefaultAgentRequest,
  adapters: readonly AgentAdapter[] = managedAgents(),
): Promise<DefaultAgentsOutcome> {
  const failures: Message[] = [];
  const failedAgents: HarnessId[] = [];
  const landed: Record<HarnessId, AgentProviderMode> = everyAgent("none");
  // Direct-capable agents land first: a proxy-only agent's write reads the pair they chose.
  const named = adapters
    .filter((adapter) => request[adapter.id] !== null)
    .sort((a, b) => Number(b.directCapable) - Number(a.directCapable));
  const bothNamed = named.length === adapters.length;
  const bothAuto = bothNamed && named.every((adapter) => request[adapter.id] === "auto");
  const ghToken = request.ghToken === undefined ? new Credential().resolve() : request.ghToken;
  const chosen = bothAuto
    ? await probedModes(request, adapters, ghToken)
    : new Map<HarnessId, ManagedMode>();
  const landing: DefaultLanding = {
    adapters,
    bothNamed,
    chosen,
    ghToken,
    quiet: request.quiet === true,
  };
  for (const adapter of named) {
    const mode = request[adapter.id];
    if (mode === null) continue;
    logger.log("");
    logger.log(bold(`▸ ${adapter.label}`));
    try {
      landed[adapter.id] = await landDefaultAgent(adapter, mode, landing);
    } catch (e) {
      logger.warn(caught(e, (message) => `  Could not configure ${adapter.label}: ${message}`));
      failures.push(caught(e, (message) => `${adapter.label}: ${message}`));
      failedAgents.push(adapter.id);
    }
  }
  if (bothNamed) {
    // The repair names the mode the request spelled for the Direct-capable pair; `auto` asked for
    // no mode, so its repair is the bare command (the probes decide again).
    const spelled = new Set(directCapable(adapters).map((adapter) => request[adapter.id]));
    const only = spelled.size === 1 ? [...spelled][0] : null;
    const requested = only === "auto" || only === undefined ? null : only;
    commitDefaultWiring(adapters, chosen, failedAgents, requested);
  }
  return { ...landed, failures, failedAgents };
}

/**
 * The ONE writer of the default record (`mode`) and the default Direct pair. It lands them only
 * when every agent's write succeeded and the Direct-capable agents landed one mode, so the record
 * is always the mode that pair shares (a proxy-only agent is proxy under either); any failure
 * leaves the previous record (and pair) as they were, and the warning names the agent that did
 * not move and the repair. The pair takes only the halves the probe answered: a pin or literal in
 * force renders over the slot and never enters it.
 */
function commitDefaultWiring(
  adapters: readonly AgentAdapter[],
  chosen: ReadonlyMap<HarnessId, ManagedMode>,
  failedAgents: readonly HarnessId[],
  requested: ProfileMode | null,
): void {
  const state = new CopilotEnvState();
  const previous = state.readProfileSlot(null).mode;
  const judged = directCapable(adapters);
  const modes = judged.map((adapter) => chosen.get(adapter.id)?.mode ?? null);
  const decided: ProfileMode | null = modes.every((mode) => mode !== null && mode === modes[0])
    ? (modes[0] ?? null)
    : null;
  if (failedAgents.length > 0 || decided === null) {
    const stayed = adapters
      .filter((adapter) => failedAgents.includes(adapter.id))
      .map((adapter) => adapter.label)
      .join(" and ");
    // A resolve that threw leaves its agent out of `chosen`, so `decided` is null even when the
    // request spelled one mode; the repair still names that mode.
    const repair = decided ?? requested;
    logger.warn(
      `  ${stayed || "An agent"} did not move, so the default keeps ` +
        `${previous === null ? "no recorded mode" : `its recorded ${previous} mode`} for every ` +
        `agent; fix the cause above and re-run \`agent init${
          repair === null ? "" : ` --${repair}`
        }\`.`,
    );
    return;
  }
  state.recordDefaultMode(decided);
  const pair = landedDirectPair(chosen, adapters);
  if (pair !== null) storeProbedPair(null, pair, directOverlay(null));
}

/** The pair a landing's Direct-capable agents chose, or null when they landed proxy (or have not
 *  resolved yet). They land the same probe, so either one's wiring names it. */
function landedDirectPair(
  chosen: ReadonlyMap<HarnessId, ManagedMode>,
  adapters: readonly AgentAdapter[],
): IdentityAndHost | null {
  const first = directCapable(adapters)[0];
  const landed = first === undefined ? undefined : chosen.get(first.id);
  if (landed === undefined || landed.mode !== "direct" || landed.direct === null) return null;
  return { integrationId: landed.direct.directIntegrationId, apiBase: landed.direct.directBaseUrl };
}
