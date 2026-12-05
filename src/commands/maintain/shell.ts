// `agent shell`: the rc block (src/shell/integration.ts) and, with `--clis`, the agent CLIs
// through their vendors' installers (src/harness/cli/install.ts).
import type { Command } from "commander";
import { consola } from "consola";
import { AGENT_CLIS } from "../../harness/cli/clis.ts";
import {
  type CliInstallDeps,
  type CliSetup,
  DEFAULT_CLI_COOLDOWN_DAYS,
  installAgentClis,
} from "../../harness/cli/install.ts";
import { launcherNames } from "../../harness/registry.ts";
import { dryRunActive } from "../../lib/fs/facade.ts";
import { runShellIntegration } from "../../shell/integration.ts";
import { CopilotEnvConfig, configSetCommand } from "../../store/env_config.ts";
import { assertNonNegativeDays, parseNonNegativeDays } from "../days.ts";
import { runDryRun } from "../dry_run.ts";
import { DRY_RUN_HELP, type Opts } from "../registration.ts";

/** The cl/co/cx launchers belong to the `shell.launchers` config key (`agent profile env` emits them); a wire
 *  only reports that state, and `--clis` turns it on. */
interface ShellArgs {
  /** Take the block out of the rc files again; config keys untouched. */
  remove?: boolean;

  /** Also install the agent CLIs, and turn `shell.launchers` on. */
  clis?: boolean;

  /** Days of release aging for the CLI installs; null = each vendor's latest. */
  cooldown?: number | null;

  /** With --clis: install without sudo; exclusive with --no-prereqs. */
  noSudo?: boolean;

  /** With --clis: report which CLIs are installed and install nothing (verify-only). */
  noPrereqs?: boolean;

  /** Windows only: the CurrentUserAllHosts profile. */
  allHosts?: boolean;

  /** Print each rc file the wiring would change (the block diff) and every install --clis would run; do neither. */
  dryRun?: boolean;
}

type ShellAction =
  | { kind: "remove"; allHosts: boolean }
  | { kind: "wire"; allHosts: boolean; clis: CliSetup | null };

function parseShellAction(args: ShellArgs): ShellAction {
  const remove = Boolean(args.remove);
  const clis = Boolean(args.clis);
  const cooldown = args.cooldown ?? null;
  const noSudo = Boolean(args.noSudo);
  const noPrereqs = Boolean(args.noPrereqs);
  const allHosts = Boolean(args.allHosts);

  if (!clis && (cooldown !== null || noSudo || noPrereqs)) {
    throw new Error("--cooldown, --no-sudo, and --no-prereqs require --clis");
  }
  if (remove) {
    if (clis) throw new Error("--clis installs CLIs and cannot be combined with --remove");
    return { kind: "remove", allHosts };
  }
  if (!clis) return { kind: "wire", allHosts, clis: null };
  if (noSudo && noPrereqs) {
    throw new Error("--no-sudo and --no-prereqs are mutually exclusive");
  }
  // --no-prereqs installs nothing, so a cooldown has nothing to steer.
  if (cooldown !== null && noPrereqs) {
    throw new Error("--cooldown and --no-prereqs are mutually exclusive");
  }
  assertNonNegativeDays(cooldown);
  return {
    kind: "wire",
    allHosts,
    clis: noPrereqs ? { mode: "verify-only" } : { mode: "install", cooldown, noSudo },
  };
}

/** The flag refusals throw before anything runs; `deps` is the install pass's test seam. */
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
    `${dryRunActive() ? "Would set" : "Set"} shell.launchers to true (--clis turns the launchers on).`,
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
  runShellIntegration({ kind: "wire", allHosts: action.allHosts });
  consola.info(
    new CopilotEnvConfig().launchersEnabled()
      ? "Launchers: enabled (the shell.launchers config key) - cl / co / cx (+ clx / cox / cxx) load via `agent profile env`."
      : `Launchers: disabled (the shell.launchers config key) - \`${configSetCommand(
          "shell.launchers",
          "true",
        )}\` defines cl / co / cx.`,
  );
}

function coerceDays(raw: string): number {
  return parseNonNegativeDays(raw, "--cooldown");
}

/** A bare `--cooldown` reaches here as `true`: Commander skips the coercion when the optional value
 *  is absent. */
function resolveCooldown(value: unknown, defaultDays: number): number | null {
  if (value === undefined) return null;
  if (value === true) return defaultDays;
  return value as number;
}

export function registerShellCommand(program: Command): void {
  program
    .command("shell")
    .helpGroup("Setup:")
    .summary("Wire your shell; --clis also installs the CLIs")
    .description(
      "Wire copilot-env into your shell: one block in your rc file or PowerShell $PROFILE " +
        `defines \`agent\` and, with \`shell.launchers\` on, ${launcherNames()}. ` +
        "--clis also installs or updates the agent CLIs through their vendors' installers and turns the launchers on.",
    )
    .option(
      "--clis",
      `Also install or update the ${AGENT_CLIS.map((cli) => cli.command).join(", ")} CLIs through ` +
        `their vendors' installers, and turn the ${launcherNames()} launchers on (shell.launchers).`,
    )
    .option(
      "--cooldown [days]",
      `With --clis: codex and copilot releases at least N days old (bare: ${DEFAULT_CLI_COOLDOWN_DAYS}); ` +
        "a positive N puts claude on its stable channel (about a week behind latest); 0 means latest.",
      coerceDays,
    )
    .option(
      "--no-sudo",
      "With --clis: no system package manager; on Windows that skips winget, the Copilot CLI's only installer.",
    )
    .option("--no-prereqs", "With --clis: report which CLIs are installed; install nothing.")
    .option("--all-hosts", "Windows: wire the CurrentUserAllHosts profile.")
    .option("--remove", "Take the block out again (config keys untouched).")
    .option("--dry-run", DRY_RUN_HELP)
    .action((opts: Opts) =>
      runShell({
        remove: Boolean(opts.remove),
        clis: Boolean(opts.clis),
        cooldown: resolveCooldown(opts.cooldown, DEFAULT_CLI_COOLDOWN_DAYS),
        noSudo: opts.sudo === false,
        noPrereqs: opts.prereqs === false,
        allHosts: Boolean(opts.allHosts),
        dryRun: Boolean(opts.dryRun),
      }),
    );
}
