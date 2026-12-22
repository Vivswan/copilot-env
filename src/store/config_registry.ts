// The typed key registry behind `agent config`: every key's name (the CLI spelling AND the stored
// JSON key), value type, scope, domain, default, and description, stated ONCE per entry and pinned
// total over ConfigValueTypes at compile time. The store that reads and writes the keys is
// env_config.ts; this module never touches the state file. CODEX_IDENTITY_NAME is owned here, beside
// the pin domain that refuses it, because this module sits in the daemon shims' import closure
// (test/install/installer_pinning.e2e.test.ts pins it) and the identity module does not;
// OPENROUTER_MODELS_URL is here rather than in src/usage/pricing.ts for the same reason.
import * as path from "node:path";
import * as v from "valibot";
import { isLoopbackHostname } from "../lib/net/loopback.ts";
import { SECONDS_PER_DAY } from "../lib/time/time.ts";

type PassthroughPref = "auto" | "on" | "off";

/** Which agents' configs carry the credential VALUE (`static-key`); the rest name the resolver command. */
const STATIC_KEY_SCOPES = ["none", "claude", "codex", "all"] as const;

export type StaticKeyScope = (typeof STATIC_KEY_SCOPES)[number];
/** An agent a scope can single out; the same ids as src/harness/harness.ts's HarnessId. */
export type StaticKeyAgent = Exclude<StaticKeyScope, "none" | "all">;

/** No agent carries the value until the user opts in. */
const STATIC_KEY_DEFAULT: StaticKeyScope = "none";

/** Claude Desktop's documented `defaultModelEffort` levels (2.110.0+), the only values the app reads. */
const DESKTOP_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

/** The resolved level the entry writer (src/harness/claude/desktop/payload.ts) lands. */
export type DesktopEffortLevel = (typeof DESKTOP_EFFORT_LEVELS)[number];
const DESKTOP_EFFORT_DEFAULT: DesktopEffortLevel = "high";

/** Every key's value type, keyed by its name: the CLI spelling AND the stored JSON key. A dotted
 *  name's first segment is its group (the config menu); a flat name is a profile key. Each key's
 *  meaning is its registry entry's `describe`; an absent or ill-typed stored field reads back as
 *  `undefined`, which the resolution treats as "apply the next layer". */
export interface ConfigValueTypes {
  "antigravity.enabled": boolean;
  "antigravity.models": string;
  "antigravity.wire-mcp": boolean;
  "claude.desktop": boolean;
  "claude.desktop-effort": DesktopEffortLevel;
  "claude.enabled": boolean;
  "claude.wire-mcp": boolean;
  "codex.enabled": boolean;
  "codex.home": string;
  "codex.host": boolean;
  "codex.model-catalog": boolean;
  "codex.wire-mcp": boolean;
  "cost.credits-target": number;
  "cost.github-pricing-url": string;
  "cost.pricing-url": string;
  "daemon.auto-start": boolean;
  "daemon.idle-timeout": number;
  "daemon.logs": boolean;
  "daemon.max-port": number;
  "daemon.min-port": number;
  "daemon.port": number;
  "daemon.release-cooldown": number;
  "daemon.strict-port": boolean;
  "daemon.version": string;
  "grok.enabled": boolean;
  "grok.models": string;
  "grok.wire-mcp": boolean;
  host: string;
  "opencode.enabled": boolean;
  "opencode.models": string;
  "opencode.wire-mcp": boolean;
  identity: string;
  passthrough: PassthroughPref;
  "probe.claude-model": string;
  "probe.codex-model": string;
  "proxy.alpha-search.codex-priority": boolean;
  "proxy.alpha-search.model": string;
  "proxy.claude-auto-model": string;
  "proxy.claude-token-multiplier": number;
  "proxy.message-websearch-model": string;
  "proxy.messages-api": boolean;
  "proxy.responses.context-management": boolean;
  "proxy.responses.websearch": boolean;
  "proxy.responses.websocket": boolean;
  "proxy.small-model": string;
  "shell.launchers": boolean;
  "static-key": StaticKeyScope;
  "update.auto": boolean;
  "update.cooldown": number;
  "update.verify-provenance": boolean;
}

export type ConfigKey = keyof ConfigValueTypes;

/** The per-agent switches, `<harness id>.enabled`, one per harness: src/harness/registry.ts pins
 *  the pair, so a harness without its key does not compile there. */
export type HarnessEnabledKey = Extract<ConfigKey, `${string}.enabled`>;

/** The per-agent web-search switches, `<harness id>.wire-mcp`, one per harness: src/harness/harness.ts
 *  pins the pair (wireMcpKey), so a harness without its key does not compile there. */
export type HarnessWireMcpKey = Extract<ConfigKey, `${string}.wire-mcp`>;
export type ConfigValue = boolean | number | string;

/**
 * Who a key belongs to:
 *   profile         -> the value follows the credential; lives in the profile's section only
 *   profile-default -> the global value is every profile's default; a profile may override it
 *   global          -> how this machine runs; a profile never carries it
 */
export type ConfigScope = "profile" | "profile-default" | "global";

/** A flat name IS a profile key and a grouped name never is, so a key cannot land as global under
 *  a flat name or as profile-only under a group. */
type ScopeFor<K extends ConfigKey> = K extends `${string}.${string}`
  ? Exclude<ConfigScope, "profile">
  : "profile";

/** The menu tree's first level; a dotted key's prefix must be one of these (pinned below). */
const CONFIG_GROUPS = [
  "profile",
  "daemon",
  "proxy",
  "codex",
  "claude",
  "antigravity",
  "grok",
  "opencode",
  "probe",
  "shell",
  "update",
  "cost",
] as const;

type ConfigGroup = (typeof CONFIG_GROUPS)[number];

type GroupOf<K extends ConfigKey> = K extends `${infer G}.${string}` ? G : "profile";
type AssertTrue<T extends true> = T;
type _EveryGroupIsKnown = AssertTrue<GroupOf<ConfigKey> extends ConfigGroup ? true : false>;

/** The group a key displays under. */
function configGroup(key: ConfigKey): ConfigGroup {
  const dot = key.indexOf(".");
  // The pin above proves every prefix is a group; the find only restates it for the type.
  return CONFIG_GROUPS.find((g) => g === (dot < 0 ? "profile" : key.slice(0, dot))) ?? "profile";
}

/** The keys the proxy reads from its config.json; only these may be projected. */
type ProxyGroupKey = Extract<ConfigKey, `proxy.${string}`>;

// A generous ceiling on the seconds keys (daemon.idle-timeout, daemon.release-cooldown): past a year is a typo.
const MAX_SECONDS = 365 * SECONDS_PER_DAY;

// A generous ceiling on cost.credits-target: anything larger is a typo, not a setting.
const MAX_CREDITS = 1_000_000_000_000;

// A generous ceiling on proxy.claude-token-multiplier: anything larger is a typo, not a setting.
const MAX_TOKEN_MULTIPLIER = 1000;

// A generous ceiling on update.cooldown: past ten years is a typo, not a setting.
const MAX_DAYS = 3650;

/** The `passthrough` key's picklist: send a PAT as-is (`on`), never (`off`), or `auto` detects. */
const PASSTHROUGH_VALUES = ["auto", "on", "off"] as const;

/** Header-safe tokens that never lead with a dash (a flag is no value): they land in ANTHROPIC_CUSTOM_HEADERS and Codex `http_headers`. */
export const INTEGRATION_ID_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;

/** A lowercase sha256 hex digest as the stores persist it (the accepted catalog's, the price cache's URL digest). */
export const SHA256_HEX_SCHEMA = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/));

/** Direct's default identity (copilot/integration_identity.ts): Codex CLI impersonation with NO id header. */
export const CODEX_IDENTITY_NAME = "codex";

/** The small-tier GPT alias (smallGptAlias in copilot/models/model_ids.ts); here, where the catalog defaults name it, for CODEX_IDENTITY_NAME's closure reason. */
export const GPT_SMALL_ALIAS = "gpt-small";

/** A key path into the proxy config.json document, e.g. `["contextManagement", "responses"]`. */
export type ProxyConfigPath = readonly [string, ...string[]];

/** The generic ties `schema` and `parse` to the key's OWN value type, so a key can never be write-only
 *  again (accepted by `set`, stripped by the folded read schema). `scope` is required, and its type
 *  follows the name (ScopeFor), so a new key without one, or grouped as a profile key, does not compile. */
interface ConfigKeyDefCore<K extends ConfigKey = ConfigKey> {
  /** The CLI spelling AND the stored JSON key; a dotted prefix is the key's group (CONFIG_GROUPS). */
  key: K;

  /** Which maps may hold the key; ScopeFor fixes the type from the name, so a wrong scope does not compile. */
  scope: ScopeFor<K>;

  /** The listing's description cell (src/commands/settings/config_table.ts), at most 30 columns; `get <key>` has the long form. */
  describe: string;

  /** The listing's type cell, at most 14 columns: `bool`, `1-65535`, `model id`, a picklist's words or a label for them. */
  type: string;

  /** A picklist's words, printed by `get <key>`; absent for an open domain. */
  values?: readonly string[];

  /** The single source CONFIG_SCHEMA folds; `parse` is derived from it by the domain builders. */
  schema: v.GenericSchema<unknown, ConfigValueTypes[K]>;

  /** `set`'s string-to-value step, derived from `schema` by the domain builders. */
  parse: (raw: string) => ConfigValueTypes[K];

  /** `agent config set` refuses the key on Windows. */
  posixOnly?: true;
}

/** Absent when "unset" IS the default (a disabled override, a floating pin), rendered `<unset>`. On an
 *  opt-in projected key it is the PROXY'S own default, informational only and never projected. */
interface DefaultSpec<K extends ConfigKey = ConfigKey> {
  defaultValue?: ConfigValueTypes[K];
}

/** What a `set`/`unset` prints about when a change takes effect; projected keys already get
 *  the restart hint, and a key with neither applies immediately. `restartToApply` marks a key read
 *  only when a daemon launches, though not projected into config.json; `applyHint` replaces the
 *  proxy-restart hint for keys that apply through another mechanism. */
type ApplySpec =
  | {
      restartToApply: true;

      applyHint?: undefined;
    }
  | {
      applyHint: string;

      restartToApply?: undefined;
    }
  | { restartToApply?: undefined; applyHint?: undefined };

interface ProjectedKeyFields {
  /** The proxy's own key in config.json (an external contract, so it never follows our name). */
  proxyPath: ProxyConfigPath;
}

/** The wire a model key's stand-in must serve: `responses` for the proxy's Responses-API paths,
 *  `any` chat model otherwise. The catalog's spelling of each is models.ts's (RESPONSES_ENDPOINT):
 *  this module sits in the daemon shims' import closure and models.ts does not. */
export type CatalogWire = "responses" | "any";

/** A model-id key whose built-in default is an ALIAS the daemon's catalog resolves (GPT_SMALL_ALIAS):
 *  its target lands when it serves `wire`, else the cheapest listed model that does. A stored id
 *  lands as stored; a stored alias lands its target once the catalog is read, as on every
 *  projected model-id key (storedModelEntry in proxy/proxy_config.ts). Applied by the projection
 *  with a catalog (projectedProxyConfig there) and by the MCP web-search tool over the same pick
 *  (catalogModelPick in models.ts). */
export interface CatalogDefault {
  alias: string;
  wire: CatalogWire;
}

/** Our own code reads it; nothing is written into the proxy config.json for it. */
type InternalConfigKeyDef<K extends ConfigKey = ConfigKey> = ConfigKeyDefCore<K> &
  DefaultSpec<K> &
  ApplySpec & {
    proxyDefault?: undefined;
    proxyProjected?: undefined;
    proxyPath?: undefined;
    catalogDefault?: undefined;
  };

/** Always written at `agent start` as `resolved ?? proxyDefault`, for keys copilot-env has an opinion on. */
type ForceProjectedConfigKeyDef<K extends ConfigKey = ConfigKey> = ConfigKeyDefCore<K> &
  ApplySpec &
  ProjectedKeyFields & {
    proxyDefault: ConfigValueTypes[K];

    defaultValue?: undefined;

    proxyProjected?: undefined;

    catalogDefault?: undefined;
  };

/** Written only while a value is stored for the daemon's profile, so the proxy's own default stands
 *  otherwise: every start clears the path while the key is unset (applyDefaultConfig in proxy/proxy_config.ts). */
type OptInProjectedConfigKeyDef<K extends ConfigKey = ConfigKey> = ConfigKeyDefCore<K> &
  DefaultSpec<K> &
  ApplySpec &
  ProjectedKeyFields & {
    proxyProjected: true;
    proxyDefault?: undefined;
    catalogDefault?: undefined;
  };

/** A model-id key at its default lands what the daemon's catalog resolves for its alias
 *  (CatalogDefault), so it is written only by the post-launch pass; before launch, and when the
 *  catalog cannot be read or resolves nothing, the path is cleared and the proxy's own default
 *  stands. A stored value lands on every start: an id as stored, an alias as its target once the
 *  catalog is read. */
type CatalogProjectedConfigKeyDef<K extends ConfigKey = ConfigKey> =
  ConfigValueTypes[K] extends string
    ? ConfigKeyDefCore<K> &
        ApplySpec &
        ProjectedKeyFields & {
          catalogDefault: CatalogDefault;

          defaultValue?: undefined;

          proxyDefault?: undefined;

          proxyProjected?: undefined;
        }
    : never;

/** Distributed over ConfigKey so each entry's schema, parse, and default must fit ITS key's value type.
 *  The registry's `as const satisfies` rejects at compile time:
 *    a key without `scope`, or a flat key that is not `profile`  -> ScopeFor
 *    two of proxyDefault, proxyProjected, catalogDefault          -> the three projection shapes are exclusive
 *    a projected key outside the `proxy` group                    -> only the proxy's knobs land in config.json
 *    an unprojected key inside the `proxy` group                  -> it would promise a projection that never happens
 *    force- or catalog-projected + defaultValue                   -> proxyDefault or the alias is its source
 *    catalogDefault on a non-string key                           -> only a model id resolves over the catalog
 *    restartToApply + applyHint                                   -> one notice per key */
export type ConfigKeyDef = {
  [K in ConfigKey]: K extends ProxyGroupKey
    ?
        | ForceProjectedConfigKeyDef<K>
        | OptInProjectedConfigKeyDef<K>
        | CatalogProjectedConfigKeyDef<K>
    : InternalConfigKeyDef<K>;
}[ConfigKey];

/** undefined when unset is itself the default; a catalog default's alias, what `agent config` shows. */
export function configDefaultValue(def: ConfigKeyDef): ConfigValue | undefined {
  return def.defaultValue ?? def.proxyDefault ?? def.catalogDefault?.alias;
}

export type ProjectedConfigKeyDef = Extract<ConfigKeyDef, ProjectedKeyFields>;

export function isProxyProjected(def: ConfigKeyDef): def is ProjectedConfigKeyDef {
  return (
    def.proxyDefault !== undefined ||
    def.proxyProjected === true ||
    def.catalogDefault !== undefined
  );
}

// Each key's domain is stated ONCE as the schema on its registry entry: CONFIG_SCHEMA folds those into
// the read schema and every `set` parse is derived from the same schema, so write and read can never disagree.

/** Spread into a registry entry (`...BOOL_DOMAIN`). */
interface ConfigDomain<T extends ConfigValue> {
  schema: v.GenericSchema<unknown, T>;
  parse: (raw: string) => T;
  type: string;
  values?: readonly string[];
}

/** `coerce` only turns the CLI string into the value type; the domain checks and their messages live
 *  on the schema's actions. */
function domain<T extends ConfigValue>(
  schema: v.GenericSchema<unknown, T>,
  coerce: (raw: string) => unknown,
  type: string,
): ConfigDomain<T> {
  return { schema, parse: (raw) => v.parse(schema, coerce(raw)), type };
}

const TRUE_WORDS = new Set(["true", "1", "yes", "on", "enable", "enabled"]);

const FALSE_WORDS = new Set(["false", "0", "no", "off", "disable", "disabled"]);

const BOOL_DOMAIN: ConfigDomain<boolean> = domain(
  v.boolean(),
  (raw) => {
    const t = raw.trim().toLowerCase();
    if (TRUE_WORDS.has(t)) return true;
    if (FALSE_WORDS.has(t)) return false;
    throw new Error(`expected a boolean (true/false), got '${raw}'`);
  },
  "bool",
);

function wholeNumberDomain(min: number, max: number, unit?: string): ConfigDomain<number> {
  const range = (issue: { input: unknown }) =>
    `must be between ${min} and ${max}, got ${issue.input}`;
  // The grammar only lets digits through, so the sole non-integer reaching v.integer is an overflow's
  // Infinity; the range message fits it too.
  return domain(
    v.pipe(v.number(), v.integer(range), v.minValue(min, range), v.maxValue(max, range)),
    (raw) => {
      const t = raw.trim();
      if (!/^\d+$/.test(t)) throw new Error(`expected a whole number, got '${raw}'`);
      return Number.parseInt(t, 10);
    },
    unit ?? `${min}-${max}`,
  );
}

function positiveDecimalDomain(max: number): ConfigDomain<number> {
  const ceiling = (issue: { input: unknown }) => `must be at most ${max}, got ${issue.input}`;
  // The grammar bans signs, exponents, and NaN, so the only NON-finite value reaching v.finite is an
  // overflow's +Infinity.
  return domain(
    v.pipe(
      v.number(),
      v.finite(ceiling),
      v.gtValue(0, (issue) => `must be greater than 0, got ${issue.input}`),
      v.maxValue(max, ceiling),
    ),
    (raw) => {
      const t = raw.trim();
      if (!/^\d+(\.\d+)?$/.test(t)) {
        throw new Error(`expected a positive decimal number, got '${raw}'`);
      }
      return Number.parseFloat(t);
    },
    "number",
  );
}

/** A closed word list. Membership is checked in the coercion so the rejection echoes the ORIGINAL
 *  input, not the lowercased form the schema would see. `label` stands in for the words in the
 *  listing's type cell when they would not fit it. */
function picklistDomain<const T extends string>(
  values: readonly T[],
  label = values.join("|"),
): ConfigDomain<T> {
  const picklist = domain(
    v.picklist(values),
    (raw) => {
      const t = raw.trim().toLowerCase();
      if (!values.some((a) => a === t)) {
        throw new Error(`expected one of ${values.join("|")}, got '${raw}'`);
      }
      return t;
    },
    label,
  );
  return { ...picklist, values };
}

const PASSTHROUGH_DOMAIN = picklistDomain(PASSTHROUGH_VALUES);

const STATIC_KEY_DOMAIN = picklistDomain(STATIC_KEY_SCOPES, "agents");

const DESKTOP_EFFORT_DOMAIN = picklistDomain(DESKTOP_EFFORT_LEVELS, "effort");

function nonEmptyDomain(type: string): ConfigDomain<string> {
  return domain(
    v.pipe(v.string(), v.trim(), v.minLength(1, "expected a non-empty value")),
    (raw) => raw,
    type,
  );
}

/** Any non-empty id: the catalog, not the registry, judges a model. */
const MODEL_ID_DOMAIN = nonEmptyDomain("model id");

/** Whether `def` holds a model id (MODEL_ID_DOMAIN). On a PROJECTED key a stored alias then lands
 *  its catalog target at `agent start` (proxy/proxy_config.ts); the probe keys are not projected
 *  and send their value as it is. */
export function isModelIdKey(def: ConfigKeyDef): boolean {
  return def.schema === MODEL_ID_DOMAIN.schema;
}

/** The ids a comma-separated model list names, trimmed and emptied of blanks. */
export function modelListIds(value: string): string[] {
  return value
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "");
}

/** The model-list keys' value (`antigravity.models`, `grok.models`) that leaves the list to the catalog. */
export const MODEL_LIST_AUTO = "auto";

/** `auto`, or a comma list holding at least one id, normalized on the schema so a bundle import is held to it. */
const MODEL_LIST_DOMAIN: ConfigDomain<string> = domain(
  v.pipe(
    v.string(),
    v.trim(),
    v.check(
      (value) => value === MODEL_LIST_AUTO || modelListIds(value).length > 0,
      "expected auto or a comma-separated list of model ids",
    ),
    v.transform((value) => (value === MODEL_LIST_AUTO ? value : modelListIds(value).join(","))),
  ),
  (raw) => raw,
  "auto|model ids",
);

/** A version or a dist-tag, resolved by the proxy float; nothing is judged here. */
const PROXY_VERSION_DOMAIN = nonEmptyDomain("version|tag");

/** Never echoes the value, which can be a pasted token; `codex` is refused since no header value can express it. */
const INTEGRATION_ID_DOMAIN: ConfigDomain<string> = domain(
  v.pipe(
    v.string(),
    v.trim(),
    v.regex(
      INTEGRATION_ID_RE,
      "expected a header-safe identity token (1-64 chars of [A-Za-z0-9._-], the first not a dash) or `auto`",
    ),
    v.check(
      (id) => id.toLowerCase() !== CODEX_IDENTITY_NAME,
      `\`${CODEX_IDENTITY_NAME}\` is Direct's default identity (it sends no integration-id header) ` +
        "and cannot be pinned; `auto` already selects it when the credential accepts it",
    ),
  ),
  (raw) => raw,
  "id|auto",
);

/** The one validator behind `agent profile [<name>] set identity` and `identity --set`. The value is
 *  interpolated into HTTP headers (newline-separated ANTHROPIC_CUSTOM_HEADERS, Codex `http_headers`),
 *  so only a header-safe token (INTEGRATION_ID_RE) may pass either boundary that feeds them: the pin
 *  here and the settings-bundle identities (src/harness/settings_bundle/bundle.ts).
 *
 *  An invalid stored pin reads as unset, so reads fall back to the probe rather than baking a
 *  header-splitting value. `codex` is refused because that identity IS the absence of the header: a
 *  pin is always sent as the header's value, so no pin can express it, and `auto` already selects it
 *  whenever Direct accepts the credential under it. */
export function parseIntegrationIdPin(raw: string): string {
  return INTEGRATION_ID_DOMAIN.parse(raw);
}

/** Here, not in src/usage/pricing.ts: the daemon shims' import closure must not reach the usage layer. */
export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";

/** The data file GitHub's Copilot models-and-pricing page renders through a Liquid loop: the file IS the table. */
export const GITHUB_RATE_CARD_URL =
  "https://raw.githubusercontent.com/github/docs/main/data/tables/copilot/models-and-pricing.yml";

/** Userinfo is refused because fetch rejects a `user:password@` URL, so it could only fail at run time.
 *  Neither rejection echoes the value: a custom price-list URL may carry credentials. */
function pricingUrlRejection(raw: string): string | null {
  if (!URL.canParse(raw) || new URL(raw).protocol !== "https:") {
    return "expected an https:// URL";
  }
  const url = new URL(raw);
  if (url.username !== "" || url.password !== "") {
    return "expected an https:// URL without user:password@ credentials (put a token in the query instead)";
  }
  return null;
}

/** Canonical spelling (lowercase scheme and host), so the fetch's https check and the digest that keys
 *  the price cache see one form. */
export function canonicalPricingUrl(raw: string): string {
  const rejection = pricingUrlRejection(raw);
  if (rejection !== null) throw new Error(rejection);
  return new URL(raw).href;
}

/** The price-source URL keys: pricingUrlRejection's rules, stored in canonical spelling (canonicalPricingUrl). */
const HTTPS_URL_DOMAIN: ConfigDomain<string> = domain(
  v.pipe(
    v.string(),
    v.trim(),
    v.rawTransform(({ dataset, addIssue, NEVER }) => {
      const rejection = pricingUrlRejection(dataset.value);
      if (rejection !== null) {
        addIssue({ message: rejection });
        return NEVER;
      }
      return new URL(dataset.value).href;
    }),
  ),
  (raw) => raw,
  "url",
);

/** `auto` = the derived home; anything else must be fully qualified (isFullyQualifiedPath). */
const CODEX_HOME_AUTO = "auto";

/** The path is used as typed: `~` is the shell's expansion and never happens here, so `~/x` is
 *  refused rather than written as a directory named `~` under the cwd. On Windows a
 *  rooted-but-driveless `\Codex` is refused too: path.isAbsolute accepts it, yet it lands on
 *  whichever drive the process runs from. */
function isFullyQualifiedPath(p: string): boolean {
  if (!path.isAbsolute(p)) return false;
  return process.platform !== "win32" || path.parse(p).root.length > 1;
}

/** The `codex.home` domain: `auto`, or a fully qualified path used as typed. */
const ABSOLUTE_PATH_DOMAIN: ConfigDomain<string> = domain(
  v.pipe(
    v.string(),
    v.trim(),
    v.check(
      (p) => p.toLowerCase() === CODEX_HOME_AUTO || isFullyQualifiedPath(p),
      "expected an absolute path or `auto` (`~` is not expanded; on Windows the drive is required)",
    ),
  ),
  (raw) => raw,
  "path|auto",
);

/** `auto` = probed per credential (select*IdentityAndHost, copilot/integration_identity.ts); else an https origin. */
export const COPILOT_HOST_AUTO = "auto";

/** An https origin, stored as the origin alone: a path, query, or userinfo is a typo, not a host.
 *  A GitHub Enterprise Server serves Copilot at `https://copilot-api.<ghe-domain>`. */
function copilotHostRejection(raw: string): string | null {
  const expected = "expected `auto` or an https:// origin";
  if (!URL.canParse(raw)) return expected;
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return expected;
  if ((url.pathname !== "/" && url.pathname !== "") || url.search !== "" || url.hash !== "") {
    return "expected an https:// origin without a path or query";
  }
  // A loopback origin is the proxy's shape, never a Copilot host (isDirectBaseUrl agrees).
  if (isLoopbackHostname(url.hostname)) return "expected an https:// origin that is not loopback";
  return null;
}

/** The `host` key: copilotHostRejection's rules, stored as the bare origin. */
const COPILOT_HOST_DOMAIN: ConfigDomain<string> = domain(
  v.pipe(
    v.string(),
    v.trim(),
    v.rawTransform(({ dataset, addIssue, NEVER }) => {
      if (dataset.value.toLowerCase() === COPILOT_HOST_AUTO) return COPILOT_HOST_AUTO;
      const rejection = copilotHostRejection(dataset.value);
      if (rejection !== null) {
        addIssue({ message: rejection });
        return NEVER;
      }
      return new URL(dataset.value).origin;
    }),
  ),
  (raw) => raw,
  "url|auto",
);

/** The apply hint of keys the wiring passes bake; a set alone changes no agent file. */
const WIRING_HINT =
  "Applies at the next wiring: `agent init`, `agent profile <name> add`, or `agent profile [<name>] sync`";

/** The `<id>.enabled` keys: what an agent that is off is left out of, and what brings it back in. */
const ENABLED_HINT =
  "Off, the agent is left out of `agent init`, `agent profile [<name>] sync`, `agent health`, and " +
  "`agent profile env`, its files as they are; on, it joins the next wiring (`agent init`, " +
  "`agent profile [<name>] sync`).";

/** The `<id>.wire-mcp` keys: read by the agent's Direct default write alone. */
const WIRE_MCP_HINT = "Applies at the next `agent profile sync`/`agent init` direct wiring.";

/** A re-render of a recorded mode never probes, so only the auto-detect landing reads the key. */
const PROBE_HINT =
  "Read by the next Direct probe: `agent init` with neither --direct nor --proxy, or " +
  "`agent profile <name> add --auto` for that profile's override";

/** The Desktop entries are outputs of the wiring passes: no key write touches them directly. */
const DESKTOP_HINT =
  "Applies at the next wiring (`agent init`, `agent profile <name> add`, `agent profile [<name>] sync`); setting the key writes no Desktop files itself.";

/** ALPHABETICAL by key: `--help`'s order within a group, pinned by a test, so a new key goes in place. */
const CONFIG_REGISTRY_LITERAL = [
  {
    key: "antigravity.enabled",
    scope: "global",
    describe: "Manage Antigravity (agy)",
    ...BOOL_DOMAIN,
    defaultValue: true,
    applyHint: ENABLED_HINT,
  },
  {
    key: "antigravity.models",
    scope: "profile-default",
    describe: "agy's model list; auto=catalog",
    ...MODEL_LIST_DOMAIN,
    defaultValue: MODEL_LIST_AUTO,
    applyHint: WIRING_HINT,
  },
  {
    key: "antigravity.wire-mcp",
    scope: "global",
    describe: "Direct agy web search",
    ...BOOL_DOMAIN,
    defaultValue: true,
    applyHint: WIRE_MCP_HINT,
  },
  {
    key: "claude.desktop",
    scope: "global",
    describe: "Also wire Claude Desktop",
    ...BOOL_DOMAIN,
    defaultValue: true,
    applyHint: DESKTOP_HINT,
  },
  {
    key: "claude.desktop-effort",
    scope: "global",
    describe: "Claude Desktop default effort",
    ...DESKTOP_EFFORT_DOMAIN,
    defaultValue: DESKTOP_EFFORT_DEFAULT,
    applyHint: DESKTOP_HINT,
  },
  {
    key: "claude.enabled",
    scope: "global",
    describe: "Manage Claude Code",
    ...BOOL_DOMAIN,
    defaultValue: true,
    applyHint: ENABLED_HINT,
  },
  {
    key: "claude.wire-mcp",
    scope: "global",
    describe: "Direct Claude Code web search",
    ...BOOL_DOMAIN,
    defaultValue: true,
    applyHint: WIRE_MCP_HINT,
  },
  {
    key: "codex.enabled",
    scope: "global",
    describe: "Manage Codex",
    ...BOOL_DOMAIN,
    defaultValue: true,
    applyHint: ENABLED_HINT,
  },
  {
    key: "codex.home",
    scope: "global",
    describe: "Codex home root; auto detects",
    ...ABSOLUTE_PATH_DOMAIN,
    defaultValue: CODEX_HOME_AUTO,
    applyHint:
      "Applies at the next `agent profile sync`/`agent init` wiring (the config write lands there) and to the " +
      "shell on the next `agent` command, whose wrapper re-evals `agent profile env`; a removal reaches new shells only.",
  },
  {
    key: "codex.host",
    scope: "global",
    describe: "Codex home per host (POSIX)",
    ...BOOL_DOMAIN,
    defaultValue: false,
    posixOnly: true,
    applyHint:
      "Applies at the next `agent profile sync`/`agent init` wiring, which builds or removes the farm.",
  },
  {
    key: "codex.model-catalog",
    scope: "global",
    describe: "Patch the Codex model catalog",
    ...BOOL_DOMAIN,
    defaultValue: false,
    applyHint:
      "Applies at the next `agent profile sync`/`agent init` wiring or the next default-profile launch " +
      "(`cl`/`cx` on a proxy default, or a direct `cx`); `cx --profile <name>` never refreshes it.",
  },
  {
    key: "codex.wire-mcp",
    scope: "global",
    describe: "Direct Codex web search",
    ...BOOL_DOMAIN,
    defaultValue: true,
    applyHint: WIRE_MCP_HINT,
  },
  {
    key: "cost.credits-target",
    scope: "global",
    describe: "Monthly credits to stay under",
    ...wholeNumberDomain(1, MAX_CREDITS, "credits"),
    applyHint: "Applies to the next `agent credits` run.",
  },
  {
    key: "cost.github-pricing-url",
    scope: "global",
    describe: "GitHub's Copilot rate card URL",
    ...HTTPS_URL_DOMAIN,
    defaultValue: GITHUB_RATE_CARD_URL,
    applyHint: "Applies to the next `agent cost` run.",
  },
  {
    key: "cost.pricing-url",
    scope: "global",
    describe: "OpenRouter models API URL",
    ...HTTPS_URL_DOMAIN,
    defaultValue: OPENROUTER_MODELS_URL,
    applyHint: "Applies to the next `agent cost` run.",
  },
  {
    key: "daemon.auto-start",
    scope: "global",
    describe: "Auto-start and idle-stop proxy",
    ...BOOL_DOMAIN,
    defaultValue: false,
    applyHint:
      "The launchers read it on their next start. A daemon launched with it on follows a change " +
      "at its next idle check; one launched with it off has no idle stop until restarted.",
  },
  {
    key: "daemon.idle-timeout",
    scope: "global",
    describe: "Idle stop in seconds; 0 never",
    ...wholeNumberDomain(0, MAX_SECONDS, "seconds"),
    defaultValue: 3600,
    restartToApply: true,
  },
  {
    key: "daemon.logs",
    scope: "global",
    describe: "Request log in `<home>/logs`",
    ...BOOL_DOMAIN,
    defaultValue: false,
    restartToApply: true,
  },
  {
    key: "daemon.max-port",
    scope: "global",
    describe: "Highest proxy port to try",
    ...wholeNumberDomain(1, 65535),
    defaultValue: 65535,
    restartToApply: true,
  },
  {
    key: "daemon.min-port",
    scope: "global",
    describe: "Lowest proxy port to try",
    ...wholeNumberDomain(1, 65535),
    defaultValue: 1024,
    restartToApply: true,
  },
  {
    key: "daemon.port",
    scope: "global",
    describe: "Proxy port; next free if busy",
    ...wholeNumberDomain(1, 65535),
    defaultValue: 4141,
    restartToApply: true,
  },
  {
    key: "daemon.release-cooldown",
    scope: "global",
    describe: "Min proxy release age, seconds",
    ...wholeNumberDomain(0, MAX_SECONDS, "seconds"),
    defaultValue: 7 * SECONDS_PER_DAY,
  },
  {
    key: "daemon.strict-port",
    scope: "global",
    describe: "Busy port fails (default only)",
    ...BOOL_DOMAIN,
    defaultValue: false,
    restartToApply: true,
  },
  {
    key: "daemon.version",
    scope: "global",
    describe: "Pin the proxy version or tag",
    ...PROXY_VERSION_DOMAIN,
    restartToApply: true,
  },
  {
    key: "grok.enabled",
    scope: "global",
    describe: "Manage grok",
    ...BOOL_DOMAIN,
    defaultValue: true,
    applyHint: ENABLED_HINT,
  },
  {
    key: "grok.models",
    scope: "profile-default",
    describe: "grok model list; auto=catalog",
    ...MODEL_LIST_DOMAIN,
    defaultValue: MODEL_LIST_AUTO,
    applyHint: WIRING_HINT,
  },
  {
    key: "grok.wire-mcp",
    scope: "global",
    describe: "Direct grok web search",
    ...BOOL_DOMAIN,
    defaultValue: true,
    applyHint: WIRE_MCP_HINT,
  },
  {
    key: "host",
    scope: "profile",
    describe: "Copilot API host; auto probes",
    ...COPILOT_HOST_DOMAIN,
    defaultValue: COPILOT_HOST_AUTO,
    applyHint:
      "Applies at the next `agent init`/`agent profile sync` wiring and the next proxy start.",
  },
  {
    key: "identity",
    scope: "profile",
    describe: "Client identity; auto probes",
    ...INTEGRATION_ID_DOMAIN,
    defaultValue: "auto",
    applyHint:
      "`agent profile [<name>] set identity` re-renders the enabled agents' Direct files at once " +
      "when the profile is wired for Direct, a credential is at hand, and its identity and host " +
      "are both known; " +
      "otherwise Direct takes it at the next re-render (`agent profile [<name>] sync`, " +
      "`agent init`, `agent profile <name> add`), and the profile's proxy at its next daemon " +
      "launch (a running daemon keeps its identity until restarted).",
  },
  {
    key: "opencode.enabled",
    scope: "global",
    describe: "Manage OpenCode",
    ...BOOL_DOMAIN,
    defaultValue: true,
    applyHint: ENABLED_HINT,
  },
  {
    key: "opencode.models",
    scope: "profile-default",
    describe: "OpenCode models; auto=catalog",
    ...MODEL_LIST_DOMAIN,
    defaultValue: MODEL_LIST_AUTO,
    applyHint: WIRING_HINT,
  },
  {
    key: "opencode.wire-mcp",
    scope: "global",
    describe: "Direct OpenCode web search",
    ...BOOL_DOMAIN,
    defaultValue: true,
    applyHint: WIRE_MCP_HINT,
  },
  {
    key: "passthrough",
    scope: "profile",
    describe: "Send a PAT as-is; auto detects",
    ...PASSTHROUGH_DOMAIN,
    defaultValue: "auto",
    restartToApply: true,
  },
  {
    key: "probe.claude-model",
    scope: "profile-default",
    describe: "Direct probe's claude model",
    ...MODEL_ID_DOMAIN,
    applyHint: PROBE_HINT,
  },
  {
    key: "probe.codex-model",
    scope: "profile-default",
    describe: "Direct probe's codex model",
    ...MODEL_ID_DOMAIN,
    applyHint: PROBE_HINT,
  },
  {
    key: "proxy.alpha-search.codex-priority",
    scope: "profile-default",
    describe: "Prefer Codex for /alpha/search",
    ...BOOL_DOMAIN,
    defaultValue: true,
    proxyProjected: true,
    proxyPath: ["alphaSearchCodexPriority"],
  },
  {
    key: "proxy.alpha-search.model",
    scope: "profile-default",
    describe: "/alpha/search fallback model",
    ...MODEL_ID_DOMAIN,
    // The proxy runs the search on its native Responses path, so the model landed must serve it.
    catalogDefault: { alias: GPT_SMALL_ALIAS, wire: "responses" },
    proxyPath: ["alphaSearchModel"],
  },
  {
    key: "proxy.claude-auto-model",
    scope: "profile-default",
    describe: "Claude security-monitor model",
    ...MODEL_ID_DOMAIN,
    proxyProjected: true,
    proxyPath: ["claudeAutoModel"],
  },
  {
    key: "proxy.claude-token-multiplier",
    scope: "profile-default",
    describe: "Claude token count multiplier",
    ...positiveDecimalDomain(MAX_TOKEN_MULTIPLIER),
    defaultValue: 1.15,
    proxyProjected: true,
    proxyPath: ["claudeTokenMultiplier"],
  },
  {
    key: "proxy.message-websearch-model",
    scope: "profile-default",
    describe: "Web-search model, Messages+MCP",
    ...MODEL_ID_DOMAIN,
    // Both surfaces run the search through POST /responses with the web_search tool; the MCP tool
    // (copilot/web_search.ts) resolves the same alias over the credential's catalog.
    catalogDefault: { alias: GPT_SMALL_ALIAS, wire: "responses" },
    proxyPath: ["messageApiWebSearchModel"],
    applyHint: "The MCP web_search tool reads it on every call.",
  },
  {
    key: "proxy.messages-api",
    scope: "profile-default",
    describe: "Prefer the native Messages API",
    ...BOOL_DOMAIN,
    proxyDefault: true,
    proxyPath: ["useMessagesApi"],
  },
  {
    key: "proxy.responses.context-management",
    scope: "profile-default",
    describe: "Responses context management",
    ...BOOL_DOMAIN,
    defaultValue: false,
    proxyProjected: true,
    proxyPath: ["contextManagement", "responses"],
  },
  {
    key: "proxy.responses.websearch",
    scope: "profile-default",
    describe: "Responses API web search",
    ...BOOL_DOMAIN,
    proxyDefault: true,
    proxyPath: ["useResponsesApiWebSearch"],
  },
  {
    key: "proxy.responses.websocket",
    scope: "profile-default",
    describe: "Responses API over WebSocket",
    ...BOOL_DOMAIN,
    proxyDefault: true,
    proxyPath: ["useResponsesApiWebSocket"],
  },
  {
    key: "proxy.small-model",
    scope: "profile-default",
    describe: "The proxy's small/fast model",
    ...MODEL_ID_DOMAIN,
    // Claude Code's warmup request lands on it through the proxy's own translation, so any chat
    // model serves.
    catalogDefault: { alias: GPT_SMALL_ALIAS, wire: "any" },
    // The proxy keys its small model per provider; `copilot` is the one every daemon of ours runs.
    proxyPath: ["smallModels", "copilot"],
  },
  {
    key: "shell.launchers",
    scope: "global",
    describe: "Shell launcher functions",
    ...BOOL_DOMAIN,
    defaultValue: false,
    applyHint:
      "`agent profile env` defines them, so new shells pick a change up; the current one picks " +
      "up an ENABLE on the next `agent` command (a disable applies to new shells only).",
  },
  {
    key: "static-key",
    scope: "profile",
    describe: "Which configs bake the token",
    ...STATIC_KEY_DOMAIN,
    defaultValue: STATIC_KEY_DEFAULT,
    applyHint:
      `${WIRING_HINT}. ` +
      "A baked value does not follow a credential change: re-run the wiring after `agent auth`.",
  },
  {
    key: "update.auto",
    scope: "global",
    describe: "Daily self-update at start",
    ...BOOL_DOMAIN,
    defaultValue: false,
    applyHint:
      "Applies at the next `agent start` (checked once a day); `agent update` updates now, `agent update --auto-status` shows the last check.",
  },
  {
    key: "update.cooldown",
    scope: "global",
    describe: "Min release age in days",
    ...wholeNumberDomain(0, MAX_DAYS, "days"),
  },
  {
    key: "update.verify-provenance",
    scope: "global",
    describe: "Sigstore-verify updates",
    ...BOOL_DOMAIN,
    defaultValue: true,
    applyHint:
      "Applies to the next `agent update` / autoupdate run; `agent update --no-verify` skips a single run.",
  },
] as const satisfies readonly ConfigKeyDef[];

type RegistryEntry = (typeof CONFIG_REGISTRY_LITERAL)[number];

type TotalOverConfigKeys<Pin extends { [K in ConfigKey]: K }> = Pin;

/** Every ConfigValueTypes key is optional in the stores, so a key omitted from the registry would
 *  still compile: written by set() yet silently stripped by CONFIG_SCHEMA on every read. This pin
 *  names the omission. */
type _RegistryIsTotalOverConfigKeys = TotalOverConfigKeys<{ [K in RegistryEntry["key"]]: K }>;

export const CONFIG_REGISTRY: readonly ConfigKeyDef[] = CONFIG_REGISTRY_LITERAL;

// --- the two maps, typed from the registry's scopes ---------------------------------------

type KeysOfScope<S extends ConfigScope> = Extract<RegistryEntry, { scope: S }>["key"];
type ProfileKey = KeysOfScope<"profile">;
type ProfileDefaultKey = KeysOfScope<"profile-default">;
export type GlobalKey = KeysOfScope<"global">;
/** What the global map may hold: never a profile key. */
export type GlobalMapKey = GlobalKey | ProfileDefaultKey;
/** What a profile's section may hold: never a global key. */
export type ProfileMapKey = ProfileKey | ProfileDefaultKey;

export type GlobalConfigData = { [K in GlobalMapKey]?: ConfigValueTypes[K] };
export type ProfileConfigData = { [K in ProfileMapKey]?: ConfigValueTypes[K] };

/** The groups that hold a profile-default key, as the registry's scopes say. */
type ProfileDefaultGroup = GroupOf<ProfileDefaultKey>;

/** What reads a profile-default group's value, said after "read by" in `get <key>`. Total over those groups: a new one names its reader or does not compile. */
const PROFILE_DEFAULT_CONSUMERS: Record<ProfileDefaultGroup, string> = {
  antigravity: "each profile's Antigravity rendering",
  grok: "each profile's Grok model tables",
  opencode: "each profile's OpenCode provider entry",
  probe: "each profile's Direct probe",
  proxy: "each profile's daemon",
};

function isProfileDefaultGroup(group: ConfigGroup): group is ProfileDefaultGroup {
  return group in PROFILE_DEFAULT_CONSUMERS;
}

/** The shared defaults as `agent config --help` names them, alphabetical: a group whose every key
 *  is shared as `<group>.*`, else each shared key by name (`grok.models` beside the global `grok.enabled`). */
export function sharedDefaultNames(): string[] {
  const names = new Set<string>();
  for (const def of CONFIG_REGISTRY) {
    if (def.scope !== "profile-default") continue;
    const group = configGroup(def.key);
    const wholeGroup = CONFIG_REGISTRY.every(
      (other) => configGroup(other.key) !== group || other.scope === "profile-default",
    );
    names.add(wholeGroup ? `${group}.*` : def.key);
  }
  return [...names].sort();
}

// --- registry lookups --------------------------------------------------------------------

/** The two Codex-home keys, folded ONCE for the derivation (src/harness/codex/home.ts) and the
 *  settings-import plan, which resolves them from the bundle before the store is replaced. */
export interface CodexHomePrefs {
  /** The `codex.home` path; null for `auto` or unset, when the derivation starts at ~/.codex. */
  explicit: string | null;

  /** The `codex.host` farm is in effect; always false on Windows, whatever a bundle imported: no POSIX symlinks. */
  hostFarm: boolean;
}

export function codexHomePrefsFor(
  stored: Pick<GlobalConfigData, "codex.home" | "codex.host">,
  platform: NodeJS.Platform = process.platform,
): CodexHomePrefs {
  const home = stored["codex.home"];
  return {
    explicit: home === undefined || home.toLowerCase() === CODEX_HOME_AUTO ? null : home,
    hostFarm: platform !== "win32" && (stored["codex.host"] ?? configDefaultBoolean("codex.host")),
  };
}

export function configKeyDef(key: string): ConfigKeyDef | undefined {
  return CONFIG_REGISTRY.find((d) => d.key === key.trim());
}

/** For a typed key: the totality pin above proves the entry exists. */
export function registryEntry(key: ConfigKey): ConfigKeyDef {
  const def = configKeyDef(key);
  if (def === undefined) throw new Error(`config key '${key}' is not in the registry`);
  return def;
}

export function configScope(key: ConfigKey): ConfigScope {
  return registryEntry(key).scope;
}

/** What reads a profile-default key's value for a profile; undefined for a key of another scope. */
export function profileDefaultConsumer(key: ConfigKey): string | undefined {
  if (registryEntry(key).scope !== "profile-default") return undefined;
  const group = configGroup(key);
  return isProfileDefaultGroup(group) ? PROFILE_DEFAULT_CONSUMERS[group] : undefined;
}

/** A key a daemon reads only when it launches (projected into its config.json, or read at start),
 *  so a stored value reaches a running daemon at its next start: the restart hint of `set`, the
 *  restart note of the listing, and the "applies" line of `get <key>`. */
export function daemonReadsAtLaunch(def: ConfigKeyDef): boolean {
  return isProxyProjected(def) || def.restartToApply === true;
}

export function isGlobalMapKey(key: ConfigKey): key is GlobalMapKey {
  return configScope(key) !== "profile";
}

export function isProfileMapKey(key: ConfigKey): key is ProfileMapKey {
  return configScope(key) !== "global";
}

/** A missing or non-numeric entry is a programmer error. */
export function configDefaultNumber(key: ConfigKey): number {
  const value = configDefaultValue(registryEntry(key));
  if (typeof value !== "number") {
    throw new Error(`config key '${key}' has no numeric built-in default`);
  }
  return value;
}

export function configDefaultBoolean(key: ConfigKey): boolean {
  const value = configDefaultValue(registryEntry(key));
  if (typeof value !== "boolean") {
    throw new Error(`config key '${key}' has no boolean built-in default`);
  }
  return value;
}
