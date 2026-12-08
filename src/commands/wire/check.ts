// `agent profile [<name>] check [--<agent> ...]`: the recorded mode on the launcher exit-code
// contract, or the named agents' own files.
import type { Command } from "commander";
import type { Harness, HarnessId } from "../../harness/harness.ts";
import { runAgentConfig } from "../../harness/landing.ts";
import { providerModeExitCode } from "../../harness/provider_mode.ts";
import { harnessesNamed } from "../../harness/registry.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import { printKeyValue, printWrapped, scannable } from "../../lib/terminal/message.ts";
import { CopilotEnvState, partialSlotGap } from "../../store/env_state.ts";
import { type Profile, profileLabel } from "../../store/profile.ts";
import { HELP_GROUPS, type Opts } from "../registration.ts";
import { agentFlags, type ProfileVerbContext, withCombinableAgentOptions } from "./profile.ts";

/** The launcher contract, driven by the store slot. A missing or partial profile exits as "other"
 *  (never start a daemon): a partial slot is never launchable. */
function checkSlot(profile: Profile): void {
  const slot = new CopilotEnvState().readProfileSlot(profile);
  switch (slot.kind) {
    case "partial":
      if (profile === null) {
        printKeyValue(profileLabel(profile), slot.mode ?? "none");
        printWrapped(
          scannable({
            headline: "the default profile has no complete wiring yet.",
            lead: "Fix:",
            actions: [["agent init", "wire every agent"]],
          }),
        );
      } else {
        printWrapped(partialSlotGap(profile, slot));
      }
      process.exitCode = providerModeExitCode("other");
      return;
    case "complete":
      printKeyValue(profileLabel(profile), slot.mode);
      process.exitCode = providerModeExitCode(slot.mode);
      return;
    default:
      assertNever(slot);
  }
}

/** One agent's own file: a named profile's read as the launcher reads it; the default's through
 *  its writer's check, tailed by the harness's own report. The exit code is the file's
 *  provider-mode contract, left in process.exitCode by the check itself; the tail only prints. */
async function checkAgent(harness: Harness, profile: Profile): Promise<number> {
  if (profile === null) {
    await runAgentConfig(harness.adapter, { kind: "check" });
    harness.afterDefaultCheck?.();
  } else {
    harness.checkNamed(profile);
  }
  return Number(process.exitCode ?? providerModeExitCode("other"));
}

/** `agent profile [<name>] check [--<agent> ...]`: the recorded mode on the launcher exit-code
 *  contract, or the named agents' own files, each reported in turn. Several files exit with the
 *  code they all agree on; files that disagree are not one wiring and exit as `other`. */
export async function checkProfile(profile: Profile, agents: readonly HarnessId[]): Promise<void> {
  if (agents.length === 0) {
    checkSlot(profile);
    return;
  }
  const codes = new Set<number>();
  for (const harness of harnessesNamed(agents)) codes.add(await checkAgent(harness, profile));
  process.exitCode = codes.size === 1 ? [...codes][0] : providerModeExitCode("other");
}

export function registerCheckVerb({ minted, verb, refuseStrayWords }: ProfileVerbContext): void {
  withCombinableAgentOptions(
    verb(
      HELP_GROUPS.wire,
      "check",
      "Report its recorded mode by exit code",
      "Report this profile's recorded mode by exit code: 0 Direct, 2 proxy, 1 none or partial. " +
        "With agent flags, those agents' own files: the code they agree on, 1 when they differ.",
    ),
    "check",
  ).action((opts: Opts, cmd: Command) => {
    refuseStrayWords(cmd, "check");
    return checkProfile(minted(), agentFlags(opts));
  });
}
