// `null` IS the default profile, so every API takes `Profile` and treats both through one code path.
//   a named profile without its own credential  -> ask; it NEVER falls back to the default's
//   everything imports this module              -> it imports nothing, and must stay that way

/** Only `parseProfileName` mints one, so holding the type IS the proof of validation and the
 *  path/store/config sinks accept it without re-checking. */
export type ProfileName = string & {
  readonly __brand: "ProfileName";
};

export type Profile = ProfileName | null;

/** A name is also a store key and a `profiles/<name>` directory (paths.ts), so the grammar stays this narrow. */
const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** The verbs of `agent profile [<name>] <verb>`; every one fits the name grammar, so every one is a reserved name. */
export const PROFILE_VERBS = [
  "add",
  "del",
  "show",
  "auth",
  "set",
  "unset",
  "get",
  "identity",
  "sync",
  "check",
  "launch",
  "env",
  "proxy-token",
  "mcp",
  "start",
  "stop",
  "health",
  "models",
  "credits",
  "settings",
] as const;

/** `list`: `agent list` and bare `agent profile` both list, so a profile of that name would be ambiguous. */
const RESERVED_PROFILE_WORDS = ["help", "list", ...PROFILE_VERBS] as const;

export type ProfileVerb = (typeof PROFILE_VERBS)[number];

/** The words `agent profile <word>` routes as something other than a name: the verbs and
 *  Commander's `help`; the routing goes one way, never by what profiles exist. Reserved at CREATION
 *  (CopilotEnvState.commitProfile and the `add` verb's boundary), not at the mint: a profile named
 *  before its word became a verb stays readable until the 4.0.9 migration renames it. */
export function isReservedProfileWord(name: string): boolean {
  return (RESERVED_PROFILE_WORDS as readonly string[]).includes(name);
}

/** The default's slot key (env_state.ts), home directory (paths.ts), and label; a named profile cannot take it. */
export const DEFAULT_PROFILE_NAME = "default";

// Mode-flag words, `stop --all`, and the two keys valibot's v.record drops; profileNameRejection has the why.
const RESERVED_PROFILE_NAMES = [
  DEFAULT_PROFILE_NAME,
  "direct",
  "proxy",
  "all",
  "prototype",
  "constructor",
] as const;

/** Windows cannot create a directory so named, so no platform may; every filename-from-string sink reuses it. */
export const WINDOWS_DEVICE_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

/**
 * Every rejection and its reason; the device names are refused on every platform because
 * cross-platform is non-negotiable.
 *   the default's name       -> it is the implicit unnamed profile: give no name instead
 *   direct, proxy, all       -> the mode-flag and `stop --all` vocabulary
 *   prototype, constructor   -> keys valibot's v.record drops as a prototype-pollution guard, so a
 *                               slot under either would vanish on the next store read (env_state.ts
 *                               and env_config.ts both read `profiles` through v.record)
 *   a Windows device name    -> CreateFile treats it specially even with an extension, so no
 *                               `profiles/<name>` directory could exist there; Desktop entry ids
 *                               run the same check
 */
function profileNameRejection(name: string): string | null {
  if ((RESERVED_PROFILE_NAMES as readonly string[]).includes(name)) {
    return `profile name '${name}' is reserved${
      name === DEFAULT_PROFILE_NAME ? " (give no name for the default profile)" : ""
    }`;
  }
  if (WINDOWS_DEVICE_NAME_RE.test(name)) {
    return `profile name '${name}' is a Windows reserved device name and cannot be a directory there`;
  }
  if (!PROFILE_NAME_RE.test(name)) {
    return `invalid profile name '${name}' (want 1-32 chars of [a-z0-9-], starting with a letter or digit)`;
  }
  return null;
}

export function isValidProfileName(name: string): boolean {
  return profileNameRejection(name) === null;
}

/** THE smart constructor: the cast below is the brand's single minting point. */
export function parseProfileName(name: string): ProfileName {
  const rejection = profileNameRejection(name);
  if (rejection !== null) throw new Error(rejection);
  return name as ProfileName;
}

/** The one place the undefined-means-default rule is spelled; a supplied empty string is still parsed and rejected. */
export function parseProfileFlag(raw: string | undefined): Profile {
  return raw === undefined ? null : parseProfileName(raw);
}

export function profileLabel(profile: Profile): string {
  return profile === null ? DEFAULT_PROFILE_NAME : `profile '${profile}'`;
}

/** The store key of `profile`'s slot in both maps (env_state.ts credentials, env_config.ts
 *  settings): its name, or DEFAULT_PROFILE_NAME for the default. */
export function profileKey(profile: Profile): string {
  return profile ?? DEFAULT_PROFILE_NAME;
}

/** The `agent start` command addressed at a profile's own daemon; a bare `agent start` would leave
 *  a named profile's daemon down. */
export function agentStartCommand(profile: Profile): string {
  return profile === null ? "agent start" : `agent profile ${profile} start`;
}

export function agentStopCommand(profile: Profile): string {
  return profile === null ? "agent stop" : `agent profile ${profile} stop`;
}

/** The `agent auth` command addressed at a profile's own credential slot: a named profile never
 *  falls back to the default credential, so its hint names its own slot. */
export function agentAuthCommand(profile: Profile): string {
  return profile === null ? "agent auth" : `agent profile ${profile} auth`;
}

/** A verb on `profile`'s own tree as the hints spell it: `agent profile <verb>` for the default,
 *  `agent profile <name> <verb>` for a named profile. */
export function agentProfileVerbCommand(profile: Profile, verb: ProfileVerb): string {
  return profile === null ? `agent profile ${verb}` : `agent profile ${profile} ${verb}`;
}

/** The landing that records a profile's mode: `agent init` for the default, else its `add`. */
export function agentAddCommand(profile: Profile): string {
  return profile === null ? "agent init" : `agent profile ${profile} add`;
}
