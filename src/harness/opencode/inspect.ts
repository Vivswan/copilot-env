// The OpenCode wiring inspector: the inverse of config.ts's write contract, so `agent health`,
// `agent profile check --opencode`, the route decision, the `oc` start, and the live start share
// one classification. Two files make the wiring: OpenCode's opencode.json, where the managed
// provider entry and the `model` selection live, and the profile's key file (key.ts), which
// carries the credential value the entry names.

import { directOverlay } from "../../copilot/direct_pair.ts";
import { INTEGRATION_ID_HEADER } from "../../copilot/integration_identity.ts";
import type { TextReadResult } from "../../lib/fs/facade.ts";
import * as fs from "../../lib/fs/facade.ts";
import { isLoopbackHostname } from "../../lib/net/loopback.ts";
import { isRecord, parseJsonRecord } from "../../lib/text/json.ts";
import { expectedProxyPort, matchesProxyOrigin, parseLoopbackProxyUrl } from "../../proxy/port.ts";
import { CopilotEnvState } from "../../store/env_state.ts";
import type { Profile } from "../../store/profile.ts";
import type { PickerWire } from "../wiring/picker.ts";
import {
  bearerReference,
  keyFileReference,
  type OpencodeKeyRead,
  readOpencodeKey,
  referencedFile,
} from "./key.ts";
import { opencodeConfigDir, opencodeConfigPath, opencodeKeyPath } from "./paths.ts";

/** The key every provider entry sits under (OpenCode's own name). */
export const PROVIDERS_KEY = "providers";

/** The managed entry's id: the provider OpenCode addresses our models under (`copilot-env/<id>`). */
export const PROVIDER_ID = "copilot-env";

/** The selection key (OpenCode's own name): `provider/model#variant`, or an object naming the two. */
export const MODEL_KEY = "model";

/** The one header copilot-env writes itself: the bearer a messages-wire model carries on Direct. */
export const AUTHORIZATION_HEADER = "Authorization";

/** OpenCode's native package per Copilot wire (2.5.1): the entry names the chat one for every model, a model entry names one of the other two for itself. */
export const OPENCODE_PACKAGES: Readonly<Record<PickerWire, string>> = {
  chat: "@opencode/ai/providers/openai-compatible",
  responses: "@opencode/ai/providers/openai-compatible/responses",
  messages: "@opencode/ai/providers/anthropic",
};

/** The wire a package names: the entry's default (absent) is the chat wire; null for a package
 *  outside the three (a user's own, a typo). */
export function wireOfPackage(pkg: unknown): PickerWire | null {
  if (pkg === undefined) return "chat";
  const wires = Object.keys(OPENCODE_PACKAGES) as PickerWire[];
  return wires.find((wire) => OPENCODE_PACKAGES[wire] === pkg) ?? null;
}

/** A `model` value as the readers take it: a plain `provider/model#variant` string (`named`, the
 *  variant dropped), `absent` for no key, `other` for every other shape (the object form, an
 *  `{env:}` reference: the user's, whatever OpenCode makes of it). `raw` is the value as written,
 *  for the ownership compare. */
export type ModelSelection =
  | { kind: "absent" }
  | { kind: "named"; provider: string; id: string; variant: string | null; raw: string }
  | { kind: "other"; raw: unknown };

/** A model ref as OpenCode's `-m` and `model` spell it, `provider/model#variant`, split into the
 *  provider, the model, and the variant (null for none); null for text of another shape. */
export function parseModelRef(
  ref: string,
): { provider: string; id: string; variant: string | null } | null {
  // A reference OpenCode substitutes (`{env:}`, `{file:}`) is opaque here: never expanded, never a plain ref.
  if (/\{(?:env|file):/.test(ref)) return null;
  const match = /^([^/#]+)\/([^#]+?)(?:#([^#]+))?$/.exec(ref);
  return match?.[1] !== undefined && match[2] !== undefined
    ? { provider: match[1], id: match[2], variant: match[3] ?? null }
    : null;
}

export function modelSelection(doc: Record<string, unknown>): ModelSelection {
  const raw = doc[MODEL_KEY];
  if (raw === undefined) return { kind: "absent" };
  const ref = typeof raw === "string" ? parseModelRef(raw) : null;
  if (ref === null || typeof raw !== "string") return { kind: "other", raw };
  return { kind: "named", ...ref, raw };
}

/** The `model` value every writer of ours spells for a picker id. */
export function selectionText(id: string): string {
  return `${PROVIDER_ID}/${id}`;
}

/** A selection as a report prints it: the string as written, or the JSON of another shape. */
function selectionLabel(selection: ModelSelection): string | null {
  if (selection.kind === "absent") return null;
  return selection.kind === "named" ? selection.raw : JSON.stringify(selection.raw);
}

/** A JSONC text as a document (OpenCode reads every config file so); null for anything else. */
export function parseJsoncRecord(text: string): Record<string, unknown> | null {
  try {
    const doc: unknown = Bun.JSONC.parse(text);
    return isRecord(doc) ? doc : null;
  } catch {
    return null;
  }
}

/** The managed entry as the file holds it: `providers["copilot-env"]`, ours by its id. */
export function managedEntry(doc: Record<string, unknown>): Record<string, unknown> | null {
  const providers = doc[PROVIDERS_KEY];
  const entry = isRecord(providers) ? providers[PROVIDER_ID] : undefined;
  return isRecord(entry) ? entry : null;
}

/** The entry's model ids in file order, which is the picker's order. */
export function entryModelIds(entry: Record<string, unknown> | null): string[] {
  return entry !== null && isRecord(entry.models) ? Object.keys(entry.models) : [];
}

/** The `Copilot-Integration-Id` an entry's `headers` carry (any case); null for none. */
function headersIntegrationId(entry: Record<string, unknown>): string | null {
  if (!isRecord(entry.headers)) return null;
  const wanted = INTEGRATION_ID_HEADER.toLowerCase();
  const name = Object.keys(entry.headers).find((header) => header.toLowerCase() === wanted);
  const value = name === undefined ? undefined : entry.headers[name];
  return typeof value === "string" && value !== "" ? value : null;
}

/** The id the file's entry already sends; null with none or no entry. The writer's quiet reuse
 *  re-renders with it, and an explicit pass whose probe was inconclusive keeps it. */
export function storedOpencodeIdentity(doc: Record<string, unknown>): string | null {
  const entry = managedEntry(doc);
  return entry === null ? null : headersIntegrationId(entry);
}

/** Minted with providerMode by inspectOpencodeWiring so consumers switch on it instead of re-deriving.
 *    "custom"          -> `model` names a provider other than ours, or no provider at all
 *    "unlisted"        -> `model` names our provider with an id the managed entry does not list
 *    "entry"           -> the managed entry would not reach Copilot through our credential; `issue` says why
 *    "malformed"       -> opencode.json is present but not JSON
 *    "read-error"      -> opencode.json exists but could not be read
 *    "key-malformed"   -> the key file is present but holds no one-line value
 *    "key-read-error"  -> the key file exists but could not be read */
type OpencodeOtherReason =
  | "custom"
  | "unlisted"
  | "entry"
  | "malformed"
  | "read-error"
  | "key-malformed"
  | "key-read-error";

/** Discriminated on providerMode, like grok's. `wired` is computed here, in the owner: the selected
 *  model is one of the managed entry's, the entry reads our key file, posts through one of the
 *  three packages, and sends to a Copilot host (direct) or the daemon (proxy). The credential is
 *  the key file: `static` while it holds a value, `none` while the entry stands and the file is gone.
 *    models          -> the entry's ids in file order (the picker); empty is no entry
 *    defaultModel    -> the `model` key as a report prints it (null: unset)
 *    selected        -> the id judged: the caller's selection (`-m`), else the `model` key's
 *    baseUrl         -> the selected model's effective base (its own, else the entry's); baseUrlMatches -> it sends to THIS profile's route (any Copilot host while the slot holds none)
 *    integrationId   -> direct: the entry's `Copilot-Integration-Id`; token -> the key file's value */
export type OpencodeWiringStatus =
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
      token: string | null;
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
      token: string | null;
    }
  | {
      providerMode: "other";
      wired: false;
      otherReason: OpencodeOtherReason;
      issue: string | null;
      credential: null;
      baseUrl: string | null;
      baseUrlMatches: false;
      integrationId: null;
      models: string[];
      defaultModel: string | null;
      selected: string | null;
      token: null;
    };

/** The ids a status names: the picker, the file's selection, and the id judged. */
interface NamedIds {
  models: string[];
  defaultModel: string | null;
  selected: string | null;
}

/** The route a profile's wiring must send to, as the readers judge the entry against it: the
 *  profile's daemon port (null when it expects none), and the Copilot host in force (the `host` literal, else the slot's
 *  stored host; null while neither is known, or the store cannot answer a static reader). */
export interface OpencodeRouteExpectation {
  port: number | null;
  directBaseUrl: string | null;
}

export function opencodeRouteExpectation(
  profile: Profile,
  port: number | null = expectedProxyPort(profile),
): OpencodeRouteExpectation {
  let directBaseUrl: string | null = null;
  try {
    directBaseUrl =
      directOverlay(profile).literal ??
      new CopilotEnvState().readProfileDirectPair(profile).host ??
      null;
  } catch {
    directBaseUrl = null;
  }
  return { port, directBaseUrl };
}

/** A config read parsed. An unreadable and an unparseable file end the classification each with
 *  its own reason, so the two stay apart. OpenCode reads its file as JSONC; a comment or a trailing
 *  comma in the user's file is malformed to us, so the writer refuses to rewrite it. */
type ConfigRead =
  | { kind: "absent" }
  | { kind: "doc"; doc: Record<string, unknown> }
  | { kind: "read-error" }
  | { kind: "malformed" };

function parseConfigRead(read: TextReadResult): ConfigRead {
  if (read.kind === "absent") return { kind: "absent" };
  if (read.kind === "unreadable") return { kind: "read-error" };
  const doc = parseJsonRecord(read.text);
  return doc === null ? { kind: "malformed" } : { kind: "doc", doc };
}

function otherStatus(
  otherReason: OpencodeOtherReason,
  ids: NamedIds,
  baseUrl: string | null = null,
  issue: string | null = null,
): OpencodeWiringStatus {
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
    token: null,
  };
}

function noneStatus(token: string | null, ids: NamedIds): OpencodeWiringStatus {
  return {
    providerMode: "none",
    wired: false,
    otherReason: null,
    issue: null,
    credential: token === null ? "none" : "static",
    baseUrl: null,
    baseUrlMatches: false,
    integrationId: null,
    ...ids,
    token,
  };
}

/** The Direct base an entry or a model may carry: an https origin off the loopback, bare or with
 *  the `/v1` the messages wire posts under (Copilot serves Anthropic Messages under /v1 and the
 *  OpenAI wires at the root); null for any other shape. */
function directBase(url: string): { origin: string; path: "" | "/v1" } | null {
  if (!URL.canParse(url)) return null;
  const parsed = new URL(url);
  const bare = parsed.pathname === "/" || parsed.pathname === "";
  if (
    parsed.protocol !== "https:" ||
    isLoopbackHostname(parsed.hostname) ||
    !(bare || parsed.pathname === "/v1") ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    return null;
  }
  return { origin: parsed.origin, path: bare ? "" : "/v1" };
}

/** The mode a model's effective base names, judged against the profile's route: the slot's
 *  Copilot host, bare for the OpenAI wires and `/v1` for the messages wire (any https origin
 *  while the slot holds none), or the daemon's `/v1` base on the resolved port, under which every
 *  wire posts (the daemon mounts all three). */
function baseMode(
  url: string,
  wire: PickerWire,
  expected: OpencodeRouteExpectation,
): { mode: "direct" | "proxy"; matches: boolean } | null {
  const direct = directBase(url);
  if (direct !== null) {
    const wantedPath = wire === "messages" ? "/v1" : "";
    const sameHost =
      expected.directBaseUrl === null ||
      (URL.canParse(expected.directBaseUrl) &&
        new URL(expected.directBaseUrl).origin === direct.origin);
    return { mode: "direct", matches: sameHost && direct.path === wantedPath };
  }
  if (parseLoopbackProxyUrl(url) !== null) {
    return { mode: "proxy", matches: matchesProxyOrigin(url, expected.port, "/v1") };
  }
  return null;
}

/** The header names that steer a request's credential, lowercased: OpenCode merges the entry's, the model's, and the selected variant's headers by lowercased name, the later value winning, and sends them on every request. */
const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set(["authorization", "x-api-key"]);

/** What OpenCode resolves for the selected route: the entry's `settings` and `headers` with the
 *  model's merged over them and the selected variant's over those (settings by key; headers by
 *  lowercased name, the later value winning, the winning spelling kept), and the package the
 *  model names, else the entry's. Every check below reads this, never a level on its own. */
interface EffectiveSelection {
  pkg: unknown;
  settings: Record<string, unknown>;
  headers: Record<string, { name: string; value: unknown }>;
}

/** OpenCode's name for the base model as a variant selector: `#default` applies no configured variant, one named `default` included. */
const BASE_VARIANT = "default";

/** The variant `id` selects under `model`, in the shape OpenCode 2.5.1 decodes under `providers`
 *  (an array of variants carrying `id`; the named map is the v1 shape its migration reads), with
 *  the two fields the inspector judges folded as OpenCode folds them: repeated ids merge in array
 *  order, `settings` key by key and `headers` by lowercased name (a later row fills or overrides a
 *  key whatever its spelling, an earlier row's keys it omits stay). Null for no id, for `#default`
 *  (the base model), or for none of that id. */
function selectedVariant(
  model: Record<string, unknown>,
  id: string | null,
): Record<string, unknown> | null {
  if (id === null || id === BASE_VARIANT || !Array.isArray(model.variants)) return null;
  const entries = model.variants.filter(
    (variant): variant is Record<string, unknown> => isRecord(variant) && variant.id === id,
  );
  if (entries.length === 0) return null;
  const merged: Record<string, unknown> = {};
  for (const entry of entries) {
    const settings = mergedRecord(merged.settings, entry.settings, (key) => key);
    const headers = mergedRecord(merged.headers, entry.headers, (key) => key.toLowerCase());
    Object.assign(merged, entry);
    if (settings !== null) merged.settings = settings;
    if (headers !== null) merged.headers = headers;
  }
  return merged;
}

/** Two optional records merged key by key under `fold` (the identity for settings; lowercasing for
 *  headers, which OpenCode merges by lowercased name), the later row's value and spelling winning;
 *  null when neither is a record. */
function mergedRecord(
  earlier: unknown,
  later: unknown,
  fold: (key: string) => string,
): Record<string, unknown> | null {
  if (!isRecord(earlier) && !isRecord(later)) return null;
  const byFold = new Map<string, [string, unknown]>();
  for (const record of [earlier, later]) {
    if (!isRecord(record)) continue;
    for (const [key, value] of Object.entries(record)) byFold.set(fold(key), [key, value]);
  }
  return Object.fromEntries(byFold.values());
}

/** The integration id the selection sends: the `Copilot-Integration-Id` winning the merge of the
 *  entry's, the model's, and the selected variant's headers; null for none or an empty one. */
function effectiveIntegrationId(effective: EffectiveSelection): string | null {
  const value = effective.headers[INTEGRATION_ID_HEADER.toLowerCase()]?.value;
  return typeof value === "string" && value !== "" ? value : null;
}

/** OpenCode's effective selection (EffectiveSelection) for `modelId` under `entry`, the variant
 *  `variantId` names merged last (none: the base model). */
function effectiveSelection(
  entry: Record<string, unknown>,
  modelId: string,
  variantId: string | null,
): EffectiveSelection {
  const models = isRecord(entry.models) ? entry.models : {};
  const model = isRecord(models[modelId]) ? models[modelId] : {};
  const layers = [entry, model, selectedVariant(model, variantId)];
  const settings: Record<string, unknown> = {};
  const headers: Record<string, { name: string; value: unknown }> = {};
  for (const layer of layers) {
    if (layer === null) continue;
    Object.assign(settings, isRecord(layer.settings) ? layer.settings : {});
    if (!isRecord(layer.headers)) continue;
    for (const [name, value] of Object.entries(layer.headers)) {
      headers[name.toLowerCase()] = { name, value };
    }
  }
  return { pkg: model.package ?? entry.package, settings, headers };
}

/** Whether the selection sends the bearer Copilot's Messages route takes (observed 2026-12-10:
 *  `x-api-key` alone is refused with a 400, the header beside it answers): the effective
 *  Authorization is the managed bearer, from whichever level it came. */
function carriesManagedBearer(effective: EffectiveSelection, keyPath: string): boolean {
  return effective.headers.authorization?.value === bearerReference(keyPath);
}

/** The credential header copilot-env did not write that wins the merge, as spelled where it won:
 *  an Authorization other than the exact managed bearer (any spelling), or an X-Api-Key at all
 *  (the daemon and Copilot read it ahead of the rendered credential). Null for none. */
function foreignCredentialHeader(effective: EffectiveSelection, keyPath: string): string | null {
  const foreign = Object.entries(effective.headers).find(
    ([lower, header]) =>
      CREDENTIAL_HEADERS.has(lower) &&
      !(lower === "authorization" && header.value === bearerReference(keyPath)),
  );
  return foreign === undefined ? null : foreign[1].name;
}

/** Why the selection's credential would not be the key file copilot-env renders, or null: the
 *  effective `settings.apiKey` is not the reference to the key file (the entry's missing or a
 *  literal, or a model's or variant's own in its place), an `authToken` sits beside it, or a
 *  credential header copilot-env did not write wins the merge. */
function credentialIssue(effective: EffectiveSelection, keyPath: string): string | null {
  const { settings } = effective;
  const referenced = referencedFile(settings.apiKey);
  if (referenced === null) {
    return typeof settings.apiKey === "string"
      ? "resolves a settings.apiKey that is not the key file copilot-env renders (a literal value under the entry, the model, or the selected variant, or an {env:} reference the shared service reads once)"
      : "has no settings.apiKey naming the key file copilot-env renders";
  }
  if (referenced !== keyFileReference(keyPath)) {
    return `names ${referenced} as its settings.apiKey, not the key file copilot-env renders (${keyPath})`;
  }
  if (settings.authToken !== undefined) {
    return wireOfPackage(effective.pkg) === "messages"
      ? "carries a settings.authToken beside the key file reference, which OpenCode's anthropic package refuses as a pair"
      : "carries a settings.authToken beside the key file reference; the managed credential is the key file alone (the OpenAI-compatible packages read settings.apiKey)";
  }
  const header = foreignCredentialHeader(effective, keyPath);
  if (header === null) return null;
  return `carries ${header} under headers, which rides on every request beside the rendered credential (OpenCode merges header names case-insensitively, the later value winning)`;
}

/** Why the selection's route would not reach Copilot as rendered, or null: a package outside the
 *  three wires, no base, or the messages wire to Copilot without the bearer its route takes. */
function routeIssue(effective: EffectiveSelection, keyPath: string): string | null {
  const wire = wireOfPackage(effective.pkg);
  if (wire === null) {
    const ours = Object.values(OPENCODE_PACKAGES)
      .map((name) => JSON.stringify(name))
      .join(", ");
    return `posts through package ${JSON.stringify(effective.pkg)}, not one of ${ours}`;
  }
  const base = effective.settings.baseURL;
  if (typeof base !== "string") return "has no settings.baseURL";
  if (
    wire === "messages" &&
    directBase(base) !== null &&
    !carriesManagedBearer(effective, keyPath)
  ) {
    return "posts on the messages wire to Copilot without the managed Authorization header (Copilot's Messages route refuses the anthropic package's x-api-key)";
  }
  return null;
}

/**
 * The verdict authorizes `--check`, the `oc` start, the live start, and the route, so a file that
 * exists but cannot be read is "other", never "none". opencode.json decides first (a user's
 * opencode.jsonc beside it is not read); the key file then names the credential. A `model` naming
 * another provider is the user's ("custom"); one naming ours with an id the entry does not list is
 * "unlisted"; any other shape (the object form, an `{env:}` reference) is the user's too and the
 * entry's first model is judged; no entry, or no selection, is an unfinished wiring ("none").
 * `selection` (a `-m copilot-env/<id>`) is the model judged, its `variant` merged in as OpenCode
 * merges it; the root `model` key's own `#<variant>` is discarded, as OpenCode discards it.
 */
export function inspectOpencodeWiring(
  config: TextReadResult,
  key: OpencodeKeyRead,
  keyPath: string,
  expected: OpencodeRouteExpectation,
  selection: string | null = null,
  variant: string | null = null,
): OpencodeWiringStatus {
  const read = parseConfigRead(config);
  const bare: NamedIds = { models: [], defaultModel: null, selected: selection };
  if (read.kind === "read-error") return otherStatus("read-error", bare);
  if (read.kind === "malformed") return otherStatus("malformed", bare);
  const doc = read.kind === "doc" ? read.doc : {};
  const entry = managedEntry(doc);
  const file = fileSelection(doc);
  const models = entryModelIds(entry);
  const ids: NamedIds = {
    models,
    defaultModel: file.label,
    selected: selection ?? file.ours ?? (file.other ? (models[0] ?? null) : null),
  };
  if (key.kind === "unreadable") return otherStatus("key-read-error", ids);
  if (key.kind === "malformed") return otherStatus("key-malformed", ids);
  const token = key.kind === "key" ? key.token : null;
  const settled = settleSelection(entry, ids, file.foreign, selection, token);
  if ("providerMode" in settled) return settled;
  return judgeSelected(settled.entry, {
    ...ids,
    selected: settled.selected,
    token,
    keyPath,
    expected,
    variant: selection === null ? null : variant,
  });
}

/** The entry and the id judged, or the status that ends the inspection first: no entry is the
 *  empty picker whatever the selection says; a selection of the user's beside an entry is theirs;
 *  no selection at all (no file selection, nothing explicit) is the unfinished wiring; an id the
 *  entry does not list is "unlisted". An explicit selection needs no file selection: the model
 *  OpenCode will run is judged. */
function settleSelection(
  entry: Record<string, unknown> | null,
  ids: NamedIds,
  foreignFile: boolean,
  selection: string | null,
  token: string | null,
): OpencodeWiringStatus | { entry: Record<string, unknown>; selected: string } {
  if (entry === null || ids.models.length === 0) return noneStatus(token, ids);
  if (selection === null && foreignFile) return otherStatus("custom", ids);
  const selected = ids.selected;
  if (selected === null) return noneStatus(token, ids);
  if (!ids.models.includes(selected)) return otherStatus("unlisted", ids);
  return { entry, selected };
}

/** The file's `model` as the readers take it: the id under our provider (`ours`, null for none;
 *  its `#<variant>` discarded, as OpenCode discards it for its default), whether it names another
 *  provider (`foreign`: the start refuses), whether it is a shape the readers do not judge
 *  (`other`: the start runs through it), and the label a report prints. */
function fileSelection(doc: Record<string, unknown>): {
  ours: string | null;
  foreign: boolean;
  other: boolean;
  label: string | null;
} {
  const file = modelSelection(doc);
  const ours = file.kind === "named" && file.provider === PROVIDER_ID ? file.id : null;
  return {
    ours,
    foreign: file.kind === "named" && ours === null,
    other: file.kind === "other",
    label: selectionLabel(file),
  };
}

/** The selected model's verdict: wired in the mode its effective base names, or "entry" with the
 *  reason OpenCode would not route through our credential. */
function judgeSelected(
  entry: Record<string, unknown>,
  context: NamedIds & {
    selected: string;
    token: string | null;
    keyPath: string;
    expected: OpencodeRouteExpectation;
    variant: string | null;
  },
): OpencodeWiringStatus {
  const { models, defaultModel, selected, token, expected, keyPath } = context;
  const ids: NamedIds = { models, defaultModel, selected };
  const effective = effectiveSelection(entry, selected, context.variant);
  const base = effective.settings.baseURL;
  const url = typeof base === "string" ? base : null;
  const issue = credentialIssue(effective, keyPath) ?? routeIssue(effective, keyPath);
  if (issue !== null) return otherStatus("entry", ids, url, issue);
  const wire = wireOfPackage(effective.pkg) ?? "chat";
  const mode = url === null ? null : baseMode(url, wire, expected);
  if (url === null || mode === null) {
    const why = "settings.baseURL is neither a Copilot host nor the daemon";
    return otherStatus("entry", ids, url, why);
  }
  return {
    providerMode: mode.mode,
    wired: true,
    otherReason: null,
    issue: null,
    credential: token === null ? "none" : "static",
    baseUrl: url,
    baseUrlMatches: mode.matches,
    integrationId: mode.mode === "direct" ? effectiveIntegrationId(effective) : null,
    models,
    defaultModel,
    selected,
    token,
  };
}

/** The two files a profile's wiring is read from, three-way each, through the facade, judged
 *  against the profile's own route. */
export function inspectOpencodeProfile(
  configDir: string,
  profile: Profile,
  expected: OpencodeRouteExpectation = opencodeRouteExpectation(profile),
  selection: string | null = null,
  variant: string | null = null,
): { configPath: string; keyPath: string; status: OpencodeWiringStatus } {
  const configPath = opencodeConfigPath(configDir);
  const keyPath = opencodeKeyPath(profile);
  const status = inspectOpencodeWiring(
    fs.readTextResult(configPath),
    readOpencodeKey(profile),
    keyPath,
    expected,
    selection,
    variant,
  );
  return { configPath, keyPath, status };
}

/** The id `profile`'s entry sends; null for none, no entry, or a config that is absent,
 *  unparseable, or unreadable: what every reader of OpenCode's identity keeps when Copilot does
 *  not answer (resolveHarnessDirectWiring's `keeps`). A read alone: the config dir through the
 *  pure path function and the file as it is, never the route expectation, which resolves (and
 *  may reserve) the profile's proxy port. */
export function renderedOpencodeIntegrationId(profile: Profile): string | null {
  try {
    const read = parseConfigRead(fs.readTextResult(opencodeConfigPath(opencodeConfigDir(profile))));
    return read.kind === "doc" ? storedOpencodeIdentity(read.doc) : null;
  } catch {
    return null;
  }
}

/** An "other" verdict as every reader says it: the line, and the repair the rewire follows. The
 *  readers cannot say what OpenCode would do through a file they could not read, so those arms
 *  name the file alone. */
export function opencodeOtherDetail(
  status: OpencodeWiringStatus & { providerMode: "other" },
  configPath: string,
  keyPath: string,
): { line: string; repair: string } {
  switch (status.otherReason) {
    case "custom":
      return {
        line: `${MODEL_KEY} = ${JSON.stringify(status.defaultModel)} names a provider copilot-env does not manage: OpenCode answers through it, not Copilot`,
        repair: `set ${MODEL_KEY} to ${PROVIDER_ID}/<id> for one of the entry's ids, or remove it, then`,
      };
    case "unlisted":
      return {
        line: `${MODEL_KEY} = ${JSON.stringify(status.defaultModel)} names no model of the managed entry: OpenCode refuses the run (Model unavailable)`,
        repair: `set ${MODEL_KEY} to ${PROVIDER_ID}/<id> for one of the entry's ids, or remove it, then`,
      };
    case "entry":
      return {
        line: `the managed entry providers.${PROVIDER_ID} ${status.issue}`,
        repair: `repair that entry in ${configPath}, then`,
      };
    case "malformed":
      return {
        line: "opencode.json is present but not JSON (a JSONC comment or trailing comma included)",
        repair: `repair ${configPath}, then`,
      };
    case "read-error":
      return {
        line: "opencode.json exists but could not be read",
        repair: `repair ${configPath}, then`,
      };
    case "key-malformed":
      return {
        line: "the key file is present but holds no one-line value",
        repair: `remove ${keyPath}, then`,
      };
    case "key-read-error":
      return {
        line: "the key file exists but could not be read",
        repair: `remove ${keyPath}, then`,
      };
  }
}
