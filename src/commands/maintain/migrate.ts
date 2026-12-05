// `agent migrate <from> <to>`: the migration steps between two versions (src/migrations).
import type { Command } from "commander";
import { runMigrations } from "../../migrations/index.ts";
import { runDryRun } from "../dry_run.ts";
import { HELP_GROUPS, type Opts } from "../registration.ts";

/** `agent update` and an `agent install` over a prior version invoke this on the NEW install after
 *  swapping it in, so the migrations run from the new code. A compiled binary has no
 *  `src/migrations/index.ts` on disk, hence a subcommand rather than a script path. */
export function registerMigrateCommand(program: Command): void {
  program
    .command("migrate")
    .helpGroup(HELP_GROUPS.maintain)
    .summary("Run the migration steps between two versions")
    .description(
      "Run the migration steps due between two versions; `agent update` and a reinstall run it " +
        "for you. Safe to re-run.",
    )
    .argument("<from>", "The version updated away from.")
    .argument("<to>", "The version updated to.")
    .option("--dry-run", "Show each step's moves and removals; change nothing.")
    .action((from: string, to: string, opts: Opts) =>
      opts.dryRun ? runDryRun(() => runMigrations(from, to)) : runMigrations(from, to),
    );
}
