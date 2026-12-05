// `agent uninstall`: everything copilot-env made, in dependency order, asked first.
// Idempotent: a second run finds nothing and exits 0.
import type { Command } from "commander";
import { consola } from "consola";
import { Credential } from "../../copilot/auth/credential.ts";
import type { ProfileRemovalPlan } from "../../harness/adapter.ts";
import {
  type ClaudeDesktopOwnedArtifacts,
  listClaudeDesktopOwnedArtifacts,
  removeAllClaudeDesktopWiring,
} from "../../harness/claude/desktop/entry.ts";
import type {
  Harness,
  HarnessId,
  UninstallNarration,
  UninstallPlan,
} from "../../harness/harness.ts";
import { harnesses, managedAgents } from "../../harness/registry.ts";
import { deleteProfileEverywhere, stopDaemonOrThrow } from "../../harness/wiring/named.ts";
import { looksLikeInstallRoot } from "../../install/manifest.ts";
import * as fs from "../../lib/fs/facade.ts";
import { userHomeDir } from "../../lib/os/home.ts";
import { installStateRoot, isProtectedRoot, type RootMode, rootMode } from "../../lib/self/root.ts";
import { caught, scannable } from "../../lib/terminal/message.ts";
import { quotePosix, quotePowerShell } from "../../lib/text/shell_quote.ts";
import { proxyFloatArtifactPaths, removeProxyFloatArtifacts } from "../../proxy/float/home.ts";
import { ownedShellTargets, removeShellIntegrationFrom } from "../../shell/integration.ts";
import { allProfileNames } from "../../store/env_state.ts";
import { resolveRootHome } from "../../store/paths.ts";
import { type ProfileName, profileLabel } from "../../store/profile.ts";
import { runDryRun } from "../dry_run.ts";
import { confirmOrRefuse, HELP_GROUPS, type Opts } from "../registration.ts";

interface UninstallArgs {
  yes?: boolean;
  dryRun?: boolean;
  force?: boolean;
}

function manualRemoveCommand(dir: string): string {
  return process.platform === "win32"
    ? `Remove-Item -Recurse -Force ${quotePowerShell(dir)}`
    : `rm -rf ${quotePosix(dir)}`;
}

/** Every daemon, each confirmed stopped (stopDaemonOrThrow) so the run aborts instead of
 *  deleting under a possibly-live proxy. */
async function stopAllDaemons(profiles: ProfileName[]): Promise<void> {
  for (const profile of [null, ...profiles]) {
    await stopDaemonOrThrow(
      profile,
      () =>
        `the ${profileLabel(profile)} proxy daemon did not stop; retry, or stop it ` +
        "manually (`agent stop --all`) before uninstalling",
    );
  }
}

/** Resolved once before any step runs: the dry run plans exactly these and the live run removes
 *  exactly these, so neither can name (or take) a path the other did not. */
interface UninstallTargets {
  /** The Claude Desktop entries the ownership ledger says are ours. */
  desktop: ClaudeDesktopOwnedArtifacts;

  /** Named on its own because the float's cache may sit OUTSIDE the root home. */
  floatArtifacts: string[];

  /** The rc files holding our block (ownedShellTargets). */
  shellFiles: string[];

  /** Every named profile with each harness's planned removal of its files; deleted one step each. */
  profiles: { name: ProfileName; removals: { harness: HarnessId; plan: ProfileRemovalPlan }[] }[];
}

/** One harness's resolved uninstall plan (Harness.uninstall) beside its harness. */
interface HarnessUninstallPlan {
  harness: Harness;
  plan: UninstallPlan;
}

interface UninstallContext {
  /** Every named profile (allProfileNames): one deletion step each, and their wiring in every harness. */
  profiles: ProfileName[];

  /** Each harness's own plan, resolved here so plan and removal match. */
  harnessPlans: HarnessUninstallPlan[];

  /** The copilot-api home, removed after everything that reads from it. */
  rootHome: string;

  /** Resolved once, so the plan and the removal name the same paths. */
  targets: UninstallTargets;

  /** The DELETE target: a versioned install's TOP root, not its `current` link. */
  installRoot: RootMode;

  /** A protected root (a source checkout) without `--force`. */
  skipRootDelete: boolean;

  /** Set by the install-root step when its removal could not finish. */
  rootRemains: boolean;
}

/** A dry run prints the plan in a narration's place; a warning is said as it arises, in either
 *  mode. */
type UninstallStep = () => void | UninstallNarration | Promise<void> | Promise<UninstallNarration>;

/** The install root, from a safe cwd; a removal that cannot finish names the finishing command
 *  and fails the run. */
function removeInstallRoot(ctx: UninstallContext): void {
  const installRoot = ctx.installRoot.root;
  if (ctx.skipRootDelete) {
    consola.info(
      `${installRoot} is a source checkout; leaving it in place - delete it yourself, ` +
        "or re-run with --force.",
    );
    return;
  }
  // Already gone: a second run must be a silent no-op, not a refusal.
  if (!fs.exists(installRoot)) return;
  // The root is derived, so confirm it is really ours before deleting it recursively.
  if (!looksLikeInstallRoot(installRoot)) {
    consola.warn(
      scannable({
        headline: "Left in place: the install root does not look like copilot-env's.",
        evidence: [installRoot],
        lead: "Fix:",
        actions: [[manualRemoveCommand(installRoot), "remove it yourself, if it is one"]],
      }),
    );
    ctx.rootRemains = true;
    process.exitCode = 1;
    return;
  }
  // Out of the doomed tree first; a dry run deletes nothing and moves nothing.
  if (!fs.dryRunActive()) {
    try {
      process.chdir(userHomeDir());
    } catch {
      // deletion may still succeed from the current cwd
    }
  }
  try {
    fs.rm(installRoot, { recursive: true, force: true, detail: "the install directory" });
  } catch {
    consola.warn(
      `Could not fully delete ${installRoot} (files may be in use). ` +
        `Finish with: ${manualRemoveCommand(installRoot)}`,
    );
    ctx.rootRemains = true;
    process.exitCode = 1;
  }
}

/** Order matters: daemons first (they hold the credential in memory, and a stuck one aborts before
 *  anything is deleted), all wiring and store work before the copilot-api home they read from, and
 *  the checkout (where this very process runs) dead last. Every removal goes through the facade, so
 *  a dry run names each file and store slot it would take. */
function uninstallSteps(ctx: UninstallContext): UninstallStep[] {
  return [
    // 1. Daemons.
    () => stopAllDaemons(ctx.profiles),
    // 2. Named profiles, one step each, so a deletion that landed is said before the next one can
    // fail. The Desktop entry is left for step 4b, which removes exactly the planned artifacts.
    ...ctx.targets.profiles.map(({ name, removals }) => async () => {
      await deleteProfileEverywhere(
        name,
        removals.map(({ plan }) => plan),
      );
      return () => consola.info(`Deleted ${profileLabel(name)}.`);
    }),
    // 3. Each harness's default wiring, by its own plan (src/harness/<id>/harness.ts): what step 2 could
    // not reach (Codex's other homes, whose config may reference the catalog file step 7 removes)
    // and the default's files, before the home they point at.
    ...ctx.harnessPlans.map(
      ({ plan }) =>
        () =>
          plan.apply(),
    ),
    // 4. Claude Desktop's config library: owned entries only.
    () => {
      try {
        removeAllClaudeDesktopWiring(ctx.targets.desktop);
      } catch (e) {
        consola.warn(
          caught(e, (message) => `could not remove the Claude Desktop entries: ${message}`),
        );
      }
    },
    // 5. The default credential, before the home that stores it: if a later step fails partway,
    // the token is already gone.
    () => {
      new Credential().clear();
    },
    // 6. Shell integration.
    () => removeShellIntegrationFrom(ctx.targets.shellFiles),
    // 7. Stop again, then the copilot-api home. The second sweep closes the auto-start race: an
    // agent session could have relaunched a daemon between step 1 and the wiring removal; with the
    // wiring gone nothing can.
    async () => {
      await stopAllDaemons(ctx.profiles);
      // Named one by one ahead of the home sweep: the plan lists them, so the removal matches it.
      removeProxyFloatArtifacts(ctx.rootHome, ctx.targets.floatArtifacts);
      fs.rm(ctx.rootHome, { recursive: true, force: true, detail: "the copilot-api home" });
    },
    // 8. The install root, last and from a safe cwd. rmSync can fail mid-tree (Windows open
    // handles), so the exact finishing command and a non-zero exit let scripts tell "fully
    // removed" from "left behind".
    () => removeInstallRoot(ctx),
  ];
}

/** Exported so the plan/apply parity is testable: the dry run and the live run must both come from
 *  ONE context. `installRoot` is injected by the tests, so the suite can exercise a real deletion
 *  and never reach the directory the test process runs from. */
export function resolveUninstallContext(
  args: UninstallArgs,
  installRoot: RootMode = rootMode(),
): UninstallContext {
  // A versioned install's compiled root is the `<top>/current` link; the DELETE target is the TOP
  // root (versions/, bin/, and the link itself).
  const deleteRoot: RootMode =
    installRoot.kind === "compiled"
      ? { kind: "compiled", root: installStateRoot(installRoot.root) }
      : installRoot;
  const rootHome = resolveRootHome();
  const profiles = allProfileNames();
  return {
    profiles,
    harnessPlans: harnesses().map((harness) => ({ harness, plan: harness.uninstall(profiles) })),
    rootHome,
    targets: {
      profiles: profiles.map((name) => ({
        name,
        removals: managedAgents().map((adapter) => ({
          harness: adapter.id,
          plan: adapter.planProfileRemoval(name),
        })),
      })),
      desktop: listClaudeDesktopOwnedArtifacts(),
      floatArtifacts: proxyFloatArtifactPaths(rootHome),
      shellFiles: ownedShellTargets(),
    },
    installRoot: deleteRoot,
    skipRootDelete: isProtectedRoot(deleteRoot) && !args.force,
    rootRemains: false,
  };
}

export async function applyUninstall(ctx: UninstallContext): Promise<void> {
  for (const step of uninstallSteps(ctx)) {
    const landed = await step();
    // A dry run's stdout is the plan; what a step says once its removals are real waits for them.
    if (landed !== undefined && !fs.dryRunActive()) landed();
  }
}

export async function runUninstall(
  args: UninstallArgs,
  installRoot: RootMode = rootMode(),
): Promise<void> {
  // Before even enumerating anything.
  const removing = await confirmOrRefuse(
    "Remove copilot-env from this machine (daemons, profiles, agent wiring, " +
      "shell integration, credentials, data)?",
    args,
    "uninstall",
  );
  if (!removing) {
    consola.info("Uninstall aborted - nothing was changed.");
    process.exitCode = 1;
    return;
  }

  const ctx = resolveUninstallContext(args, installRoot);

  if (args.dryRun) {
    // The same steps on the dry run's overlay: every file and store slot they would take is the
    // plan, a daemon stop is its own line, and nothing lands. The install-root guards set the
    // live run's exit code for a root left behind; a preview leaves every root behind.
    const exitCode = process.exitCode;
    try {
      await runDryRun(() => applyUninstall(ctx));
    } finally {
      process.exitCode = exitCode;
    }
    return;
  }

  await applyUninstall(ctx);

  if (ctx.rootRemains) {
    consola.info("Everything else is removed; finish with the command above.");
  } else {
    consola.success("copilot-env is uninstalled. Restart your shell to finish.");
  }
  consola.info(
    scannable({
      headline: "Not removed: these are yours, not copilot-env's.",
      evidence: [
        "the agent CLIs themselves (claude / copilot / codex, installed by their vendors' installers)",
        "the PowerShell execution policy",
        "Codex's sandbox_workspace_write.network_access key",
        "other hosts' ~/.codex/hosts/* dirs on a shared home",
        "the agents' own session history",
      ],
    }),
  );
}

export function registerUninstallCommand(program: Command): void {
  program
    .command("uninstall")
    .helpGroup(HELP_GROUPS.maintain)
    .summary("Remove copilot-env from this machine")
    .description(
      "Remove copilot-env from this machine: daemons, profiles, agent wiring, shell " +
        "integration, data, and the install itself. Asks first; --yes answers.",
    )
    .option("--yes", "Remove without asking.")
    .option("--dry-run", "Show what would be removed and remove nothing.")
    .option("--force", "Also delete a source-checkout install directory.")
    .action((opts: Opts) =>
      runUninstall({
        yes: Boolean(opts.yes),
        dryRun: Boolean(opts.dryRun),
        force: Boolean(opts.force),
      }),
    );
}
