// The two sources' transcript trees: the roster, JSONL reading, and which files a session owns.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseJsonRecord } from "../../../src/lib/text/json.ts";

export const SUMMARY_SOURCES = ["claude", "codex"] as const;
export type Source = (typeof SUMMARY_SOURCES)[number];

export const ROLLOUT_FILE_RE =
  /^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

export function walkJsonl(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkJsonl(full, out);
    else if (entry.name.endsWith(".jsonl")) out.push(full);
  }
}

/** The parsed records of a JSONL file (torn lines skipped). */
function readRecords(file: string): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const record = parseJsonRecord(line);
    if (record !== null) records.push(record);
  }
  return records;
}

/** The session's own transcript(s) by each source's exact basename: `<id>.jsonl` (Claude) or
 *  `rollout-<stamp>-<id>.jsonl` (Codex). A nested subagent file under `<id>/` is neither. */
export function filesFor(files: string[], id: string, source: Source): string[] {
  return files.filter((file) => {
    const base = file.split(/[\\/]/).at(-1) ?? "";
    if (source === "claude") return base === `${id}.jsonl`;
    const rollout = ROLLOUT_FILE_RE.exec(base);
    return rollout?.[2]?.toLowerCase() === id.toLowerCase();
  });
}

/** The records of each transcript file under a corpus directory, keyed by path. */
export type RecordsByFile = Map<string, Record<string, unknown>[]>;

/** Every record of session `id`'s own transcript(s) for `source`, in file order. */
export function sessionRecords(
  recordsByFile: RecordsByFile,
  id: string,
  source: Source,
): Record<string, unknown>[] {
  const files = filesFor([...recordsByFile.keys()], id, source);
  return files.flatMap((file) => recordsByFile.get(file) ?? []);
}

export function recordsUnder(dir: string): RecordsByFile {
  const files: string[] = [];
  walkJsonl(dir, files);
  return new Map(files.map((file) => [file, readRecords(file)]));
}
