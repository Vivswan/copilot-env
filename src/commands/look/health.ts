// `agent health` and `agent profile [<name>] health`: the checks of src/health run over every
// profile, or one, and rendered or printed as JSON.
// The `runtime` scope is the fast probe: each addressed target's readiness rows alone (every
// profile's daemon under `agent health`, one daemon under `agent profile [<name>] health`), whose
// exit code is a contract for scripts that branch on it (src/health/aggregate.ts, exitCodeFor).

import { type Command, Option } from "commander";
import { HARNESS_IDS, type HarnessId } from "../../harness/harness.ts";
import { harnesses, harnessOffError } from "../../harness/registry.ts";
import {
  buildHealthJson,
  exitCodeFor,
  foldProfileRows,
  profileModes,
} from "../../health/aggregate.ts";
import { evaluateAll } from "../../health/checks.ts";
import { gatherFacts, managedHarnesses } from "../../health/probe.ts";
import { renderReport } from "../../health/report.ts";
import type { CheckResult } from "../../health/types.ts";
import { agentLiveScopes, HEALTH_SCOPES, type HealthScope } from "../../health/types.ts";
import { allProfileNames, knownProfile, type ProfileMode } from "../../store/env_state.ts";
import type { Profile } from "../../store/profile.ts";
import { HELP_GROUPS, type Opts, valueList } from "../registration.ts";
import type { ProfileVerbContext } from "../wire/profile.ts";

interface HealthArgs {
  scope: HealthScope;
  json: boolean;
  live?: boolean;
  profile?: string;
}

/** `profile` is the narrowed run's, for the JSON header; the every-profile run passes null, the
 *  whole environment's. */
function report(
  scope: HealthScope,
  results: CheckResult[],
  modes: ReadonlyMap<string, ProfileMode | null>,
  json: boolean,
  profile: Profile,
): void {
  if (json) {
    console.log(JSON.stringify(buildHealthJson(scope, results, profile), null, 2));
  } else {
    renderReport(scope, results, modes);
  }
  // Set, don't exit, so stderr/stdout flush (matches the rest of the CLI).
  process.exitCode = exitCodeFor(results);
}

/** One profile's checks (`agent profile [<name>] health`): the default's run is the whole
 *  environment's account-wide checks and its own daemon (never a named profile's, whose stop
 *  is that profile's business); a named profile's run is its daemon, consistency, credential
 *  slot, and per-agent wiring alone. */
async function runHealth(args: HealthArgs): Promise<void> {
  const { scope } = args;
  // Before anything is probed: a typo'd name must error naming the known profiles, never
  // diagnose the default wiring under the wrong name.
  const profile: Profile = knownProfile(args.profile);
  const facts = await gatherFacts(scope, { live: Boolean(args.live), profile });
  report(scope, evaluateAll(scope, facts), profileModes(facts), args.json, profile);
}

/** Every profile's checks (`agent health`), gathered at once: each probe has its own timeout
 *  budget, so ten profiles cost one, not ten. The fold (foldProfileRows) keeps the report's own
 *  order: runtime rows together, each profile's other rows (its credential, its wiring) after. */
async function runHealthEverywhere(args: Omit<HealthArgs, "profile">): Promise<void> {
  const { scope } = args;
  const live = Boolean(args.live);
  const [facts, ...named] = await Promise.all([
    gatherFacts(scope, { live }),
    ...allProfileNames().map((name) => gatherFacts(scope, { live, profile: name })),
  ]);
  const results = evaluateAll(scope, facts);
  const modes = profileModes(facts);
  for (const gathered of named) profileModes(gathered, modes);
  foldProfileRows(
    results,
    named.map((gathered) => evaluateAll(scope, gathered)),
  );
  report(scope, results, modes, args.json, null);
}

// --- the flags the every-profile command and the verb share, in one wording -----------------------

/** The scopes `--live` runs in, from the registry: the ones some agent's live row renders under. */
function liveScopeList(): string {
  return [...new Set(HARNESS_IDS.flatMap((id) => agentLiveScopes(id)))].join(", ");
}

function addHealthOptions(cmd: Command): Command {
  return cmd
    .addOption(
      new Option(
        "--scope <scope>",
        valueList("Which checks to run (no flag: full):", [
          ["full", "everything"],
          ["runtime", "is the proxy ready"],
          ["proxy", "bootstrap, proxy, runtime"],
          ["setup", "shell, CLIs, the agents' wiring"],
          ["auth", "the GitHub credential"],
          ...harnesses().map((harness): [string, string] => [
            harness.id,
            `${harness.label} wiring`,
          ]),
        ]),
      ).choices([...HEALTH_SCOPES]),
    )
    .option("--json", "Print the report as JSON.")
    .option("--live", `Also run a live prompt (${liveScopeList()} scopes).`);
}

/** Whether a scope is one agent's, as the agent scopes are its id. */
function isAgentScope(scope: HealthScope): scope is HarnessId {
  return (HARNESS_IDS as readonly string[]).includes(scope);
}

function healthFlags(opts: Opts): { scope: HealthScope; json: boolean; live: boolean } {
  // Commander's choices admit HEALTH_SCOPES alone, so the cast names what the parse proved.
  const scope = (opts.scope ?? "full") as HealthScope;
  // An agent that is off has no rows to report, so its scope is refused with the switch; health's
  // own degraded reading of the keys.
  if (isAgentScope(scope) && !managedHarnesses().some((harness) => harness.id === scope)) {
    throw harnessOffError(scope);
  }
  return { scope, json: Boolean(opts.json), live: Boolean(opts.live) };
}

export function registerHealthVerb({
  rawProfile,
  verb,
  refuseStrayWords,
}: ProfileVerbContext): void {
  const profile = rawProfile ?? undefined;
  addHealthOptions(
    verb(
      HELP_GROUPS.look,
      "health",
      "Diagnose its daemon, credential, and wiring",
      "Check this profile's daemon, credential, and Codex and Claude wiring; exit 1 on any " +
        "failure. Every profile at once: `agent health`.",
    ),
  ).action((opts: Opts, cmd: Command) => {
    refuseStrayWords(cmd, "health");
    return runHealth({ ...healthFlags(opts), profile });
  });
}

/** `agent health`: every profile at once. */
export function registerHealthCommand(program: Command): void {
  addHealthOptions(
    program
      .command("health")
      .helpGroup(HELP_GROUPS.look)
      .summary("Diagnose the whole setup and every profile")
      .description(
        "Check the whole setup: shell, CLIs, and credential, then every profile's daemon and " +
          "wiring; exit 1 on any failure. One profile: `agent profile [<name>] health`.",
      ),
  ).action((opts: Opts) => runHealthEverywhere(healthFlags(opts)));
}
