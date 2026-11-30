// Aliases are derived from the live catalog so they track new models without hand edits. The proxy's
// own normalizer already maps `claude-opus-4-8` -> `claude-opus-4.8`, so aliases cover only what it
// cannot parse: the `[1m]` suffix, reasoning-effort qualifiers, and the friendly shorthands.

import { isRecord } from "../utils/json.ts";
import type { CatalogWire } from "./config_registry.ts";

/** Copilot's display-only suffix on a 1M-context sibling; parseCatalogModels folds it into `is1m`, listings keep it. */
export const ONE_M_SUFFIX = "[1m]";

/** The `supported_endpoints` marker of Codex's only wire, which a web-search model must serve; upstream contract. */
export const RESPONSES_ENDPOINT = "/responses";

/** The context window that marks a 1M entry whose id carries no suffix. */
const ONE_M_TOKENS = 1_000_000;

/** `id` without the display-only `[1m]` suffix: what a client addresses either way. */
export function bareId(id: string): string {
  return id.endsWith(ONE_M_SUFFIX) ? id.slice(0, -ONE_M_SUFFIX.length) : id;
}

/** Copilot's `model_picker_category` tiers, cheapest first; an absent or unknown tier sorts last. Upstream strings. */
const PICKER_CATEGORY_RANK = ["lightweight", "versatile", "powerful"];

/** `id` has the display-only `[1m]` suffix stripped. */
export interface CatalogModel {
  id: string;
  is1m: boolean;
}

/** Malformed entries and bodies are skipped, never thrown on. Catalog order and duplicates are
 *  kept: a `[1m]` sibling arrives as a second entry under the bare id. */
export function parseCatalogModels(body: unknown): CatalogModel[] {
  const data = isRecord(body) && Array.isArray(body.data) ? body.data : [];
  const out: CatalogModel[] = [];
  for (const entry of data) {
    if (!isRecord(entry) || typeof entry.id !== "string") {
      continue;
    }
    const suffixed = entry.id.endsWith(ONE_M_SUFFIX);
    out.push({
      id: bareId(entry.id),
      is1m: suffixed || toEntry(entry, entry.id).contextWindow === ONE_M_TOKENS,
    });
  }
  return out;
}

/** A chat model the credential can pick, in catalog order. */
export interface AvailableModel {
  /** As listed, `[1m]` suffix and all: what a client addresses. */
  id: string;

  /** `model_picker_category`, Copilot's cost tier; null when the entry carries none. */
  category: string | null;

  /** `supported_endpoints` as listed; empty when the entry carries none. */
  endpoints: string[];
}

/** The proxy's own `/models` admission (picker-enabled, policy not disabled) narrowed to chat. */
function isPickableChatModel(entry: Record<string, unknown>): boolean {
  if (entry.model_picker_enabled !== true) return false;
  if (isRecord(entry.policy) && entry.policy.state === "disabled") return false;
  return isRecord(entry.capabilities) && entry.capabilities.type === "chat";
}

/**
 * The models a daemon or a Direct agent can address, as the proxy's own `/models` admits them
 * (a policy not disabled, picker-enabled) and narrowed to chat: an embeddings model answers no
 * chat request, and the legacy ids Copilot lists for no picker (`gpt-4o`, `gpt-3.5-turbo`) are
 * refused by its inference endpoints. Malformed entries and bodies are skipped, never thrown on.
 */
export function parseAvailableModels(body: unknown): AvailableModel[] {
  const data = isRecord(body) && Array.isArray(body.data) ? body.data : [];
  const out: AvailableModel[] = [];
  for (const entry of data) {
    if (!isRecord(entry) || typeof entry.id !== "string" || entry.id === "") continue;
    if (!isPickableChatModel(entry)) continue;

    const endpoints = Array.isArray(entry.supported_endpoints) ? entry.supported_endpoints : [];
    out.push({
      id: entry.id,
      category: nonEmptyString(entry.model_picker_category),
      endpoints: endpoints.filter((e): e is string => typeof e === "string"),
    });
  }
  return out;
}

function pickerCategoryRank(model: AvailableModel): number {
  const rank = model.category === null ? -1 : PICKER_CATEGORY_RANK.indexOf(model.category);
  return rank < 0 ? PICKER_CATEGORY_RANK.length : rank;
}

/** The `supported_endpoints` entry a wire needs; null = any chat model. */
function wireEndpoint(wire: CatalogWire): string | null {
  return wire === "responses" ? RESPONSES_ENDPOINT : null;
}

/** The cheapest available model serving `wire`: Copilot's tiers decide, the first listed wins a
 *  tie, null when nothing serves it. */
export function cheapestAvailableModel(
  models: readonly AvailableModel[],
  wire: CatalogWire,
): string | null {
  const endpoint = wireEndpoint(wire);
  let best: AvailableModel | undefined;
  for (const model of models) {
    if (endpoint !== null && !model.endpoints.includes(endpoint)) continue;
    if (best === undefined || pickerCategoryRank(model) < pickerCategoryRank(best)) best = model;
  }
  return best?.id ?? null;
}

/** The model a built-in default lands: `preferred` while the catalog lists it, else the cheapest
 *  listed model serving `wire`, and `preferred` again when nothing does (nothing better is
 *  known). A stored value never comes here: it is the user's choice. */
export function catalogModelPick(
  models: readonly AvailableModel[],
  preferred: string,
  wire: CatalogWire,
): string {
  if (models.some((m) => m.id === preferred)) return preferred;
  return cheapestAvailableModel(models, wire) ?? preferred;
}

interface ParsedModel {
  id: string;
  family: string;
  version: string;
  qualifier: string | null;
  is1m: boolean;
}

// A dash-or-dot version with an optional two-digit minor, then a qualifier; parseClaudeModels shows the splits.
const MODEL_ID_PATTERN = /^claude-([a-z]+)-(\d+(?:[.-]\d{1,2})?)(?:-(.+))?$/;

// The version and qualifier tokens newestGpt and isReducedGpt read; a minor is dotted, never dashed.
const GPT_ID_PATTERN = /^gpt-(\d+(?:\.\d+)?)(?:-(.+))?$/;

// Most capable first; `claude-latest` is the newest of the first family present. Upstream id contracts.
const CLAUDE_FAMILY_RANK = ["fable", "opus"];

/** The picker order Claude Desktop shows, most capable first; families outside it follow alphabetically. */
const CLAUDE_PICKER_ORDER = [...CLAUDE_FAMILY_RANK, "sonnet", "haiku"];

// Whole qualifier tokens, so `terra-preview` is reduced but a token merely containing `mini` is not; upstream ids.
const REDUCED_GPT_TIERS = new Set(["mini", "nano", "luna", "terra"]);

function compareVersion(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

/** The dash and dot spellings of every model and of its `[1m]` sibling (the base id when it has
 *  none); an alias equal to the id itself is skipped, since the proxy resolves an exact catalog id. */
function spellingAliases(parsed: ParsedModel[]): Record<string, string> {
  const oneMByKey = new Map<string, string>();
  for (const p of parsed) {
    if (p.is1m) {
      oneMByKey.set(`${p.family}|${p.version}`, p.id);
    }
  }

  const aliases: Record<string, string> = {};
  // Single-number versions hit the identity skip: the dash and dot forms of `claude-sonnet-5` are the id itself.
  const put = (key: string, target: string): void => {
    if (key !== target) {
      aliases[key] = target;
    }
  };
  for (const p of parsed) {
    const dashVersion = p.version.replace(".", "-");
    if (p.qualifier !== null) {
      put(`claude-${p.family}-${dashVersion}-${p.qualifier}`, p.id);
      continue;
    }
    put(`claude-${p.family}-${dashVersion}`, p.id);
    const oneM = oneMByKey.get(`${p.family}|${p.version}`) ?? p.id;
    put(`claude-${p.family}-${dashVersion}${ONE_M_SUFFIX}`, oneM);
    if (dashVersion !== p.version) {
      put(`claude-${p.family}-${p.version}${ONE_M_SUFFIX}`, oneM);
    }
  }
  return aliases;
}

/** `<family>` and `<family>[1m]` for every family present, the newest version preferring its 1m
 *  sibling. */
function familyAliases(parsed: ParsedModel[]): Record<string, string> {
  const aliases: Record<string, string> = {};
  // Sorted so the emitted map's key order is deterministic; a version tie still falls to catalog order.
  const families = [...new Set(parsed.map((p) => p.family))].sort();
  for (const family of families) {
    const pick = newestPreferring1m(parsed, family);
    if (pick) {
      aliases[family] = pick.id;
      aliases[`${family}${ONE_M_SUFFIX}`] = pick.id;
    }
  }
  return aliases;
}

/** `claude-latest` and its `[1m]` twin: the newest of the most capable frontier family present. */
function claudeLatestAliases(parsed: ParsedModel[]): Record<string, string> {
  for (const family of CLAUDE_FAMILY_RANK) {
    const pick = newestPreferring1m(parsed, family);
    if (pick) {
      return { "claude-latest": pick.id, [`claude-latest${ONE_M_SUFFIX}`]: pick.id };
    }
  }
  return {};
}

/**
 * Deterministic; identity mappings are skipped because the proxy resolves an unmapped exact catalog id itself.
 *   claude-opus-4-7-high            -> claude-opus-4.7-high
 *   claude-opus-4-7[1m]             -> the family+version's 1m sibling, else the base id
 *   <family>, <family>[1m]          -> newest of that family, preferring its 1m sibling
 *   claude-latest                   -> newest of the most capable frontier family present (CLAUDE_FAMILY_RANK);
 *                                      reduced families (sonnet, haiku) never qualify, so with no frontier
 *                                      family there is no `claude-latest`
 *   gpt-latest                      -> newest non-reduced GPT; bare beats qualified on ties
 */
export function generateAliases(catalog: CatalogModel[]): Record<string, string> {
  const parsed = parseClaudeModels(catalog);
  const aliases: Record<string, string> = {
    ...spellingAliases(parsed),
    ...familyAliases(parsed),
    ...claudeLatestAliases(parsed),
  };

  const gptLatest = newestGpt(catalog);
  if (gptLatest) {
    aliases["gpt-latest"] = gptLatest;
  }

  return aliases;
}

/** The Direct smoke's pick: the cheapest family present, newest version within it. A 1-token probe
 *  needs any model the account can drive, and the reduced families are the ones least often gated
 *  per plan, so this is the pick most likely to answer when Direct works at all. */
export function cheapestClaudeModel(catalog: CatalogModel[]): string | null {
  const parsed = parseClaudeModels(catalog);
  const present = new Set(parsed.map((p) => p.family));
  const families = [
    ...[...CLAUDE_PICKER_ORDER].reverse().filter((f) => present.has(f)),
    ...[...present].filter((f) => !CLAUDE_PICKER_ORDER.includes(f)).sort(),
  ];
  const family = families[0];
  if (family === undefined) return null;
  return newest(parsed, family, () => true)?.id ?? null;
}

/** The claude CLI smoke's second hop (src/claude/config.ts): the newest claude model Copilot
 *  lists, by version, then by the date a snapshot qualifier carries (a dated id over its undated
 *  twin), the first listed on a full tie. */
export function newestClaudeModel(catalog: CatalogModel[]): string | null {
  let best: ParsedModel | undefined;
  for (const p of parseClaudeModels(catalog)) {
    if (best === undefined) {
      best = p;
      continue;
    }
    const byVersion = compareVersion(p.version, best.version);
    if (byVersion > 0 || (byVersion === 0 && snapshotDate(p) > snapshotDate(best))) best = p;
  }
  return best?.id ?? null;
}

/** A snapshot qualifier's date (`20260301`) as a number; an undated id sorts below every dated one. */
function snapshotDate(p: ParsedModel): number {
  const token = p.qualifier?.split("-").find((t) => /^\d{8}$/.test(t));
  return token === undefined ? 0 : Number(token);
}

/** A reduced GPT tier (`gpt-6-mini`, `gpt-6-nano`): cheaper, and rarely gated. The same token
 *  match `gpt-latest` uses to skip them. */
export function isReducedGpt(id: string): boolean {
  const qualifier = GPT_ID_PATTERN.exec(id)?.[2];
  return qualifier?.split("-").some((t) => REDUCED_GPT_TIERS.has(t)) ?? false;
}

/** On a version tie the bare id wins, so `gpt-6` beats `gpt-6-<qualifier>`. */
function newestGpt(catalog: CatalogModel[]): string | undefined {
  let best: { id: string; version: string; bare: boolean } | undefined;
  for (const model of catalog) {
    const match = GPT_ID_PATTERN.exec(model.id);
    if (!match) {
      continue;
    }
    const [, version, qualifier] = match;
    if (version === undefined) {
      continue;
    }
    if (isReducedGpt(model.id)) {
      continue;
    }
    const bare = qualifier === undefined;
    const cmp = best ? compareVersion(version, best.version) : 1;
    if (!best || cmp > 0 || (cmp === 0 && bare && !best.bare)) {
      best = { id: model.id, version, bare };
    }
  }
  return best?.id;
}

/**
 * Non-Claude ids are skipped: clients address those directly. The ONE place MODEL_ID_PATTERN is
 * applied: the version accepts dash or dot (the live catalog returns `claude-opus-4-8`; a hand-built
 * `claude-opus-4.8` is also valid) and an optional minor part capped at two digits.
 *   claude-sonnet-5            -> version 5, no qualifier
 *   claude-haiku-4-5           -> version 4.5 (greedy), not version 4 with qualifier 5
 *   claude-fable-5-1m          -> version 5, qualifier 1m (backtracks)
 *   claude-fable-5-20251001    -> version 5, qualifier 20251001, not version 5.20251001 (the 2-digit cap)
 */
function parseClaudeModels(catalog: CatalogModel[]): ParsedModel[] {
  const parsed: ParsedModel[] = [];
  for (const model of catalog) {
    const match = MODEL_ID_PATTERN.exec(model.id);
    if (!match) {
      continue;
    }
    const [, family, rawVersion, qualifier] = match;
    if (family === undefined || rawVersion === undefined) {
      continue;
    }
    // Canonical dot form ("4-8" -> "4.8") keeps sibling lookups and version compares separator-agnostic.
    const version = rawVersion.replace("-", ".");
    parsed.push({ id: model.id, family, version, qualifier: qualifier ?? null, is1m: model.is1m });
  }
  return parsed;
}

/** One row of the Claude picker list; `familyDefault` marks the same pick the `<family>` alias makes. */
export interface ClaudeCatalogRow {
  family: string;

  id: string;

  is1m: boolean;

  familyDefault: boolean;
}

/** The whole picker list (the Claude Desktop model list) rather than an alias map: deduped by id (a
 *  1m sibling folds into `is1m`). Desktop takes the FIRST row as the default model, so families
 *  come most capable first (CLAUDE_PICKER_ORDER), newest-first within. */
export function claudeCatalogRows(catalog: CatalogModel[]): ClaudeCatalogRow[] {
  const byId = new Map<string, ParsedModel>();
  for (const p of parseClaudeModels(catalog)) {
    const prev = byId.get(p.id);
    if (prev === undefined) byId.set(p.id, { ...p });
    else prev.is1m = prev.is1m || p.is1m;
  }
  const unique = [...byId.values()];
  const present = new Set(unique.map((p) => p.family));
  const families = [
    ...CLAUDE_PICKER_ORDER.filter((f) => present.has(f)),
    ...[...present].filter((f) => !CLAUDE_PICKER_ORDER.includes(f)).sort(),
  ];
  const rows: ClaudeCatalogRow[] = [];
  for (const family of families) {
    const pick = newestPreferring1m(unique, family);
    const members = unique
      .filter((p) => p.family === family)
      .sort((a, b) => compareVersion(b.version, a.version));
    for (const m of members) {
      rows.push({ family, id: m.id, is1m: m.is1m, familyDefault: m.id === pick?.id });
    }
  }
  return rows;
}

function newest(
  parsed: ParsedModel[],
  family: string,
  predicate: (p: ParsedModel) => boolean,
): ParsedModel | undefined {
  let best: ParsedModel | undefined;
  for (const p of parsed) {
    if (
      p.family === family &&
      predicate(p) &&
      (!best || compareVersion(p.version, best.version) > 0)
    ) {
      best = p;
    }
  }
  return best;
}

/** The 1m sibling of the newest version wins over the newest version itself. */
function newestPreferring1m(parsed: ParsedModel[], family: string): ParsedModel | undefined {
  const pick = newest(parsed, family, () => true);
  if (!pick) {
    return undefined;
  }
  return newest(parsed, family, (p) => p.is1m && p.version === pick.version) ?? pick;
}

export interface ModelListEntry {
  /** Upstream `id`, VERBATIM (`[1m]` suffix included); duplicates merge field-wise. */
  id: string;

  /** Upstream `name`; null when absent or empty. */
  name: string | null;

  /** Upstream `vendor`; null when absent or empty. */
  vendor: string | null;

  /** Upstream `capabilities.type` ("chat", "embeddings", ...). */
  type: string | null;

  /** Upstream `capabilities.limits.max_context_window_tokens`. */
  contextWindow: number | null;

  /** Upstream `capabilities.limits.max_output_tokens`. */
  maxOutput: number | null;

  /** Upstream `preview`; absent parses as false, so a merge keeps any true. */
  preview: boolean;

  /** Not advertised by the own identity's catalog but VERIFIED servable under it (discovery.ts).
   *  parseModelList never sets it. */
  unlisted?: boolean;

  /** The identities whose catalog lists the model (the own one too for an `unlisted` row), in probe
   *  order. Absent on a proxy listing, which sees one catalog. parseModelList never sets it. */
  identities?: string[];
}

/** One known identity's /models answer (discovery.ts): its raw body, or that it gave none (the
 *  fetch failure is narrated where it happened). */
export type IdentityCatalog =
  | { identity: string; kind: "catalog"; body: unknown }
  | { identity: string; kind: "unanswered" };

/** What discovery.ts found around the own identity's catalog. */
interface Discovered {
  identity: string;
  catalogs: IdentityCatalog[];
  models: CatalogModel[];
  unlisted: string[];
}

/** A Direct listing's row: a catalog row plus the identities whose catalog lists it (the own one
 *  too for a verified `unlisted` row), in probe order. */
export type DirectModelRow = ModelListEntry & { identities: string[] };

/** A verified extra no catalog lists, as an Anthropic chat row: the allowlist names Claude ids only. */
function unlistedRow(id: string, model: CatalogModel): ModelListEntry {
  return {
    id,
    name: null,
    vendor: "Anthropic",
    type: "chat",
    // The 1m probe proved the window class; a non-1m extra's exact cap is unknown.
    contextWindow: model.is1m ? 1_000_000 : null,
    maxOutput: null,
    preview: false,
  };
}

/** Adds every sibling catalog's rows `rows` lacks, with that sibling's labels. A `catalog` body is
 *  the envelope: discovery.ts turns any other 2xx into `unanswered`. */
function joinSiblingRows(rows: Map<string, DirectModelRow>, discovered: Discovered): void {
  for (const catalog of discovered.catalogs) {
    if (catalog.identity === discovered.identity || catalog.kind !== "catalog") continue;
    for (const entry of parseModelList(catalog.body)) {
      if (!rows.has(entry.id)) rows.set(entry.id, { ...entry, identities: [] });
    }
  }
}

/** Adds the verified extras no catalog lists, as Anthropic rows; a verified extra a sibling lists
 *  keeps the sibling's labels, and the 1m probe fills a window the sibling left out. */
function joinUnlisted(rows: Map<string, DirectModelRow>, discovered: Discovered): void {
  for (const id of discovered.unlisted) {
    const model = discovered.models.find((m) => m.id === id);
    if (model === undefined) continue;
    const row = rows.get(id) ?? { ...unlistedRow(id, model), identities: [] };
    row.contextWindow ??= model.is1m ? 1_000_000 : null;
    rows.set(id, row);
  }
}

/** The bare ids each answered catalog lists, in probe order. */
interface ListedIds {
  identity: string;
  ids: Set<string>;
}

/** The identities listing the bare id `bare` (`x` and `x[1m]` are one model to Copilot's inference,
 *  the suffix display-only), plus the own one when verification proved it servable there. */
function identitiesListing(
  bare: string,
  listed: ListedIds[],
  own: string,
  verified: boolean,
): string[] {
  return listed
    .filter((c) => c.ids.has(bare) || (verified && c.identity === own))
    .map((c) => c.identity);
}

/** The row shape behind `agent profile models --direct`: the own catalog's rows, every id a sibling
 *  identity lists (labels from the first sibling listing it), and the verified extras, each carrying
 *  the identities whose catalog lists its bare id, id-sorted. A row whose bare id verification
 *  proved servable is tagged `unlisted` and always carries the own identity. */
export function mergeDiscoveredModels(
  entries: ModelListEntry[],
  discovered: Discovered,
): DirectModelRow[] {
  const rows = new Map<string, DirectModelRow>();
  for (const entry of entries) rows.set(entry.id, { ...entry, identities: [] });
  joinSiblingRows(rows, discovered);
  joinUnlisted(rows, discovered);

  const listed = discovered.catalogs.flatMap((catalog): ListedIds[] =>
    catalog.kind === "catalog"
      ? [
          {
            identity: catalog.identity,
            ids: new Set(parseCatalogModels(catalog.body).map((m) => m.id)),
          },
        ]
      : [],
  );
  const verifiedIds = new Set(discovered.unlisted.map(bareId));
  for (const row of rows.values()) {
    const bare = bareId(row.id);
    const verified = verifiedIds.has(bare);
    if (verified) row.unlisted = true;
    row.identities = identitiesListing(bare, listed, discovered.identity, verified);
  }
  return [...rows.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function positiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function toEntry(raw: Record<string, unknown>, id: string): ModelListEntry {
  const capabilities = isRecord(raw.capabilities) ? raw.capabilities : {};
  const limits = isRecord(capabilities.limits) ? capabilities.limits : {};
  return {
    id,
    name: nonEmptyString(raw.name),
    vendor: nonEmptyString(raw.vendor),
    type: nonEmptyString(capabilities.type),
    contextWindow: positiveNumber(limits.max_context_window_tokens),
    maxOutput: positiveNumber(limits.max_output_tokens),
    preview: raw.preview === true,
  };
}

/**
 * The ONE pipeline behind `agent profile models` and the Claude Desktop model list. Ids are kept VERBATIM,
 * `[1m]` suffix included: the listing answers "what can a client address", not "what is distinct".
 *   no `data` array   -> ERROR, so upstream schema drift cannot silently print "no models"
 *   `{data: []}`      -> a valid empty catalog
 *   duplicate ids     -> merged field-wise, first non-null wins, so a bare duplicate cannot mask a named one
 */
export function parseModelList(body: unknown): ModelListEntry[] {
  if (!isRecord(body) || !Array.isArray(body.data)) {
    throw new Error("unexpected /models response shape (no data array)");
  }
  const byId = new Map<string, ModelListEntry>();
  for (const raw of body.data) {
    if (!isRecord(raw) || typeof raw.id !== "string" || raw.id === "") {
      continue;
    }
    const entry = toEntry(raw, raw.id);
    const existing = byId.get(entry.id);
    if (existing === undefined) {
      byId.set(entry.id, entry);
      continue;
    }
    existing.name ??= entry.name;
    existing.vendor ??= entry.vendor;
    existing.type ??= entry.type;
    existing.contextWindow ??= entry.contextWindow;
    existing.maxOutput ??= entry.maxOutput;
    // preview has no "missing" state (absent parses as false), so any-true wins.
    existing.preview ||= entry.preview;
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}
