// The listing behind `agent profile models` and the Claude Desktop model list: ids kept verbatim,
// duplicates merged field-wise, and the Direct rows joined with what discovery found.
import { isRecord } from "../../lib/text/json.ts";
import { byCodeUnit } from "../../lib/text/order.ts";
import { bareId, type CatalogModel, parseCatalogModels, toEntry } from "./models.ts";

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

  /** Not in the own catalog but VERIFIED servable under its identity (discovery.ts); parseModelList never sets it. */
  unlisted?: boolean;

  /** Identities whose catalog lists it (the own one too when `unlisted`), in probe order; absent on a proxy listing. */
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
  return [...rows.values()].sort((a, b) => byCodeUnit(a.id, b.id));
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
  return [...byId.values()].sort((a, b) => byCodeUnit(a.id, b.id));
}
