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
import { DRY_RUN_HELP, HELP_GROUPS, type Opts } from "../registration.ts";
import type { ProfileVerbContext } from "../wire/profile.ts";

/** A status word in its tone, the edge's colorEnabled() resolved once here. */
const status = (word: string): string => statusPaint(word, colorEnabled());

/** `--all` is the nameless `agent stop --all` alone (the profile verb has no such flag), so the
 *  two reaches are two arms: every profile's daemon, or one. */
type StopArgs =
  | {
      /** Every profile's daemon. */
      all: true;

      /** Print each daemon the stop would signal and the tracking rows it would clear; signal nothing. */
      dryRun?: boolean;
    }
  | {
      /** One daemon, never every one. */
      all?: false;

      /** The daemon to stop; unset is the default profile. */
      profile?: string;

      /** Print the daemon the stop would signal and the tracking rows it would clear; signal nothing. */
      dryRun?: boolean;
    };

type StopAction = { kind: "all" } | { kind: "profile"; name: ProfileName } | { kind: "default" };

function parseStopAction(args: StopArgs): StopAction {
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

export function registerStopVerb({ rawProfile, verb, refuseStrayWords }: ProfileVerbContext): void {
  const profile = rawProfile ?? undefined;
  verb(
    HELP_GROUPS.run,
    "stop",
    "Stop its proxy daemon",
    "Stop this profile's proxy daemon on this host.",
  )
    .option("--dry-run", DRY_RUN_HELP)
    .action((opts: Opts, cmd: Command) => {
      refuseStrayWords(cmd, "stop");
      return runStop({ profile, dryRun: Boolean(opts.dryRun) });
    });
}

/** `agent stop`: the default's `agent profile stop`, as its own command; `--all` stops every profile's. */
export function registerStopCommand(program: Command): void {
  program
    .command("stop")
    .helpGroup(HELP_GROUPS.run)
    .summary("Stop the default profile's proxy daemon")
    .description(
      "Stop the default profile's proxy daemon on this host; --all stops every profile's. " +
        "Named profile: `agent profile <name> stop`.",
    )
    .option("--all", "Stop every profile's daemon.")
    .option("--dry-run", DRY_RUN_HELP)
    .action((opts: Opts) => {
      const dryRun = Boolean(opts.dryRun);
      return opts.all ? runStop({ all: true, dryRun }) : runStop({ dryRun });
    });
}
