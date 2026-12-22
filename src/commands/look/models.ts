// `agent models` and `agent profile [<name>] models`: the read of the identity verb under its own
// name, with the read's flags and none of the pin's (src/commands/auth/auth.ts owns both).

import type { Command } from "commander";
import { addListingOptions, listingAction } from "../auth/auth.ts";
import { HELP_GROUPS, type Opts } from "../registration.ts";
import type { ProfileVerbContext } from "../wire/profile.ts";

function addModelsOptions(cmd: Command): Command {
  return addListingOptions(
    cmd,
    (harness) => `The models ${harness.label} can call under its identity.`,
  );
}

export function registerModelsVerb({
  rawProfile,
  verb,
  refuseStrayWords,
}: ProfileVerbContext): void {
  addModelsOptions(
    verb(
      HELP_GROUPS.look,
      "models",
      "List the models its credential can use",
      "List the models GitHub Copilot serves this profile's credential under each client " +
        "identity, each alias (`gpt-latest`, `claude-latest`, a family name such as `opus`) " +
        "beside the model it resolves to: what `agent profile [<name>] identity` shows, " +
        "without its pin flags.",
    ),
  ).action((opts: Opts, cmd: Command) => {
    refuseStrayWords(cmd, "models");
    return listingAction(opts, rawProfile);
  });
}

/** `agent models`: the default's `agent profile models`, as its own command. */
export function registerModelsCommand(program: Command): void {
  addModelsOptions(
    program
      .command("models")
      .helpGroup(HELP_GROUPS.look)
      .summary("List the models the default profile can use")
      .description(
        "List the models GitHub Copilot serves the default profile's credential under each " +
          "client identity, each alias (`gpt-latest`, `claude-latest`, a family name such as " +
          "`opus`) beside the model it resolves to: what `agent identity` shows, without its " +
          "pin flags. Named profile: `agent profile <name> models`.",
      ),
  ).action((opts: Opts) => listingAction(opts, null));
}
