// The Grok (`grok`) config writer: the `[model.<id>]` tables copilot-env manages in grok's
// config.toml, one per picker model, the `[models]` roles that select the first of them, and the
// credential value the tables name by `env_key`, rendered into the profile's env file (env.ts).
// grok 1.0.106 ran its `[auth_provider]` command in none of the probe's starts and `api_key` would
// bake the value into the user's file, so every table reads the value from the start's environment.
// A table's `reasoning_efforts` rows are the efforts Copilot's catalog lists for its model, so
// grok's effort menu offers what the route accepts and nothing it refuses.
//
//   <GROK_HOME>/config.toml                  [model.<id>] per picker model, [models] default and
//                                            session_summary = the first; the rest is the user's
//   <copilot-env home>/grok/<name>.env.json  COPILOT_ENV_GROK_API_KEY = the credential value
import {
  DEFAULT_COPILOT_API_BASE,
  directClientHeaders,
  type IdentityAndHost,
} from "../../copilot/integration_identity.ts";
import { canonicalPath } from "../../lib/fs/canonical_path.ts";
import * as fs from "../../lib/fs/facade.ts";
import { displayUrl } from "../../lib/net/display_url.ts";
import type { Fetch } from "../../lib/net/fetch.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { dottedKey, type NonEmpty, nonEmpty } from "../../lib/text/json.ts";
import { isTomlTable, stringifyToml } from "../../lib/text/toml.ts";
import { copilotApiResolvePort, openaiBaseUrl } from "../../proxy/port.ts";
import { CopilotEnvConfig } from "../../store/env_config.ts";
import { type OwnedArtifact, OwnershipLedger } from "../../store/ownership.ts";
import { agentProfileVerbCommand, type Profile, type ProfileName } from "../../store/profile.ts";
import type { AlwaysStaticPolicy, ManagedWriteFor } from "../adapter.ts";
import {
  readTomlConfig,
  saveTomlConfig,
  stripTomlTableKeys,
  type TomlTableKeys,
  writeTomlTableKeys,
} from "../toml_config.ts";
import { reservePlannedPort } from "../wiring/credential.ts";
import {
  type DirectIdentityRefusal,
  type DirectWriteIdentity,
  directWriteIdentity,
} from "../wiring/direct.ts";
import {
  MCP_SERVER_TABLE,
  mcpTomlEnvSecretLeaves,
  settleTomlMcpServers,
} from "../wiring/mcp_toml_file.ts";
import {
  barePickerModel,
  type CatalogAccess,
  configuredPicker,
  type PickerModel,
  proxyCatalogAccess,
  resolvePicker,
} from "../wiring/picker.ts";
import { reportRendering, unfilledPickerLine } from "../wiring/rendering.ts";
import { GROK_API_KEY_ENV, readGrokEnv, renderGrokEnv, writeGrokEnv } from "./env.ts";
import {
  GROK_API_BACKENDS,
  type GrokWire,
  MODEL_TABLES_KEY,
  MODELS_KEY,
  MODELS_ROLES,
  type ModelsRole,
  managedGrokTables,
  modelsRole,
  storedGrokIdentity,
  wireOfBackend,
} from "./inspect.ts";
import { GROK_MCP_FILE } from "./mcp_registration.ts";
import { GROK_PICKER_WIRES, grokPickerReadiness } from "./models.ts";
import {
  defaultGrokHome,
  grokConfigPath,
  grokEnvPath,
  grokHomeFor,
  grokProfileHome,
} from "./paths.ts";

// Narration goes to stderr; stdout is the `--check` report's.
const logger = createStderrLogger();

/** From grok's shipped user guide (05-configuration.md); each dependent stream named too. */
export const GROK_TELEMETRY_OFF: TomlTableKeys = {
  features: { telemetry: false, feedback: false },
  diagnostics: { error_reporting: false },
  telemetry: { mixpanel_enabled: false, trace_upload: false },
};

/** The ledger kind of the managed tables (the ledger's JSON key: never rename); one path per table (tableClaimPath). */
export const GROK_TABLES_CLAIM: OwnedArtifact = { key: "grokModelTables" };

/** The ledger kind of the `[models]` roles WE set (never rename); one path per role, the value we wrote in it (roleClaimPath), so a role the user re-pointed reads as theirs. */
export const GROK_MODELS_CLAIM: OwnedArtifact = { key: "grokModelsKeys" };

/** The ledger kind of the switches a pass changed (never rename); one path per key. */
export const GROK_SWITCHES_CLAIM: OwnedArtifact = { key: "grokTelemetrySwitches" };

/** The ledger path of one table in one config file: the file as the filesystem reaches it
 *  (canonicalPath, so a relative, re-cased, or symlink-alias spelling of one home claims the same
 *  file), then the table's TOML header. Every claim path, recorded or looked up, is built here, in
 *  roleClaimPath, or in switchClaimPath. */
export function tableClaimPath(configPath: string, id: string): string {
  return `${canonicalPath(configPath)} [${MODEL_TABLES_KEY}.${id}]`;
}

/** The ledger path of one `[models]` role in one config file, carrying the value we wrote. */
export function roleClaimPath(configPath: string, role: ModelsRole, id: string): string {
  return `${roleClaimPrefix(configPath, role)}${JSON.stringify(id)}`;
}

function roleClaimPrefix(configPath: string, role: ModelsRole): string {
  return `${canonicalPath(configPath)} [${MODELS_KEY}].${role} = `;
}

/** The ledger path of one telemetry switch (`table.key`) in one config file. */
export function switchClaimPath(configPath: string, key: string): string {
  return `${canonicalPath(configPath)} ${key}`;
}

/** `telemetry = "off"` is grok's documented string spelling of off: the user's opt-out stands. */
function grokHoldsOff(key: string, current: unknown, value: unknown): boolean {
  return current === value || (key === "features.telemetry" && current === "off");
}

/** The ids the ledger says WE set in `configPath`, renamed or deleted by hand since or not. */
function ownedTableIds(ledger: OwnershipLedger, configPath: string): string[] {
  const prefix = `${canonicalPath(configPath)} [${MODEL_TABLES_KEY}.`;
  return ledger
    .ownedPaths(GROK_TABLES_CLAIM)
    .filter((path) => path.startsWith(prefix) && path.endsWith("]"))
    .map((path) => path.slice(prefix.length, -1));
}

/** The value WE last wrote into `[models] <role>` of `configPath`, or null when we never set it
 *  (or released it to the user). */
function writtenRole(ledger: OwnershipLedger, configPath: string, role: ModelsRole): string | null {
  const prefix = roleClaimPrefix(configPath, role);
  const path = ledger.ownedPaths(GROK_MODELS_CLAIM).find((p) => p.startsWith(prefix));
  if (path === undefined) return null;
  try {
    const id: unknown = JSON.parse(path.slice(prefix.length));
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

/** Where a table sends grok: the Copilot host under the slot's identity, or the profile's daemon. */
export type GrokRoute =
  | { mode: "direct"; baseUrl: string; integrationId: string | null }
  | { mode: "proxy"; port: string };

/** The `base_url` a route bakes, one form for both backends: grok appends the backend's path
 *  (`/chat/completions`, `/responses`) to it as written, so the Copilot host is the bare origin and
 *  the daemon its OpenAI-wire base (`/v1`), which mounts both. */
function grokBaseUrl(route: GrokRoute): string {
  return route.mode === "direct" ? route.baseUrl : openaiBaseUrl(route.port);
}

/** The Direct client headers as grok takes them: THE header builder every Direct writer uses,
 *  without the User-Agent, which grok sends as its own (wiring/direct_user_agent.ts names it at
 *  request time). Pure, so the module's derived key sets cost no spawn at import. */
function directGrokHeaders(integrationId: string | null): Record<string, string> {
  return directClientHeaders(null, integrationId);
}

/** The `extra_headers` names the Direct route writes, lower-cased: a header merge takes these back and leaves every other entry (a user's `X-Request-Tags`, say) in place. */
const MANAGED_HEADER_NAMES: ReadonlySet<string> = new Set(
  Object.keys(directGrokHeaders("x")).map((name) => name.toLowerCase()),
);

/** The effort row flagged `default` where Copilot lists it: grok's own neutral level (the default of its effort enum). Without a flag grok defaults to the first row. */
const DEFAULT_REASONING_EFFORT = "medium";

/** A table's `reasoning_efforts` rows: one per effort Copilot lists for the model, in Copilot's
 *  order, each the `value` alone (grok fills the id and label from it), the default flagged on
 *  `medium` where listed, else on the first. Copilot refused an effort outside the list on every
 *  family probed but grok's own (a 400 naming the supported values, 2026-12-10), so nothing is
 *  added to it. */
function reasoningEffortRows(efforts: readonly string[]): Record<string, unknown>[] {
  const chosen = efforts.includes(DEFAULT_REASONING_EFFORT) ? DEFAULT_REASONING_EFFORT : efforts[0];
  return efforts.map((value) => (value === chosen ? { value, default: true } : { value }));
}

/** A picker model on a wire grok posts: the factory takes no messages-wire model. */
type GrokPickerModel = PickerModel & { wire: GrokWire };

/** One picker model's managed fields. `env_key` is the marker every table of ours carries
 *  (managedGrokTables); `api_backend` follows the model's wire; `context_window` and `name` ride
 *  only where the catalog listed them, and `reasoning_efforts` where it listed efforts (none
 *  listed: no rows, and the table declares no menu of its own). */
export function managedGrokTable(
  model: GrokPickerModel,
  route: GrokRoute,
): Record<string, unknown> {
  const table: Record<string, unknown> = { model: model.id };
  if (model.name !== null) table.name = model.name;
  table.base_url = grokBaseUrl(route);
  table.api_backend = GROK_API_BACKENDS[model.wire];
  if (model.contextWindow !== null) table.context_window = model.contextWindow;
  if (model.reasoningEfforts !== null) {
    table.reasoning_efforts = reasoningEffortRows(model.reasoningEfforts);
  }
  table.env_key = GROK_API_KEY_ENV;
  if (route.mode === "direct") table.extra_headers = directGrokHeaders(route.integrationId);
  return table;
}

/** Every field the two modes manage, derived from the factory, so a mode move strips the other mode's fields and a user's own field in the table (a temperature, say) stays. */
const MANAGED_TABLE_KEYS: ReadonlySet<string> = new Set([
  ...Object.keys(
    managedGrokTable(
      { id: "x", wire: "chat", name: "x", contextWindow: 1, reasoningEfforts: ["x"] },
      { mode: "direct", baseUrl: DEFAULT_COPILOT_API_BASE, integrationId: "x" },
    ),
  ),
  ...Object.keys(managedGrokTable(barePickerModel("x"), { mode: "proxy", port: "1" })),
]);

/** The dotted leaves of a config a dry run prints redacted: a table's inline `api_key`, every
 *  value under `extra_headers` or `env_http_headers` but the header names copilot-env writes itself
 *  (a credential can sit under any name: `X-Tenant-Token`), per model table and under the global
 *  `[models] extra_headers`, ours or the user's, and every MCP server's env keys but PATH;
 *  the saver takes the file's current leaves too, so a table a pass removes leaves its secret as
 *  a row that goes. */
export function grokSecretLeaves(doc: Record<string, unknown>): string[] {
  const tables = doc[MODEL_TABLES_KEY];
  const perTable = isTomlTable(tables)
    ? Object.entries(tables).flatMap(([id, table]) =>
        isTomlTable(table) ? tableSecretLeaves([MODEL_TABLES_KEY, id], table) : [],
      )
    : [];
  const models = doc[MODELS_KEY];
  return [
    ...perTable,
    ...(isTomlTable(models) ? headerLeaves([MODELS_KEY], models) : []),
    ...mcpTomlEnvSecretLeaves(doc),
  ];
}

/** One model table's secret leaves under `path` (grokSecretLeaves): `api_key` and the header values. */
function tableSecretLeaves(path: readonly string[], table: Record<string, unknown>): string[] {
  const leaves = table.api_key === undefined ? [] : [dottedKey([...path, "api_key"])];
  return [...leaves, ...headerLeaves(path, table)];
}

/** Every table's `base_url`, ours or the user's, printed by a dry run through displayUrl (host
 *  and path, never the raw text: a query or an authority can carry a credential). */
export function grokShownLeaves(
  doc: Record<string, unknown>,
): Readonly<Record<string, (value: unknown) => string>> {
  const tables = doc[MODEL_TABLES_KEY];
  if (!isTomlTable(tables)) return {};
  const shown: Record<string, (value: unknown) => string> = {};
  for (const id of Object.keys(tables)) {
    shown[dottedKey([MODEL_TABLES_KEY, id, "base_url"])] = (value) =>
      typeof value === "string" ? displayUrl(value) : JSON.stringify(value);
  }
  return shown;
}

/** The grok save: the shared saver with the tables' secret leaves and shown URLs; the writer
 *  serializes before its port reservation and saves the text it computed, the take-backs save here. */
export function saveGrokToml(path: string, doc: Record<string, unknown>, detail: string): void {
  saveTomlConfig(path, doc, stringifyToml(doc), grokSecretLeaves, detail, grokShownLeaves);
}

/** The header values under `holder`'s `extra_headers` and `env_http_headers`, but the names we write. */
function headerLeaves(path: readonly string[], holder: Record<string, unknown>): string[] {
  const leaves: string[] = [];
  for (const section of ["extra_headers", "env_http_headers"]) {
    const headers = holder[section];
    if (!isTomlTable(headers)) continue;
    for (const header of Object.keys(headers)) {
      if (!MANAGED_HEADER_NAMES.has(header.toLowerCase())) {
        leaves.push(dottedKey([...path, section, header]));
      }
    }
  }
  return leaves;
}

/** The previous picker as the file holds it: each managed table's id with the wire its backend
 *  names (one not ours reads as the chat wire; the write re-renders the field) and the name,
 *  limits, and efforts it carries, so a reuse and a configured list keep what the catalog once
 *  said. */
function storedPicker(doc: Record<string, unknown>): GrokPickerModel[] {
  return managedGrokTables(doc).map(({ id, table }) => ({
    id,
    wire: wireOfBackend(table.api_backend) ?? "chat",
    name: typeof table.name === "string" ? table.name : null,
    contextWindow: typeof table.context_window === "number" ? table.context_window : null,
    reasoningEfforts: storedEfforts(table.reasoning_efforts),
  }));
}

/** The efforts a stored table's `reasoning_efforts` rows name, in file order; null with none.
 *  The default flag is not read back: the write re-derives it (reasoningEffortRows). */
function storedEfforts(rows: unknown): NonEmpty<string> | null {
  if (!Array.isArray(rows)) return null;
  return nonEmpty(
    rows.flatMap((row) => (isTomlTable(row) && typeof row.value === "string" ? [row.value] : [])),
  );
}

/** An always-static write (the adapter's policy), so the credential is the value by type. */
type GrokWriteRequest = ManagedWriteFor<AlwaysStaticPolicy> & {
  /** Wire a NAMED profile's home instead of the default's. */
  profile?: Profile;
};

/** The knobs of one write beside the ManagedWrite. */
export interface GrokWriteOptions {
  /** The launcher hot path: the file's tables stand, no request. */
  quiet: boolean;

  /** An explicit sync's refetch; absent, `!quiet` decides (AgentProfileWriteOptions.refresh). */
  refresh?: boolean;

  /** The default writers' already-resolved GitHub credential, so gh-cli is never spawned twice. */
  directToken?: string | null;

  /** Injection seam for tests: the catalog GET and, on Direct, grok's identity probe. */
  fetchImpl?: Fetch;
}

/** config.toml as the write starts from it: an empty document when absent (a named profile's
 *  fresh home, a grok never run). A present-but-UNPARSEABLE file throws rather than letting the
 *  write clobber a config it could not read: a hand-edit typo must never cost the user their
 *  config.toml (grok's own tables, its marketplace state). Other read errors propagate raw. */
function loadConfig(configPath: string): Record<string, unknown> {
  const read = readTomlConfig(configPath);
  if (read.kind === "unparseable") {
    throw new Error(`${configPath} is not valid TOML; refusing to overwrite it (${read.error})`);
  }
  return read.kind === "ok" ? read.doc : {};
}

/** A table is ours by the ledger's claim or by its content: no other writer names our env var. */
function isOurTable(table: unknown, id: string, ownedIds: readonly string[]): boolean {
  return ownedIds.includes(id) || (isTomlTable(table) && table.env_key === GROK_API_KEY_ENV);
}

/** One claim: its kind and the path under it. */
interface Claim {
  kind: OwnedArtifact;
  path: string;
}

/** The ledger bookkeeping a write lands AFTER its file write (the ledger's crash-direction contract). */
interface LedgerPlan {
  record: Claim[];
  release: Claim[];
}

function tableClaim(configPath: string, id: string): Claim {
  return { kind: GROK_TABLES_CLAIM, path: tableClaimPath(configPath, id) };
}

function roleClaim(configPath: string, role: ModelsRole, id: string): Claim {
  return { kind: GROK_MODELS_CLAIM, path: roleClaimPath(configPath, role, id) };
}

/** What a tables pass did, by id. */
interface TablesPass {
  /** The picker as the file now holds it, in the configured order. */
  rendered: string[];

  /** Tables of ours the new picker no longer lists, taken out. */
  removed: string[];

  /** Picker ids whose table is the user's own: left as parsed, and out of our picker. */
  skipped: string[];
}

/** Every table of ours not in the new picker goes, every picker model lands in the configured
 *  order with its managed fields merged into the table it already had (a field the user added
 *  inside stays); a table the user wrote under a picker id is theirs: left alone, the id dropped
 *  from our picker, said. The user's own tables keep their place ahead of ours. */
function settleTables(
  doc: Record<string, unknown>,
  configPath: string,
  models: readonly GrokPickerModel[],
  route: GrokRoute,
  ledger: OwnershipLedger,
  plan: LedgerPlan,
): TablesPass {
  const ownedIds = ownedTableIds(ledger, configPath);
  const current = isTomlTable(doc[MODEL_TABLES_KEY]) ? doc[MODEL_TABLES_KEY] : {};
  const wanted = new Set(models.map((model) => model.id));
  const { theirs, removed } = partitionTables(current, wanted, ownedIds);
  for (const id of new Set([...ownedIds, ...removed])) {
    if (!wanted.has(id)) plan.release.push(tableClaim(configPath, id));
  }
  const rendered: string[] = [];
  const skipped: string[] = [];
  const ours = tableSet();
  for (const model of models) {
    const existing = Object.hasOwn(current, model.id) ? current[model.id] : undefined;
    if (existing !== undefined && !isOurTable(existing, model.id, ownedIds)) {
      skipped.push(model.id);
      continue;
    }
    ours[model.id] = mergedTable(existing, model, route);
    rendered.push(model.id);
    plan.record.push(tableClaim(configPath, model.id));
  }
  const tables = Object.assign(tableSet(), theirs, ours);
  if (Object.keys(tables).length === 0) delete doc[MODEL_TABLES_KEY];
  else doc[MODEL_TABLES_KEY] = tables;
  return { rendered, removed, skipped };
}

/** A set of tables keyed by id with no prototype, as the parser builds them: a table named
 *  `__proto__` is a key of it, never the prototype of a plain object. */
function tableSet(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

/** The file's tables split: the user's own (kept in place), and ours the new picker drops. */
function partitionTables(
  current: Record<string, unknown>,
  wanted: ReadonlySet<string>,
  ownedIds: readonly string[],
): { theirs: Record<string, unknown>; removed: string[] } {
  const theirs = tableSet();
  const removed: string[] = [];
  for (const [id, table] of Object.entries(current)) {
    if (!isOurTable(table, id, ownedIds)) theirs[id] = table;
    else if (!wanted.has(id)) removed.push(id);
  }
  return { theirs, removed };
}

/** The managed fields over the table as the file holds it: the other mode's fields stripped, the
 *  user's own fields inside the table kept, `extra_headers` merged by name (ours written, the
 *  user's entries kept). */
function mergedTable(
  existing: unknown,
  model: GrokPickerModel,
  route: GrokRoute,
): Record<string, unknown> {
  const table: Record<string, unknown> = isTomlTable(existing) ? { ...existing } : {};
  const headers = mergedHeaders(table.extra_headers, route);
  for (const key of MANAGED_TABLE_KEYS) delete table[key];
  const merged = { ...table, ...managedGrokTable(model, route) };
  if (headers === null) delete merged.extra_headers;
  else merged.extra_headers = headers;
  return merged;
}

/** The table's `extra_headers` with the managed names taken back and the route's written; null
 *  when nothing is left to write. */
function mergedHeaders(existing: unknown, route: GrokRoute): Record<string, unknown> | null {
  const headers = tableSet();
  if (isTomlTable(existing)) {
    for (const [name, value] of Object.entries(existing)) {
      if (!MANAGED_HEADER_NAMES.has(name.toLowerCase())) headers[name] = value;
    }
  }
  if (route.mode === "direct") Object.assign(headers, directGrokHeaders(route.integrationId));
  return Object.keys(headers).length === 0 ? null : headers;
}

/** The `[models]` roles brought to the picker: set when absent, re-pinned to the new picker's
 *  first id while they still hold the value WE wrote or name no table of anyone's (a dangling
 *  value protects nothing: grok would title with its built-in), left as the user's otherwise
 *  (said when the value names no table of ours). With nothing rendered, a role we wrote goes. */
function settleRoles(
  doc: Record<string, unknown>,
  configPath: string,
  pass: TablesPass,
  ledger: OwnershipLedger,
  plan: LedgerPlan,
): string[] {
  const foreign: string[] = [];
  const models = isTomlTable(doc[MODELS_KEY]) ? doc[MODELS_KEY] : {};
  const tables = isTomlTable(doc[MODEL_TABLES_KEY]) ? doc[MODEL_TABLES_KEY] : {};
  for (const role of MODELS_ROLES) {
    const verdict = settleRole(models, role, pass, {
      configPath,
      written: writtenRole(ledger, configPath, role),
      plan,
      dangling: (id) => !isTomlTable(tables[id]),
    });
    if (verdict !== null) foreign.push(verdict);
  }
  if (Object.keys(models).length === 0) delete doc[MODELS_KEY];
  else doc[MODELS_KEY] = models;
  return foreign;
}

/** One role settled in place; the user's own value, when it names no rendered table, comes back
 *  as the key to say. `written` is the value WE last wrote (the claim), null for none; `dangling`
 *  says whether a value names no table in the file at all. */
function settleRole(
  models: Record<string, unknown>,
  role: ModelsRole,
  pass: TablesPass,
  claim: {
    configPath: string;
    written: string | null;
    plan: LedgerPlan;
    dangling: (id: string) => boolean;
  },
): string | null {
  const first = pass.rendered[0];
  const current = typeof models[role] === "string" ? models[role] : null;
  const ours = current === null || current === claim.written || claim.dangling(current);
  if (claim.written !== null && (!ours || first !== claim.written)) {
    claim.plan.release.push(roleClaim(claim.configPath, role, claim.written));
  }
  if (!ours) {
    const foreign = current !== null && !pass.rendered.includes(current);
    return foreign ? `[${MODELS_KEY}] ${role} = "${current}"` : null;
  }
  if (first === undefined) {
    delete models[role];
    return null;
  }
  models[role] = first;
  claim.plan.record.push(roleClaim(claim.configPath, role, first));
  return null;
}

/** The ledger brought to what the file now holds, after the save. */
function applyLedger(ledger: OwnershipLedger, plan: LedgerPlan): void {
  for (const claim of plan.release) ledger.release(claim.kind, claim.path);
  for (const claim of plan.record) ledger.record(claim.kind, claim.path);
}

/** What a write's mode decides. */
interface WriteRoute {
  /** Where the tables send grok. */
  route: GrokRoute;

  /** The credential, identity, and client the picker fetch runs as. */
  access: CatalogAccess;

  /** A proxy write's port, PEEKED here and reserved right before the files land (reservePlannedPort). */
  plannedPort: string | null;

  /** The tables this pass renders (directWriteIdentity): the picker's, the file's own as they are, or none. */
  tables: DirectWriteIdentity["picker"];

  /** Direct, and no identity for this credential under grok's own User-Agent: said in place of the picker's line. */
  refusal: DirectIdentityRefusal | null;
}

/** What a route needs beside the request: whether this pass is an explicit refresh or the quiet
 *  reuse, the file the reuse reads its id from, and the write's options. */
interface RouteOptions extends Pick<GrokWriteOptions, "directToken" | "fetchImpl"> {
  refresh: boolean;
  configPath: string;
}

/** The Direct route as grok sends it: the slot's host under the id this pass resolves under grok's
 *  own User-Agent (directWriteIdentity: resolved on an explicit pass, the tables' own on the quiet
 *  reuse, none when nothing is accepted), the pair the picker fetch and the tables' `extra_headers`
 *  then share. */
async function directRoute(
  request: GrokWriteRequest & { mode: "direct" },
  options: RouteOptions,
): Promise<WriteRoute> {
  const token = request.credential.token;
  const apiBase = request.direct?.directBaseUrl ?? DEFAULT_COPILOT_API_BASE;
  const doc = loadConfig(options.configPath);
  const identity = await directWriteIdentity("grok", request.direct, token, {
    refresh: options.refresh,
    rendered: storedGrokIdentity(doc),
    empty: storedPicker(doc).length === 0,
    fetchImpl: options.fetchImpl,
  });
  const pair: IdentityAndHost = { integrationId: identity.integrationId, apiBase };
  return {
    route: { mode: "direct", baseUrl: apiBase, integrationId: identity.integrationId },
    access: () => Promise.resolve({ token, pair, client: "grok" }),
    plannedPort: null,
    tables: identity.picker,
    refusal: identity.refusal,
  };
}

function routeOf(
  request: GrokWriteRequest,
  profile: Profile,
  options: RouteOptions,
): Promise<WriteRoute> {
  if (request.mode === "direct") return directRoute(request, options);
  const plannedPort = copilotApiResolvePort(profile);
  return Promise.resolve({
    route: { mode: "proxy", port: plannedPort },
    access: proxyCatalogAccess(profile, options.directToken),
    plannedPort,
    tables: "picker",
    refusal: null,
  });
}

/** The tables one pass renders: none; the file's own exactly as they are (a refused credential:
 *  nothing to fetch with, and the `grok.models` preference lands on the next pass Copilot
 *  answers); else the shared rule (resolvePicker) over them, a failed fetch said. */
async function passTables(
  tables: DirectWriteIdentity["picker"],
  profile: Profile,
  configPath: string,
  refresh: boolean,
  access: CatalogAccess,
  fetchImpl: Fetch | undefined,
): Promise<GrokPickerModel[]> {
  if (tables === "none") return [];
  const stored = storedPicker(loadConfig(configPath));
  if (tables === "stored") return stored;
  // The rule renders on grok's wires alone (GROK_PICKER_WIRES), so the narrowing drops nothing.
  const onGrokWire = (model: PickerModel): model is GrokPickerModel => model.wire !== "messages";
  const models = await resolvePicker({
    configured: configuredPicker("grok.models", profile),
    stored,
    refresh,
    access,
    wires: GROK_PICKER_WIRES,
    fetchImpl,
    onFailure: (message) =>
      logger.warn(
        `Could not refresh grok's picker from Copilot's catalog (${message}); the stored tables ` +
          `stand in until \`${agentProfileVerbCommand(profile, "sync")}\` (a listed id with no table lands on the chat route).`,
      ),
  });
  return models.filter(onGrokWire);
}

/** What a settled document says, for the write ledger's line: the tables, the selection as it
 *  stands (ours, or the user's, said), and what went; a refusal is the shared warning's to say. */
function writeDetail(
  mode: string,
  doc: Record<string, unknown>,
  pass: TablesPass,
  foreign: readonly string[],
): string {
  const selection = modelsRole(doc, "default");
  const parts = [`Grok config, ${mode} mode: ${pass.rendered.length} model table(s)`];
  if (selection !== null) {
    const owner =
      pass.rendered.includes(selection) && !foreign.some((k) => k.includes(`"${selection}"`))
        ? ""
        : " (yours)";
    parts.push(`[${MODELS_KEY}] default = "${selection}"${owner}`);
  }
  if (pass.removed.length > 0) parts.push(`removed ${pass.removed.join(", ")}`);
  return parts.join("; ");
}

/**
 * The write: the picker resolved first (a failed fetch keeps the stored tables, said), then
 * config.toml read AGAIN (grok may have edited it while the catalog was fetched) and brought to
 * the picker, then the rendering. The credential is the value (grok reads it from its
 * environment): the adapter's always-static policy types the request so, and resolves it before
 * any write. The text is serialized before the port is reserved, and ownership lands after the save.
 */
export async function configureGrokConfig(
  request: GrokWriteRequest,
  options: GrokWriteOptions,
): Promise<void> {
  const profile = request.profile ?? null;
  const token = request.credential.token;
  const home = grokHomeFor(profile);
  const configPath = grokConfigPath(home);
  const envPath = grokEnvPath(profile);
  // A directory at the rendering's path is refused before anything is published.
  fs.assertNotDirectory(envPath);
  const previousEnv = readGrokEnv(profile);
  const refresh = options.refresh ?? !options.quiet;
  const { route, access, plannedPort, tables, refusal } = await routeOf(request, profile, {
    refresh,
    configPath,
    directToken: options.directToken,
    fetchImpl: options.fetchImpl,
  });
  const models = await passTables(tables, profile, configPath, refresh, access, options.fetchImpl);

  const doc = loadConfig(configPath);
  const ledger = new OwnershipLedger();
  const plan: LedgerPlan = { record: [], release: [] };
  const pass = settleTables(doc, configPath, models, route, ledger, plan);
  const foreign = settleRoles(doc, configPath, pass, ledger, plan);
  for (const key of writeTomlTableKeys(doc, GROK_TELEMETRY_OFF, grokHoldsOff)) {
    plan.record.push({ kind: GROK_SWITCHES_CLAIM, path: switchClaimPath(configPath, key) });
  }
  for (const id of pass.skipped) {
    logger.warn(
      `  [${MODEL_TABLES_KEY}.${id}] in ${configPath} is yours; left alone and out of the Copilot picker`,
    );
  }
  for (const key of foreign) {
    logger.warn(
      `  ${key} in ${configPath} is yours and names no Copilot table; grok keeps it (set it to ${pass.rendered.join(", ")} or remove it, then \`${agentProfileVerbCommand(profile, "sync")}\`)`,
    );
  }
  // Said at every write that could have filled the picker (the fetch, the live-lookup seam, a
  // failed fetch with nothing stored alike); the start that meets the empty picker refuses with
  // the same repair.
  const picker = grokPickerReadiness(pass.rendered, profile);
  const unfilled = unfilledPickerLine(picker, { refresh, refusal, profile, harness: "grok" });
  if (unfilled !== null) logger.warn(unfilled);
  // A credential Copilot refused writes nothing on this pass: the tables and the rendering stand,
  // the token included, and the line above names the credential landing.
  if (refusal?.kind === "credential") return;

  // The web-search MCP server is the Direct default's alone: the proxy serves web search itself.
  if (profile === null) {
    const wire =
      request.mode === "direct" && new CopilotEnvConfig().wireMcpEnabled("grok.wire-mcp");
    settleTomlMcpServers(doc, wire, GROK_MCP_FILE, configPath);
  }
  const text = stringifyToml(doc);
  const detail = writeDetail(request.mode, doc, pass, foreign);
  // Reserved only now that the text is computed: a throw above leaves no reservation behind.
  if (plannedPort !== null) reservePlannedPort(profile, plannedPort);
  fs.mkdir(home);
  saveTomlConfig(configPath, doc, text, grokSecretLeaves, detail, grokShownLeaves);
  applyLedger(ledger, plan);
  const env = renderGrokEnv(token);
  writeGrokEnv(profile, env);
  if (refresh) {
    reportRendering(previousEnv, env, { path: envPath, label: "Grok", mode: request.mode });
  }
}

/** Read-only; the uninstall plan resolves this once and renders it both ways (dry run and live):
 *  the rendering, and a named profile's whole home. */
export function grokProfileArtifacts(profile: Profile): string[] {
  const artifacts = [grokEnvPath(profile)];
  if (profile !== null) artifacts.push(grokProfileHome(profile));
  return artifacts.filter((path) => fs.exists(path));
}

/** Every claim on one config file, released after its tables went (a take-back, or the whole
 *  named home). */
function releaseClaims(ledger: OwnershipLedger, configPath: string): void {
  for (const id of ownedTableIds(ledger, configPath)) {
    ledger.release(GROK_TABLES_CLAIM, tableClaimPath(configPath, id));
  }
  for (const role of MODELS_ROLES) {
    const written = writtenRole(ledger, configPath, role);
    if (written !== null)
      ledger.release(GROK_MODELS_CLAIM, roleClaimPath(configPath, role, written));
  }
  const prefix = `${canonicalPath(configPath)} `;
  for (const path of ledger.ownedPaths(GROK_SWITCHES_CLAIM)) {
    if (path.startsWith(prefix)) ledger.release(GROK_SWITCHES_CLAIM, path);
  }
}

/** Each `[models]` role out of `doc` while it still holds the value WE wrote; a role the user
 *  re-pointed stays, said when it names a table this strip takes. True when a role went. */
function stripWrittenRoles(
  doc: Record<string, unknown>,
  configPath: string,
  ledger: OwnershipLedger,
  removed: readonly string[],
): boolean {
  const models = isTomlTable(doc[MODELS_KEY]) ? doc[MODELS_KEY] : null;
  if (models === null) return false;
  let changed = false;
  for (const role of MODELS_ROLES) {
    const current = modelsRole(doc, role);
    if (current === null) continue;
    if (current === writtenRole(ledger, configPath, role)) {
      delete models[role];
      changed = true;
    } else if (removed.includes(current)) {
      logger.warn(
        `  [${MODELS_KEY}] ${role} = "${current}" in ${configPath} is yours and names a table that is gone; left alone`,
      );
    }
  }
  if (changed && Object.keys(models).length === 0) delete doc[MODELS_KEY];
  return changed;
}

/**
 * The strip `agent uninstall` runs over the default's config.toml: every table of ours (the
 * ledger's claims and the marker alike), each `[models]` role while it still holds the value WE
 * wrote (a role the user re-pointed stays, said when it names a table this strip takes; one
 * naming a built-in or a table already gone needs nothing of ours), each telemetry switch a pass
 * of ours changed while it still holds our value, the tables gone when emptied, the rest of the
 * file as parsed (the serializer keeps values, not comments). A
 * present-but-unparseable file throws: never blind-write over a config that could not be read.
 */
export function stripGrokWiring(configPath: string): void {
  const ledger = new OwnershipLedger();
  const read = readTomlConfig(configPath);
  if (read.kind === "unparseable") {
    throw new Error(`${configPath} is not readable/valid TOML: ${read.error}`);
  }
  if (read.kind === "absent") {
    releaseClaims(ledger, configPath);
    return;
  }
  const doc = read.doc;
  const ownedIds = ownedTableIds(ledger, configPath);
  // A `model` or `models` that is not a table (a hand-edit), or one the strip took nothing from,
  // is nobody's to prune: a save for another key never persists a deletion of the user's.
  const tables = isTomlTable(doc[MODEL_TABLES_KEY]) ? doc[MODEL_TABLES_KEY] : null;
  const removed =
    tables === null ? [] : Object.keys(tables).filter((id) => isOurTable(tables[id], id, ownedIds));
  for (const id of removed) delete tables?.[id];
  if (tables !== null && removed.length > 0 && Object.keys(tables).length === 0) {
    delete doc[MODEL_TABLES_KEY];
  }
  let changed = removed.length > 0;
  if (stripWrittenRoles(doc, configPath, ledger, removed)) changed = true;
  const switches = stripTomlTableKeys(doc, GROK_TELEMETRY_OFF, (key) =>
    ledger.owns(GROK_SWITCHES_CLAIM, switchClaimPath(configPath, key)),
  );
  if (switches.length > 0) {
    removed.push(...switches);
    changed = true;
  }
  if (settleTomlMcpServers(doc, false, GROK_MCP_FILE, configPath).changed) {
    removed.push(MCP_SERVER_TABLE);
    changed = true;
  }
  if (changed) saveGrokToml(configPath, doc, `Grok config: removed ${removed.join(", ")}`);
  releaseClaims(ledger, configPath);
}

/** The take-back of the default's wiring: the strip over `configPath`, then the rendering at
 *  `envPath`; a directory at the rendering's path is refused before the strip touches anything. */
export function removeGrokDefaultWiring(
  configPath: string = grokConfigPath(defaultGrokHome()),
  envPath: string = grokEnvPath(null),
): void {
  fs.assertNotDirectory(envPath);
  stripGrokWiring(configPath);
  fs.rm(envPath, { force: true });
}

/** A NAMED profile's removal: its home whole (config, sessions, logs: the profile's own, as its
 *  daemon home is), its rendering, and then the claims on its config. A directory at the
 *  rendering's path is the seam's own refusal, raised before anything goes, so a refused removal
 *  keeps the config and its claims together. */
export function removeGrokProfile(
  name: ProfileName,
  artifacts: readonly string[] = grokProfileArtifacts(name),
): void {
  const home = grokProfileHome(name);
  for (const artifact of artifacts) {
    if (artifact !== home) fs.assertNotDirectory(artifact);
  }
  for (const artifact of artifacts) {
    fs.rm(artifact, { recursive: artifact === home, force: true });
  }
  releaseClaims(new OwnershipLedger(), grokConfigPath(home));
}
