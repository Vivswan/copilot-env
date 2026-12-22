// The preference verbs behind `agent config set|get|unset` and `agent profile [<name>] set|get|unset`:
// one body, told which face called it (config_table.ts renders the listing a keyless `get`
// prints). The key registry is src/store/config_registry.ts.
import type { Command } from "commander";
import { consola } from "consola";
import { harnesses } from "../../harness/registry.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import { colorEnabled, paintFor } from "../../lib/terminal/ansi.ts";
import {
  rethrown,
  ScannableError,
  type ScannableMessage,
  scannable,
} from "../../lib/terminal/message.ts";
import { formatTable, type TableRow } from "../../lib/terminal/table.ts";
import {
  CONFIG_REGISTRY,
  type ConfigKeyDef,
  configDefaultValue,
  configKeyDef,
  daemonReadsAtLaunch,
  profileDefaultConsumer,
  sharedDefaultNames,
} from "../../store/config_registry.ts";
import {
  CopilotEnvConfig,
  configDelCommand,
  configGetCommand,
  configSetCommand,
  formatConfigValue,
  isStoredValueInert,
  resolveSettingIn,
  type SettingSource,
  type SettingTarget,
} from "../../store/env_config.ts";
import {
  assertKnownProfile,
  GLOBAL_STATE_KEYS,
  PROFILE_STATE_KEYS,
} from "../../store/env_state.ts";
import {
  agentStartCommand,
  agentStopCommand,
  type Profile,
  profileLabel,
} from "../../store/profile.ts";
import { setIdentity } from "../auth/auth.ts";
import { runDryRun } from "../dry_run.ts";
import { DRY_RUN_HELP, HELP_GROUPS, type Opts } from "../registration.ts";
import { agentFlag, type ProfileVerbContext, withExclusiveAgentOptions } from "../wire/profile.ts";
import { type ConfigView, configTableOutput, viewProfile } from "./config_table.ts";

/** The config face's view, shared by its bare listing and its three verbs. */
const CONFIG_VIEW: ConfigView = { kind: "config" };

/** A verb's arguments as the CLI parsed them: the key's scope decides the map (settingTarget). */
type ConfigAction =
  | { kind: "set"; key: string; value: string; view: ConfigView; dryRun: boolean }
  | { kind: "unset"; key: string; view: ConfigView; dryRun: boolean }
  | { kind: "get"; key?: string; view: ConfigView };

/** The state keys sharing the store's maps with the settings, each with the commands that write it. */
const STATE_KEY_OWNERS: ReadonlyArray<readonly [readonly string[], string]> = [
  [
    PROFILE_STATE_KEYS,
    "`agent auth`, `agent profile`, and the wiring commands (the profile's slot)",
  ],
  [GLOBAL_STATE_KEYS, "the Codex catalog sync and the Claude model discovery"],
  [
    harnesses().flatMap((harness) => harness.claims.map((claim) => claim.key)),
    "the wiring commands (their claims on the files they wrote)",
  ],
  [["ownership"], "the wiring commands (their claims on the files they wrote)"],
];

/** The verbs write settings only: a state key (spelled bare, or as a path into the file such as
 *  `profiles.default.githubToken`) is refused with its owner, never written or deleted here. The
 *  owner list's spellings are the schemas' own (derived there), so a renamed key cannot leave it
 *  stale. */
function refuseStateKey(key: string): void {
  const leaf = key.split(".").at(-1) ?? key;
  const owner = STATE_KEY_OWNERS.find(([keys]) => keys.includes(leaf))?.[1];
  if (owner === undefined) return;
  throw new ScannableError({
    headline: `'${paintFor(colorEnabled()).cyan(key)}' is state written by ${owner}.`,
    evidence: ["preference verbs: preferences only"],
    lead: "Pick one:",
    actions: [
      ["agent config get", "lists the machine's keys and the shared defaults"],
      ["agent profile [<name>] get", "lists a profile's"],
    ],
  });
}

function unknownKeyError(key: string): Error {
  const keys = CONFIG_REGISTRY.map((d) => d.key).join(", ");
  return new Error(`unknown config key '${key}'. Valid keys: ${keys}`);
}

/** `agent config` holds the machine's keys and the shared defaults; a key that follows the
 *  credential (identity, host, passthrough, static-key) is a profile's own, so its verb is
 *  `agent profile [<name>] set|get|unset`, and a machine-wide key has no per-profile value. The
 *  guard of either face against the other's key, total over the key's scope. */
export function refuseKeyOfOtherFace(key: string, face: ConfigView["kind"]): void {
  const def = configKeyDef(key);
  if (def === undefined) return;
  if (face === "config" && def.scope === "profile") {
    throw new ScannableError({
      headline: `'${paintFor(colorEnabled()).cyan(def.key)}' is a profile preference, not a machine key.`,
      evidence: ["bound to the credential", "a named profile's verb: `agent profile <name> ...`"],
      lead: "Pick one:",
      actions: [
        [configGetCommand(def.key), "read it"],
        [configSetCommand(def.key, "<value>"), "set it"],
        [configDelCommand(def.key), "unset it"],
      ],
    });
  }
  if (face === "profile" && def.scope === "global") {
    throw new Error(
      `'${def.key}' is a global preference (this machine, every profile): \`${configGetCommand(
        def.key,
      )}\`, \`${configSetCommand(def.key, "<value>")}\`, or \`${configDelCommand(def.key)}\``,
    );
  }
}

/** The set verbs take two spellings, `set <key> <value>` and `set <key>=<value>`, and the body
 *  takes one pair. The one-word form splits at the first `=`, so a URL value keeps its query; an
 *  empty value after it (`<key>=`) reaches the key's parser, which decides. `face` is the verb's
 *  own spelling for the refusals (`agent config set`, `agent profile work set`). Neither refusal
 *  echoes an operand: a value may be a credential (static-key, a price-list URL's userinfo). */
function resolveSetPair(
  key: string,
  value: string | undefined,
  face: string,
): { key: string; value: string } {
  const at = key.indexOf("=");
  const forms = `\`${face} <key> <value>\` or \`${face} <key>=<value>\``;
  if (value === undefined) {
    if (at === -1) throw new Error(`missing value: use ${forms}`);
    return { key: key.slice(0, at), value: key.slice(at + 1) };
  }
  if (at !== -1) {
    throw new Error(`the value is given twice (after \`=\` and as a second word): use ${forms}`);
  }
  return { key, value };
}

/** The daemon that reads a projected or launch-time key is the profile's own, so the restart the
 *  hint names is that daemon's. Hints stay shell-neutral (no `&&`) for Windows PowerShell 5.1. */
function proxyRestartHint(profile: Profile): ScannableMessage {
  return scannable({
    headline: "Applies on the next proxy start.",
    lead: "Then:",
    actions: [
      [agentStopCommand(profile), "stop the running daemon"],
      [agentStartCommand(profile), "start it again"],
    ],
  });
}

/** Shared with `agent settings import`, whose bundle may touch every profile's knobs. */
export function proxyRestartHintAll(): ScannableMessage {
  return scannable({
    headline: "Applies on the next proxy start.",
    lead: "Then:",
    actions: [
      ["agent stop --all", "stop every daemon"],
      ["agent start", "start the default's again"],
      ["agent profile <name> start", "start a profile's again"],
    ],
  });
}

/** A global-map write (a global key, or a profile-default key's shared value) reaches every daemon
 *  that reads it at launch; a profile section's write reaches that profile's daemon alone. A key's
 *  own applyHint covers its other surfaces; the restart line is the target's, never the hint's. */
function noteHowItApplies(def: ConfigKeyDef, target: SettingTarget): void {
  if (def.applyHint !== undefined) consola.info(def.applyHint);
  if (!daemonReadsAtLaunch(def)) return;
  consola.info(target.kind === "global" ? proxyRestartHintAll() : proxyRestartHint(target.profile));
}

/** `platform` is the POSIX-only key guard's test seam. Synchronous unless it is a dry run (the
 *  plan print awaits the recording), so a key error still throws at the call. A write handler
 *  returns what to say once it landed; a dry run prints the plan in its place. */
export function runConfig(
  action: ConfigAction,
  platform: NodeJS.Platform = process.platform,
): void | Promise<void> {
  // A named profile must exist: a section for a profile the store never created would be a
  // hidden value with no reader.
  const profile = viewProfile(action.view);
  if (profile !== null) assertKnownProfile(profile);
  const run = (): (() => void) => {
    switch (action.kind) {
      case "set":
        return runSet(action.key, action.value, profile, platform);
      case "unset":
        return runUnset(action.key, profile);
      case "get":
        runGet(action.key, action.view, platform);
        return () => {};
      default:
        return assertNever(action);
    }
  };
  if (action.kind !== "get" && action.dryRun) return runDryRun(() => Promise.resolve(run()));
  run()();
}

/** Where a write landed, appended to the set and unset lines. */
function targetSuffix(target: SettingTarget): string {
  return target.kind === "global" ? "" : ` (${profileLabel(target.profile)})`;
}

function runSet(key: string, raw: string, profile: Profile, platform: NodeJS.Platform): () => void {
  refuseStateKey(key);
  const def = configKeyDef(key);
  if (def === undefined) throw unknownKeyError(key);
  if (def.posixOnly && platform === "win32") {
    throw new Error(
      `'${def.key}' is only supported on Linux and macOS (this is ${platform}); it cannot be set here.`,
    );
  }
  let value: boolean | number | string;
  try {
    value = def.parse(raw);
  } catch (e) {
    throw rethrown(e, (message) => `invalid value for '${def.key}': ${message}`);
  }
  const target = new CopilotEnvConfig().assign(def, value, profile);
  return () => {
    consola.success(`set ${def.key} = ${formatConfigValue(value)}${targetSuffix(target)}`);
    noteHowItApplies(def, target);
  };
}

function runUnset(key: string, profile: Profile): () => void {
  refuseStateKey(key);
  const def = configKeyDef(key);
  if (def === undefined) throw unknownKeyError(key);
  const config = new CopilotEnvConfig();
  const target = config.assign(def, null, profile);
  // What the key resolves to NOW, and from where: a dropped profile override may fall back to the
  // shared default, not the built-in one.
  const now = config.resolve(def.key, {
    profile: target.kind === "global" ? null : target.profile,
  });
  const reads =
    now.value === undefined
      ? "unset"
      : `${formatConfigValue(now.value)} (${originLabel(def, now.source, profile)})`;
  return () => {
    consola.success(`unset ${def.key}${targetSuffix(target)}; now ${reads}`);
    noteHowItApplies(def, target);
  };
}

/** Where a resolved value came from, in the store's terms: the profile's own section, the global
 *  map (the machine's value for a global key, the shared default for a profile-default one), or
 *  the built-in default. The flag/env layer is per invocation and stays at each read site. */
function originLabel(def: ConfigKeyDef, source: SettingSource, profile: Profile): string {
  switch (source) {
    case "profile":
      return `stored for ${profileLabel(profile)}`;
    case "global":
      return def.scope === "global" ? "stored" : "the shared default";
    case "default":
      return "built-in default";
    case "flag":
      return "this invocation's flag";
    default:
      return assertNever(source);
  }
}

/** A key's scope as `get <key>` names it; a shared default also names what reads it. */
function scopeLabel(def: ConfigKeyDef): string {
  const { scope } = def;
  switch (scope) {
    case "global":
      return "global (this machine, every profile)";
    case "profile":
      return "profile (follows the credential)";
    case "profile-default": {
      const reader = profileDefaultConsumer(def.key);
      return reader === undefined
        ? "shared default (every profile's)"
        : `shared default, read by ${reader}`;
    }
    default:
      return assertNever(scope);
  }
}

/** A key's long form, under its origin line: what it is, its domain and default, its scope, and
 *  when a change applies. The listing shows the short form; this is where the rest lives. */
function keyDetail(def: ConfigKeyDef, platform: NodeJS.Platform): string[] {
  const fallback = configDefaultValue(def);
  const words = def.values?.join("|");
  const domain = [`type ${def.type}`];
  if (words !== undefined && words !== def.type) domain.push(`values ${words}`);
  domain.push(
    `built-in default ${fallback === undefined ? "unset" : formatConfigValue(fallback)}`,
    `scope ${scopeLabel(def)}`,
  );

  // A POSIX-only key never applies on Windows, whatever is stored: `set` refuses it there.
  if (def.posixOnly && platform === "win32") {
    return [def.describe, domain.join("  "), "Not supported on Windows: a stored value is inert."];
  }

  const applies: string[] = [];
  if (def.applyHint !== undefined) applies.push(def.applyHint);
  if (daemonReadsAtLaunch(def)) applies.push("Applies on the next proxy start.");
  if (applies.length === 0) applies.push("Applies now.");

  return [def.describe, domain.join("  "), ...applies];
}

function runGet(get: string | undefined, view: ConfigView, platform: NodeJS.Platform): void {
  const data = new CopilotEnvConfig().read();
  const profile = viewProfile(view);

  if (typeof get === "string") {
    // Just the value on stdout, for scripts (a blank line when unset); the origin and the long
    // form on stderr. A stored value inert on this platform answers with the built-in default,
    // which is what every read site sees.
    const def = configKeyDef(get);
    if (def === undefined) throw unknownKeyError(get);
    const resolved = resolveSettingIn(data, def.key, { profile });
    const inert = isStoredValueInert(def, resolved, platform);
    const value = inert ? configDefaultValue(def) : resolved.value;
    process.stdout.write(value === undefined ? "\n" : `${formatConfigValue(value)}\n`);
    const origin = inert
      ? `${originLabel(def, "default", profile)} (the stored value is inert on this platform)`
      : originLabel(def, resolved.source, profile);
    const paint = paintFor(colorEnabled());
    const lines = [`${def.key}: ${origin}`, ...keyDetail(def, platform).map((line) => `  ${line}`)];
    process.stderr.write(`${lines.map((line) => paint.dim(line)).join("\n")}\n`);
    return;
  }

  // Straight to stdout, not consola: consola reformats the backticks in the descriptions, and this
  // must match `agent config --help` byte for byte.
  process.stdout.write(`${configTableOutput(platform, view)}\n`);
}

// --- the profile verbs ---------------------------------------------------------------------------

export function registerSetVerb({
  rawProfile,
  minted,
  verb,
  refuseStrayWords,
}: ProfileVerbContext): void {
  const command = verb(
    HELP_GROUPS.settings,
    "set",
    "Set one of its preferences",
    "Set one of this profile's preferences: a profile key, or a named profile's override of a " +
      "shared default (`agent config --help` names them). With no name a shared default is set, " +
      "as `agent config set` does. `identity` takes a --<harness> flag: that harness's own.",
  )
    .argument("<key>", "A key of `agent profile get`, or `<key>=<value>`.")
    .argument("[value]", "The value; omit it with `<key>=<value>`.")
    .option("--dry-run", DRY_RUN_HELP);
  withExclusiveAgentOptions(
    command,
    (harness) => `\`identity\` alone: ${harness.label}'s own identity, apart from the profile's.`,
  ).action((rawKey: string, rawValue: string | undefined, opts: Opts, cmd: Command) => {
    refuseStrayWords(cmd, "set");
    const { key, value } = resolveSetPair(
      rawKey,
      rawValue,
      `agent profile${rawProfile === null ? "" : ` ${rawProfile}`} set`,
    );
    refuseKeyOfOtherFace(key, "profile");
    const harness = agentFlag(opts);
    if (configKeyDef(key)?.key === "identity") {
      return setIdentity(rawProfile, value, Boolean(opts.dryRun), harness);
    }
    // The flags are the identity pin's: every other key is one value for the whole profile.
    if (harness !== null) throw new Error(`--${harness} applies to \`identity\` alone`);
    const view: ConfigView = { kind: "profile", profile: minted() };
    return runConfig({ kind: "set", key, value, view, dryRun: Boolean(opts.dryRun) });
  });
}

export function registerUnsetVerb({
  rawProfile,
  minted,
  verb,
  refuseStrayWords,
}: ProfileVerbContext): void {
  verb(
    HELP_GROUPS.settings,
    "unset",
    "Drop one of its preferences",
    "Drop one of this profile's preferences, back to the shared or built-in default. " +
      "With no name a shared default is dropped.",
  )
    .argument("<key>", "A key of `agent profile get`.")
    .option("--dry-run", DRY_RUN_HELP)
    .action((key: string, opts: Opts, cmd: Command) => {
      refuseStrayWords(cmd, "unset");
      refuseKeyOfOtherFace(key, "profile");
      // The pin's one owner: an unset is `set identity auto` (every harness, re-rendered).
      if (configKeyDef(key)?.key === "identity") {
        return setIdentity(rawProfile, "auto", Boolean(opts.dryRun), null);
      }
      const view: ConfigView = { kind: "profile", profile: minted() };
      return runConfig({ kind: "unset", key, view, dryRun: Boolean(opts.dryRun) });
    });
}

export function registerGetVerb({ minted, verb, refuseStrayWords }: ProfileVerbContext): void {
  verb(
    HELP_GROUPS.settings,
    "get",
    "Show a preference in effect, and its origin",
    "Show a preference as it resolves: the value on stdout; on stderr its origin, then its " +
      "type, default, scope, and when a change applies. No key: every key of the profile.",
  )
    .argument("[key]", "A key of the profile.")
    .action((key: string | undefined, _opts: Opts, cmd: Command) => {
      refuseStrayWords(cmd, "get");
      if (key !== undefined) refuseKeyOfOtherFace(key, "profile");
      const view: ConfigView = { kind: "profile", profile: minted() };
      return runConfig({ kind: "get", key, view });
    });
}

/** The scoping rules, said once under `agent config --help`: which keys are shared defaults (from
 *  the registry's scopes), which the machine's, which a profile's own, and how a listing row
 *  reads. The prose column wraps to the terminal, as Commander's own help does above it. */
function configRulesHelp(): string {
  const shared = sharedDefaultNames().join(", ");
  const own = CONFIG_REGISTRY.filter((def) => def.scope === "profile")
    .map((def) => def.key)
    .join(", ");
  const rules: TableRow[] = [
    { heading: "Keys:" },
    [
      "Shared defaults",
      `${shared}: every profile's default; agent profile <name> set <key> <value> overrides one for that profile`,
    ],
    ["Global", "every other key here: this machine, every profile"],
    ["Profile keys", `${own}: agent profile [<name>] set|get|unset`],
    { heading: "Rows:" },
    ["* key", "stored; (default <x>) beside the value is what it replaced"],
    ["(shared)", "under a profile: the row follows the stored shared default"],
    ["get <key>", "the value, then its origin, type, default, scope, and when a change applies"],
  ];
  return formatTable(rules, { indent: "", wrap: [false, true], color: false }).join("\n");
}

/** `agent config <verb>`: the machine's preferences and the shared default every profile follows;
 *  `--help` says once which keys are which. A key that follows the credential is a profile's own:
 *  `agent profile [<name>] set|get|unset`, which for a shared default with no name writes the same
 *  store bytes as this command (the default profile never carries its own override). */
export function registerConfigCommand(program: Command): void {
  const config = program
    .command("config")
    .helpGroup(HELP_GROUPS.settings)
    .usage("<verb> [options]")
    .summary("Set, get, or unset this machine's preferences")
    .description(
      "Set, get, or unset this machine's preferences and the shared defaults every profile " +
        "follows; bare `agent config` lists every key. A profile's own keys: " +
        "`agent profile [<name>] set|get|unset`.",
    )
    // A function, not a string baked at startup, so the values are the store's at help-render time.
    .addHelpText(
      "after",
      () => `\n${configRulesHelp()}\n\n${configTableOutput(process.platform, CONFIG_VIEW)}`,
    )
    .action(() => runConfig({ kind: "get", view: CONFIG_VIEW }));
  config
    .command("set")
    .summary("Set a machine key or a shared default")
    .description("Set a machine key, or a shared default every profile follows.")
    .argument("<key>", "A key of `agent config`, or `<key>=<value>`.")
    .argument("[value]", "The value; omit it with `<key>=<value>`.")
    .option("--dry-run", DRY_RUN_HELP)
    .action((rawKey: string, rawValue: string | undefined, opts: Opts) => {
      const { key, value } = resolveSetPair(rawKey, rawValue, "agent config set");
      refuseKeyOfOtherFace(key, "config");
      return runConfig({
        kind: "set",
        key,
        value,
        view: CONFIG_VIEW,
        dryRun: Boolean(opts.dryRun),
      });
    });
  config
    .command("get")
    .summary("Show a key's value and where it comes from")
    .description(
      "Show a key's value (stdout) and, on stderr, its origin, type, default, scope, and when " +
        "a change applies. No key: every key.",
    )
    .argument("[key]", "A key of `agent config`.")
    .action((key: string | undefined) => {
      if (key !== undefined) refuseKeyOfOtherFace(key, "config");
      return runConfig({ kind: "get", key, view: CONFIG_VIEW });
    });
  config
    .command("unset")
    .summary("Drop a key, back to its built-in default")
    .description("Drop a key, back to its built-in default.")
    .argument("<key>", "A key of `agent config`.")
    .option("--dry-run", DRY_RUN_HELP)
    .action((key: string, opts: Opts) => {
      refuseKeyOfOtherFace(key, "config");
      return runConfig({ kind: "unset", key, view: CONFIG_VIEW, dryRun: Boolean(opts.dryRun) });
    });
}
