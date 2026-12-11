// Fixture lines spelled exactly the way the Codex, Claude, Antigravity, and Grok CLIs write them,
// OpenCode's database the way it writes it, and the proxy's DB the way the daemon writes it.

import { constants, Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PROVIDER_ID } from "../../../src/harness/opencode/inspect.ts";
import { RUN_DIR_NAME, SQLITE_DB_FILENAME } from "../../../src/store/paths.ts";
import type { UsageSource } from "../../../src/usage/contribution.ts";
import type { SessionRootDiscovery } from "../../../src/usage/cost.ts";
import { USAGE_SOURCES } from "../../../src/usage/transcripts/sources.ts";

// ---------- Codex ----------

/** A Codex TokenUsage object: input INCLUDES cached; output includes reasoning. */
export function codexUsage(input: number, cached: number, output: number): Record<string, number> {
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
    reasoning_output_tokens: 0,
    total_tokens: input + output,
  };
}

export function rolloutLine(timestamp: string, type: string, payload: unknown): string {
  return JSON.stringify({ timestamp, type, payload });
}

export function sessionMeta(
  timestamp: string,
  id: string,
  opts: { provider?: string; forkedFrom?: string } = {},
): string {
  return rolloutLine(timestamp, "session_meta", {
    id,
    session_id: id,
    timestamp,
    cwd: "/tmp",
    ...(opts.provider === undefined ? {} : { model_provider: opts.provider }),
    ...(opts.forkedFrom === undefined ? {} : { forked_from_id: opts.forkedFrom }),
  });
}

export function turnContext(timestamp: string, model: string): string {
  return rolloutLine(timestamp, "turn_context", { turn_id: "t", model, cwd: "/tmp" });
}

export function tokenCount(
  timestamp: string,
  total: Record<string, number>,
  last: Record<string, number>,
): string {
  return rolloutLine(timestamp, "event_msg", {
    type: "token_count",
    info: { total_token_usage: total, last_token_usage: last, model_context_window: 1000 },
    rate_limits: null,
  });
}

export function writeRollout(dir: string, localDate: string, id: string, lines: string[]): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-${localDate}T01-00-00-${id}.jsonl`);
  writeFileSync(path, `${lines.join("\n")}\n`);
  return path;
}

// ---------- Claude ----------

/** One assistant transcript line; Claude's input_tokens EXCLUDES the cache buckets. `message`
 *  adds further message fields (`copilot_usage`, GitHub's own bill). */
export function assistantLine(
  timestamp: string,
  model: string,
  id: string | undefined,
  usage: Record<string, unknown>,
  message: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    type: "assistant",
    timestamp,
    uuid: "u",
    sessionId: "s",
    message: { ...(id === undefined ? {} : { id }), model, role: "assistant", usage, ...message },
  });
}

export function claudeUsage(
  input: number,
  output: number,
  cacheRead = 0,
  cacheCreation = 0,
): Record<string, unknown> {
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheCreation,
  };
}

export function writeTranscript(dir: string, name: string, lines: string[]): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, `${lines.join("\n")}\n`);
  return path;
}

// ---------- Antigravity ----------

/** One planner-response step of agy's transcript.jsonl; input EXCLUDES the cache reads. `step`
 *  undefined leaves the step index out (a shape agy does not write). */
export function plannerLine(
  createdAt: string,
  model: string,
  step: number | undefined,
  usage: Record<string, unknown>,
): string {
  return JSON.stringify({
    ...(step === undefined ? {} : { step_index: step }),
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: createdAt,
    model,
    ...usage,
    content: "ok",
  });
}

export function antigravityUsage(
  input: number,
  output: number,
  cacheRead = 0,
): Record<string, unknown> {
  return { input_tokens: input, cache_read_tokens: cacheRead, output_tokens: output };
}

/** The conversation's transcript where agy writes it, under `brain/<conversation>`. */
export function writeBrainTranscript(brain: string, conversation: string, lines: string[]): string {
  return writeTranscript(
    join(brain, conversation, ".system_generated", "logs"),
    "transcript.jsonl",
    lines,
  );
}

// ---------- Grok ----------

/** One model's share of a turn, as grok spells a `modelUsage` entry and the turn's own totals:
 *  `inputTokens` INCLUDES the cache reads and the cache writes, so the line carries their sum. */
export function grokUsage(
  input: number,
  output: number,
  cacheRead = 0,
  cacheCreation = 0,
  calls = 1,
): Record<string, number> {
  return {
    inputTokens: input + cacheRead + cacheCreation,
    outputTokens: output,
    totalTokens: input + cacheRead + cacheCreation + output,
    cachedReadTokens: cacheRead,
    cacheCreationTokens: cacheCreation,
    reasoningTokens: 0,
    modelCalls: calls,
  };
}

/** The clocks grok writes on one line, each taken from `at` unless set here; null leaves one out.
 *  `agent` is `_meta.agentTimestampMs`, the turn's own, which a fork's copy keeps; `us` is the
 *  envelope's `timestamp_us` (grok 1.0.106); `seconds` is the envelope's `timestamp`, which every
 *  build writes, 0 when its clock failed. */
export interface GrokClocks {
  agent?: string | null;
  us?: string | null;
  seconds?: string | 0;
}

interface GrokLineOptions {
  method?: string;
  clocks?: GrokClocks;
}

function stampMs(at: string, override: string | undefined): number {
  return Date.parse(override ?? at);
}

/** One line of grok's updates.jsonl: the envelope around `update` with its clocks. */
export function grokUpdateLine(
  at: string,
  sessionId: string,
  update: Record<string, unknown>,
  options: GrokLineOptions = {},
): string {
  const clocks = options.clocks ?? {};
  const meta: Record<string, unknown> = { eventId: `${sessionId}-1` };
  if (clocks.agent !== null) meta.agentTimestampMs = stampMs(at, clocks.agent);
  const envelope: Record<string, unknown> = {
    timestamp: clocks.seconds === 0 ? 0 : Math.floor(stampMs(at, clocks.seconds) / 1000),
  };
  if (clocks.us !== null) envelope.timestamp_us = stampMs(at, clocks.us) * 1000;
  return JSON.stringify({
    ...envelope,
    method: options.method ?? "session/update",
    params: { sessionId, update, _meta: meta },
  });
}

/** The turn_completed update closing one prompt: each model's share under `modelUsage`, their sum
 *  as the turn's own counts. `promptId` undefined leaves the prompt id out (a shape grok does not
 *  write). */
export function turnCompletedLine(
  at: string,
  sessionId: string,
  promptId: string | undefined,
  shares: Record<string, Record<string, number>>,
  clocks: GrokClocks = {},
): string {
  const totals: Record<string, number> = {};
  for (const share of Object.values(shares)) {
    for (const [key, value] of Object.entries(share)) totals[key] = (totals[key] ?? 0) + value;
  }
  return grokUpdateLine(
    at,
    sessionId,
    {
      sessionUpdate: "turn_completed",
      ...(promptId === undefined ? {} : { prompt_id: promptId }),
      stop_reason: "end_turn",
      usage: { ...totals, modelUsage: shares },
      elapsed_ms: 1000,
    },
    { method: "_x.ai/session/update", clocks },
  );
}

/** The session's updates log where grok writes it: `<root>/<url-encoded cwd>/<session id>`. */
export function writeGrokUpdates(
  root: string,
  cwd: string,
  sessionId: string,
  lines: string[],
): string {
  return writeTranscript(join(root, encodeURIComponent(cwd), sessionId), "updates.jsonl", lines);
}

/** The update a parent writes when it spawns a child session; `parentPromptId` undefined leaves
 *  the prompt pin out, as a child spawned outside a prompt is written. */
export function subagentSpawnedLine(
  at: string,
  parentSessionId: string,
  childSessionId: string,
  parentPromptId: string | undefined,
): string {
  return grokUpdateLine(
    at,
    parentSessionId,
    {
      sessionUpdate: "subagent_spawned",
      subagent_id: childSessionId,
      parent_session_id: parentSessionId,
      ...(parentPromptId === undefined ? {} : { parent_prompt_id: parentPromptId }),
      child_session_id: childSessionId,
      subagent_type: "general-purpose",
      description: "task",
    },
    { method: "_x.ai/session/update" },
  );
}

/** The session's summary.json beside its log; `kind` is its `session_kind`. */
export function writeGrokSummary(
  root: string,
  cwd: string,
  sessionId: string,
  kind: string,
): string {
  const dir = join(root, encodeURIComponent(cwd), sessionId);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "summary.json");
  writeFileSync(
    path,
    JSON.stringify({ info: { id: sessionId, cwd }, session_kind: kind, current_model_id: "x" }),
  );
  return path;
}

// ---------- OpenCode ----------

/** An assistant message's `data.tokens` as OpenCode 2.5.1 stores it: `input` EXCLUDES the cache
 *  buckets and `output` EXCLUDES the reasoning count, each beside it. */
export function opencodeUsage(
  input: number,
  output: number,
  cacheRead = 0,
  cacheWrite = 0,
  reasoning = 0,
): Record<string, unknown> {
  return { input, output, reasoning, cache: { read: cacheRead, write: cacheWrite } };
}

/** One `session_message` row; `data` is the JSON OpenCode stores, or a string written as is (a torn
 *  row); `timeUpdated` is the row's last write (a compaction's completion), `timeCreated` unless set. */
export interface OpencodeMessage {
  id: string;
  sessionId: string;
  type: "user" | "assistant" | "idle" | "compaction";
  seq: number;
  timeCreated: number;
  timeUpdated?: number;
  data: Record<string, unknown> | string;
}

/** A `session_v2` row as the reader reads it: when the session was created (its first row's clock
 *  unless set), its parent, and for a fork the session it copied and its own clock, which the
 *  copied rows precede. */
export type OpencodeSession =
  | { id: string; timeCreated?: number; parentId?: string; fork?: undefined }
  | { id: string; timeCreated: number; parentId?: string; fork: { of: string } };

interface AssistantMessageOptions {
  /** The provider that answered; the managed entry's id unless set. */
  provider?: string;

  /** False leaves `data.time` out, so the row's `time_created` is the one clock. */
  ownClock?: boolean;

  /** How long the response streamed: `time.streamed` and `time.completed` sit this far after `created`. */
  durationMs?: number;
}

/** The fixture's message id for the row at `seq` of `session`: distinct per session, as a fork's copy is. */
export function opencodeMessageId(session: string, seq: number): string {
  return `msg_${session}_${seq}`;
}

/** The assistant row at `seq` of `session`, at `at`, with `tokens`, its data spelled as OpenCode
 *  2.5.1 writes it; null `tokens` is the row while the response still streams: created, no
 *  completion, no finish, no cost, no counts yet. */
export function assistantMessage(
  session: string,
  seq: number,
  at: string,
  model: string,
  tokens: Record<string, unknown> | null,
  opts: AssistantMessageOptions = {},
): OpencodeMessage {
  const createdMs = Date.parse(at);
  const endMs = createdMs + (opts.durationMs ?? 0);
  const clock =
    tokens === null
      ? { created: createdMs }
      : { created: createdMs, streamed: endMs, completed: endMs };
  return {
    id: opencodeMessageId(session, seq),
    sessionId: session,
    type: "assistant",
    seq,
    timeCreated: createdMs,
    data: {
      ...(opts.ownClock === false ? {} : { time: clock }),
      agent: "build",
      model: { id: model, providerID: opts.provider ?? PROVIDER_ID, variant: "default" },
      content: [],
      ...(tokens === null ? {} : { finish: "stop", cost: 0, tokens }),
    },
  };
}

/** The user row at `seq` of `session`: the prompt text, no counts. */
export function userMessage(session: string, seq: number, at: string): OpencodeMessage {
  const createdMs = Date.parse(at);
  return {
    id: opencodeMessageId(session, seq),
    sessionId: session,
    type: "user",
    seq,
    timeCreated: createdMs,
    data: { time: { created: createdMs }, text: "hi", files: [] },
  };
}

/** The compaction row at `seq` of `session`: OpenCode's own summarizing request, billed to `model`
 *  with `tokens` (null while it still runs: no model, no counts yet), as 2.5.1 writes it; its
 *  completion write lands `durationMs` after its start (the row's `time_updated`). */
export function compactionMessage(
  session: string,
  seq: number,
  at: string,
  model: string,
  tokens: Record<string, unknown> | null,
  opts: { durationMs?: number } = {},
): OpencodeMessage {
  const createdMs = Date.parse(at);
  const settled =
    tokens === null
      ? { status: "running" }
      : { status: "completed", model: { id: model, providerID: PROVIDER_ID }, cost: 0, tokens };
  return {
    id: opencodeMessageId(session, seq),
    sessionId: session,
    type: "compaction",
    seq,
    timeCreated: createdMs,
    timeUpdated: createdMs + (opts.durationMs ?? 0),
    data: { time: { created: createdMs }, reason: "auto", summary: "", ...settled },
  };
}

/** The DDL subset the reader reads of OpenCode 2.5.1's tables: `session_message` whole but for its indexes, and of `session_v2` the parent, fork, and creation columns. */
const OPENCODE_DDL = [
  `CREATE TABLE "session_v2" (
    "id" TEXT PRIMARY KEY,
    "parent_id" TEXT,
    "fork_session_id" TEXT,
    "time_created" INTEGER NOT NULL
  )`,
  `CREATE TABLE "session_message" (
    "id" TEXT PRIMARY KEY,
    "session_id" TEXT NOT NULL REFERENCES "session_v2"("id"),
    "type" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "time_created" INTEGER NOT NULL,
    "time_updated" INTEGER NOT NULL,
    "data" TEXT NOT NULL,
    UNIQUE ("session_id", "seq")
  )`,
];

/** OpenCode's database at `path` in WAL mode, as OpenCode runs it: a plain session row for every
 *  session `messages` name, `sessions` overriding one with its parent or fork, then the rows. Closed
 *  through Bun's documented sequence (persistent WAL off, a truncating checkpoint), so no sidecar
 *  stays behind on any build: the tree holds the database alone. */
export function writeOpencodeDb(
  path: string,
  messages: OpencodeMessage[],
  sessions: OpencodeSession[] = [],
): string {
  mkdirSync(dirname(path), { recursive: true });
  using db = new Database(path);
  db.run("PRAGMA journal_mode = WAL");
  for (const ddl of OPENCODE_DDL) db.run(ddl);
  const bySession = new Map(sessions.map((session) => [session.id, session]));
  const firstRowMs = new Map<string, number>();
  for (const message of messages) {
    if (!bySession.has(message.sessionId))
      bySession.set(message.sessionId, { id: message.sessionId });
    const first = firstRowMs.get(message.sessionId);
    if (first === undefined || message.timeCreated < first) {
      firstRowMs.set(message.sessionId, message.timeCreated);
    }
  }
  const insertSession = db.prepare('INSERT INTO "session_v2" VALUES (?, ?, ?, ?)');
  // One transaction: a commit per row is a disk sync per row, minutes for a golden tree on Windows.
  db.transaction(() => {
    for (const session of bySession.values()) {
      const createdMs = session.timeCreated ?? firstRowMs.get(session.id) ?? 0;
      insertSession.run(session.id, session.parentId ?? null, session.fork?.of ?? null, createdMs);
    }
    for (const message of messages) insertOpencodeMessage(db, message);
  })();
  db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0);
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  return path;
}

/** `message` into an open database, as a live writer appends a turn. */
export function insertOpencodeMessage(db: Database, message: OpencodeMessage): void {
  const data = typeof message.data === "string" ? message.data : JSON.stringify(message.data);
  db.run('INSERT INTO "session_message" VALUES (?, ?, ?, ?, ?, ?, ?)', [
    message.id,
    message.sessionId,
    message.type,
    message.seq,
    message.timeCreated,
    message.timeUpdated ?? message.timeCreated,
    data,
  ]);
}

/** The rows the reader reads, as one JSON text in `(session_id, seq)` order: a database's identity
 *  for a digest, since its bytes vary by SQLite build (macOS links the system one). Opened
 *  read-write: the file is a fixture of ours, and a read-only connection cannot rebuild the -shm a
 *  persistent -wal needs. */
export function dumpOpencodeDb(path: string): string {
  using db = new Database(path);
  const sessions = db
    .prepare(
      'SELECT "id", "parent_id", "fork_session_id", "time_created" FROM "session_v2" ORDER BY "id"',
    )
    .all();
  const messages = db
    .prepare(
      'SELECT "id", "session_id", "type", "seq", "time_created", "time_updated", "data" FROM "session_message" ORDER BY "session_id", "seq"',
    )
    .all();
  return JSON.stringify({ sessions, messages });
}

// ---------- Proxy ----------

/** One `token_usage_events` row as the daemon writes it: `at` is the moment it recorded the
 *  response's usage, the counts are already split into the four buckets, and `userAgent` is the
 *  client's User-Agent as the daemon keeps it (its first 64 chars; absent, the daemon's empty default). */
export interface ProxyRow {
  at: string;
  model: string;
  input: number;
  output: number;
  cacheRead?: number;
  cacheCreation?: number;
  userAgent?: string;
}

/** The daemon's DB at `<home>/.run/<host>/copilot-api.sqlite`, the columns `agent cost` reads. */
export function writeProxyDb(home: string, host: string, rows: ProxyRow[]): string {
  const dir = join(home, RUN_DIR_NAME, host);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, SQLITE_DB_FILENAME);
  const db = new Database(path);
  try {
    db.run(`CREATE TABLE token_usage_events (
      model TEXT NOT NULL,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cache_read_input_tokens INTEGER,
      cache_creation_input_tokens INTEGER,
      created_at_ms INTEGER,
      created_at_utc TEXT,
      user_agent TEXT NOT NULL DEFAULT ''
    )`);
    const insert = db.prepare("INSERT INTO token_usage_events VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    for (const row of rows) {
      insert.run(
        row.model,
        row.input,
        row.output,
        row.cacheRead ?? 0,
        row.cacheCreation ?? 0,
        Date.parse(row.at),
        row.at,
        row.userAgent ?? "",
      );
    }
  } finally {
    db.close(true);
  }
  return path;
}

/** Every source's discovery, answering the roots a test wrote and none for the rest, so a run
 *  sweeps no real home and a source the test did not name is empty, whatever the registry holds. */
export function sessionRootsOf(
  roots: Partial<Record<UsageSource, string[]>>,
): SessionRootDiscovery {
  const out = {} as SessionRootDiscovery;
  for (const id of USAGE_SOURCES) out[id] = () => roots[id] ?? [];
  return out;
}
