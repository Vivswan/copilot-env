// `agent shell`: the rc block (src/shell/integration.ts); `agent shell clis` first installs the
// agent CLIs through their vendors' installers (src/harness/cli/install.ts) and turns the launchers on.
import { type Command, Option } from "commander";
import { consola } from "consola";
import { AGENT_CLIS } from "../../harness/cli/clis.ts";
import {
  type CliInstallDeps,
  type CliSetup,
  DEFAULT_CLI_COOLDOWN_DAYS,
  installAgentClis,
} from "../../harness/cli/install.ts";
import {
  launcherNames,
  managedLauncherNames,
  managedRelaxedLauncherNames,
} from "../../harness/registry.ts";
import { dryRunActive } from "../../lib/fs/facade.ts";
import { runShellIntegration } from "../../shell/integration.ts";
import { CopilotEnvConfig, configSetCommand } from "../../store/env_config.ts";
import { parseNonNegativeDays } from "../days.ts";
import { runDryRun } from "../dry_run.ts";
import { DRY_RUN_HELP, HELP_GROUPS, type Opts } from "../registration.ts";

/** The cl/co/cx launchers belong to the `shell.launchers` config key (`agent profile env` emits them); a wire
 *  only reports that state, and `shell clis` turns it on. `shell clis` never removes, so the two
 *  reaches are two arms. */
type ShellArgs =
  | {
      /** Take the block out of the rc files again; config keys untouched. */
      remove: true;

      /** Windows only: the CurrentUserAllHosts profile. */
      allHosts?: boolean;

      /** Print each rc file the removal would change and change nothing. */
      dryRun?: boolean;
    }
  | {
      /** The wire, never the removal. */
      remove?: false;

      /** `shell clis`: install the CLIs (or verify them) before the wiring, and turn `shell.launchers` on after an install. */
      clis?: CliSetup;

      /** `shell clis --no-rc`: no shell block written; the user sources it from a drop-in of their own. */
      noRc?: boolean;

      /** Windows only: the CurrentUserAllHosts profile. */
      allHosts?: boolean;

      /** Print each rc file the wiring would change (the block diff) and every install `shell clis` would run; do neither. */
      dryRun?: boolean;
    };

type ShellAction =
  | { kind: "remove"; allHosts: boolean }
  | { kind: "wire"; allHosts: boolean; clis: CliSetup | null; rc: boolean };

function parseShellAction(args: ShellArgs): ShellAction {
  const allHosts = Boolean(args.allHosts);
  if (args.remove) return { kind: "remove", allHosts };
  return { kind: "wire", allHosts, clis: args.clis ?? null, rc: !args.noRc };
}

/** `deps` is the install pass's test seam. */
export function runShell(args: ShellArgs, deps?: CliInstallDeps): Promise<void> {
  const action = parseShellAction(args);
  if (args.dryRun) return runDryRun(() => applyShell(action, deps));
  return applyShell(action, deps);
}

/** The write `agent config set shell.launchers true` makes, through the same store. */
function enableLaunchers(): void {
  const config = new CopilotEnvConfig();
  if (config.launchersEnabled()) return;
  config.set({ "shell.launchers": true });
  consola.info(
    `${dryRunActive() ? "Would set" : "Set"} shell.launchers to true (\`shell clis\` turns the launchers on).`,
  );
}

async function applyShell(action: ShellAction, deps?: CliInstallDeps): Promise<void> {
  if (action.kind === "remove") {
    runShellIntegration({ kind: "remove", allHosts: action.allHosts });
    return;
  }
  if (action.clis !== null) await installAgentClis(action.clis, deps);
  // Before the wiring, so the same run defines cl / co / cx; --no-prereqs installs nothing and
  // turns nothing on.
  if (action.clis?.mode === "install") enableLaunchers();
  if (action.rc) runShellIntegration({ kind: "wire", allHosts: action.allHosts });
  else
    consola.info(
      "Shell block: not written (--no-rc); source it from a file of your own. The vendors' " +
        "installers' own profile edits are not this flag's to stop.",
    );
  consola.info(
    new CopilotEnvConfig().launchersEnabled()
      ? `Launchers: enabled (the shell.launchers config key) - ${managedLauncherNames()} (+ ${managedRelaxedLauncherNames()}) load via \`agent profile env\`.`
      : `Launchers: disabled (the shell.launchers config key) - \`${configSetCommand(
          "shell.launchers",
          "true",
        )}\` defines ${managedLauncherNames()}.`,
  );
}

function coerceDays(raw: string): number {
  return parseNonNegativeDays(raw, "--cooldown");
}

/** `agent shell` wires; its `clis` subcommand installs or updates the agent CLIs first. The
 *  parent's options are positional, so a `--dry-run` after `clis` is the subcommand's, and one
 *  before it is the parent's: the subcommand reads both (optsWithGlobals). */
export function registerShellCommand(program: Command): void {
  const shell = program
    .command("shell")
    .helpGroup(HELP_GROUPS.maintain)
    .enablePositionalOptions()
    .summary("Wire your shell; `clis` also installs the CLIs")
    .description(
      "Wire copilot-env into your shell: one block in your rc file or PowerShell $PROFILE " +
        `defines \`agent\` and, with \`shell.launchers\` on, ${launcherNames()}. ` +
        "`agent shell clis` also installs or updates the agent CLIs through their vendors' " +
        "installers and turns the launchers on.",
    )
    .option("--all-hosts", "Windows: wire the CurrentUserAllHosts profile.")
    .option("--remove", "Take the block out again (config keys untouched).")
    .option("--dry-run", DRY_RUN_HELP)
    .action((opts: Opts) => {
      const allHosts = Boolean(opts.allHosts);
      const dryRun = Boolean(opts.dryRun);
      return runShell(opts.remove ? { remove: true, allHosts, dryRun } : { allHosts, dryRun });
    });
  shell
    .command("clis")
    .summary("Install or update the agent CLIs, then wire your shell")
    .description(
      `Install or update the ${AGENT_CLIS.map((cli) => cli.command).join(", ")} CLIs through ` +
        `their vendors' installers, turn the ${launcherNames()} launchers on (shell.launchers), ` +
        "then wire your shell.",
    )
    .addOption(
      new Option(
        "--cooldown [days]",
        "codex, copilot, grok, and opencode releases at least N days old (grok's and opencode's " +
          "dated by their npm packages); " +
          "a positive N puts claude on its stable channel (about a week behind latest); 0 means " +
          "latest. agy takes no pin: its installer fetches the newest build once and leaves an " +
          "existing agy to update itself.",
      )
        .argParser(coerceDays)
        .preset(DEFAULT_CLI_COOLDOWN_DAYS)
        .conflicts(["prereqs"]),
    )
    .addOption(
      new Option(
        "--no-sudo",
        "No system package manager; on Windows that skips winget, the Copilot CLI's only installer.",
      ).conflicts(["prereqs"]),
    )
    .option("--no-prereqs", "Report which CLIs are installed; install nothing.")
    .option(
      "--no-rc",
      "Write no shell block, and relax no Windows execution policy: the installs and the " +
        "launchers only; you source the block from a file of your own. The vendors' installers " +
        "still edit the profile files the ledger names.",
    )
    .option("--all-hosts", "Windows: wire the CurrentUserAllHosts profile.")
    .option("--dry-run", DRY_RUN_HELP)
    .action((_opts: Opts, cmd: Command) => {
      // The parent's --all-hosts and --dry-run count when given before `clis`; its --remove is
      // another command, refused rather than dropped.
      const opts: Opts = cmd.optsWithGlobals();
      if (opts.remove) {
        throw new Error(
          "`agent shell --remove` takes the block out; `agent shell clis` installs: pass one",
        );
      }
      return runShell({
        // --no-prereqs installs nothing, so a cooldown has nothing to steer and sudo nothing to
        // skip: Commander refuses either beside it, and the verify-only arm carries neither.
        clis:
          opts.prereqs === false
            ? { mode: "verify-only" }
            : {
                mode: "install",
                cooldown: (opts.cooldown as number | undefined) ?? null,
                noSudo: opts.sudo === false,
              },
        noRc: opts.rc === false,
        allHosts: Boolean(opts.allHosts),
        dryRun: Boolean(opts.dryRun),
      });
    });
}
