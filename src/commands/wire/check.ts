// `agent profile [<name>] check [--<agent>]`: the recorded mode on the launcher exit-code
// contract, or one agent's own file.
import type { Command } from "commander";
import type { Harness, HarnessId } from "../../harness/harness.ts";
import { runAgentConfig } from "../../harness/landing.ts";
import { providerModeExitCode } from "../../harness/provider_mode.ts";
import { harnessFor } from "../../harness/registry.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import { printKeyValue, printWrapped, scannable } from "../../lib/terminal/message.ts";
import { CopilotEnvState, partialSlotGap } from "../../store/env_state.ts";
import { type Profile, profileLabel } from "../../store/profile.ts";
import { HELP_GROUPS, type Opts } from "../registration.ts";
import { agentFlag, type ProfileVerbContext, withExclusiveAgentOptions } from "./profile.ts";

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
            actions: [["agent init", "wire every managed agent"]],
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
async function checkAgent(harness: Harness, profile: Profile): Promise<void> {
  if (profile === null) {
    await runAgentConfig(harness.adapter, { kind: "check" });
    harness.afterDefaultCheck?.();
    return;
  }
  harness.checkNamed(profile);
}

/** `agent profile [<name>] check [--<agent>]`: the recorded mode on the launcher exit-code
 *  contract, or the one named agent's own file. */
export async function checkProfile(profile: Profile, agent: HarnessId | null): Promise<void> {
  if (agent === null) {
    checkSlot(profile);
    return;
  }
  await checkAgent(harnessFor(agent), profile);
}

export function registerCheckVerb({ minted, verb, refuseStrayWords }: ProfileVerbContext): void {
  withExclusiveAgentOptions(
    verb(
      HELP_GROUPS.wire,
      "check",
      "Report its recorded mode by exit code",
      "Report this profile's recorded mode by exit code: 0 Direct, 2 proxy, 1 none or partial. " +
        "With an agent flag, that agent's own file.",
    ),
    (harness) => harness.flags.check,
  ).action((opts: Opts, cmd: Command) => {
    refuseStrayWords(cmd, "check");
    return checkProfile(minted(), agentFlag(opts));
  });
}
