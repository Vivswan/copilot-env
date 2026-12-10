// The Grok wiring inspector: the inverse of config.ts's write contract, so `agent health`,
// `agent profile check --grok`, the route decision, the `gk` start, and the live start share one
// classification. Two files make the wiring: grok's config.toml, where the managed `[model.<id>]`
// tables and the `[models]` selection live, and the profile's rendered env (env.ts), which
// carries the credential value the tables name.

import { directOverlay } from "../../copilot/direct_pair.ts";
import { INTEGRATION_ID_HEADER, isDirectBaseUrl } from "../../copilot/integration_identity.ts";
import type { TextReadResult } from "../../lib/fs/facade.ts";
import * as fs from "../../lib/fs/facade.ts";
import { isRecord } from "../../lib/text/json.ts";
import { isTomlTable, parseToml } from "../../lib/text/toml.ts";
import {
  copilotApiResolvePort,
  matchesProxyOrigin,
  parseLoopbackProxyUrl,
} from "../../proxy/port.ts";
import { CopilotEnvState } from "../../store/env_state.ts";
import type { Profile } from "../../store/profile.ts";
import { readTomlConfig } from "../toml_config.ts";
import type { PickerWire } from "../wiring/picker.ts";
import { GROK_API_KEY_ENV, type GrokEnv, type GrokEnvRead, readGrokEnv } from "./env.ts";
import { grokConfigPath, grokEnvPath, grokHomeFor } from "./paths.ts";

/** The table every model table sits under (grok's own name). */
export const MODEL_TABLES_KEY = "model";

/** The selection table (grok's own name). */
export const MODELS_KEY = "models";

/** The `[models]` roles the wiring pins to a picker id: the turn's model, and the session-title call, which otherwise goes to the profile's endpoint as grok's built-in `grok-4.6` and fails. */
export const MODELS_ROLES = ["default", "session_summary"] as const;

export type ModelsRole = (typeof MODELS_ROLES)[number];

/** grok's `api_backend` name per Copilot wire (grok 1.0.106): the chat-completions wire, which a
 *  table naming no backend also runs, and the responses wire. grok posts `<base_url>/chat/completions`
 *  or `<base_url>/responses` with the base_url as written (a listener, 2026-12-10), so the two
 *  share one base_url form. */
export const GROK_API_BACKENDS: Readonly<Record<PickerWire, string>> = {
  chat: "chat_completions",
  responses: "responses",
};

/** The one header that displaces the rendered bearer: an `Authorization` (any case) under a
 *  table's or the global `[models]` `extra_headers` replaces it outright (grok 1.0.106); one under
 *  `env_http_headers` is read the same way whatever its variable holds, a conservative reading.
 *  Other credential-looking headers (`X-Api-Key`) ride beside the bearer and keep it. */
function isAuthorizationHeader(name: string): boolean {
  return name.toLowerCase() === "authorization";
}

/** A `[models] disabled_models` entry as grok matches it (1.0.106, a globset): `*` for any run of
 *  characters and `?` for one, against a table's key and its `model` id. */
function globMatches(pattern: string, value: string): boolean {
  const literal = (part: string): string =>
    part
      .split("?")
      .map((piece) => piece.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(".");
  return new RegExp(`^${pattern.split("*").map(literal).join(".*")}$`).test(value);
}

/** THE one way a base_url reaches a report, text or JSON: a strict URL parse, `http:` or `https:`
 *  alone, then `origin + pathname`. For those two schemes the URL standard makes origin + pathname
 *  exactly scheme, host, port, and path, so no shape can carry userinfo, a query, or a fragment
 *  through; every other scheme (`blob:` wraps an inner URL in its pathname, `ftp:`, `ws:`), and
 *  text no parser takes, prints `<unparseable base_url>`. */
export function displayUrl(url: string): string {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  if (parsed === null || !/^https?:$/.test(parsed.protocol)) return "<unparseable base_url>";
  return `${parsed.origin}${parsed.pathname}`;
}

/** Minted with providerMode by inspectGrokWiring so consumers switch on it instead of re-deriving.
 *    "custom"          -> `[models] default` names a model copilot-env does not manage
 *    "table"           -> the selected managed table would not reach Copilot through our credential
 *                         (an `api_key` or a credential header, which grok sends instead; another
 *                         backend; a base_url neither a Copilot host nor the daemon); `issue` says which
 *    "disabled"        -> `[models] disabled_models` lists the selected id: grok refuses the model
 *    "malformed"       -> config.toml is present but not valid TOML
 *    "read-error"      -> config.toml exists but could not be read
 *    "env-malformed"   -> the rendered env file is not a rendering of ours (an empty value included)
 *    "env-read-error"  -> the rendered env file exists but could not be read */
type GrokOtherReason =
  | "custom"
  | "table"
  | "disabled"
  | "malformed"
  | "read-error"
  | "env-malformed"
  | "env-read-error";

/** Discriminated on providerMode, like Antigravity's. `wired` is computed here, in the owner: the
 *  selected table is managed, reads our credential, posts on a backend of ours, and sends to a
 *  Copilot host (direct) or the daemon (proxy). The credential is the rendering: `static` while the
 *  env file holds it, `none` while config.toml is wired and the file is gone.
 *    models          -> the managed tables' ids in file order (the picker); empty is a broken grok;
 *                       defaultModel and sessionSummary the two roles as written, sessionSummaryTable
 *                       whether a `[model.<id>]` of anyone's sits under the title role
 *    selected        -> the table judged: the caller's selection (`-m`, GROK_DEFAULT_MODEL), else the default
 *    baseUrlMatches  -> the selected table sends to THIS profile's route (any Copilot host while the slot holds none)
 *    integrationId   -> direct: the selected table's `Copilot-Integration-Id`; issue -> the "table" clause */
export type GrokWiringStatus =
  | {
      providerMode: "direct" | "proxy";
      wired: true;
      otherReason: null;
      issue: null;
      credential: "static" | "none";
      baseUrl: string;
      baseUrlMatches: boolean;
      integrationId: string | null;
      models: string[];
      defaultModel: string | null;
      selected: string;
      sessionSummary: string | null;
      sessionSummaryTable: boolean;
      env: GrokEnv | null;
    }
  | {
      providerMode: "none";
      wired: false;
      otherReason: null;
      issue: null;
      credential: "static" | "none";
      baseUrl: null;
      baseUrlMatches: false;
      integrationId: null;
      models: string[];
      defaultModel: string | null;
      selected: string | null;
      env: GrokEnv | null;
    }
  | {
      providerMode: "other";
      wired: false;
      otherReason: GrokOtherReason;
      issue: string | null;
      credential: null;
      baseUrl: string | null;
      baseUrlMatches: false;
      integrationId: null;
      models: string[];
      defaultModel: string | null;
      selected: string | null;
      env: null;
    };

/** The ids a status names: the picker, the file's selection, and the table judged. */
interface NamedIds {
  models: string[];
  defaultModel: string | null;
  selected: string | null;
}

/** One managed table as the file holds it, by the marker every table of ours carries (`env_key`
 *  naming our variable); the ledger, not this marker alone, decides what a take-back removes. */
export interface ManagedGrokTable {
  id: string;
  table: Record<string, unknown>;
}

/** The managed tables in file order, which is the picker's order. */
export function managedGrokTables(doc: Record<string, unknown>): ManagedGrokTable[] {
  const tables = doc[MODEL_TABLES_KEY];
  if (!isTomlTable(tables)) return [];
  const out: ManagedGrokTable[] = [];
  for (const [id, table] of Object.entries(tables)) {
    if (isTomlTable(table) && table.env_key === GROK_API_KEY_ENV) out.push({ id, table });
  }
  return out;
}

/** `[models] <role>` as a string, or null when absent or not one. */
export function modelsRole(doc: Record<string, unknown>, role: ModelsRole): string | null {
  const models = doc[MODELS_KEY];
  const value = isTomlTable(models) ? models[role] : undefined;
  return typeof value === "string" ? value : null;
}

/** Whether `[models] disabled_models` (grok's own list of globs over the ids it refuses to run,
 *  1.0.106) names the selected table by its key or its `model` id. */
function isDisabled(
  doc: Record<string, unknown>,
  selected: string,
  table: Record<string, unknown>,
): boolean {
  const models = doc[MODELS_KEY];
  const value = isTomlTable(models) ? models.disabled_models : undefined;
  if (!Array.isArray(value)) return false;
  const ids = [selected, ...(typeof table.model === "string" ? [table.model] : [])];
  return value.some(
    (pattern) => typeof pattern === "string" && ids.some((id) => globMatches(pattern, id)),
  );
}

/** The global `[models] extra_headers` table, which grok lays under every table's own. */
function globalHeaders(doc: Record<string, unknown>): Record<string, unknown> {
  const models = doc[MODELS_KEY];
  const headers = isTomlTable(models) ? models.extra_headers : undefined;
  return isTomlTable(headers) ? headers : {};
}

/** The route a profile's wiring must send to, as the readers judge a table against it: the
 *  profile's daemon port, and the Copilot host in force (the `host` literal, else the slot's stored
 *  host; null while neither is known, or the store cannot answer a static reader). The identity's
 *  resolution plays no part: an unresolved `identity` never widens the destination check. */
export interface GrokRouteExpectation {
  port: number;
  directBaseUrl: string | null;
}

export function grokRouteExpectation(profile: Profile): GrokRouteExpectation {
  let directBaseUrl: string | null = null;
  try {
    directBaseUrl =
      directOverlay(profile).literal ??
      new CopilotEnvState().readProfileDirectPair(profile).host ??
      null;
  } catch {
    directBaseUrl = null;
  }
  return { port: Number(copilotApiResolvePort(profile)), directBaseUrl };
}

/** A config read parsed. An unreadable and an unparseable file end the classification each with
 *  its own GrokOtherReason, so the two stay apart. */
type ConfigRead =
  | { kind: "absent" }
  | { kind: "doc"; doc: Record<string, unknown> }
  | { kind: "read-error" }
  | { kind: "malformed" };

function parseConfigRead(read: TextReadResult): ConfigRead {
  if (read.kind === "absent") return { kind: "absent" };
  if (read.kind === "unreadable") return { kind: "read-error" };
  try {
    return { kind: "doc", doc: parseToml(read.text) };
  } catch {
    return { kind: "malformed" };
  }
}

function otherStatus(
  otherReason: GrokOtherReason,
  ids: NamedIds,
  baseUrl: string | null = null,
  issue: string | null = null,
): GrokWiringStatus {
  return {
    providerMode: "other",
    wired: false,
    otherReason,
    issue,
    credential: null,
    baseUrl,
    baseUrlMatches: false,
    integrationId: null,
    ...ids,
    env: null,
  };
}

function noneStatus(env: GrokEnv | null, ids: NamedIds): GrokWiringStatus {
  return {
    providerMode: "none",
    wired: false,
    otherReason: null,
    issue: null,
    credential: env === null ? "none" : "static",
    baseUrl: null,
    baseUrlMatches: false,
    integrationId: null,
    ...ids,
    env,
  };
}

/** The mode a managed table's base_url names, judged against the profile's route: the slot's
 *  Copilot host (any https origin while the slot holds none), or the daemon's OpenAI-wire base
 *  (`/v1`, under which grok posts `/v1/chat/completions` or `/v1/responses`) on the resolved port. */
function tableMode(
  url: string,
  expected: GrokRouteExpectation,
): { mode: "direct" | "proxy"; matches: boolean } | null {
  if (isDirectBaseUrl(url)) {
    return {
      mode: "direct",
      matches: expected.directBaseUrl === null || url === expected.directBaseUrl,
    };
  }
  if (parseLoopbackProxyUrl(url) !== null) {
    return { mode: "proxy", matches: matchesProxyOrigin(url, expected.port, "/v1") };
  }
  return null;
}

/** The `Copilot-Integration-Id` a table's extra_headers carry; null for none. */
function tableIntegrationId(
  table: Record<string, unknown>,
  global: Record<string, unknown>,
): string | null {
  const own = isRecord(table.extra_headers)
    ? table.extra_headers[INTEGRATION_ID_HEADER]
    : undefined;
  const id = typeof own === "string" && own !== "" ? own : global[INTEGRATION_ID_HEADER];
  return typeof id === "string" && id !== "" ? id : null;
}

/** The Authorization header `holder` carries under `section`, as spelled there, or null. */
function authorizationHeader(holder: Record<string, unknown>, section: string): string | null {
  const headers = holder[section];
  if (!isTomlTable(headers)) return null;
  return Object.keys(headers).find(isAuthorizationHeader) ?? null;
}

/** The wire a table's `api_backend` names: absent is grok's own default, the chat wire; null for
 *  a backend that is not one of ours (grok's `messages`, a typo). */
export function wireOfBackend(backend: unknown): PickerWire | null {
  if (backend === undefined) return "chat";
  const wires = Object.keys(GROK_API_BACKENDS) as PickerWire[];
  return wires.find((wire) => GROK_API_BACKENDS[wire] === backend) ?? null;
}

/** Why the selected managed table would not reach Copilot through our credential, or null.
 *  `global` is the `[models]` table, whose `extra_headers` lie under every table's own. */
function tableIssue(
  table: Record<string, unknown>,
  global: Record<string, unknown>,
): string | null {
  if (table.api_key !== undefined) {
    return "carries api_key, which grok takes ahead of the rendered credential";
  }
  const own = authorizationHeader(table, "extra_headers");
  if (own !== null)
    return `carries ${own} under extra_headers, which replaces the rendered credential`;
  const shared = Object.keys(global).find(isAuthorizationHeader);
  if (shared !== undefined) {
    return `sits under a [${MODELS_KEY}] extra_headers ${shared}, which replaces the rendered credential for every table`;
  }
  const mapped = authorizationHeader(table, "env_http_headers");
  if (mapped !== null) {
    return `maps ${mapped} under env_http_headers, read as replacing the rendered credential whatever the variable holds`;
  }
  if (wireOfBackend(table.api_backend) === null) {
    const ours = Object.values(GROK_API_BACKENDS)
      .map((name) => JSON.stringify(name))
      .join(" or ");
    return `api_backend is ${JSON.stringify(table.api_backend)}, not ${ours}`;
  }
  if (typeof table.base_url !== "string") return "has no base_url";
  return null;
}

/**
 * The verdict authorizes `--check`, the `gk` start, the live start, and the route, so a file that
 * exists but cannot be read is "other", never "none". config.toml decides first (the tables and
 * the selection are the wiring); the rendering then names the credential. A selection of a model
 * copilot-env does not manage is the user's ("other"); no managed table, or no selection, is an
 * unfinished wiring ("none"), the picker and the rendering reported so the rows can say which half
 * is missing. `selection` is the caller's effective model when grok will not run `[models]
 * default` (a `-m`, a GROK_DEFAULT_MODEL): the table judged is that one, which the caller has
 * already found among the picker's ids; the wiring's shape is still the file's selection.
 */
export function inspectGrokWiring(
  config: TextReadResult,
  env: GrokEnvRead,
  expected: GrokRouteExpectation,
  selection: string | null = null,
): GrokWiringStatus {
  const read = parseConfigRead(config);
  const bare: NamedIds = { models: [], defaultModel: null, selected: selection };
  if (read.kind === "read-error") return otherStatus("read-error", bare);
  if (read.kind === "malformed") return otherStatus("malformed", bare);
  const doc = read.kind === "doc" ? read.doc : {};
  const managed = managedGrokTables(doc);
  const defaultModel = modelsRole(doc, "default");
  const selected = selection ?? defaultModel;
  const ids: NamedIds = { models: managed.map((entry) => entry.id), defaultModel, selected };
  if (env.kind === "unreadable") return otherStatus("env-read-error", ids);
  if (env.kind === "malformed") return otherStatus("env-malformed", ids);
  const rendering = env.kind === "env" ? env.env : null;
  // No managed table is the empty picker whatever the selection says; no selection at all (no
  // file default, nothing explicit) is the unfinished wiring. An explicit selection needs no
  // file default: the table grok will run is the one judged.
  if (ids.models.length === 0 || selected === null) return noneStatus(rendering, ids);
  const table = managed.find((entry) => entry.id === selected);
  if (table === undefined) return otherStatus("custom", ids);
  if (isDisabled(doc, selected, table.table)) return otherStatus("disabled", ids);
  return judgeSelected(table.table, {
    ...ids,
    selected,
    rendering,
    expected,
    global: globalHeaders(doc),
    sessionSummary: modelsRole(doc, "session_summary"),
    sessionSummaryTable: namesAnyTable(doc, modelsRole(doc, "session_summary")),
  });
}

/** Whether `id` is a `[model.<id>]` table in the file, ours or the user's (null: no id). */
function namesAnyTable(doc: Record<string, unknown>, id: string | null): boolean {
  const tables = doc[MODEL_TABLES_KEY];
  return id !== null && isTomlTable(tables) && isTomlTable(tables[id]);
}

/** The selected managed table's verdict: wired in the mode its base_url names, or "table" with
 *  the reason grok would not route through our credential. */
function judgeSelected(
  table: Record<string, unknown>,
  context: NamedIds & {
    selected: string;
    rendering: GrokEnv | null;
    expected: GrokRouteExpectation;
    global: Record<string, unknown>;
    sessionSummary: string | null;
    sessionSummaryTable: boolean;
  },
): GrokWiringStatus {
  const { models, defaultModel, selected, rendering, expected } = context;
  const ids: NamedIds = { models, defaultModel, selected };
  const issue = tableIssue(table, context.global);
  const url = typeof table.base_url === "string" ? table.base_url : null;
  if (issue !== null) return otherStatus("table", ids, url, issue);
  const mode = url === null ? null : tableMode(url, expected);
  if (url === null || mode === null) {
    const why = "base_url is neither a Copilot host nor the daemon";
    return otherStatus("table", ids, url, why);
  }
  return {
    providerMode: mode.mode,
    wired: true,
    otherReason: null,
    issue: null,
    credential: rendering === null ? "none" : "static",
    baseUrl: url,
    baseUrlMatches: mode.matches,
    integrationId: mode.mode === "direct" ? tableIntegrationId(table, context.global) : null,
    models,
    defaultModel,
    selected,
    sessionSummary: context.sessionSummary,
    sessionSummaryTable: context.sessionSummaryTable,
    env: rendering,
  };
}

/** The two files a profile's wiring is read from, three-way each, through the facade, judged
 *  against the profile's own route. */
export function inspectGrokProfile(
  home: string,
  profile: Profile,
  expected: GrokRouteExpectation = grokRouteExpectation(profile),
  selection: string | null = null,
): { configPath: string; envPath: string; status: GrokWiringStatus } {
  const configPath = grokConfigPath(home);
  const envPath = grokEnvPath(profile);
  const status = inspectGrokWiring(
    fs.readTextResult(configPath),
    readGrokEnv(profile),
    expected,
    selection,
  );
  return { configPath, envPath, status };
}

/** The id the file's tables already send: the first managed table's `Copilot-Integration-Id`,
 *  null with none or with no table. The writer's quiet reuse re-renders with it, as it reuses the
 *  tables, and an explicit pass whose probe was inconclusive keeps it over the unverified default. */
export function storedGrokIdentity(doc: Record<string, unknown>): string | null {
  const headers = managedGrokTables(doc)[0]?.table.extra_headers;
  if (!isTomlTable(headers)) return null;
  const wanted = INTEGRATION_ID_HEADER.toLowerCase();
  const name = Object.keys(headers).find((header) => header.toLowerCase() === wanted);
  const value = name === undefined ? undefined : headers[name];
  return typeof value === "string" && value !== "" ? value : null;
}

/** The id `profile`'s tables send; null for none, no table, or a config that is absent,
 *  unparseable, or unreadable (readTomlConfig throws a read error raw, and a reader of a kept id
 *  never aborts its caller): what every reader of grok's identity keeps when Copilot does not
 *  answer (resolveHarnessDirectWiring's `keeps`). A read alone: the home through the pure path
 *  function and the file as it is, never the route expectation, which resolves (and may reserve)
 *  the profile's proxy port. */
export function renderedGrokIntegrationId(profile: Profile): string | null {
  try {
    const read = readTomlConfig(grokConfigPath(grokHomeFor(profile)));
    return read.kind === "ok" ? storedGrokIdentity(read.doc) : null;
  } catch {
    return null;
  }
}

/** An "other" verdict as every reader says it: the line, and the repair the rewire follows. The
 *  readers cannot say what grok would do through a file they could not read, so those arms name
 *  the file alone. */
export function grokOtherDetail(
  status: GrokWiringStatus & { providerMode: "other" },
  configPath: string,
  envPath: string,
): { line: string; repair: string } {
  switch (status.otherReason) {
    case "custom":
      return {
        line: `[${MODELS_KEY}] default = "${status.defaultModel}" names a model copilot-env does not manage: grok answers through it, not Copilot`,
        repair: `set [${MODELS_KEY}] default to one of the Copilot tables, or remove it, then`,
      };
    case "table":
      return {
        line: `the selected table [${MODEL_TABLES_KEY}.${status.selected}] ${status.issue}`,
        repair: `repair that table in ${configPath}, then`,
      };
    case "disabled":
      return {
        line: `[${MODELS_KEY}] disabled_models lists "${status.selected}", the selected table: grok refuses the model`,
        repair: `take it out of [${MODELS_KEY}] disabled_models in ${configPath}, then`,
      };
    case "malformed":
      return {
        line: "config.toml is present but not valid TOML",
        repair: `repair ${configPath}, then`,
      };
    case "read-error":
      return {
        line: "config.toml exists but could not be read",
        repair: `repair ${configPath}, then`,
      };
    case "env-malformed":
      return {
        line: "the env file is present but not a rendering of ours",
        repair: `remove ${envPath}, then`,
      };
    case "env-read-error":
      return {
        line: "the env file exists but could not be read",
        repair: `remove ${envPath}, then`,
      };
  }
}

/** The baked credential value of a rendering, for health's freshness compare alone: the status
 *  carries the env, so this reads it off the same parse and no report prints it. */
export function bakedGrokToken(status: GrokWiringStatus): string | null {
  return status.env === null ? null : status.env[GROK_API_KEY_ENV];
}
