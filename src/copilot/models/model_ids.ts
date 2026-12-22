// The grammar of Copilot's model ids and what is derived from it: the alias map the proxy is
// told, the picks the smokes make, and the Claude picker rows.
// Aliases are derived from the live catalog so they track new models without hand edits. The proxy's
// own normalizer already maps `claude-opus-4-8` -> `claude-opus-4.8`, so aliases cover only what it
// cannot parse: the `[1m]` suffix, reasoning-effort qualifiers, and the friendly shorthands.
import { GPT_SMALL_ALIAS } from "../../store/config_registry.ts";
import type { ModelListEntry } from "./model_list.ts";
import {
  type AvailableModel,
  bareId,
  type CatalogModel,
  type CatalogView,
  catalogModelOf,
  LIGHTWEIGHT_TIER,
  ONE_M_SUFFIX,
  parseAvailableModels,
  parseCatalogModels,
} from "./models.ts";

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

// The small Claude pick's name. No catalog default names it, unlike GPT_SMALL_ALIAS in the config registry.
const CLAUDE_SMALL_ALIAS = "claude-small";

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
 *   claude-latest                   -> newest of the most capable frontier family present (CLAUDE_FAMILY_RANK); none without one
 *   gpt-latest                      -> newest non-reduced GPT; bare beats qualified on ties
 * The small picks need the picker flag, which this list lacks: smallAliases adds them.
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

interface GptCandidate {
  id: string;
  version: string;
  qualifierTokens: number;
}

/** Newer wins; on a version tie fewer qualifier tokens win (`luna` over `luna-utility`); an equal
 *  candidate loses, so the first listed stays. */
function outranksSmall(candidate: GptCandidate, best: GptCandidate | undefined): boolean {
  if (best === undefined) return true;

  const byVersion = compareVersion(candidate.version, best.version);
  if (byVersion !== 0) return byVersion > 0;

  return candidate.qualifierTokens < best.qualifierTokens;
}

/**
 * `gpt-small`: the newest GPT in Copilot's lightweight tier among the models the credential can
 * pick. The tier comes from Copilot, not the id: the small tier's names rotate (`mini`, `nano`,
 * then `luna`), and `terra` sits in the versatile tier though isReducedGpt counts it reduced.
 * Empty when no lightweight GPT is listed.
 */
export function smallGptAlias(available: readonly AvailableModel[]): Record<string, string> {
  let best: GptCandidate | undefined;
  for (const model of available) {
    const match = GPT_ID_PATTERN.exec(model.id);
    const version = match?.[1];
    if (version === undefined || model.category !== LIGHTWEIGHT_TIER) continue;

    const qualifier = match?.[2];
    const candidate = {
      id: model.id,
      version,
      qualifierTokens: qualifier === undefined ? 0 : qualifier.split("-").length,
    };
    if (outranksSmall(candidate, best)) best = candidate;
  }
  return best === undefined ? {} : { [GPT_SMALL_ALIAS]: best.id };
}

/** `gpt-small` and `claude-small` over the models the credential can pick, so a hidden
 *  (picker-disabled) row names neither. The GPT follows Copilot's tier (smallGptAlias). The Claude
 *  one is the Direct probe's pick (cheapestClaudeModel) over the same rows, in their order. */
function smallAliases(available: readonly AvailableModel[]): Record<string, string> {
  const aliases = smallGptAlias(available);

  const claudeSmall = cheapestClaudeModel(available.map(catalogModelOf));
  if (claudeSmall !== null) aliases[CLAUDE_SMALL_ALIAS] = claudeSmall;

  return aliases;
}

/** One `/models` body as the two consumers of a catalog read it (the post-start landing in
 *  proxy/model_aliases.ts, the MCP web search in copilot/web_search.ts): the pickable models and
 *  the whole alias map, the small picks included. */
export function catalogViewOf(raw: unknown): CatalogView {
  const models = parseAvailableModels(raw);
  return {
    models,
    aliases: { ...generateAliases(parseCatalogModels(raw)), ...smallAliases(models) },
  };
}

/** The Direct smoke's pick, and `claude-small`'s target (smallAliases): the cheapest family present,
 *  newest version within it. A 1-token probe needs any model the account can drive. The reduced
 *  families are the ones least often gated per plan, so this is the pick most likely to answer when
 *  Direct works at all. */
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

/** The claude CLI smoke's second hop (src/harness/live_probe.ts): the newest claude model Copilot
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

/** Whether the Claude wiring addresses `id`, its `[1m]` suffix aside: parseClaudeModels keeps it. The
 *  id alone decides, so a model no catalog lists can be asked about. */
export function isClaudeModelId(id: string): boolean {
  return parseClaudeModels([{ id: bareId(id), is1m: false }]).length > 0;
}

/** The aliases of a map that name a pick: `gpt-latest`, `gpt-small`, `claude-latest`,
 *  `claude-small`, `<family>`, their `[1m]` twins; the spelling aliases, which respell a catalog
 *  id, are left out. The listings show these beside the model each resolves to. */
export function pickAliases(aliases: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(aliases).filter(([alias]) => !isClaudeModelId(alias)));
}

/** The picks over the catalog rows a listing shows, matched on the VERBATIM id, so a `[1m]` twin
 *  the listing leaves out casts no vote for its bare sibling; in catalog order, so a tie falls as
 *  the daemon's own map falls. A row no catalog entry carries (a verified unlisted one) names none.
 *  The small picks read the picker fields of the shown rows the same way (smallAliases). */
export function pickAliasesOver(
  catalog: unknown,
  rows: readonly ModelListEntry[],
): Record<string, string> {
  const shown = new Set(rows.map((row) => row.id));
  const available = parseAvailableModels(catalog).filter((model) => shown.has(model.id));
  return pickAliases({
    ...generateAliases(parseCatalogModels(catalog, (id) => shown.has(id))),
    ...smallAliases(available),
  });
}

/** The pick names copilot-env pushes for these rows, each at the target the daemon's LIVE map
 *  holds: what the daemon resolves today, whatever the last sync landed. A name the daemon never
 *  received, or whose target it does not list, is left out; the daemon's own default mappings
 *  (`codex-auto-review`) are no pick names, so they never show. The small picks are names the
 *  rows cannot derive (no picker fields on them), so they are read off the live map alone. */
export function listedAliases(
  live: Readonly<Record<string, string>>,
  rows: readonly ModelListEntry[],
): Record<string, string> {
  const listed = new Set(rows.map((row) => bareId(row.id)));
  const names = [
    ...Object.keys(pickAliases(generateAliases(rows.map(catalogModelOf)))),
    GPT_SMALL_ALIAS,
    CLAUDE_SMALL_ALIAS,
  ];
  const held: [string, string][] = [];
  for (const alias of names) {
    const target = live[alias];
    if (target !== undefined && listed.has(target)) held.push([alias, target]);
  }
  return Object.fromEntries(held);
}

/** The alias names per model they resolve to, each list in the map's order. */
export function aliasesByTarget(aliases: Readonly<Record<string, string>>): Map<string, string[]> {
  const byTarget = new Map<string, string[]>();
  for (const [alias, target] of Object.entries(aliases)) {
    byTarget.getOrInsertComputed(target, () => []).push(alias);
  }
  return byTarget;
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
