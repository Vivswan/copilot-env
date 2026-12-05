// The daemon's own `config.json` in a profile's home: the proxy's API keys (ProxyConfig) and the
// projection `agent start` lands in it from the preference store before launch. String literals
// here are external contracts (config-file keys, copilot-api model ids): never change them in a
// refactor.
import { randomBytes } from "node:crypto";
import { consola } from "consola";
import { type AvailableModel, catalogModelPick } from "../copilot/models/models.ts";
import { isRecord } from "../lib/text/json.ts";
import {
  type CatalogFallback,
  CONFIG_REGISTRY,
  type ConfigKey,
  type ConfigValue,
  type ProxyConfigPath,
} from "../store/config_registry.ts";
import {
  CopilotEnvConfig,
  configSetCommand,
  isStoredSource,
  resolveSettingIn,
  type SettingSource,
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

/** One projected path, as it lands. A `value` of undefined is an opt-in key with nothing stored: the
 *  path is CLEARED so the proxy's own default stands, whatever a previous start wrote there. In the
 *  second arm `value` is the catalog's pick (CatalogFallback) over the built-in model default in
 *  `replaced`, which the catalog given lacked. */
export type ProjectedProxyEntry =
  | {
      key: ConfigKey;

      path: ProxyConfigPath;

      value: ConfigValue | undefined;

      replaced?: undefined;
    }
  | {
      key: ConfigKey;

      path: ProxyConfigPath;

      value: string;

      replaced: string;
    };

/** The catalog's model for a force-projected key, or null to keep the resolution: no catalog
 *  known, a stored value (the user's), a key with no fallback, or a default the catalog lists.
 *  A fallback key's value type is string (CatalogFallback's conditional); the check restates it. */
function catalogStandIn(
  fallback: CatalogFallback | undefined,
  source: SettingSource,
  value: ConfigValue,
  catalog: readonly AvailableModel[] | null,
): { value: string; replaced: string } | null {
  if (fallback === undefined || catalog === null || source !== "default") return null;
  if (typeof value !== "string") return null;

  const pick = catalogModelPick(catalog, value, fallback.wire);
  return pick === value ? null : { value: pick, replaced: value };
}

/** What `agent start` lands in `profile`'s daemon config.json (applyDefaultConfig below): one
 *  entry per projected key, each as it resolves FOR THAT PROFILE (resolveSettingIn's precedence).
 *  Before launch no catalog is known; once the daemon is up its own model list comes as
 *  `catalog`, and a model default it lacks is replaced (catalogStandIn). Lives here, not in the
 *  store: the store sits in the daemon shims' import closure and the catalog picks must not. */
export function projectedProxyConfig(
  profile: Profile,
  config: CopilotEnvConfig = new CopilotEnvConfig(),
  catalog: readonly AvailableModel[] | null = null,
): ProjectedProxyEntry[] {
  const data = config.read();
  const out: ProjectedProxyEntry[] = [];
  for (const def of CONFIG_REGISTRY) {
    if (def.proxyDefault !== undefined) {
      // Force-projected: the built-in default IS proxyDefault, so the resolution always has a value.
      const resolved = resolveSettingIn(data, def.key, { profile });
      const value = resolved.value ?? def.proxyDefault;
      const standIn = catalogStandIn(def.catalogFallback, resolved.source, value, catalog);
      if (standIn === null) out.push({ key: def.key, path: def.proxyPath, value });
      else out.push({ key: def.key, path: def.proxyPath, ...standIn });
    } else if (def.proxyProjected === true) {
      const resolved = resolveSettingIn(data, def.key, { profile });
      out.push({
        key: def.key,
        path: def.proxyPath,
        value: isStoredSource(resolved.source) ? resolved.value : undefined,
      });
    }
  }
  return out;
}

/** `catalog` is the daemon's own model list once it is up: the post-launch pass renders the same
 *  projection with the model defaults the catalog lacks replaced (CatalogFallback), and the
 *  model-mappings POST that follows reloads the daemon's config. Returns what landed. */
export function applyDefaultConfig(
  profile: Profile,
  paths: CopilotApiPaths,
  envConfig: CopilotEnvConfig = new CopilotEnvConfig(),
  catalog: readonly AvailableModel[] | null = null,
): ProjectedProxyEntry[] {
  // The projected preferences are static defaults the daemon reads at startup with no admin REST
  // endpoint, so they go into config.json before launch (model aliases are pushed live instead),
  // resolved for THIS daemon's profile. Every projected path lands on every start: set as it
  // resolves, cleared while its opt-in key is unset, so `agent config unset` reverts the daemon to
  // the proxy's own default. The daemon's config.json is an output: a value at one of our paths is
  // re-rendered from the store whoever wrote it, and the daemon's own keys are never touched.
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

/** Each model default the catalog's pick replaced, said once per start: the key itself stays at
 *  its default (so `agent config` still shows it), and this line is where the daemon's actual
 *  model is told. */
export function reportCatalogStandIns(entries: readonly ProjectedProxyEntry[]): void {
  for (const entry of entries) {
    if (entry.replaced === undefined) continue;
    consola.info(
      `${entry.key}: ${entry.replaced} is not in this daemon's catalog; using ${entry.value} ` +
        `(the cheapest it lists) until \`${configSetCommand(entry.key, "<model>")}\` names one.`,
    );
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
