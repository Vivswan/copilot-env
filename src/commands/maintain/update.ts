// `agent update`: the manual update over src/autoupdate (the daily preflight shares the apply).

import type { Command } from "commander";
import { consola } from "consola";
import {
  applyUpdate,
  type ProvenanceDecision,
  previewUpdate,
  recheckVerdict,
  resolveProvenanceDecision,
} from "../../autoupdate/apply.ts";
import { withUpdateLock } from "../../autoupdate/lock.ts";
import { AutoupdateState, effectiveUpdateCooldownDays } from "../../autoupdate/state.ts";
import { resolveTarget } from "../../install/resolve-release.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import { isProtectedRoot } from "../../lib/self/root.ts";
import { packageVersion } from "../../lib/self/version.ts";
import { type ScannableMessage, scannable } from "../../lib/terminal/message.ts";
import { isUpToDate, stripV } from "../../lib/text/semver.ts";
import { CopilotEnvConfig } from "../../store/env_config.ts";
import { assertNonNegativeDays } from "../days.ts";
import { runDryRun } from "../dry_run.ts";
import type { Opts } from "../registration.ts";

// resolveTarget is shared with the autoupdate preflight so the release-pick logic has one home.

interface UpdateArgs {
  /** Report only; exit 0 current, 1 update, 2 unresolved. */
  check?: boolean;

  /** Update a source checkout too (overwrites local files); the manual update only. */
  force?: boolean;

  /** Report the daily self-update's status and exit; exclusive with --check. */
  autoStatus?: boolean;

  /** Commander folds --verify/--no-verify into one (last wins); absent defers to `update.verify-provenance`. */
  verify?: boolean;

  /** Resolve the release, then print what the update would lay down and flip; download nothing. */
  dryRun?: boolean;
}

type UpdateAction =
  | { kind: "check" }
  | { kind: "auto-status" }
  | { kind: "apply"; force: boolean; verify: boolean | undefined; dryRun: boolean };

export function parseUpdateAction(args: UpdateArgs): UpdateAction {
  const reports = [args.check, args.autoStatus].filter(Boolean).length;
  if (reports > 1) throw new Error("--check and --auto-status are mutually exclusive");
  if (args.force && reports > 0) {
    throw new Error(
      "--force only applies to the manual update; it does not combine with --check/--auto-status",
    );
  }
  if (args.verify !== undefined && reports > 0) {
    throw new Error(
      "--verify/--no-verify only apply to the manual update; they do not combine with --check/--auto-status",
    );
  }
  if (args.dryRun && reports > 0) {
    throw new Error(
      "--dry-run previews the manual update; --check and --auto-status already write nothing",
    );
  }
  if (args.autoStatus) return { kind: "auto-status" };
  if (args.check) return { kind: "check" };
  return {
    kind: "apply",
    force: Boolean(args.force),
    verify: args.verify,
    dryRun: Boolean(args.dryRun),
  };
}

async function runUpdate(args: UpdateArgs): Promise<void> {
  const action = parseUpdateAction(args);
  const config = new CopilotEnvConfig();
  const cooldown = config.updateCooldownDays();
  assertNonNegativeDays(cooldown, "update-cooldown");

  switch (action.kind) {
    case "auto-status":
      return runAutoStatus(config);
    case "check":
      return runManualUpdate({ check: true, cooldown, force: false });
    case "apply":
      return runManualUpdate({
        check: false,
        cooldown,
        force: action.force,
        provenance: resolveProvenanceDecision(action.verify, config.verifyProvenanceEnabled()),
        dryRun: action.dryRun,
      });
    default:
      assertNever(action);
  }
}

function runAutoStatus(config: CopilotEnvConfig): void {
  const s = new AutoupdateState().read();
  const cooldown = effectiveUpdateCooldownDays();
  const last = s.lastCheckMs > 0 ? new Date(s.lastCheckMs).toISOString() : "never";
  consola.info(
    `Autoupdate: ${
      config.autoUpdateEnabled() ? "enabled" : "disabled"
    } (the update.auto config key) | cooldown ${cooldown}d | ` +
      `last check ${last} | last result: ${s.lastResult || "(none)"}`,
  );
}

/** The dry run's message: the steps, then the migrations' own preview as the command to run. */
export function updatePreviewMessage(
  current: string,
  tag: string,
  provenance: boolean,
): ScannableMessage {
  return scannable({
    headline: `Would download the ${tag} release for this platform.`,
    evidence: [
      `verify its checksum${provenance ? " and build provenance" : ""}`,
      "let the new binary lay down its runtime files",
      "flip current to it",
      "refresh the launcher shims",
      `run the migrations ${current} -> ${tag}`,
    ],
    lead: "Then:",
    actions: [
      [`agent migrate ${stripV(current)} ${stripV(tag)} --dry-run`, "preview the migrations"],
    ],
  });
}

async function runManualUpdate(
  args:
    | { check: true; cooldown: number | null; force: false }
    | {
        check: false;
        cooldown: number | null;
        force: boolean;
        provenance: ProvenanceDecision;
        dryRun: boolean;
      },
): Promise<void> {
  // `v` prefix to match the upstream tag format.
  const current = `v${packageVersion()}`;
  const target = await resolveTarget(args.cooldown);
  if (!target) {
    consola.warn(
      "Could not resolve a copilot-env release upstream (none eligible, GitHub API refused, or network unreachable).",
    );
    process.exitCode = 2; // distinct from "update available" (1) and "up to date" (0)
    return;
  }

  if (isUpToDate(current, target.tag)) {
    consola.success(`copilot-env is up to date (${current}).`);
    return;
  }

  consola.info(`Update available: ${current} -> ${target.tag}`);
  if (args.check) {
    process.exitCode = 1; // an update is available
    return;
  }

  // A source checkout may hold uncommitted work, so refuse unless --force. The distinction is the
  // RootMode this process was started in, not a file probe.
  if (!args.force && isProtectedRoot()) {
    throw new Error(
      "This is a source checkout and `agent update` writes a versioned install layout " +
        "into the root; update a checkout via git, or re-run with --force.",
    );
  }

  if (args.dryRun) {
    // No lock: the preview takes nothing another update could wait on.
    await runDryRun(() => {
      consola.info(updatePreviewMessage(current, target.tag, args.provenance.kind === "verify"));
      previewUpdate(target);
      return Promise.resolve();
    });
    return;
  }

  consola.start(`Updating copilot-env ${current} -> ${target.tag} ...`);
  // The autoupdate preflight (`agent start` in another shell) takes the same lock; two simultaneous
  // applies would corrupt the tree.
  await withUpdateLock(Date.now(), async (outcome) => {
    if (!outcome.held) {
      consola.warn(
        "Could not take the update lock (another update in progress?); skipping this run.",
      );
      process.exitCode = 1;
      return;
    }
    // A concurrent preflight may have applied a newer release between the resolve above and the
    // lock, and releases only move forward, so the target is re-resolved under the lock before
    // anything is applied.
    const currentNow = `v${packageVersion()}`;
    const verdict = recheckVerdict(currentNow, await resolveTarget(args.cooldown));
    if (verdict.kind === "unproven") {
      consola.warn("Could not re-check the latest release under the update lock; not updating.");
      process.exitCode = 2; // same code the pre-lock resolve failure reports
      return;
    }
    if (verdict.kind === "up-to-date") {
      consola.success(`copilot-env is already up to date (${currentNow}).`);
      return;
    }
    await applyUpdate(currentNow, verdict.target, { provenance: args.provenance });
  });
}

export function registerUpdateCommand(program: Command): void {
  program
    .command("update")
    .helpGroup("Maintenance:")
    .summary("Update copilot-env to the latest release")
    .description(
      "Update copilot-env to the latest release: download it, verify its provenance unless " +
        "opted out, swap it in, and run the migrations due.",
    )
    .option("--check", "Report only; exit 0 current, 1 update, 2 unresolved.")
    .option("--force", "Update a source checkout too (overwrites local files).")
    .option("--auto-status", "Report the daily self-update's status and exit.")
    .option("--verify", "Verify Sigstore provenance (the default).")
    .option("--no-verify", "Skip provenance verification; SHA256 is still checked.")
    .option("--dry-run", "Resolve the release; download nothing.")
    .action((opts: Opts) =>
      runUpdate({
        check: Boolean(opts.check),
        force: Boolean(opts.force),
        autoStatus: Boolean(opts.autoStatus),
        verify: opts.verify as boolean | undefined,
        dryRun: Boolean(opts.dryRun),
      }),
    );
}
