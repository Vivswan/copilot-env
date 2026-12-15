// The state half of the account-wide store (`state.json`, state_store.ts): each
// `profiles.<name>` map's credential slot, the SINGLE source of truth for the Direct credential and
// the proxy's `--github-token`, and the account-wide state under `global` (the Codex catalog refresh
// throttle, src/harness/codex/catalog/file.ts, and the Claude model verdicts). Account-wide, not per-host: the
// credential applies whichever host runs an agent. The settings keys sharing those maps are
// CopilotEnvConfig's; this reader picks its own keys out and preserves the rest.
import * as v from "valibot";
import { isLoopbackHostname } from "../lib/net/loopback.ts";
import { colorEnabled, paintFor } from "../lib/terminal/ansi.ts";
import { ScannableError } from "../lib/terminal/message.ts";
import { isRecord } from "../lib/text/json.ts";
import { CODEX_IDENTITY_NAME, INTEGRATION_ID_RE, SHA256_HEX_SCHEMA } from "./config_registry.ts";
import { CopilotEnvConfig } from "./env_config.ts";
import { ensureDict, type JsonStore } from "./json_store.ts";
import { profileHomeNames } from "./paths.ts";
import {
  DEFAULT_PROFILE_NAME,
  isReservedProfileWord,
  isValidProfileName,
  type Profile,
  type ProfileName,
  parseProfileFlag,
  parseProfileName,
  profileKey,
  profileLabel,
} from "./profile.ts";
import { rootStateStore } from "./state_store.ts";

/** A GitHub login: 1-39 alphanumerics and dashes, plus underscore for EMU accounts ("user_shortcode"). */
export const GH_LOGIN_RE = /^[A-Za-z0-9_-]{1,39}$/;

// Lives with the store that persists it: an import from credential.ts would cycle (Credential wraps this store).
export const AUTH_PROVIDERS = ["copilot", "gh-cli", "gh-token", "gh-env"] as const;

export type AuthProvider = (typeof AUTH_PROVIDERS)[number];
export type TokenProvider = Extract<AuthProvider, "copilot" | "gh-token" | "gh-env">;

function isAuthProvider(provider: string): provider is AuthProvider {
  return (AUTH_PROVIDERS as readonly string[]).includes(provider);
}

/**
 * The shape a writer must hand over: a token without a provider, or a token with gh-cli, is
 * unrepresentable, so no writer re-checks. A null `ghUser` follows gh's active account at every resolve.
 */
export type ProvisionedCredential =
  | { kind: "gh-cli"; ghUser: string | null }
  | { kind: "stored"; provider: TokenProvider; token: string };

/**
 * "none" is fail-closed: a token-backed provider whose token is gone resolves to nothing, and gh is
 * never consulted in its place. Its `provider` keeps the recorded choice so diagnostics can name it.
 */
export type StoredCredential =
  | { kind: "none"; provider: TokenProvider | null }
  | ProvisionedCredential;

/** For consumers that carry only token PRESENCE (health facts never hold the token): the read
 *  boundary's own classification, with a placeholder standing in for the token. */
export function storedCredentialKind(
  provider: string | null,
  hasStoredToken: boolean,
): StoredCredential["kind"] {
  const authProvider = provider !== null && isAuthProvider(provider) ? provider : null;
  return parseStoredCredential(hasStoredToken ? "present" : null, authProvider, null).kind;
}

export function credentialProvider(credential: StoredCredential): AuthProvider | null {
  switch (credential.kind) {
    case "none":
      return credential.provider;
    case "gh-cli":
      return "gh-cli";
    case "stored":
      return credential.provider;
  }
}

function parseStoredCredential(
  githubToken: string | null,
  authProvider: AuthProvider | null,
  ghUser: string | null,
): StoredCredential {
  if (authProvider === null) return { kind: "none", provider: null };
  if (authProvider === "gh-cli") return { kind: "gh-cli", ghUser };
  return githubToken === null
    ? { kind: "none", provider: authProvider }
    : { kind: "stored", provider: authProvider, token: githubToken };
}

/** The one choke point every credential write funnels through. The pin must match GH_LOGIN_RE
 *  because it becomes a `gh auth token --user` argv token: the shape gate keeps shell metacharacters out. */
interface RawCredentialPatch {
  githubToken: string | null;
  authProvider: AuthProvider;
  ghUser: string | null;
}

function rawCredentialPatch(credential: ProvisionedCredential): RawCredentialPatch {
  if (credential.kind === "gh-cli") {
    const ghUser = credential.ghUser?.trim() ?? null;
    if (ghUser !== null && !GH_LOGIN_RE.test(ghUser)) {
      throw new Error(
        "a gh-cli account pin must be a GitHub login (1-39 letters, digits, dashes, or underscores)",
      );
    }
    return { githubToken: null, authProvider: "gh-cli", ghUser };
  }
  const token = credential.token.trim();
  if (token === "") {
    throw new Error(
      `a stored credential requires a non-empty token (provider '${credential.provider}')`,
    );
  }
  return { githubToken: token, authProvider: credential.provider, ghUser: null };
}

/** A null token or pin is REMOVED from the slot, never stored as `null`. */
function writeCredentialFields(raw: Record<string, unknown>, patch: RawCredentialPatch): void {
  if (patch.githubToken === null) delete raw.githubToken;
  else raw.githubToken = patch.githubToken;
  if (patch.ghUser === null) delete raw.ghUser;
  else raw.ghUser = patch.ghUser;
  raw.authProvider = patch.authProvider;
}

// A profile is ONE credential slot plus ONE wiring mode, applied to BOTH agents; the default is a profile
// too, under the reserved `default` key.
//   a named profile  -> never falls back to the default credential; `mode` is the truth its agent artifacts derive from
//   the default      -> `mode` is the one mode both agents share, written by the wiring commands (a single-agent write
//                       that would differ is refused); the slot is the truth and the agent files are its outputs

/** The two modes copilot-env writes; harness/provider_mode.ts widens the list with the readings it does not. */
export const PROFILE_MODES = ["direct", "proxy"] as const;

export type ProfileMode = (typeof PROFILE_MODES)[number];

/** The two creators refuse a word `agent profile` routes as a verb, so it can never become a
 *  profile; a profile named before its word became a verb is read as it is. */
function refuseReservedWord(name: ProfileName): void {
  if (isReservedProfileWord(name)) {
    throw new Error(`profile name '${name}' is reserved (it is a verb of \`agent profile\`)`);
  }
}

export interface ProfileCredentialData {
  /** The slot's own token; a named profile never borrows the default's. */
  githubToken: string | null;

  /** The path that minted the token; resolution keys off it, so a token without one could never resolve. */
  authProvider: AuthProvider | null;

  /** gh-cli only; null = follow gh's active account. */
  ghUser: string | null;
}

/** The raw slot as persisted; also the export bundle's shape. */
export interface ProfileSlotData extends ProfileCredentialData {
  mode: ProfileMode | null;
}

/**
 * "complete" is the atomic unit `agent profile` commits and the only kind the launch/wiring paths act
 * on. "partial" is everything else the store can still carry (an interrupted add, a hand edit, a
 * de-authed half, a never-created name); consumers render its gaps for repair via partialSlotGap.
 */
export type ProfileSlot =
  | { kind: "complete"; credential: ProvisionedCredential; mode: ProfileMode }
  | { kind: "partial"; credential: StoredCredential; mode: ProfileMode | null };

function parseProfileSlot(data: ProfileSlotData): ProfileSlot {
  const credential = parseStoredCredential(data.githubToken, data.authProvider, data.ghUser);
  if (credential.kind !== "none" && data.mode !== null) {
    return { kind: "complete", credential, mode: data.mode };
  }
  return { kind: "partial", credential, mode: data.mode };
}

/** The ONE spelling of a partial slot's repair line, shared by `agent profile` and `agent profile launch`.
 *  The rendered strings are output contracts pinned by test. */
export function partialSlotGap(
  name: ProfileName,
  slot: Extract<ProfileSlot, { kind: "partial" }>,
): string {
  return slot.mode === null
    ? `${profileLabel(name)} does not exist - create it with ` +
        `\`agent profile ${name} add --direct|--proxy\``
    : `${profileLabel(name)} has no credential - repair it with ` +
        `\`agent profile ${name} auth\` or \`agent profile ${name} add\``;
}

/** The READ view, not the disk layout: the default slot's credential is projected to the top level
 *  and `profiles` holds the NAMED slots only. The codexCatalog* fields are src/harness/codex/catalog/file.ts's;
 *  `claudeModelVerdicts` is src/copilot/models/discovery.ts's and is never exported. */
interface CopilotEnvStateData {
  /** The default slot's, projected up from `profiles.default` on read. */
  githubToken: string | null;

  /** The default slot's, projected up on read. */
  authProvider: AuthProvider | null;

  /** The default slot's, projected up on read. */
  ghUser: string | null;

  /** The NAMED slots only; the default's lives under DEFAULT_PROFILE_NAME on disk and is projected up. */
  profiles: Record<string, ProfileSlotData>;

  /** Epoch ms of the last catalog generation ATTEMPT, 0 if never (src/harness/codex/catalog/file.ts). */
  codexCatalogLastAttemptMs: number;

  /** The codex version the last attempt ran against; a different one regenerates at the next refresh. */
  codexCatalogCodexVersion: string | null;

  /** A copilot-env whose patch logic changed regenerates at the next refresh, not after a day. */
  codexCatalogPatchVersion: number;

  /** Catalog hash and codex version last parsed together, so the reference sync re-asks only when either changes. */
  codexCatalogAccepted: { sha256: string; codexVersion: string } | null;

  /** Keyed `<credentialDigest>|<User-Agent family>|<integrationId, or codex for none>|<modelId>`; billed pings, shared by all. */
  claudeModelVerdicts: Record<string, ModelVerdict>;
}

export interface ModelVerdict {
  servable: boolean;
  is1m: boolean;
  atMs: number;
}

// The credential fields are NOT patchable: every credential write goes through the slot transitions,
// so a top-level credential pair can never be written.
type EnvStatePatch = {
  [K in keyof Omit<CopilotEnvStateData, "profiles" | "githubToken" | "authProvider" | "ghUser">]?:
    | CopilotEnvStateData[K]
    | null;
};

// A slot's credential half; every field falls back rather than throws, so a hand-mangled value reads as unset.
const PROFILE_SCHEMA = v.object({
  githubToken: v.fallback(v.nullable(v.pipe(v.string(), v.trim(), v.minLength(1))), null),
  authProvider: v.fallback(v.nullable(v.picklist(AUTH_PROVIDERS)), null),
  // The pin flows into `gh auth token --user` argv, so a hand-mangled value reads as null instead
  // of reaching gh.
  ghUser: v.fallback(v.nullable(v.pipe(v.string(), v.trim(), v.regex(GH_LOGIN_RE))), null),
  mode: v.fallback(v.nullable(v.picklist(PROFILE_MODES)), null),
});

/** An identity NAME as the slot stores it: the header value, or CODEX_IDENTITY_NAME for the set that sends none. */
const IDENTITY_NAME_SCHEMA = v.pipe(v.string(), v.trim(), v.regex(INTEGRATION_ID_RE));

// The probed Direct pair: state beside the credential, never a cache; a hand-mangled half reads as never probed.
const DIRECT_PAIR_SCHEMA = v.object({
  integrationIdentity: v.fallback(v.nullable(IDENTITY_NAME_SCHEMA), null),
  copilotHost: v.fallback(
    v.nullable(
      // The same origin shape the `host` literal takes (an https origin, no path, not loopback):
      // anything else is a hand edit and reads as never probed.
      v.pipe(
        v.string(),
        v.trim(),
        v.check(
          (s) =>
            URL.canParse(s) &&
            new URL(s).protocol === "https:" &&
            new URL(s).origin === s &&
            !isLoopbackHostname(new URL(s).hostname),
        ),
      ),
    ),
    null,
  ),
});

/** What the slot holds of a Direct wiring, half by half: `integrationId` null = the default identity
 *  (no header), a half `undefined` = never probed (the pin or literal was in force at every landing,
 *  so no probe ever answered for it). Overlays render over it and never enter it.
 *
 *  On disk the halves are the identity NAME the last landing baked (CODEX_IDENTITY_NAME for the
 *  default, which sends no header) and the Copilot host origin it was accepted on, written by the
 *  probing callers only and read by every re-render; a hand-mangled value reads as null = never
 *  probed, so the next re-render probes and writes it. */
export interface StoredDirectPair {
  integrationId?: string | null;
  host?: string;
}

/** The `harnessIdentities` map (its JSON key is a contract): `<harness id> -> <integration id>`,
 *  the identity ONE harness bakes instead of the profile's, Direct's alone. Keyed by a plain string
 *  here, since the store imports no harness; src/harness/wiring/direct.ts reads it by HarnessId
 *  and an entry under no harness's id is never read. Absent for a harness = the profile's. */
export type HarnessIdentities = Readonly<Record<string, string>>;

/** The map's JSON key in the profile slot: a contract. */
const HARNESS_IDENTITIES_KEY = "harnessIdentities";

/** A harness id as HARNESS_IDS spells them: one lowercase word. */
const HARNESS_ID_RE = /^[a-z]+$/;

// Entry by entry: a hand-mangled entry drops alone, the valid ones still read.
const HARNESS_IDENTITIES_SCHEMA = v.fallback(
  v.pipe(
    v.record(v.string(), v.unknown()),
    v.transform((raw): HarnessIdentities => {
      const kept: Record<string, string> = {};
      for (const [harness, value] of Object.entries(raw)) {
        const id = v.safeParse(IDENTITY_NAME_SCHEMA, value);
        if (HARNESS_ID_RE.test(harness) && id.success) kept[harness] = id.output;
      }
      return kept;
    }),
  ),
  {},
);

/** A per-harness identity is Direct's (the proxy sends one identity for every client), so the map
 *  goes with the mode at its one owner: every writer of `mode` runs the raw slot through this, and
 *  no reader asks the mode before reading the map. */
function settleHarnessIdentities(raw: Record<string, unknown>, mode: ProfileMode | null): void {
  if (mode === "proxy") delete raw[HARNESS_IDENTITIES_KEY];
}

// Every field FALLS BACK rather than throwing: a hand-mangled value reads as unset.
const STATE_SCHEMA = v.object({
  profiles: v.fallback(v.record(v.string(), v.fallback(PROFILE_SCHEMA, emptyProfile())), {}),
  codexCatalogLastAttemptMs: v.fallback(v.pipe(v.number(), v.finite(), v.minValue(0)), 0),
  codexCatalogCodexVersion: v.fallback(
    v.nullable(v.pipe(v.string(), v.trim(), v.minLength(1))),
    null,
  ),
  codexCatalogPatchVersion: v.fallback(v.pipe(v.number(), v.finite(), v.minValue(0)), 0),
  codexCatalogAccepted: v.fallback(
    v.nullable(
      v.object({
        sha256: SHA256_HEX_SCHEMA,
        codexVersion: v.pipe(v.string(), v.trim(), v.minLength(1)),
      }),
    ),
    null,
  ),
  // Unnamed keys (a hand edit, a newer release's, the settings sharing the map) never surface here
  // and survive every write: update() preserves what it does not name.
  claudeModelVerdicts: v.fallback(
    v.record(
      v.string(),
      v.object({
        servable: v.boolean(),
        is1m: v.boolean(),
        atMs: v.pipe(v.number(), v.finite(), v.minValue(0)),
      }),
    ),
    {},
  ),
});

function emptyProfile(): ProfileSlotData {
  return {
    githubToken: null,
    authProvider: null,
    ghUser: null,
    mode: null,
  };
}

/** As parsed off disk: the reserved slot still inside `profiles`. */
type RawStateData = v.InferOutput<typeof STATE_SCHEMA>;

function tidyEmptySlot(
  d: Record<string, unknown>,
  profiles: Record<string, unknown>,
  key: string,
): void {
  const raw = profiles[key];
  if (isRecord(raw) && Object.keys(raw).length === 0) delete profiles[key];
  if (Object.keys(profiles).length === 0) delete d.profiles;
}

/** Store slots unioned with on-disk daemon homes, so a half-created profile (credential without a
 *  home, or home without a credential) is still seen. */
export function allProfileNames(): ProfileName[] {
  return [...new Set([...new CopilotEnvState().profileNames(), ...profileHomeNames()])].sort();
}

/** Whether a named profile was ever real, by any of its three traces: a store slot, a daemon home,
 *  or a preferences section. A foreign same-named settings-<name>.json or a hand-made provider table
 *  is not ours to delete unless one of them says the profile was ours. */
export function profileExists(name: ProfileName): boolean {
  return (
    new CopilotEnvState().profileSlotStatus(name).exists ||
    profileHomeNames().includes(name) ||
    Object.hasOwn(new CopilotEnvConfig().read().profiles, name)
  );
}

/**
 * A typo'd profile name must error, never resolve against default wiring: `agent profile env`'s stdout is
 * evaled by the shell wrapper, so a wrong-profile answer would be silently applied.
 */
export function assertKnownProfile(name: ProfileName): ProfileSlot {
  const { exists, slot } = new CopilotEnvState().profileSlotStatus(name);
  if (exists || profileHomeNames().includes(name)) return slot;
  throw unknownProfileError(name);
}

/** The `--profile` flag of a read command (models, credits, health): parsed, and a named profile
 *  proven to exist before anything is probed or printed, so a typo never answers from the default
 *  wiring under the wrong name. */
export function knownProfile(raw: string | undefined): Profile {
  const profile = parseProfileFlag(raw);
  if (profile !== null) assertKnownProfile(profile);
  return profile;
}

function unknownProfileError(name: ProfileName, evidence: string[] = []): ScannableError {
  const names = allProfileNames();
  return new ScannableError({
    headline: `no such profile '${paintFor(colorEnabled()).cyan(name)}'.`,
    evidence: [
      ...evidence,
      names.length === 0 ? "no profiles exist" : `known profiles: ${names.join(", ")}`,
    ],
    lead: "Fix:",
    actions: [[`agent profile ${name} add --direct|--proxy`, "create it"]],
  });
}

/** The store's own refusal of a name without a slot: half-created (a daemon home exists) or
 *  unknown. `auth`'s read-back hints print it too, so one owner words both; `evidence` is the
 *  caller's own lines (a --del's "nothing to clear"), printed before the store's. */
export function missingProfileSlotError(
  name: ProfileName,
  evidence: string[] = [],
): ScannableError {
  if (profileHomeNames().includes(name)) {
    return new ScannableError({
      headline: `profile '${paintFor(colorEnabled()).cyan(name)}' has no store slot.`,
      evidence: [...evidence, "half-created: its daemon home exists"],
      lead: "Fix:",
      actions: [[`agent profile ${name} add --direct|--proxy`, "re-create it"]],
    });
  }
  return unknownProfileError(name, evidence);
}

/**
 * Creation belongs to commitProfile alone, so a re-auth of a typo'd name can never leave a
 * credential-only half profile. Fires BEFORE any acquisition so a bad name never costs a device flow;
 * setCredential's in-update check is the enforcing backstop.
 */
export function assertProfileSlot(name: ProfileName): ProfileSlot {
  const { exists, slot } = new CopilotEnvState().profileSlotStatus(name);
  if (!exists) throw missingProfileSlotError(name);
  return slot;
}

/** A `profiles.<name>` map's state keys, derived from the schemas: what `agent config` refuses to set by name. */
export const PROFILE_STATE_KEYS: readonly string[] = [
  ...Object.keys(PROFILE_SCHEMA.entries),
  ...Object.keys(DIRECT_PAIR_SCHEMA.entries),
  HARNESS_IDENTITIES_KEY,
];

/** The `global` map's state keys, derived the same way; src/commands/settings/config.ts refuses them too. */
export const GLOBAL_STATE_KEYS: readonly string[] = Object.keys(STATE_SCHEMA.entries).filter(
  (key) => key !== "profiles",
);

export class CopilotEnvState {
  private readonly store: JsonStore;

  /** `path` = another `state.json` (the migration test's fixture). */
  constructor(path?: string) {
    this.store = rootStateStore(path);
  }

  read(): CopilotEnvStateData {
    const data = this.rawRead();
    const { [DEFAULT_PROFILE_NAME]: slot = emptyProfile(), ...profiles } = data.profiles;
    return {
      ...data,
      githubToken: slot.githubToken,
      authProvider: slot.authProvider,
      ghUser: slot.ghUser,
      profiles,
    };
  }

  /** loadStrict: an unreadable credential store THROWS rather than reading as "no credential", so auth
   *  resolution and the named-profile hard-fail diagnose the failed read instead of fabricating an empty store. */
  private rawRead(): RawStateData {
    const doc = this.store.loadStrict();
    // The account-wide state keys sit in `global` beside the global settings; the schema picks
    // its own out.
    return v.parse(STATE_SCHEMA, {
      ...(isRecord(doc.global) ? doc.global : {}),
      profiles: doc.profiles,
    });
  }

  /** A blank string deletes its key: a blank value is never meaningful, so it clears rather than persisting `""`. */
  set(patch: EnvStatePatch): void {
    this.store.update((d) => {
      const global = ensureDict(d, "global");
      for (const key of Object.keys(patch) as (keyof EnvStatePatch)[]) {
        const value = patch[key];
        if (
          value === null ||
          value === undefined ||
          (typeof value === "string" && value.trim() === "")
        ) {
          delete global[key];
        } else {
          global[key] = typeof value === "string" ? value.trim() : value;
        }
      }
      if (Object.keys(global).length === 0) delete d.global;
    });
  }

  /** A never-created named profile reads as `none`: no fallback to the default slot. */
  readCredential(profile: Profile): StoredCredential {
    return this.readProfileSlot(profile).credential;
  }

  readProfileSlot(profile: Profile): ProfileSlot {
    if (profile !== null) return this.profileSlotStatus(profile).slot;
    return parseProfileSlot(this.rawRead().profiles[DEFAULT_PROFILE_NAME] ?? emptyProfile());
  }

  /** Existence and contents come from ONE read, so they can never disagree under a concurrent write. */
  profileSlotStatus(name: ProfileName): { exists: boolean; slot: ProfileSlot } {
    const slot = this.read().profiles[name];
    return { exists: slot !== undefined, slot: parseProfileSlot(slot ?? emptyProfile()) };
  }

  /** The keys are a trust boundary (user-editable file): an invalid name is skipped so it can never
   *  reach a path join, the same filter profileHomeNames applies. */
  profileNames(): ProfileName[] {
    return Object.keys(this.read().profiles)
      .filter((name) => isValidProfileName(name))
      .map((name) => parseProfileName(name))
      .sort();
  }

  /**
   * A NAMED slot must already exist (commitProfile and recordProfileMode are the two creators),
   * checked INSIDE the same update as the write, so a racing deleteProfile resurrects no
   * credential-only half slot under update()'s lock (a holder past its bounded wait is an error,
   * never a second writer).
   */
  setCredential(profile: Profile, credential: ProvisionedCredential): void {
    const patch = rawCredentialPatch(credential);
    let missing = false;
    this.store.update((d) => {
      const profiles = isRecord(d.profiles) ? d.profiles : {};
      const key = profileKey(profile);
      const existing = profiles[key];
      let raw: Record<string, unknown>;
      if (isRecord(existing)) {
        raw = existing;
      } else if (profile === null) {
        raw = {};
      } else {
        missing = true;
        return;
      }
      writeCredentialFields(raw, patch);
      // The pair was probed for the credential this write replaces: it goes with it, so the next
      // Direct re-render probes (the one gap) instead of baking another credential's pair.
      delete raw.integrationIdentity;
      delete raw.copilotHost;
      profiles[key] = raw;
      d.profiles = profiles;
    });
    if (missing && profile !== null) throw missingProfileSlotError(profile);
  }

  /**
   * De-auth is not deletion: the slot keeps its mode. Judged on the RAW fields so even a stray token
   * the read boundary parses as `none` (hand edit, no provider) is really removed.
   */
  clearCredential(profile: Profile): boolean {
    let had = false;
    this.store.update((d) => {
      const profiles = isRecord(d.profiles) ? d.profiles : {};
      const key = profileKey(profile);
      const raw = profiles[key];
      if (!isRecord(raw)) return;
      had = raw.githubToken !== undefined || raw.authProvider !== undefined;
      delete raw.githubToken;
      delete raw.authProvider;
      delete raw.ghUser;
      tidyEmptySlot(d, profiles, key);
    });
    return had;
  }

  /**
   * THE transition that makes a named profile exist: credential and mode land in one update, so the
   * store can never hold a half profile. The raw slot is mutated, not replaced, so unknown keys a
   * newer release wrote survive; a changed credential takes its probed pair with it (setCredential).
   */
  commitProfile(
    name: ProfileName,
    slot: { credential: ProvisionedCredential; mode: ProfileMode },
  ): void {
    refuseReservedWord(name);
    const next = rawCredentialPatch(slot.credential);
    this.store.update((d) => {
      const profiles = isRecord(d.profiles) ? d.profiles : {};
      const raw = profiles[name];
      const committed: Record<string, unknown> = isRecord(raw) ? raw : {};
      const credentialUnchanged =
        (committed.githubToken ?? null) === next.githubToken &&
        (committed.authProvider ?? null) === next.authProvider &&
        (committed.ghUser ?? null) === next.ghUser;
      writeCredentialFields(committed, next);
      committed.mode = slot.mode;
      settleHarnessIdentities(committed, slot.mode);
      if (!credentialUnchanged) {
        delete committed.integrationIdentity;
        delete committed.copilotHost;
      }
      profiles[name] = committed;
      d.profiles = profiles;
    });
  }

  /** `agent profile <name> add`: the mode lands first, the credential follows through `auth`
   *  (setCredential), so a new profile is a partial slot until then. The one other creator
   *  beside commitProfile; the raw slot is mutated, so a credential already there survives. */
  recordProfileMode(name: ProfileName, mode: ProfileMode): void {
    refuseReservedWord(name);
    this.store.update((d) => {
      const profiles = isRecord(d.profiles) ? d.profiles : {};
      const raw = profiles[name];
      const slot: Record<string, unknown> = isRecord(raw) ? raw : {};
      slot.mode = mode;
      settleHarnessIdentities(slot, mode);
      profiles[name] = slot;
      d.profiles = profiles;
    });
  }

  /** The slot's state keys go with the profile (`agent profile <name> del`); its settings keys are
   *  CopilotEnvConfig.deleteProfile's. A map left with nothing is dropped. */
  deleteProfile(name: ProfileName): void {
    this.store.update((d) => {
      const profiles = d.profiles;
      if (!isRecord(profiles) || !isRecord(profiles[name])) return;
      const section = profiles[name];
      for (const key of PROFILE_STATE_KEYS) delete section[key];
      if (Object.keys(section).length === 0) delete profiles[name];
    });
  }

  /** The slot's probed Direct halves; a half that fails its shape is a hand edit and reads as
   *  never probed. */
  readProfileDirectPair(profile: Profile): StoredDirectPair {
    const profiles = this.store.loadStrict().profiles;
    const raw = isRecord(profiles) ? profiles[profileKey(profile)] : undefined;
    if (!isRecord(raw)) return {};
    const pair = v.parse(DIRECT_PAIR_SCHEMA, raw);
    return {
      ...(pair.integrationIdentity === null
        ? {}
        : {
            integrationId:
              pair.integrationIdentity === CODEX_IDENTITY_NAME ? null : pair.integrationIdentity,
          }),
      ...(pair.copilotHost === null ? {} : { host: new URL(pair.copilotHost).origin }),
    };
  }

  /** The probing commands' write (a credential landing, or a re-render whose slot holds no pair):
   *  only the halves a probe ANSWERED land, so a pin or literal in force at the landing leaves its
   *  half as it was (a pin renders at read time and never enters the slot). The default slot is
   *  created for it like setCredential does; a named slot must exist (a deletion that raced the
   *  probe just loses the pair). */
  setProfileDirectPair(profile: Profile, probed: StoredDirectPair): void {
    this.store.update((d) => {
      const profiles = isRecord(d.profiles) ? d.profiles : {};
      const key = profileKey(profile);
      const existing = profiles[key];
      if (!isRecord(existing) && profile !== null) return;
      const raw: Record<string, unknown> = isRecord(existing) ? existing : {};
      if (probed.integrationId !== undefined) {
        raw.integrationIdentity = probed.integrationId ?? CODEX_IDENTITY_NAME;
      }
      if (probed.host !== undefined) raw.copilotHost = new URL(probed.host).origin;
      profiles[key] = raw;
      d.profiles = profiles;
    });
  }

  /** The mode every managed agent shares. Its writers: commitDefaultWiring (src/harness/landing.ts)
   *  after every managed agent's write of a landing (`agent init`, an import, the first write on a
   *  fresh default) succeeded, the default's `add` with no credential to land with,
   *  which records the mode alone for the landing that follows the credential, and a settings
   *  import with no agent on, which records the bundle's mode alone; a single-agent command
   *  re-renders it and never moves it. The default Desktop entry's promise
   *  (resolveClaudeDesktopTargets). Never read back off the agent files. */
  recordDefaultMode(mode: ProfileMode | null): void {
    this.store.update((d) => {
      const profiles = isRecord(d.profiles) ? d.profiles : {};
      const raw = profiles[DEFAULT_PROFILE_NAME];
      if (mode === null) {
        if (!isRecord(raw)) return;
        delete raw.mode;
        tidyEmptySlot(d, profiles, DEFAULT_PROFILE_NAME);
        return;
      }
      const slot: Record<string, unknown> = isRecord(raw) ? raw : {};
      slot.mode = mode;
      settleHarnessIdentities(slot, mode);
      profiles[DEFAULT_PROFILE_NAME] = slot;
      d.profiles = profiles;
    });
  }

  /** The per-harness identity pins of `profile`'s slot (HarnessIdentities); a hand-mangled entry
   *  reads as absent. */
  readHarnessIdentities(profile: Profile): HarnessIdentities {
    const profiles = this.store.loadStrict().profiles;
    const raw = isRecord(profiles) ? profiles[profileKey(profile)] : undefined;
    if (!isRecord(raw)) return {};
    return v.parse(HARNESS_IDENTITIES_SCHEMA, raw[HARNESS_IDENTITIES_KEY]);
  }

  /** `agent profile [<name>] set identity <id> --<harness>`: one harness's own identity; null
   *  (`auto --<harness>`) drops it, back to the profile's. A map left empty goes. The slot must
   *  exist (the command requires a Direct one, so it does); a deletion that raced loses the pin. */
  setHarnessIdentity(profile: Profile, harness: string, id: string | null): void {
    this.store.update((d) => {
      const profiles = isRecord(d.profiles) ? d.profiles : {};
      const raw = profiles[profileKey(profile)];
      if (!isRecord(raw)) return;
      const next: Record<string, string> = {
        ...v.parse(HARNESS_IDENTITIES_SCHEMA, raw[HARNESS_IDENTITIES_KEY]),
      };
      delete next[harness];
      if (id !== null) next[harness] = id;
      if (Object.keys(next).length === 0) delete raw[HARNESS_IDENTITIES_KEY];
      else raw[HARNESS_IDENTITIES_KEY] = next;
    });
  }

  /** `set identity <id|auto>` with no harness flag: every harness takes the profile's, so the
   *  per-harness pins go. */
  clearHarnessIdentities(profile: Profile): void {
    this.store.update((d) => {
      const profiles = isRecord(d.profiles) ? d.profiles : {};
      const raw = profiles[profileKey(profile)];
      if (isRecord(raw)) delete raw[HARNESS_IDENTITIES_KEY];
    });
  }

  readModelVerdict(key: string): ModelVerdict | null {
    return this.read().claudeModelVerdicts[key] ?? null;
  }

  /** Account-wide state: lands in `global` beside the catalog throttle (see set()). */
  setModelVerdict(key: string, verdict: ModelVerdict): void {
    this.store.update((d) => {
      const global = ensureDict(d, "global");
      const verdicts = isRecord(global.claudeModelVerdicts) ? global.claudeModelVerdicts : {};
      global.claudeModelVerdicts = { ...verdicts, [key]: verdict };
    });
  }
}
