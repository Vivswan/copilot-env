// The settings bundle itself: what `agent settings --export` writes (buildExportBundle) and the
// strict parse an import begins with (parseSettingsBundle). Portable is exactly the settings
// (CopilotEnvConfig) and the credential slots (CopilotEnvState) of the account-wide store
// (state.json); everything else is re-derived on import, never copied.
import { posix, win32 } from "node:path";
import * as v from "valibot";
import type { Message } from "../../lib/terminal/message.ts";
import { isRecord } from "../../lib/text/json.ts";
import {
  CONFIG_REGISTRY,
  type ConfigKeyDef,
  type ConfigValue,
  configKeyDef,
  type GlobalConfigData,
  type GlobalMapKey,
  type ProfileConfigData,
} from "../../store/config_registry.ts";
import { CopilotEnvConfig, type CopilotEnvConfigData } from "../../store/env_config.ts";
import {
  AUTH_PROVIDERS,
  CopilotEnvState,
  GH_LOGIN_RE,
  PROFILE_MODES,
  type ProfileCredentialData,
  type ProfileSlotData,
} from "../../store/env_state.ts";
import {
  DEFAULT_PROFILE_NAME,
  isValidProfileName,
  type Profile,
  profileKey,
} from "../../store/profile.ts";
import type { DirectCapableAgentId } from "../adapter.ts";
import { AGENT_PROVIDER_MODES, type AgentProviderMode } from "../provider_mode.ts";

// Both are external contracts: a bundle one copilot-env wrote is read by another.

/** The format this copilot-env writes and reads; any other version is rejected outright. */
const SETTINGS_BUNDLE_FORMAT_VERSION = 2;

/** Stands in for every token of a default (credential-less) export; import reads it as no token. */
export const REDACTED_TOKEN = "<redacted>";

/** One exported settings bundle (the `agent settings --export` JSON document). `config` is the
 *  global map and every profile's section as stored: unset keys are omitted (defaults never
 *  travel), and a credential-bearing key reads REDACTED_TOKEN unless exported `withCredentials`;
 *  `skippedConfig` holds each value this OS cannot apply as the warning the import prints for
 *  leaving it out. */
export interface SettingsBundle {
  /** Only SETTINGS_BUNDLE_FORMAT_VERSION parses; any other version is rejected outright. */
  formatVersion: typeof SETTINGS_BUNDLE_FORMAT_VERSION;

  /** The store as stored: unset keys omitted, credential-bearing values redacted by default. */
  config: CopilotEnvConfigData;

  /** The default credential slot (token redacted unless `withCredentials`). */
  credential: ProfileCredentialData;

  /** Every named profile's store slot (tokens redacted the same way). */
  profiles: Record<string, ProfileSlotData>;

  /** Both agents' DEFAULT wiring at export time; import re-derives it. */
  modes: Record<DirectCapableAgentId, AgentProviderMode>;

  /** parseSettingsBundle's alone, never serialized: the `config` values this OS cannot apply. */
  skippedConfig?: readonly Message[];
}

/** Preferences whose VALUE may carry a credential, such as a price-list URL's query. */
export const CREDENTIAL_BEARING_PREFS = [
  "cost.pricing-url",
  "cost.github-pricing-url",
] as const satisfies readonly GlobalMapKey[];

/** A credential-bearing preference is exported as REDACTED_TOKEN by default and, on import, treated
 *  like a redacted token (the local value stays). Absence still means unset, as for every other
 *  preference. */
export function isRedactedPref(config: CopilotEnvConfigData, key: GlobalMapKey): boolean {
  return CREDENTIAL_BEARING_PREFS.some((k) => k === key) && config.global[key] === REDACTED_TOKEN;
}

/** The keys with a value: a lenient read leaves absent keys undefined, and undefined is "unset". */
function setKeys(section: Record<string, unknown>): string[] {
  return Object.keys(section).filter((key) => section[key] !== undefined);
}

function storedPrefs(withCredentials: boolean): CopilotEnvConfigData {
  const data = new CopilotEnvConfig().read();
  const global: GlobalConfigData = { ...data.global };
  if (!withCredentials) {
    for (const key of CREDENTIAL_BEARING_PREFS) {
      if (global[key] !== undefined) global[key] = REDACTED_TOKEN;
    }
  }
  return { global, profiles: data.profiles };
}

/** Redaction is the default so a casually shared bundle never leaks a credential. */
export function buildExportBundle(options: { withCredentials?: boolean } = {}): SettingsBundle {
  const withCredentials = options.withCredentials ?? false;
  const store = new CopilotEnvState();
  const state = store.read();
  const defaultMode: AgentProviderMode = store.readProfileSlot(null).mode ?? "none";
  const redact = (token: string | null): string | null =>
    token !== null && !withCredentials ? REDACTED_TOKEN : token;
  const profiles: Record<string, ProfileSlotData> = {};
  for (const [name, slot] of Object.entries(state.profiles)) {
    // Same trust boundary as CopilotEnvState.profileNames: a hand-edited key
    // that is not a valid profile name never travels.
    if (!isValidProfileName(name)) continue;
    profiles[name] = { ...slot, githubToken: redact(slot.githubToken) };
  }
  return {
    formatVersion: SETTINGS_BUNDLE_FORMAT_VERSION,
    config: storedPrefs(withCredentials),
    credential: {
      githubToken: redact(state.githubToken),
      authProvider: state.authProvider,
      ghUser: state.ghUser,
    },
    profiles,
    // The default slot's recorded mode, the truth for both agents (the agent files are outputs);
    // an unrecorded mode exports as "none", which imports as "leave alone".
    modes: { codex: defaultMode, claude: defaultMode },
  };
}

export function serializeSettingsBundle(bundle: SettingsBundle): string {
  return `${JSON.stringify(bundle, null, 2)}\n`;
}

/** Deliberately silent about `modes`: wiring is derived state, so it matters to the import
 *  confirmation (checked separately) but not to a backup (nothing to roll back). */
export function bundleIsEmpty(bundle: SettingsBundle): boolean {
  return (
    setKeys(bundle.config.global).length === 0 &&
    Object.values(bundle.config.profiles).every((section) => setKeys(section).length === 0) &&
    bundle.credential.githubToken === null &&
    bundle.credential.authProvider === null &&
    Object.keys(bundle.profiles).length === 0
  );
}

// --- bundle parsing -------------------------------------------------------------
//
// A bundle is UNTRUSTED input (hand-carried, possibly edited), so this is a strict parse
// boundary: unknown keys and malformed values are rejections, never dropped or coerced the way
// the stores' lenient read schemas would, because a full-replace import would then quietly
// reset a preference or wipe a credential. Error messages carry only text this parser owns
// (section paths, expected shapes, validated profile names); no bundle value or unknown KEY is
// echoed, since either could be a pasted token: every node below names its own wording
// (valibot's defaults echo the received value) and bundleError prefixes the dotted path.
// The default profile's section admits the profile-only keys alone (DEFAULT_SECTION_DEFS): its
// proxy knobs are the global map, what `--set` writes without `--profile`, so an override there
// could be removed by no command.

/** The wording every object-shaped section rejects a non-object with, the top level included. */
const JSON_OBJECT = "must be a JSON object";

/** The wording NULLABLE_STRING and the ghUser pin share for a blank or non-string value. */
const NON_EMPTY_OR_NULL = "must be a non-empty string or null";

/** valibot takes any object, an array included, where a bundle section is a JSON object. */
const jsonObject = v.custom<Record<string, unknown>>(isRecord, JSON_OBJECT);

/** Absent reads as null (unambiguously "none"); present must be null or a non-blank string. */
const NULLABLE_STRING = v.nullish(
  v.pipe(v.string(NON_EMPTY_OR_NULL), v.trim(), v.minLength(1, NON_EMPTY_OR_NULL)),
  null,
);

function nullableEnum<const TOptions extends v.PicklistOptions>(allowed: TOptions) {
  return v.nullish(v.picklist(allowed, `must be one of ${allowed.join("|")}, or null`), null);
}

const CREDENTIAL_ENTRIES = {
  githubToken: NULLABLE_STRING,
  authProvider: nullableEnum(AUTH_PROVIDERS),
  // Same login-shape gate as the store's write choke point: the pin becomes a
  // `gh auth token --user` argv token, so a shell metacharacter never travels.
  ghUser: v.nullish(
    v.pipe(
      v.string(NON_EMPTY_OR_NULL),
      v.trim(),
      v.minLength(1, NON_EMPTY_OR_NULL),
      v.regex(GH_LOGIN_RE, "must be a GitHub login (1-39 letters, digits, dashes, or underscores)"),
    ),
    null,
  ),
};

/** Three contradictions the store would otherwise carry dead or dangerous:
 *    token, no provider     -> could never resolve (resolution keys off authProvider)
 *    token + gh-cli         -> sits ignored until a --with-credentials export exposes it
 *    ghUser + non-gh-cli    -> a dead account pin */
function withoutContradictions<TSlot extends ProfileCredentialData>(
  slot: v.GenericSchema<unknown, TSlot>,
) {
  return v.pipe(
    slot,
    v.check(
      (s: TSlot) => s.githubToken === null || s.authProvider !== null,
      "carries a token without an authProvider (credentials are provider-driven)",
    ),
    v.check(
      (s: TSlot) => s.githubToken === null || s.authProvider !== "gh-cli",
      "pairs a token with the gh-cli provider (gh-cli stores no token; the local gh login resolves it)",
    ),
    v.check(
      (s: TSlot) => s.ghUser === null || s.authProvider === "gh-cli",
      "pairs a ghUser account pin with a non-gh-cli provider (only gh-cli resolves via a gh account)",
    ),
  );
}

const CREDENTIAL = withoutContradictions(v.pipe(jsonObject, v.strictObject(CREDENTIAL_ENTRIES)));
const PROFILE_SLOT = withoutContradictions(
  v.pipe(jsonObject, v.strictObject({ ...CREDENTIAL_ENTRIES, mode: nullableEnum(PROFILE_MODES) })),
);

/** Every name is judged before the section it names (an invalid one is untrusted input and not
 *  echoed), and before valibot walks the map: its record and rest walks skip `__proto__`,
 *  `prototype`, and `constructor` as a pollution guard, so a section by one of those names would
 *  vanish silently. The stores' own reads skip them the same way, so no profile can carry one. */
function namedSections(isName: (name: string) => boolean, message: string) {
  const skipped = new Set(["__proto__", "prototype", "constructor"]);
  return v.check(
    (map: Record<string, unknown>) =>
      Object.keys(map).every((name) => isName(name) && !skipped.has(name)),
    message,
  );
}

/** The named profiles' map; each name is judged before its slot (namedSections says why). */
const PROFILE_SLOTS = v.pipe(
  jsonObject,
  namedSections(
    isValidProfileName,
    "carries an invalid profile name (want 1-32 chars of [a-z0-9-], non-reserved)",
  ),
  v.record(v.string(), PROFILE_SLOT),
);

/** One wording for both entries and their object: valibot blames a missing entry on the object. */
const MODE_MESSAGE = `must be one of ${AGENT_PROVIDER_MODES.join("|")}`;

/** The default's one mode for both agents: two managed modes are refused before any write. */
const MODES = v.pipe(
  jsonObject,
  v.strictObject(
    {
      codex: v.picklist(AGENT_PROVIDER_MODES, MODE_MESSAGE),
      claude: v.picklist(AGENT_PROVIDER_MODES, MODE_MESSAGE),
    },
    MODE_MESSAGE,
  ),
  v.check(
    ({ codex, claude }) => {
      // The default is a profile: one mode for both agents. Two managed modes cannot land, so a
      // bundle carrying them is refused before any store or file is written (the single-agent
      // writes would refuse the second anyway, after the first landed).
      const managed = [codex, claude].filter((m) => m === "direct" || m === "proxy");
      return managed.length < 2 || managed[0] === managed[1];
    },
    (issue) =>
      `names ${issue.input.codex} for Codex and ${issue.input.claude} for Claude; the default ` +
      "profile is one mode for both agents",
  ),
);

/** The `global` section's keys: every registry key but the profile-only ones. */
const GLOBAL_DEFS = CONFIG_REGISTRY.filter((def) => def.scope !== "profile");

/** A named profile's section keys: every registry key but the global-only ones. */
const PROFILE_DEFS = CONFIG_REGISTRY.filter((def) => def.scope !== "global");

/** The default's section: the profile-only keys; its proxy knobs are the global map (see above). */
const DEFAULT_SECTION_DEFS = CONFIG_REGISTRY.filter((def) => def.scope === "profile");

/** One map of the preference store, each value judged by its registry domain (env_config owns the
 *  shapes, so a new key is admitted here automatically) and refused where the store's own read
 *  would fall back to unset.
 *
 *    the domain's message  -> can echo the value, so the key's describe is the wording
 *    REDACTED_TOKEN        -> admitted on the credential-bearing keys alone (the domain refuses it)
 *    the cast              -> the fromEntries fold erases the per-key types `satisfies` checked */
function strictMap<T>(defs: readonly ConfigKeyDef[]): v.GenericSchema<unknown, T> {
  const entries = defs.map((def): [string, v.GenericSchema<unknown, ConfigValue | undefined>] => {
    const redactable = CREDENTIAL_BEARING_PREFS.some((key) => key === def.key);
    const judged = v.rawTransform(({ dataset, addIssue, NEVER }) => {
      if (redactable && dataset.value === REDACTED_TOKEN) return REDACTED_TOKEN;
      const parsed = v.safeParse(def.schema, dataset.value);
      if (parsed.success) return parsed.output;
      addIssue({ message: `is invalid (expected: ${def.describe})` });
      return NEVER;
    });
    return [def.key, v.optional(v.pipe(v.unknown(), judged))];
  });
  const map = v.pipe(jsonObject, v.strictObject(Object.fromEntries(entries)));
  return map as unknown as v.GenericSchema<unknown, T>;
}

const GLOBAL_MAP = strictMap<GlobalConfigData>(GLOBAL_DEFS);

const PROFILE_SECTIONS = v.pipe(
  jsonObject,
  namedSections(
    (name) => name === DEFAULT_PROFILE_NAME || isValidProfileName(name),
    "carries an invalid profile name (want `default` or 1-32 chars of [a-z0-9-], non-reserved)",
  ),
  v.objectWithRest(
    {
      [DEFAULT_PROFILE_NAME]: v.optional(strictMap<ProfileConfigData>(DEFAULT_SECTION_DEFS)),
    },
    strictMap<ProfileConfigData>(PROFILE_DEFS),
  ),
);

const BUNDLE_SCHEMA = v.pipe(
  jsonObject,
  v.strictObject(
    {
      formatVersion: v.literal(SETTINGS_BUNDLE_FORMAT_VERSION),
      config: v.pipe(
        jsonObject,
        v.strictObject({ global: GLOBAL_MAP, profiles: PROFILE_SECTIONS }, JSON_OBJECT),
      ),
      credential: CREDENTIAL,
      profiles: PROFILE_SLOTS,
      modes: MODES,
    },
    JSON_OBJECT,
  ),
);

/** A bundle travels between OS families, and `codex.home` is the one preference whose value is a
 *  machine path: an absolute path of the OTHER family (a Linux export read on Windows, or the
 *  reverse) is left out with a warning instead of failing the whole import. Anything else the
 *  domain rejects (a relative path, `~`) is still a rejection, and the domain's own verdict comes
 *  first because `//server/share` is absolute on both families. */
function liftForeignCodexHome(raw: unknown): { input: unknown; skipped: Message[] } {
  const kept = { input: raw, skipped: [] };
  if (!isRecord(raw) || !isRecord(raw.config) || !isRecord(raw.config.global)) return kept;
  const { "codex.home": home, ...global } = raw.config.global;
  if (typeof home !== "string" || v.is(GLOBAL_MAP, { "codex.home": home })) return kept;
  const foreign =
    process.platform === "win32"
      ? posix.isAbsolute(home)
      : win32.isAbsolute(home) && win32.parse(home).root.length > 1;
  if (!foreign) return kept;
  return {
    input: { ...raw, config: { ...raw.config, global } },
    skipped: [
      `codex.home "${home}" is not a path on this OS; skipped, set it here with agent config`,
    ],
  };
}

/** The node's wording behind the dotted path, which valibot completes only after the parse. A
 *  strict object reports an unknown entry as `expected: "never"` at the key's own path, and the
 *  parent is named, never the key. */
function bundleError(issue: v.BaseIssue<unknown>): Error {
  const path = issue.path ?? [];
  if (path.length === 0) return new Error("not a settings bundle (expected a JSON object)");
  const dotted = (items: readonly v.IssuePathItem[]) =>
    items.map((item) => String(item.key)).join(".");
  if (dotted(path) === "formatVersion") {
    return new Error(
      "unsupported settings bundle formatVersion - this copilot-env reads " +
        `version ${SETTINGS_BUNDLE_FORMAT_VERSION}`,
    );
  }
  const detail =
    issue.expected === "never"
      ? `unknown key under ${dotted(path.slice(0, -1)) || "the bundle root"}`
      : `${dotted(path)} ${issue.message}`;
  return new Error(`invalid settings bundle: ${detail}`);
}

/** An unknown `formatVersion` is rejected with its own message: the one deliberate
 *  compatibility gate. */
export function parseSettingsBundle(raw: unknown): SettingsBundle {
  const { input, skipped } = liftForeignCodexHome(raw);
  const result = v.safeParse(BUNDLE_SCHEMA, input, { abortEarly: true });
  if (!result.success) throw bundleError(result.issues[0]);
  return { ...result.output, skippedConfig: skipped };
}

// --- one profile's bundle ------------------------------------------------------------------------

/** A shared profile default (scope "profile-default") lives in the global map beside the machine's
 *  own keys; the default profile's bundle carries the former and never the latter. */
function isSharedDefaultKey(key: string): boolean {
  return configKeyDef(key)?.scope === "profile-default";
}

function pickGlobal(global: GlobalConfigData, keep: (key: string) => boolean): GlobalConfigData {
  return Object.fromEntries(
    Object.entries(global).filter(([key]) => keep(key)),
  ) as GlobalConfigData;
}

function pickSection<T>(sections: Record<string, T>, key: string): Record<string, T> {
  return key in sections ? { [key]: sections[key] as T } : {};
}

/** The whole store's bundle narrowed to one profile. */
export function profileBundle(whole: SettingsBundle, profile: Profile): SettingsBundle {
  const section = pickSection(whole.config.profiles, profileKey(profile));
  if (profile === null) {
    return {
      formatVersion: whole.formatVersion,
      config: { global: pickGlobal(whole.config.global, isSharedDefaultKey), profiles: section },
      credential: whole.credential,
      profiles: {},
      modes: whole.modes,
    };
  }
  return {
    formatVersion: whole.formatVersion,
    config: { global: {}, profiles: section },
    credential: { githubToken: null, authProvider: null, ghUser: null },
    profiles: pickSection(whole.profiles, profile),
    modes: { codex: "none", claude: "none" },
  };
}

/** What a bundle carries beyond `profile`'s own parts, each named as the refusal lists it. */
export function strayBundleParts(bundle: SettingsBundle, profile: Profile): string[] {
  const key = profileKey(profile);
  const stray: string[] = [];
  const foreignSections = Object.keys(bundle.config.profiles).filter((k) => k !== key);
  if (foreignSections.length > 0) stray.push(`preferences of ${foreignSections.join(", ")}`);
  const foreignGlobal = Object.keys(bundle.config.global).filter(
    (k) => profile !== null || !isSharedDefaultKey(k),
  );
  if (foreignGlobal.length > 0) stray.push(`machine preferences (${foreignGlobal.join(", ")})`);
  const foreignSlots = Object.keys(bundle.profiles).filter((k) => k !== profile);
  if (foreignSlots.length > 0) stray.push(`the profiles ${foreignSlots.join(", ")}`);
  if (profile !== null) {
    const { githubToken, authProvider, ghUser } = bundle.credential;
    if (githubToken !== null || authProvider !== null || ghUser !== null) {
      stray.push("the default credential");
    }
    if (bundle.modes.codex !== "none" || bundle.modes.claude !== "none") {
      stray.push("the default wiring modes");
    }
  }
  return stray;
}

/** The profile's bundle as a store-shaped document over the CURRENT store, so the one import
 *  (preferences full-replace, credentials preserve-if-absent) changes this profile's parts alone:
 *  every other section and the machine's keys are the store's own values, and no other slot
 *  travels. */
export function widenToStore(bundle: SettingsBundle, profile: Profile): SettingsBundle {
  const current = new CopilotEnvConfig().read();
  const key = profileKey(profile);
  const profiles = { ...current.profiles };
  delete profiles[key];
  Object.assign(profiles, pickSection(bundle.config.profiles, key));
  const global =
    profile === null
      ? { ...pickGlobal(current.global, (k) => !isSharedDefaultKey(k)), ...bundle.config.global }
      : current.global;
  return { ...bundle, config: { global, profiles } };
}
