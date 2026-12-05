// `agent profile [<name>] check [--<agent>]`: the recorded mode on the launcher exit-code contract,
// or one agent's own file.
import type { Command } from "commander";
import type { HarnessId } from "../../harness/harness.ts";
import { runAgentConfig } from "../../harness/landing.ts";
import { providerModeExitCode } from "../../harness/provider_mode.ts";
import { harnessFor } from "../../harness/registry.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import { printKeyValue, printWrapped, scannable } from "../../lib/terminal/message.ts";
import { CopilotEnvState, partialSlotGap } from "../../store/env_state.ts";
import { type Profile, profileLabel } from "../../store/profile.ts";
import { HELP_GROUPS, type Opts } from "../registration.ts";
import { agentFlag, type ProfileVerbContext, withAgentOptions } from "./profile.ts";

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

/** `agent profile [<name>] check [--<agent>]`: the recorded mode on the launcher exit-code
 *  contract, or one agent's own file (a named profile's read as the launcher reads it; the
 *  default's through its writer's check, tailed by the harness's own report). */
export async function checkProfile(profile: Profile, agent: HarnessId | null): Promise<void> {
  if (agent === null) {
    checkSlot(profile);
    return;
  }
  const harness = harnessFor(agent);
  if (profile !== null) {
    harness.checkNamed(profile);
    return;
  }
  // The exit code stays the provider-mode contract; the tail only prints.
  await runAgentConfig(harness.adapter, { kind: "check" });
  harness.afterDefaultCheck?.();
}

export function registerCheckVerb({ minted, verb, refuseStrayWords }: ProfileVerbContext): void {
  withAgentOptions(
    verb(
      HELP_GROUPS.wire,
      "check",
      "Report its recorded mode by exit code",
      "Report this profile's recorded mode by exit code: 0 Direct, 2 proxy, 1 none or partial.",
    ),
    "check",
  ).action((opts: Opts, cmd: Command) => {
    refuseStrayWords(cmd, "check");
    const agent = agentFlag(opts);
    return checkProfile(minted(), agent);
  });
}
