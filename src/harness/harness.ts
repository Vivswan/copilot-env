// A harness is one agent CLI copilot-env manages, described once: every cross-cutting site (the
// wiring, the launchers, the shell env, the profile verbs, health, usage, uninstall) iterates the
// registry (registry.ts) instead of naming agents, so adding or removing one is its own folder
// plus one line in HARNESS_IDS and one in the registry. The per-agent mechanics stay in src/harness/<id>/.
import type { LaunchRelay } from "../copilot/direct_chat_relay.ts";
import { parseJsonRecord } from "../lib/text/json.ts";
import type { HarnessWireMcpKey } from "../store/config_registry.ts";
import type { ProfileMode } from "../store/env_state.ts";
import type { OwnedArtifact } from "../store/ownership.ts";
import type { Profile, ProfileName } from "../store/profile.ts";
import type { AgentAdapter } from "./adapter.ts";
import type { CliCommand } from "./cli/clis.ts";
import type { McpRegistrar } from "./wiring/mcp_entry.ts";

// Narration order (Claude first: per-agent output and failure lists come out in this order).

/** The managed agents: the one list every id-keyed record and union derives from. */
export const HARNESS_IDS = ["claude", "codex", "antigravity", "grok", "opencode"] as const;

export type HarnessId = (typeof HARNESS_IDS)[number];

/** The `<id>.wire-mcp` key of a harness. The key's template type is the pin: a harness without its
 *  registry key does not compile here. */
export function wireMcpKey(id: HarnessId): HarnessWireMcpKey {
  return `${id}.wire-mcp`;
}

/** A directive `agent profile env` prints for one variable: set it, clear it, or (null) leave what
 *  the shell has. Read by both agents' managed-value readers and rendered by the env command. */
export type ManagedEnvValue = { value: string } | { unset: true } | null;

/** Pure data, so tests assert a launch's composition without spawning an agent. */
export interface LaunchPlan {
  /** Resolved on PATH before anything is prepared; the path found is what is spawned. */
  command: CliCommand;

  /** The managed flags first, the user's own after them. */
  args: string[];

  /** Laid over the inherited environment once `scrub` removed every casing of its names (childEnv). */
  env: Record<string, string>;

  /** Canonical UPPER-CASE names. */
  scrub: string[];

  /** A relay the spawner hosts for the child's lifetime, its origin laid over `env` under the
   *  relay's variable (withLaunchRelay); absent, the child speaks to `env`'s own endpoint. */
  relay?: LaunchRelay;
}

/** What a launch knows once the wiring step ran: the profile, the mode the slot records (`none`
 *  for an unrecorded default), and the user's flags. */
export interface LaunchInput {
  profile: Profile;
  mode: ProfileMode | "none";
  relaxed: boolean;
  args: string[];
}

export interface HarnessLaunch {
  /** The shell functions `agent profile env` defines: the plain start, and the most-relaxed one. */
  letters: { plain: string; relaxed: string };

  /** A named profile's re-render failing right before the start: abort, or warn and start anyway. */
  namedRewireFailure: "abort" | "launch-anyway";

  /** After the wiring step and before `plan`: what a start must refresh first (Codex's catalog on a direct default). */
  beforePlan?(input: LaunchInput): Promise<void>;

  /** The plan for a profile whose wiring is already in place. Pure: reads state, writes nothing. */
  plan(input: LaunchInput): LaunchPlan;
}

/** What a step says once its removals landed, held until they did (uninstall.ts). */
export type UninstallNarration = () => void;

/** One harness's uninstall, resolved BEFORE any step runs so the dry run plans exactly what the
 *  live run removes. `apply` closes over the resolved values in the harness's own types; `targets`
 *  shows them by name (the plan/apply parity tests read them). */
export interface UninstallPlan {
  readonly targets: Readonly<Record<string, unknown>>;
  apply(): UninstallNarration;
}

/** Where an agent's DEFAULT selection sends its traffic, as its files read now. `proxy` is the
 *  local daemon (the proxy mode, or Claude's direct helper under a base URL at the daemon's port);
 *  `direct` is GitHub Copilot, `exact` when the file carries exactly the managed Direct base URL
 *  (the float's stricter question); `other` is a wiring that is not ours, or none. */
export type DefaultRoute =
  | { kind: "proxy" }
  | { kind: "direct"; exact: boolean }
  | { kind: "other" };

/** The caller's already-resolved home (tests, health's seams) and the daemon port the files are
 *  judged against; absent, the effective ones. */
export interface DefaultRouteOptions {
  home?: string;
  expectedPort: number;
}

/** What `agent health --live` runs for a harness: its one-shot start through the configured home,
 *  or the refusal that stands in for a spawn (a profile the harness cannot start through OUR wiring
 *  would answer through its own and pass for Copilot). */
export type LiveStart =
  | { kind: "launch"; launch: LiveLaunch }
  | { kind: "refused"; detail: string };

/** `agent health`'s per-harness seams (health/probe_deps.ts builds its record from these). */
interface HarnessHealthSeam {
  /** The configured home the wiring predicates and the gatherer read; a test overrides it. */
  home(): string;

  /** The `--live` start through `home` for `profile`, judged before any spawn. */
  liveStart(home: string, profile: Profile): LiveStart;
}

export interface Harness {
  /** The registry key, and the `--<id>` flag, health scope, and usage source it names. */
  readonly id: HarnessId;

  /** The capitalized user-facing label ("Codex"/"Claude") for narration and errors. */
  readonly label: string;

  /** The command the CLI census installs and looks up (AGENT_CLIS in cli/clis.ts). */
  readonly cli: CliCommand;

  /** The wiring: write, check, remove. */
  readonly adapter: AgentAdapter;

  /** The `cl`-style start: its letters, its plan, and its named-profile policy. */
  readonly launch: HarnessLaunch;

  /** The help of the `--<id>` flag on `check`: that agent's own file. */
  readonly flags: { check: string };

  /** Env families the Direct probe strips from its child (an api key, an org, a base url). */
  readonly providerEnvPrefixes: readonly string[];

  /** The ledger kinds this harness's writers claim (OwnershipLedger); `agent config` refuses their keys. */
  readonly claims: readonly OwnedArtifact[];

  /** The web-search MCP server's registration in this agent's own file (`agent mcp`, the uninstall). */
  readonly mcp: McpRegistrar;

  /** The home and the live start `agent health` asks of this harness. */
  readonly health: HarnessHealthSeam;

  /** The uninstall step for the default wiring; `profiles` is what else a home may carry once theirs went. */
  uninstall(profiles: readonly ProfileName[]): UninstallPlan;

  /** The shell directives `agent profile env` prints for `profile`, by variable name. */
  env(profile: Profile): Record<string, ManagedEnvValue>;

  /** The default selection's route from a three-way read: an unreadable config is `other`, never none. */
  defaultRoute(opts: DefaultRouteOptions): DefaultRoute;

  /** Which listed ids this agent can call: its own wiring's parser, asked over `catalog`, its own. */
  callable(catalog: unknown): (id: string) => boolean;

  /** `check --<id>` on a NAMED profile: its own file as the launcher reads it, with the provider-mode exit code. */
  checkNamed(name: ProfileName): void;

  /** After the default's re-render (Claude's Desktop reconcile covers the named profiles). */
  afterDefaultSync?(): Promise<void>;

  /** After the quiet sweep of every named profile (the launcher's hook): cleanup only, no discovery. */
  afterNamedSweep?(): Promise<void>;

  /** After an import landed a named slot, files written or not (a re-auth with no mode writes none): that entry alone. */
  afterNamedSync?(name: ProfileName): Promise<void>;

  /** Tails the default's `check --<id>` report (Claude's Desktop status). */
  afterDefaultCheck?(): void;
}

/** The launcher's LaunchPlan shape plus the success postcondition; tests pin the composition
 *  without spawning. Exit 0 alone is no success: with the user's real hooks running, a
 *  UserPromptSubmit hook that stops the prompt exits 0 after zero model turns, so `answered`
 *  reads the stream instead. */
export interface LiveLaunch {
  /** The launcher's argv minus interactivity: a one-shot run with PROBE_PROMPT last. */
  args: string[];

  /** Layered over the parent env, which is otherwise inherited whole. */
  env: Record<string, string>;

  /** Canonical UPPER-CASE names dropped from the child env. */
  omitEnv: readonly string[];

  /** The relay the launcher would host for this start (LaunchPlan.relay), so `--live` runs the same route. */
  relay?: LaunchRelay;

  /** Whether the captured stdout shows the model answered; exit 0 alone is not that. */
  answered: (stdout: string) => boolean;
}

/** One JSON event per stdout line; a line that is not one (a hook's stray print) is skipped. */
export function jsonEvents(stdout: string): Record<string, unknown>[] {
  return stdout.split(/\r?\n/).flatMap((line) => {
    const event = line.startsWith("{") ? parseJsonRecord(line) : null;
    return event === null ? [] : [event];
  });
}
