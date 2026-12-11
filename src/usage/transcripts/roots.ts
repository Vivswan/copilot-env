// What every transcript reader shares of its walk: which of its candidate roots exist, each once
// (farm homes symlink Codex's sessions back into the shared ~/.codex, and agy's two brains may be
// one directory, so the key is the realpath and the spelling kept is the first seen), the
// directories one level down, and the walked record of one file under the mtime window: a
// transcript at its fixed place under a session directory or at a path the reader found, or a
// SQLite database with its write-ahead log.
import { type Dirent, readdirSync, type Stats, statSync } from "node:fs";
import path from "node:path";
import { consola } from "consola";
import { isEnoentOrNotdir } from "../../lib/fs/errno.ts";
import * as fs from "../../lib/fs/facade.ts";
import { caught } from "../../lib/terminal/message.ts";
import { MILLISECONDS_PER_DAY } from "../../lib/time/time.ts";
import type { WalkedFile } from "../contribution.ts";
import { SQLITE_WAL_SUFFIX, sqliteSidecarPath } from "../usage.ts";

/** A day of slack on the mtime cutoff, for clock skew. */
const MTIME_CUTOFF_SLACK_MS = MILLISECONDS_PER_DAY;

/** The candidates `wanted` accepts, distinct by the OS's own spelling (fs.realpath: a link, a
 *  junction, an 8.3 short name all resolve), in first-seen order. Absence (ENOENT, ENOTDIR) is silent; any other refusal is warned and the candidate skipped, never read as absence,
 *  so an unreadable root cannot print as "no transcripts" over usage that exists. */
function existingDistinct(
  candidates: readonly string[],
  wanted: (stat: Stats) => boolean,
): string[] {
  const byRealpath = new Map<string, string>();
  for (const candidate of candidates) {
    let real: string;
    try {
      real = fs.realpath(candidate);
      if (!wanted(statSync(real))) continue;
    } catch (e) {
      if (!isEnoentOrNotdir(e)) {
        consola.warn(caught(e, (message) => `could not read ${candidate} (${message}).`));
      }
      continue;
    }
    if (!byRealpath.has(real)) byRealpath.set(real, candidate);
  }
  return [...byRealpath.values()];
}

/** The candidates that are directories (existingDistinct): a session tree's root. */
export function existingDistinctDirs(candidates: readonly string[]): string[] {
  return existingDistinct(candidates, (stat) => stat.isDirectory());
}

/** The candidates that are regular files (existingDistinct): a database is its own root. */
export function existingDistinctFiles(candidates: readonly string[]): string[] {
  return existingDistinct(candidates, (stat) => stat.isFile());
}

/** The directories directly under `dir`; one that cannot be listed is warned and skipped. */
export function subdirectories(dir: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    consola.warn(caught(e, (message) => `could not list ${dir} (${message}).`));
    return [];
  }
  return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name));
}

/** Whether a file last written at `mtimeMs` may hold an event in the window: one older than the
 *  slack before `sinceMs` cannot, and a write refreshes it, so a resumed session is never dropped. */
function withinMtimeWindow(mtimeMs: number, sinceMs: number | undefined): boolean {
  return sinceMs === undefined || !(mtimeMs + MTIME_CUTOFF_SLACK_MS < sinceMs);
}

/** The walked record of the transcript at `path` from its `stat`: a candidate by withinMtimeWindow,
 *  and always resumable, since every transcript writer appends. */
export function walkedTranscript(
  path: string,
  stat: Pick<Stats, "size" | "mtimeMs">,
  sinceMs: number | undefined,
): WalkedFile {
  const { size, mtimeMs } = stat;
  return { path, size, mtimeMs, candidate: withinMtimeWindow(mtimeMs, sinceMs), resumable: true };
}

/** `statSync` with absence (ENOENT, ENOTDIR) as null; any other refusal is warned and read as none. */
function statOrNull(target: string): Stats | null {
  try {
    return statSync(target);
  } catch (e) {
    if (!isEnoentOrNotdir(e)) {
      consola.warn(caught(e, (message) => `could not read ${target} (${message}).`));
    }
    return null;
  }
}

/** The walked record of the transcript at `segments` under `dir`, read where its writer puts it so
 *  the files beside it are never candidates; null when there is none yet. */
export function walkedTranscriptUnder(
  dir: string,
  segments: readonly string[],
  sinceMs: number | undefined,
): WalkedFile | null {
  const full = path.join(dir, ...segments);
  const stat = statOrNull(full);
  if (stat === null) return null;
  return walkedTranscript(full, stat, sinceMs);
}

/** The walked record of the SQLite database at `dbPath`, its identity the file and its `-wal`
 *  sidecar together (where SQLite keeps it: sqliteSidecarPath): a live writer's rows sit in the
 *  sidecar until the checkpoint, while the main file's size and mtime stand still. Never resumable,
 *  since rows change in place: any change is a whole read. Null when there is no database yet. */
export function walkedDatabase(dbPath: string, sinceMs: number | undefined): WalkedFile | null {
  const main = statOrNull(dbPath);
  if (main === null) return null;
  const wal = statOrNull(sqliteSidecarPath(dbPath, SQLITE_WAL_SUFFIX));
  const size = main.size + (wal?.size ?? 0);
  const mtimeMs = Math.max(main.mtimeMs, wal?.mtimeMs ?? 0);
  return {
    path: dbPath,
    size,
    mtimeMs,
    candidate: withinMtimeWindow(mtimeMs, sinceMs),
    resumable: false,
  };
}
