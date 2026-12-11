// One `token_usage_events` row per request, in a per-host DB, so a home shared across machines
// holds several DBs. The layout is src/store/paths.ts's; this module only sweeps it.

import { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { consola } from "consola";
import { must } from "../lib/errors/assert.ts";
import { isEnoentOrNotdir } from "../lib/fs/errno.ts";
import * as fs from "../lib/fs/facade.ts";
import { caught } from "../lib/terminal/message.ts";
import { isRecord } from "../lib/text/json.ts";
import {
  DEFAULT_PROFILE_DIR,
  PROFILES_DIR_NAME,
  resolveHome,
  usageDbsUnderHome,
} from "../store/paths.ts";
import { isValidProfileName } from "../store/profile.ts";
import { type DayKey, dayKeyIn } from "./day_key.ts";
import { canonicalModelName } from "./pricing.ts";

/** The four priced token buckets every usage source reduces one event to. */
export interface TokenBuckets {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
}

/** The one sanitization rule every session reader applies. Flooring drops torn fractions and keeps
 *  report arithmetic (sums, the undated remainder) exact. */
export function sanitizeTokenCount(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/** The one clock rule the session readers share: a writer stamps 0 when its clock fails, so only a
 *  positive, finite number is a clock. */
export function positiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

export interface ModelUsage extends TokenBuckets {
  events: number;
}

/** One increment a session fold counted, as the fold saw it: a Codex token_count is a whole
 *  request (`id` null); a Claude message's lines share its `id`, so its request is the sum of its
 *  increments. `tsMs` is the line's own clock. */
export interface CountedUsage {
  id: string | null;
  tsMs: number | null;
  model: string;
  buckets: TokenBuckets;
}

/** A fold calls this for every increment it records, so a consumer sees exactly what was counted:
 *  after the fold's own dedup and window, never before. A Claude line that repeats its message's
 *  counts exactly is reported too, with zero buckets, so the message's clock runs to its last line. */
export type OnCounted = (usage: CountedUsage) => void;

/** One `token_usage_events` row: the proxy's record of one request. `tsMs` is the daemon's clock
 *  when it recorded the response's usage. parseUsageRow is the only mint, so nothing downstream
 *  re-checks the counts or the model spelling. */
export interface UsageRequest {
  /** Null when the row's timestamp is missing or not finite. */
  tsMs: number | null;

  /** canonicalModelName's spelling, so a proxy row and a client line for one request agree. */
  model: string;

  /** The product token of the client's User-Agent the daemon stored (`grok-shell` of `grok-shell/1.0.106 (linux; x86_64)`); `""` when the row has none. */
  client: string;

  /** Each count floored by sanitizeTokenCount; a missing or hostile value reads as 0. */
  buckets: TokenBuckets;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** A User-Agent's product token: up to its first `/` or space (the product form of RFC 7231), the
 *  whole value when it has neither; a value that is no string is no client. */
function productToken(userAgent: unknown): string {
  if (typeof userAgent !== "string") return "";
  const end = userAgent.search(/[\s/]/);
  return end === -1 ? userAgent : userAgent.slice(0, end);
}

/** The boundary between untyped SQLite output and the report: no later step re-checks for nulls
 *  or hostile values. A row with no usable `model` cannot be attributed and is dropped.
 *  Exported for tests. */
export function parseUsageRow(raw: unknown): UsageRequest | null {
  if (!isRecord(raw)) return null;
  const model = raw.model;
  if (typeof model !== "string" || model === "") return null;
  return {
    tsMs: numberOrNull(raw.tsMs),
    model: canonicalModelName(model),
    client: productToken(raw.userAgent),
    buckets: {
      input: sanitizeTokenCount(numberOrNull(raw.input)),
      output: sanitizeTokenCount(numberOrNull(raw.output)),
      cacheRead: sanitizeTokenCount(numberOrNull(raw.cacheRead)),
      cacheCreation: sanitizeTokenCount(numberOrNull(raw.cacheCreation)),
    },
  };
}

/** The roll-up and its per-day split, folded from the same rows. */
interface UsageTotals {
  /** Derived from the same rows as `perDay`; kept so callers do not recompute it. */
  byModel: Map<string, ModelUsage>;

  /** Keyed by LOCAL calendar day, YYYY-MM-DD in the user's timezone. */
  perDay: Map<string, Map<string, ModelUsage>>;
}

export interface ReadonlyUsageTotals {
  readonly byModel: ReadonlyMap<string, Readonly<ModelUsage>>;
  readonly perDay: ReadonlyMap<string, ReadonlyMap<string, Readonly<ModelUsage>>>;
}

/** Requests GitHub itself priced: the tokens the transcript logged for them and the bill they
 *  carried, in nano AI credits (`copilot_usage.total_nano_aiu`; 1 credit = $0.01). */
export interface BilledUsage extends ModelUsage {
  nanoAiu: number;
}

/** The mutable shape is for producers, which fold through record(); readers take
 *  ReadonlyUsageReport. */
export interface UsageReport extends UsageTotals {
  /** The subset past the long-context threshold, which pricing.ts tiers; record() books both. */
  longContext: UsageTotals;

  /** Per model, GitHub's own bill: a like-for-like check on the estimate, never part of it. */
  billed: Map<string, BilledUsage>;
}

/** Consumers take this shape so they cannot mutate a report they were handed. */
export interface ReadonlyUsageReport extends ReadonlyUsageTotals {
  readonly longContext: ReadonlyUsageTotals;
  readonly billed: ReadonlyMap<string, Readonly<BilledUsage>>;
}

function usageTotals(): UsageTotals {
  return { byModel: new Map(), perDay: new Map() };
}

export function usageReport(): UsageReport {
  return { ...usageTotals(), longContext: usageTotals(), billed: new Map() };
}

/** The per-event cut of a `--days` window: under a cutoff, an event with no timestamp is out. */
export function inWindow(tsMs: number | null, sinceMs: number | undefined): boolean {
  if (sinceMs === undefined) return true;
  return tsMs !== null && tsMs >= sinceMs;
}

/** The one owner of a new increment's consistency: every source records through here, so the
 *  per-day split cannot drift from the roll-up and the long-context share cannot exceed it.
 *  mergeUsageReports bypasses it, unioning reports that are consistent already. `usage.events` is
 *  the increment's count: a grouped SQL row's COUNT, a session line's 1, a streaming delta's 0. */
export function record(
  report: UsageReport,
  day: string | null,
  model: string,
  usage: Readonly<ModelUsage>,
  opts: { longContext?: boolean } = {},
): void {
  // The byModel fold mutates its entry in place, and `usage` may BE that entry (a caller folding a
  // report's own accumulator back in), which would hand the perDay fold an already-doubled
  // increment.
  const increment = { ...usage };
  addTotals(report, day, model, increment);
  if (opts.longContext === true) {
    addTotals(report.longContext, day, model, increment);
  }
}

function addTotals(
  totals: UsageTotals,
  day: string | null,
  model: string,
  increment: Readonly<ModelUsage>,
): void {
  addUsage(totals.byModel, model, increment);
  if (day !== null) {
    addUsage(dayUsageMap(totals.perDay, day), model, increment);
  }
}

/** A request GitHub billed, with the tokens it logged, beside the roll-up: record() has already
 *  counted the request itself. */
export function recordBilled(
  report: UsageReport,
  model: string,
  usage: Readonly<ModelUsage>,
  nanoAiu: number,
): void {
  const prev = report.billed.get(model) ?? {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheCreation: 0,
    events: 0,
    nanoAiu: 0,
  };
  prev.input += usage.input;
  prev.output += usage.output;
  prev.cacheRead += usage.cacheRead;
  prev.cacheCreation += usage.cacheCreation;
  prev.events += usage.events;
  prev.nanoAiu += nanoAiu;
  report.billed.set(model, prev);
}

/** The one fold both report maps share: add a token bucket here and every source folds it. */
function addUsage(
  target: Map<string, ModelUsage>,
  model: string,
  usage: Readonly<ModelUsage>,
): void {
  const prev = target.get(model) ?? {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheCreation: 0,
    events: 0,
  };
  prev.input += usage.input;
  prev.output += usage.output;
  prev.cacheRead += usage.cacheRead;
  prev.cacheCreation += usage.cacheCreation;
  prev.events += usage.events;
  target.set(model, prev);
}

function dayUsageMap(
  perDay: Map<string, Map<string, ModelUsage>>,
  day: string,
): Map<string, ModelUsage> {
  let dayModels = perDay.get(day);
  if (dayModels === undefined) {
    dayModels = new Map<string, ModelUsage>();
    perDay.set(day, dayModels);
  }
  return dayModels;
}

/** A directory at `path`; absent, a file, or an unreadable look all read false (the sweep only
 *  descends into homes it can list). */
function isDirectoryAt(path: string): boolean {
  try {
    return fs.stat(path).isDirectory();
  } catch {
    return false;
  }
}

/** Only the default dir and valid profile names are swept: a stray hand-made folder is not a daemon
 *  home. Realpath-deduped so a symlinked alias can never double-count a DB. */
export function discoverUsageDbs(home: string = resolveHome()): string[] {
  const paths = usageDbsUnderHome(home);

  const profilesDir = join(home, PROFILES_DIR_NAME);
  let profiles: string[] = [];
  try {
    profiles = fs.readdir(profilesDir);
  } catch (e) {
    // Only a MISSING dir reads as "no profiles", as in usageDbsUnderHome and profileHomeNames
    // (store/paths.ts): this sweep backs a summed cost TOTAL, so a failed scan must not read
    // as empty.
    if (!isEnoentOrNotdir(e)) throw e;
    profiles = [];
  }
  for (const profile of profiles.sort()) {
    if (profile !== DEFAULT_PROFILE_DIR && !isValidProfileName(profile)) continue;
    const profileHome = join(profilesDir, profile);
    if (isDirectoryAt(profileHome)) {
      paths.push(...usageDbsUnderHome(profileHome));
    }
  }

  // A hand-COPIED DB across homes (distinct inodes) still counts twice: accepted.
  const seen = new Set<string>();
  return paths.filter((path) => {
    let canonical = path;
    try {
      canonical = fs.realpath(path);
    } catch {
      // unresolvable path: fall back to the literal spelling
    }
    if (seen.has(canonical)) return false;
    seen.add(canonical);
    return true;
  });
}

/** One read-only connection around `query`, closed when it returns (Symbol.dispose is `close(true)`);
 *  the open and the query throw as SQLite does (a missing file, no database, a missing table). */
function withReadOnlyDb<T>(path: string, query: (db: Database) => T): T {
  using db = new Database(path, { readonly: true });
  return query(db);
}

/** SQLite's write-ahead log beside a database: the rows a live writer has not checkpointed yet. */
export const SQLITE_WAL_SUFFIX = "-wal";

/** A missing sidecar just means there is nothing un-checkpointed to replay. */
const SQLITE_SIDECAR_SUFFIXES = [SQLITE_WAL_SUFFIX, "-shm"] as const;

/** Where SQLite keeps a database's sidecar `suffix`: beside the resolved target on unix, whose VFS
 *  follows a symlink (sqlite.org/howtocorrupt.html), and beside the path as given on Windows, whose VFS does not. */
export function sqliteSidecarPath(path: string, suffix: string): string {
  const base = process.platform === "win32" ? path : fs.realpath(path);
  return `${base}${suffix}`;
}

/** `query` over a temp copy of the database and its sidecars: whatever sidecar the connection
 *  creates lands beside the copy, never beside a database in a directory that is not ours, and a
 *  read-only filesystem reads all the same. The copy is opened read-write, since it is ours and a
 *  read-only open of a copy carrying a -wal without its -shm failed with SQLITE_CANTOPEN on this
 *  repository's macOS CI (2026-12-11; macOS's SQLite keeps the -wal past a close). */
export function withDbCopy<T>(path: string, query: (db: Database) => T): T {
  const dir = fs.scratchDir(join(tmpdir(), "copilot-usage-"));
  try {
    const copy = join(dir, basename(path));
    fs.copyFile(path, copy);
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
      const sidecar = sqliteSidecarPath(path, suffix);
      try {
        fs.copyFile(sidecar, `${copy}${suffix}`);
      } catch (e) {
        // A missing sidecar copies nothing; one that is there but would not copy must not be
        // dropped, or the read would silently omit its rows.
        if (!fs.entryAbsent(sidecar)) throw e;
      }
    }
    using db = new Database(copy);
    return query(db);
  } finally {
    fs.removeScratchDir(dir);
  }
}

/** The daemon only checkpoints on close, so the live open (which consults the -wal) comes first;
 *  SQLite can defer a -shm error to prepare time, so the query is inside the try too. The FIRST
 *  error propagates when both fail: it describes the real database, not the copy. */
function openSqliteReadOnlyWithWalFallback<T>(path: string, query: (db: Database) => T): T {
  try {
    return withReadOnlyDb(path, query);
  } catch (first) {
    try {
      return withDbCopy(path, query);
    } catch {
      throw first;
    }
  }
}

/** Every row in the window, one per request. Oldest minute first and models alphabetical within
 *  it, so the fold order (and with it the order the estimate sums in) is the same whatever order
 *  the daemon or a merge wrote the rows. A DB that will not open is warned and skipped: this feeds
 *  a summed TOTAL, so the rest still count. */
export function readUsageRequests(dbPaths: string[], sinceMs?: number): UsageRequest[] {
  const since = sinceMs ?? null;
  // The raw timestamp, so the LOCAL day key is derived in JS, away from SQLite's cached-libc
  // `localtime`.
  const QUERY = `SELECT created_at_ms                AS tsMs,
                  model,
                  user_agent                   AS userAgent,
                  input_tokens                 AS input,
                  output_tokens                AS output,
                  cache_read_input_tokens      AS cacheRead,
                  cache_creation_input_tokens  AS cacheCreation
           FROM token_usage_events
           WHERE (?1 IS NULL OR created_at_ms >= ?1)
           ORDER BY created_at_ms / 60000, model`;

  const requests: UsageRequest[] = [];
  for (const path of dbPaths) {
    let rows: UsageRequest[];
    try {
      rows = openSqliteReadOnlyWithWalFallback(
        path,
        // An unparseable row drops out here rather than reaching a report as a zero-filled phantom.
        (db) =>
          db
            .prepare(QUERY)
            .all(since)
            .flatMap((raw) => parseUsageRow(raw) ?? []),
      );
    } catch (e) {
      consola.warn(caught(e, (message) => `could not read ${path} (${message}).`));
      continue;
    }
    // One push per row: a spread of a whole DB's rows is a call with that many arguments.
    for (const row of rows) requests.push(row);
  }
  return requests;
}

/** `dayKey` is injectable so the per-day slicing is assertable without pinning the process `TZ`,
 *  which the suite does on unix only (TZ_PINNABLE in test/helpers/testing.ts). */
export function foldUsageRequests(
  requests: Iterable<UsageRequest>,
  dayKey: DayKey = dayKeyIn(),
): UsageReport {
  const report = usageReport();
  for (const request of requests) {
    // The daemon writes created_at_ms on every row, so a null tsMs is not expected; record still
    // totals such a row, just outside the per-day split. The day is the user's local one.
    record(report, request.tsMs === null ? null : dayKey(request.tsMs), request.model, {
      ...request.buckets,
      events: 1,
    });
  }
  return report;
}

export function mergeUsageReports(reports: readonly ReadonlyUsageReport[]): UsageReport {
  const merged = usageReport();
  for (const report of reports) {
    mergeTotals(merged, report);
    mergeTotals(merged.longContext, report.longContext);
  }
  merged.billed = mergeBilled(reports);
  return merged;
}

function mergeTotals(into: UsageTotals, from: ReadonlyUsageTotals): void {
  // Each byModel entry is already a full roll-up, dated rows included, so it folds in day-less
  // and the per-day split unions day-wise below.
  for (const [model, u] of from.byModel) {
    addUsage(into.byModel, model, u);
  }
  for (const [day, dayModels] of from.perDay) {
    // A day with an empty model map still counts as active in the union.
    const target = dayUsageMap(into.perDay, day);
    for (const [model, u] of dayModels) {
      addUsage(target, model, u);
    }
  }
}

/** Summed per model: recordBilled adds a repeated model's requests, never replaces them. */
export function mergeBilled(reports: readonly ReadonlyUsageReport[]): Map<string, BilledUsage> {
  const merged = usageReport();
  for (const report of reports) {
    for (const [model, b] of report.billed) {
      recordBilled(merged, model, b, b.nanoAiu);
    }
  }
  return merged.billed;
}

/** record() folds every dated increment into both maps and sanitizeTokenCount keeps every count an
 *  integer, so the difference is exactly the usage recorded with a null day. A model the days
 *  fully cover is absent, not zero-filled. */
export function undatedUsage(report: ReadonlyUsageTotals): Map<string, ModelUsage> {
  const rest = new Map<string, ModelUsage>();
  for (const [model, u] of report.byModel) {
    rest.set(model, { ...u });
  }
  for (const dayModels of report.perDay.values()) {
    for (const [model, u] of dayModels) {
      const r = must(rest.get(model), "record() puts every perDay model in byModel first");
      r.input -= u.input;
      r.output -= u.output;
      r.cacheRead -= u.cacheRead;
      r.cacheCreation -= u.cacheCreation;
      r.events -= u.events;
    }
  }
  for (const [model, r] of rest) {
    if (
      r.input === 0 &&
      r.output === 0 &&
      r.cacheRead === 0 &&
      r.cacheCreation === 0 &&
      r.events === 0
    ) {
      rest.delete(model);
    }
  }
  return rest;
}
