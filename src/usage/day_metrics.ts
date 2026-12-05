// The per-day arithmetic behind `agent cost --per-day`, `--days`, and `--month`: window parsing,
// the day grouping, and the coverage statistics. Pure functions over a folded UsageReport; cost.ts
// renders.

import { formatDuration, MILLISECONDS_PER_DAY } from "../lib/time/time.ts";
import { startOfLocalDay } from "./day_key.ts";
import { type CostEstimate, estimateCost, type PricingTier } from "./pricing.ts";
import { type ModelUsage, type ReadonlyUsageReport, undatedUsage } from "./usage.ts";

/** Told apart by SPELLING: `7` counts local calendar days (today plus the six before), `1.0` is an
 *  exact span of 24-hour days. Number("1.0") === 1, so the raw flag text is the only place the two
 *  differ, which is why the parser takes the string. `month` is the UTC calendar month GitHub
 *  meters, the period `agent credits` reports. */
export type DaysWindow =
  | { kind: "calendar"; days: number }
  | { kind: "exact"; days: number }
  | { kind: "month" };

/** Number() also admits a sign, spaces, an exponent, or hex, each landing in an unchosen kind. */
const WHOLE_DAYS = /^\d+$/;

/** A dot with digits on at least one side: the same closed shape, for the exact kind. */
const DECIMAL_DAYS = /^(\d+\.\d*|\.\d+)$/;

/** Date represents 8.64e15 ms either side of the epoch, which is exactly this many 24-hour days. */
const MAX_DAYS = 8.64e15 / MILLISECONDS_PER_DAY;

function daysKind(raw: string): "calendar" | "exact" | null {
  if (WHOLE_DAYS.test(raw)) return "calendar";
  if (DECIMAL_DAYS.test(raw)) return "exact";
  return null;
}

/** The one mint, so a window's `days` is always positive, finite, and small enough to yield a real
 *  cutoff. */
export function parseDaysWindow(raw: string): DaysWindow {
  const kind = daysKind(raw);
  const days = Number(raw);
  if (kind === null || !(days > 0)) {
    throw new Error(
      `--days must be a positive number, got '${raw}' (a whole number counts calendar days, a decimal counts exact 24-hour days)`,
    );
  }
  if (days > MAX_DAYS) {
    throw new Error(`--days must be at most ${MAX_DAYS}, got '${raw}'`);
  }
  return { kind, days };
}

/** The window `agent cost` prices, from its two flags; neither is all time. */
export function parseWindowFlags(days: string | undefined, month: boolean): DaysWindow | undefined {
  if (month && days !== undefined) {
    throw new Error("--month and --days name two windows; pass one");
  }
  if (month) return { kind: "month" };
  return days === undefined ? undefined : parseDaysWindow(days);
}

/** A calendar window starts at a real local midnight, so its first day is never partial; the month
 *  starts at 00:00 UTC on the 1st, where GitHub's meter starts it. `timeZone` is the zone the
 *  per-day split uses (the process zone when absent), so the cutoff never falls mid-bucket. */
export function daysCutoffMs(
  window: DaysWindow,
  nowMs: number = Date.now(),
  timeZone?: string,
): number {
  switch (window.kind) {
    case "calendar":
      return startOfLocalDay(nowMs, window.days - 1, timeZone);
    case "exact":
      return nowMs - window.days * MILLISECONDS_PER_DAY;
    case "month": {
      const now = new Date(nowMs);
      return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    }
  }
}

/** formatDuration rounds to whole seconds, so a span it would render as "0s" falls back to the day
 *  count. */
export function describeDaysWindow(window: DaysWindow | undefined): string {
  if (window === undefined) {
    return "all time";
  }
  if (window.kind === "month") {
    return "this month (UTC)";
  }
  if (window.kind === "exact") {
    const duration = formatDuration(window.days * MILLISECONDS_PER_DAY);
    return duration === "0s" ? `last ${window.days} days` : `last ${duration}`;
  }
  return window.days === 1 ? "today" : `last ${window.days} calendar days`;
}

export interface DayTotals {
  reqs: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  inputCost: number;
  outputCost: number;
  cacheReadCost: number;
  cacheWriteCost: number;
  cost: number;
}

export interface DayMetrics extends DayTotals {
  day: string;
}

/** The discriminant replaces a magic day label; the "(undated)" spelling is applied at render time
 *  only. */
type PerDayRow = ({ kind: "dated" } & DayMetrics) | ({ kind: "undated" } & DayTotals);

/** Dated days only, so the per-day medians stay per-DAY statistics (avg/day spreads the aggregate,
 *  undated included, over the active days). Cost is priced per day only for models the aggregate
 *  `estimate` priced: a model it excluded must contribute $0 every day too, or the days would not
 *  sum to the aggregate totalUsd. */
export function computeDayMetrics(
  report: ReadonlyUsageReport,
  pricing: Map<string, PricingTier>,
  estimate: CostEstimate,
): DayMetrics[] {
  const priced = new Set(Object.keys(estimate.perModel));
  const out: DayMetrics[] = [];
  for (const [day, dayModels] of report.perDay) {
    const longContext = report.longContext.perDay.get(day) ?? NO_MODELS;
    out.push({ day, ...groupTotals(dayModels, longContext, pricing, priced) });
  }
  return out;
}

const NO_MODELS: ReadonlyMap<string, Readonly<ModelUsage>> = new Map();

/** `longContext` is the share of `models` from long-context requests, so the group is priced the
 *  way the aggregate was. */
function groupTotals(
  models: ReadonlyMap<string, Readonly<ModelUsage>>,
  longContext: ReadonlyMap<string, Readonly<ModelUsage>>,
  pricing: Map<string, PricingTier>,
  priced: ReadonlySet<string>,
): DayTotals {
  const est = estimateCost({ byModel: models, longContext: { byModel: longContext } }, pricing);
  const m: DayTotals = {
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
  for (const [model, u] of models) {
    m.reqs += u.events;
    m.input += u.input;
    m.output += u.output;
    m.cacheRead += u.cacheRead;
    m.cacheWrite += u.cacheCreation;
    const c = est.perModel[model];
    // A group's tokens are a subset of the aggregate's, so `priced` only drops models the aggregate
    // excluded.
    if (c !== undefined && priced.has(model)) {
      m.inputCost += c.inputCostUsd;
      m.outputCost += c.outputCostUsd;
      m.cacheReadCost += c.cacheReadCostUsd;
      m.cacheWriteCost += c.cacheCreationCostUsd;
      m.cost += c.estimatedCostUsd;
    }
  }
  m.total = m.input + m.output + m.cacheRead + m.cacheWrite;
  return m;
}

export const UNDATED_DAY_LABEL = "(undated)";

/** Without this row the per-day table's columns could not sum to the TOTAL line, which always
 *  carries the aggregate's numbers. Null is the normal case: the daemon timestamps every DB row. */
function undatedTotals(
  report: ReadonlyUsageReport,
  pricing: Map<string, PricingTier>,
  estimate: CostEstimate,
): DayTotals | null {
  const rest = undatedUsage(report);
  if (rest.size === 0) {
    return null;
  }
  return groupTotals(
    rest,
    undatedUsage(report.longContext),
    pricing,
    new Set(Object.keys(estimate.perModel)),
  );
}

/** THE row list the per-day table prints and its TOTAL line sums over. */
export function perDayRows(
  report: ReadonlyUsageReport,
  pricing: Map<string, PricingTier>,
  estimate: CostEstimate,
): PerDayRow[] {
  const rows: PerDayRow[] = computeDayMetrics(report, pricing, estimate)
    .sort((a, b) => a.day.localeCompare(b.day))
    .map((d) => ({ kind: "dated", ...d }));
  const undated = undatedTotals(report, pricing, estimate);
  if (undated !== null) {
    rows.push({ kind: "undated", ...undated });
  }
  return rows;
}

export function median(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] ?? 0;
  return sorted.length % 2 === 0 ? ((sorted[mid - 1] ?? 0) + upper) / 2 : upper;
}

/** The inclusive min..max calendar span of the active days, and what fraction of it was active. */
export function activeDayCoverage(report: ReadonlyUsageReport): {
  spanDays: number;
  percent: number;
} {
  const days = [...report.perDay.keys()].sort();
  const first = days[0];
  const last = days.at(-1);
  if (first === undefined || last === undefined) {
    return { spanDays: 0, percent: 100 };
  }
  const spanMs = Date.parse(`${last}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`);
  const spanDays = Math.round(spanMs / MILLISECONDS_PER_DAY) + 1;
  const percent = spanDays > 0 ? Math.round((days.length / spanDays) * 100) : 100;
  return { spanDays, percent };
}
