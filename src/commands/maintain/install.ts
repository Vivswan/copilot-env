// `agent install`: the install root finalized (src/install/installer.ts), run by the installer.
import type { Command } from "commander";
import { runInstall } from "../../install/installer.ts";
import { runDryRun } from "../dry_run.ts";
import { DRY_RUN_HELP, HELP_GROUPS, type Opts } from "../registration.ts";

export function registerInstallCommand(program: Command): void {
  program
    .command("install")
    .helpGroup(HELP_GROUPS.maintain)
    .summary("Finalize an install root (run by the installer)")
    .description(
      "Finalize this install root: write the runtime files and shims inside this binary, then " +
        "wire the shell. The installer runs it for you; by hand it refreshes the current version.",
    )
    .option("--no-shell-integration", "Skip the shell wiring pass.")
    .option("--all-hosts", "Windows: wire the AllHosts PowerShell profile.")
    .option("--assets-only", "Runtime files and shims only; used by `agent update`.")
    .option("--dry-run", DRY_RUN_HELP)
    .action((opts: Opts) => {
      // Commander's --no-<x> sets opts.shellIntegration=false, so read the positive form.
      const options = {
        noShellIntegration: opts.shellIntegration === false,
        allHosts: Boolean(opts.allHosts),
        assetsOnly: Boolean(opts.assetsOnly),
        dryRun: Boolean(opts.dryRun),
      };
      // Collected here: the install layer never imports the command layer.
      return options.dryRun
        ? runDryRun(() => Promise.resolve(runInstall(options)))
        : runInstall(options);
    });
}
