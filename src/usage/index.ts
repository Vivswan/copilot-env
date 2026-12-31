// A pre-index, never a cache of results: rows hold a file's identity, resume point, and
// contribution (contribution.ts), and the report is folded fresh from them every run. An index that
// fails to open or read degrades to whole parses, never to a missing or "unreadable" session.
//
// No session text and no raw ids on disk: a contribution holds only numbers, model names, and dedup
// keys (contribution.ts), the tail probe is stored hashed (the last bytes of a session line are
// session text, and the equality check needs only a hash), and secure_delete plus a truncating
// checkpoint keep deleted rows out of free pages and old WAL frames. The open and each run's one
// write transaction take the advisory lock; without it a run keeps its results and saves nothing.
// A table-layout change bumps CONTRIBUTION_VERSION with it, so the rows are rebuilt at once instead
// of row by row.

import { Database } from "bun:sqlite";
import { closeSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { errMessage } from "../lib/errors/error.ts";
import * as fs from "../lib/fs/facade.ts";
import { BOUNDED_LOCK_POLICY, type LockPolicy, withFileLockSync } from "../lib/fs/file_lock.ts";
import { createStderrLogger } from "../lib/terminal/logger.ts";
import { caught } from "../lib/terminal/message.ts";
import { isRecord } from "../lib/text/json.ts";
import { usageIndexDir } from "../store/paths.ts";
import {
  CONTRIBUTION_VERSION,
  type ContributionOf,
  dedupKey,
  emptyIndexStats,
  type FileRecord,
  type IndexStats,
  type ParsedFile,
  type ParseTail,
  type ParseWhole,
  type Reconcile,
  type ReconcileResult,
  TAIL_PROBE_BYTES,
  type UsageSource,
  type WalkedFile,
} from "./contribution.ts";

// `cost --json` owns stdout and its consumers parse the whole of it.
const logger = createStderrLogger();

/** Under usageIndexDir(); the SQLite sidecars take DB_FILE_SUFFIXES. */
export const USAGE_INDEX_DB_NAME = "index.sqlite";

/** Beside the database; the open and each run's write transaction take it. */
export const USAGE_INDEX_LOCK_NAME = "index.lock";

/** The one stamp: rows under another stamp, or under none, are deleted and the stamp rewritten. */
const DEFAULT_PARSER_FINGERPRINT = `contribution-v${CONTRIBUTION_VERSION}`;

/** Covers only a writer from a release without the advisory lock; our own serialize on it. */
const BUSY_TIMEOUT_MS = 2_000;

/** The database and its SQLite sidecars, removed together when the file must be recreated. */
const DB_FILE_SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;

/** The `meta` key the stamp sits under; rows in `files` without it are unstamped and dropped. */
const META_PARSER_FINGERPRINT = "parser_fingerprint";

/** A garbage file no connection can hold. */
const SQLITE_NOTADB = "SQLITE_NOTADB";

/** Our statements against a sound database with another build's tables: a rebuild, not an error. */
const LAYOUT_MISMATCH_RE = /^(no such column: |table "?\w+"? has no column named )/;

// Quoted names are the on-disk contract; `tail_probe` is dedupKey(tailProbeHex), never the bytes.
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS "meta" (
  "key" TEXT PRIMARY KEY,
  "value" TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS "files" (
  "path" TEXT PRIMARY KEY,
  "source" TEXT NOT NULL,
  "size" INTEGER NOT NULL,
  "mtime_ms" REAL NOT NULL,
  "parsed_through" INTEGER NOT NULL,
  "tail_probe" TEXT NOT NULL,
  "record" TEXT NOT NULL
);
`;

interface OpenUsageIndexOptions {
  /** Defaults to usageIndexDir(); tests point it at a temp root. */
  dir?: string;

  /** A database stamped differently is rebuilt. */
  fingerprint?: string;

  /** True drops every row first: each log parses whole this run and its fresh row is saved. */
  rebuild?: boolean;

  /** Defaults to BOUNDED_LOCK_POLICY; a lock not taken in time means the run saves nothing. */
  lockPolicy?: LockPolicy;
}

/** The rows are this program's own, written by its typed parsers: a record is trusted once it
 *  parses as JSON and carries the current contribution version. Anything else reads as "no row" (a
 *  whole parse), never as a bad session. */
function parseStoredContribution<S extends UsageSource>(text: string): ContributionOf<S> | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  return isRecord(doc) && doc.v === CONTRIBUTION_VERSION
    ? (doc as unknown as ContributionOf<S>)
    : null;
}

/** The identity columns of a stored row, as the reuse and resume decisions read them. */
interface KnownFile {
  /** As walked when the row was written; the same size and mtime now means reuse. */
  size: number;

  /** As walked when the row was written; a change at the same size means a whole parse. */
  mtimeMs: number;

  /** Where a tail parse resumes once the probe before it matches. */
  parsedThrough: number;

  /** dedupKey of the parse's tailProbeHex. */
  tailProbeKey: string;
}

/** A short read is a mismatch; the bytes read count either way. */
function tailProbeMatches(
  path: string,
  parsedThrough: number,
  tailProbeKey: string,
  stats: IndexStats,
): boolean {
  const probeBytes = Math.min(TAIL_PROBE_BYTES, parsedThrough);
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(probeBytes);
    const read =
      probeBytes === 0 ? 0 : readSync(fd, buffer, 0, probeBytes, parsedThrough - probeBytes);
    stats.bytesRead += read;
    return read === probeBytes && dedupKey(buffer.toString("hex")) === tailProbeKey;
  } finally {
    closeSync(fd);
  }
}

/** Only an `unwalked` delete counts toward the `filesDeleted` stat; a failed parse also deletes the
 *  row, uncounted. */
type PendingWrite =
  | {
      kind: "upsert";
      source: UsageSource;
      path: string;
      size: number;
      mtimeMs: number;
      parsedThrough: number;
      tailProbeKey: string;
      record: string;
    }
  | { kind: "delete"; path: string; unwalked: boolean };

/** One instance belongs to one run: open, reconcile per source, close. Only `openUsageIndex` mints
 *  one, so every instance has been stamped, configured, and locked the same way. */
export interface UsageIndex {
  readonly reconcile: Reconcile;

  /** Checkpoints the WAL (best effort) before closing; the close finalizes every statement, so
   *  the file is released when it returns. */
  close(): void;
}

/** One query for the not-walked deletion set and the reuse/resume decisions alike. */
function knownFilesOf(db: Database, source: UsageSource): Map<string, KnownFile> {
  const rows = db
    .prepare(
      `SELECT "path", "size", "mtime_ms" AS mtimeMs, "parsed_through" AS parsedThrough,
              "tail_probe" AS tailProbeKey
         FROM "files" WHERE "source" = ?`,
    )
    .all(source) as unknown as (KnownFile & { path: string })[];
  return new Map(rows.map(({ path, ...known }) => [path, known]));
}

/** The index's reads during one reconcile. A read the index itself fails (not the session file)
 *  turns the rest of the run index-less: every remaining candidate parses whole and nothing is
 *  saved. Warned once, not once per file. */
interface IndexReads<S extends UsageSource> {
  /** The rows of `source` by path; empty once a read has failed. */
  readonly knownFiles: Map<string, KnownFile>;

  /** The stored contribution at `path`; null when none, unparseable, or the index has failed. */
  stored(path: string): ContributionOf<S> | null;

  /** True once a read of the index itself failed. */
  failed(): boolean;
}

function indexReads<S extends UsageSource>(db: Database, source: S): IndexReads<S> {
  let failure: string | null = null;
  const read = <T>(fn: () => T, fallback: T): T => {
    if (failure !== null) return fallback;
    try {
      return fn();
    } catch (e) {
      failure = errMessage(e);
      logger.warn(
        caught(e, (message) => `usage index unreadable, parsing every file (${message}).`),
      );
      return fallback;
    }
  };
  const knownFiles = read(() => knownFilesOf(db, source), new Map<string, KnownFile>());
  // Prepared once: a per-file prepare cost as much as the read itself.
  const recordStatement = read(
    () => db.prepare(`SELECT "record" FROM "files" WHERE "path" = ? AND "source" = ?`),
    null,
  );
  return {
    knownFiles,
    stored(path) {
      if (recordStatement === null) return null;
      return read(() => {
        const row = recordStatement.get(path, source) as { record: string } | null;
        return row === null ? null : parseStoredContribution<S>(row.record);
      }, null);
    },
    failed: () => failure !== null,
  };
}

/** The stored contribution of a file the index holds whole: same size and mtime, readable row. */
function unchangedContribution<S extends UsageSource>(
  file: WalkedFile,
  known: KnownFile | undefined,
  reads: IndexReads<S>,
): ContributionOf<S> | null {
  if (known === undefined || known.size !== file.size || known.mtimeMs !== file.mtimeMs) {
    return null;
  }
  return reads.stored(file.path);
}

/** A parse from the stored resume point, when the file only grew, is resumable, its tail still
 *  matches, and its record is readable; null sends the file to a whole parse. */
function tailParse<S extends UsageSource>(
  file: WalkedFile,
  known: KnownFile | undefined,
  reads: IndexReads<S>,
  parseTail: ParseTail<ContributionOf<S>>,
  stats: IndexStats,
): ParsedFile<ContributionOf<S>> | null {
  if (known === undefined || !(file.size > known.size) || !file.resumable) {
    return null;
  }
  if (!tailProbeMatches(file.path, known.parsedThrough, known.tailProbeKey, stats)) {
    return null;
  }
  const prior = reads.stored(file.path);
  if (prior === null) {
    return null;
  }
  const parsed = parseTail(file, known.parsedThrough, prior);
  stats.filesParsedTail++;
  return parsed;
}

/** One reconcile's working set: its parsers and index reads, and the records and writes it
 *  gathers. */
interface ReconcileRun<S extends UsageSource> {
  source: S;
  reads: IndexReads<S>;
  parseWhole: ParseWhole<ContributionOf<S>>;
  parseTail: ParseTail<ContributionOf<S>>;
  stats: IndexStats;
  records: FileRecord<ContributionOf<S>>[];
  writes: PendingWrite[];
}

/** One candidate: reused from its stored record when unchanged, parsed from the resume point when
 *  it only grew, else parsed whole; a parse that throws drops its row. */
function reconcileFile<S extends UsageSource>(run: ReconcileRun<S>, file: WalkedFile): void {
  const { reads, stats } = run;
  // Once the index has failed the snapshot is not consulted either, so no probe read happens on
  // its behalf.
  const known = reads.failed() ? undefined : reads.knownFiles.get(file.path);
  try {
    const unchanged = unchangedContribution(file, known, reads);
    if (unchanged !== null) {
      stats.filesReused++;
      run.records.push({ path: file.path, contribution: unchanged });
      return;
    }
    let parsed = tailParse(file, known, reads, run.parseTail, stats);
    if (parsed === null) {
      parsed = run.parseWhole(file);
      stats.filesParsedWhole++;
    }
    stats.bytesRead += parsed.bytesRead;
    run.records.push({ path: file.path, contribution: parsed.contribution });
    run.writes.push({
      kind: "upsert",
      source: run.source,
      path: file.path,
      size: file.size,
      mtimeMs: file.mtimeMs,
      parsedThrough: parsed.parsedThrough,
      tailProbeKey: dedupKey(parsed.tailProbeHex),
      record: JSON.stringify(parsed.contribution),
    });
  } catch (e) {
    stats.filesFailed++;
    logger.warn(caught(e, (message) => `could not read ${file.path} (${message}).`));
    run.writes.push({ kind: "delete", path: file.path, unwalked: false });
  }
}

class SqliteUsageIndex implements UsageIndex {
  /** Opened and configured by openUsageIndex alone; closed once, at the run's end. */
  readonly #db: Database;

  /** Taken around each reconcile's one write transaction. */
  readonly #lockPath: string;

  /** How long a held lock is waited on; past that the run keeps its results and saves nothing. */
  readonly #lockPolicy: LockPolicy;

  constructor(db: Database, lockPath: string, lockPolicy: LockPolicy) {
    this.#db = db;
    this.#lockPath = lockPath;
    this.#lockPolicy = lockPolicy;
  }

  /** Null = the lock could not be taken and nothing was written. */
  #commit(writes: readonly PendingWrite[]): number | null {
    if (writes.length === 0) return 0;
    return withFileLockSync(this.#lockPath, this.#lockPolicy, (outcome) => {
      if (!outcome.held) return null;
      return this.#write(writes);
    });
  }

  #write(writes: readonly PendingWrite[]): number {
    const upsert = this.#db.prepare(
      `INSERT OR REPLACE INTO "files"
           ("path", "source", "size", "mtime_ms", "parsed_through", "tail_probe", "record")
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const remove = this.#db.prepare(`DELETE FROM "files" WHERE "path" = ?`);
    const transaction = this.#db.transaction((): number => {
      let removed = 0;
      for (const write of writes) {
        if (write.kind === "delete") {
          const changes = remove.run(write.path).changes;
          if (write.unwalked) removed += changes;
          continue;
        }
        upsert.run(
          write.path,
          write.source,
          write.size,
          write.mtimeMs,
          write.parsedThrough,
          write.tailProbeKey,
          write.record,
        );
      }
      return removed;
    });
    return transaction.immediate();
  }

  /** A commit that fails or finds the lock taken is a notice: the run keeps its results. */
  #save(writes: readonly PendingWrite[], stats: IndexStats): void {
    try {
      const removed = this.#commit(writes);
      if (removed === null) {
        logger.info("usage index lock unavailable; this run's results were not saved.");
      } else {
        stats.filesDeleted = removed;
      }
    } catch (e) {
      logger.warn(caught(e, (message) => `could not update the usage index (${message}).`));
    }
  }

  /** `bytesRead`: successful parses and probe reads only, for the warm-run and append oracles. */
  readonly reconcile: Reconcile = <S extends UsageSource>(
    source: S,
    walked: readonly WalkedFile[],
    parseWhole: ParseWhole<ContributionOf<S>>,
    parseTail: ParseTail<ContributionOf<S>>,
  ): ReconcileResult<ContributionOf<S>> => {
    const run: ReconcileRun<S> = {
      source,
      reads: indexReads(this.#db, source),
      parseWhole,
      parseTail,
      stats: emptyIndexStats(),
      records: [],
      writes: [],
    };
    run.stats.filesSeen = walked.length;

    const walkedPaths = new Set(walked.map((file) => file.path));
    for (const path of run.reads.knownFiles.keys()) {
      if (!walkedPaths.has(path)) run.writes.push({ kind: "delete", path, unwalked: true });
    }
    for (const file of walked) {
      if (file.candidate) reconcileFile(run, file);
    }

    if (!run.reads.failed()) this.#save(run.writes, run.stats);
    return { records: run.records, stats: run.stats };
  };

  close(): void {
    try {
      this.#db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // a failed checkpoint leaves frames for the next open to replay; not an error
    }
    this.#db.close(true);
  }
}

/** The open failures answered by removing the file and creating it afresh: a garbage file, or a
 *  database with another table layout. Anything else (a corrupt database, say) is left as it is. */
function isRebuildable(e: unknown): boolean {
  const message = errMessage(e);
  return (e as { code?: unknown }).code === SQLITE_NOTADB || LAYOUT_MISMATCH_RE.test(message);
}

/** Why the rows go, as the info line names it. */
function rebuildDetail(stamp: { value: string } | null, rebuild: boolean): string {
  if (rebuild) return "requested";
  if (stamp === null) return "unstamped rows";
  return `${META_PARSER_FINGERPRINT} ${stamp.value}`;
}

/** Configures and stamps a fresh connection, or closes it and throws. Rows under another stamp,
 *  under none, or when a rebuild is asked for, go with their table (a stamp change may carry a
 *  layout change) and the stamp is rewritten in the same connection, so the file itself never has
 *  to go. */
function stamped(db: Database, fingerprint: string, rebuild: boolean): Database {
  try {
    db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.run("PRAGMA journal_mode = WAL");
    db.run("PRAGMA secure_delete = ON");
    db.run(SCHEMA_SQL);
    const stamp = db
      .prepare(`SELECT "value" FROM "meta" WHERE "key" = ?`)
      .get(META_PARSER_FINGERPRINT) as { value: string } | null;
    if (stamp?.value === fingerprint && !rebuild) return db;
    const hasRows = db.prepare(`SELECT 1 FROM "files" LIMIT 1`).get() !== null;
    if (stamp !== null || hasRows) {
      logger.info(`rebuilding the usage index (${rebuildDetail(stamp, rebuild)}).`);
    }
    // A fresh database recreates an empty table, silently.
    db.run(`DROP TABLE "files"`);
    db.run(SCHEMA_SQL);
    db.prepare(`INSERT OR REPLACE INTO "meta" ("key", "value") VALUES (?, ?)`).run(
      META_PARSER_FINGERPRINT,
      fingerprint,
    );
    return db;
  } catch (e) {
    try {
      db.close(true);
    } catch {
      // the open failure is the one to report
    }
    throw e;
  }
}

function removeDbFiles(dbPath: string): void {
  for (const suffix of DB_FILE_SUFFIXES) fs.rm(`${dbPath}${suffix}`, { force: true });
}

/** Null means "run index-less": the reader falls back to `parseEveryCandidate`. */
export function openUsageIndex(opts: OpenUsageIndexOptions = {}): UsageIndex | null {
  const dir = opts.dir ?? usageIndexDir();
  const fingerprint = opts.fingerprint ?? DEFAULT_PARSER_FINGERPRINT;
  const rebuild = opts.rebuild === true;
  const lockPolicy = opts.lockPolicy ?? BOUNDED_LOCK_POLICY;
  try {
    fs.mkdir(dir, { mode: 0o700 });
    // mkdir's mode only applies on creation; a pre-existing wider dir must still end up 0700, since
    // the index names every session file, its models and timestamps.
    if (process.platform !== "win32") fs.chmod(dir, 0o700);
  } catch (e) {
    logger.warn(
      caught(e, (message) => `could not create the usage index directory ${dir} (${message}).`),
    );
    return null;
  }
  const dbPath = join(dir, USAGE_INDEX_DB_NAME);
  const lockPath = join(dir, USAGE_INDEX_LOCK_NAME);
  return withFileLockSync(lockPath, lockPolicy, (outcome) => {
    if (!outcome.held) {
      logger.info("usage index lock unavailable; running without it.");
      return null;
    }
    let db: Database;
    try {
      db = new Database(dbPath);
    } catch (e) {
      logger.warn(
        caught(e, (message) => `could not open the usage index (${message}); running without it.`),
      );
      return null;
    }
    try {
      return new SqliteUsageIndex(stamped(db, fingerprint, rebuild), lockPath, lockPolicy);
    } catch (e) {
      if (!isRebuildable(e)) {
        logger.warn(
          caught(e, (message) => `usage index unavailable (${message}); running without it.`),
        );
        return null;
      }
      logger.info(caught(e, (message) => `rebuilding the usage index (${message}).`));
    }
    try {
      removeDbFiles(dbPath);
    } catch (e) {
      logger.warn(caught(e, (message) => `could not remove the stale usage index (${message}).`));
      return null;
    }
    try {
      // A file just created holds no rows, so there is nothing left to drop on request.
      return new SqliteUsageIndex(
        stamped(new Database(dbPath), fingerprint, false),
        lockPath,
        lockPolicy,
      );
    } catch (e) {
      logger.warn(caught(e, (message) => `could not create the usage index (${message}).`));
      return null;
    }
  });
}
