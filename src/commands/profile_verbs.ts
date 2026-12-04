// `agent profile [<name>] <verb> ...`: one tree for everything about one profile, routed onto one
// function per verb in src/commands/profile.ts (add del show sync check list), auth.ts (auth,
// identity), and config.ts (set unset get), each on the Profile it targets: no name is the
// default profile, null. The verbs are reserved words for a NEW profile (src/copilot_api/profile.ts),
// so `agent profile <word>` routes by the word alone. This module validates the flags and asks the
// questions; the bodies write.
import { type Command, Option } from "commander";
import type { ManagedAgentId } from "../agents/configure.ts";
import { parseModeFlags } from "../agents/provider_mode.ts";
import { configKeyDef } from "../copilot_api/config_registry.ts";
import { configDelCommand, configGetCommand, configSetCommand } from "../copilot_api/env_config.ts";
import {
  AUTH_PROVIDERS,
  type AuthProvider,
  assertKnownProfile,
  CopilotEnvState,
} from "../copilot_api/env_state.ts";
import { ghTokenEnvVarsLabel } from "../copilot_api/gh_cli.ts";
import {
  isReservedProfileWord,
  PROFILE_VERBS,
  type Profile,
  type ProfileVerb,
  parseProfileName,
} from "../copilot_api/profile.ts";
import { prompt } from "../utils/prompt.ts";
import { runAuth } from "./auth.ts";
import { type ConfigView, resolveSetPair, runConfig } from "./config.ts";
import { runDryRun } from "./dry_run.ts";
import {
  type AddArgs,
  type AddMode,
  addProfile,
  checkProfile,
  delProfile,
  listProfiles,
  modeSwitchQuestion,
  showProfile,
  syncEveryProfile,
  syncProfile,
} from "./profile.ts";
import { registerProfileOps } from "./profile_ops.ts";
import { DRY_RUN_HELP, type Opts, valueList } from "./registration.ts";

/** The `--auto` option line `add` and `init` share. */
const AUTO_HELP = "Probe Direct vs the proxy and record the verdict.";

/** The sign-in step's one credential flag on `add` and `init`, in one wording. */
const GH_USER_HELP =
  "Sign in through this gh account, or auto to follow gh's active account (gh-cli).";

// Keyed exhaustively on AuthProvider: a membership change in env_state.ts fails the compile here, not the help.
const AUTH_PROVIDER_HELP: Record<AuthProvider, string> = {
  copilot: "device flow in the browser",
  "gh-cli": "the machine's gh login",
  "gh-token": "paste a GitHub token (or --set <token>)",
  "gh-env": ghTokenEnvVarsLabel(),
};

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

function reservedWordError(word: string): Error {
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

/** A key of every profile belongs here; a machine-wide key has no per-profile value. */
function refuseGlobalKey(key: string): void {
  const def = configKeyDef(key);
  if (def === undefined || def.scope !== "global") return;
  throw new Error(
    `'${def.key}' is a global preference (this machine, every profile): \`${configGetCommand(
      def.key,
    )}\`, \`${configSetCommand(def.key, "<value>")}\`, or \`${configDelCommand(def.key)}\``,
  );
}

/** `del` always asks, `add` only before a mode change. `--yes` answers it, and `--dry-run`
 *  writes nothing so it asks nothing; a script with neither is refused before anything runs. */
async function confirmOrRefuse(question: string, opts: Opts, what: string): Promise<void> {
  if (opts.yes || opts.dryRun) return;
  if (!process.stdin.isTTY) {
    throw new Error(`not a terminal - pass --yes to ${what} non-interactively`);
  }
  const confirmed = await prompt(question, { type: "confirm", initial: false });
  if (confirmed !== true) throw new Error(`${what} aborted - nothing was changed`);
}

const ONE_MODE = "--direct, --proxy, and --auto are mutually exclusive (a profile has ONE mode)";

/** `unflagged` for no mode flag: parseModeFlags answers `auto` to none. */
function parseAddMode(opts: Opts): AddMode {
  if ([opts.direct, opts.proxy, opts.auto].filter(Boolean).length > 1) throw new Error(ONE_MODE);
  if (opts.auto) return "auto";
  const mode = parseModeFlags(opts, ONE_MODE);
  return mode === "auto" ? "unflagged" : mode;
}

/** `add`'s question, asked here only when an explicit flag moves a recorded mode; a probe's
 *  verdict that differs from the record is asked by the landing, after the probe. */
async function confirmModeChange(opts: Opts, rawProfile: string | null): Promise<void> {
  const mode = parseAddMode(opts);
  if (mode === "auto" || mode === "unflagged") return;
  const profile = rawProfile === null ? null : parseProfileName(rawProfile);
  const recorded = new CopilotEnvState().readProfileSlot(profile).mode;
  if (recorded === null || recorded === mode) return;
  await confirmOrRefuse(modeSwitchQuestion(profile, recorded, mode), opts, "switch the mode");
}

/** Commander stores a `--no-<x>` flag as `<x>: false`. */
function addArgs(opts: Opts): AddArgs {
  return {
    mode: parseAddMode(opts),
    dryRun: Boolean(opts.dryRun),
    noAuth: opts.auth === false,
    yes: Boolean(opts.yes),
    ghUser: opts.ghUser as string | undefined,
  };
}

/** The per-agent flags are registered as a conflicting set (agentOptions), so at most one is set. */
function agentFlag(opts: Opts): ManagedAgentId | null {
  if (opts.claude) return "claude";
  if (opts.codex) return "codex";
  if (opts.antigravity) return "antigravity";
  return null;
}

/** One flag per agent on `cmd`, each conflicting with the other two: Commander refuses a pair at
 *  parse time, so agentFlag never sees one. */
function withAgentOptions(cmd: Command, help: Record<ManagedAgentId, string>): Command {
  const flags: Record<ManagedAgentId, string> = {
    claude: "--claude",
    codex: "--codex",
    antigravity: "--antigravity",
  };
  const ids = Object.keys(flags) as ManagedAgentId[];
  for (const id of ids) {
    cmd.addOption(new Option(flags[id], help[id]).conflicts(ids.filter((other) => other !== id)));
  }
  return cmd;
}

/** Every profile verb's help group: `agent profile --help`, and `profile [<name>] <verb>` rows in `agent --help`. */
const PROFILE_VERB_GROUP = "Profile:";

/** What a verb's registration needs: the name as the word position gave it, the mint that
 *  validates it, and the verb factory on the `profile` tree. */
interface ProfileVerbContext {
  rawProfile: string | null;
  minted(): Profile;
  verb(name: ProfileVerb, summary: string, description: string): Command;
}

function registerAddVerb({ rawProfile, minted, verb }: ProfileVerbContext): void {
  verb(
    "add",
    "Create or re-wire the profile, every agent",
    "Create or re-wire this profile: one mode for Codex and Claude, Antigravity on the proxy beside them, plus the sign-in step " +
      "if needed (a mode change asks first). A fresh named profile needs --direct, --proxy, or --auto; " +
      "with no flag a named profile keeps its recorded mode and the default profile probes.",
  )
    .option("--direct", "Wire to GitHub Copilot Direct.")
    .option("--proxy", "Wire to the local proxy (a named profile: its own daemon).")
    .option("--auto", AUTO_HELP)
    .option("--yes", "Switch a recorded mode without asking.")
    .option("--no-auth", "Skip the sign-in; with no credential pass --direct or --proxy.")
    .option("--gh-user <login|auto>", GH_USER_HELP)
    .option("--dry-run", DRY_RUN_HELP)
    .action(async (opts: Opts, cmd: Command) => {
      refuseStrayWords(cmd, "add", rawProfile);
      if (rawProfile !== null && isReservedProfileWord(rawProfile)) {
        throw reservedWordError(rawProfile);
      }
      await confirmModeChange(opts, rawProfile);
      return addProfile(minted(), addArgs(opts));
    });
}

function registerDelVerb({ rawProfile, verb }: ProfileVerbContext): void {
  verb(
    "del",
    "Delete the named profile everywhere",
    "Delete the named profile everywhere: its daemon, credential, every agent's wiring, and " +
      "daemon home. Asks first; the default profile cannot be deleted.",
  )
    .option("--yes", "Delete without asking.")
    .option("--dry-run", DRY_RUN_HELP)
    .action(async (opts: Opts, cmd: Command) => {
      refuseStrayWords(cmd, "del", rawProfile);
      if (rawProfile === null) {
        throw new Error(
          "the default profile cannot be deleted; `agent uninstall` removes everything " +
            "(`agent profile auth --del` clears its credential)",
        );
      }
      await confirmOrRefuse(
        `Delete profile '${rawProfile}' everywhere (its daemon, credential, every agent's ` +
          "wiring, and daemon home)?",
        opts,
        "delete the profile",
      );
      return delProfile(parseProfileName(rawProfile), Boolean(opts.dryRun));
    });
}

function registerShowVerb({ rawProfile, minted, verb }: ProfileVerbContext): void {
  verb(
    "show",
    "Show its mode, provider, and daemon status",
    "Show this profile's mode, provider, and daemon status.",
  ).action((_opts: Opts, cmd: Command) => {
    refuseStrayWords(cmd, "show", rawProfile);
    return showProfile(minted());
  });
}

function registerAuthVerb({ rawProfile, verb }: ProfileVerbContext): void {
  addAuthOptions(
    verb(
      "auth",
      "Sign in, or manage its Copilot credential",
      "Sign this profile in to GitHub Copilot, or manage its credential; every agent use it. " +
        "Default profile: `agent auth`.",
    ),
  ).action((opts: Opts, cmd: Command) => {
    refuseStrayWords(cmd, "auth", rawProfile);
    return runAuth({ ...authArgs(opts), profile: rawProfile ?? undefined });
  });
}

function registerSetVerb({ rawProfile, minted, verb }: ProfileVerbContext): void {
  verb(
    "set",
    "Set one of its preferences",
    "Set one of this profile's preferences: a profile key, or a named profile's override of a " +
      "proxy.* / probe.* key. With no name a proxy.* / probe.* key sets the shared default, as " +
      "`agent config set` does.",
  )
    .argument("<key>", "A key of `agent profile get`, or `<key>=<value>`.")
    .argument("[value]", "The value; omit it with `<key>=<value>`.")
    .option("--dry-run", DRY_RUN_HELP)
    .action((rawKey: string, rawValue: string | undefined, opts: Opts, cmd: Command) => {
      refuseStrayWords(cmd, "set", rawProfile);
      const { key, value } = resolveSetPair(
        rawKey,
        rawValue,
        `agent profile${rawProfile === null ? "" : ` ${rawProfile}`} set`,
      );
      refuseGlobalKey(key);
      if (configKeyDef(key)?.key === "identity") {
        return setIdentity(rawProfile, value, Boolean(opts.dryRun));
      }
      const view: ConfigView = { kind: "profile", profile: minted() };
      return runConfig({ kind: "set", key, value, view, dryRun: Boolean(opts.dryRun) });
    });
}

function registerUnsetVerb({ rawProfile, minted, verb }: ProfileVerbContext): void {
  verb(
    "unset",
    "Drop one of its preferences",
    "Drop one of this profile's preferences, back to the shared or built-in default. " +
      "With no name a proxy.* / probe.* key's shared default is dropped.",
  )
    .argument("<key>", "A key of `agent profile get`.")
    .option("--dry-run", DRY_RUN_HELP)
    .action((key: string, opts: Opts, cmd: Command) => {
      refuseStrayWords(cmd, "unset", rawProfile);
      refuseGlobalKey(key);
      const view: ConfigView = { kind: "profile", profile: minted() };
      return runConfig({ kind: "unset", key, view, dryRun: Boolean(opts.dryRun) });
    });
}

function registerGetVerb({ rawProfile, minted, verb }: ProfileVerbContext): void {
  verb(
    "get",
    "Show a preference in effect, and its origin",
    "Show a preference as it resolves: the value on stdout, its origin on stderr. " +
      "No key: every key of the profile.",
  )
    .argument("[key]", "A key of the profile.")
    .action((key: string | undefined, _opts: Opts, cmd: Command) => {
      refuseStrayWords(cmd, "get", rawProfile);
      if (key !== undefined) refuseGlobalKey(key);
      const view: ConfigView = { kind: "profile", profile: minted() };
      return runConfig({ kind: "get", key, view });
    });
}

function registerIdentityVerb({ rawProfile, verb }: ProfileVerbContext): void {
  addIdentityOptions(
    verb(
      "identity",
      "Show or pin the Copilot client identity",
      "Show the Copilot client identities this profile's credential is accepted under (* marks " +
        "the one in effect). A read, unless a flag pins, prints, or drops the pin.",
    ),
  ).action((opts: Opts, cmd: Command) => {
    refuseStrayWords(cmd, "identity", rawProfile);
    return identityAction(opts, rawProfile);
  });
}

function registerSyncVerb({ rawProfile, minted, verb }: ProfileVerbContext): void {
  withAgentOptions(
    verb(
      "sync",
      "Rewrite the agents' wiring files",
      "Rewrite this profile's Codex, Claude, and Antigravity files from its recorded mode, every agent or one. " +
        "Every profile: `agent sync`.",
    ),
    {
      claude: "Re-render Claude Code alone.",
      codex: "Re-render Codex alone.",
      antigravity: "Re-render Antigravity (agy) alone: its settings key and model list.",
    },
  )
    .option("--dry-run", DRY_RUN_HELP)
    .action((opts: Opts, cmd: Command) => {
      refuseStrayWords(cmd, "sync", rawProfile);
      const profile = minted();
      return syncProfile(profile, agentFlag(opts), Boolean(opts.dryRun));
    });
}

function registerCheckVerb({ rawProfile, minted, verb }: ProfileVerbContext): void {
  withAgentOptions(
    verb(
      "check",
      "Report its recorded mode by exit code",
      "Report this profile's recorded mode by exit code: 0 Direct, 2 proxy, 1 none or partial.",
    ),
    {
      claude: "Claude Code's settings file: 0 Direct, 2 proxy or none, 1 other.",
      codex: "Codex's config: 0 Direct, 2 proxy or none, 1 other.",
      antigravity: "Antigravity's settings file: 2 proxy or none, 1 other.",
    },
  ).action((opts: Opts, cmd: Command) => {
    refuseStrayWords(cmd, "check", rawProfile);
    const agent = agentFlag(opts);
    return checkProfile(minted(), agent);
  });
}

/** The name from the word position is passed on as the string the owning function takes, so both
 *  it and the verb validate the name in one order; a verb that owns its own read mints it. The
 *  root `agent --help` (src/cli.ts) lists the verbs under PROFILE_VERB_GROUP. */
export function registerProfileCommand(program: Command, rawProfile: string | null): Command {
  const profile = program
    .command("profile")
    .helpGroup("Settings:")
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
        "wired into both Codex and Claude. No name is the default profile; bare `agent profile` " +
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

  const ctx: ProfileVerbContext = {
    rawProfile,
    minted: () => (rawProfile === null ? null : parseProfileName(rawProfile)),
    // The summary is the one-line row of the verb listings; the description is the verb's own help.
    verb: (name, summary, description) =>
      profile
        .command(name)
        .helpGroup(PROFILE_VERB_GROUP)
        .summary(summary)
        .description(description)
        .allowExcessArguments(),
  };
  registerAddVerb(ctx);
  registerDelVerb(ctx);
  registerShowVerb(ctx);
  registerAuthVerb(ctx);
  registerSetVerb(ctx);
  registerUnsetVerb(ctx);
  registerGetVerb(ctx);
  registerIdentityVerb(ctx);
  registerSyncVerb(ctx);
  registerCheckVerb(ctx);

  // The runtime verbs (launch env proxy-token mcp start stop health models credits settings) are
  // profile_ops.ts's, routed onto their command functions with this name.
  registerProfileOps({
    rawProfile,
    verb: ctx.verb,
    refuseStrayWords: (cmd, name) => refuseStrayWords(cmd, name, rawProfile),
  });
  return profile;
}

/** listProfiles prints one row per profile. */
export function registerListCommand(program: Command): void {
  program
    .command("list")
    .helpGroup("Settings:")
    .summary("List profiles: mode, provider, daemon status")
    .description(
      "List every profile: mode, provider, daemon status. Bare `agent profile` prints the same.",
    )
    .action(() => listProfiles());
}

export function registerSyncCommand(program: Command): void {
  program
    .command("sync")
    .helpGroup("Settings:")
    .summary("Rewrite every profile's Codex and Claude files")
    .description(
      "Rewrite every profile's Codex and Claude config files from the recorded modes. " +
        "One profile: `agent profile [<name>] sync`.",
    )
    .option("--dry-run", DRY_RUN_HELP)
    .action((opts: Opts) => syncEveryProfile(Boolean(opts.dryRun)));
}

/** `set identity <id|auto>` and its `identity --set` alias: the credential command's pin arm
 *  (`auto` stores without a probe). A named profile must exist, as for every other key; a dry run
 *  plans the store write (the probe is a read and may run) and prints the plan. */
function setIdentity(rawProfile: string | null, value: string, dryRun: boolean): Promise<void> {
  if (rawProfile !== null) assertKnownProfile(parseProfileName(rawProfile));
  const pin = () => runAuth({ identity: value, profile: rawProfile ?? undefined });
  return dryRun ? runDryRun(pin) : pin();
}

// --- the flags the identity verb and `agent identity` share, in one wording ----------------------

function addIdentityOptions(cmd: Command): Command {
  return cmd
    .option("--set <id|auto>", "Pin the identity (probed first); `auto` restores probing.")
    .option("--get", "Print the pin (`auto` when probing).")
    .option("--del", "Drop the pin (back to auto).");
}

function identityAction(opts: Opts, rawProfile: string | null): void | Promise<void> {
  const flags = [opts.set !== undefined, Boolean(opts.get), Boolean(opts.del)].filter(Boolean);
  if (flags.length > 1) throw new Error("--set, --get, and --del are mutually exclusive");
  if (opts.set !== undefined) return setIdentity(rawProfile, String(opts.set), false);
  const view: ConfigView = {
    kind: "profile",
    profile: rawProfile === null ? null : parseProfileName(rawProfile),
  };
  if (opts.get) return runConfig({ kind: "get", key: "identity", view });
  if (opts.del) return runConfig({ kind: "unset", key: "identity", view, dryRun: false });
  return runAuth({ identities: true, profile: rawProfile ?? undefined });
}

/** `agent init`: the default's `agent profile add`, as its own command. */
export function registerInitCommand(program: Command): void {
  program
    .command("init")
    .helpGroup("Setup:")
    .summary("Set up Codex and Claude for the default profile")
    .description(
      "Set up Codex and Claude for the default profile: sign in if needed, probe whether Direct " +
        "or the local proxy works, and wire every agent (a mode change asks first). " +
        "Any profile: `agent profile [<name>] add`.",
    )
    .option(
      "--direct",
      "Wire Codex and Claude to GitHub Copilot Direct (agy rides the proxy); no probe.",
    )
    .option("--proxy", "Wire every agent to the local proxy; no probe.")
    .option("--auto", AUTO_HELP)
    .option("--yes", "Switch a recorded mode without asking.")
    .option("--no-auth", "Skip the sign-in; with no credential pass --direct or --proxy.")
    .option("--gh-user <login|auto>", GH_USER_HELP)
    .option("--dry-run", DRY_RUN_HELP)
    .action(async (opts: Opts) => {
      await confirmModeChange(opts, null);
      return addProfile(null, addArgs(opts));
    });
}

/** The credential flags `agent auth` and `agent profile [<name>] auth` share, in one wording. */
function addAuthOptions(cmd: Command): Command {
  return cmd
    .option(
      "--provider <name>",
      valueList(
        "How to sign in (no flag: you choose interactively):",
        AUTH_PROVIDERS.map((p) => [p, AUTH_PROVIDER_HELP[p]] as const),
      ),
    )
    .option("--set <token>", "Store this token (implies --provider gh-token).")
    .option(
      "--gh-user <login|auto>",
      "Use this gh account, or auto to follow gh's active account (implies --provider gh-cli).",
    )
    .option("--get", "Print the resolved GitHub token.")
    .option("--del", "Clear the stored token.")
    .option("--check", "Exit 0 if a credential resolves, else 1.")
    .option("--dry-run", "Show what would change; no login runs.");
}

/** runAuth's arguments less `profile`, which the profile verb adds. */
function authArgs(opts: Opts): {
  provider?: string;
  set?: string;
  ghUser?: string;
  get: boolean;
  del: boolean;
  check: boolean;
  dryRun: boolean;
} {
  return {
    provider: opts.provider as string | undefined,
    set: opts.set as string | undefined,
    ghUser: opts.ghUser as string | undefined,
    get: Boolean(opts.get),
    del: Boolean(opts.del),
    check: Boolean(opts.check),
    dryRun: Boolean(opts.dryRun),
  };
}

/** `agent auth`: the default's `agent profile auth`, as its own command. */
export function registerAuthCommand(program: Command): void {
  addAuthOptions(
    program
      .command("auth")
      .helpGroup("Settings:")
      .summary("Manage the default profile's Copilot credential")
      .description(
        "Sign the default profile in to GitHub Copilot, or manage its credential; every agent " +
          "use it. Named profile: `agent profile <name> auth`.",
      ),
  ).action((opts: Opts) => runAuth(authArgs(opts)));
}

/** `agent identity`: the default's `agent profile identity`, as its own command. */
export function registerIdentityCommand(program: Command): void {
  addIdentityOptions(
    program
      .command("identity")
      .helpGroup("Settings:")
      .summary("Show or pin the default profile's identity")
      .description(
        "Show the Copilot client identities the default profile's credential is accepted " +
          "under; --set <id|auto> pins one, --get prints the pin, --del drops it. " +
          "Named profile: `agent profile <name> identity`.",
      ),
  ).action((opts: Opts) => identityAction(opts, null));
}
