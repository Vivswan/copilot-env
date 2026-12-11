// OpenCode 2 keeps every session in one SQLite database (`opencode.db`, WAL mode; observed on
// 2.5.1), and every request is one `session_message` row carrying its own counts under
// `data.tokens`: an assistant message, or a compaction (OpenCode's own summarizing request, billed
// to the session's model). The message is the unit, and a child session's count like any other's.
//   data.model.providerID -> the provider that answered; only the managed entry's messages are
//                            Copilot traffic, another provider's are skipped unsaid
//   data.tokens.input     -> the non-cached prompt (OpenCode's `nonCachedInputTokens`), the cache
//                            buckets beside it, never inside
//   data.tokens.output    -> the visible output with `reasoning` split out of it, so the output
//                            bucket is their sum
//   data.time.created     -> the message's own clock, its day; the row's `time_created` stands in
//   data.time.streamed    -> the end of a response's stream (`completed` when absent): what a
//                            proxy row, stamped at the stream's end, is paired against; a
//                            compaction keeps the running row's clock, so its completion write
//                            (the row's `time_updated`) stands in
// A fork copies the parent's settled messages into the new session as new rows (new ids, the same
// seq and data) up to its `fork_boundary`, so the copies are known by their seq and skipped at
// parse; a fork whose boundary row is gone (the parent deleted) keeps its copies as the only
// record. Rows change in place (the counts land at completion) and a live writer's rows sit in the
// -wal until the checkpoint, so the database is read whole on every fold, through a temp copy of
// the file and its sidecars (a read-only open of the original would leave an empty -wal and -shm
// behind in OpenCode's directory), and its index row is keyed by the file and the -wal together
// (walkedDatabase).
import type { Database } from "bun:sqlite";
import { PROVIDER_ID } from "../../harness/opencode/inspect.ts";
import { opencodeDbPath } from "../../harness/opencode/paths.ts";
import { isRecord, parseJsonRecord } from "../../lib/text/json.ts";
import { byCodeUnit } from "../../lib/text/order.ts";
import { allProfileNames } from "../../store/env_state.ts";
import {
  CONTRIBUTION_VERSION,
  dedupKey,
  type FileRecord,
  type OpencodeContribution,
  type OpencodeOccurrence,
  type ParseWhole,
  type Reconcile,
  type WalkedFile,
} from "../contribution.ts";
import { type DayKey, dayKeyIn } from "../day_key.ts";
import { canonicalModelNames, LONG_CONTEXT_PROMPT_TOKENS } from "../pricing.ts";
import {
  inWindow,
  type OnCounted,
  positiveNumber,
  record,
  sanitizeTokenCount,
  type TokenBuckets,
  type UsageReport,
  usageReport,
  withDbCopy,
} from "../usage.ts";
import { existingDistinctFiles, walkedDatabase } from "./roots.ts";

/** The row kind a response is; its stream's end is its own clock. */
const ASSISTANT = "assistant";

/** The row kind a compaction is; its completion is the row's update. */
const COMPACTION = "compaction";

/** The row kinds that carry a request's counts; `user` and `idle` rows carry none. */
const COUNTED_TYPES: readonly unknown[] = [ASSISTANT, COMPACTION];

/** Every counted row in clock order, ties by id, so the fold sums in one order whatever order the writer committed. */
const COUNTED_ROWS_SQL = `SELECT "id", "session_id" AS sessionId, "type", "seq", "time_created" AS timeCreated, "time_updated" AS timeUpdated, "data"
  FROM "session_message"
  WHERE "type" IN (${COUNTED_TYPES.map((type) => `'${type}'`).join(", ")})
  ORDER BY "time_created", "id"`;

/** Every forked session with its boundary (`{"type":"before"|"through","messageID":...}`, JSON text). */
const FORKS_SQL = `SELECT "id", "fork_boundary" AS boundary FROM "session_v2" WHERE "fork_session_id" IS NOT NULL`;

/** The boundary row's own seq, which the fork's copies kept. */
const BOUNDARY_SEQ_SQL = `SELECT "seq" FROM "session_message" WHERE "id" = ?`;

/** The boundary kind whose row itself stays with the parent; `through` copies it too. */
const FORK_BEFORE = "before";

/** The pairing increment that only moves a request's clock. */
const NO_TOKENS: TokenBuckets = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };

/** One read of a database: the counted rows the query returns, and per forked session the last
 *  seq its copies reach. */
interface OpencodeRows {
  messages: unknown[];
  copiedThrough: Map<string, number>;
}

/** The database of every OpenCode home this machine may hold: the default profile's (OPENCODE_DB,
 *  else OpenCode's data dir) and each named profile's own, one per profile the store knows. */
export function opencodeDbCandidates(): string[] {
  return [opencodeDbPath(null), ...allProfileNames().map((name) => opencodeDbPath(name))];
}

/** The candidates that exist as files (existingDistinctFiles), so a symlinked spelling is never read twice. */
export function discoverOpencodeDbRoots(paths: string[] = opencodeDbCandidates()): string[] {
  return existingDistinctFiles(paths);
}

/** `timeZone` exists so the per-day slicing is assertable without pinning the process `TZ`.
 *  `onCounted` sees every row the fold records. */
export async function readOpencodeSessions(
  roots: string[],
  sinceMs: number | undefined,
  timeZone: string | undefined,
  reconcile: Reconcile,
  onCounted?: OnCounted,
): Promise<UsageReport> {
  // Before any file read: an unknown zone must fail here, not inside the per-file parse catch.
  const dayKey = dayKeyIn(timeZone);
  const walked = walkOpencodeDbs(roots, sinceMs);
  // A database has no tail (it walks as not resumable), so the whole parse fills both slots.
  const { records } = reconcile("opencode", walked, parseOpencodeWhole, parseOpencodeWhole);
  return foldOpencode(records, sinceMs, dayKey, onCounted);
}

/** Ascending by path: the one walked file per root is the database itself, with its -wal. */
export function walkOpencodeDbs(roots: string[], sinceMs: number | undefined): WalkedFile[] {
  const files: WalkedFile[] = [];
  for (const root of roots) {
    const file = walkedDatabase(root, sinceMs);
    if (file !== null) files.push(file);
  }
  files.sort((a, b) => byCodeUnit(a.path, b.path));
  return files;
}

/** A fresh contribution from the whole database: the one parse there is (a row may change in place behind any byte), so the reconcile is handed it as the tail parse too. */
export const parseOpencodeWhole: ParseWhole<OpencodeContribution> = (file) => {
  const contribution: OpencodeContribution = {
    v: CONTRIBUTION_VERSION,
    source: "opencode",
    occurrences: [],
  };
  const rows = readOpencodeRows(file.path);
  for (const row of rows.messages) {
    parseOpencodeMessage(row, rows.copiedThrough, contribution.occurrences);
  }
  // Read whole: the resume point is the end, and there is no tail to probe.
  return { contribution, parsedThrough: file.size, tailProbeHex: "", bytesRead: file.size };
};

/** Per occurrence: the window, then the id dedup (the same database under two roots is one
 *  database). The long-context tier is cut on the message's whole prompt: input, cache reads, and
 *  cache writes. The pairing sees the counts at the stream's end and a zero increment at the start,
 *  so the request's span runs from the one to the other. */
export function foldOpencode(
  records: readonly FileRecord<OpencodeContribution>[],
  sinceMs: number | undefined,
  dayKey: DayKey,
  onCounted?: OnCounted,
): UsageReport {
  const report = usageReport();
  const seen = new Set<string>();
  // The picker wrote Copilot's ids into opencode.json, so the rows carry them as Copilot spells them.
  const canonical = canonicalModelNames();
  for (const { contribution } of records) {
    for (const occurrence of contribution.occurrences) {
      const [idHash, tsMs, rawModel, input, output, cacheRead, cacheCreation, endMs] = occurrence;
      if (!inWindow(tsMs, sinceMs) || seen.has(idHash)) continue;
      seen.add(idHash);
      const model = canonical(rawModel);
      const buckets: TokenBuckets = { input, output, cacheRead, cacheCreation };
      // The day is the user's local one; a message with no parseable clock still counts in the totals.
      record(
        report,
        tsMs === null ? null : dayKey(tsMs),
        model,
        { ...buckets, events: 1 },
        { longContext: input + cacheRead + cacheCreation > LONG_CONTEXT_PROMPT_TOKENS },
      );
      onCounted?.({ id: idHash, tsMs: endMs ?? tsMs, model, buckets });
      if (endMs !== null && tsMs !== null && tsMs !== endMs) {
        onCounted?.({ id: idHash, tsMs, model, buckets: NO_TOKENS });
      }
    }
  }
  return report;
}

// ---------- internals ----------

/** The rows of the database at `path`, read from a temp copy of it and its sidecars (withDbCopy).
 *  A database that will not open, is no database, or holds no `session_message` throws, and the
 *  reconcile warns it by path: never read as no sessions while the file is there. */
function readOpencodeRows(path: string): OpencodeRows {
  return withDbCopy(path, (db) => ({
    messages: db.prepare(COUNTED_ROWS_SQL).all(),
    copiedThrough: forkCopiedThrough(db),
  }));
}

/** Per forked session, the last seq the fork copied from its parent: the boundary row's seq, less
 *  one when the boundary is `before`. A fork whose boundary row is gone is left out, so its copies
 *  count. Exported for the profiler, which reads every row itself. */
export function forkCopiedThrough(db: Database): Map<string, number> {
  const copied = new Map<string, number>();
  const boundarySeq = db.prepare(BOUNDARY_SEQ_SQL);
  for (const fork of db.prepare(FORKS_SQL).all()) {
    if (!isRecord(fork) || typeof fork.id !== "string" || typeof fork.boundary !== "string") {
      continue;
    }
    const boundary = parseJsonRecord(fork.boundary);
    if (boundary === null || typeof boundary.messageID !== "string") continue;
    const row = boundarySeq.get(boundary.messageID);
    if (!isRecord(row) || typeof row.seq !== "number") continue;
    copied.set(fork.id, boundary.type === FORK_BEFORE ? row.seq - 1 : row.seq);
  }
  return copied;
}

/** One row into `occurrences`: a request the managed provider answered, with its counts. A fork's
 *  copy (its seq within `copiedThrough` for its session), another provider's row, a torn `data`,
 *  or a row with no `tokens` yet (a response still streaming, a compaction still running)
 *  contributes nothing. Exported for the profiler, which hands it the rows the reader reads. */
export function parseOpencodeMessage(
  row: unknown,
  copiedThrough: ReadonlyMap<string, number>,
  occurrences: OpencodeOccurrence[],
): void {
  if (!isRecord(row) || typeof row.id !== "string" || typeof row.data !== "string") return;
  if (!COUNTED_TYPES.includes(row.type) || isForkCopy(row, copiedThrough)) return;
  const data = parseJsonRecord(row.data);
  if (data === null || !isRecord(data.model) || data.model.providerID !== PROVIDER_ID) return;
  if (!isRecord(data.tokens)) return;

  const tokens = data.tokens;
  const cache = isRecord(tokens.cache) ? tokens.cache : {};
  const time = isRecord(data.time) ? data.time : {};
  occurrences.push([
    dedupKey(row.id),
    positiveNumber(time.created) ?? positiveNumber(row.timeCreated),
    typeof data.model.id === "string" ? data.model.id : "unknown",
    sanitizeTokenCount(tokens.input),
    sanitizeTokenCount(tokens.output) + sanitizeTokenCount(tokens.reasoning),
    sanitizeTokenCount(cache.read),
    sanitizeTokenCount(cache.write),
    endClockMs(row, time),
  ]);
}

/** When the request ended, for the pairing: a response's stream end (`completed` when absent), a
 *  compaction's completion write (its `time` holds the running row's start alone). */
function endClockMs(row: Record<string, unknown>, time: Record<string, unknown>): number | null {
  if (row.type === COMPACTION) return positiveNumber(row.timeUpdated);
  return positiveNumber(time.streamed) ?? positiveNumber(time.completed);
}

/** Whether `row` is one of its session's copied rows: a forked session, and a seq the copy reached. */
function isForkCopy(
  row: Record<string, unknown>,
  copiedThrough: ReadonlyMap<string, number>,
): boolean {
  if (typeof row.sessionId !== "string" || typeof row.seq !== "number") return false;
  const last = copiedThrough.get(row.sessionId);
  return last !== undefined && row.seq <= last;
}
