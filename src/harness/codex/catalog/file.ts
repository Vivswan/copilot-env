// Codex's bundled catalog understates Copilot's per-model serving limits (gpt-5.5 ships as 272k
// against a 1.05M window), which the single global `model_context_window` cannot express.
// `model_catalog_json` REPLACES the bundled catalog and a missing or unparseable file is a Codex
// startup error, so the file is written whole (one atomic write) and never with a schema the
// installed codex rejected, and config.ts references it only when it exists.
//   unknown fields ignored (0.152.0 through main) -> the file is a SUPERSET of the installed CLI's
//                                                    dump; that CLI is ASKED to parse it, and no
//                                                    answer (no codex, spent probe budget) still
//                                                    writes and references it, unverified
//   one ATTEMPT per day, not one success          -> a broken upstream never retries inside every
//                                                    launch
//   `agent config set codex.model-catalog true` -> opt-in; off, config.ts and
//                                                    reference.ts remove it
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import * as path from "node:path";
import * as v from "valibot";
import { bareId, RESPONSES_ENDPOINT } from "../../../copilot/models/models.ts";
import { errMessage } from "../../../lib/errors/error.ts";
import * as fs from "../../../lib/fs/facade.ts";
import { removeScratchDir, type ScratchDir, scratchDir } from "../../../lib/fs/facade.ts";
import { childEnv } from "../../../lib/os/command.ts";
import { liveLookupsDisabled } from "../../../lib/os/live_lookups.ts";
import { createStderrLogger } from "../../../lib/terminal/logger.ts";
import { caught } from "../../../lib/terminal/message.ts";
import { sha256Hex } from "../../../lib/text/digest.ts";
import { isRecord } from "../../../lib/text/json.ts";
import { byCodeUnit } from "../../../lib/text/order.ts";
import { stringifyToml } from "../../../lib/text/toml.ts";
import { isDue } from "../../../lib/time/time.ts";
import { type CatalogSource, fetchRawModels } from "../../../proxy/catalog_source.ts";
import { CopilotEnvConfig } from "../../../store/env_config.ts";
import { CopilotEnvState } from "../../../store/env_state.ts";
import { CopilotApiPaths } from "../../../store/paths.ts";
import { agentProfileVerbCommand } from "../../../store/profile.ts";
import { type AgentCliLook, resolveAgentCli } from "../../cli/clis.ts";
import { type DirectWiring, harnessDirectWiring, renderDirectWiring } from "../../wiring/direct.ts";
import { codexUserAgent } from "../../wiring/direct_user_agent.ts";
import { codexConfigPath } from "../paths.ts";
import { CODEX_VERSION_TIMEOUT_MS, installedCodexVersion } from "../version.ts";

// Warnings to stderr: the refresh rides inside a launch or a wiring write and owns no stdout.
const logger = createStderrLogger();

/** Bump when patchModelCatalog's OUTPUT changes shape: the mismatch bypasses the daily throttle once. */
export const CATALOG_PATCH_VERSION = 3;

// A local-only run (no network) that may still cold-start the CLI.
const BUNDLED_DUMP_TIMEOUT_MS = 5000;

// One budget for EVERY probe spawn in this process, generation and the reference sync alike (probeBudgetLeftMs).
const CATALOG_PROBE_TIMEOUT_MS = 5000;

// One deadline over the whole Copilot fetch, identity probes included (a PAT can chain several before the GET).
const COPILOT_FETCH_BUDGET_MS = 5000;

// Past the refresh's end-to-end deadline the cache writes (acceptance memo, ownership ledger) are skipped.
const REFRESH_DEADLINE_MS =
  CODEX_VERSION_TIMEOUT_MS +
  COPILOT_FETCH_BUDGET_MS +
  BUNDLED_DUMP_TIMEOUT_MS +
  CATALOG_PROBE_TIMEOUT_MS;

// Null outside a refresh: writes allowed.
let refreshDeadlineAt: number | null = null;

/** False once the running refresh has passed its deadline: bookkeeping writes are skipped rather
 *  than waiting on a lock. */
export function catalogBookkeepingAllowed(): boolean {
  return refreshDeadlineAt === null || Date.now() < refreshDeadlineAt;
}

/** The refresh AND the reference sync that follows it run under one deadline, so every bookkeeping
 *  write along the way answers to the same clock. */
export async function withCatalogRefreshDeadline<T>(work: () => Promise<T>): Promise<T> {
  refreshDeadlineAt = Date.now() + REFRESH_DEADLINE_MS;
  try {
    return await work();
  } finally {
    refreshDeadlineAt = null;
  }
}

export interface CopilotModelLimits {
  maxContextWindowTokens: number;
  maxPromptTokens: number;
}

/** A list the parser guarantees non-empty (an empty list reads as "unadvertised"). */
type NonEmpty<T> = [T, ...T[]];

function nonEmpty<T>(list: T[]): NonEmpty<T> | null {
  const [first, ...rest] = list;
  return first === undefined ? null : [first, ...rest];
}

/** One Copilot `/models` entry as the patcher consumes it (parseCopilotModels). */
export interface CopilotCatalogModel {
  /** Both required: an entry missing either is skipped (parseCopilotModels). */
  limits: CopilotModelLimits;

  /** Copilot's display name, or null when absent. */
  name: string | null;

  /** The reasoning efforts Copilot accepts, or null when not advertised. */
  reasoningEfforts: NonEmpty<string> | null;

  /** Copilot's `supports.parallel_tool_calls`, or null when not advertised. */
  parallelToolCalls: boolean | null;

  /** Codex can drive it: a chat model served on `/responses` and in Copilot's picker. */
  codexServable: boolean;
}

const TOKEN_LIMIT_SCHEMA = v.pipe(v.number(), v.finite(), v.gtValue(0));

const LIMITS_SCHEMA = v.object({
  max_context_window_tokens: TOKEN_LIMIT_SCHEMA,
  max_prompt_tokens: TOKEN_LIMIT_SCHEMA,
});

/** Both limits as positive finite numbers, else null. */
function parseLimits(limits: unknown): CopilotModelLimits | null {
  const parsed = v.safeParse(LIMITS_SCHEMA, limits);
  if (!parsed.success) return null;
  return {
    maxContextWindowTokens: parsed.output.max_context_window_tokens,
    maxPromptTokens: parsed.output.max_prompt_tokens,
  };
}

/** One `/models` entry as its id (a display-only `[1m]` suffix stripped) and model; null for an
 *  entry without an id or either limit. */
function parseCopilotModel(entry: unknown): [string, CopilotCatalogModel] | null {
  if (!isRecord(entry) || typeof entry.id !== "string") return null;
  const id = bareId(entry.id);
  const capabilities = entry.capabilities;
  if (!isRecord(capabilities)) return null;
  const limits = parseLimits(capabilities.limits);
  if (limits === null) return null;
  const supports = isRecord(capabilities.supports) ? capabilities.supports : {};
  // An empty (or all ill-typed) list says nothing: unadvertised, like an absent one.
  const efforts = Array.isArray(supports.reasoning_effort)
    ? supports.reasoning_effort.filter((e): e is string => typeof e === "string")
    : [];
  const endpoints = Array.isArray(entry.supported_endpoints) ? entry.supported_endpoints : [];
  const model: CopilotCatalogModel = {
    limits,
    name: typeof entry.name === "string" ? entry.name : null,
    reasoningEfforts: nonEmpty(efforts),
    parallelToolCalls:
      typeof supports.parallel_tool_calls === "boolean" ? supports.parallel_tool_calls : null,
    codexServable:
      capabilities.type === "chat" &&
      entry.model_picker_enabled === true &&
      endpoints.includes(RESPONSES_ENDPOINT),
  };
  return [id, model];
}

/** The body has the same shape upstream and via the proxy. Entries missing either limit are skipped
 *  (the limits are what the overlay exists for); a display-only `[1m]` id suffix is stripped. */
export function parseCopilotModels(body: unknown): Map<string, CopilotCatalogModel> {
  const out = new Map<string, CopilotCatalogModel>();
  const data = isRecord(body) && Array.isArray(body.data) ? body.data : [];
  for (const entry of data) {
    const parsed = parseCopilotModel(entry);
    if (parsed === null) continue;
    const [id, model] = parsed;
    const existing = out.get(id);
    out.set(id, existing === undefined ? model : mergeCopilotModels(existing, model));
  }
  return out;
}

/** Two entries for one id (a base and its `[1m]` twin) merge so input order cannot decide what
 *  survives. Twins with equal windows, which Copilot does not serve, keep the first seen.
 *    limits                             -> the larger window's, alone
 *    name, efforts, parallel tool calls -> the larger window's; the other fills a null
 *    codexServable                      -> true when either is */
function mergeCopilotModels(a: CopilotCatalogModel, b: CopilotCatalogModel): CopilotCatalogModel {
  const [first, second] =
    b.limits.maxContextWindowTokens > a.limits.maxContextWindowTokens ? [b, a] : [a, b];
  return {
    limits: first.limits,
    name: first.name ?? second.name,
    reasoningEfforts: first.reasoningEfforts ?? second.reasoningEfforts,
    parallelToolCalls: first.parallelToolCalls ?? second.parallelToolCalls,
    codexServable: first.codexServable || second.codexServable,
  };
}

/** Which listed ids Codex can call: the models its parse of `catalog`, its own, keeps as servable. */
export function codexCallable(catalog: unknown): (id: string) => boolean {
  const models = parseCopilotModels(catalog);
  return (id) => models.get(bareId(id))?.codexServable === true;
}

/** Fields a Codex consumer requires that no public dump carries (a dump value always wins).
 *  `supports_parallel_tool_calls` is required at startup by a codex-core build sharing ~/.codex
 *  (seen 2026-09-04), absent from ModelInfo in every public tag 0.152.0..main. */
function requiredExtras(copilot: CopilotCatalogModel | undefined): Record<string, unknown> {
  return { supports_parallel_tool_calls: copilot?.parallelToolCalls ?? false };
}

// The numbered OpenAI family, `gpt-<major>[.<minor>[.<patch>]]` with an optional `-<variant>` (gptVersion).
const GPT_SLUG = /^gpt-(\d+(?:\.\d+){0,2})(?=-|$)/;

/** One ordered integer: 5.6 -> 5006000, 5.10 -> 5010000, 5.3.1 -> 5003001. Null outside the
 *  numbered family (the only entries a Copilot-only model can be cloned from, and the only Copilot
 *  ids cloned: a codename like gpt-daybreak-* has no version to place it by), including a minor or
 *  patch past 999, which the encoding could not keep apart. */
function gptVersion(slug: string): number | null {
  const match = GPT_SLUG.exec(slug);
  if (match === null) return null;
  const [major = 0, minor = 0, patch = 0] = (match[1] ?? "").split(".").map(Number);
  if (minor > 999 || patch > 999) return null;
  return major * 1_000_000 + minor * 1000 + patch;
}

function commonPrefixLength(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

/** A bundled entry of the numbered family, which a Copilot-only model can be cloned from. */
interface Donor {
  slug: string;
  model: Record<string, unknown>;
}

/** The same version with the longest shared slug prefix (gpt-5.6-sol-fast -> gpt-5.6-sol), else the
 *  nearest version, newer on a tie (gpt-6-astra -> gpt-5.6-*, gpt-5.3-codex -> gpt-5.4); dump order
 *  breaks remaining ties. Null when no gpt-* entry exists. */
function pickDonor(id: string, donors: readonly Donor[]): Record<string, unknown> | null {
  const version = gptVersion(id);
  if (version === null) return null;
  let best: { distance: number; tieBreak: number; model: Record<string, unknown> } | null = null;
  for (const donor of donors) {
    const donorVersion = gptVersion(donor.slug);
    if (donorVersion === null) continue;
    const distance = Math.abs(version - donorVersion);
    // Lower wins on both: closest version first, then the longest shared prefix (same version) or
    // the newest donor (different version).
    const tieBreak = distance === 0 ? -commonPrefixLength(id, donor.slug) : -donorVersion;
    if (
      best === null ||
      distance < best.distance ||
      (distance === best.distance && tieBreak < best.tieBreak)
    ) {
      best = { distance, tieBreak, model: donor.model };
    }
  }
  return best?.model ?? null;
}

/** `effective_context_window_percent` = floor(prompt/window * 100): Codex compacts at that fraction
 *  and Copilot rejects prompts over its per-request cap, so the default 95% of a 1.05M window would
 *  413 upstream before Codex ever auto-compacts. False (no write) on a degenerate ratio. */
function applyLimits(model: Record<string, unknown>, limits: CopilotModelLimits): boolean {
  const percent = Math.min(
    100,
    Math.floor((limits.maxPromptTokens / limits.maxContextWindowTokens) * 100),
  );
  if (percent < 1) return false;
  model.context_window = limits.maxContextWindowTokens;
  model.max_context_window = limits.maxContextWindowTokens;
  model.effective_context_window_percent = percent;
  return true;
}

// Emptied, never deleted, so the generated entry keeps every key the dump has (patchModelCatalog says why).
const TIER_FIELDS = ["service_tiers", "additional_speed_tiers"] as const;

/** The donor is cloned whole to keep the family's Codex-side shape, then Copilot's identity and
 *  limits are written over it.
 *
 *    `upgrade`, availability notice, `comp_hash`  -> dropped: claims only the donor can make
 *    Copilot lists reasoning efforts              -> the donor's levels narrow to those
 *    Copilot advertises none                      -> the donor's levels stand
 *    the listed efforts share no donor level      -> null */
function cloneForCopilotModel(
  donor: Record<string, unknown>,
  id: string,
  copilot: CopilotCatalogModel,
  priority: number,
): Record<string, unknown> | null {
  const model = structuredClone(donor);
  if (!applyLimits(model, copilot.limits)) return null;
  const name = copilot.name ?? id;
  model.slug = id;
  model.display_name = name;
  model.description = `${name}, served by GitHub Copilot (not bundled with Codex)`;
  model.visibility = "list";
  // Copilot serves it on the API by construction (codexServable), whatever the donor says.
  model.supported_in_api = true;
  model.priority = priority;
  model.upgrade = null;
  model.availability_nux = null;
  // comp_hash hashes the DONOR's own content; copying it would misdescribe the clone.
  delete model.comp_hash;
  Object.assign(model, requiredExtras(copilot));
  const efforts = copilot.reasoningEfforts;
  if (efforts !== null) {
    const donorLevels = Array.isArray(model.supported_reasoning_levels)
      ? model.supported_reasoning_levels
      : [];
    const levels = donorLevels.filter(
      (level) =>
        isRecord(level) && typeof level.effort === "string" && efforts.includes(level.effort),
    );
    // No shared level (none advertised, or the donor lists none): every effort the clone could
    // offer would be one Copilot rejects for this model.
    if (levels.length === 0) return null;
    model.supported_reasoning_levels = levels;
    const kept = levels.map((level) => (level as Record<string, unknown>).effort);
    if (!kept.includes(model.default_reasoning_level)) model.default_reasoning_level = kept[0];
  }
  return model;
}

/** The dump at the JSON level: an object with a non-empty `models` array (the document's own
 *  array, so a push lands in it), else null. */
function parseCatalogDoc(raw: string): { doc: Record<string, unknown>; models: unknown[] } | null {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(doc) || !Array.isArray(doc.models) || doc.models.length === 0) return null;
  return { doc, models: doc.models };
}

/** What the pass over the bundled entries hands the clones: the slugs already bundled, the donors
 *  of the numbered family, and the highest priority seen. */
interface BundledPass {
  slugs: Set<string>;
  donors: Donor[];
  maxPriority: number;
}

/** One bundled entry kept with every field (tiers emptied, known extras filled, Copilot's limits
 *  overlaid), and what the clones need of it gathered into `bundled`. */
function patchBundledModel(
  model: Record<string, unknown>,
  copilotModels: Map<string, CopilotCatalogModel>,
  bundled: BundledPass,
): void {
  for (const field of TIER_FIELDS) {
    if (field in model) model[field] = [];
  }
  if (typeof model.priority === "number") {
    bundled.maxPriority = Math.max(bundled.maxPriority, model.priority);
  }
  const slug = typeof model.slug === "string" ? model.slug : null;
  const copilot = slug === null ? undefined : copilotModels.get(slug);
  for (const [key, value] of Object.entries(requiredExtras(copilot))) {
    if (!(key in model)) model[key] = value;
  }
  if (slug === null) return;
  bundled.slugs.add(slug);
  if (gptVersion(slug) !== null) bundled.donors.push({ slug, model });
  if (copilot !== undefined) applyLimits(model, copilot.limits);
}

/** The servable Copilot-only models, in id order. */
function copilotAdditions(
  copilotModels: Map<string, CopilotCatalogModel>,
  bundledSlugs: ReadonlySet<string>,
): [string, CopilotCatalogModel][] {
  return [...copilotModels.entries()]
    .filter(([id, copilot]) => copilot.codexServable && !bundledSlugs.has(id))
    .sort(([a], [b]) => byCodeUnit(a, b));
}

/** Every bundled entry is kept with every field (tiers emptied, limits overlaid, known extras
 *  filled); the servable Copilot-only models are appended in id order as clones. Null on a bad
 *  dump. Tiers are emptied because their advertisements make Codex send `service_tier`, and
 *  Copilot's /responses endpoint rejects "priority", Codex's fast-mode default (config.ts names the
 *  two tiers it does take); this catalog only ever wires Codex at Copilot. */
export function patchModelCatalog(
  bundledJson: string,
  copilotModels: Map<string, CopilotCatalogModel>,
): Record<string, unknown> | null {
  const parsed = parseCatalogDoc(bundledJson);
  if (parsed === null) return null;
  const bundled: BundledPass = { slugs: new Set(), donors: [], maxPriority: 0 };
  for (const model of parsed.models) {
    if (isRecord(model)) patchBundledModel(model, copilotModels, bundled);
  }
  for (const [id, copilot] of copilotAdditions(copilotModels, bundled.slugs)) {
    const donor = pickDonor(id, bundled.donors);
    if (donor === null) continue;
    const clone = cloneForCopilotModel(donor, id, copilot, bundled.maxPriority + 1);
    if (clone === null) continue;
    bundled.maxPriority += 1;
    parsed.models.push(clone);
  }
  return parsed.doc;
}

let cachedCodexCliLook: AgentCliLook | undefined;

function codexCliLook(): AgentCliLook {
  if (cachedCodexCliLook === undefined) cachedCodexCliLook = resolveAgentCli("codex");
  return cachedCodexCliLook;
}

type DebugModelsRun =
  | { kind: "ran"; result: SpawnSyncReturns<string> }
  | { kind: "skipped"; reason: string };

/** The throwaway CODEX_HOME keeps a user's existing `model_catalog_json` (our own output) from
 *  feeding back into the run. */
function runCodexDebugModels(
  args: string[],
  prepareHome: (home: string) => void,
  budgetMs: number,
): DebugModelsRun {
  const codex = codexCliLook();
  if (codex.kind === "absent") return { kind: "skipped", reason: "codex did not resolve on PATH" };
  if (codex.kind === "command-script") return { kind: "skipped", reason: codex.note };
  const deadline = Date.now() + budgetMs;
  let tmpHome: ScratchDir;
  try {
    tmpHome = scratchDir(path.join(tmpdir(), "copilot-env-codex-catalog-"));
  } catch (e) {
    return { kind: "skipped", reason: `no scratch home (${errMessage(e)})` };
  }
  try {
    prepareHome(tmpHome);
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) {
      return { kind: "skipped", reason: `the ${budgetMs} ms budget went on preparing the home` };
    }
    // cwd is the throwaway home too: codex reads project-level config from the working directory,
    // and a caller's project must not colour the verdict. The catalog is hundreds of KB, so the
    // default 1 MB maxBuffer risks ENOBUFS.
    const result = spawnSync(codex.path, ["debug", "models", ...args], {
      cwd: tmpHome,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: timeoutMs,
      // A hard kill: a codex that ignores SIGTERM must not outlive the budget.
      killSignal: "SIGKILL",
      windowsHide: true,
      env: childEnv({ extra: { CODEX_HOME: tmpHome } }),
    });
    return { kind: "ran", result };
  } catch (e) {
    return { kind: "skipped", reason: `the spawn failed (${errMessage(e)})` };
  } finally {
    removeScratchDir(tmpHome);
  }
}

/** Why a `codex debug models` run yielded no dump, for the warning line. */
function debugModelsFailure(run: DebugModelsRun): string {
  if (run.kind === "skipped") return `did not run: ${run.reason}`;
  if (run.result.error) return errMessage(run.result.error);
  return `exited ${run.result.status}: ${run.result.stderr.split("\n")[0] ?? ""}`;
}

/** `codex debug models --bundled` stdout, or null on any failure; one spawn per process, since the
 *  codex binary does not change under one run, so a generation on the fs overlay (an import's
 *  preview) and the real one after it share the dump. */
let bundledDump: string | null | undefined;

function bundledCatalog(): string | null {
  if (bundledDump !== undefined) return bundledDump;
  const run = runCodexDebugModels(["--bundled"], () => {}, BUNDLED_DUMP_TIMEOUT_MS);
  if (run.kind === "ran" && !run.result.error && run.result.status === 0) {
    bundledDump = run.result.stdout;
    return bundledDump;
  }
  const failure = debugModelsFailure(run);
  logger.warn(`codex model catalog not written: codex debug models --bundled ${failure}`);
  bundledDump = null;
  return null;
}

/** Null unless `raw` parses as a catalog at the JSON level (an object with a non-empty `models`
 *  array). */
function catalogSlugs(raw: string): string[] | null {
  const parsed = parseCatalogDoc(raw);
  if (parsed === null) return null;
  return parsed.models
    .map((model) => (isRecord(model) && typeof model.slug === "string" ? model.slug : ""))
    .sort();
}

function parsesAsCatalog(raw: string): boolean {
  return catalogSlugs(raw) !== null;
}

// Verdicts by catalog content, per process: generation and the sync judge the same bytes with one codex binary.
const probeVerdicts = new Map<string, boolean | null>();

// Every probe spawn draws on this, so however many files are judged, probing costs at most one
// budget per process (a wiring write, a launch). Exhausted, verdicts are null (unverifiable).
let probeBudgetLeftMs = CATALOG_PROBE_TIMEOUT_MS;

/** Appended to a report line when the installed codex could not judge the catalog: absent, budget spent, no proof. */
export const UNVERIFIED_SUFFIX =
  "; schema acceptance by the installed Codex could not be verified (probe unavailable or inconclusive)";

/** Test hook: restore (or shrink) the per-process probe budget and forget what the process asked
 *  codex (its path, the bundled dump, the probe verdicts). */
export function resetCatalogProbeState(budgetMs: number = CATALOG_PROBE_TIMEOUT_MS): void {
  probeBudgetLeftMs = budgetMs;
  cachedCodexCliLook = undefined;
  bundledDump = undefined;
  probeVerdicts.clear();
}

/** A probe spawn charged to the process budget; null without spawning once it is spent. The
 *  PATH look is resolved first so the budget pays for probe runs alone, as the dump's does. */
function runProbeSpawn(prepareHome: (home: string) => void): SpawnSyncReturns<string> | null {
  if (probeBudgetLeftMs <= 0) return null;
  if (codexCliLook().kind !== "found") return null;
  const started = Date.now();
  try {
    const run = runCodexDebugModels([], prepareHome, probeBudgetLeftMs);
    return run.kind === "ran" ? run.result : null;
  } finally {
    probeBudgetLeftMs -= Date.now() - started;
  }
}

/**
 * Whether the installed codex CLI parses `catalogJson` as a model catalog: `codex debug models`
 * under a throwaway home whose config.toml references the candidate is the exact parse a real
 * startup performs, offline. Anything short of proof is null (unverifiable: no codex, or a failure
 * unrelated to the catalog); off under the suite's seam.
 *   exit 0, dump lists exactly the candidate's models, and a garbage catalog fails  -> true
 *   nonzero exit, and the same run WITHOUT a catalog dumps one                      -> false
 */
function acceptsCatalog(catalogJson: string): boolean | null {
  if (liveLookupsDisabled()) return null;
  const key = sha256Hex(catalogJson);
  const memoized = probeVerdicts.get(key);
  if (memoized !== undefined) return memoized;
  const verdict = probeCatalog(catalogJson);
  probeVerdicts.set(key, verdict);
  return verdict;
}

function probeCatalog(catalogJson: string): boolean | null {
  const referencing =
    (content: string) =>
    (home: string): void => {
      const file = path.join(home, "candidate-catalog.json");
      fs.writeText(file, content, { secretKeys: [] });
      fs.writeText(codexConfigPath(home), stringifyToml({ model_catalog_json: file }), {
        secretKeys: [],
      });
    };
  // A run that never reported an exit code (spawn error, or killed, the budget's timeout kill
  // included) proves nothing either way; only a real exit counts.
  const exitOf = (run: SpawnSyncReturns<string> | null): number | null =>
    run === null || run.error || run.status === null ? null : run.status;
  const candidate = runProbeSpawn(referencing(catalogJson));
  const candidateExit = exitOf(candidate);
  if (candidateExit === null) return null;
  if (candidateExit === 0) {
    const expected = catalogSlugs(catalogJson);
    const dumped = catalogSlugs(candidate?.stdout ?? "");
    if (expected === null || dumped === null || dumped.join("\n") !== expected.join("\n")) {
      return null;
    }
    // Negative control: a CLI that ignores the key would also "accept" garbage.
    const garbageExit = exitOf(runProbeSpawn(referencing("not a catalog")));
    if (garbageExit === null) return null;
    return garbageExit === 0 ? null : true;
  }
  const control = runProbeSpawn((home) => {
    fs.writeText(codexConfigPath(home), "", { secretKeys: [] });
  });
  if (exitOf(control) !== 0) return null;
  return parsesAsCatalog(control?.stdout ?? "") ? false : null;
}

/** What Codex's own Direct requests send (the one accessor, harnessDirectWiring): the write's
 *  view when the caller holds it, else the default slot's rendered pair as Codex bakes it. With
 *  no rendered pair the fetch selects as a landing would (`select`), unless Codex has a pin of
 *  its own: the selection would fetch the profile's catalog while Codex sends its pin, so the
 *  refresh is `deferred` until the wiring write lands the pair and seeds the catalog itself. */
type CodexCatalogWiring =
  | { kind: "wiring"; wiring: DirectWiring }
  | { kind: "select" }
  | { kind: "deferred" };

function codexCatalogWiring(direct: DirectWiring | null | undefined): CodexCatalogWiring {
  if (direct) return { kind: "wiring", wiring: direct };
  const rendered = renderDirectWiring(null);
  if (rendered !== null) return { kind: "wiring", wiring: harnessDirectWiring(rendered, "codex") };
  const pinned = new CopilotEnvState().readHarnessIdentities(null).codex !== undefined;
  return pinned ? { kind: "deferred" } : { kind: "select" };
}

/** Copilot's catalog by model id, or null on failure. */
async function fetchCopilotModels(
  source: CatalogSource,
  directToken?: string,
  direct?: DirectWiring | null,
): Promise<Map<string, CopilotCatalogModel> | null> {
  // The deadline aborts the requests themselves (identity probes included), so a slow Copilot
  // cannot hold a wiring write or a launch past the budget. The catalog feeds Codex's OWN requests,
  // so the direct fetch asks as Codex does: its header set (identity-exact gating,
  // copilot/models/catalog.ts), a per-harness pin included; the proxy fetch names no identity,
  // and never resolves the User-Agent, whose version lookup would spawn `codex --version`.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), COPILOT_FETCH_BUDGET_MS);
  try {
    // Inside the try: a slot that cannot be read is a failed refresh like a failed GET.
    const codex = source === "direct" ? codexCatalogWiring(direct) : null;
    if (codex?.kind === "deferred") {
      logger.info(
        "codex model catalog kept: Codex's identity is pinned and the Direct pair is not stored " +
          `yet; \`${agentProfileVerbCommand(null, "sync")} --codex\` lands it and regenerates.`,
      );
      return null;
    }
    const wiring = codex?.kind === "wiring" ? codex.wiring : null;
    return parseCopilotModels(
      await fetchRawModels(source, {
        directToken,
        signal: deadline.signal,
        ...(source === "direct"
          ? { identity: { kind: "agents", userAgent: wiring?.directUserAgent ?? codexUserAgent() } }
          : {}),
        ...(wiring === null
          ? {}
          : { pair: { integrationId: wiring.directIntegrationId, apiBase: wiring.directBaseUrl } }),
      }),
    );
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Never throws, never deletes or truncates an existing file: a stale catalog serves until a
 *  refresh succeeds. `directToken`: the caller (a Direct wiring write) has already resolved the
 *  credential; re-resolving here would re-run `gh auth token` (up to 5s) for nothing. `direct`:
 *  the write's own view of the pair (Codex's identity pin included); the launch refresh passes
 *  none and reads the slot's.
 *
 *  opt-in `codex.model-catalog` off -> a no-op
 *  Copilot fetched FIRST            -> no credential, or the proxy down, skips the codex spawn
 *  the installed CLI rejects it     -> the candidate is not written; an unjudgeable one is */
export async function generateCodexModelCatalog(
  source: CatalogSource,
  directToken?: string,
  direct?: DirectWiring | null,
): Promise<boolean> {
  try {
    if (!new CopilotEnvConfig().codexModelCatalogEnabled()) return false;
    const copilotModels = await fetchCopilotModels(source, directToken, direct);
    if (copilotModels === null || copilotModels.size === 0) return false;
    const bundled = bundledCatalog();
    if (bundled === null) return false;
    const patched = patchModelCatalog(bundled, copilotModels);
    if (patched === null) return false;
    // The exact bytes written are the bytes judged (and later re-judged by file).
    const bytes = `${JSON.stringify(patched, null, 2)}\n`;
    const verdict = judgeCatalog(bytes);
    if (verdict === false) {
      logger.warn("codex model catalog not written: the installed codex rejects its schema");
      return false;
    }
    // 0600 like every file the store writes beside it (the home's own policy).
    fs.writeText(new CopilotApiPaths().codexModelCatalogFile, bytes, {
      mode: 0o600,
      secretKeys: [],
    });
    return true;
  } catch (e) {
    logger.warn(caught(e, (message) => `codex model catalog generation failed: ${message}`));
    return false;
  }
}

/** A (content, codex version) pair this codex already parsed is accepted from the persisted record
 *  without a spawn, so the reference sync asks again only when the file or the codex changed.
 *  Recorded only on a positive verdict with a known version: a rejection is re-asked, since the
 *  next regeneration replaces it. */
function judgeCatalog(catalogJson: string): boolean | null {
  const version = installedCodexVersion();
  const digest = sha256Hex(catalogJson);
  // The record is a cache: unreadable means "not recorded", unwritable is ignored, so a proven
  // verdict is never lost to the cache that would keep it.
  const state = new CopilotEnvState();
  let recorded: { sha256: string; codexVersion: string } | null = null;
  try {
    recorded = state.read().codexCatalogAccepted;
  } catch {
    recorded = null;
  }
  if (
    version !== null &&
    recorded !== null &&
    recorded.sha256 === digest &&
    recorded.codexVersion === version
  ) {
    return true;
  }
  const verdict = acceptsCatalog(catalogJson);
  if (verdict === true && version !== null && catalogBookkeepingAllowed()) {
    try {
      state.set({ codexCatalogAccepted: { sha256: digest, codexVersion: version } });
    } catch (e) {
      logger.warn(
        caught(e, (message) => `codex model catalog: acceptance not recorded: ${message}`),
      );
    }
  }
  return verdict;
}

/** What a reference to the generated catalog would mean for Codex's startup.
 *    unusable      -> missing, unreadable, or not a catalog at the JSON level: a startup error
 *    rejected      -> the installed codex fails to parse it: a startup error
 *    accepted      -> may be referenced
 *    unverifiable  -> no proof either way (no codex, or no probe budget): may be referenced */
export type CatalogFileVerdict = "unusable" | "rejected" | "accepted" | "unverifiable";

/** One read, one verdict: the bytes judged at the JSON level are the bytes the installed codex is
 *  asked about, so no second read can see a different file. A dry run's freshly planned catalog
 *  is judged in place of the file on disk. */
export function inspectCatalogFile(filePath: string): CatalogFileVerdict {
  const read = fs.readTextResult(filePath);
  if (read.kind !== "text") return "unusable";
  const raw = read.text;
  if (!parsesAsCatalog(raw)) return "unusable";
  const accepted = judgeCatalog(raw);
  if (accepted === null) return "unverifiable";
  return accepted ? "accepted" : "rejected";
}

/** At most one ATTEMPT per day, recorded before generating so a failure cannot retry on every launch;
 *  bypassed by a codex version or patch change (the file REPLACES the bundled catalog), so an
 *  existing catalog picks up a new patch on the next refresh instead of serving the old shape for
 *  up to a day after a copilot-env update. Never throws. */
export async function refreshCodexModelCatalogIfStale(source: CatalogSource): Promise<boolean> {
  try {
    if (!new CopilotEnvConfig().codexModelCatalogEnabled()) return false;
    const now = Date.now();
    const state = new CopilotEnvState();
    const recorded = state.read();
    const version = installedCodexVersion();
    // An unresolvable version (codex missing, --version failed) never counts as a change:
    // generation needs the codex CLI anyway, and flapping between null and a version must not
    // defeat the throttle.
    const versionChanged = version !== null && version !== recorded.codexCatalogCodexVersion;
    // The on-disk catalog was generated by the OLD patch and may carry exactly what the new one
    // exists to remove.
    const patchChanged = recorded.codexCatalogPatchVersion !== CATALOG_PATCH_VERSION;
    if (!versionChanged && !patchChanged && !isDue(recorded.codexCatalogLastAttemptMs, now)) {
      return false;
    }
    state.set({
      codexCatalogLastAttemptMs: now,
      codexCatalogCodexVersion: version,
      codexCatalogPatchVersion: CATALOG_PATCH_VERSION,
    });
    return await generateCodexModelCatalog(source);
  } catch (e) {
    logger.warn(caught(e, (message) => `codex model catalog refresh failed: ${message}`));
    return false;
  }
}
