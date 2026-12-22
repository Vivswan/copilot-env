// The `/models` body parsers and the field readers behind them: what a client can address
// (parseCatalogModels), what a credential can pick (parseAvailableModels), and the picks a
// built-in default lands.
import * as v from "valibot";
import { isRecord, type NonEmpty, nonEmpty, positiveNumber } from "../../lib/text/json.ts";
import type { CatalogWire } from "../../store/config_registry.ts";
import type { ModelListEntry } from "./model_list.ts";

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

/** A row a client could address: a string id, every other field kept as it came. */
const MODEL_ROW = v.looseObject({ id: v.string() });

type ModelRow = v.InferOutput<typeof MODEL_ROW>;

/** Null when the body carries no `data` array: each parser decides whether that is an empty
 *  catalog or an error, and keeps its own row policy on top. */
export function modelRows(body: unknown): ModelRow[] | null {
  if (!isRecord(body) || !Array.isArray(body.data)) return null;
  return body.data.filter((row): row is ModelRow => v.is(MODEL_ROW, row));
}

/** A listing row as the alias grammar reads it (generateAliases): the bare id, and `is1m` from
 *  the display suffix or a 1M window. The one fold, for a raw body and for merged rows alike. */
export function catalogModelOf(entry: ModelListEntry): CatalogModel {
  return {
    id: bareId(entry.id),
    is1m: entry.id.endsWith(ONE_M_SUFFIX) || entry.contextWindow === ONE_M_TOKENS,
  };
}

/** Malformed entries and bodies are skipped, never thrown on. Catalog order and duplicates are
 *  kept: a `[1m]` sibling arrives as a second entry under the bare id. `keep` selects entries by
 *  their verbatim id before the fold, so a `[1m]` twin can be left out on its own. */
export function parseCatalogModels(
  body: unknown,
  keep: (id: string) => boolean = () => true,
): CatalogModel[] {
  return (modelRows(body) ?? [])
    .filter((entry) => keep(entry.id))
    .map((entry) => catalogModelOf(toEntry(entry, entry.id)));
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

/** A picker-enabled chat entry. The catalog's `policy.state` is never read: it mirrors a
 *  settings page that can be wrong, and what Copilot serves is the truth. */
function isPickableChatModel(entry: Record<string, unknown>): boolean {
  if (entry.model_picker_enabled !== true) return false;
  return isRecord(entry.capabilities) && entry.capabilities.type === "chat";
}

/**
 * The models a daemon or a Direct agent offers: picker-enabled and narrowed to chat. An
 * embeddings model answers no chat request, and the legacy ids Copilot lists for no picker
 * (`gpt-4o`, `gpt-3.5-turbo`) follow that flag out, though /chat/completions still answered
 * gpt-4o and gpt-4.1 under grok's identity (2026-12-10). Malformed entries and bodies are
 * skipped, never thrown on.
 */
export function parseAvailableModels(body: unknown): AvailableModel[] {
  const out: AvailableModel[] = [];
  for (const entry of modelRows(body) ?? []) {
    if (entry.id === "" || !isPickableChatModel(entry)) continue;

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

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** The strings of a list, the ill-typed members dropped; null for anything else, an empty or
 *  all-ill-typed list included, which says nothing, like an absent one. */
function stringList(value: unknown): NonEmpty<string> | null {
  if (!Array.isArray(value)) return null;
  return nonEmpty(value.filter((item): item is string => typeof item === "string"));
}

export function toEntry(raw: Record<string, unknown>, id: string): ModelListEntry {
  const capabilities = isRecord(raw.capabilities) ? raw.capabilities : {};
  const limits = isRecord(capabilities.limits) ? capabilities.limits : {};
  const supports = isRecord(capabilities.supports) ? capabilities.supports : {};
  return {
    id,
    name: nonEmptyString(raw.name),
    vendor: nonEmptyString(raw.vendor),
    type: nonEmptyString(capabilities.type),
    contextWindow: positiveNumber(limits.max_context_window_tokens),
    maxOutput: positiveNumber(limits.max_output_tokens),
    preview: raw.preview === true,
    reasoningEfforts: stringList(supports.reasoning_effort),
  };
}
