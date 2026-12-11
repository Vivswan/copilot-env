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
import {
  copilotApiResolvePort,
  matchesProxyOrigin,
  parseLoopbackProxyUrl,
} from "../../proxy/port.ts";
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
  | { kind: "named"; provider: string; id: string; raw: string }
  | { kind: "other"; raw: unknown };

/** A model ref as OpenCode's `-m` and `model` spell it, `provider/model#variant`, split into the
 *  provider and the model (the variant dropped); null for text of another shape. */
export function parseModelRef(ref: string): { provider: string; id: string } | null {
  // A reference OpenCode substitutes (`{env:}`, `{file:}`) is opaque here: never expanded, never a plain ref.
  if (/\{(?:env|file):/.test(ref)) return null;
  const match = /^([^/#]+)\/([^#]+)(?:#[^#]+)?$/.exec(ref);
  return match?.[1] !== undefined && match[2] !== undefined
    ? { provider: match[1], id: match[2] }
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
 *  profile's daemon port, and the Copilot host in force (the `host` literal, else the slot's
 *  stored host; null while neither is known, or the store cannot answer a static reader). */
export interface OpencodeRouteExpectation {
  port: number;
  directBaseUrl: string | null;
}

export function opencodeRouteExpectation(profile: Profile): OpencodeRouteExpectation {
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

/** The header names that steer a request's credential, lowercased: OpenCode merges the entry's and the model's headers by lowercased name, the later value winning, and sends them on every request. */
const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set(["authorization", "x-api-key"]);

/** The credential headers `holder` carries, as spelled, with their values. */
function credentialHeaders(holder: Record<string, unknown>): { name: string; value: unknown }[] {
  if (!isRecord(holder.headers)) return [];
  const headers = holder.headers;
  return Object.keys(headers)
    .filter((name) => CREDENTIAL_HEADERS.has(name.toLowerCase()))
    .map((name) => ({ name, value: headers[name] }));
}

/** Whether `header` is the one credential header copilot-env writes: the bearer naming the key
 *  file, spelled `Authorization`, on a messages-wire model (bearerReference: exactly that value). */
function isManagedBearer(header: { name: string; value: unknown }, keyPath: string): boolean {
  return header.name === AUTHORIZATION_HEADER && header.value === bearerReference(keyPath);
}

/** The name of a credential header copilot-env did not write, on the entry (which carries none of
 *  ours) or the model: a literal or foreign Authorization, an X-Api-Key, or a second spelling of
 *  Authorization beside the managed bearer (the merge would send that one). Null for none. */
function foreignCredentialHeader(
  entry: Record<string, unknown>,
  model: Record<string, unknown>,
  keyPath: string,
): string | null {
  const onEntry = credentialHeaders(entry)[0];
  if (onEntry !== undefined) return onEntry.name;
  const foreign = credentialHeaders(model).find((header) => !isManagedBearer(header, keyPath));
  return foreign?.name ?? null;
}

/** Whether a messages-wire model carries the bearer Copilot's Messages route takes (observed
 *  2026-12-10: `x-api-key` alone is refused with a 400, the header beside it answers). */
function carriesManagedBearer(model: Record<string, unknown>, keyPath: string): boolean {
  return credentialHeaders(model).some((header) => isManagedBearer(header, keyPath));
}

/** What the selected model posts through: its own package and base over the entry's. */
interface EffectiveModel {
  pkg: unknown;
  baseUrl: unknown;
}

function effectiveModel(entry: Record<string, unknown>, id: string): EffectiveModel {
  const models = isRecord(entry.models) ? entry.models : {};
  const model = isRecord(models[id]) ? models[id] : {};
  const modelSettings = isRecord(model.settings) ? model.settings : {};
  const entrySettings = isRecord(entry.settings) ? entry.settings : {};
  return {
    pkg: model.package ?? entry.package,
    baseUrl: modelSettings.baseURL ?? entrySettings.baseURL,
  };
}

/** Why the entry's credential would not be the key file copilot-env renders for the selected
 *  model, or null: the entry's `settings.apiKey` is not the reference to the key file, an
 *  `authToken` sits beside it, the model carries a credential setting of its own (OpenCode takes
 *  a per-model `apiKey` ahead of the entry's), or a credential header copilot-env did not write
 *  rides on the entry or the model. */
function credentialIssue(
  entry: Record<string, unknown>,
  id: string,
  model: Record<string, unknown>,
  keyPath: string,
): string | null {
  const settings = isRecord(entry.settings) ? entry.settings : {};
  const referenced = referencedFile(settings.apiKey);
  if (referenced === null) {
    return typeof settings.apiKey === "string"
      ? "carries a settings.apiKey that is not the key file copilot-env renders (a literal value, or an {env:} reference the shared service reads once)"
      : "has no settings.apiKey naming the key file copilot-env renders";
  }
  if (referenced !== keyFileReference(keyPath)) {
    return `names ${referenced} as its settings.apiKey, not the key file copilot-env renders (${keyPath})`;
  }
  if (settings.authToken !== undefined) {
    return wireOfPackage(model.package ?? entry.package) === "messages"
      ? "carries a settings.authToken beside the key file reference, which OpenCode's anthropic package refuses as a pair"
      : "carries a settings.authToken beside the key file reference; the managed credential is the key file alone (the OpenAI-compatible packages read settings.apiKey)";
  }
  const modelSettings = isRecord(model.settings) ? model.settings : {};
  if (modelSettings.apiKey !== undefined || modelSettings.authToken !== undefined) {
    return `carries a credential under models.${id}.settings, which OpenCode takes ahead of the managed key reference (or refuses beside it)`;
  }
  const header = foreignCredentialHeader(entry, model, keyPath);
  if (header === null) return null;
  return `carries ${header} under headers, which rides on every request beside the rendered credential (OpenCode merges header names case-insensitively, the later value winning)`;
}

/** Why the selected model's route would not reach Copilot as rendered, or null: a package outside
 *  the three wires, no base, or the messages wire to Copilot without the bearer its route takes. */
function routeIssue(
  effective: EffectiveModel,
  model: Record<string, unknown>,
  keyPath: string,
): string | null {
  const wire = wireOfPackage(effective.pkg);
  if (wire === null) {
    const ours = Object.values(OPENCODE_PACKAGES)
      .map((name) => JSON.stringify(name))
      .join(", ");
    return `posts through package ${JSON.stringify(effective.pkg)}, not one of ${ours}`;
  }
  if (typeof effective.baseUrl !== "string") return "has no settings.baseURL";
  const direct = directBase(effective.baseUrl) !== null;
  if (wire === "messages" && direct && !carriesManagedBearer(model, keyPath)) {
    return "posts on the messages wire to Copilot without the managed Authorization header (Copilot's Messages route refuses the anthropic package's x-api-key)";
  }
  return null;
}

/** Why the managed entry would not reach Copilot through our credential for the selected model,
 *  or null. `keyPath` is the key file the entry must name. */
function entryIssue(
  entry: Record<string, unknown>,
  id: string,
  keyPath: string,
  effective: EffectiveModel,
): string | null {
  const models = isRecord(entry.models) ? entry.models : {};
  const model = isRecord(models[id]) ? models[id] : {};
  return credentialIssue(entry, id, model, keyPath) ?? routeIssue(effective, model, keyPath);
}

/**
 * The verdict authorizes `--check`, the `oc` start, the live start, and the route, so a file that
 * exists but cannot be read is "other", never "none". opencode.json, the file copilot-env writes,
 * decides first (a user's opencode.jsonc beside it is theirs and is not read); the key file then
 * names the credential. A `model` string naming another provider is the user's ("custom"); one
 * naming ours with an id the entry does not list is "unlisted"; any other shape (the object form,
 * an `{env:}` reference) is the user's too and the entry's first model is judged for the start; no
 * entry, or no selection, is an unfinished wiring ("none"), the picker and the key reported so the
 * rows can say which half is missing. `selection` (a `-m copilot-env/<id>`) is the model judged.
 */
export function inspectOpencodeWiring(
  config: TextReadResult,
  key: OpencodeKeyRead,
  keyPath: string,
  expected: OpencodeRouteExpectation,
  selection: string | null = null,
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
  // No entry is the empty picker whatever the selection says; a selection of the user's beside an
  // entry is theirs; no selection at all (no file selection, nothing explicit) is the unfinished
  // wiring. An explicit selection needs no file selection: the model OpenCode will run is judged.
  if (entry === null || ids.models.length === 0) return noneStatus(token, ids);
  if (selection === null && file.foreign) return otherStatus("custom", ids);
  const selected = ids.selected;
  if (selected === null) return noneStatus(token, ids);
  if (!ids.models.includes(selected)) return otherStatus("unlisted", ids);
  return judgeSelected(entry, { ...ids, selected, token, keyPath, expected });
}

/** The file's `model` as the readers take it: the id under our provider (`ours`, null for none),
 *  whether it names another provider (`foreign`: the start refuses), whether it is a shape the
 *  readers do not judge (`other`: the start runs through it), and the label a report prints. */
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
  },
): OpencodeWiringStatus {
  const { models, defaultModel, selected, token, expected } = context;
  const ids: NamedIds = { models, defaultModel, selected };
  const effective = effectiveModel(entry, selected);
  const url = typeof effective.baseUrl === "string" ? effective.baseUrl : null;
  const issue = entryIssue(entry, selected, context.keyPath, effective);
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
    integrationId: mode.mode === "direct" ? headersIntegrationId(entry) : null,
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
): { configPath: string; keyPath: string; status: OpencodeWiringStatus } {
  const configPath = opencodeConfigPath(configDir);
  const keyPath = opencodeKeyPath(profile);
  const status = inspectOpencodeWiring(
    fs.readTextResult(configPath),
    readOpencodeKey(profile),
    keyPath,
    expected,
    selection,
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
