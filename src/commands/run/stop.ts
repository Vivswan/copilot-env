// `agent stop` and `agent profile [<name>] stop`: one daemon, or with `--all` every profile's.
import type { Command } from "commander";
import { consola } from "consola";
import { assertNever } from "../../lib/errors/assert.ts";
import { dryRunActive } from "../../lib/fs/facade.ts";
import { PROJECT_ROOT } from "../../lib/self/root.ts";
import { colorEnabled, statusPaint } from "../../lib/terminal/ansi.ts";
import { stopTrackedProxy } from "../../proxy/daemon.ts";
import { profileHomeNames } from "../../store/paths.ts";
import {
  type Profile,
  type ProfileName,
  parseProfileFlag,
  profileLabel,
} from "../../store/profile.ts";
import { runDryRun } from "../dry_run.ts";
import { DRY_RUN_HELP, type Opts } from "../registration.ts";
import type { ProfileVerbContext } from "../wire/profile.ts";

/** A status word in its tone, the edge's colorEnabled() resolved once here. */
const status = (word: string): string => statusPaint(word, colorEnabled());

interface StopArgs {
  /** The daemon to stop; unset is the default profile, and --all takes none. */
  profile?: string;

  /** Stop every profile's daemon; refused together with a profile name. */
  all?: boolean;

  /** Print the daemon the stop would signal and the tracking rows it would clear; signal nothing. */
  dryRun?: boolean;
}

type StopAction = { kind: "all" } | { kind: "profile"; name: ProfileName } | { kind: "default" };

function parseStopAction(args: StopArgs): StopAction {
  if (args.all && args.profile !== undefined) {
    throw new Error("--all stops every daemon; it takes no profile name (`agent stop --all`)");
  }
  if (args.all) return { kind: "all" };
  const named = parseProfileFlag(args.profile);
  return named === null ? { kind: "default" } : { kind: "profile", name: named };
}

/** The stop's outcome and what to say about it once it is real; a dry run prints the plan and
 *  drops the narration (stopTrackedProxy itself says which daemon it would signal). */
async function stopOne(profile: Profile): Promise<{ stopped: boolean; narrate: () => void }> {
  const { trackedPid, signalled, stopped } = await stopTrackedProxy(0, profile);
  const what = profile === null ? "proxy" : `${profileLabel(profile)} proxy`;
  if (trackedPid === undefined) {
    return {
      stopped: false,
      narrate: () =>
        consola.info(`The ${what} is ${status("not running")} on this host (nothing to stop).`),
    };
  }
  if (!signalled) {
    return {
      stopped: false,
      narrate: () =>
        consola.info(
          stopped
            ? `The ${what} (PID ${trackedPid}) was already ${status(
                "stopped",
              )}; cleared stale tracking.`
            : // stopTrackedProxy already warned why the pid was not signalled; the summary must
              // agree nothing changed.
              `The ${what} (PID ${trackedPid}) was left ${status("running")}; tracking kept.`,
        ),
    };
  }
  return {
    stopped: true,
    narrate: () => consola.info(`${status("Stopped")} the ${what} (PID ${trackedPid})`),
  };
}

function stopTargets(action: StopAction): Profile[] {
  switch (action.kind) {
    case "all":
      return [null, ...profileHomeNames()];
    case "profile":
      return [action.name];
    case "default":
      return [null];
    default:
      return assertNever(action);
  }
}

export async function runStop(args: StopArgs = {}): Promise<void> {
  const action = parseStopAction(args);
  const run = async (): Promise<() => void> => {
    const outcomes: Awaited<ReturnType<typeof stopOne>>[] = [];
    for (const profile of stopTargets(action)) {
      const outcome = await stopOne(profile);
      // Said as it lands, so a later profile's failure (`--all`) never hides a stop that happened;
      // a dry run says nothing here (its plan is the stdout).
      if (!dryRunActive()) outcome.narrate();
      outcomes.push(outcome);
    }
    const stoppedAny = outcomes.some((o) => o.stopped);
    // Non-zero without a throw: scripts can tell "stopped" from "nothing running" and nobody sees a
    // stack trace.
    if (!stoppedAny) process.exitCode = 1;
    return () => {
      if (stoppedAny) consola.info(`   Install root: ${PROJECT_ROOT}`);
    };
  };
  if (args.dryRun) {
    await runDryRun(run);
    return;
  }
  (await run())();
}

// --- the flags the alias and the verb share, in one wording ---------------------------------------

function addStopOptions(cmd: Command): Command {
  return cmd
    .option("--all", "Stop every profile's daemon (no name).")
    .option("--dry-run", DRY_RUN_HELP);
}

function stopAction(opts: Opts, profile: string | undefined): Promise<void> {
  return runStop({ profile, all: Boolean(opts.all), dryRun: Boolean(opts.dryRun) });
}

export function registerStopVerb({ rawProfile, verb, refuseStrayWords }: ProfileVerbContext): void {
  const profile = rawProfile ?? undefined;
  addStopOptions(
    verb(
      "stop",
      "Stop its proxy daemon; --all stops them all",
      "Stop this profile's proxy daemon on this host.",
    ),
  ).action((opts: Opts, cmd: Command) => {
    refuseStrayWords(cmd, "stop");
    return stopAction(opts, profile);
  });
}

/** `agent stop`: the default's `agent profile stop`, as its own command. */
export function registerStopCommand(program: Command): void {
  addStopOptions(
    program
      .command("stop")
      .helpGroup("Daemon:")
      .summary("Stop the default profile's proxy daemon")
      .description(
        "Stop the default profile's proxy daemon on this host. " +
          "Named profile: `agent profile <name> stop`.",
      ),
  ).action((opts: Opts) => stopAction(opts, undefined));
}
