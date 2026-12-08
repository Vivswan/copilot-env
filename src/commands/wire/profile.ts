// `agent profile [<name>] <verb> ...`: one tree for everything about one profile, each verb
// registered by its own command file (wire/add.ts, auth/auth.ts, run/start.ts, ...) on the
// Profile it targets: no name is the default profile, null. The verbs are reserved words for a NEW
// profile (src/store/profile.ts), so `agent profile <word>` routes by the word alone. This module
// splits the name off, validates the stray words, and hands each verb its context; the verbs write.
import { type Command, Option } from "commander";
import { HARNESS_IDS, type Harness, type HarnessId } from "../../harness/harness.ts";
import { harnesses } from "../../harness/registry.ts";
import {
  isReservedProfileWord,
  PROFILE_VERBS,
  type Profile,
  type ProfileVerb,
  parseProfileName,
} from "../../store/profile.ts";
import { HELP_GROUPS, type HelpGroup, type Opts } from "../registration.ts";
import { listProfiles } from "./list.ts";

// The verbs as the "takes a verb" error lists them.
const VERB_LIST = PROFILE_VERBS.join(" | ");

export interface ProfileInvocation {
  /** The user's arguments with the name taken out, for Commander. */
  args: string[];

  /** The bare word after `profile` when not a verb, left a string: the owning function validates it in its order. */
  profile: string | null;
}

/** Pulls `<name>` out of `profile <name> <verb> ...`. Total: any bare word after `profile` that is
 *  not a verb (or Commander's `help`) is the name; a flag or a verb there means the default. */
export function splitProfileInvocation(args: readonly string[]): ProfileInvocation {
  const [command, word, ...rest] = args;
  if (
    command !== "profile" ||
    word === undefined ||
    word.startsWith("-") ||
    isReservedProfileWord(word)
  ) {
    return { args: [...args], profile: null };
  }
  return { args: ["profile", ...rest], profile: word };
}

export function reservedWordError(word: string): Error {
  return new Error(
    `'${word}' is a reserved word (it is a verb of \`agent profile\`), not a profile name`,
  );
}

/** A verb's stray operand is a name in the wrong place or a verb used as a name; the verbs take
 *  excess arguments only so this can say which. */
function refuseStrayWords(cmd: Command, verb: ProfileVerb, rawProfile: string | null): void {
  const [word] = cmd.args.slice(cmd.registeredArguments.length);
  if (word === undefined) return;
  if (isReservedProfileWord(word)) throw reservedWordError(word);
  if (rawProfile === null) {
    throw new Error(`the profile name goes before the verb: \`agent profile ${word} ${verb} ...\``);
  }
  throw new Error(`\`agent profile ${rawProfile} ${verb}\` takes no '${word}' argument`);
}

/** The harnesses whose `--<id>` flags were given, in registry order; empty with none. */
export function agentFlags(opts: Opts): HarnessId[] {
  return harnesses()
    .filter((harness) => opts[harness.id])
    .map((harness) => harness.id);
}

/** The harness a one-agent verb's `--<id>` flag named, null with none: withExclusiveAgentOptions
 *  has Commander refuse a second, so the first is the only one. */
export function agentFlag(opts: Opts): HarnessId | null {
  return agentFlags(opts)[0] ?? null;
}

/** The agent flags of a verb that takes any number of them: `sync` and `check` in the harness's
 *  own words, `add` wiring that harness alone. */
export function withCombinableAgentOptions(
  command: Command,
  verb: "sync" | "check" | "add",
): Command {
  for (const harness of harnesses()) {
    const help = verb === "add" ? `Wire ${harness.label} alone.` : harness.flags[verb];
    command.option(`--${harness.id}`, help);
  }
  return command;
}

/** The agent flags of a verb that names a single harness (`set identity`, `identity`, `models`),
 *  each in the words `help` gives: Commander refuses a second one, or a flag of the verb's own in
 *  `conflictsWith`, before the verb runs. */
export function withExclusiveAgentOptions(
  command: Command,
  help: (harness: Harness) => string,
  conflictsWith: readonly string[] = [],
): Command {
  for (const harness of harnesses()) {
    // Never its own name: Commander would then refuse the flag alone.
    const others = HARNESS_IDS.filter((id) => id !== harness.id);
    const option = new Option(`--${harness.id}`, help(harness));
    command.addOption(option.conflicts([...conflictsWith, ...others]));
  }
  return command;
}

/** What a verb's registration needs, handed to each command file by src/cli.ts in listing order. */
export interface ProfileVerbContext {
  /** The name as the word position gave it, left a string: each verb validates it in its own order. */
  rawProfile: string | null;

  /** The name minted (parseProfileName), or null for the default profile. */
  minted(): Profile;

  /** A verb on the `profile` tree under `group` (its command file's): `summary` is its one-line row in the listings, `description` its own help. */
  verb(group: HelpGroup, name: ProfileVerb, summary: string, description: string): Command;

  /** A verb's stray operand is a name in the wrong place or a verb used as a name. */
  refuseStrayWords(cmd: Command, verb: ProfileVerb): void;
}

/** The `profile` command and the context its verbs register with. */
export interface ProfileTree {
  command: Command;
  verbs: ProfileVerbContext;
}

/** The name from the word position is passed on as the string the owning function takes, so both
 *  it and the verb validate the name in one order; a verb that owns its own read mints it. The
 *  root `agent --help` (src/cli.ts) lists the verbs under the groups of the files that register them. */
export function registerProfileCommand(program: Command, rawProfile: string | null): ProfileTree {
  const profile = program
    .command("profile")
    .helpGroup(HELP_GROUPS.wire)
    .usage("[<name>] <verb> [options]")
    // The verbs' flags stay theirs: without this the parent would eat an `--direct` after `add`.
    .enablePositionalOptions()
    // A first word that is no verb (a reserved runtime name, a typo) carries the rest into the
    // bare action, whose diagnostic names the word; Commander would otherwise reject the flag
    // after it as unknown first.
    .passThroughOptions()
    // The bare action handler would otherwise suppress `agent profile help <verb>`.
    .helpCommand(true)
    .summary("Manage one profile; its verbs are listed below")
    .description(
      "Manage one profile, `agent profile [<name>] <verb>`: one Copilot credential and one mode, " +
        "wired into every agent. No name is the default profile; bare `agent profile` " +
        "lists them all.",
    )
    .allowExcessArguments()
    .action((_opts: Opts, cmd: Command) => {
      if (rawProfile !== null) {
        throw new Error(`\`agent profile ${rawProfile}\` takes a verb (${VERB_LIST})`);
      }
      // A reserved word that is not a verb (`list`, a runtime command's name) lands here.
      const [word] = cmd.args;
      if (word === "list") {
        throw new Error(
          "'list' is a reserved word; the listing is `agent list` (or bare `agent profile`)",
        );
      }
      if (word !== undefined) throw reservedWordError(word);
      return listProfiles();
    });

  const verbs: ProfileVerbContext = {
    rawProfile,
    minted: () => (rawProfile === null ? null : parseProfileName(rawProfile)),
    // The summary is the one-line row of the verb listings; the description is the verb's own help.
    verb: (group, name, summary, description) =>
      profile
        .command(name)
        .helpGroup(group)
        .summary(summary)
        .description(description)
        .allowExcessArguments(),
    refuseStrayWords: (cmd, verb) => refuseStrayWords(cmd, verb, rawProfile),
  };
  return { command: profile, verbs };
}
