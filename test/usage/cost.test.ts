import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { consola } from "consola";
import { must } from "../../src/lib/errors/assert.ts";
import { errMessage } from "../../src/lib/errors/error.ts";
import { PROJECT_ROOT } from "../../src/lib/self/root.ts";
import { wrapToTerminal } from "../../src/lib/terminal/logger.ts";
import { MILLISECONDS_PER_DAY } from "../../src/lib/time/time.ts";
import { GITHUB_RATE_CARD_URL } from "../../src/store/config_registry.ts";
import { CopilotEnvConfig } from "../../src/store/env_config.ts";
import { USAGE_INDEX_DIR_NAME } from "../../src/store/paths.ts";
import {
  type IndexStats,
  parseEveryCandidate,
  type Reconcile,
  type UsageSource,
} from "../../src/usage/contribution.ts";
import {
  buildSourceJson,
  type CostArgs,
  type CostDeps,
  type CostRuntime,
  formatBytesCompact,
  formatTokensCompact,
  ReconcileMeter,
  runCost,
  type SessionRootDiscovery,
  sumDayTotals,
} from "../../src/usage/cost.ts";
import { localDayKey } from "../../src/usage/day_key.ts";
import {
  activeDayCoverage,
  computeDayMetrics,
  daysCutoffMs,
  describeDaysWindow,
  median,
  parseDaysWindow,
  perDayRows,
} from "../../src/usage/day_metrics.ts";
import { loadGitHubRateCard } from "../../src/usage/github_rate_card.ts";
import { openUsageIndex } from "../../src/usage/index.ts";
import {
  estimateCost,
  loadPricing,
  type ModelCost,
  type PricingTier,
} from "../../src/usage/pricing.ts";
import { type ModelUsage, record, type UsageReport, usageReport } from "../../src/usage/usage.ts";
import { withColumns } from "../helpers/columns.ts";
import { jsonFetchStub } from "../helpers/fetch_input.ts";
import { captureAllWrites, captureChannels } from "../helpers/output.ts";
import { expect, removeDir, tempDir, test } from "../helpers/testing.ts";
import { indexDbFile, storedIndexPaths } from "./index/index_db.ts";
import {
  antigravityUsage,
  assistantLine,
  assistantMessage,
  claudeUsage,
  codexUsage,
  grokUsage,
  opencodeUsage,
  type ProxyRow,
  plannerLine,
  sessionMeta,
  sessionRootsOf,
  subagentSpawnedLine,
  tokenCount,
  turnCompletedLine,
  turnContext,
  writeBrainTranscript,
  writeGrokUpdates,
  writeOpencodeDb,
  writeProxyDb,
  writeRollout,
  writeTranscript,
} from "./sessions/session_lines.ts";

function usage(partial: Partial<ModelUsage>): ModelUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, events: 0, ...partial };
}

/** Folded through record(), the real producer path; `undated` usage reaches byModel only. */
function makeReport(
  perDay: Record<string, Record<string, ModelUsage>>,
  undated: Record<string, ModelUsage> = {},
): UsageReport {
  const report = usageReport();
  for (const [day, models] of Object.entries(perDay)) {
    for (const [model, u] of Object.entries(models)) {
      record(report, day, model, u);
    }
  }
  for (const [model, u] of Object.entries(undated)) {
    record(report, null, model, u);
  }
  return report;
}

test("median handles odd, even, and empty samples", () => {
  expect(median([5, 1, 3])).toBe(3);
  expect(median([1, 2, 3, 4])).toBe(2.5);
  expect(median([])).toBe(0);
  expect(median([42])).toBe(42);
});

test("activeDayCoverage measures the inclusive min..max span and density", () => {
  const report = makeReport({
    "2026-06-01": { "openai/gpt-5.5": usage({ input: 1, events: 1 }) },
    "2026-06-03": { "openai/gpt-5.5": usage({ input: 1, events: 1 }) },
    "2026-06-05": { "openai/gpt-5.5": usage({ input: 1, events: 1 }) },
  });
  expect(activeDayCoverage(report)).toEqual({ spanDays: 5, percent: 60 });

  const one = makeReport({ "2026-06-01": { "openai/gpt-5.5": usage({ input: 1, events: 1 }) } });
  expect(activeDayCoverage(one)).toEqual({ spanDays: 1, percent: 100 });

  // Zero days reads 100%: the printer shows "0 active days" instead of a percentage.
  expect(activeDayCoverage(makeReport({}))).toEqual({ spanDays: 0, percent: 100 });
});

test("computeDayMetrics sums tokens per day and reconciles cost with the aggregate", () => {
  // Ragged counts land every per-day, per-model cost on a fraction of a cent, so the
  // reconciliation holds only while stored costs stay exact; a 4dp rounding mid-pipeline
  // shifts the day sum far past the tolerance.
  const report = makeReport({
    "2026-06-01": {
      "openai/gpt-5.5": usage({ input: 1_234_567, output: 89_012, events: 3 }),
      "anthropic/claude-opus-4.8": usage({ input: 456_789, cacheRead: 7_654_321, events: 2 }),
    },
    "2026-06-02": {
      "openai/gpt-5.5": usage({ input: 3_333_337, output: 101_113, events: 2 }),
    },
    "2026-06-03": {
      "anthropic/claude-opus-4.8": usage({
        input: 999_983,
        output: 31_337,
        cacheCreation: 271_828,
        events: 1,
      }),
    },
  });
  const pricing = new Map<string, PricingTier>([
    ["openai/gpt-5.5", { input: 1.25, output: 10 }],
    ["anthropic/claude-opus-4.8", { input: 15, output: 75, cacheRead: 1.5, cacheCreation: 18.75 }],
  ]);
  const estimate = estimateCost(report, pricing);
  const days = computeDayMetrics(report, pricing, estimate).sort((a, b) =>
    a.day.localeCompare(b.day),
  );

  expect(days.map((d) => d.day)).toEqual(["2026-06-01", "2026-06-02", "2026-06-03"]);
  // Day 1 tokens: 1,234,567 + 89,012 + 456,789 + 7,654,321.
  expect(days[0]?.total).toBe(9_434_689);
  // Day 1 cost: gpt 1.234567*1.25 + 0.089012*10, claude 0.456789*15 + 7.654321*1.5.
  expect(days[0]?.cost).toBeCloseTo(1.54320875 + 0.89012 + 6.851835 + 11.4814815, 8);
  // Per-day costs sum to the aggregate total to a float ulp: both sides sum the
  // same unrounded per-model costs, merely grouped differently.
  const dayCostSum = days.reduce((s, d) => s + d.cost, 0);
  expect(dayCostSum).toBeCloseTo(estimate.totalUsd, 10);
});

test("computeDayMetrics keeps a model unpriced in the aggregate at $0 every day", () => {
  // Day 1 alone uses cacheCreation, which the pricing omits, so the aggregate is unpriced.
  // Day 2 would be priceable in isolation and must still contribute $0, or the breakdown
  // stops reconciling with the excluded aggregate.
  const report = makeReport(
    {
      "2026-06-01": {
        "anthropic/claude-opus-4.8": usage({ input: 1_000_000, cacheCreation: 50, events: 1 }),
      },
      "2026-06-02": { "anthropic/claude-opus-4.8": usage({ input: 3_000_000, events: 1 }) },
    },
    {
      // Undated usage of the same model: its synthetic row obeys the same rule.
      "anthropic/claude-opus-4.8": usage({ input: 500_000, events: 1 }),
    },
  );
  const pricing = new Map<string, PricingTier>([
    ["anthropic/claude-opus-4.8", { input: 1, output: 2 }], // no cacheCreation rate
  ]);
  const estimate = estimateCost(report, pricing);

  expect(estimate.unpriced).toContain("anthropic/claude-opus-4.8");
  expect(estimate.totalUsd).toBe(0);

  const days = computeDayMetrics(report, pricing, estimate);
  for (const d of days) {
    expect(d.cost).toBe(0);
    expect(d.inputCost).toBe(0);
  }
  const undated = perDayRows(report, pricing, estimate).find((r) => r.kind === "undated");
  expect(undated?.input).toBe(500_000);
  expect(undated?.cost).toBe(0);
});

test("sumDayTotals carries the aggregate's cost numbers, bit-exact", () => {
  // 4 + 4_996 tokens at $1/M: the aggregate prices 5_000 tokens ($0.005) while
  // the day costs sum to 0.004999999999999999 -- one ulp apart, which toFixed(2)
  // stretches into $0.01 vs $0.00. The per-day TOTAL row must therefore carry
  // the aggregate's exact doubles, never the column sum.
  const report = makeReport({
    "2026-06-01": { "openai/gpt-5.5": usage({ input: 4, events: 1 }) },
    "2026-06-02": { "openai/gpt-5.5": usage({ input: 4_996, events: 1 }) },
  });
  const pricing = new Map<string, PricingTier>([["openai/gpt-5.5", { input: 1 }]]);
  const estimate = estimateCost(report, pricing);
  const days = computeDayMetrics(report, pricing, estimate);

  // Control: this fixture really does regroup differently.
  expect(days.reduce((s, d) => s + d.cost, 0)).not.toBe(estimate.totalUsd);

  const total = sumDayTotals(days, estimate);
  expect(total.cost).toBe(estimate.totalUsd);
  expect(total.inputCost).toBe(estimate.perModel["openai/gpt-5.5"]?.inputCostUsd);
  expect(total.input).toBe(5_000);
  expect(total.reqs).toBe(2);
});

test("undated usage prints as its own row so the TOTAL's columns add up", () => {
  // 1M dated + 1M undated at $1/M. The TOTAL cost is the aggregate's ($2.00);
  // without the undated row the token columns above it summed only the dated
  // 1M, rendering "1M tokens, $2.00" -- the row must surface the missing 1M.
  const report = makeReport(
    {
      // Days deliberately recorded out of order: the rows must sort.
      "2026-06-02": { "openai/gpt-5.5": usage({ input: 300_000, events: 1 }) },
      "2026-06-01": { "openai/gpt-5.5": usage({ input: 700_000, events: 1 }) },
    },
    { "openai/gpt-5.5": usage({ input: 1_000_000, events: 1 }) },
  );
  const pricing = new Map<string, PricingTier>([["openai/gpt-5.5", { input: 1 }]]);
  const estimate = estimateCost(report, pricing);

  // computeDayMetrics stays dated-only (per-day medians are per-DAY statistics).
  expect(
    computeDayMetrics(report, pricing, estimate)
      .map((d) => d.day)
      .sort(),
  ).toEqual(["2026-06-01", "2026-06-02"]);

  const rows = perDayRows(report, pricing, estimate);
  expect(rows.map((r) => r.kind)).toEqual(["dated", "dated", "undated"]);
  expect(rows.flatMap((r) => (r.kind === "dated" ? r.day : []))).toEqual([
    "2026-06-01",
    "2026-06-02",
  ]);
  const undated = must(rows[2], "the undated row comes last");
  expect(undated.input).toBe(1_000_000);
  expect(undated.reqs).toBe(1);
  expect(undated.cost).toBeCloseTo(1, 10);

  const total = sumDayTotals(rows, estimate);
  expect(total.input).toBe(2_000_000);
  expect(total.total).toBe(2_000_000);
  expect(total.reqs).toBe(3);
  expect(total.cost).toBe(estimate.totalUsd);
  expect(estimate.totalUsd).toBe(2);

  const allUndated = makeReport({}, { "openai/gpt-5.5": usage({ input: 42, events: 1 }) });
  const undatedEstimate = estimateCost(allUndated, pricing);
  expect(perDayRows(allUndated, pricing, undatedEstimate).map((r) => r.kind)).toEqual(["undated"]);

  const dated = makeReport({
    "2026-06-01": { "openai/gpt-5.5": usage({ input: 5, events: 1 }) },
  });
  expect(
    perDayRows(dated, pricing, estimateCost(dated, pricing)).map((r) =>
      r.kind === "dated" ? r.day : r.kind,
    ),
  ).toEqual(["2026-06-01"]);

  // The JSON contract is deliberately different: usageByModel and totalUsd
  // cover undated usage, while the perDay array stays dated-only.
  const json = buildSourceJson(report, estimate, pricing, { perDay: true });
  const byModel = json.usageByModel as Record<string, ModelUsage>;
  expect(byModel["openai/gpt-5.5"]?.input).toBe(2_000_000);
  expect(json.totalUsd).toBe(2);
  const perDay = json.perDay as Array<{ day: string; costUsd: number }>;
  expect(perDay.map((d) => d.day)).toEqual(["2026-06-01", "2026-06-02"]);
  // Avg/day spreads the aggregate (undated included) over the dated active
  // days by design: $2 across 2 active days, not the $0.50/day the dated rows
  // alone would average.
  expect(json.avgCostPerDayUsd).toBe(1);
});

test("buildSourceJson rounds every USD field once at the boundary", () => {
  // 333_333 tokens at $1.5/M = 0.4999995 per bucket: exact in the estimate,
  // 0.5 in the JSON. Total = 1.999998 -> 2 for the total/avg/median fields.
  const report = makeReport({
    "2026-06-01": {
      "openai/gpt-5.5": usage({
        input: 333_333,
        output: 333_333,
        cacheRead: 333_333,
        cacheCreation: 333_333,
        events: 1,
      }),
    },
  });
  const pricing = new Map<string, PricingTier>([
    ["openai/gpt-5.5", { input: 1.5, output: 1.5, cacheRead: 1.5, cacheCreation: 1.5 }],
  ]);
  const estimate = estimateCost(report, pricing);
  expect(estimate.totalUsd).not.toBe(2); // control: the input is unrounded

  const json = buildSourceJson(report, estimate, pricing, { perDay: true });
  expect(json.totalUsd).toBe(2);
  expect(json.avgCostPerDayUsd).toBe(2);
  expect(json.medianCostPerDayUsd).toBe(2);
  const cost = (json.perModel as Record<string, ModelCost>)["openai/gpt-5.5"];
  expect(cost?.inputCostUsd).toBe(0.5);
  expect(cost?.outputCostUsd).toBe(0.5);
  expect(cost?.cacheReadCostUsd).toBe(0.5);
  expect(cost?.cacheCreationCostUsd).toBe(0.5);
  expect(cost?.estimatedCostUsd).toBe(2);
  const perDay = json.perDay as Array<{ costUsd: number }>;
  expect(perDay[0]?.costUsd).toBe(2);
  // The estimate itself stays exact: the boundary rounds a copy.
  expect(estimate.perModel["openai/gpt-5.5"]?.inputCostUsd).not.toBe(0.5);
});

test("parseDaysWindow admits exactly two spellings and tells them apart", () => {
  // Number("1.0") === 1, so only the raw text can carry the distinction; and Number()
  // admits far more than the two spellings, so every other shape must be rejected
  // rather than silently landing in a window kind.
  const cases: Array<[string, { kind: "calendar" | "exact"; days: number } | null]> = [
    ["1", { kind: "calendar", days: 1 }],
    ["7", { kind: "calendar", days: 7 }],
    ["1.0", { kind: "exact", days: 1 }],
    ["0.5", { kind: "exact", days: 0.5 }],
    [".5", { kind: "exact", days: 0.5 }],
    ["1.", { kind: "exact", days: 1 }],
    ["1.5", { kind: "exact", days: 1.5 }],
    // Not positive.
    ["0", null],
    ["0.0", null],
    ["-1", null],
    // Number() would accept these; the flag must not.
    ["+1", null],
    [" 1", null],
    ["1 ", null],
    ["1e0", null],
    ["0x10", null],
    ["1_000", null],
    ["Infinity", null],
    // Not numbers at all.
    ["", null],
    ["abc", null],
    ["NaN", null],
    ["1.2.3", null],
    // The longest window Date can place a cutoff for is exactly 1e8 days.
    ["100000000", { kind: "calendar", days: 100_000_000 }],
    ["100000000.0", { kind: "exact", days: 100_000_000 }],
  ];
  for (const [raw, want] of cases) {
    if (want === null) {
      expect(() => parseDaysWindow(raw), raw).toThrow("--days must be a positive number");
    } else {
      expect(parseDaysWindow(raw), raw).toEqual(want);
    }
  }
  // Beyond Date's range there is no valid cutoff instant: a distinct error, since the
  // number itself is fine.
  for (const raw of ["100000001", "100000000.5", "1".repeat(400)]) {
    expect(() => parseDaysWindow(raw), raw).toThrow("--days must be at most 100000000");
  }
});

test("daysCutoffMs: an exact window is a plain multiple of 24 hours", () => {
  const now = Date.UTC(2026, 5, 15, 13, 47, 5);
  expect(daysCutoffMs({ kind: "exact", days: 1 }, now)).toBe(now - MILLISECONDS_PER_DAY);
  expect(daysCutoffMs({ kind: "exact", days: 0.5 }, now)).toBe(now - MILLISECONDS_PER_DAY / 2);
  expect(daysCutoffMs({ kind: "exact", days: 2.5 }, now)).toBe(now - 2.5 * MILLISECONDS_PER_DAY);
});

function dayKeyDistance(a: string, b: string): number {
  return Math.round(
    (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / MILLISECONDS_PER_DAY,
  );
}

test("daysCutoffMs: a calendar window starts at the local midnight N-1 days back", () => {
  // Assertions are phrased through localDayKey, the same system-zone day key the
  // readers split on, so they hold in whatever zone the runner sits in.
  const now = Date.UTC(2026, 5, 15, 13, 47, 5);
  for (const days of [1, 2, 7, 30]) {
    const cutoff = daysCutoffMs({ kind: "calendar", days }, now);
    // A real day boundary: the instant before the cutoff is the previous local day.
    expect(localDayKey(cutoff - 1)).not.toBe(localDayKey(cutoff));
    expect(localDayKey(cutoff) < localDayKey(now)).toBe(days > 1);
    expect(dayKeyDistance(localDayKey(cutoff), localDayKey(now))).toBe(days - 1);
    expect(cutoff <= now).toBe(true);
  }
  // `1` is today alone: the cutoff is today's own local midnight.
  expect(localDayKey(daysCutoffMs({ kind: "calendar", days: 1 }, now))).toBe(localDayKey(now));
});

// America/New_York in 2026 springs forward Mar 8 and falls back Nov 1, so the 23- and 25-hour
// days are known instants in the NAMED zone, whatever zone the runner sits in.
test("daysCutoffMs: a calendar window's midnight is a real local midnight across DST, month, and year rollovers", () => {
  const cal = (days: number, nowIso: string): string =>
    new Date(
      daysCutoffMs({ kind: "calendar", days }, Date.parse(nowIso), "America/New_York"),
    ).toISOString();
  // Spring forward: Mar 8 is 23 hours long. Today's midnight is EST (05:00Z); the
  // day after starts in EDT (04:00Z), 23h later, not 24.
  expect(cal(1, "2026-03-08T17:00:00Z")).toBe("2026-03-08T05:00:00.000Z");
  expect(cal(2, "2026-03-09T17:00:00Z")).toBe("2026-03-08T05:00:00.000Z");
  expect(cal(1, "2026-03-09T17:00:00Z")).toBe("2026-03-09T04:00:00.000Z");
  // Fall back: Nov 1 is 25 hours long. Late on Nov 1 (23:30 EST = 04:30Z Nov 2),
  // "today" still starts at Nov 1's EDT midnight (04:00Z), 24.5h earlier.
  expect(cal(1, "2026-11-02T04:30:00Z")).toBe("2026-11-01T04:00:00.000Z");
  expect(cal(2, "2026-11-02T17:00:00Z")).toBe("2026-11-01T04:00:00.000Z");
  // Month rollover: 23:00 EDT on Jun 30 is already Jul 1 in UTC; the window is local.
  expect(cal(1, "2026-07-01T03:00:00Z")).toBe("2026-06-30T04:00:00.000Z");
  expect(cal(2, "2026-07-01T03:00:00Z")).toBe("2026-06-29T04:00:00.000Z");
  // Year rollover: 23:30 EST on Dec 31 2025 (04:30Z Jan 1 2026).
  expect(cal(1, "2026-01-01T04:30:00Z")).toBe("2025-12-31T05:00:00.000Z");
  expect(cal(3, "2026-01-01T04:30:00Z")).toBe("2025-12-29T05:00:00.000Z");
});

// The month is GitHub's own period (agent credits reports the same one): it starts at 00:00 UTC
// on the 1st in every zone, where a calendar day starts at the LOCAL midnight.
test("the month window starts at 00:00 UTC on the 1st, not at the local midnight a calendar day uses", () => {
  // UTC+14: local Sep 1 begins at Aug 31 10:00Z, fourteen hours before GitHub's month.
  const zone = "Pacific/Kiritimati";
  const now = Date.parse("2026-09-01T02:00:00Z");
  const monthStart = daysCutoffMs({ kind: "month" }, now, zone);
  const todayStart = daysCutoffMs({ kind: "calendar", days: 1 }, now, zone);
  expect(new Date(monthStart).toISOString()).toBe("2026-09-01T00:00:00.000Z");
  expect(new Date(todayStart).toISOString()).toBe("2026-08-31T10:00:00.000Z");
  // A request late on Aug 31 UTC is inside "today" locally and outside the month GitHub bills.
  const lateAugust = Date.parse("2026-08-31T23:30:00Z");
  expect(lateAugust >= todayStart).toBe(true);
  expect(lateAugust >= monthStart).toBe(false);
  expect(describeDaysWindow({ kind: "month" })).toBe("this month (UTC)");
});

test("describeDaysWindow phrases each window kind for the report header", () => {
  expect(describeDaysWindow(undefined)).toBe("all time");
  expect(describeDaysWindow({ kind: "calendar", days: 1 })).toBe("today");
  expect(describeDaysWindow({ kind: "calendar", days: 7 })).toBe("last 7 calendar days");
  expect(describeDaysWindow({ kind: "exact", days: 1 })).toBe("last 24h");
  expect(describeDaysWindow({ kind: "exact", days: 1.5 })).toBe("last 36h");
  expect(describeDaysWindow({ kind: "exact", days: 0.5 })).toBe("last 12h");
  // A span formatDuration would round to "0s" is phrased by its day count instead.
  expect(describeDaysWindow({ kind: "exact", days: 0.000001 })).toBe("last 0.000001 days");
});

// ---------- runCost ----------

/** The price source every runCost row below fetches from. */
const PRICE_URL = "https://pricing.example/models";

/** What PRICE_URL answers: one priced model in the OpenRouter shape. */
const PRICED_BODY = {
  data: [
    {
      id: "anthropic/claude-opus-4.8",
      pricing: { prompt: "0.000015", completion: "0.000075" },
    },
  ],
};

/** GitHub's published rate card, as the parser fixture holds it. */
const RATE_CARD_TEXT = readFileSync(
  join(PROJECT_ROOT, "test", "usage", "fixtures", "github-rate-card.yml"),
  "utf8",
);

/** `card` for the rate card at `cardUrl` (the built-in URL unless a test stored another), `list`
 *  for everything else. */
function routedFetch(
  list: typeof fetch,
  card: string,
  cardUrl: string = GITHUB_RATE_CARD_URL,
): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit): Promise<Response> =>
    String(input) === cardUrl
      ? Promise.resolve(new Response(card, { status: 200 }))
      : list(input, init)) as typeof fetch;
}

function recordingFetch(
  body: unknown,
  opts: { fail?: boolean } = {},
): {
  fetch: typeof fetch;
  urls: string[];
} {
  const urls: string[] = [];
  const inner = jsonFetchStub(body, opts).fetch;
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    urls.push(String(input));
    return inner(input, init);
  }) as typeof fetch;
  return { fetch: fetchImpl, urls };
}

/** `open` reads the WAL sidecar's CONTENT: a connection leaves frames there until its close
 *  checkpoints and truncates it; the empty file itself may stay (bun's sqlite leaves it, deno's
 *  removed it), so presence alone says nothing. */
interface IndexSnapshot {
  open: boolean;
  paths: string[];
}

function walHoldsFrames(wal: string): boolean {
  try {
    return statSync(wal).size > 0;
  } catch {
    return false;
  }
}

function snapshotIndex(home: string): IndexSnapshot {
  const dbFile = indexDbFile(home);
  if (!existsSync(dbFile)) return { open: false, paths: [] };
  return { open: walHoldsFrames(`${dbFile}-wal`), paths: storedIndexPaths(dbFile) };
}

/** Answers only once the index is closed with `parsedPath` stored. The readers store it and
 *  the index closes after both return, fold included, so such a request was made after the
 *  whole synchronous parse. Only the FIRST request looks at the index: the look itself (a
 *  read-only connection) leaves a WAL sidecar behind that a later look would read as open. */
function afterParseFetch(
  home: string,
  parsedPath: string,
  body: unknown,
): {
  fetch: typeof fetch;
  sawAtRequests: () => IndexSnapshot[];
  requests: () => number;
} {
  const seen: IndexSnapshot[] = [];
  let requests = 0;
  const inner = jsonFetchStub(body).fetch;
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    requests++;
    if (requests > 1) return inner(input, init);
    const snapshot = snapshotIndex(home);
    seen.push(snapshot);
    if (snapshot.open || !snapshot.paths.includes(parsedPath)) {
      return Promise.reject(new TypeError(`request for ${String(input)} made before the parse`));
    }
    return inner(input, init);
  }) as typeof fetch;
  return { fetch: fetchImpl, sawAtRequests: () => seen, requests: () => requests };
}

interface CostHome {
  home: string;
  claudeRoot: string;
}

async function withCostHome(body: (ctx: CostHome) => Promise<void>): Promise<void> {
  const dir = tempDir("cost-run-");
  const savedHome = process.env.COPILOT_API_HOME;
  process.env.COPILOT_API_HOME = join(dir, "copilot-api");
  try {
    const claudeRoot = join(dir, "projects");
    writeTranscript(join(claudeRoot, "-Users-x-proj"), "aaa.jsonl", [
      assistantLine("2026-06-01T10:00:00.000Z", "claude-opus-4-8", "msg_1", claudeUsage(10, 20)),
    ]);
    await body({ home: process.env.COPILOT_API_HOME, claudeRoot });
  } finally {
    process.env.COPILOT_API_HOME = savedHome;
    removeDir(dir);
  }
}

const NO_SOURCES = rootsOf({});

// The CLI's entry point wraps the global consola to the terminal; the 80-column rows below pin
// what the terminal shows, so this file wraps it the same way (a width-less capture is untouched).
wrapToTerminal(consola, false);

function rootsOf(roots: Partial<Record<UsageSource, string[]>>): {
  sessionRoots: SessionRootDiscovery;
} {
  return { sessionRoots: sessionRootsOf(roots) };
}

interface CostJson {
  runtime: CostRuntime;
  usageByModel: Record<string, ModelUsage>;
  claudeSessions: { totalUsd: number; billedUsd?: number };
  antigravitySessions: { totalUsd: number };
  grokSessions: { roots: number; totalUsd: number; usageByModel: Record<string, ModelUsage> };
  opencodeSessions: { roots: number; totalUsd: number; usageByModel: Record<string, ModelUsage> };
  note: string;
}

/** The payload minus `runtime`: what two runs over the same logs must agree on, and what the
 *  cost-metrics check (.github/scripts/cost-metrics.ts) compares between base and head. */
function withoutRuntime(payload: CostJson): Omit<CostJson, "runtime"> {
  const { runtime: _runtime, ...usage } = payload;
  return usage;
}

/** Parses the WHOLE of stdout: a stray line there breaks every consumer, so it fails here. */
async function jsonRun(
  args: CostArgs,
  deps: CostDeps,
): Promise<{
  payload: CostJson;
  stderr: string;
}> {
  const out = await captureChannels(() => runCost({ ...args, json: true }, deps));
  return { payload: JSON.parse(out.stdout) as CostJson, stderr: out.stderr };
}

test("runCost with no sources returns early and never asks for the price list", () =>
  withCostHome(async () => {
    const net = recordingFetch(null, { fail: true });
    const out = await withColumns(80, () =>
      captureAllWrites(() =>
        runCost({ pricingUrl: PRICE_URL }, { fetchImpl: net.fetch, ...NO_SOURCES }),
      ),
    );
    expect(out).toContain(
      [
        "no usage to report yet.",
        "  no copilot-api usage databases",
        "  no Codex session logs",
        "  no Claude transcripts",
        "  no Antigravity transcripts",
        "  no Grok session logs",
        "  no OpenCode sessions",
        "Then:",
        "  agent start  start the proxy, then make some requests",
        "  agent cost   re-run",
      ].join("\n"),
    );
    expect(out).not.toContain("could not be fetched today");
    expect(net.urls).toEqual([]);
  }));

test("a cold run fetches the price list only after the synchronous parse, so the parse cannot starve the fetch", () =>
  withCostHome(async ({ home, claudeRoot }) => {
    // The readers are synchronous, so a request made before they return cannot be
    // answered until they do; the fake refuses one made that early.
    const transcript = join(claudeRoot, "-Users-x-proj", "aaa.jsonl");
    const net = afterParseFetch(home, transcript, PRICED_BODY);
    // No price cache exists yet, so this run has to go to the network: the list, then the card.
    const { payload, stderr } = await jsonRun(
      { pricingUrl: PRICE_URL },
      {
        fetchImpl: net.fetch,
        ...rootsOf({ claude: [claudeRoot] }),
      },
    );
    const afterParse = { open: false, paths: [transcript] };
    expect(net.sawAtRequests()).toEqual([afterParse]);
    expect(net.requests()).toBe(2);
    expect(stderr).not.toContain("OpenRouter's price list could not be fetched");
    // Priced: 10 in at $15/M + 20 out at $75/M.
    expect(payload.claudeSessions.totalUsd).toBe(0.0017);
  }));

test("runCost discovers roots before it opens the index, so a failing discovery opens nothing", () =>
  withCostHome(async ({ home, claudeRoot }) => {
    const net = recordingFetch(PRICED_BODY);
    await expect(
      captureAllWrites(() =>
        runCost(
          { pricingUrl: PRICE_URL },
          {
            fetchImpl: net.fetch,
            sessionRoots: {
              ...sessionRootsOf({ claude: [claudeRoot] }),
              codex: () => {
                throw new Error("codex homes unreadable");
              },
            },
          },
        ),
      ),
    ).rejects.toThrow("codex homes unreadable");
    // Opening the index creates its directory, and no cache landed there either (the run never
    // reached the price list), so its absence proves no index was opened. Control: a working
    // discovery creates it.
    expect(net.urls).toEqual([]);
    const indexDir = join(home, USAGE_INDEX_DIR_NAME);
    expect(existsSync(indexDir)).toBe(false);
    await captureAllWrites(() =>
      runCost(
        { pricingUrl: PRICE_URL },
        {
          fetchImpl: jsonFetchStub(null, { fail: true }).fetch,
          ...rootsOf({ claude: [claudeRoot] }),
        },
      ),
    );
    expect(existsSync(indexDir)).toBe(true);
  }));

/** A custom list URL with a secret segment; no message may ever print it. */
const STORED_URL = "https://stored.example/with-secret-token/models";

/** The one stderr message of a run that fetched neither source: a headline and a line per source. */
const PRICES_OFF_MESSAGE = [
  "Prices are off: neither source could be fetched today.",
  "  reporting tokens only",
  "  GitHub's rate card: rate card request failed",
  "  OpenRouter's price list: pricing request failed",
].join("\n");

/** How the list loaded and the stderr that earns; the turn: 10 in at $15/M + 20 out at $75/M. */
const PRICE_LIST_WARNINGS: {
  /** Finishes the test title, "runCost warns when ...". */
  name: string;

  /** The URL the run resolves, stored under the config key or passed as the flag. */
  url: string;

  /** True stores `url` under `cost.pricing-url`; false passes it as the flag. */
  stored: boolean;

  /** What the run finds on disk before it starts, in the copilot-api home. */
  seed: (home: string) => Promise<void> | void;

  /** Runs with --no-index; `runtime.indexed` must report it. */
  noIndex?: boolean;

  /** The network for both sources. */
  fetchImpl: typeof fetch;

  /** Each must appear in stderr, in any order. */
  lines: string[];

  /** The run prints at 80 columns: `lines` is the scannable message's layout, not its words. */
  layout?: boolean;

  /** The Claude block's total in the JSON payload, priced by whichever copy of the list served. */
  totalUsd: number;
}[] = [
  {
    // A cache stamped two days ago, then the network taken away: the cached list prices the run
    // and the message names it; the card has no copy, so the list prices alone.
    name: "the fetch fails with a stale list cached",
    url: PRICE_URL,
    stored: false,
    seed: async (home) => {
      await loadPricing(PRICE_URL, {
        cacheDir: join(home, USAGE_INDEX_DIR_NAME),
        nowMs: Date.now() - 2 * MILLISECONDS_PER_DAY,
        fetchImpl: jsonFetchStub(PRICED_BODY).fetch,
      });
    },
    fetchImpl: jsonFetchStub(null, { fail: true }).fetch,
    lines: [
      [
        "OpenRouter's price list could not be fetched today.",
        "  pricing request failed",
        "  using the cached price list from ",
      ].join("\n"),
      [
        "GitHub's rate card could not be fetched today.",
        "  rate card request failed",
        "  priced at OpenRouter's list alone",
      ].join("\n"),
    ],
    layout: true,
    totalUsd: 0.0017,
  },
  {
    // No cache and no network: the warning names the failure, never the stored URL.
    name: "the fetch fails with nothing cached",
    url: STORED_URL,
    stored: true,
    seed: () => {},
    noIndex: true,
    fetchImpl: jsonFetchStub(null, { fail: true }).fetch,
    lines: [PRICES_OFF_MESSAGE],
    layout: true,
    totalUsd: 0,
  },
];

for (const {
  name,
  url,
  stored,
  seed,
  noIndex,
  fetchImpl,
  lines,
  layout,
  totalUsd,
} of PRICE_LIST_WARNINGS) {
  test(`runCost warns when ${name}`, () =>
    withCostHome(async ({ home, claudeRoot }) => {
      if (stored) new CopilotEnvConfig().set({ "cost.pricing-url": url });
      await seed(home);
      const run = () =>
        jsonRun(
          { pricingUrl: stored ? undefined : url, noIndex },
          { fetchImpl, ...rootsOf({ claude: [claudeRoot] }) },
        );
      const { payload, stderr } = layout ? await withColumns(80, run) : await run();
      for (const line of lines) expect(stderr).toContain(line);
      // Neither the host nor any path segment (a token baked into the path) reaches either channel.
      const printed = stderr + JSON.stringify(payload);
      expect(printed).not.toContain(new URL(url).host);
      for (const segment of new URL(url).pathname.split("/").filter(Boolean)) {
        expect(printed, segment).not.toContain(segment);
      }
      expect(payload.claudeSessions.totalUsd).toBe(totalUsd);
      expect(payload.runtime.indexed).toBe(noIndex !== true);
    }));
}

// What would drift silently: the cache-write warning's shape at 80 columns. Its reason is the
// OS's own message for the failed mkdir, path included, so the row reproduces that message as its
// control and pins it whole: every line of the reason under the headline's indent, the path's
// continuations one GAP deeper, the consequence after them.
test("runCost warns when the fetched price list cannot be cached: the OS's reason wrapped under the headline at 80 columns, the report still priced", () =>
  withCostHome(async ({ home, claudeRoot }) => {
    // A regular file where the cache directory belongs: the write fails, the report is still
    // priced. --no-index keeps the index from claiming the path.
    mkdirSync(home, { recursive: true });
    const cacheDir = join(home, USAGE_INDEX_DIR_NAME);
    writeFileSync(cacheDir, "not a directory");
    let reason = "";
    try {
      mkdirSync(cacheDir, { recursive: true });
    } catch (e) {
      reason = errMessage(e);
    }
    expect(reason).toContain(cacheDir);
    const { payload, stderr } = await withColumns(80, () =>
      jsonRun(
        { pricingUrl: PRICE_URL, noIndex: true },
        { fetchImpl: jsonFetchStub(PRICED_BODY).fetch, ...rootsOf({ claude: [claudeRoot] }) },
      ),
    );
    const block =
      /could not cache the OpenRouter price list\.\n( {2}\S[^\n]*\n(?: {4}\S[^\n]*\n)*) {2}the next run fetches it again\n/.exec(
        stderr,
      );
    expect(block?.[0], stderr).toBeDefined();
    for (const line of (block?.[0] ?? "").split("\n")) expect(line.length).toBeLessThanOrEqual(80);
    // A soft wrap drops a space and a hard split of the path adds nothing, so the reason compares
    // with its whitespace removed: every other character, in order.
    expect((block?.[1] ?? "").replace(/\s+/g, "")).toBe(reason.replace(/\s+/g, ""));
    // The card has no copy and its body is not a list, so the list prices alone, in the same shape.
    expect(stderr).toContain(
      [
        "GitHub's rate card could not be fetched today.",
        "  the rate card is not a list of rows",
        "  priced at OpenRouter's list alone",
      ].join("\n"),
    );
    expect(stderr + JSON.stringify(payload)).not.toContain(new URL(PRICE_URL).host);
    expect(payload.claudeSessions.totalUsd).toBe(0.0017);
    expect(payload.runtime.indexed).toBe(false);
  }));

async function runtimeOf(
  args: { noIndex?: boolean },
  roots: Partial<Record<UsageSource, string[]>>,
): Promise<CostRuntime> {
  const { payload } = await jsonRun(
    { pricingUrl: PRICE_URL, ...args },
    { fetchImpl: jsonFetchStub(PRICED_BODY).fetch, ...rootsOf(roots) },
  );
  return payload.runtime;
}

test("a message's GitHub bill lands once in billedUsd and in one report line, however often its line repeats", async () => {
  const claudeRoot = join(tempDir("cost-billed-"), "projects");
  const proj = join(claudeRoot, "-Users-x-proj");
  const billed = assistantLine(
    "2026-06-01T10:00:00.000Z",
    "claude-fable-5-1",
    "msg_billed",
    claudeUsage(4, 262, 912_223, 6_399),
    { copilot_usage: { token_details: [], total_nano_aiu: 40_000_000_000 } },
  );
  writeTranscript(proj, "aaa.jsonl", [
    billed,
    assistantLine("2026-06-01T10:01:00.000Z", "claude-fable-5-1", "msg_plain", claudeUsage(10, 20)),
  ]);
  writeTranscript(proj, "bbb.jsonl", [billed]);
  const fable = {
    data: [
      {
        id: "anthropic/claude-fable-5.1",
        pricing: {
          prompt: "0.00001",
          completion: "0.00005",
          input_cache_read: "0.00000025",
          input_cache_write: "0.0000125",
        },
      },
    ],
  };
  const deps = { fetchImpl: jsonFetchStub(fable).fetch, ...rootsOf({ claude: [claudeRoot] }) };

  // 40 credits at $0.01, once. The proxy block carried no bill and has no key for it.
  const { payload } = await jsonRun({ pricingUrl: PRICE_URL, noIndex: true }, deps);
  expect(payload.claudeSessions.billedUsd).toBe(0.4);
  expect("billedUsd" in payload).toBe(false);

  // The like-for-like line: GitHub's bill against OUR price for that one request (4 input, 262
  // output, 912,223 cache reads, 6,399 cache writes at fable's card = $0.32).
  const { stdout } = await captureChannels(() =>
    runCost({ pricingUrl: PRICE_URL, noIndex: true }, deps),
  );
  expect(stdout).toContain(
    "GitHub billed $0.40 for the 1 request that carried a bill; our estimate for those same requests: $0.32",
  );

  // No price list at all (a URL with no cached copy, and the fetch fails): the bill still prints,
  // and the estimate is named unpriced, never $0.
  const tokensOnly = await captureChannels(() =>
    runCost(
      { pricingUrl: "https://pricing.example/unreachable-models", noIndex: true },
      {
        fetchImpl: jsonFetchStub(null, { fail: true }).fetch,
        ...rootsOf({ claude: [claudeRoot] }),
      },
    ),
  );
  expect(tokensOnly.stdout).toContain(
    "GitHub billed $0.40 for the 1 request that carried a bill; our estimate for those same requests: unpriced (claude-fable-5.1)",
  );
});

test("runCost --json keeps stdout pure JSON while the index narrates a rebuild on stderr", () =>
  withCostHome(async ({ home, claudeRoot }) => {
    // An index stamped by another parser: opening it says so, at a level consola would
    // route to stdout by default, right in front of the payload a consumer parses whole.
    const stale = must(
      openUsageIndex({ dir: join(home, USAGE_INDEX_DIR_NAME), fingerprint: "another-parser" }),
      "an index stamped by another parser still opens",
    );
    stale.close();
    const { payload, stderr } = await jsonRun(
      { pricingUrl: PRICE_URL },
      {
        fetchImpl: jsonFetchStub(PRICED_BODY).fetch,
        ...rootsOf({ claude: [claudeRoot] }),
      },
    );
    expect(stderr).toContain("rebuilding the usage index (parser_fingerprint another-parser).");
    expect(payload.runtime.indexed).toBe(true);
    expect(payload.runtime.index.filesParsedWhole).toBe(1);
    // Timings are whole milliseconds from the real clock, never fractions.
    for (const ms of Object.values(payload.runtime.timing)) {
      expect(Number.isInteger(ms) && ms >= 0).toBe(true);
    }
  }));

test("runtime.timing.pricing is the wait for the price list alone, never the warning work", () =>
  withCostHome(async ({ claudeRoot }) => {
    // A ticking fake clock: every warning printed advances it, so a pricing figure
    // clocked after the warnings would carry those ticks.
    let nowMs = 0;
    const warnedMs = 5_000;
    const originalWarn = consola.warn;
    consola.warn = ((...args: unknown[]) => {
      nowMs += warnedMs;
      return originalWarn.apply(consola, args as Parameters<typeof consola.warn>);
    }) as typeof consola.warn;
    try {
      const runtime = async (fetchImpl: typeof fetch): Promise<CostRuntime> => {
        const { payload } = await jsonRun(
          { pricingUrl: PRICE_URL, noIndex: true },
          {
            fetchImpl,
            ...rootsOf({ claude: [claudeRoot] }),
            now: () => nowMs,
          },
        );
        return payload.runtime;
      };
      // Neither source fetched: the one prices-off warning prints, the clock jumps, pricing stays
      // at the wait.
      const failed = await runtime(jsonFetchStub(null, { fail: true }).fetch);
      expect(failed.timing.pricing).toBe(0);
      expect(failed.timing.total).toBe(warnedMs);
      // Seed both caches with one fetched run; fresh caches then answer without the network, so
      // the load reads as exactly 0, no warning.
      await runtime(routedFetch(jsonFetchStub(PRICED_BODY).fetch, RATE_CARD_TEXT));
      nowMs = 0;
      const cached = await runtime(jsonFetchStub(null, { fail: true }).fetch);
      expect(cached.timing.pricing).toBe(0);
      expect(cached.timing.total).toBe(0);
    } finally {
      consola.warn = originalWarn;
    }
  }));

// The card's provenance (source, fetch stamp) sits under `runtime`: a fetched and a cached run
// over the same logs must otherwise agree, or the cost-metrics check reads its own base twice
// and calls the inputs unstable.
test("runCost reads GitHub's card from the stored URL, prices at it, names the card and its day, and prices from the list alone in one message when it cannot be read", () =>
  withCostHome(async ({ claudeRoot }) => {
    const cardUrl = "https://rates.example/models-and-pricing.yml";
    new CopilotEnvConfig().set({ "cost.github-pricing-url": cardUrl });
    // The published card plus a row this build has no id for.
    const card = `${RATE_CARD_TEXT}\n- model: GPT-7\n  provider: openai\n  input: $1.00\n  cached_input: $0.10\n  output: $2.00\n`;
    const deps = (text: string, url = cardUrl): CostDeps => ({
      fetchImpl: routedFetch(jsonFetchStub(PRICED_BODY).fetch, text, url),
      ...rootsOf({ claude: [claudeRoot] }),
    });

    // The list prices opus-4.8 at $15/M in and $75/M out, the card at $5/M and $25/M: the card
    // wins (10 in + 20 out = $0.00055), and --json names today's fetch.
    const before = Date.now();
    const fetched = await jsonRun({ pricingUrl: PRICE_URL, noIndex: true }, deps(card));
    expect(fetched.stderr).not.toContain("GitHub rate card");
    expect(fetched.payload.claudeSessions.totalUsd).toBe(0.0006);
    const provenance = fetched.payload.runtime.githubRates;
    expect(provenance?.source).toBe("fetched");
    const fetchedAt = provenance?.fetchedAt ?? "";
    expect(Date.parse(fetchedAt) >= before && Date.parse(fetchedAt) <= Date.now()).toBe(true);

    // Inside the day the cache answers, so the garbled card is never read: the footer names the
    // day the card was fetched and the row it has no id for; --json says cached, same stamp.
    const { stdout } = await captureChannels(() =>
      runCost({ pricingUrl: PRICE_URL, noIndex: true }, deps("not a card")),
    );
    expect(stdout).toContain(
      `Priced at GitHub's rate card (fetched ${fetchedAt.slice(
        0,
        10,
      )}), not OpenRouter's: claude-opus-4.8`,
    );
    expect(stdout).toContain(
      "GitHub's rate card also lists models with no id here (unmapped): GPT-7",
    );
    const cached = await jsonRun({ pricingUrl: PRICE_URL, noIndex: true }, deps("not a card"));
    expect(cached.payload.runtime.githubRates).toEqual({ source: "cached", fetchedAt });
    expect(withoutRuntime(cached.payload)).toEqual(withoutRuntime(fetched.payload));

    // A URL that serves something that is not the card: one line names the problem (never the
    // URL), the list alone prices the run at its own rate, and the JSON names no card.
    const garbledUrl = "https://rates.example/with-secret-token/garbled.yml";
    new CopilotEnvConfig().set({ "cost.github-pricing-url": garbledUrl });
    const fallback = await jsonRun(
      { pricingUrl: PRICE_URL, noIndex: true },
      deps("not a card", garbledUrl),
    );
    expect(fallback.stderr).toContain(
      [
        "GitHub's rate card could not be fetched today.",
        "  the rate card is not a list of rows",
        "  priced at OpenRouter's list alone",
      ].join("\n"),
    );
    expect(fallback.stderr).not.toContain("rates.example");
    expect(fallback.stderr).not.toContain("with-secret-token");
    expect("githubRates" in fallback.payload.runtime).toBe(false);
    expect(fallback.payload.claudeSessions.totalUsd).toBe(0.0017);
  }));

// Both caches hold a list and a card fetched two days ago and both fetches fail: the owner's
// rule is that a cached copy prices the run whatever its age, and the report names the copy's day.
// A source with nothing cached prices nothing.
test("runCost prices from the cached copies when the fetches fail and names their day, prices nothing with no copy, and from GitHub's card alone when only the list is out", () =>
  withCostHome(async ({ home, claudeRoot }) => {
    const cacheDir = join(home, USAGE_INDEX_DIR_NAME);
    const twoDaysAgo = Date.now() - 2 * MILLISECONDS_PER_DAY;
    const stamp = new Date(twoDaysAgo).toISOString();
    const day = stamp.slice(0, 10);
    await loadPricing(PRICE_URL, {
      cacheDir,
      nowMs: twoDaysAgo,
      fetchImpl: jsonFetchStub(PRICED_BODY).fetch,
    });
    const seeded = await loadGitHubRateCard(GITHUB_RATE_CARD_URL, {
      cacheDir,
      nowMs: twoDaysAgo,
      fetchImpl: routedFetch(jsonFetchStub(null, { fail: true }).fetch, RATE_CARD_TEXT),
    });
    expect(seeded.kind).toBe("card");
    const down = jsonFetchStub(null, { fail: true }).fetch;
    const deps = (fetchImpl: typeof fetch): CostDeps => ({
      fetchImpl,
      ...rootsOf({ claude: [claudeRoot] }),
    });
    const args: CostArgs = { pricingUrl: PRICE_URL, noIndex: true };

    // Offline with both copies: the card over the list (opus 4.8 at the card's $5/M in and $25/M
    // out: 10 in + 20 out = $0.00055), each stderr message names the copy's day, and --json says
    // cached with the copy's stamp.
    const cached = await jsonRun(args, deps(down));
    expect(cached.stderr).toContain(
      `OpenRouter's price list could not be fetched today.\n  pricing request failed\n  using the cached price list from ${day}`,
    );
    expect(cached.stderr).toContain(
      `GitHub's rate card could not be fetched today.\n  rate card request failed\n  using the cached rate card from ${day}`,
    );
    expect(cached.payload.claudeSessions.totalUsd).toBe(0.0006);
    expect(cached.payload.runtime.githubRates).toEqual({ source: "cached", fetchedAt: stamp });
    const copies = `the price list from a cached copy of ${day} and the rate card from a cached copy of ${day}`;
    expect(cached.payload.note).toContain(
      `priced at public OpenRouter rates, GitHub's own where the two differ (actual billing may differ), ${copies}; `,
    );
    const cachedReport = await captureChannels(() => runCost(args, deps(down)));
    expect(cachedReport.stdout).toContain(
      `Disclaimer: these numbers are approximate -- gathered from local logs and priced at public OpenRouter rates (GitHub's own where the two differ), ${copies}; actual billing may differ.`,
    );
    expect(cachedReport.stdout).toContain(
      `Priced at GitHub's rate card (fetched ${day}), not OpenRouter's: claude-opus-4.8`,
    );

    // URLs with nothing cached and the network down: tokens only, under the one line.
    const bareCard = "https://rates.example/other-card.yml";
    new CopilotEnvConfig().set({ "cost.github-pricing-url": bareCard });
    const bare: CostArgs = { pricingUrl: "https://pricing.example/other-models", noIndex: true };
    const offline = await jsonRun(bare, deps(down));
    expect(offline.stderr).toContain(PRICES_OFF_MESSAGE);
    expect(offline.payload.claudeSessions.totalUsd).toBe(0);
    expect("githubRates" in offline.payload.runtime).toBe(false);
    expect(offline.payload.note).toContain(
      "not priced (neither GitHub's rate card nor OpenRouter's price list could be fetched today)",
    );
    const offlineReport = await captureChannels(() => runCost(bare, deps(down)));
    expect(offlineReport.stdout).toContain(
      "Prices are off: neither GitHub's rate card nor OpenRouter's price list could be fetched today.",
    );
    expect(offlineReport.stdout).not.toContain("Disclaimer");
    expect(offlineReport.stdout).toContain("Unpriced (excluded from total): claude-opus-4.8");

    // The card alone: the list has no copy and its fetch is down, the card is served. The footer
    // names the one source, and the JSON names today's fetch.
    const cardOnly = routedFetch(down, RATE_CARD_TEXT, bareCard);
    const priced = await jsonRun(bare, deps(cardOnly));
    expect(priced.stderr).toContain(
      "OpenRouter's price list could not be fetched today.\n  pricing request failed\n  priced at GitHub's rate card alone",
    );
    expect(priced.payload.claudeSessions.totalUsd).toBe(0.0006);
    expect(priced.payload.runtime.githubRates?.source).toBe("fetched");
    expect(priced.payload.note).toContain(
      "priced at GitHub's rate card alone (OpenRouter's price list could not be fetched today)",
    );
    const cardReport = await captureChannels(() => runCost(bare, deps(cardOnly)));
    expect(cardReport.stdout).toContain(
      "Disclaimer: these numbers are approximate -- gathered from local logs and priced at GitHub's rate card alone (OpenRouter's price list could not be fetched today); actual billing may differ.",
    );
    expect(cardReport.stdout).toContain("), not OpenRouter's: claude-opus-4.8");
  }));

function codexRootWithTwoRollouts(dir: string): string {
  const root = join(dir, "sessions");
  for (const id of ["aaa", "bbb"]) {
    writeRollout(root, "2026-06-01", id, [
      sessionMeta("2026-06-01T10:00:00.000Z", id, { provider: "copilot-env" }),
      turnContext("2026-06-01T10:00:01.000Z", "gpt-5.6"),
      tokenCount("2026-06-01T10:00:05.000Z", codexUsage(10, 0, 1), codexUsage(10, 0, 1)),
    ]);
  }
  return root;
}

// Each source in turn loses all its roots while the other keeps the run past the no-sources
// return; a reconcile skipped on empty roots would leave the rows behind.
for (const vanished of ["codex", "claude"] as const) {
  test(`runCost reconciles ${vanished} with no roots left, so its rows go with the root`, () =>
    withCostHome(async ({ claudeRoot }) => {
      const codexRoot = codexRootWithTwoRollouts(join(claudeRoot, ".."));
      writeTranscript(join(claudeRoot, "-Users-y-proj"), "bbb.jsonl", [
        assistantLine("2026-06-01T11:00:00.000Z", "claude-opus-4-8", "msg_2", claudeUsage(1, 2)),
      ]);
      const seeded = await runtimeOf({}, { codex: [codexRoot], claude: [claudeRoot] });
      expect(seeded.index.filesParsedWhole).toBe(4);

      const after = await runtimeOf(
        {},
        {
          codex: vanished === "codex" ? [] : [codexRoot],
          claude: vanished === "claude" ? [] : [claudeRoot],
        },
      );
      expect(after.index.filesDeleted).toBe(2);
      expect(after.index.filesReused).toBe(2);
      expect(after.index.filesSeen).toBe(2);
    }));
}

test("the combined view counts a request the proxy DB and a client log both recorded once", () =>
  withCostHome(async ({ home, claudeRoot }) => {
    // The home's transcript holds msg_1's first line: claude-opus-4-8, 10 in / 20 out, 10:00:00Z.
    // Streaming appends a line two seconds later with the output grown to 35, then a final line
    // at 10:01:30 that repeats those counts exactly (the stream's stop line), so the request's
    // counts are 10 / 35 and its lines span 10:00:00-10:01:30. The proxy relayed that response
    // and recorded it when the stream ended, seconds after the last line; a second proxy row has
    // no client line at all (an agent whose logs are not on this machine) and keeps counting.
    appendFileSync(
      join(claudeRoot, "-Users-x-proj", "aaa.jsonl"),
      `${assistantLine(
        "2026-06-01T10:00:02.000Z",
        "claude-opus-4-8",
        "msg_1",
        claudeUsage(10, 35),
      )}\n${assistantLine(
        "2026-06-01T10:01:30.000Z",
        "claude-opus-4-8",
        "msg_1",
        claudeUsage(10, 35),
      )}\n`,
    );
    const relayed: ProxyRow = {
      at: "2026-06-01T10:01:35.000Z",
      model: "claude-opus-4.8",
      input: 10,
      output: 35,
    };
    const unlogged: ProxyRow = {
      at: "2026-06-01T12:00:00.000Z",
      model: "claude-opus-4.8",
      input: 100,
      output: 200,
    };
    const deps = {
      fetchImpl: jsonFetchStub(PRICED_BODY).fetch,
      ...rootsOf({ claude: [claudeRoot] }),
    };
    const report = (args: CostArgs) =>
      captureChannels(() => runCost({ pricingUrl: PRICE_URL, ...args }, deps));

    // Control: the same counts a minute and a millisecond after the client's LAST line are another
    // request, and the note stays off the header.
    const dbFile = writeProxyDb(home, "work-bot", [
      { ...relayed, at: "2026-06-01T10:02:30.001Z" },
      unlogged,
    ]);
    const apart = await report({ noIndex: true });
    expect(apart.stdout).toContain("| 1 proxy db + 1 claude projects root | 3 requests | ");
    expect(apart.stdout).toMatch(/^\s+TOTAL\s+3\s+120 \|/m);

    // The relayed row, plus a second row with the same counts 35 s later that is still inside the
    // window: one client record pairs one proxy row, so the second stays.
    rmSync(dbFile, { maxRetries: 10, retryDelay: 100 });
    writeProxyDb(home, "work-bot", [
      relayed,
      { ...relayed, at: "2026-06-01T10:02:10.000Z" },
      unlogged,
    ]);
    const plain = await report({ noIndex: true });
    expect(plain.stdout).toContain(
      "| 1 proxy db + 1 claude projects root | 3 requests (1 seen in both a proxy row and a client log, counted once) | ",
    );
    expect(plain.stdout).toMatch(/^\s+TOTAL\s+3\s+120 \|/m);
    // The pairing runs over the records the reconcile yields, so the index changes nothing.
    const indexed = await report({});
    expect(indexed.stdout).toBe(plain.stdout);
    // --json and --sources report each source whole: the proxy keys still carry all three rows.
    const { payload } = await jsonRun({ pricingUrl: PRICE_URL, noIndex: true }, deps);
    expect(payload.usageByModel["claude-opus-4.8"]?.events).toBe(3);
  }));

// agy's steps through the gateway are the daemon's rows too: the combined view pairs them like
// Claude's lines, and the source block prices agy's traffic on its own.
test("agy's transcript step pairs the proxy row of the same request in the combined view, and its block prices agy's traffic alone", () =>
  withCostHome(async ({ home }) => {
    // One agy step through the gateway: Copilot's id and the same counts the daemon's row holds,
    // recorded by the daemon three seconds later.
    const brain = join(dirname(home), "brain");
    writeBrainTranscript(brain, "conv-a", [
      plannerLine("2026-06-01T10:00:00Z", "claude-opus-4.8", 1, antigravityUsage(10, 20)),
    ]);
    writeProxyDb(home, "work-bot", [
      { at: "2026-06-01T10:00:03.000Z", model: "claude-opus-4.8", input: 10, output: 20 },
      { at: "2026-06-01T12:00:00.000Z", model: "claude-opus-4.8", input: 100, output: 200 },
    ]);
    const deps = {
      fetchImpl: jsonFetchStub(PRICED_BODY).fetch,
      ...rootsOf({ antigravity: [brain] }),
    };
    const plain = await captureChannels(() =>
      runCost({ pricingUrl: PRICE_URL, noIndex: true }, deps),
    );
    expect(plain.stdout).toContain(
      "| 1 proxy db + 1 antigravity brain root | 2 requests (1 seen in both a proxy row and a client log, counted once) | ",
    );
    const { payload } = await jsonRun({ pricingUrl: PRICE_URL, noIndex: true }, deps);
    // 10 in at $15/M + 20 out at $75/M.
    expect(payload.antigravitySessions.totalUsd).toBe(0.0017);
    expect(payload.usageByModel["claude-opus-4.8"]?.events).toBe(2);
  }));

test("runCost's human report ends with one index line only when the index was used", () =>
  withCostHome(async ({ claudeRoot }) => {
    const deps = {
      fetchImpl: jsonFetchStub(PRICED_BODY).fetch,
      ...rootsOf({ claude: [claudeRoot] }),
    };
    // Pad the transcript to exactly 1200 bytes with a user line: the byte count
    // crosses into the kB unit, so the line proves the count is formatted, not echoed.
    const file = join(claudeRoot, "-Users-x-proj", "aaa.jsonl");
    const filler = (text: string) =>
      `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`;
    appendFileSync(file, filler("x".repeat(1200 - statSync(file).size - filler("").length)));
    expect(statSync(file).size).toBe(1200);
    const cold = await captureChannels(() => runCost({ pricingUrl: PRICE_URL }, deps));
    expect(cold.all.trimEnd().split("\n").at(-1)).toBe(
      "usage index: 0 files reused, 0 tail-parsed, 1 whole-parsed, 1.2 kB read",
    );
    // The line is a note about the run, so it rides stderr and never the report.
    expect(cold.stderr).toContain("usage index:");
    expect(cold.stdout).not.toContain("usage index:");
    const warm = await captureChannels(() => runCost({ pricingUrl: PRICE_URL }, deps));
    expect(warm.stderr.trimEnd().split("\n").at(-1)).toBe(
      "usage index: 1 files reused, 0 tail-parsed, 0 whole-parsed, 0 B read",
    );
    const plain = await captureAllWrites(() =>
      runCost({ pricingUrl: PRICE_URL, noIndex: true }, deps),
    );
    expect(plain).not.toContain("usage index:");
  }));

test("formatBytesCompact picks decimal units with one decimal from kB up", () => {
  expect(formatBytesCompact(0)).toBe("0 B");
  expect(formatBytesCompact(999)).toBe("999 B");
  expect(formatBytesCompact(1_000)).toBe("1.0 kB");
  expect(formatBytesCompact(1_234_567)).toBe("1.2 MB");
  expect(formatBytesCompact(2_500_000_000)).toBe("2.5 GB");
});

test("formatTokensCompact steps K, M, B, T at each thousand with one decimal", () => {
  expect(formatTokensCompact(999)).toBe("999");
  expect(formatTokensCompact(999_949)).toBe("999.9K");
  expect(formatTokensCompact(1_000_000)).toBe("1.0M");
  expect(formatTokensCompact(999_949_999)).toBe("999.9M");
  expect(formatTokensCompact(1_000_000_000)).toBe("1.0B");
  expect(formatTokensCompact(45_894_700_000)).toBe("45.9B");
  expect(formatTokensCompact(1_000_000_000_000)).toBe("1.0T");
  expect(formatTokensCompact(1_234_000_000_000)).toBe("1.2T");
});

test("ReconcileMeter bills a reader's synchronous fold, never a microtask queued behind it", async () => {
  // A fake clock the reader and a bystander advance by hand: walk 5, parse 7, fold 11,
  // then 40 more from a microtask queued before the read.
  let nowMs = 1_000;
  const noParse = () => {
    throw new Error("no candidates to parse");
  };
  const reader = (reconcile: Reconcile): Promise<string> => {
    nowMs += 5;
    reconcile("claude", [], noParse, noParse);
    nowMs += 11;
    return Promise.resolve("folded");
  };
  const parseTimed = new ReconcileMeter(
    (source, walked, parseWhole, parseTail) => {
      nowMs += 7;
      return parseEveryCandidate(source, walked, parseWhole, parseTail);
    },
    () => nowMs,
  );
  // Queued BEFORE the read: it runs when the meter first yields, and would land in
  // `fold` if the clock were read after the await instead of at the return.
  queueMicrotask(() => {
    nowMs += 40;
  });

  expect(await parseTimed.read(reader)).toBe("folded");
  expect(parseTimed.timing).toEqual({ walk: 5, parse: 7, fold: 11 });
  expect(nowMs).toBe(1_063);
  expect(parseTimed.stats.filesSeen).toBe(0);
});

test("ReconcileMeter sums every IndexStats field over both readers' reconciles", async () => {
  // Every field distinct and non-zero, so a field that stopped accumulating shows.
  const perCall: IndexStats = {
    filesSeen: 1,
    filesReused: 2,
    filesParsedWhole: 3,
    filesParsedTail: 4,
    filesFailed: 5,
    filesDeleted: 6,
    bytesRead: 7,
  };
  const meter = new ReconcileMeter(() => ({ records: [], stats: { ...perCall } }));
  const noParse = () => {
    throw new Error("no candidates to parse");
  };
  const reader = (reconcile: Reconcile): Promise<void> => {
    reconcile("codex", [], noParse, noParse);
    return Promise.resolve();
  };
  await meter.read(reader);
  await meter.read(reader);
  expect(meter.stats).toEqual({
    filesSeen: 2,
    filesReused: 4,
    filesParsedWhole: 6,
    filesParsedTail: 8,
    filesFailed: 10,
    filesDeleted: 12,
    bytesRead: 14,
  });
});

// grok's turns through the command, beside the home's Claude transcript. What would drift
// silently: a child session's log counting on its own (its parent's spawn names it), a dated id
// going unpriced (it prices at its base's rate), and the places grok's figures sit: the JSON block
// right after Antigravity's and the table after Claude's (HARNESS_IDS order), the combined header
// naming the root.
test("agent cost folds grok's sessions: a spawned child adds nothing, a dated id prices by its base, and the JSON key and table follow HARNESS_IDS", () =>
  withCostHome(async ({ home, claudeRoot }) => {
    const sessions = join(dirname(home), "grok-sessions");
    const cwd = "/home/user/project";
    // The parent's turn stands for three requests (its own and the child's) at 20 in / 20 out on
    // opus; the next turn is 1M in on the snapshot id Copilot answered with.
    writeGrokUpdates(sessions, cwd, "sess-parent", [
      subagentSpawnedLine("2026-06-01T10:00:00Z", "sess-parent", "sess-child", "prompt-1"),
      turnCompletedLine("2026-06-01T10:00:05Z", "sess-parent", "prompt-1", {
        "claude-opus-4.8": grokUsage(20, 20, 0, 0, 3),
      }),
      turnCompletedLine("2026-06-02T10:00:00Z", "sess-parent", "prompt-2", {
        "gpt-6-astra-2027-01-15": grokUsage(1_000_000, 0),
      }),
    ]);
    writeGrokUpdates(sessions, cwd, "sess-child", [
      turnCompletedLine("2026-06-01T10:00:03Z", "sess-child", "prompt-c", {
        "claude-opus-4.8": grokUsage(500, 500),
      }),
    ]);
    const priced = {
      data: [
        ...PRICED_BODY.data,
        { id: "openai/gpt-6-astra", pricing: { prompt: "0.000001", completion: "0.000002" } },
      ],
    };
    const deps = {
      fetchImpl: jsonFetchStub(priced).fetch,
      ...rootsOf({ claude: [claudeRoot], grok: [sessions] }),
    };

    // --json: opus at 20 in ($15/M) + 20 out ($75/M) = $0.0018, the snapshot's 1M in at the base's
    // $1/M; the child's 500 / 500 nowhere.
    const { payload } = await jsonRun({ pricingUrl: PRICE_URL, noIndex: true }, deps);
    const keys = Object.keys(payload);
    expect(keys.indexOf("grokSessions")).toBe(keys.indexOf("antigravitySessions") + 1);
    expect(payload.grokSessions.roots).toBe(1);
    expect(payload.grokSessions.usageByModel).toEqual({
      "claude-opus-4.8": { input: 20, output: 20, cacheRead: 0, cacheCreation: 0, events: 3 },
      "gpt-6-astra-2027-01-15": {
        input: 1_000_000,
        output: 0,
        cacheRead: 0,
        cacheCreation: 0,
        events: 1,
      },
    });
    expect(payload.grokSessions.totalUsd).toBe(1.0018);

    // --sources --per-day: grok's table after Claude's, its day block named by id.
    const perSource = await captureChannels(() =>
      runCost({ pricingUrl: PRICE_URL, noIndex: true, sources: true, perDay: true }, deps),
    );
    const claudeAt = perSource.stdout.indexOf("Claude sessions by model - all time | 1 root |");
    const grokAt = perSource.stdout.indexOf(
      "Grok sessions by model - all time | 1 root | 4 requests | 2 active days",
    );
    expect(claudeAt).toBeGreaterThanOrEqual(0);
    expect(grokAt).toBeGreaterThan(claudeAt);
    expect(perSource.stdout).toContain("Per-day breakdown (grok)");

    // The combined view: the root in the header, five requests in the total, the child's none.
    const combined = await captureChannels(() =>
      runCost({ pricingUrl: PRICE_URL, noIndex: true }, deps),
    );
    expect(combined.stdout).toContain(
      "| 1 claude projects root + 1 grok sessions root | 5 requests | ",
    );
    expect(combined.stdout).toMatch(/^\s+TOTAL\s+5\s+/m);
  }));

/** The daemon's row of the opus response in the OpenCode command test: its model and counts, so the clock alone tells two rows apart. */
function opusProxyRow(at: string, userAgent: string): ProxyRow {
  return { at, model: "claude-opus-4.8", input: 20, output: 20, userAgent };
}

// OpenCode's database through the command, beside the home's Claude transcript. What would drift
// silently: the places its figures sit (the JSON block right after grok's and the table after
// Grok's, HARNESS_IDS order; the combined header naming the database), and a message the proxy
// served counting twice: one message is one request, so the content pairing drops the daemon's
// row, as it does a Claude message's, while another client's row of equal counts outside the
// end-clock window stays: both rows carry the response's counts, so the clock alone decides.
test("agent cost folds OpenCode's database: the JSON key and table follow HARNESS_IDS, the header names the database, and a proxied message pairs with the daemon's row by content", () =>
  withCostHome(async ({ home, claudeRoot }) => {
    // The opus response streams for 65 seconds: the daemon stamps its row at the stream's end.
    const db = writeOpencodeDb(join(dirname(home), "opencode", "opencode.db"), [
      assistantMessage(
        "ses_a",
        1,
        "2026-06-01T10:00:05Z",
        "claude-opus-4.8",
        opencodeUsage(20, 20),
        { durationMs: 65_000 },
      ),
      assistantMessage(
        "ses_a",
        2,
        "2026-06-02T10:00:00Z",
        "gpt-6-astra",
        opencodeUsage(1_000_000, 0),
      ),
    ]);
    const priced = {
      data: [
        ...PRICED_BODY.data,
        { id: "openai/gpt-6-astra", pricing: { prompt: "0.000001", completion: "0.000002" } },
      ],
    };
    const deps = {
      fetchImpl: jsonFetchStub(priced).fetch,
      ...rootsOf({ claude: [claudeRoot], opencode: [db] }),
    };

    // --json: opus at 20 in ($15/M) + 20 out ($75/M) = $0.0018, 1M in at $1/M.
    const { payload } = await jsonRun({ pricingUrl: PRICE_URL, noIndex: true }, deps);
    const keys = Object.keys(payload);
    expect(keys.indexOf("opencodeSessions")).toBe(keys.indexOf("grokSessions") + 1);
    expect(payload.opencodeSessions.roots).toBe(1);
    expect(payload.opencodeSessions.usageByModel).toEqual({
      "claude-opus-4.8": { input: 20, output: 20, cacheRead: 0, cacheCreation: 0, events: 1 },
      "gpt-6-astra": { input: 1_000_000, output: 0, cacheRead: 0, cacheCreation: 0, events: 1 },
    });
    expect(payload.opencodeSessions.totalUsd).toBe(1.0018);

    // --sources --per-day: OpenCode's table after Claude's, its day block named by id.
    const perSource = await captureChannels(() =>
      runCost({ pricingUrl: PRICE_URL, noIndex: true, sources: true, perDay: true }, deps),
    );
    const claudeAt = perSource.stdout.indexOf("Claude sessions by model - all time | 1 root |");
    const opencodeAt = perSource.stdout.indexOf(
      "OpenCode sessions by model - all time | 1 root | 2 requests | 2 active days",
    );
    expect(claudeAt).toBeGreaterThanOrEqual(0);
    expect(opencodeAt).toBeGreaterThan(claudeAt);
    expect(perSource.stdout).toContain("Per-day breakdown (opencode)");

    // The combined view: the database in the header, three requests in the total.
    const combined = await captureChannels(() =>
      runCost({ pricingUrl: PRICE_URL, noIndex: true }, deps),
    );
    expect(combined.stdout).toContain(
      "| 1 claude projects root + 1 opencode database | 3 requests | ",
    );
    expect(combined.stdout).toMatch(/^\s+TOTAL\s+3\s+/m);

    // Both proxy rows carry the response's counts. Alone, another client's row 2 s after the message's
    // start (63 s before its stream's end) is outside the end-clock window and stays its own request,
    // where a span from the start would pair it; the message's own row, 5 s after that end, pairs.
    const early = opusProxyRow("2026-06-01T10:00:07.000Z", "codex_exec/0.152.0");
    const proxyDb = writeProxyDb(home, "work-bot", [early]);
    const unpaired = await captureChannels(() =>
      runCost({ pricingUrl: PRICE_URL, noIndex: true }, deps),
    );
    expect(unpaired.stdout).toContain(
      "| 1 proxy db + 1 claude projects root + 1 opencode database | 4 requests | ",
    );
    rmSync(proxyDb);
    writeProxyDb(home, "work-bot", [
      early,
      opusProxyRow("2026-06-01T10:01:15.000Z", "opencode/latest/2.5.1/cli"),
    ]);
    const merged = await captureChannels(() =>
      runCost({ pricingUrl: PRICE_URL, noIndex: true }, deps),
    );
    expect(merged.stdout).toContain(
      "| 1 proxy db + 1 claude projects root + 1 opencode database | 4 requests (1 seen in both a proxy row and a client log, counted once) | ",
    );
    expect(merged.stdout).toMatch(/^\s+TOTAL\s+4\s+/m);
  }));

// A grok turn through the proxy leaves one daemon row per model call under grok's own User-Agent
// and ONE summed record in grok's log (the sum, the turn's end clock), which the content pairing
// can never match, so the merge would count the turn twice. The combined view drops the proxy
// rows by the client identity the daemon stored, when grok's log was read this run, and keeps
// grok's records out of the content pairing (one record stands for several rows). What would
// drift silently: the rows surviving (a double count), the drop firing with no grok root walked,
// another client's rows being dropped by a rule meant for grok's, or a grok record taking another
// client's row of equal counts.
test("the combined view counts a grok turn the proxy served once, from its log, by the rows' client identity; without a grok root, or under another client's User-Agent, the rows stay", () =>
  withCostHome(async ({ home }) => {
    const sessions = join(dirname(home), "grok-sessions");
    // Three calls of 1000/200, 1500/300, 2100/250 on opus: the log's one record is their sum.
    writeGrokUpdates(sessions, "/home/user/project", "sess-a", [
      turnCompletedLine("2026-06-01T10:01:36Z", "sess-a", "prompt-1", {
        "claude-opus-4.8": grokUsage(4600, 750, 0, 0, 3),
      }),
    ]);
    const calls = (userAgent: string): ProxyRow[] =>
      [
        ["2026-06-01T10:00:00.000Z", 1000, 200],
        ["2026-06-01T10:00:40.000Z", 1500, 300],
        ["2026-06-01T10:01:35.000Z", 2100, 250],
      ].map(([at, input, output]) => ({
        at: String(at),
        model: "claude-opus-4.8",
        input: Number(input),
        output: Number(output),
        userAgent,
      }));
    const grokShell = "grok-shell/1.0.106 (linux; x86_64)";
    const report = (roots: Partial<Record<UsageSource, string[]>>, args: CostArgs = {}) =>
      captureChannels(() =>
        runCost(
          { pricingUrl: PRICE_URL, noIndex: true, ...args },
          { fetchImpl: jsonFetchStub(PRICED_BODY).fetch, ...rootsOf(roots) },
        ),
      );

    // The rows under grok's identity with grok's log read: three requests, the log's record.
    const dbFile = writeProxyDb(home, "work-bot", calls(grokShell));
    const once = await report({ grok: [sessions] });
    expect(once.stdout).toContain(
      "| 1 proxy db + 1 grok sessions root | 3 requests (3 served to Grok, counted from its log) | ",
    );
    expect(once.stdout).toMatch(/^\s+TOTAL\s+3\s+4\.6K \|/m);
    expect(once.stdout).toContain("  a proxy row a Grok log covers: counted from the log");
    // --sources and --json report each source whole: the proxy's three rows and the log's record.
    const whole = await report({ grok: [sessions] }, { sources: true });
    expect(whole.stdout).toContain("Proxy usage by model - all time | 1 db | 3 requests | ");
    expect(whole.stdout).toContain("Grok sessions by model - all time | 1 root | 3 requests | ");
    const { payload } = await jsonRun(
      { pricingUrl: PRICE_URL, noIndex: true },
      { fetchImpl: jsonFetchStub(PRICED_BODY).fetch, ...rootsOf({ grok: [sessions] }) },
    );
    expect(payload.usageByModel["claude-opus-4.8"]?.events).toBe(3);
    expect(payload.grokSessions.usageByModel["claude-opus-4.8"]?.events).toBe(3);

    // Control: no grok root walked, the same rows stay (the proxy alone; no note).
    const alone = await report({});
    expect(alone.stdout).toContain("| 1 proxy db | 3 requests | ");

    // Control: another client's row with a grok record's exact counts, 30 s apart, with grok's
    // log read: no identity drop, and grok's record stays out of the content pairing, so the row
    // is never taken for it: two requests, not one.
    rmSync(dbFile, { maxRetries: 10, retryDelay: 100 });
    const paired = join(dirname(home), "grok-paired");
    writeGrokUpdates(paired, "/home/user/project", "sess-b", [
      turnCompletedLine("2026-06-01T10:00:30Z", "sess-b", "prompt-1", {
        "claude-opus-4.8": grokUsage(1000, 200),
      }),
    ]);
    writeProxyDb(home, "work-bot", [{ ...must(calls("codex_exec/0.152.0")[0], "three calls") }]);
    const other = await report({ grok: [paired] });
    expect(other.stdout).toContain("| 1 proxy db + 1 grok sessions root | 2 requests | ");
    expect(other.stdout).toMatch(/^\s+TOTAL\s+2\s+2\.0K \|/m);
  }));

// What would drift silently: the footer's note on the five sources prints as the scannable shape
// at 80 columns in both views, its long evidence line wrapped under its own indent.
test("the footer's note takes the scannable shape at 80 columns in the combined view and under --sources", () =>
  withCostHome(async ({ claudeRoot }) => {
    const deps: CostDeps = {
      fetchImpl: jsonFetchStub(null, { fail: true }).fetch,
      ...rootsOf({ claude: [claudeRoot] }),
    };
    const args: CostArgs = { pricingUrl: PRICE_URL, noIndex: true };
    await withColumns(80, async () => {
      const combined = await captureChannels(() => runCost(args, deps));
      expect(combined.stdout).toContain(
        [
          "Six sources, merged into one table.",
          "  proxy DBs: proxied traffic",
          "  Codex session logs: Codex's full traffic, Direct included",
          "  Claude transcripts: Claude's full traffic, Direct included",
          "  Antigravity transcripts: agy's full traffic, Direct included",
          "  Grok session logs: grok's full traffic, Direct included",
          "  OpenCode sessions: opencode's traffic through copilot-env, Direct included",
          "  a request in both the proxy and a client log (same model, token counts, and",
          "    time): counted once",
          "  a proxy row a Grok log covers: counted from the log",
          "Then:",
          "  agent cost --sources  one table per source",
          "Prices are off: ",
        ].join("\n"),
      );
      const perSource = await captureChannels(() => runCost({ ...args, sources: true }, deps));
      expect(perSource.stdout).toContain(
        [
          "Six sources, one table each.",
          "  proxy DBs: proxied traffic",
          "  Codex session logs: Codex's full traffic, Direct included",
          "  Claude transcripts: Claude's full traffic, Direct included",
          "  Antigravity transcripts: agy's full traffic, Direct included",
          "  Grok session logs: grok's full traffic, Direct included",
          "  OpenCode sessions: opencode's traffic through copilot-env, Direct included",
          "  summed tables: proxied traffic counted twice",
          "  the default view: such a request counted once",
          "Prices are off: ",
        ].join("\n"),
      );
    });
  }));
