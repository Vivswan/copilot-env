// The daemon's own `config.json` in a profile's home: the proxy's API keys (ProxyConfig) and the
// projection `agent start` lands in it from the preference store before launch. String literals
// here are external contracts (config-file keys, copilot-api model ids): never change them in a
// refactor.
import { randomBytes } from "node:crypto";
import { consola } from "consola";
import { type CatalogView, catalogModelPick } from "../copilot/models/models.ts";
import { isRecord } from "../lib/text/json.ts";
import {
  type CatalogDefault,
  CONFIG_REGISTRY,
  type ConfigKey,
  type ConfigValue,
  isModelIdKey,
  isProxyProjected,
  type ProjectedConfigKeyDef,
  type ProxyConfigPath,
} from "../store/config_registry.ts";
import {
  CopilotEnvConfig,
  type CopilotEnvConfigData,
  configSetCommand,
  isStoredSource,
  resolveSettingIn,
} from "../store/env_config.ts";
import { ensureDict, JsonStore } from "../store/json_store.ts";
import { CopilotApiPaths } from "../store/paths.ts";
import type { Profile } from "../store/profile.ts";

/**
 * The daemon's `config.json`: a JsonStore (the daemon writes it too, whole bytes by rename) plus
 * the API-key bookkeeping the admin client and the baked static-key wiring read.
 */
export class ProxyConfig extends JsonStore {
  /** Absent at construction = the effective home's proxy config.json (CopilotApiPaths). */
  constructor(path: string = new CopilotApiPaths().configFile) {
    super(path);
  }

  /** The proxy config for `profile`'s daemon home (null = the effective home). */
  static forProfile(profile: Profile): ProxyConfig {
    return new ProxyConfig(new CopilotApiPaths(profile).configFile);
  }

  private generateToken(): string {
    return randomBytes(32).toString("hex");
  }

  /** The plain load() flatten is safe here: it feeds only the ensure* fast paths, whose slow path
   *  re-checks inside update(). */
  private readAuth(): Record<string, unknown> | null {
    const auth = this.load().auth;
    return isRecord(auth) ? auth : null;
  }

  /** The daemon's first API key, or null when none was ever minted. Read-only and SILENT: health
   *  compares a baked static key against it, and load()'s diagnostics would quote this file's
   *  contents (the key itself) into the log; an unreadable or unparseable file reads null. */
  apiKey(): string | null {
    const read = this.read();
    if (read.kind !== "doc") return null;
    const auth = read.data.auth;
    const keys = isRecord(auth) ? auth.apiKeys : undefined;
    if (Array.isArray(keys) && keys.length > 0 && keys[0]) return String(keys[0]);
    return null;
  }

  ensureApiKey(): string {
    const existing = this.apiKey();
    if (existing !== null) return existing;
    // Generated INSIDE update() with a re-check, so two concurrent creators that both saw "missing"
    // converge on ONE key (a holder past the lock's wait is a LockBusyError, never a second creator).
    let result = "";
    this.update((d) => {
      const authBlock = ensureDict(d, "auth");
      const keys: unknown[] = Array.isArray(authBlock.apiKeys) ? [...authBlock.apiKeys] : [];
      const existing = keys.find((k) => typeof k === "string" && k);
      if (existing) {
        result = String(existing);
      } else {
        result = this.generateToken();
        keys.push(result);
      }
      authBlock.apiKeys = keys;
    });
    return result;
  }

  /** The daemon rejects every `/admin/*` request without this key. */
  ensureAdminApiKey(): string {
    const auth = this.readAuth();
    if (auth && typeof auth.adminApiKey === "string" && auth.adminApiKey) {
      return auth.adminApiKey;
    }
    // Generated INSIDE update() with a re-check: adminApiKey is a single value, so two concurrent
    // creators must not each overwrite it and hand back a token the other clobbered.
    let result = "";
    this.update((d) => {
      const authBlock = ensureDict(d, "auth");
      if (typeof authBlock.adminApiKey === "string" && authBlock.adminApiKey) {
        result = authBlock.adminApiKey;
      } else {
        result = this.generateToken();
        authBlock.adminApiKey = result;
      }
    });
    return result;
  }
}

/** Merges into existing nested records so sibling keys the daemon owns (`contextManagement.messages`)
 *  survive; a non-record in the way is replaced. */
function setProxyConfigValue(
  doc: Record<string, unknown>,
  path: ProxyConfigPath,
  value: ConfigValue,
): void {
  const [head, ...rest] = path;
  let node = doc;
  let leaf = head;
  for (const key of rest) {
    node = ensureDict(node, leaf);
    leaf = key;
  }
  node[leaf] = value;
}

/** A missing or non-record parent means nothing of ours can be there; parents are never created or pruned. */
function deleteProxyConfigValue(doc: Record<string, unknown>, path: ProxyConfigPath): void {
  const [head, ...rest] = path;
  let node = doc;
  let leaf = head;
  for (const key of rest) {
    const child = node[leaf];
    if (!isRecord(child)) return;
    node = child;
    leaf = key;
  }
  delete node[leaf];
}

/** The alias a model key resolved once the daemon's catalog was read (the built-in default's, or
 *  a stored one) and how: `alias` its own target, `fallback` the cheapest model serving the key's
 *  wire, both with the model in the entry's `value`; `none` nothing usable listed, the path
 *  cleared so the proxy's own default stands. `agent start` tells a fallback and a miss; the alias
 *  table it prints shows the rest. */
interface CatalogLanding<Source extends "alias" | "fallback" | "none"> {
  alias: string;
  source: Source;
}

/** One projected path, as it lands. A `value` of undefined CLEARS the path so the proxy's own
 *  default stands: an opt-in key with nothing stored, a catalog default with no catalog yet, or a
 *  model key whose catalog read resolved nothing usable. */
export type ProjectedProxyEntry =
  | { key: ConfigKey; path: ProxyConfigPath; value: ConfigValue | undefined; landing?: undefined }
  | {
      key: ConfigKey;
      path: ProxyConfigPath;
      value: string;
      landing: CatalogLanding<"alias" | "fallback">;
    }
  | { key: ConfigKey; path: ProxyConfigPath; value: undefined; landing: CatalogLanding<"none"> };

/** A stored model id is the user's and lands as stored, listed or not. A stored ALIAS lands its
 *  target once the catalog is known: the proxy maps `alphaSearchModel` and the Messages route's
 *  `claudeAutoModel` itself and sends the other paths raw, so the word would otherwise reach
 *  Copilot. Before launch, and when the catalog resolves it to nothing, it rides as stored. */
function storedModelEntry(
  key: ConfigKey,
  path: ProxyConfigPath,
  stored: string,
  catalog: CatalogView | null,
): ProjectedProxyEntry {
  const target = catalog?.aliases[stored];
  if (target === undefined) return { key, path, value: stored };
  return { key, path, value: target, landing: { alias: stored, source: "alias" } };
}

/** A catalog default's entry: cleared before launch (no catalog), else what the catalog resolves. */
function catalogDefaultEntry(
  key: ConfigKey,
  path: ProxyConfigPath,
  spec: CatalogDefault,
  catalog: CatalogView | null,
): ProjectedProxyEntry {
  if (catalog === null) return { key, path, value: undefined };

  const pick = catalogModelPick(catalog, spec.alias, spec.wire);
  if (pick === null) {
    return { key, path, value: undefined, landing: { alias: spec.alias, source: "none" } };
  }
  return { key, path, value: pick.model, landing: { alias: spec.alias, source: pick.source } };
}

/** One projected key's entry as it resolves for `profile`, by the registry's three projection
 *  shapes: a forced key always has a value, an opt-in key only a stored one, and a catalog default
 *  what the catalog resolves. A stored value on any model-id key goes through storedModelEntry. */
function projectedEntryFor(
  def: ProjectedConfigKeyDef,
  data: CopilotEnvConfigData,
  profile: Profile,
  catalog: CatalogView | null,
): ProjectedProxyEntry {
  const { key, proxyPath: path } = def;
  const resolved = resolveSettingIn(data, key, { profile });
  const stored = isStoredSource(resolved.source) ? resolved.value : undefined;
  if (isModelIdKey(def) && typeof stored === "string") {
    return storedModelEntry(key, path, stored, catalog);
  }

  if (def.proxyDefault !== undefined) return { key, path, value: stored ?? def.proxyDefault };
  if (def.proxyProjected === true) return { key, path, value: stored };
  return catalogDefaultEntry(key, path, def.catalogDefault, catalog);
}

/** What `agent start` lands in `profile`'s daemon config.json (applyDefaultConfig below): one
 *  entry per projected key, each as it resolves FOR THAT PROFILE (resolveSettingIn's precedence).
 *  Before launch no catalog is known; once the daemon is up its own model list comes as
 *  `catalog`. Lives here, not in the store: the store sits in the daemon shims' import closure
 *  and the catalog picks must not. */
export function projectedProxyConfig(
  profile: Profile,
  config: CopilotEnvConfig = new CopilotEnvConfig(),
  catalog: CatalogView | null = null,
): ProjectedProxyEntry[] {
  const data = config.read();
  return CONFIG_REGISTRY.filter(isProxyProjected).map((def) =>
    projectedEntryFor(def, data, profile, catalog),
  );
}

/** `catalog` is the daemon's own model list once it is up: the post-launch pass renders the same
 *  projection with each catalog default resolved (CatalogLanding), and the model-mappings POST
 *  that follows reloads the daemon's config. Returns what landed. */
export function applyDefaultConfig(
  profile: Profile,
  paths: CopilotApiPaths,
  envConfig: CopilotEnvConfig = new CopilotEnvConfig(),
  catalog: CatalogView | null = null,
): ProjectedProxyEntry[] {
  // The projected preferences are static defaults the daemon reads at startup with no admin REST
  // endpoint, so they go into config.json before launch (model aliases are pushed live instead),
  // resolved for THIS daemon's profile. Every projected path lands on every start: set as it
  // resolves, cleared while its opt-in key is unset or its catalog default has nothing to land, so
  // `agent config unset` reverts the daemon to the proxy's own default. The daemon's config.json
  // is an output: a value at one of our paths is re-rendered from the store whoever wrote it, and
  // the daemon's own keys are never touched.
  const config = new ProxyConfig(paths.configFile);
  const entries = projectedProxyConfig(profile, envConfig, catalog);
  config.update((d) => {
    for (const entry of entries) {
      if (entry.value === undefined) deleteProxyConfigValue(d, entry.path);
      else setProxyConfigValue(d, entry.path, entry.value);
    }
  });
  // Without an admin key the live `/admin/config/model-mappings` route (syncModelAliases) 401s.
  config.ensureAdminApiKey();
  return entries;
}

/** Each model key whose alias did not land its own target, said once per start: the key itself
 *  stays as it is (so `agent config` still shows the alias), and this line is where the daemon's
 *  actual model is told, with the set command for `profile`'s own key. A clean resolution is
 *  silent: the alias table that follows shows it. */
export function reportCatalogLandings(
  entries: readonly ProjectedProxyEntry[],
  profile: Profile,
): void {
  for (const entry of entries) {
    if (entry.landing === undefined || entry.landing.source === "alias") continue;

    const { key, landing } = entry;
    const miss = `${key}: ${landing.alias} has no match this key can use in this daemon's catalog`;
    const repair = `until \`${configSetCommand(key, "<model>", profile)}\` names one.`;
    if (landing.source === "fallback") {
      consola.info(`${miss}; using ${entry.value} (the cheapest this key can use) ${repair}`);
    } else {
      consola.info(`${miss}, and nothing it lists fits; the proxy's own default stands ${repair}`);
    }
  }
}

/**
 * The floated proxy re-adds any MISSING default extraPrompt key on every config reload
 * (`mergeDefaultConfig`), so an empty or absent map is futile; every key the daemon has already
 * written is blanked instead, and discovering the set at runtime survives new default prompts. Must
 * run after the daemon is up (config.json then holds the full default set) and before the
 * model-mappings POST, whose reloadConfig() applies the blanks.
 */
export function disableExtraPrompts(config: ProxyConfig): void {
  config.update((d) => {
    const current = d.extraPrompts;
    const blanked: Record<string, string> = {};
    if (isRecord(current)) {
      for (const key of Object.keys(current)) {
        blanked[key] = "";
      }
    }
    d.extraPrompts = blanked;
  });
}
