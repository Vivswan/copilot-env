// Grok's one usage source is the updates log it appends per session: every `turn_completed`
// update carries the turn's counts per model, under the ids Copilot answered with (dated variants
// of the configured id, observed on grok 1.0.106). usage.json beside it is a session-ledger
// snapshot, rewritten whole and able to hold usage no turn reported, so the append-only log with
// its per-turn, per-model counts is read instead. The counts are the ACP wire shape, not the
// headless projection, and a turn is one prompt with every model call its agent loop made.
//   inputTokens     -> the whole prompt, the cache reads AND the cache writes folded in, so the
//                      input bucket is the remainder, as the Codex reader splits it
//   reasoningTokens -> never added on top: totalTokens is inputTokens plus outputTokens
//   modelCalls      -> the requests one turn made, so a turn books that many events and the
//                      long-context tier is cut on the mean whole prompt per call
//   clocks          -> `_meta.agentTimestampMs` is the turn's own and survives a fork's copy; the
//                      envelope's `timestamp_us` (observed on 1.0.106) and `timestamp` (seconds,
//                      every build; 0 when the writer's clock failed) follow in that order
// A prompt id is minted per prompt, and `/fork` copies a session's turns into a new session
// directory with the same prompt id, so the copy is the same turn. Subagent usage is counted
// through the parent prompt that spawned it, as grok folds it, so a child session (tagged
// `subagent*` in its summary.json, or named by a `subagent_spawned` in any parsed log) contributes
// nothing. A child that finishes after its parent's prompt closed, a resumed or woken child, a
// deleted original, and an untagged child whose parent's log fell outside the mtime window are not
// corrected for.
import { readFileSync } from "node:fs";
import path from "node:path";
import { consola } from "consola";
import { defaultGrokHome, grokProfileHome } from "../../harness/grok/paths.ts";
import { isEnoentOrNotdir } from "../../lib/fs/errno.ts";
import { caught } from "../../lib/terminal/message.ts";
import { isRecord, parseJsonRecord } from "../../lib/text/json.ts";
import { byCodeUnit } from "../../lib/text/order.ts";
import { allProfileNames } from "../../store/env_state.ts";
import {
  CONTRIBUTION_VERSION,
  dedupKey,
  type FileRecord,
  type GrokContribution,
  type GrokOccurrence,
  type ParsedFile,
  type ParseTail,
  type ParseWhole,
  type Reconcile,
  type WalkedFile,
} from "../contribution.ts";
import { type DayKey, dayKeyIn } from "../day_key.ts";
import { canonicalModelNames, LONG_CONTEXT_PROMPT_TOKENS } from "../pricing.ts";
import { scanLines } from "../scan.ts";
import {
  inWindow,
  type OnCounted,
  record,
  sanitizeTokenCount,
  type TokenBuckets,
  type UsageReport,
  usageReport,
} from "../usage.ts";
import { existingDistinctDirs, subdirectories, walkedTranscriptUnder } from "./roots.ts";

/** The update kind that carries a turn's counts. */
const TURN_COMPLETED = "turn_completed";

/** The update kind a parent writes for a child session it spawned. */
const SUBAGENT_SPAWNED = "subagent_spawned";

/** The scan's byte filter: counts and child announcements sit only on these kinds, so no other line is decoded. */
const GROK_NEEDLES: readonly string[] = [
  `"sessionUpdate":"${TURN_COMPLETED}"`,
  `"sessionUpdate":"${SUBAGENT_SPAWNED}"`,
];

/** The scanner's rule for a line (scanLines: a needle anywhere in it), so the profiler decodes exactly the lines the reader does. */
export function grokNeedleLine(line: string): boolean {
  return GROK_NEEDLES.some((needle) => line.includes(needle));
}

/** The updates log's place inside a session directory. */
const UPDATES_SEGMENTS = ["updates.jsonl"];

/** Where a grok home keeps its sessions: `<home>/sessions/<url-encoded cwd>/<session id>/`. */
const SESSIONS_DIR = "sessions";

/** The session's index entry, beside the log; its `session_kind` tags a subagent's session. */
const SUMMARY_FILE = "summary.json";

/** The kinds grok's own listing hides: `subagent`, `subagent_resume`, `subagent_fork`. */
const CHILD_SESSION_KIND_PREFIX = "subagent";

/** The sessions directory of every grok home this machine may hold: the default profile's home
 *  (GROK_HOME, else ~/.grok) and each named profile's own, one per profile the store knows. */
export function grokSessionRootCandidates(): string[] {
  const homes = [defaultGrokHome(), ...allProfileNames().map((name) => grokProfileHome(name))];
  return homes.map((home) => path.join(home, SESSIONS_DIR));
}

/** The candidates that exist (existingDistinctDirs), so a symlinked spelling is never walked twice. */
export function discoverGrokSessionRoots(dirs: string[] = grokSessionRootCandidates()): string[] {
  return existingDistinctDirs(dirs);
}

/** `timeZone` exists so the per-day slicing is assertable without pinning the process `TZ`.
 *  `onCounted` sees every turn the fold records, one record per model standing for its calls. */
export async function readGrokSessions(
  roots: string[],
  sinceMs: number | undefined,
  timeZone: string | undefined,
  reconcile: Reconcile,
  onCounted?: OnCounted,
): Promise<UsageReport> {
  // Before any file read: an unknown zone must fail here, not inside the per-file parse catch.
  const dayKey = dayKeyIn(timeZone);
  const walked = walkGrokSessions(roots, sinceMs);
  const { records } = reconcile("grok", walked, parseGrokWhole, parseGrokTail);
  return foldGrok(records, sinceMs, dayKey, onCounted);
}

/** Ascending by path: one updates log per session directory, two levels under a root. */
export function walkGrokSessions(roots: string[], sinceMs: number | undefined): WalkedFile[] {
  const files: WalkedFile[] = [];
  for (const root of roots) {
    for (const cwdDir of subdirectories(root)) {
      for (const sessionDir of subdirectories(cwdDir)) {
        const file = walkedTranscriptUnder(sessionDir, UPDATES_SEGMENTS, sinceMs);
        if (file !== null) files.push(file);
      }
    }
  }
  files.sort((a, b) => byCodeUnit(a.path, b.path));
  return files;
}

/** A fresh contribution from byte 0; a missing, stale, or unmatched index row dispatches here. */
export const parseGrokWhole: ParseWhole<GrokContribution> = (file) => {
  return parseGrokFrom(file, 0, {
    v: CONTRIBUTION_VERSION,
    source: "grok",
    session: dedupKey(path.basename(path.dirname(file.path))),
    spawned: [],
    occurrences: [],
  });
};

/** A copy of `prior`'s lists: the index still holds `prior`. */
export const parseGrokTail: ParseTail<GrokContribution> = (file, fromByte, prior) => {
  return parseGrokFrom(file, fromByte, {
    v: prior.v,
    source: "grok",
    session: prior.session,
    spawned: [...prior.spawned],
    occurrences: [...prior.occurrences],
  });
};

/** Per session, the child rule (its summary read now, never from the index, so a summary written
 *  after the log was indexed still counts); per occurrence, the window, then the turn dedup (a turn
 *  seen twice is a copy, not more calls). */
export function foldGrok(
  records: readonly FileRecord<GrokContribution>[],
  sinceMs: number | undefined,
  dayKey: DayKey,
  onCounted?: OnCounted,
): UsageReport {
  const report = usageReport();
  const spawned = spawnedChildren(records);
  const seen = new Set<string>();
  // Copilot's resolved ids: a dotted claude id is canonical already, a dated OpenAI id stays as
  // logged.
  const canonical = canonicalModelNames();
  for (const { path: log, contribution } of records) {
    if (spawned.has(contribution.session) || isTaggedGrokChild(path.dirname(log))) continue;
    for (const occurrence of contribution.occurrences) {
      const [idHash, tsMs, rawModel, input, output, cacheRead, cacheCreation, calls] = occurrence;
      if (!inWindow(tsMs, sinceMs) || seen.has(idHash)) continue;
      seen.add(idHash);
      const model = canonical(rawModel);
      const buckets: TokenBuckets = { input, output, cacheRead, cacheCreation };
      // The day is the user's local one; a turn with no parseable clock still counts in the totals.
      record(
        report,
        tsMs === null ? null : dayKey(tsMs),
        model,
        { ...buckets, events: calls },
        { longContext: (input + cacheRead + cacheCreation) / calls > LONG_CONTEXT_PROMPT_TOKENS },
      );
      onCounted?.({ id: idHash, tsMs, model, buckets });
    }
  }
  return report;
}

// ---------- internals ----------

/** Every child session a parsed parent announced, so a child with no summary is known too. */
function spawnedChildren(records: readonly FileRecord<GrokContribution>[]): Set<string> {
  const children = new Set<string>();
  for (const { contribution } of records) {
    for (const child of contribution.spawned) children.add(child);
  }
  return children;
}

/** Whether the session at `sessionDir` is a child by its own summary.json (`session_kind` under
 *  CHILD_SESSION_KIND_PREFIX). No summary, or one naming no kind, reads as untagged: the spawn set
 *  still decides. Exported for the profiler, which mirrors the fold's rule. */
export function isTaggedGrokChild(sessionDir: string): boolean {
  const summary = path.join(sessionDir, SUMMARY_FILE);
  let text: string;
  try {
    text = readFileSync(summary, "utf8");
  } catch (e) {
    if (!isEnoentOrNotdir(e)) {
      consola.warn(caught(e, (message) => `could not read ${summary} (${message}).`));
    }
    return false;
  }
  const kind = parseJsonRecord(text)?.session_kind;
  return typeof kind === "string" && kind.startsWith(CHILD_SESSION_KIND_PREFIX);
}

function parseGrokFrom(
  file: WalkedFile,
  fromByte: number,
  contribution: GrokContribution,
): ParsedFile<GrokContribution> {
  const scan = scanLines(file.path, fromByte, GROK_NEEDLES, (hit) => {
    parseGrokLine(hit.line, contribution);
  });
  return { contribution, ...scan };
}

/** One line into `contribution`: a spawn or a turn by its update kind (a needle may sit inside a
 *  tool call's arguments), anything else nothing. Exported for the profiler, which hands it the
 *  lines of those two kinds and reads the contribution back: one parse of a turn. */
export function parseGrokLine(line: string, contribution: GrokContribution): void {
  const parsed = parseJsonRecord(line); // null for a torn or corrupt line
  if (parsed === null || !isRecord(parsed.params) || !isRecord(parsed.params.update)) return;
  const update = parsed.params.update;
  if (update.sessionUpdate === SUBAGENT_SPAWNED && typeof update.child_session_id === "string") {
    contribution.spawned.push(dedupKey(update.child_session_id));
  } else if (update.sessionUpdate === TURN_COMPLETED) {
    parseTurn(update, grokTurnClockMs(parsed), contribution.occurrences);
  }
}

function parseTurn(
  update: Record<string, unknown>,
  tsMs: number | null,
  occurrences: GrokOccurrence[],
): void {
  const promptId = typeof update.prompt_id === "string" ? update.prompt_id : null;
  if (promptId === null || !isRecord(update.usage) || !isRecord(update.usage.modelUsage)) return;
  for (const [model, counts] of Object.entries(update.usage.modelUsage)) {
    if (!isRecord(counts)) continue;
    const cacheRead = sanitizeTokenCount(counts.cachedReadTokens);
    const cacheCreation = sanitizeTokenCount(counts.cacheCreationTokens);
    occurrences.push([
      dedupKey(`${promptId}:${model}`),
      tsMs,
      model,
      Math.max(0, sanitizeTokenCount(counts.inputTokens) - cacheRead - cacheCreation),
      sanitizeTokenCount(counts.outputTokens),
      cacheRead,
      cacheCreation,
      // The fold divides by it, and a completed turn made at least one call.
      Math.max(1, sanitizeTokenCount(counts.modelCalls)),
    ]);
  }
}

/** The turn's own clock first (a fork's copy keeps it), then the envelope's two; null when none is a clock. */
export function grokTurnClockMs(line: Record<string, unknown>): number | null {
  const meta = isRecord(line.params) && isRecord(line.params._meta) ? line.params._meta : {};
  const agentMs = positiveNumber(meta.agentTimestampMs);
  if (agentMs !== null) return Math.floor(agentMs);
  const us = positiveNumber(line.timestamp_us);
  if (us !== null) return Math.floor(us / 1000);
  const seconds = positiveNumber(line.timestamp);
  return seconds === null ? null : seconds * 1000;
}

/** The writer stamps 0 when its clock fails, so only a positive count is a clock. */
function positiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}
