// The entry behind bin/agent, bin/agent.ps1, and the compiled binary. Commander rather than
// citty so unknown flags are rejected (`error: unknown option '--x'`, exit 1) instead of silently
// accepted, and so help wraps to the terminal width natively. Every command registers from
// src/commands/ (profile_verbs.ts, profile_ops.ts, machine.ts); this file owns the program alone.
import "./lib/self/dotenv.ts";
import { Command, Help, type Option } from "commander";
import { consola } from "consola";
import { registerMachineCommands } from "./commands/machine.ts";
import {
  registerDaemonAliases,
  registerEverywhereCommands,
  registerModelsCommand,
} from "./commands/profile_ops.ts";
import {
  registerAuthCommand,
  registerIdentityCommand,
  registerInitCommand,
  registerListCommand,
  registerProfileCommand,
  registerSyncCommand,
  splitProfileInvocation,
} from "./commands/profile_verbs.ts";
import { spawnedByDryRun, withDryRun } from "./lib/fs/dry_run.ts";
import { packageVersion } from "./lib/self/version.ts";
import { bold, cyan, dim } from "./lib/terminal/ansi.ts";
import { configureConsolaOutput } from "./lib/terminal/logger.ts";
import { caught } from "./lib/terminal/message.ts";
import { terminalWidth } from "./lib/terminal/wrap.ts";

configureConsolaOutput();

// `agent profile <name> <verb>`: Commander has no slot for the name word, so the profile verbs close over it.
const invocation = splitProfileInvocation(process.argv.slice(2));

// Built after the profile name is split off: the verbs registered below close over `invocation`.
const program = new Command();

program
  .name("agent")
  .description("Manage the local proxy and wire Codex + Claude.")
  .version(packageVersion(), "--version", "Print the version and exit.")
  .helpOption("--help", "Show this help.")
  // Options are read up to the command word and the rest handed on, so a flag `agent profile` and
  // one of its verbs both spell (`--set`, `--dry-run`) reaches the verb. The root's own flags
  // (`--version`, `--full-help`) then come before the command.
  .enablePositionalOptions()
  .option("--full-help", "Print help for agent and every subcommand.");

/** Commander's own help wraps at this width, so the divider never runs past it. */
const HELP_DIVIDER_COLUMNS = 72;

// The option:full-help listener fires during parse, before any "missing command" handling, so it
// works with no subcommand.
program.on("option:full-help", () => {
  const sep = "─".repeat(Math.min(terminalWidth() ?? HELP_DIVIDER_COLUMNS, HELP_DIVIDER_COLUMNS));
  // `helpInformation()` omits `addHelpText('after', ...)` (the `config` key list), which is emitted
  // via help events during outputHelp(); those events are captured into a string instead.
  const renderHelp = (cmd: Command): string => {
    let out = "";
    const saved = cmd.configureOutput();
    cmd.configureOutput({
      writeOut: (s) => {
        out += s;
      },
    });
    cmd.outputHelp();
    cmd.configureOutput(saved);
    return out;
  };
  const parts = [renderHelp(program)];
  for (const cmd of program.commands) {
    if (cmd.name() === "help") continue;
    parts.push(`${sep}\nagent ${cmd.name()}\n${sep}\n${renderHelp(cmd)}`);
    for (const sub of cmd.commands) {
      if (sub.name() === "help") continue;
      parts.push(`${sep}\nagent ${cmd.name()} ${sub.name()}\n${sep}\n${renderHelp(sub)}`);
    }
  }
  process.stdout.write(parts.join("\n"));
  process.exit(0);
});

// Every subcommand copies this configuration as it is created, so it is set before any registers.
const HELP_STYLES = {
  styleTitle: bold,
  styleCommandText: cyan,
  styleOptionTerm: cyan,
  styleSubcommandTerm: cyan,
  styleDescriptionText: dim,
};

// The ansi.ts helpers no-op under NO_COLOR / TERM=dumb / CI / test runs, so these hooks degrade to
// plain text on their own; Commander still owns all layout and width-wrapping.
program.configureHelp(HELP_STYLES);

// Commander renders help groups in first-appearance order, so `init` and `profile` come first.
registerInitCommand(program);
const profile = registerProfileCommand(program, invocation.profile);
registerAuthCommand(program);
registerIdentityCommand(program);
registerModelsCommand(program);
registerListCommand(program);
registerSyncCommand(program);
registerDaemonAliases(program);
registerEverywhereCommands(program);
registerMachineCommands(program);

// The stock renderer the root listing reads its rows and terms from.
const plainHelp = new Help();

// The root help with the profile verbs after the `profile` row, one row per verb as `profile [<name>] <verb>`.
const rootListing = Object.assign(new Help(), HELP_STYLES, {
  visibleCommands: (cmd: Command): Command[] => {
    const rows = plainHelp.visibleCommands(cmd);
    const at = rows.indexOf(profile) + 1;
    return [...rows.slice(0, at), ...profile.commands, ...rows.slice(at)];
  },
  subcommandTerm: (cmd: Command): string =>
    cmd.parent === profile ? `profile [<name>] ${cmd.name()}` : plainHelp.subcommandTerm(cmd),
  // Groups in the order the rows above appear, so the verbs' group follows the `profile` row's.
  groupItems: <T extends Command | Option>(
    _unsorted: T[],
    visible: T[],
    getGroup: (item: T) => string,
  ): Map<string, T[]> => plainHelp.groupItems(visible, visible, getGroup),
});

// Each verb row carries the summary `agent profile --help` shows for it. The listing is a private
// renderer, never the program's configured help: Commander draws its unknown-command suggestions
// from the configured `visibleCommands`, so a verb there would make `agent env` suggest `env`, a
// command that does not exist (a verb with a top-level command of its own, `models` say, is that
// command). The subcommands keep the plain configuration they copied above.
program.configureHelp({
  ...HELP_STYLES,
  formatHelp: (cmd, helper) => {
    rootListing.helpWidth = helper.helpWidth;
    return rootListing.formatHelp(cmd, rootListing);
  },
});

if (import.meta.main) {
  // A child of a dry run (the Direct probes' agent CLIs run this CLI as their auth helper) is a
  // silent dry run: its bookkeeping lands nothing, and it prints no plan of its own. The marker is
  // the one the spawning dry run minted (DRY_RUN_ENV), so a value that reached the environment any
  // other way changes nothing here.
  const run = (): Promise<unknown> => program.parseAsync(invocation.args, { from: "user" });
  const silent = async (): Promise<void> => {
    const outcome = await withDryRun(run);
    if (outcome.status === "failed") throw outcome.error;
  };
  (spawnedByDryRun() ? silent() : run()).catch((e: unknown) => {
    consola.error(caught(e, (message) => message));
    // exitCode, not process.exit, so pending stderr writes flush.
    process.exitCode = 1;
  });
}
