// Antigravity (agy) keeps one conversation per directory under its brain, and the transcript it
// writes there is the only usage source for agy: its requests go through the proxy, so the daemon's
// rows hold them too, and the combined view pairs the two (proxy_overlap.ts).
//   <brain>/<conversation>/.system_generated/logs/transcript.jsonl       -> read
//   <brain>/<conversation>/.system_generated/logs/transcript_full.jsonl  -> the same steps; never read
//   <brain>/<conversation>/.system_generated/logs/chunks/                -> the writer's pieces; never read
//
// Every model response is one `PLANNER_RESPONSE` step with its own counts (input excludes the cache
// reads, as the proxy's rows split them), so a step counts once, keyed by its conversation and
// step index. The file names carry no date, so `--days` skips a file by its mtime, which an append
// refreshes.

import { type Dirent, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { consola } from "consola";
import { antigravityBrainDirs } from "../antigravity/paths.ts";
import { isDir, isEnoentOrNotdir } from "../utils/fs.ts";
import { parseJsonRecord } from "../utils/json.ts";
import { caught } from "../utils/message.ts";
import { byCodeUnit } from "../utils/order.ts";
import { type DayKey, dayKeyIn, MILLISECONDS_PER_DAY } from "../utils/time.ts";
import {
  type AntigravityContribution,
  type AntigravityOccurrence,
  CONTRIBUTION_VERSION,
  dedupKey,
  type FileRecord,
  type ParsedFile,
  type ParseTail,
  type ParseWhole,
  type Reconcile,
  type WalkedFile,
} from "./contribution.ts";
import { canonicalModelNames, LONG_CONTEXT_PROMPT_TOKENS } from "./pricing.ts";
import { scanLines } from "./scan.ts";
import {
  inWindow,
  type OnCounted,
  record,
  sanitizeTokenCount,
  type TokenBuckets,
  type UsageReport,
  usageReport,
} from "./usage.ts";

/** The step type that carries a model response's counts. */
const PLANNER_RESPONSE = "PLANNER_RESPONSE";

/** The scan's byte filter: counts sit only on planner-response steps, so no other line is decoded. */
const ANTIGRAVITY_NEEDLES: readonly string[] = [`"type":"${PLANNER_RESPONSE}"`];

/** The transcript's place inside a conversation directory. */
const TRANSCRIPT_SEGMENTS = [".system_generated", "logs", "transcript.jsonl"];

/** A day of slack on the mtime cutoff, for clock skew. */
const MTIME_CUTOFF_SLACK_MS = MILLISECONDS_PER_DAY;

/** The brains that exist, realpath-distinct, so a symlinked spelling is never walked twice. */
export function discoverAntigravitySessionRoots(dirs: string[] = antigravityBrainDirs()): string[] {
  const byRealpath = new Map<string, string>();
  for (const dir of dirs) {
    let real: string;
    try {
      real = realpathSync(dir);
    } catch {
      continue; // directory does not exist
    }
    if (isDir(real) && !byRealpath.has(real)) {
      byRealpath.set(real, dir);
    }
  }
  return [...byRealpath.values()];
}

/** `timeZone` exists so the per-day slicing is assertable without pinning the process `TZ`.
 *  `onCounted` sees every increment the fold records. */
export async function readAntigravitySessions(
  roots: string[],
  sinceMs: number | undefined,
  timeZone: string | undefined,
  reconcile: Reconcile,
  onCounted?: OnCounted,
): Promise<UsageReport> {
  // Before any file read: an unknown zone must fail here, not inside the per-file parse catch.
  const dayKey = dayKeyIn(timeZone);
  const walked = walkAntigravitySessions(roots, sinceMs);
  const { records } = reconcile("antigravity", walked, parseAntigravityWhole, parseAntigravityTail);
  return foldAntigravity(records, sinceMs, dayKey, onCounted);
}

/** Ascending by path: one transcript per conversation directory, at its fixed place. */
export function walkAntigravitySessions(
  roots: string[],
  sinceMs: number | undefined,
): WalkedFile[] {
  const files: WalkedFile[] = [];
  for (const root of roots) {
    collectTranscripts(root, sinceMs, files);
  }
  files.sort((a, b) => byCodeUnit(a.path, b.path));
  return files;
}

/** A fresh contribution from byte 0; a missing, stale, or unmatched index row dispatches here. */
export const parseAntigravityWhole: ParseWhole<AntigravityContribution> = (file) => {
  return parseAntigravityFrom(file, 0, { v: CONTRIBUTION_VERSION, occurrences: [] });
};

/** A copy of `prior`'s occurrences: the index still holds `prior`. */
export const parseAntigravityTail: ParseTail<AntigravityContribution> = (file, fromByte, prior) => {
  return parseAntigravityFrom(file, fromByte, { v: prior.v, occurrences: [...prior.occurrences] });
};

/** Per occurrence: the window, then the step dedup (a step seen twice is a copy, not a request). */
function foldAntigravity(
  records: readonly FileRecord<AntigravityContribution>[],
  sinceMs: number | undefined,
  dayKey: DayKey,
  onCounted?: OnCounted,
): UsageReport {
  const report = usageReport();
  const seen = new Set<string>();
  // The gateway logs the proxy's dotted ids; agy's own modes log Google's, both canonical as is.
  const canonical = canonicalModelNames();
  for (const { contribution } of records) {
    for (const [idHash, tsMs, rawModel, input, output, cacheRead] of contribution.occurrences) {
      if (!inWindow(tsMs, sinceMs) || seen.has(idHash)) continue;
      seen.add(idHash);
      const model = canonical(rawModel);
      const buckets: TokenBuckets = { input, output, cacheRead, cacheCreation: 0 };
      // The day is the user's local one; a step with no parseable clock still counts in the totals.
      // The prompt is the input plus the cache reads, as the Codex reader books it.
      record(
        report,
        tsMs === null ? null : dayKey(tsMs),
        model,
        { ...buckets, events: 1 },
        { longContext: input + cacheRead > LONG_CONTEXT_PROMPT_TOKENS },
      );
      onCounted?.({ id: idHash, tsMs, model, buckets });
    }
  }
  return report;
}

// ---------- internals ----------

/** Each entry of a brain is a conversation; its transcript is read where agy writes it, so the
 *  full transcript and the chunk pieces beside it are never candidates. */
function collectTranscripts(root: string, sinceMs: number | undefined, out: WalkedFile[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (e) {
    consola.warn(caught(e, (message) => `could not list ${root} (${message}).`));
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = path.join(root, entry.name, ...TRANSCRIPT_SEGMENTS);
    let size: number;
    let mtimeMs: number;
    try {
      ({ size, mtimeMs } = statSync(full));
    } catch (e) {
      // A conversation with no transcript yet is not an error; anything else is reported.
      if (!isEnoentOrNotdir(e)) {
        consola.warn(caught(e, (message) => `could not read ${full} (${message}).`));
      }
      continue;
    }
    const candidate = sinceMs === undefined || !(mtimeMs + MTIME_CUTOFF_SLACK_MS < sinceMs);
    out.push({ path: full, size, mtimeMs, candidate, resumable: true });
  }
}

function parseAntigravityFrom(
  file: WalkedFile,
  fromByte: number,
  contribution: AntigravityContribution,
): ParsedFile<AntigravityContribution> {
  // The conversation is the directory above `.system_generated/logs`; its id is hashed with the
  // step, never stored.
  const conversation = path.basename(path.resolve(file.path, "..", "..", ".."));
  const scan = scanLines(file.path, fromByte, ANTIGRAVITY_NEEDLES, (hit) => {
    parseAntigravityLine(hit.line, conversation, contribution.occurrences);
  });
  return { contribution, ...scan };
}

/** A needle may sit inside another step's content, so the type check stays. */
function parseAntigravityLine(
  line: string,
  conversation: string,
  occurrences: AntigravityOccurrence[],
): void {
  const parsed = parseJsonRecord(line); // null for a torn or corrupt line
  if (parsed === null || parsed.type !== PLANNER_RESPONSE) return;
  const step = typeof parsed.step_index === "number" ? parsed.step_index : null;
  if (step === null) return;
  const tsMs = typeof parsed.created_at === "string" ? Date.parse(parsed.created_at) : Number.NaN;
  occurrences.push([
    dedupKey(`${conversation}:${step}`),
    Number.isFinite(tsMs) ? tsMs : null,
    typeof parsed.model === "string" ? parsed.model : "unknown",
    sanitizeTokenCount(parsed.input_tokens),
    sanitizeTokenCount(parsed.output_tokens),
    sanitizeTokenCount(parsed.cache_read_tokens),
  ]);
}
