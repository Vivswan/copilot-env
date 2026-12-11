// THE transcript-reading sources `agent cost` folds beside the proxy DBs and Codex's logs: one
// entry per harness (HARNESS_IDS), a reader or null. A harness whose transcripts name no provider
// and fold into one report fills its entry here, nowhere else: cost.ts iterates the filled entries
// for every table, footer line, and JSON key, and the participating ids derive from the table, so
// no site lists a harness by name.
import { HARNESS_IDS, type HarnessId } from "../../harness/harness.ts";
import { GROK_USER_AGENT } from "../../harness/wiring/direct_user_agent.ts";
import type { Reconcile, UsageSource } from "../contribution.ts";
import type { OnCounted, UsageReport } from "../usage.ts";
import { discoverAntigravitySessionRoots, readAntigravitySessions } from "./antigravity.ts";
import { discoverClaudeSessionRoots, readClaudeSessions } from "./claude.ts";
import { discoverGrokSessionRoots, readGrokSessions } from "./grok.ts";
import { discoverOpencodeDbRoots, readOpencodeSessions } from "./opencode.ts";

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

  /** The User-Agent product token of this agent's proxied requests, when its log sums a turn's requests into one record no content pairing can match, so the combined view drops the proxy's rows by identity; null when the log holds a record per request. */
  proxyClient: string | null;

  /** The roots the reader walks; a test injects its own through SessionRootDiscovery instead. */
  discoverRoots(): string[];

  /** One report over `roots`; `onCounted` feeds the proxy overlap pass; `timeZone` cuts the days (a test's pin). */
  read(
    roots: string[],
    sinceMs: number | undefined,
    reconcile: Reconcile,
    onCounted: OnCounted | undefined,
    timeZone?: string,
  ): Promise<UsageReport>;
}

/** Every harness's entry: its reader, or null (Codex keeps its per-provider path in cost.ts). */
const SOURCE_TABLE = {
  claude: {
    label: "Claude",
    sourceLine: "Claude transcripts: Claude's full traffic, Direct included",
    missing: "no Claude transcripts",
    rootNoun: "claude projects root",
    proxyClient: null,
    discoverRoots: () => discoverClaudeSessionRoots(),
    read: (roots, sinceMs, reconcile, onCounted, timeZone) =>
      readClaudeSessions(roots, sinceMs, timeZone, reconcile, onCounted),
  },
  codex: null,
  antigravity: {
    label: "Antigravity",
    sourceLine: "Antigravity transcripts: agy's full traffic, Direct included",
    missing: "no Antigravity transcripts",
    rootNoun: "antigravity brain root",
    proxyClient: null,
    discoverRoots: () => discoverAntigravitySessionRoots(),
    read: (roots, sinceMs, reconcile, onCounted, timeZone) =>
      readAntigravitySessions(roots, sinceMs, timeZone, reconcile, onCounted),
  },
  grok: {
    label: "Grok",
    sourceLine: "Grok session logs: grok's full traffic, Direct included",
    missing: "no Grok session logs",
    rootNoun: "grok sessions root",
    proxyClient: GROK_USER_AGENT,
    discoverRoots: () => discoverGrokSessionRoots(),
    read: (roots, sinceMs, reconcile, onCounted, timeZone) =>
      readGrokSessions(roots, sinceMs, timeZone, reconcile, onCounted),
  },
  opencode: {
    label: "OpenCode",
    sourceLine: "OpenCode sessions: opencode's traffic through copilot-env, Direct included",
    missing: "no OpenCode sessions",
    rootNoun: "opencode database",
    proxyClient: null,
    discoverRoots: () => discoverOpencodeDbRoots(),
    read: (roots, sinceMs, reconcile, onCounted, timeZone) =>
      readOpencodeSessions(roots, sinceMs, timeZone, reconcile, onCounted),
  },
} satisfies Record<HarnessId, TranscriptSource | null>;

/** The harnesses whose entry holds a reader, derived from the table: never a list by name. */
export type TranscriptSourceId = {
  [K in HarnessId]: (typeof SOURCE_TABLE)[K] extends null ? never : K;
}[HarnessId];

/** The transcript sources in HARNESS_IDS order, so tables and JSON keys follow the narration order. */
export const TRANSCRIPT_SOURCE_IDS: readonly TranscriptSourceId[] = HARNESS_IDS.filter(
  (id): id is TranscriptSourceId => SOURCE_TABLE[id] !== null,
);

/** Every reader's source in narration order: codex, then each filled entry (here, not in contribution.ts, which every reader reaches: a value import of the table there would cycle). */
export const USAGE_SOURCES: readonly UsageSource[] = ["codex", ...TRANSCRIPT_SOURCE_IDS];

/** The filled entries by id. */
export const TRANSCRIPT_SOURCES: Record<TranscriptSourceId, TranscriptSource> = Object.fromEntries(
  TRANSCRIPT_SOURCE_IDS.map((id) => [id, SOURCE_TABLE[id]]),
) as Record<TranscriptSourceId, TranscriptSource>;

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
