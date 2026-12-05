// `agent profile <name> del`: a NAMED profile everywhere, asked first; the default is not
// deletable. The deletion itself is src/harness/wiring/named.ts's (uninstall shares it).
import type { Command } from "commander";
import { consola } from "consola";
import { deleteProfileEverywhere } from "../../harness/wiring/named.ts";
import { profileExists } from "../../store/env_state.ts";
import { type ProfileName, parseProfileName, profileLabel } from "../../store/profile.ts";
import { type Narration, runDryRun } from "../dry_run.ts";
import { confirmOrRefuse, DRY_RUN_HELP, HELP_GROUPS, type Opts } from "../registration.ts";
import type { ProfileVerbContext } from "./profile.ts";

/** `agent profile <name> del`: a NAMED profile everywhere; the default is not deletable (the CLI
 *  refuses it before asking). */
export async function delProfile(name: ProfileName, dryRun: boolean): Promise<void> {
  const land = async (): Promise<Narration> => {
    // A foreign same-named settings-<name>.json or a hand-made [model_providers.copilot-env-<name>]
    // is not ours to delete unless the store or home says the profile was real.
    if (!profileExists(name)) {
      consola.info(`${profileLabel(name)} does not exist - nothing to delete.`);
      process.exitCode = 1;
      return () => {};
    }
    await deleteProfileEverywhere(name);
    return () =>
      consola.success(`Deleted ${profileLabel(name)} (credential, wiring, daemon home).`);
  };
  if (dryRun) await runDryRun(land);
  else (await land())();
}

export function registerDelVerb({ rawProfile, verb, refuseStrayWords }: ProfileVerbContext): void {
  verb(
    HELP_GROUPS.wire,
    "del",
    "Delete the named profile everywhere",
    "Delete the named profile everywhere: its daemon, credential, both agents' wiring, and " +
      "daemon home. Asks first; the default profile cannot be deleted.",
  )
    .option("--yes", "Delete without asking.")
    .option("--dry-run", DRY_RUN_HELP)
    .action(async (opts: Opts, cmd: Command) => {
      refuseStrayWords(cmd, "del");
      if (rawProfile === null) {
        throw new Error(
          "the default profile cannot be deleted; `agent uninstall` removes everything " +
            "(`agent profile auth --del` clears its credential)",
        );
      }
      const deleting = await confirmOrRefuse(
        `Delete profile '${rawProfile}' everywhere (its daemon, credential, both agents' ` +
          "wiring, and daemon home)?",
        opts,
        "delete the profile",
      );
      if (!deleting) throw new Error("delete the profile aborted - nothing was changed");
      return delProfile(parseProfileName(rawProfile), Boolean(opts.dryRun));
    });
}
