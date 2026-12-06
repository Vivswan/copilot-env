// What every transcript reader shares of its walk: which of its candidate root directories exist,
// each once (farm homes symlink Codex's sessions back into the shared ~/.codex, and agy's two
// brains may be one directory, so the key is the realpath and the spelling kept is the first
// seen), and the walked record of one transcript file under the mtime window.
import { realpathSync, type Stats, statSync } from "node:fs";
import { consola } from "consola";
import { isEnoentOrNotdir } from "../../lib/fs/errno.ts";
import { caught } from "../../lib/terminal/message.ts";
import { MILLISECONDS_PER_DAY } from "../../lib/time/time.ts";
import type { WalkedFile } from "../contribution.ts";

/** A day of slack on the mtime cutoff, for clock skew. */
const MTIME_CUTOFF_SLACK_MS = MILLISECONDS_PER_DAY;

/** The candidates that are directories, realpath-distinct, in first-seen order. Absence (ENOENT,
 *  ENOTDIR) is silent; any other refusal is warned and the candidate skipped, never read as absence,
 *  so an unreadable root cannot print as "no transcripts" over usage that exists. */
export function existingDistinctDirs(candidates: readonly string[]): string[] {
  const byRealpath = new Map<string, string>();
  for (const dir of candidates) {
    let real: string;
    try {
      real = realpathSync(dir);
      if (!statSync(real).isDirectory()) continue;
    } catch (e) {
      if (!isEnoentOrNotdir(e)) {
        consola.warn(caught(e, (message) => `could not read ${dir} (${message}).`));
      }
      continue;
    }
    if (!byRealpath.has(real)) byRealpath.set(real, dir);
  }
  return [...byRealpath.values()];
}

/** The walked record of the transcript at `path` from its `stat`: a candidate unless its mtime sits
 *  more than the slack before `sinceMs` (an append refreshes it, so a resumed session is never
 *  dropped), and always resumable, since every transcript writer appends. */
export function walkedTranscript(
  path: string,
  stat: Pick<Stats, "size" | "mtimeMs">,
  sinceMs: number | undefined,
): WalkedFile {
  const { size, mtimeMs } = stat;
  const candidate = sinceMs === undefined || !(mtimeMs + MTIME_CUTOFF_SLACK_MS < sinceMs);
  return { path, size, mtimeMs, candidate, resumable: true };
}
