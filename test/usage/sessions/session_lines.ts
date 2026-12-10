// Fixture lines spelled exactly the way the Codex, Claude, Antigravity, and Grok CLIs write them,
// and the proxy's DB the way the daemon writes it.

import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
