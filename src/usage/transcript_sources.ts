// THE list of transcript-reading sources `agent cost` folds beside the proxy DBs and Codex's logs.
// A harness whose transcripts name no provider and fold into one report is added here and in
// HARNESS_IDS (src/agents/harness.ts), nowhere else: cost.ts iterates this record for every
// table, footer line, and JSON key, and the record is keyed by TranscriptSourceId, so a missing
// or extra entry is a compile error.
import { HARNESS_IDS, type HarnessId } from "../agents/harness.ts";
import { discoverClaudeSessionRoots, readClaudeSessions } from "./claude_sessions.ts";
import type { Reconcile } from "./contribution.ts";
import type { OnCounted, UsageReport } from "./usage.ts";

/** Codex is the one source that reports per `model_provider`, so it keeps its own path in cost.ts. */
export type TranscriptSourceId = Exclude<HarnessId, "codex">;

/** The cost report's words and reads for one transcript source; its id (the record key) is the
 *  lowercase word in "Per-day breakdown (<id>)" and the stem of the `<id>Sessions` JSON key. */
export interface TranscriptSource {
  /** The capitalized agent name in table titles ("Claude sessions by model"). */
  label: string;

  /** The footer's line for this source, under "proxy DBs" and "Codex session logs". */
  sourceLine: string;

  /** The evidence line of "no usage to report yet." */
  missing: string;

  /** The combined view's root noun, singular; an "s" pluralizes it. */
  rootNoun: string;

  /** The roots the reader walks; a test injects its own through SessionRootDiscovery instead. */
  discoverRoots(): string[];

  /** One report over `roots`, as the reader's module exposes it; `onCounted` feeds the proxy
   *  overlap pass. */
  read(
    roots: string[],
    sinceMs: number | undefined,
    reconcile: Reconcile,
    onCounted: OnCounted | undefined,
  ): Promise<UsageReport>;
}

/** One entry per transcript source; the key is the harness id. */
export const TRANSCRIPT_SOURCES: Record<TranscriptSourceId, TranscriptSource> = {
  claude: {
    label: "Claude",
    sourceLine: "Claude transcripts: Claude's full traffic, Direct included",
    missing: "no Claude transcripts",
    rootNoun: "claude projects root",
    discoverRoots: () => discoverClaudeSessionRoots(),
    read: (roots, sinceMs, reconcile, onCounted) =>
      readClaudeSessions(roots, sinceMs, undefined, reconcile, onCounted),
  },
};

/** The transcript sources in HARNESS_IDS order, so their tables and JSON keys follow the
 *  narration order the harnesses declare. */
export const TRANSCRIPT_SOURCE_IDS: readonly TranscriptSourceId[] = HARNESS_IDS.filter(
  (id): id is TranscriptSourceId => id in TRANSCRIPT_SOURCES,
);

/** The JSON key one source's block sits under in `agent cost --json`; the id is the contract. */
export function sessionsKey(id: TranscriptSourceId): string {
  return `${id}Sessions`;
}

/** One value per transcript source, keyed by id, built in TRANSCRIPT_SOURCE_IDS order. */
export function perTranscriptSource<T>(
  make: (id: TranscriptSourceId, source: TranscriptSource) => T,
): Record<TranscriptSourceId, T> {
  const out = {} as Record<TranscriptSourceId, T>;
  for (const id of TRANSCRIPT_SOURCE_IDS) {
    out[id] = make(id, TRANSCRIPT_SOURCES[id]);
  }
  return out;
}
