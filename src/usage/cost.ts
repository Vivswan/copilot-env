import { consola } from "consola";
import { must } from "../lib/errors/assert.ts";
import type { Fetch } from "../lib/net/fetch.ts";
import { colorEnabled, paintFor } from "../lib/terminal/ansi.ts";
import {
  printWrapped,
  printWrappedToStderr,
  type ScannableMessage,
  scannable,
} from "../lib/terminal/message.ts";
import { type Align, printTable } from "../lib/terminal/table.ts";
import { byCodeUnit } from "../lib/text/order.ts";
import { CopilotEnvConfig } from "../store/env_config.ts";
import {
  emptyIndexStats,
  type IndexStats,
  parseEveryCandidate,
  type Reconcile,
  type UsageSource,
} from "./contribution.ts";
import {
  activeDayCoverage,
  computeDayMetrics,
  type DayMetrics,
  type DaysWindow,
  type DayTotals,
  daysCutoffMs,
  describeDaysWindow,
  median,
  perDayRows,
  UNDATED_DAY_LABEL,
} from "./day_metrics.ts";
import type { RateCardSource } from "./github_rate_card.ts";
import { openUsageIndex } from "./index.ts";
import { loadPriceSources, type PriceSources, type SourceRead } from "./price_sources.ts";
import {
  type CostEstimate,
  estimateCost,
  type ModelCost,
  nanoAiuToUsd,
  PriceList,
  type PricingTier,
  roundUsd,
} from "./pricing.ts";
import {
  type ClientRequest,
  ClientRequests,
  dropRequestsLoggedByClients,
  dropRequestsOfClients,
} from "./proxy_overlap.ts";
import { discoverCodexSessionRoots, readCodexSessions } from "./transcripts/codex.ts";
import {
  perTranscriptSource,
  sessionsKey,
  TRANSCRIPT_SOURCE_IDS,
  TRANSCRIPT_SOURCES,
  type TranscriptSourceId,
} from "./transcripts/sources.ts";
import {
  discoverUsageDbs,
  foldUsageRequests,
  mergeBilled,
  mergeUsageReports,
  type ReadonlyUsageReport,
  readUsageRequests,
  type UsageReport,
  type UsageRequest,
  usageReport,
} from "./usage.ts";

/** The footer's line per source, in the order the per-source tables print. */
const SOURCE_LINES = [
  "proxy DBs: proxied traffic",
  "Codex session logs: Codex's full traffic, Direct included",
  ...TRANSCRIPT_SOURCE_IDS.map((id) => TRANSCRIPT_SOURCES[id].sourceLine),
];

/** The footer's clause per source whose log stands for its proxied requests whole (TranscriptSource.proxyClient), under the content-pairing line. */
const LOGGED_CLIENT_LINES = TRANSCRIPT_SOURCE_IDS.filter(
  (id) => TRANSCRIPT_SOURCES[id].proxyClient !== null,
).map((id) => `a proxy row a ${TRANSCRIPT_SOURCES[id].label} log covers: counted from the log`);

/** Indexed by count; the sources headline spells its count out. */
const COUNT_WORDS = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];

/** The proxy, Codex, and every transcript source: "Five" for the four harnesses. */
const SOURCE_COUNT_WORD = must(COUNT_WORDS[SOURCE_LINES.length], "a word for the source count");

/** Codex's block in the payload; a transcript source's key derives from its id (sessionsKey). */
const CODEX_SESSIONS_KEY = "codexSessions";

/** The disclaimer's clause when GitHub's rate card did not load. */
const UNREAD_CARD = "GitHub's rate card could not be fetched today";

/** The disclaimer's clause when OpenRouter's price list did not load. */
const UNREAD_LIST = "OpenRouter's price list could not be fetched today";

/** The disclaimer's clause when neither price source loaded. */
const UNREAD_BOTH = "neither GitHub's rate card nor OpenRouter's price list could be fetched today";

/** The footer's note on the sources, for stdout: the combined table pairs a proxied request's two
 *  records; the per-source tables are each whole. */
function sourcesNote(perSource: boolean): ScannableMessage {
  if (perSource) {
    return scannable({
      headline: `${SOURCE_COUNT_WORD} sources, one table each.`,
      evidence: [
        ...SOURCE_LINES,
        "summed tables: proxied traffic counted twice",
        "the default view: such a request counted once",
      ],
    });
  }
  return scannable({
    headline: `${SOURCE_COUNT_WORD} sources, merged into one table.`,
    evidence: [
      ...SOURCE_LINES,
      "a request in both the proxy and a client log (same model, token counts, and time): counted once",
      ...LOGGED_CLIENT_LINES,
    ],
    lead: "Then:",
    actions: [["agent cost --sources", "one table per source"]],
  });
}

/** A source prices the run when read today or served from its last cached copy. */
function prices(source: SourceRead): boolean {
  return source.kind !== "none";
}

/** What priced the run, for the footer and the --json note; `bothRead` is each one's own wording
 *  for the usual case. A source priced from a cached copy names the copy's day. */
function pricingClause(sources: PriceSources, bothRead: string): string {
  const { openRouter, gitHub } = sources;
  let clause: string;
  if (prices(openRouter) && prices(gitHub)) clause = bothRead;
  else if (prices(openRouter)) clause = `priced at public OpenRouter rates alone (${UNREAD_CARD})`;
  else if (prices(gitHub)) clause = `priced at GitHub's rate card alone (${UNREAD_LIST})`;
  else return `not priced (${UNREAD_BOTH})`;
  const cached = [
    openRouter.kind === "cached"
      ? `the price list from a cached copy of ${isoDay(openRouter.fetchedAtMs)}`
      : null,
    gitHub.kind === "cached"
      ? `the rate card from a cached copy of ${isoDay(gitHub.fetchedAtMs)}`
      : null,
  ].filter((part): part is string => part !== null);
  return cached.length === 0 ? clause : `${clause}, ${cached.join(" and ")}`;
}

/** The footer's last line: the disclaimer when something priced the run, else the one line that
 *  says prices are off. */
function disclaimer(sources: PriceSources): string {
  if (!prices(sources.openRouter) && !prices(sources.gitHub)) {
    return `Prices are off: ${UNREAD_BOTH}.`;
  }
  const clause = pricingClause(
    sources,
    "priced at public OpenRouter rates (GitHub's own where the two differ)",
  );
  return `Disclaimer: these numbers are approximate -- gathered from local logs and ${clause}; actual billing may differ.`;
}

/** One stderr message per source that could not be fetched today: why, and what priced the run
 *  instead (its cached copy, the other source, or nothing). */
function unreadWarnings(sources: PriceSources): ScannableMessage[] {
  const { openRouter, gitHub } = sources;
  if (openRouter.kind === "none" && gitHub.kind === "none") {
    return [
      scannable({
        headline: "Prices are off: neither source could be fetched today.",
        evidence: [
          "reporting tokens only",
          `GitHub's rate card: ${gitHub.problem}`,
          `OpenRouter's price list: ${openRouter.problem}`,
        ],
      }),
    ];
  }
  const message = (
    unread: string,
    source: SourceRead,
    cachedName: string,
    other: string,
  ): ScannableMessage | null => {
    if (source.kind === "read") return null;
    const pricedBy =
      source.kind === "cached"
        ? `using the cached ${cachedName} from ${isoDay(source.fetchedAtMs)}`
        : `priced at ${other} alone`;
    return scannable({ headline: `${unread}.`, evidence: [source.problem, pricedBy] });
  };
  return [
    message(UNREAD_LIST, openRouter, "price list", "GitHub's rate card"),
    message(UNREAD_CARD, gitHub, "rate card", "OpenRouter's list"),
  ].filter((part): part is ScannableMessage => part !== null);
}

const EMPTY_REPORT: ReadonlyUsageReport = usageReport();

/** One discovery per harness, supplied together or not at all, so a test cannot redirect one
 *  source and still sweep another's real home. */
export type SessionRootDiscovery = Record<UsageSource, () => string[]>;

const DEFAULT_SESSION_ROOTS: SessionRootDiscovery = {
  codex: () => discoverCodexSessionRoots(),
  ...perTranscriptSource((_id, source) => source.discoverRoots),
};

/** Tests inject a fetch and their own session roots, because the default discovery sweeps every
 *  agent's real home. */
export interface CostDeps {
  /** Serves both price sources; unset, the global fetch. */
  fetchImpl?: Fetch;

  /** Unset sweeps every agent's real home. */
  sessionRoots?: SessionRootDiscovery;

  /** The clock every `runtime.timing` figure is read from, in ms. */
  now?: () => number;
}

export interface CostArgs {
  /** The period priced (`--days`, or `--month`: the period `agent credits` meters); unset counts everything read. */
  window?: DaysWindow;

  /** One payload on stdout, nothing else; the proxy overlap pass is skipped. */
  json?: boolean;

  /** Adds the day table under each report, and the per-day block to the JSON payload. */
  perDay?: boolean;

  /** Unset defers to the `cost.pricing-url` config key. */
  pricingUrl?: string;

  /** Each source reported whole, in place of the combined view and its overlap pass. */
  sources?: boolean;

  /** The usage index is neither opened nor written. */
  noIndex?: boolean;
}

/** How the run went, never what it found, so consumers comparing two runs' numbers drop it.
 *  `timing` is wall-clock ms per phase; `pricing` is the price-list load (network, or the cache
 *  read), and `total` runs from the start to the moment the JSON payload is built. `githubRates`
 *  sits here too (`cached` is served fresh or in place of a fetch that failed today): a fetched and
 *  a cached run price the same, and the fetch stamp would otherwise make two runs over one tree
 *  differ. */
export interface CostRuntime {
  /** False under --no-index and when the index could not be opened. */
  indexed: boolean;

  /** Every reader's reconcile counters summed; parseEveryCandidate's under --no-index. */
  index: IndexStats;

  /** Each read off `CostDeps.now`, rounded to whole ms. */
  timing: { walk: number; parse: number; fold: number; pricing: number; total: number };

  /** `cached`: a copy an earlier run fetched at `fetchedAt`; absent when no card priced the run. */
  githubRates?: { source: "fetched" | "cached"; fetchedAt: string };
}

/** `total` is missing because only the payload's builder can stamp it: it is the last thing
 *  measured. */
interface MeasuredRun {
  indexed: boolean;
  index: IndexStats;
  timing: Omit<CostRuntime["timing"], "total">;
  startedAt: number;
  now: () => number;
}

function addIndexStats(into: IndexStats, more: IndexStats): void {
  into.filesSeen += more.filesSeen;
  into.filesReused += more.filesReused;
  into.filesParsedWhole += more.filesParsedWhole;
  into.filesParsedTail += more.filesParsedTail;
  into.filesFailed += more.filesFailed;
  into.filesDeleted += more.filesDeleted;
  into.bytesRead += more.bytesRead;
}

/** Each reader call is split into walk / parse / fold by the wall clock at the reconcile's entry
 *  and exit: a reader walks, reconciles, and folds in sequence, and always calls the reconcile
 *  exactly once. */
export class ReconcileMeter {
  readonly stats: IndexStats = emptyIndexStats();

  readonly timing = { walk: 0, parse: 0, fold: 0 };

  readonly reconcile: Reconcile;

  readonly #now: () => number;

  #enteredAt = 0;

  #exitedAt = 0;

  constructor(inner: Reconcile, now: () => number = () => performance.now()) {
    this.#now = now;
    this.reconcile = (source, walked, parseWhole, parseTail) => {
      this.#enteredAt = this.#now();
      const result = inner(source, walked, parseWhole, parseTail);
      this.#exitedAt = this.#now();
      this.timing.parse += this.#exitedAt - this.#enteredAt;
      addIndexStats(this.stats, result.stats);
      return result;
    };
  }

  /** The readers' bodies are synchronous, so the clock is read when the reader RETURNS its promise;
   *  awaiting first would bill whatever else the microtask queue held to `fold`. */
  async read<T>(reader: (reconcile: Reconcile) => Promise<T>): Promise<T> {
    const startedAt = this.#now();
    this.#enteredAt = startedAt;
    this.#exitedAt = startedAt;
    const pending = reader(this.reconcile);
    const returnedAt = this.#now();
    this.timing.walk += this.#enteredAt - startedAt;
    this.timing.fold += returnedAt - this.#exitedAt;
    return await pending;
  }
}

/** Flag, else the stored `cost.pricing-url` key, else the built-in (the accessor folds the last two). */
function resolvePricingUrl(
  flag: string | undefined,
  config: CopilotEnvConfig = new CopilotEnvConfig(),
): string {
  return flag ?? config.pricingUrl();
}

export async function runCost(args: CostArgs, deps: CostDeps = {}): Promise<void> {
  const now = deps.now ?? (() => performance.now());
  const startedAt = now();
  const window = args.window;
  // Up front, so an unreadable preference store rejects the command before any source is read
  // rather than degrading to a token-only report.
  const config = new CopilotEnvConfig();
  const pricingUrl = resolvePricingUrl(args.pricingUrl, config);
  await reportCost(args, deps.sessionRoots ?? DEFAULT_SESSION_ROOTS, {
    window,
    startedAt,
    now,
    pricingUrl,
    rateCardUrl: config.githubPricingUrl(),
    fetchImpl: deps.fetchImpl,
  });
}

interface CostRun {
  /** Undefined when neither `--days` nor `--month` was given: everything read counts. */
  window: DaysWindow | undefined;

  /** `now()` at entry; `timing.total` runs from it. */
  startedAt: number;

  /** `CostDeps.now`, else performance.now. */
  now: () => number;

  /** The flag, else the stored `cost.pricing-url` key, else the built-in. */
  pricingUrl: string;

  /** The stored `cost.github-pricing-url` key, else the built-in. */
  rateCardUrl: string;

  /** `CostDeps.fetchImpl`; undefined is the global fetch. */
  fetchImpl: Fetch | undefined;
}

/** Everything the report renders from, text or JSON, once every source is read and priced. */
interface CostInputs {
  proxy: ProxySource;
  codexByProvider: Map<string, UsageReport>;
  codexRoots: number;
  transcripts: TranscriptReports;
  logs: SessionLogs;
  sources: PriceSources;
  sinceMs: number | undefined;
  measured: MeasuredRun;
}

/** One stderr note per price source whose fresh copy could not be kept for the day. */
function warnUncachedSources(sources: PriceSources): void {
  for (const [name, source] of [
    ["the OpenRouter price list", sources.openRouter],
    ["GitHub's rate card", sources.gitHub],
  ] as const) {
    if (source.kind === "read" && source.cacheWriteError !== undefined) {
      consola.warn(
        scannable({
          headline: `could not cache ${name}.`,
          evidence: [source.cacheWriteError, "the next run fetches it again"],
        }),
      );
    }
  }
}

function measuredRun(logs: SessionLogs, pricingWaitMs: number, run: CostRun): MeasuredRun {
  return {
    indexed: logs.indexed,
    index: logs.meter.stats,
    timing: {
      walk: Math.round(logs.meter.timing.walk),
      parse: Math.round(logs.meter.timing.parse),
      fold: Math.round(logs.meter.timing.fold),
      pricing: Math.round(pricingWaitMs),
    },
    startedAt: run.startedAt,
    now: run.now,
  };
}

function printCostJson(inputs: CostInputs, perDay: boolean): void {
  const { pricing } = inputs.sources;
  const codexSessions = {
    roots: inputs.codexRoots,
    providers: Object.fromEntries(
      [...inputs.codexByProvider.keys()].sort().map((provider) => {
        const report = inputs.codexByProvider.get(provider) ?? EMPTY_REPORT;
        return [
          provider,
          buildSourceJson(report, estimateCost(report, pricing), pricing, { perDay }),
        ];
      }),
    ),
  };
  const transcripts = perTranscriptSource((id) => {
    const { report, roots } = inputs.transcripts[id];
    return {
      roots,
      ...buildSourceJson(report, estimateCost(report, pricing), pricing, { perDay }),
    };
  });
  const payload = buildCostJson({
    proxy: inputs.proxy,
    sources: inputs.sources,
    sinceMs: inputs.sinceMs,
    perDay,
    codexSessions,
    transcripts,
    measured: inputs.measured,
  });
  console.log(JSON.stringify(payload, null, 2));
}

function printCostText(inputs: CostInputs, args: CostArgs, window: DaysWindow | undefined): void {
  const { proxy, codexByProvider, transcripts } = inputs;
  const { pricing, rateCard } = inputs.sources;
  const reportOpts: ReportOpts = {
    pricing,
    rateCard,
    window,
    perDay: Boolean(args.perDay),
    roots: inputs.codexRoots,
  };
  if (args.sources) {
    printSeparateReports(proxy, codexByProvider, transcripts, reportOpts);
  } else {
    printCombinedView(proxy, codexByProvider, transcripts, reportOpts, inputs.logs.clients);
  }

  const unmapped = pricing instanceof PriceList ? pricing.card.unmapped : [];
  if (unmapped.length > 0) {
    printWrapped(
      paintFor(colorEnabled()).dim(
        `  GitHub's rate card also lists models with no id here (unmapped): ${unmapped.join(", ")}`,
      ),
    );
    console.log("");
  }
  printBilledCheck([proxy.report, ...codexByProvider.values(), ...reportsOf(transcripts)], pricing);
  printWrapped(sourcesNote(Boolean(args.sources)));
  printWrapped(disclaimer(inputs.sources));
  console.log("");
  if (inputs.logs.indexed) {
    printWrappedToStderr(describeIndexRun(inputs.logs.meter.stats));
  }
}

async function reportCost(
  args: CostArgs,
  roots: SessionRootDiscovery,
  run: CostRun,
): Promise<void> {
  const { window, now } = run;
  const sinceMs = window === undefined ? undefined : daysCutoffMs(window);
  const dbPaths = discoverUsageDbs();
  const proxyRequests = dbPaths.length > 0 ? readUsageRequests(dbPaths, sinceMs) : [];
  const proxyReport = foldUsageRequests(proxyRequests);

  // Discovered before the index opens, so nothing but the reads sits between open and close.
  const sessionRoots: SessionRoots = {
    codex: roots.codex(),
    ...perTranscriptSource((id) => roots[id]()),
  };
  const logs = await readSessionLogs(
    sessionRoots,
    sinceMs,
    args.noIndex === true,
    now,
    // Only the combined table pairs proxy rows with client requests; the other views report each
    // source whole, so their runs collect nothing.
    !args.json && !args.sources && proxyRequests.length > 0,
  );
  const { codexByProvider, transcripts } = logs;

  const noTranscripts = TRANSCRIPT_SOURCE_IDS.every((id) => transcripts[id].byModel.size === 0);
  if (dbPaths.length === 0 && codexByProvider.size === 0 && noTranscripts) {
    consola.warn(
      scannable({
        headline: "no usage to report yet.",
        evidence: [
          "no copilot-api usage databases",
          "no Codex session logs",
          ...TRANSCRIPT_SOURCE_IDS.map((id) => TRANSCRIPT_SOURCES[id].missing),
        ],
        lead: "Then:",
        actions: [
          ["agent start", "start the proxy, then make some requests"],
          ["agent cost", "re-run"],
        ],
      }),
    );
    return;
  }

  // After the readers, never beside them: they are synchronous, so a fetch in flight across them
  // could make no progress and its timeout fired the moment the event loop was free again.
  const pricingWaitStartedAt = now();
  const sources = await loadPriceSources(
    { pricingUrl: run.pricingUrl, rateCardUrl: run.rateCardUrl },
    run.fetchImpl,
  );
  const pricingWaitMs = now() - pricingWaitStartedAt;
  for (const line of unreadWarnings(sources)) consola.warn(line);
  warnUncachedSources(sources);

  const inputs: CostInputs = {
    proxy: {
      report: proxyReport,
      requests: proxyRequests,
      // ModelUsage is a structural superset of UsageTokens, so a report prices as it is.
      estimate: estimateCost(proxyReport, sources.pricing),
      dbCount: dbPaths.length,
    },
    codexByProvider,
    codexRoots: sessionRoots.codex.length,
    transcripts: perTranscriptSource((id) => ({
      report: transcripts[id],
      roots: sessionRoots[id].length,
    })),
    logs,
    sources,
    sinceMs,
    measured: measuredRun(logs, pricingWaitMs, run),
  };
  if (args.json) {
    printCostJson(inputs, Boolean(args.perDay));
    return;
  }
  printCostText(inputs, args, window);
}

/** The roots each reader walks, discovered together before the index opens. */
type SessionRoots = Record<UsageSource, string[]>;

interface SessionLogs {
  /** One report per `model_provider`; Codex's built-in provider is `default`. */
  codexByProvider: Map<string, UsageReport>;

  /** One report per transcript source; a transcript names no provider. */
  transcripts: Record<TranscriptSourceId, UsageReport>;

  /** Every request the folds counted, for the proxy overlap pass; empty when not collected. */
  clients: readonly ClientRequest[];

  /** False under --no-index and when the index could not be opened. */
  indexed: boolean;

  /** Every read's timing and reconcile counters, summed. */
  meter: ReconcileMeter;
}

/** Every reader runs even when a source has no roots: the reconcile is what deletes the rows of a
 *  session root that no longer exists, and only that source's walk (an empty one included) reaches
 *  it. */
async function readSessionLogs(
  roots: SessionRoots,
  sinceMs: number | undefined,
  noIndex: boolean,
  now: () => number,
  collectClients: boolean,
): Promise<SessionLogs> {
  const index = noIndex ? null : openUsageIndex();
  try {
    const meter = new ReconcileMeter(index?.reconcile ?? parseEveryCandidate, now);
    const clients = collectClients ? new ClientRequests() : null;
    const codexByProvider = await meter.read((reconcile) =>
      readCodexSessions(roots.codex, sinceMs, undefined, reconcile, clients?.onCounted),
    );
    // One read at a time: the meter bills walk and fold by the clock around the one reader it runs.
    const transcripts = {} as Record<TranscriptSourceId, UsageReport>;
    for (const id of TRANSCRIPT_SOURCE_IDS) {
      const source = TRANSCRIPT_SOURCES[id];
      // A source whose proxied rows the combined view drops by identity keeps its records out of
      // the content pairing: one record stands for several rows and could take another client's.
      const onCounted = source.proxyClient === null ? clients?.onCounted : undefined;
      transcripts[id] = await meter.read((reconcile) =>
        source.read(roots[id], sinceMs, reconcile, onCounted),
      );
    }
    return {
      codexByProvider,
      transcripts,
      clients: clients?.all() ?? [],
      indexed: index !== null,
      meter,
    };
  } finally {
    index?.close();
  }
}

function describeIndexRun(stats: IndexStats): string {
  return `usage index: ${stats.filesReused} files reused, ${stats.filesParsedTail} tail-parsed, ${stats.filesParsedWhole} whole-parsed, ${formatBytesCompact(
    stats.bytesRead,
  )} read`;
}

function billedUsd(report: ReadonlyUsageReport): number {
  let nanoAiu = 0;
  for (const b of report.billed.values()) nanoAiu += b.nanoAiu;
  return nanoAiuToUsd(nanoAiu);
}

/** GitHub's own bill against our estimate for exactly the same requests: one line, only when some
 *  request carried a bill. The billed requests are priced flat: only Claude transcripts carry a
 *  bill, and Anthropic models have no long-context tier. With no rate for a billed model the
 *  estimate is named unpriced, as the table names it, never $0. */
function printBilledCheck(
  reports: readonly ReadonlyUsageReport[],
  pricing: Map<string, PricingTier>,
): void {
  const billed = mergeBilled(reports);
  if (billed.size === 0) return;
  let requests = 0;
  let nanoAiu = 0;
  for (const b of billed.values()) {
    requests += b.events;
    nanoAiu += b.nanoAiu;
  }
  const estimate = estimateCost({ byModel: billed }, pricing);
  const ours =
    estimate.unpriced.length > 0
      ? `unpriced (${estimate.unpriced.join(", ")})`
      : formatCurrency(estimate.totalUsd);
  printWrapped(
    `GitHub billed ${formatCurrency(nanoAiuToUsd(nanoAiu))} for the ${requests} request${
      requests === 1 ? "" : "s"
    } that carried a bill; our estimate for those same requests: ${ours}`,
  );
  console.log("");
}

export function formatBytesCompact(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} kB`;
  return `${bytes} B`;
}

interface ReportOpts {
  /** GitHub's card over OpenRouter's list, either alone, or empty for a tokens-only report. */
  pricing: Map<string, PricingTier>;

  /** The card `pricing` carries GitHub's rates from; absent when no card priced the run. */
  rateCard: RateCardSource | undefined;

  /** Undefined is all time; the header names the period from it. */
  window: DaysWindow | undefined;

  /** A per-day breakdown follows each table. */
  perDay: boolean;

  /** Codex session roots walked, for the header's source label. */
  roots: number;
}

interface ProxySource {
  /** Folded from `requests` before any overlap pass. */
  report: ReadonlyUsageReport;

  /** The rows `report` folds, for the combined view's overlap pass. */
  requests: readonly UsageRequest[];

  /** `report` priced as is; the combined view prices its own merge instead. */
  estimate: CostEstimate;

  /** Usage databases found under the proxy home; zero skips the proxy section. */
  dbCount: number;
}

/** One transcript source as read: its report and how many roots the walk covered. */
interface TranscriptReport {
  report: ReadonlyUsageReport;
  roots: number;
}

type TranscriptReports = Record<TranscriptSourceId, TranscriptReport>;

/** The reports alone, in table order, for a merge or the billed check. */
function reportsOf(transcripts: TranscriptReports): ReadonlyUsageReport[] {
  return TRANSCRIPT_SOURCE_IDS.map((id) => transcripts[id].report);
}

interface SectionTitles {
  title: string;
  sourceLabel: string;
  perDayTitle: string;
}

/** One source's table and, under --per-day, its day breakdown. */
function printSourceSection(
  report: ReadonlyUsageReport,
  estimate: CostEstimate,
  opts: ReportOpts,
  titles: SectionTitles,
): void {
  printCostReport(report, estimate, opts, {
    title: titles.title,
    sourceLabel: titles.sourceLabel,
  });
  if (opts.perDay) {
    printPerDayReport(report, opts.pricing, estimate, titles.perDayTitle);
  }
}

function printSeparateReports(
  proxy: ProxySource,
  codexByProvider: ReadonlyMap<string, ReadonlyUsageReport>,
  transcripts: TranscriptReports,
  opts: ReportOpts,
): void {
  if (proxy.dbCount > 0) {
    printSourceSection(proxy.report, proxy.estimate, opts, {
      title: "Proxy usage by model",
      sourceLabel: `${proxy.dbCount} db${proxy.dbCount === 1 ? "" : "s"}`,
      perDayTitle: "Per-day breakdown (proxy)",
    });
  } else {
    console.log("");
    printWrapped("No proxy usage databases found; skipping the proxy section.");
  }

  for (const provider of [...codexByProvider.keys()].sort()) {
    const report = codexByProvider.get(provider) ?? EMPTY_REPORT;
    printSourceSection(report, estimateCost(report, opts.pricing), opts, {
      title: `Codex sessions (provider: ${provider}) by model`,
      sourceLabel: `${opts.roots} root${opts.roots === 1 ? "" : "s"}`,
      perDayTitle: `Per-day breakdown (codex: ${provider})`,
    });
  }

  for (const id of TRANSCRIPT_SOURCE_IDS) {
    const { report, roots } = transcripts[id];
    if (roots === 0) {
      continue;
    }
    printSourceSection(report, estimateCost(report, opts.pricing), opts, {
      title: `${TRANSCRIPT_SOURCES[id].label} sessions by model`,
      sourceLabel: `${roots} root${roots === 1 ? "" : "s"}`,
      perDayTitle: `Per-day breakdown (${id})`,
    });
  }
}

/** The client identities whose proxy rows the combined view drops, each with its source's label:
 *  a source with a `proxyClient` that walked a root this run, so a log nobody read never hides
 *  the proxy's rows. */
function loggedProxyClients(transcripts: TranscriptReports): Map<string, string> {
  const labels = new Map<string, string>();
  for (const id of TRANSCRIPT_SOURCE_IDS) {
    const { proxyClient, label } = TRANSCRIPT_SOURCES[id];
    if (proxyClient !== null && transcripts[id].roots > 0) labels.set(proxyClient, label);
  }
  return labels;
}

/** The header's note after the request count: the content-paired count, then per client the rows
 *  its log covered; empty when neither happened. */
function overlapNote(
  paired: number,
  dropped: ReadonlyMap<string, number>,
  labels: ReadonlyMap<string, string>,
): string {
  const parts: string[] = [];
  if (paired > 0) parts.push(`${paired} seen in both a proxy row and a client log, counted once`);
  for (const [client, count] of dropped) {
    parts.push(`${count} served to ${labels.get(client) ?? client}, counted from its log`);
  }
  return parts.length === 0 ? "" : ` (${parts.join("; ")})`;
}

/** A request the proxy and a client log both recorded enters the merge from the client's record
 *  only, so its per-model and per-day rows come from one record: by the client's identity where
 *  its log sums a turn's requests (loggedProxyClients), by content for the rest. The counts of
 *  such requests are named in the header only when there are any. */
function printCombinedView(
  proxy: ProxySource,
  codexByProvider: ReadonlyMap<string, ReadonlyUsageReport>,
  transcripts: TranscriptReports,
  opts: ReportOpts,
  clients: readonly ClientRequest[],
): void {
  const labels = loggedProxyClients(transcripts);
  const byIdentity = dropRequestsOfClients(proxy.requests, new Set(labels.keys()));
  const { kept, paired } = dropRequestsLoggedByClients(byIdentity.kept, clients);
  const merged = mergeUsageReports([
    foldUsageRequests(kept),
    ...codexByProvider.values(),
    ...reportsOf(transcripts),
  ]);
  const estimate = estimateCost(merged, opts.pricing);
  const parts: string[] = [];
  if (proxy.dbCount > 0) {
    parts.push(`${proxy.dbCount} proxy db${proxy.dbCount === 1 ? "" : "s"}`);
  }
  if (opts.roots > 0) {
    parts.push(`${opts.roots} codex session root${opts.roots === 1 ? "" : "s"}`);
  }
  for (const id of TRANSCRIPT_SOURCE_IDS) {
    const { roots } = transcripts[id];
    if (roots > 0) {
      parts.push(`${roots} ${TRANSCRIPT_SOURCES[id].rootNoun}${roots === 1 ? "" : "s"}`);
    }
  }
  printCostReport(merged, estimate, opts, {
    title: "Usage by model",
    sourceLabel: parts.join(" + "),
    requestsNote: overlapNote(paired, byIdentity.dropped, labels),
  });
  if (opts.perDay) {
    printPerDayReport(merged, opts.pricing, estimate, "Per-day breakdown");
  }
}

/** "1.2K", "1.0M", "45.9B": always one decimal, unlike the catalog limits
 *  commands/auth/model_table.ts prints ("200K", "1M"). */
export function formatTokensCompact(n: number): string {
  if (n >= 1_000_000_000_000) {
    return `${(n / 1_000_000_000_000).toFixed(1)}T`;
  }
  if (n >= 1_000_000_000) {
    return `${(n / 1_000_000_000).toFixed(1)}B`;
  }
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1)}M`;
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(1)}K`;
  }
  return String(n);
}

function formatCurrency(amount: number | undefined): string {
  return amount === undefined ? "N/A" : `$${amount.toFixed(2)}`;
}

interface CatCell {
  tok: string;
  cost: string | null;
}

/** Token parts padded to one width and `$` amounts to another, so the separator and the decimal
 *  points line up: `   176 |   $0.00`  /  `90.3K |   $0.45`  /  `234.2M | $117.09` */
function alignCatColumn(cells: CatCell[]): string[] {
  const tokW = Math.max(...cells.map((c) => c.tok.length));
  const costStrs = cells.map((c) => (c.cost === null ? "" : `$${c.cost}`));
  const costW = Math.max(...costStrs.map((s) => s.length));
  return cells.map((c, i) => {
    const tok = c.tok.padStart(tokW);
    return c.cost === null ? tok : `${tok} | ${(costStrs[i] ?? "").padStart(costW)}`;
  });
}

interface CostRow {
  label: string;
  reqs: string;
  input: CatCell;
  output: CatCell;
  cacheRead: CatCell;
  cacheWrite: CatCell;
  total: string;
  cost: string;
}

const CAT_COLUMNS = ["input", "output", "cacheRead", "cacheWrite"] as const;

const COST_TABLE_COLUMNS = [
  "Requests",
  "Input",
  "Output",
  "Cache Read",
  "Cache Write",
  "Total",
  "Cost",
];
const COST_TABLE_ALIGNS: Align[] = [
  "left",
  "right",
  "right",
  "right",
  "right",
  "right",
  "right",
  "right",
];

/** A bare cost amount: alignCatColumn re-adds the `$` after padding. */
function catCell(tokens: number, costUsd: number | null): CatCell {
  return { tok: formatTokensCompact(tokens), cost: costUsd === null ? null : costUsd.toFixed(2) };
}

/** Body and footer are sub-aligned TOGETHER, so the `|` separators line up down the whole table. */
function renderCostRows(
  body: CostRow[],
  footer: CostRow[],
): { body: string[][]; footer: string[][] } {
  const rows = [...body, ...footer];
  const cats = CAT_COLUMNS.map((key) => alignCatColumn(rows.map((r) => r[key])));
  const cells = rows.map((r, i) => [
    r.label,
    r.reqs,
    ...cats.map((col) => col[i] ?? ""),
    r.total,
    r.cost,
  ]);
  return { body: cells.slice(0, body.length), footer: cells.slice(body.length) };
}

/** No cost fields on purpose: every TOTAL row renders the aggregate's numbers (sumEstimateCosts).
 */
interface CostSums {
  reqs: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

type CostFields = Pick<
  DayTotals,
  "inputCost" | "outputCost" | "cacheReadCost" | "cacheWriteCost" | "cost"
>;

/** EVERY total row (by-model and per-day alike) renders these same doubles: the same costs
 *  regrouped by day can differ by one ulp, which toFixed can stretch into a visible cent at a
 *  boundary. */
function sumEstimateCosts(estimate: CostEstimate): CostFields {
  const sums = {
    inputCost: 0,
    outputCost: 0,
    cacheReadCost: 0,
    cacheWriteCost: 0,
    cost: estimate.totalUsd,
  };
  for (const c of Object.values(estimate.perModel)) {
    sums.inputCost += c.inputCostUsd;
    sums.outputCost += c.outputCostUsd;
    sums.cacheReadCost += c.cacheReadCostUsd;
    sums.cacheWriteCost += c.cacheCreationCostUsd;
  }
  return sums;
}

function buildModelRows(
  report: ReadonlyUsageReport,
  estimate: CostEstimate,
): { rows: CostRow[]; sum: CostSums } {
  const { byModel } = report;
  // Unpriced models sink to the bottom; equal-cost rows read as names, so locale-aware on purpose.
  const models = [...byModel.keys()].sort((a, b) => {
    const costA = estimate.perModel[a]?.estimatedCostUsd ?? -1;
    const costB = estimate.perModel[b]?.estimatedCostUsd ?? -1;
    return costB - costA || a.localeCompare(b);
  });
  const sum: CostSums = {
    reqs: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
  };
  const rows: CostRow[] = [];
  for (const model of models) {
    const u = byModel.get(model);
    if (u === undefined) {
      continue;
    }
    const total = u.input + u.output + u.cacheRead + u.cacheCreation;
    const c = estimate.perModel[model];
    sum.reqs += u.events;
    sum.input += u.input;
    sum.output += u.output;
    sum.cacheRead += u.cacheRead;
    sum.cacheWrite += u.cacheCreation;
    sum.total += total;
    rows.push({
      label: model,
      reqs: formatTokensCompact(u.events),
      input: catCell(u.input, c ? c.inputCostUsd : null),
      output: catCell(u.output, c ? c.outputCostUsd : null),
      cacheRead: catCell(u.cacheRead, c ? c.cacheReadCostUsd : null),
      cacheWrite: catCell(u.cacheCreation, c ? c.cacheCreationCostUsd : null),
      total: formatTokensCompact(total),
      cost: c ? formatCurrency(c.estimatedCostUsd) : "unpriced",
    });
  }
  return { rows, sum };
}

function buildAggregateFooter(
  sum: CostSums,
  estimate: CostEstimate,
  activeDays: number,
  dayMetrics: DayMetrics[],
): CostRow[] {
  const div = activeDays > 0 ? activeDays : 1;
  const agg = sumEstimateCosts(estimate);
  const avg = (n: number): number => n / div;
  const med = (sel: (d: DayMetrics) => number): number => median(dayMetrics.map(sel));
  const orNa = (s: string): string => (activeDays > 0 ? s : "N/A");
  return [
    {
      label: "TOTAL",
      reqs: formatTokensCompact(sum.reqs),
      input: catCell(sum.input, agg.inputCost),
      output: catCell(sum.output, agg.outputCost),
      cacheRead: catCell(sum.cacheRead, agg.cacheReadCost),
      cacheWrite: catCell(sum.cacheWrite, agg.cacheWriteCost),
      total: formatTokensCompact(sum.total),
      cost: formatCurrency(agg.cost),
    },
    {
      label: "Avg/day",
      reqs: orNa(formatTokensCompact(Math.round(avg(sum.reqs)))),
      input: catCell(Math.round(avg(sum.input)), avg(agg.inputCost)),
      output: catCell(Math.round(avg(sum.output)), avg(agg.outputCost)),
      cacheRead: catCell(Math.round(avg(sum.cacheRead)), avg(agg.cacheReadCost)),
      cacheWrite: catCell(Math.round(avg(sum.cacheWrite)), avg(agg.cacheWriteCost)),
      total: orNa(formatTokensCompact(Math.round(avg(sum.total)))),
      cost: orNa(formatCurrency(avg(agg.cost))),
    },
    {
      label: "Median/day",
      reqs: orNa(formatTokensCompact(Math.round(med((d) => d.reqs)))),
      input: catCell(
        Math.round(med((d) => d.input)),
        med((d) => d.inputCost),
      ),
      output: catCell(
        Math.round(med((d) => d.output)),
        med((d) => d.outputCost),
      ),
      cacheRead: catCell(
        Math.round(med((d) => d.cacheRead)),
        med((d) => d.cacheReadCost),
      ),
      cacheWrite: catCell(
        Math.round(med((d) => d.cacheWrite)),
        med((d) => d.cacheWriteCost),
      ),
      total: orNa(formatTokensCompact(Math.round(med((d) => d.total)))),
      cost: orNa(formatCurrency(med((d) => d.cost))),
    },
  ];
}

function printCostReport(
  report: ReadonlyUsageReport,
  estimate: CostEstimate,
  opts: ReportOpts,
  view: {
    /** The header's first phrase, before the period. */
    title: string;

    /** The header's source phrase: db and root counts. */
    sourceLabel: string;

    /** Follows the request count; empty when there is nothing to say about it. */
    requestsNote?: string;
  },
): void {
  const activeDays = report.perDay.size;
  const dayMetrics = computeDayMetrics(report, opts.pricing, estimate);
  const { rows, sum } = buildModelRows(report, estimate);
  const footer = buildAggregateFooter(sum, estimate, activeDays, dayMetrics);
  const cells = renderCostRows(rows, footer);

  console.log("");
  const period = describeDaysWindow(opts.window);
  const coverage = activeDayCoverage(report);
  const activeDaysLabel =
    activeDays > 0
      ? `${activeDays} active day${
          activeDays === 1 ? "" : "s"
        } (${coverage.percent}% of a ${coverage.spanDays}-day span)`
      : "0 active days";
  printWrapped(
    paintFor(colorEnabled()).bold(
      `${view.title} - ${period} | ${view.sourceLabel} | ${sum.reqs} requests${
        view.requestsNote ?? ""
      } | ${activeDaysLabel}`,
    ),
  );
  console.log("");
  printTable(cells.body, {
    header: ["Model", ...COST_TABLE_COLUMNS],
    aligns: COST_TABLE_ALIGNS,
    footer: cells.footer,
  });
  if (estimate.unpriced.length > 0) {
    console.log("");
    printWrapped(
      paintFor(colorEnabled()).dim(
        `  Unpriced (excluded from total): ${estimate.unpriced.join(", ")}`,
      ),
    );
  }
  if (estimate.githubRated.length > 0 && opts.rateCard !== undefined) {
    console.log("");
    printWrapped(
      paintFor(colorEnabled()).dim(
        `  Priced at GitHub's rate card (fetched ${isoDay(
          opts.rateCard.fetchedAtMs,
        )}), not OpenRouter's: ${estimate.githubRated.join(", ")}`,
      ),
    );
  }
  console.log("");
}

/** The UTC calendar day of a timestamp, YYYY-MM-DD. */
function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function dayRow(label: string, d: DayTotals): CostRow {
  return {
    label,
    reqs: formatTokensCompact(d.reqs),
    input: catCell(d.input, d.inputCost),
    output: catCell(d.output, d.outputCost),
    cacheRead: catCell(d.cacheRead, d.cacheReadCost),
    cacheWrite: catCell(d.cacheWrite, d.cacheWriteCost),
    total: formatTokensCompact(d.total),
    cost: formatCurrency(d.cost),
  };
}

/** The cost fields are the aggregate's numbers, NOT the column sum: both tables regroup the SAME
 *  aggregate, so both TOTAL rows must render the one grand total bit-identically. */
export function sumDayTotals(days: readonly DayTotals[], estimate: CostEstimate): DayTotals {
  const sum: DayTotals = {
    reqs: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    inputCost: 0,
    outputCost: 0,
    cacheReadCost: 0,
    cacheWriteCost: 0,
    cost: 0,
  };
  for (const d of days) {
    sum.reqs += d.reqs;
    sum.input += d.input;
    sum.output += d.output;
    sum.cacheRead += d.cacheRead;
    sum.cacheWrite += d.cacheWrite;
    sum.total += d.total;
  }
  return { ...sum, ...sumEstimateCosts(estimate) };
}

function printPerDayReport(
  report: ReadonlyUsageReport,
  pricing: Map<string, PricingTier>,
  estimate: CostEstimate,
  title: string,
): void {
  const rows = perDayRows(report, pricing, estimate);
  if (rows.length === 0) {
    return;
  }
  const cells = renderCostRows(
    rows.map((r) => dayRow(r.kind === "dated" ? r.day : UNDATED_DAY_LABEL, r)),
    [dayRow("TOTAL", sumDayTotals(rows, estimate))],
  );

  printWrapped(paintFor(colorEnabled()).bold(title));
  console.log("");
  printTable(cells.body, {
    header: ["Day", ...COST_TABLE_COLUMNS],
    aligns: COST_TABLE_ALIGNS,
    footer: cells.footer,
  });
  console.log("");
}

function roundModelCost(cost: ModelCost): ModelCost {
  return {
    pricingReference: cost.pricingReference,
    estimatedCostUsd: roundUsd(cost.estimatedCostUsd),
    inputCostUsd: roundUsd(cost.inputCostUsd),
    outputCostUsd: roundUsd(cost.outputCostUsd),
    cacheReadCostUsd: roundUsd(cost.cacheReadCostUsd),
    cacheCreationCostUsd: roundUsd(cost.cacheCreationCostUsd),
  };
}

/** The one place estimate USD values get rounded for machine output. */
export function buildSourceJson(
  report: ReadonlyUsageReport,
  estimate: CostEstimate,
  pricing: Map<string, PricingTier>,
  opts: { perDay: boolean },
): Record<string, unknown> {
  const activeDays = report.perDay.size;
  const div = activeDays > 0 ? activeDays : 1;
  const dayMetrics = computeDayMetrics(report, pricing, estimate);
  const dayCosts = dayMetrics.map((d) => d.cost);
  const coverage = activeDayCoverage(report);
  const billed = billedUsd(report);
  return {
    activeDays,
    activeDaySpan: coverage.spanDays,
    activeDayPercent: activeDays > 0 ? coverage.percent : null,
    usageByModel: Object.fromEntries(report.byModel),
    perModel: Object.fromEntries(
      Object.entries(estimate.perModel).map(([model, c]) => [model, roundModelCost(c)]),
    ),
    totalUsd: roundUsd(estimate.totalUsd),
    // GitHub's own bill for the requests that carried one, beside the estimate; absent when none
    // did (the JSON payload is otherwise unchanged).
    ...(billed > 0 ? { billedUsd: roundUsd(billed) } : {}),
    avgCostPerDayUsd: activeDays > 0 ? roundUsd(estimate.totalUsd / div) : null,
    medianCostPerDayUsd: activeDays > 0 ? roundUsd(median(dayCosts)) : null,
    ...(opts.perDay
      ? {
          perDay: [...dayMetrics]
            .sort((a, b) => byCodeUnit(a.day, b.day))
            .map((d) => ({
              day: d.day,
              requests: d.reqs,
              input: d.input,
              output: d.output,
              cacheRead: d.cacheRead,
              cacheCreation: d.cacheWrite,
              total: d.total,
              costUsd: roundUsd(d.cost),
            })),
        }
      : {}),
    unpriced: estimate.unpriced,
  };
}

function completeRuntime(measured: MeasuredRun, rateCard: RateCardSource | undefined): CostRuntime {
  return {
    indexed: measured.indexed,
    index: measured.index,
    timing: { ...measured.timing, total: Math.round(measured.now() - measured.startedAt) },
    ...(rateCard === undefined
      ? {}
      : {
          githubRates: {
            source: rateCard.source,
            fetchedAt: new Date(rateCard.fetchedAtMs).toISOString(),
          },
        }),
  };
}

/** The payload's parts beside the proxy report. */
interface CostJsonParts {
  proxy: ProxySource;
  sources: PriceSources;
  sinceMs: number | undefined;
  perDay: boolean;
  codexSessions: { roots: number; providers: Record<string, Record<string, unknown>> };
  transcripts: Record<TranscriptSourceId, Record<string, unknown>>;
  measured: MeasuredRun;
}

/** The top-level keys are the proxy report; the per-agent `<id>Sessions` blocks sit beside them,
 *  and `runtime` is the one key that describes the run rather than the usage. */
function buildCostJson(parts: CostJsonParts): Record<string, unknown> {
  const { proxy, sources, perDay } = parts;
  const sessionKeys = [CODEX_SESSIONS_KEY, ...TRANSCRIPT_SOURCE_IDS.map(sessionsKey)];
  // Property order is evaluation order: `runtime` last, so its `total` covers the construction of
  // the rest.
  return {
    dbCount: proxy.dbCount,
    sinceMs: parts.sinceMs ?? null,
    ...buildSourceJson(proxy.report, proxy.estimate, sources.pricing, { perDay }),
    [CODEX_SESSIONS_KEY]: parts.codexSessions,
    ...Object.fromEntries(
      TRANSCRIPT_SOURCE_IDS.map((id) => [sessionsKey(id), parts.transcripts[id]]),
    ),
    note:
      "approximate numbers gathered from local logs and keyed by canonical model spellings " +
      `(dashed/dated claude ids fold into the dotted form), ${pricingClause(
        sources,
        "priced at public OpenRouter rates, GitHub's own where the two differ (actual billing may differ)",
      )}; ` +
      `top-level keys cover proxied traffic only, while ${sessionKeys.join("/")} cover each agent's FULL traffic ` +
      "(proxy and Direct), so they overlap the proxy keys when an agent is proxy-wired -- never sum them",
    runtime: completeRuntime(parts.measured, sources.rateCard),
  };
}
