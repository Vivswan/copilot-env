// `agent health` and `agent profile [<name>] health`: the checks of src/health run over every
// profile, or one, and rendered or printed as JSON.
// The `runtime` scope is the fast probe: each addressed target's readiness rows alone (every
// profile's daemon under `agent health`, one daemon under `agent profile [<name>] health`), whose
// exit code is a contract for scripts that branch on it (src/health/aggregate.ts, exitCodeFor).

import type { Command } from "commander";
import {
  buildHealthJson,
  exitCodeFor,
  foldProfileRows,
  isHealthScope,
  profileModes,
} from "../../health/aggregate.ts";
import { evaluateAll } from "../../health/checks.ts";
import { gatherFacts } from "../../health/probe.ts";
import { renderReport } from "../../health/report.ts";
import type { CheckResult } from "../../health/types.ts";
import { HEALTH_SCOPES, type HealthScope } from "../../health/types.ts";
import { allProfileNames, knownProfile, type ProfileMode } from "../../store/env_state.ts";
import type { Profile } from "../../store/profile.ts";
import { type Opts, valueList } from "../registration.ts";
import type { ProfileVerbContext } from "../wire/profile.ts";

interface HealthArgs {
  scope: string;
  json: boolean;
  live?: boolean;
  profile?: string;
}

function parseScope(scope: string): HealthScope {
  if (!isHealthScope(scope)) {
    throw new Error(`--scope must be one of: ${HEALTH_SCOPES.join(", ")}`);
  }
  return scope;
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
  const scope = parseScope(args.scope);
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
  const scope = parseScope(args.scope);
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

function addHealthOptions(cmd: Command): Command {
  return cmd
    .option(
      "--scope <scope>",
      valueList("Which checks to run (no flag: full):", [
        ["full", "everything"],
        ["runtime", "is the proxy ready"],
        ["proxy", "bootstrap, proxy, runtime"],
        ["setup", "shell, CLIs, Codex, Claude"],
        ["auth", "the GitHub credential"],
        ["codex", "Codex wiring"],
        ["claude", "Claude wiring"],
      ]),
    )
    .option("--json", "Print the report as JSON.")
    .option("--live", "Also run a live prompt (full, codex, claude scopes).");
}

function healthFlags(opts: Opts): { scope: string; json: boolean; live: boolean } {
  return {
    scope: String(opts.scope ?? "full"),
    json: Boolean(opts.json),
    live: Boolean(opts.live),
  };
}

export function registerHealthVerb({
  rawProfile,
  verb,
  refuseStrayWords,
}: ProfileVerbContext): void {
  const profile = rawProfile ?? undefined;
  addHealthOptions(
    verb(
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
      .helpGroup("Daemon:")
      .summary("Diagnose the whole setup and every profile")
      .description(
        "Check the whole setup: shell, CLIs, and credential, then every profile's daemon and " +
          "wiring; exit 1 on any failure. One profile: `agent profile [<name>] health`.",
      ),
  ).action((opts: Opts) => runHealthEverywhere(healthFlags(opts)));
}
