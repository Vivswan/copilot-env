// The OpenCode (`opencode`) config writer: the provider entry copilot-env manages in OpenCode's
// opencode.json, one model per picker id inside it, the `model` key that selects the first of
// them, and the credential value the entry names by `{file:<path>}`, rendered into the profile's
// key file (key.ts). OpenCode 2.5.1 has no command slot, a literal `apiKey` would bake the value
// into the user's file, and `{env:}` is read once by the shared background service, so the entry
// reads the value from a file of ours at every config load.
//
//   <config dir>/opencode.json                 providers["copilot-env"] with its models;
//                                              model = "copilot-env/<first>"; the rest is the user's
//   <copilot-env home>/opencode/<name>.key     the credential value, one line
import {
  DEFAULT_COPILOT_API_BASE,
  directClientHeaders,
  type IdentityAndHost,
} from "../../copilot/integration_identity.ts";
import { canonicalPath } from "../../lib/fs/canonical_path.ts";
import * as fs from "../../lib/fs/facade.ts";
import { reportWrite } from "../../lib/fs/report_write.ts";
import { displayUrl } from "../../lib/net/display_url.ts";
import type { Fetch } from "../../lib/net/fetch.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { dottedKey, isRecord, parseJsonRecord } from "../../lib/text/json.ts";
import { copilotApiResolvePort, openaiBaseUrl } from "../../proxy/port.ts";
import { CopilotEnvConfig } from "../../store/env_config.ts";
import { type OwnedArtifact, OwnershipLedger } from "../../store/ownership.ts";
import { agentProfileVerbCommand, type Profile, type ProfileName } from "../../store/profile.ts";
import type { AlwaysStaticPolicy, ManagedWriteFor } from "../adapter.ts";
import { reservePlannedPort } from "../wiring/credential.ts";
import {
  type DirectIdentityRefusal,
  type DirectWriteIdentity,
  directWriteIdentity,
} from "../wiring/direct.ts";
import {
  barePickerModel,
  type CatalogAccess,
  configuredPicker,
  type PickerModel,
  proxyCatalogAccess,
  resolvePicker,
} from "../wiring/picker.ts";
import { reportRendering, unfilledPickerLine } from "../wiring/rendering.ts";
import {
  AUTHORIZATION_HEADER,
  entryModelIds,
  MODEL_KEY,
  type ModelSelection,
  managedEntry,
  modelSelection,
  OPENCODE_PACKAGES,
  PROVIDER_ID,
  PROVIDERS_KEY,
  parseJsoncRecord,
  selectionText,
  storedOpencodeIdentity,
  wireOfPackage,
} from "./inspect.ts";
import {
  bearerReference,
  fileReference,
  keyAsRendering,
  keyFileReference,
  readOpencodeKey,
  referencedFile,
  writeOpencodeKey,
} from "./key.ts";
import {
  OPENCODE_MCP_SERVER_LABEL,
  opencodeMcpEnvSecretLeaves,
  opencodeMcpOwned,
  settleOpencodeMcpServers,
} from "./mcp_registration.ts";
import { OPENCODE_PICKER_WIRES, opencodePickerReadiness } from "./models.ts";
import {
  opencodeConfigDir,
  opencodeConfigPath,
  opencodeKeyPath,
  opencodeProfileHome,
} from "./paths.ts";

// Narration goes to stderr; stdout is the `--check` report's.
const logger = createStderrLogger();

/** The display name the managed entry carries (OpenCode's `providers.<id>.name`). */
const PROVIDER_NAME = "GitHub Copilot (copilot-env)";

/** The ledger kind of the managed entry (the ledger's JSON key: never rename); one path per config file (entryClaimPath). */
export const OPENCODE_ENTRY_CLAIM: OwnedArtifact = { key: "opencodeProviderEntry" };

/** The ledger kind of the `model` key WE set (never rename); one path per file, the value we wrote in it (modelClaimPath), so a key the user re-pointed reads as theirs. */
export const OPENCODE_MODEL_CLAIM: OwnedArtifact = { key: "opencodeModelKey" };

/** The ledger path of the entry in one config file: the file as the filesystem reaches it
 *  (canonicalPath, so a relative, re-cased, or symlink-alias spelling of one dir claims the same
 *  file), then the entry's JSON path. Every claim path, recorded or looked up, is built here or
 *  in modelClaimPath. */
export function entryClaimPath(configPath: string): string {
  return `${canonicalPath(configPath)} ${PROVIDERS_KEY}.${PROVIDER_ID}`;
}

/** The ledger path of the `model` key in one config file, carrying the value we wrote. */
export function modelClaimPath(configPath: string, value: string): string {
  return `${modelClaimPrefix(configPath)}${JSON.stringify(value)}`;
}

function modelClaimPrefix(configPath: string): string {
  return `${canonicalPath(configPath)} ${MODEL_KEY} = `;
}

/** The value WE last wrote into `model` of `configPath`, or null when we never set it (or
 *  released it to the user). */
function writtenModel(ledger: OwnershipLedger, configPath: string): string | null {
  const prefix = modelClaimPrefix(configPath);
  const path = ledger.ownedPaths(OPENCODE_MODEL_CLAIM).find((p) => p.startsWith(prefix));
  if (path === undefined) return null;
  try {
    const value: unknown = JSON.parse(path.slice(prefix.length));
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

/** Where the entry sends OpenCode: the Copilot host under the slot's identity, or the profile's daemon. */
export type OpencodeRoute =
  | { mode: "direct"; baseUrl: string; integrationId: string | null }
  | { mode: "proxy"; port: string };

/** The entry's `settings.baseURL`: OpenCode appends each wire's path to it as written, so the
 *  Copilot host is the bare origin (the OpenAI wires sit at its root) and the daemon its
 *  OpenAI-wire base (`/v1`), which mounts all three. */
function providerBaseUrl(route: OpencodeRoute): string {
  return route.mode === "direct" ? route.baseUrl : openaiBaseUrl(route.port);
}

/** The Direct client headers as OpenCode takes them: THE header builder every Direct writer
 *  uses, without the User-Agent, which OpenCode sends as its own and drops from a configured
 *  header set (observed). Pure, so the module's derived key sets cost no spawn at import. */
function directOpencodeHeaders(integrationId: string | null): Record<string, string> {
  return directClientHeaders(null, integrationId);
}

/** The `headers` names the Direct route writes, lower-cased: a header merge takes these back and leaves every other entry (a user's `X-Request-Tags`, say) in place. */
const MANAGED_HEADER_NAMES: ReadonlySet<string> = new Set(
  Object.keys(directOpencodeHeaders("x")).map((name) => name.toLowerCase()),
);

/** One picker model's managed fields inside the entry's `models`: the name and limits the
 *  catalog listed, and off the chat wire the package of its wire, with, on Direct, the `/v1` base
 *  the messages wire needs and the bearer header Copilot's Messages route takes (the anthropic
 *  package sends `x-api-key`, which that route refuses with a 400; the proxy's `/v1` base serves
 *  the wire as it is). */
function managedOpencodeModel(
  model: PickerModel,
  route: OpencodeRoute,
  keyPath: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (model.name !== null) out.name = model.name;
  if (model.wire !== "chat") out.package = OPENCODE_PACKAGES[model.wire];
  if (model.wire === "messages" && route.mode === "direct") {
    out.settings = { baseURL: `${route.baseUrl}/v1` };
    out.headers = { [AUTHORIZATION_HEADER]: bearerReference(keyPath) };
  }
  const limit: Record<string, number> = {};
  if (model.contextWindow !== null) limit.context = model.contextWindow;
  if (typeof model.maxOutput === "number") limit.output = model.maxOutput;
  if (Object.keys(limit).length > 0) out.limit = limit;
  return out;
}

/** The managed entry for `models` under `route`, the key file at `keyPath` named by reference. */
export function managedOpencodeEntry(
  models: readonly PickerModel[],
  route: OpencodeRoute,
  keyPath: string,
): Record<string, unknown> {
  const entry: Record<string, unknown> = { name: PROVIDER_NAME, package: OPENCODE_PACKAGES.chat };
  entry.settings = { baseURL: providerBaseUrl(route), apiKey: fileReference(keyPath) };
  if (route.mode === "direct") entry.headers = directOpencodeHeaders(route.integrationId);
  entry.models = Object.fromEntries(
    models.map((model) => [model.id, managedOpencodeModel(model, route, keyPath)]),
  );
  return entry;
}

/** The entry keys the two modes manage: a mode move strips the other mode's, a key the user added inside the entry (`compatibility`, a `settings.timeout`) stays; `settings` and `headers` merge by name, `models` re-renders whole from the picker. */
const MANAGED_ENTRY_KEYS: readonly string[] = ["name", "package", "models"];

/** The `settings` keys the entry manages; the user's other settings keys stay. */
const MANAGED_SETTINGS_KEYS: readonly string[] = ["baseURL", "apiKey"];

/** The `settings` keys a package reads a credential from (`apiKey`; the anthropic package's bearer `authToken` too): a dry run prints neither. */
const SECRET_SETTINGS_KEYS: readonly string[] = ["apiKey", "authToken"];

/** The dotted leaves of a config a dry run prints redacted: every provider's and model's
 *  `settings.apiKey` (a reference of ours, or a user's literal under any provider) and every
 *  header value under a provider's or a model's `headers` but the names copilot-env writes itself. */
function opencodeSecretLeaves(doc: Record<string, unknown>): string[] {
  const providers = doc[PROVIDERS_KEY];
  if (!isRecord(providers)) return opencodeMcpEnvSecretLeaves(doc);
  const leaves: string[] = [...opencodeMcpEnvSecretLeaves(doc)];
  for (const [id, entry] of Object.entries(providers)) {
    if (!isRecord(entry)) continue;
    const path = [PROVIDERS_KEY, id];
    leaves.push(
      ...settingsSecretLeaves(path, entry),
      ...headerLeaves(path, entry),
      ...modelSecretLeaves(path, entry),
    );
  }
  return leaves;
}

/** The secret leaves under one provider's `models`: each model's `settings.apiKey` and its headers, and each of its `variants`' (OpenCode's per-variant settings and headers; a dropped one prints redacted too). */
function modelSecretLeaves(path: readonly string[], entry: Record<string, unknown>): string[] {
  const models = isRecord(entry.models) ? entry.models : {};
  const leaves: string[] = [];
  for (const [modelId, model] of Object.entries(models)) {
    if (!isRecord(model)) continue;
    const modelPath = [...path, "models", modelId];
    leaves.push(...settingsSecretLeaves(modelPath, model), ...headerLeaves(modelPath, model));
    leaves.push(...variantSecretLeaves(modelPath, model.variants));
  }
  return leaves;
}

/** The secret leaves under a model's `variants`, in either shape: the named map (the v1 shape, a
 *  leaf per variant's own credential settings and headers) or the array (the v2 shape `providers`
 *  takes), which the dry run prints as one leaf, redacted whole when any variant carries a
 *  credential setting or header. */
function variantSecretLeaves(modelPath: readonly string[], variants: unknown): string[] {
  const path = [...modelPath, "variants"];
  if (Array.isArray(variants)) {
    const carries = variants.some(
      (variant) =>
        isRecord(variant) &&
        (settingsSecretLeaves(path, variant).length > 0 || headerLeaves(path, variant).length > 0),
    );
    return carries ? [dottedKey(path)] : [];
  }
  if (!isRecord(variants)) return [];
  const leaves: string[] = [];
  for (const [name, variant] of Object.entries(variants)) {
    if (!isRecord(variant)) continue;
    const variantPath = [...path, name];
    leaves.push(
      ...settingsSecretLeaves(variantPath, variant),
      ...headerLeaves(variantPath, variant),
    );
  }
  return leaves;
}

/** Every provider's and model's `settings.baseURL`, ours or the user's, printed by a dry run
 *  through displayUrl (host and path, never the raw text: a query or an authority can carry a
 *  credential). */
function opencodeShownLeaves(
  doc: Record<string, unknown>,
): Readonly<Record<string, (value: unknown) => string>> {
  const providers = doc[PROVIDERS_KEY];
  if (!isRecord(providers)) return {};
  const shown: Record<string, (value: unknown) => string> = {};
  const show = (value: unknown): string =>
    typeof value === "string" ? displayUrl(value) : JSON.stringify(value);
  for (const [id, entry] of Object.entries(providers)) {
    shown[dottedKey([PROVIDERS_KEY, id, "settings", "baseURL"])] = show;
    const models = isRecord(entry) && isRecord(entry.models) ? entry.models : {};
    for (const [modelId, model] of Object.entries(models)) {
      const modelPath = [PROVIDERS_KEY, id, "models", modelId];
      shown[dottedKey([...modelPath, "settings", "baseURL"])] = show;
      Object.assign(shown, variantShownLeaves(modelPath, isRecord(model) ? model.variants : null));
    }
  }
  return shown;
}

/** A variant's `settings.baseURL` shown through displayUrl in either shape: a leaf per variant of
 *  the named map (the v1 shape), or the array leaf (the v2 shape `providers` takes) as a whole with
 *  each variant's base URL displayed. Redaction is the secret decision's alone: an array carrying a
 *  credential is a secret leaf (variantSecretLeaves) and never reaches this formatter. */
function variantShownLeaves(
  modelPath: readonly string[],
  variants: unknown,
): Record<string, (value: unknown) => string> {
  const path = [...modelPath, "variants"];
  if (Array.isArray(variants)) {
    return { [dottedKey(path)]: (value) => JSON.stringify(displayedVariants(value)) };
  }
  if (!isRecord(variants)) return {};
  const shown: Record<string, (value: unknown) => string> = {};
  for (const name of Object.keys(variants)) {
    shown[dottedKey([...path, name, "settings", "baseURL"])] = (value) =>
      typeof value === "string" ? displayUrl(value) : JSON.stringify(value);
  }
  return shown;
}

/** A variants array as a dry run prints it: every `settings.baseURL` through displayUrl (host and path, never a query). */
function displayedVariants(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((variant) =>
    isRecord(variant) && isRecord(variant.settings) && typeof variant.settings.baseURL === "string"
      ? {
          ...variant,
          settings: { ...variant.settings, baseURL: displayUrl(variant.settings.baseURL) },
        }
      : variant,
  );
}

/** The credential keys under `holder`'s `settings` (SECRET_SETTINGS_KEYS), ours or the user's. */
function settingsSecretLeaves(path: readonly string[], holder: Record<string, unknown>): string[] {
  const settings = asRecord(holder.settings);
  return SECRET_SETTINGS_KEYS.filter((key) => settings[key] !== undefined).map((key) =>
    dottedKey([...path, "settings", key]),
  );
}

/** The header values under `holder`'s `headers`, but the names we write. */
function headerLeaves(path: readonly string[], holder: Record<string, unknown>): string[] {
  if (!isRecord(holder.headers)) return [];
  return Object.keys(holder.headers)
    .filter((header) => !MANAGED_HEADER_NAMES.has(header.toLowerCase()))
    .map((header) => dottedKey([...path, "headers", header]));
}

/** The previous picker as the file holds it: each model of the managed entry with the wire its
 *  package names (one not ours reads as the chat wire; the write re-renders the field) and the
 *  name and limits it carries, so a reuse and a configured list keep what the catalog once said. */
function storedPicker(doc: Record<string, unknown>): PickerModel[] {
  const entry = managedEntry(doc);
  const models = entry !== null && isRecord(entry.models) ? entry.models : {};
  return entryModelIds(entry).map((id) => {
    const model = isRecord(models[id]) ? models[id] : {};
    const limit = isRecord(model.limit) ? model.limit : {};
    return {
      ...barePickerModel(id),
      wire: wireOfPackage(model.package) ?? "chat",
      name: typeof model.name === "string" ? model.name : null,
      contextWindow: typeof limit.context === "number" ? limit.context : null,
      maxOutput: typeof limit.output === "number" ? limit.output : null,
    };
  });
}

/** An always-static write (the adapter's policy), so the credential is the value by type. */
type OpencodeWriteRequest = ManagedWriteFor<AlwaysStaticPolicy> & {
  /** Wire a NAMED profile's home instead of the default's. */
  profile?: Profile;
};

/** The knobs of one write beside the ManagedWrite. */
export interface OpencodeWriteOptions {
  /** The launcher hot path: the file's entry stands, no request. */
  quiet: boolean;

  /** An explicit sync's refetch; absent, `!quiet` decides (AgentProfileWriteOptions.refresh). */
  refresh?: boolean;

  /** The default writers' already-resolved GitHub credential, so gh-cli is never spawned twice. */
  directToken?: string | null;

  /** Injection seam for tests: the catalog GET and, on Direct, OpenCode's identity probe. */
  fetchImpl?: Fetch;
}

/** The config file's text, null when absent; any other read failure throws raw. */
function readConfigText(configPath: string): string | null {
  const read = fs.readTextResult(configPath);
  if (read.kind === "absent") return null;
  if (read.kind === "unreadable") throw read.error;
  return read.text;
}

/** opencode.json as the write starts from it: an empty document when absent (a named profile's
 *  fresh home, an OpenCode never run). A present-but-UNPARSEABLE file throws rather than letting
 *  the write clobber a config it could not read: a JSONC comment or a hand-edit typo must never
 *  cost the user their opencode.json (their own providers, agents, permissions). */
export function loadOpencodeConfig(configPath: string): Record<string, unknown> {
  const text = readConfigText(configPath);
  if (text === null || text.trim() === "") return {};
  const doc = parseJsonRecord(text);
  if (doc === null) {
    throw new Error(`${configPath} is not a JSON object; refusing to overwrite it`);
  }
  return doc;
}

/** The document serialized as OpenCode's own writer lays a file out (two-space JSON, a trailing newline). */
function configText(doc: Record<string, unknown>): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** In place, as OpenCode itself rewrites the file: a user's symlinked opencode.json stays a link.
 *  A file already holding the bytes is not written: the ledger says `unchanged`. The secret and
 *  shown leaves of the file's current document ride too, so a provider a pass removes leaves its
 *  key as a row that goes. */
export function saveOpencodeConfig(
  configPath: string,
  doc: Record<string, unknown>,
  detail: string,
): void {
  const text = configText(doc);
  const currentText = readConfigText(configPath);
  if (currentText === text && !fs.dryRunActive()) {
    reportWrite("unchanged", configPath, detail);
    return;
  }
  const before = currentText === null ? null : parseJsonRecord(currentText);
  const secretKeys = new Set([
    ...opencodeSecretLeaves(doc),
    ...(before === null ? [] : opencodeSecretLeaves(before)),
  ]);
  const shownKeys = {
    ...(before === null ? {} : opencodeShownLeaves(before)),
    ...opencodeShownLeaves(doc),
  };
  fs.writeText(configPath, text, { atomic: false, detail, secretKeys, shownKeys });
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

function entryClaim(configPath: string): Claim {
  return { kind: OPENCODE_ENTRY_CLAIM, path: entryClaimPath(configPath) };
}

function modelClaim(configPath: string, value: string): Claim {
  return { kind: OPENCODE_MODEL_CLAIM, path: modelClaimPath(configPath, value) };
}

/** The entry with every managed field taken out (the user's own keys inside it left); null when
 *  nothing of the user's remains. */
function unmanagedEntry(existing: Record<string, unknown> | null): Record<string, unknown> | null {
  if (existing === null) return null;
  const entry: Record<string, unknown> = { ...existing };
  for (const key of MANAGED_ENTRY_KEYS) delete entry[key];
  const settings = isRecord(entry.settings) ? { ...entry.settings } : {};
  for (const key of MANAGED_SETTINGS_KEYS) delete settings[key];
  if (Object.keys(settings).length === 0) delete entry.settings;
  else entry.settings = settings;
  const headers = unmanagedHeaders(entry.headers);
  if (headers === null) delete entry.headers;
  else entry.headers = headers;
  return Object.keys(entry).length === 0 ? null : entry;
}

/** The managed fields over the user's own keys inside the entry (unmanagedEntry): `settings` and
 *  `headers` merged by name (ours written, the user's entries kept), `models` re-rendered from the
 *  picker with each staying model's unmanaged fields kept (mergedModels). The user's keys alone
 *  come from the file, so the managed keys land in the rendered order on a re-render as on the
 *  first write and the bytes repeat (the sync's `unchanged` is a byte compare). */
function mergedEntry(
  existing: Record<string, unknown> | null,
  rendered: Record<string, unknown>,
): Record<string, unknown> {
  const theirs = unmanagedEntry(existing) ?? {};
  const headers = { ...asRecord(theirs.headers), ...asRecord(rendered.headers) };
  const merged: Record<string, unknown> = {
    ...theirs,
    ...rendered,
    settings: { ...asRecord(theirs.settings), ...asRecord(rendered.settings) },
    models: mergedModels(existing?.models, asRecord(rendered.models)),
  };
  if (Object.keys(headers).length === 0) delete merged.headers;
  else merged.headers = headers;
  return merged;
}

/** The route-owned leaves regenerated on every pass (with `name` and `package`); every other leaf of a retained model (`variants`, `settings.timeout`, `headers.X-Request-Tags`) is the user's and survives, the quiet rewire included. */
const ROUTE_OWNED_LEAVES: Readonly<Record<"settings" | "headers" | "limit", readonly string[]>> = {
  settings: ["baseURL"],
  headers: [AUTHORIZATION_HEADER],
  limit: ["context", "output"],
};

/** The rendered models, each merged over the file's model of the same id: the route-owned leaves
 *  (ROUTE_OWNED_LEAVES, `name`, `package`) as rendered, every other leaf as the file had it; a
 *  model the picker dropped goes whole. */
function mergedModels(
  existing: unknown,
  rendered: Record<string, unknown>,
): Record<string, unknown> {
  const before = asRecord(existing);
  return Object.fromEntries(
    Object.entries(rendered).map(([id, model]) => [
      id,
      mergedModel(asRecord(before[id]), asRecord(model)),
    ]),
  );
}

/** One retained model: the user's leaves kept, the route-owned ones regenerated (absent when the route renders none). */
function mergedModel(
  before: Record<string, unknown>,
  rendered: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...before, ...rendered };
  for (const key of ["name", "package"]) if (!(key in rendered)) delete out[key];
  for (const [group, leaves] of Object.entries(ROUTE_OWNED_LEAVES)) {
    const merged = mergedLeaves(asRecord(before[group]), asRecord(rendered[group]), leaves);
    if (Object.keys(merged).length === 0) delete out[group];
    else out[group] = merged;
  }
  return out;
}

/** `before` with the route-owned `leaves` regenerated: the spread keeps an existing key's position
 *  (OpenCode merges headers case-insensitively, the later key winning, so the order decides between
 *  `Authorization` and a user's `authorization`), a leaf not rendered goes, one the file lacked lands last. */
function mergedLeaves(
  before: Record<string, unknown>,
  rendered: Record<string, unknown>,
  leaves: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...before, ...rendered };
  for (const leaf of leaves) if (!(leaf in rendered)) delete out[leaf];
  return out;
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** The entry's `headers` without the managed names, or null when none of the user's remain. */
function unmanagedHeaders(existing: unknown): Record<string, unknown> | null {
  if (!isRecord(existing)) return null;
  const headers = Object.fromEntries(
    Object.entries(existing).filter(([name]) => !MANAGED_HEADER_NAMES.has(name.toLowerCase())),
  );
  return Object.keys(headers).length === 0 ? null : headers;
}

/** What an entry pass did. */
interface EntryPass {
  /** The picker as the file now holds it, in the configured order. */
  rendered: string[];

  /** Whether an entry of ours went (nothing rendered). */
  removed: boolean;
}

/** The one strip the empty-picker pass and the uninstall take-back share: the managed fields out
 *  of the owned entry in `providers`, the user's own keys inside it left, the entry gone once
 *  nothing remains. Returns whether it went. */
function stripManagedFields(
  providers: Record<string, unknown>,
  owned: Record<string, unknown>,
): boolean {
  const rest = unmanagedEntry(owned);
  if (rest === null) delete providers[PROVIDER_ID];
  else providers[PROVIDER_ID] = rest;
  return rest === null;
}

/** The entry brought to the picker: rendered with its managed fields merged into the entry the
 *  file already had, or its managed fields taken out when nothing is rendered (the user's own keys
 *  inside it stay, the entry goes once nothing remains), by the one ownership rule the uninstall
 *  strip applies (ownedEntry): a `providers.copilot-env` never ours is left whole, the empty
 *  picker said by the shared warning; every other provider stays. */
function settleEntry(
  doc: Record<string, unknown>,
  models: readonly PickerModel[],
  route: OpencodeRoute,
  files: { configPath: string; keyPath: string; ledger: OwnershipLedger; plan: LedgerPlan },
): EntryPass {
  const { configPath, keyPath, ledger, plan } = files;
  const providers = isRecord(doc[PROVIDERS_KEY]) ? { ...doc[PROVIDERS_KEY] } : {};
  const existing = managedEntry(doc);
  if (models.length === 0) {
    const owned = ownedEntry(existing, ledger, configPath, keyPath);
    if (owned !== null) stripManagedFields(providers, owned);
    plan.release.push(entryClaim(configPath));
  } else {
    providers[PROVIDER_ID] = mergedEntry(existing, managedOpencodeEntry(models, route, keyPath));
    plan.record.push(entryClaim(configPath));
  }
  if (Object.keys(providers).length === 0) delete doc[PROVIDERS_KEY];
  else doc[PROVIDERS_KEY] = providers;
  return {
    rendered: models.map((model) => model.id),
    removed: existing !== null && !(PROVIDER_ID in providers),
  };
}

/** What the `model` pass found: whether the key is ours (absent, or exactly the string we wrote),
 *  and the user's selection naming another provider as a report prints it, or null. */
interface ModelPass {
  ours: boolean;
  foreign: string | null;
}

/** The `model` key brought to the picker: set when absent, re-pinned to the new picker's first id
 *  while it still holds the exact string WE wrote (the ledger's value), left as the user's
 *  otherwise (another string, the object form, an `{env:}` reference; said when it names another
 *  provider). With nothing rendered, a key we wrote goes. */
function settleModel(
  doc: Record<string, unknown>,
  configPath: string,
  pass: EntryPass,
  ledger: OwnershipLedger,
  plan: LedgerPlan,
): ModelPass {
  const written = writtenModel(ledger, configPath);
  const first = pass.rendered[0];
  const current = modelSelection(doc);
  const ours = isOurSelection(current, written);
  if (written !== null && (!ours || first === undefined || selectionText(first) !== written)) {
    plan.release.push(modelClaim(configPath, written));
  }
  if (!ours) {
    const foreign =
      current.kind === "named" && current.provider !== PROVIDER_ID
        ? `${MODEL_KEY} = ${JSON.stringify(current.raw)}`
        : null;
    return { ours, foreign };
  }
  if (first === undefined) {
    delete doc[MODEL_KEY];
    return { ours, foreign: null };
  }
  const value = selectionText(first);
  doc[MODEL_KEY] = value;
  plan.record.push(modelClaim(configPath, value));
  return { ours, foreign: null };
}

/** Whether the `model` key is ours to re-pin: absent, or exactly the string we last wrote. */
function isOurSelection(current: ModelSelection, written: string | null): boolean {
  return current.kind === "absent" || (current.kind === "named" && current.raw === written);
}

/** The ledger brought to what the file now holds, after the save. */
function applyLedger(ledger: OwnershipLedger, plan: LedgerPlan): void {
  for (const claim of plan.release) ledger.release(claim.kind, claim.path);
  for (const claim of plan.record) ledger.record(claim.kind, claim.path);
}

/** What a write's mode decides. */
interface WriteRoute {
  /** Where the entry sends OpenCode. */
  route: OpencodeRoute;

  /** The credential, identity, and client the picker fetch runs as. */
  access: CatalogAccess;

  /** A proxy write's port, PEEKED here and reserved right before the files land (reservePlannedPort). */
  plannedPort: string | null;

  /** The models this pass renders (directWriteIdentity): the picker's, the file's own as they are, or none. */
  picker: DirectWriteIdentity["picker"];

  /** Direct, and no identity for this credential under OpenCode's own User-Agent: said in place of the picker's line. */
  refusal: DirectIdentityRefusal | null;
}

/** What a route needs beside the request: whether this pass is an explicit refresh or the quiet
 *  reuse, the file the reuse reads its id from, and the write's options. */
interface RouteOptions extends Pick<OpencodeWriteOptions, "directToken" | "fetchImpl"> {
  refresh: boolean;
  configPath: string;
}

/** The Direct route as OpenCode sends it: the slot's host under the id this pass resolves under
 *  OpenCode's own User-Agent (directWriteIdentity: resolved on an explicit pass, the entry's own
 *  on the quiet reuse, none when nothing is accepted), the pair the picker fetch and the entry's
 *  `headers` then share. */
async function directRoute(
  request: OpencodeWriteRequest & { mode: "direct" },
  options: RouteOptions,
): Promise<WriteRoute> {
  const token = request.credential.token;
  const apiBase = request.direct?.directBaseUrl ?? DEFAULT_COPILOT_API_BASE;
  const doc = loadOpencodeConfig(options.configPath);
  const identity = await directWriteIdentity("opencode", request.direct, token, {
    refresh: options.refresh,
    rendered: storedOpencodeIdentity(doc),
    empty: storedPicker(doc).length === 0,
    fetchImpl: options.fetchImpl,
  });
  const pair: IdentityAndHost = { integrationId: identity.integrationId, apiBase };
  return {
    route: { mode: "direct", baseUrl: apiBase, integrationId: identity.integrationId },
    access: () => Promise.resolve({ token, pair, client: "opencode" }),
    plannedPort: null,
    picker: identity.picker,
    refusal: identity.refusal,
  };
}

function routeOf(
  request: OpencodeWriteRequest,
  profile: Profile,
  options: RouteOptions,
): Promise<WriteRoute> {
  if (request.mode === "direct") return directRoute(request, options);
  const plannedPort = copilotApiResolvePort(profile);
  return Promise.resolve({
    route: { mode: "proxy", port: plannedPort },
    access: proxyCatalogAccess(profile, options.directToken),
    plannedPort,
    picker: "picker",
    refusal: null,
  });
}

/** The models one pass renders: none; the file's own exactly as they are (a refused credential:
 *  nothing to fetch with, and the `opencode.models` preference lands on the next pass Copilot
 *  answers); else the shared rule (resolvePicker) over them, a failed fetch said. */
async function passModels(
  picker: DirectWriteIdentity["picker"],
  profile: Profile,
  configPath: string,
  refresh: boolean,
  access: CatalogAccess,
  fetchImpl: Fetch | undefined,
): Promise<PickerModel[]> {
  if (picker === "none") return [];
  const stored = storedPicker(loadOpencodeConfig(configPath));
  if (picker === "stored") return stored;
  return await resolvePicker({
    configured: configuredPicker("opencode.models", profile),
    stored,
    refresh,
    access,
    wires: OPENCODE_PICKER_WIRES,
    fetchImpl,
    onFailure: (message) =>
      logger.warn(
        `Could not refresh OpenCode's picker from Copilot's catalog (${message}); the stored entry ` +
          `stands in until \`${agentProfileVerbCommand(profile, "sync")}\` (a listed id with no entry lands on the chat route).`,
      ),
  });
}

/** What a settled document says, for the write ledger's line: the entry's models, the selection
 *  as the file holds it (the model pass's verdict says whose), and what went; a refusal is the
 *  shared warning's to say. */
function writeDetail(
  mode: string,
  doc: Record<string, unknown>,
  pass: EntryPass,
  model: ModelPass,
): string {
  const parts = [
    `OpenCode config, ${mode} mode: ${pass.rendered.length} model(s) under ${PROVIDER_ID}`,
  ];
  const selection = modelSelection(doc);
  if (selection.kind !== "absent") {
    parts.push(`${MODEL_KEY} = ${JSON.stringify(selection.raw)}${model.ours ? "" : " (yours)"}`);
  }
  if (pass.removed) parts.push(`removed ${PROVIDERS_KEY}.${PROVIDER_ID}`);
  return parts.join("; ");
}

/**
 * The write: the picker resolved first (a failed fetch keeps the stored models, said), then
 * opencode.json read AGAIN (OpenCode may have edited it while the catalog was fetched) and brought
 * to the picker, then the key file. The credential is the value (OpenCode reads it from the file
 * the entry names): the adapter's always-static policy types the request so, and resolves it before
 * any write. The text is serialized before the port is reserved, and ownership lands after the save.
 */
export async function configureOpencodeConfig(
  request: OpencodeWriteRequest,
  options: OpencodeWriteOptions,
): Promise<void> {
  const profile = request.profile ?? null;
  const token = request.credential.token;
  const configDir = opencodeConfigDir(profile);
  const configPath = opencodeConfigPath(configDir);
  const keyPath = opencodeKeyPath(profile);
  // A directory at the key file's path is refused before anything is published.
  fs.assertNotDirectory(keyPath);
  const previousKey = readOpencodeKey(profile);
  const refresh = options.refresh ?? !options.quiet;
  const { route, access, plannedPort, picker, refusal } = await routeOf(request, profile, {
    refresh,
    configPath,
    directToken: options.directToken,
    fetchImpl: options.fetchImpl,
  });
  const models = await passModels(picker, profile, configPath, refresh, access, options.fetchImpl);

  const doc = loadOpencodeConfig(configPath);
  const ledger = new OwnershipLedger();
  const plan: LedgerPlan = { record: [], release: [] };
  const pass = settleEntry(doc, models, route, { configPath, keyPath, ledger, plan });
  const model = settleModel(doc, configPath, pass, ledger, plan);
  // The web-search MCP server is the Direct default's alone: the proxy serves web search itself.
  if (profile === null) {
    const wire =
      request.mode === "direct" && new CopilotEnvConfig().wireMcpEnabled("opencode.wire-mcp");
    settleOpencodeMcpServers(doc, wire);
  }
  const foreign = model.foreign;
  if (foreign !== null) {
    logger.warn(
      `  ${foreign} in ${configPath} is yours and names no Copilot model; OpenCode keeps it (set it to ${PROVIDER_ID}/<id> for one of ${pass.rendered.join(", ")} or remove it, then \`${agentProfileVerbCommand(profile, "sync")}\`)`,
    );
  }
  // Said at every write that could have filled the picker (the fetch, the live-lookup seam, a
  // failed fetch with nothing stored alike); the start that meets the empty picker refuses with
  // the same repair.
  const readiness = opencodePickerReadiness(pass.rendered, profile);
  const unfilled = unfilledPickerLine(readiness, {
    refresh,
    refusal,
    profile,
    harness: "opencode",
  });
  if (unfilled !== null) logger.warn(unfilled);
  // A credential Copilot refused writes nothing on this pass: the entry and the key file stand,
  // the token included, and the line above names the credential landing.
  if (refusal?.kind === "credential") return;

  const detail = writeDetail(request.mode, doc, pass, model);
  // Reserved only now that the document is settled: a throw above leaves no reservation behind.
  if (plannedPort !== null) reservePlannedPort(profile, plannedPort);
  fs.mkdir(configDir);
  saveOpencodeConfig(configPath, doc, detail);
  applyLedger(ledger, plan);
  writeOpencodeKey(profile, token);
  if (refresh) {
    reportRendering(
      keyAsRendering(previousKey),
      { token },
      {
        path: keyPath,
        label: "OpenCode",
        mode: request.mode,
        noun: "key",
      },
    );
  }
}

/** Read-only; the uninstall plan resolves this once and renders it both ways (dry run and live):
 *  the key file, and a named profile's whole home. */
export function opencodeProfileArtifacts(profile: Profile): string[] {
  const artifacts = [opencodeKeyPath(profile)];
  if (profile !== null) artifacts.push(opencodeProfileHome(profile));
  return artifacts.filter((path) => fs.exists(path));
}

/** Every claim on one config file, released after its entry went (a take-back, or the whole
 *  named home). */
function releaseClaims(ledger: OwnershipLedger, configPath: string): void {
  ledger.release(OPENCODE_ENTRY_CLAIM, entryClaimPath(configPath));
  const written = writtenModel(ledger, configPath);
  if (written !== null) ledger.release(OPENCODE_MODEL_CLAIM, modelClaimPath(configPath, written));
}

/**
 * The strip `agent uninstall` runs over the default's opencode.json: the managed fields of the
 * entry (the user's own keys inside it stay, the entry goes once nothing remains), the `model` key
 * while it still holds exactly the value WE wrote (the sync's own rule: a key the user re-pointed,
 * to another model of ours included, stays), `providers` gone when emptied, the rest of the file
 * as parsed. The entry is touched on ownership evidence alone (the ledger's claim, or its
 * `settings.apiKey` naming our key file): a `providers.copilot-env` of the user's own making is
 * left whole, as a sweep never removes an entry it does not own. A present-but-unparseable file
 * throws: never blind-write over a config that could not be read.
 */
function stripOpencodeWiring(configPath: string, keyPath: string): void {
  const ledger = new OwnershipLedger();
  const text = readConfigText(configPath);
  // No file, or an empty one: nothing to strip (loadConfig reads an empty file as an empty document).
  if (text === null || text.trim() === "") {
    releaseClaims(ledger, configPath);
    return;
  }
  if (parseJsonRecord(text) === null && usersJsoncAlone(text, ledger, configPath, keyPath)) {
    releaseClaims(ledger, configPath);
    return;
  }
  const doc = loadOpencodeConfig(configPath);
  // A `providers` that is not an object (a hand-edit), or one the strip took nothing from, is
  // nobody's to prune: a save for another key never persists a deletion of the user's.
  const providersTable = isRecord(doc[PROVIDERS_KEY]) ? { ...doc[PROVIDERS_KEY] } : null;
  const went: string[] = [];
  const existing = ownedEntry(managedEntry(doc), ledger, configPath, keyPath);
  if (providersTable !== null && existing !== null) {
    const gone = stripManagedFields(providersTable, existing);
    went.push(`${gone ? "" : "the managed fields of "}${PROVIDERS_KEY}.${PROVIDER_ID}`);
    if (Object.keys(providersTable).length === 0) delete doc[PROVIDERS_KEY];
    else doc[PROVIDERS_KEY] = providersTable;
  }
  const selection = modelSelection(doc);
  if (selection.kind !== "absent" && isOurSelection(selection, writtenModel(ledger, configPath))) {
    delete doc[MODEL_KEY];
    went.push(MODEL_KEY);
  }
  if (settleOpencodeMcpServers(doc, false).changed) went.push(OPENCODE_MCP_SERVER_LABEL);
  if (went.length > 0)
    saveOpencodeConfig(configPath, doc, `OpenCode config: removed ${went.join(" and ")}`);
  releaseClaims(ledger, configPath);
}

/** The managed entry when the evidence says it is ours (the ledger's claim on this config, or
 *  the entry's `settings.apiKey` naming our key file); null for no entry, or one of the user's. */
function ownedEntry(
  entry: Record<string, unknown> | null,
  ledger: OwnershipLedger,
  configPath: string,
  keyPath: string,
): Record<string, unknown> | null {
  if (entry === null) return null;
  if (ledger.owns(OPENCODE_ENTRY_CLAIM, entryClaimPath(configPath))) return entry;
  const settings = asRecord(entry.settings);
  return referencedFile(settings.apiKey) === keyFileReference(keyPath) ? entry : null;
}

/** A config text that is not strict JSON, judged for the strip: a JSONC file of the user's alone
 *  (true: left as it is, the take-back goes on); one holding something of ours, or one no reader
 *  parses, stops the strip here with the file named, its claims kept for the run after the user's
 *  hand edit. */
function usersJsoncAlone(
  text: string,
  ledger: OwnershipLedger,
  configPath: string,
  keyPath: string,
): boolean {
  const seen = parseJsoncRecord(text);
  if (seen !== null && nothingOfOursIn(seen, ledger, configPath, keyPath)) return true;
  throw new Error(
    seen === null
      ? `${configPath} could not be parsed as JSON or JSONC: fix the file by hand, then run the uninstall again (copilot-env's claims on it are kept)`
      : `${configPath} holds copilot-env's OpenCode entry, selection, or MCP server but is not strict JSON ` +
          "(a comment or a trailing comma): take the comment or copilot-env's fields out by hand, " +
          "then run the uninstall again (its claims on the file are kept)",
  );
}

/** Whether a parsed JSONC document (one the writer would refuse to rewrite) holds nothing of ours
 *  by the strip's own evidence: no entry of ours (ownedEntry: no claim, no reference to our key
 *  file), no `model` holding exactly the value we wrote, and no MCP server of ours. */
function nothingOfOursIn(
  seen: Record<string, unknown>,
  ledger: OwnershipLedger,
  configPath: string,
  keyPath: string,
): boolean {
  const selection = modelSelection(seen);
  const ourModel =
    selection.kind !== "absent" && isOurSelection(selection, writtenModel(ledger, configPath));
  return (
    ownedEntry(managedEntry(seen), ledger, configPath, keyPath) === null &&
    !ourModel &&
    !opencodeMcpOwned(seen)
  );
}

/** The take-back of the default's wiring: the strip over `configPath`, then the key file at
 *  `keyPath`; a directory at the key file's path is refused before the strip touches anything. */
export function removeOpencodeDefaultWiring(
  configPath: string = opencodeConfigPath(opencodeConfigDir(null)),
  keyPath: string = opencodeKeyPath(null),
): void {
  fs.assertNotDirectory(keyPath);
  stripOpencodeWiring(configPath, keyPath);
  fs.rm(keyPath, { force: true });
}

/** A NAMED profile's removal: its home whole (the config, the database: the profile's own, as
 *  its daemon home is), its key file, and then the claims on its config. A directory at the key
 *  file's path is the seam's own refusal, raised before anything goes, so a refused removal
 *  keeps the config and its claims together. */
export function removeOpencodeProfile(
  name: ProfileName,
  artifacts: readonly string[] = opencodeProfileArtifacts(name),
): void {
  const home = opencodeProfileHome(name);
  for (const artifact of artifacts) {
    if (artifact !== home) fs.assertNotDirectory(artifact);
  }
  for (const artifact of artifacts) {
    fs.rm(artifact, { recursive: artifact === home, force: true });
  }
  releaseClaims(new OwnershipLedger(), opencodeConfigPath(home));
}
