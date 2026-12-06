// `agent profile [<name>] sync` and `agent sync`: the agent files re-rendered from the recorded
// mode, one agent or every one; a mode is set by `add` alone.
import type { Command } from "commander";
import type { AgentAdapter } from "../../harness/adapter.ts";
import type { HarnessId } from "../../harness/harness.ts";
import { runAgentConfig } from "../../harness/landing.ts";
import { harnessesNamed, harnessLabels } from "../../harness/registry.ts";
import { syncNamedProfiles, wireProfileAgents } from "../../harness/wiring/named.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { caught } from "../../lib/terminal/message.ts";
import { CopilotEnvState, partialSlotGap } from "../../store/env_state.ts";
import { type Profile, type ProfileName, profileLabel } from "../../store/profile.ts";
import { ensureAuthenticated } from "../auth/sign_in.ts";
import { type Narration, runDryRun } from "../dry_run.ts";
import { DRY_RUN_HELP, HELP_GROUPS, type Opts } from "../registration.ts";
import { agentFlag, type ProfileVerbContext, withAgentOptions } from "./profile.ts";

// Narration to stderr, so a verb whose stdout is a payload keeps it clean.
const logger = createStderrLogger();

/** The default's re-render, each agent through its own writer (src/harness/landing.ts): the
 *  recorded mode, never a move. The after-sync hooks run once every write landed (Claude's Desktop
 *  reconcile: the default's entry rode on the write itself, the reconcile covers the named
 *  profiles), so a write that throws stops before any hook. */
async function syncDefault(agent: HarnessId | null): Promise<void> {
  const configure = { kind: "configure", mode: "auto" } as const;
  await ensureAuthenticated();
  const named = harnessesNamed(agent);
  for (const harness of named) await runAgentConfig(harness.adapter, configure);
  for (const harness of named) await harness.afterDefaultSync?.();
}

/** A sync is the explicit refresh: a rendered picker is fetched again (the launcher's re-render
 *  is the quiet reuse); quiet for Claude Desktop, whose discovery is the default's sync's. */
async function syncNamed(name: ProfileName, agents: readonly AgentAdapter[]): Promise<void> {
  const slot = new CopilotEnvState().readProfileSlot(name);
  if (slot.kind === "partial") throw new Error(partialSlotGap(name, slot));
  await wireProfileAgents(name, slot.mode, true, "stored", agents, { refresh: true });
}

/** `agent profile [<name>] sync [--<agent>]`: the agent files from the recorded mode, one agent
 *  or every one; a mode is set by `add` alone. */
async function syncProfile(
  profile: Profile,
  agent: HarnessId | null,
  dryRun: boolean,
): Promise<void> {
  if (profile === null) {
    const land = () => syncDefault(agent);
    if (dryRun) await runDryRun(land);
    else await land();
    return;
  }
  const agents = harnessesNamed(agent).map((harness) => harness.adapter);
  const land = () => syncNamed(profile, agents);
  if (dryRun) {
    await runDryRun(land);
    return;
  }
  await land();
  const only = agent === null ? "" : ` (${agents.map((adapter) => adapter.label).join(", ")} only)`;
  logger.log(`  ✓ Synced ${profileLabel(profile)}${only}.`);
}

/** `agent sync`: every profile's re-render, a refresh like every explicit sync (a rendered picker
 *  is fetched again; reuse is the launcher's alone). The default's is `profile sync`'s (each
 *  agent's own, the Desktop entry discovered); the named loop stays discovery-free, so the default
 *  is not folded into it. One landing for both phases, so a dry
 *  run plans the named files over the default's planned content and prints one plan. The
 *  default's failure is recorded, never a stop: the named sweep still runs, and the exit code says
 *  a profile did not land. */
async function syncEveryProfile(dryRun: boolean): Promise<void> {
  const land = async (): Promise<Narration> => {
    const withDefault = new CopilotEnvState().readProfileSlot(null).kind === "complete";
    let defaultSynced = 0;
    if (withDefault) {
      try {
        await syncDefault(null);
        defaultSynced = 1;
      } catch (e) {
        logger.warn(caught(e, (message) => `could not sync the default profile: ${message}`));
        process.exitCode = 1;
      }
    }
    const named = await syncNamedProfiles((failure) => logger.warn(failure));
    if (named.failed > 0) process.exitCode = 1;
    const synced = named.synced + defaultSynced;
    return () =>
      logger.log(
        `  ✓ Synced ${synced} profile${synced === 1 ? "" : "s"}${
          defaultSynced === 1 ? " (the default included)" : ""
        }.`,
      );
  };
  if (dryRun) await runDryRun(land);
  else (await land())();
}

export function registerSyncVerb({ minted, verb, refuseStrayWords }: ProfileVerbContext): void {
  withAgentOptions(
    verb(
      HELP_GROUPS.wire,
      "sync",
      "Rewrite its agent files",
      "Rewrite this profile's agent files from its recorded mode, every agent or one. " +
        "Every profile: `agent sync`.",
    ),
    "sync",
  )
    .option("--dry-run", DRY_RUN_HELP)
    .action((opts: Opts, cmd: Command) => {
      refuseStrayWords(cmd, "sync");
      const profile = minted();
      return syncProfile(profile, agentFlag(opts), Boolean(opts.dryRun));
    });
}

export function registerSyncCommand(program: Command): void {
  program
    .command("sync")
    .helpGroup(HELP_GROUPS.wire)
    .summary("Rewrite every profile's agent files")
    .description(
      `Rewrite every profile's agent files (${harnessLabels()}) from the recorded modes. ` +
        "One profile: `agent profile [<name>] sync`.",
    )
    .option("--dry-run", DRY_RUN_HELP)
    .action((opts: Opts) => syncEveryProfile(Boolean(opts.dryRun)));
}
