// One catalog per source, so the reader tests and the index equivalence tests can never drift
// apart.
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { localDayKey } from "../../../src/usage/day_key.ts";
import { SQLITE_WAL_SUFFIX, type UsageReport, undatedUsage } from "../../../src/usage/usage.ts";
import { expect } from "../../helpers/testing.ts";
import {
  antigravityUsage,
  assistantLine,
  assistantMessage,
  claudeUsage,
  codexUsage,
  compactionMessage,
  type GrokClocks,
  grokUpdateLine,
  grokUsage,
  opencodeMessageId,
  opencodeUsage,
  plannerLine,
  rolloutLine,
  sessionMeta,
  subagentSpawnedLine,
  tokenCount,
  turnCompletedLine,
  turnContext,
  userMessage,
  writeBrainTranscript,
  writeGrokSummary,
  writeGrokUpdates,
  writeOpencodeDb,
  writeRollout,
  writeTranscript,
} from "./session_lines.ts";

/** `files`: the session files written, for tests that change one between two reads. */
interface ReaderInput {
  roots: string[];
  sinceMs?: number;
  timeZone?: string;
  files?: string[];
}

export interface ReaderScenario<T> {
  name: string;
  build(dir: string): ReaderInput;
  check(report: T): void;
}

export type CodexReport = Map<string, UsageReport>;

export function scenarioNamed<T>(
  catalog: readonly ReaderScenario<T>[],
  name: string,
): ReaderScenario<T> {
  const found = catalog.find((s) => s.name === name);
  if (found === undefined) throw new Error(`no scenario named ${JSON.stringify(name)}`);
  return found;
}

function ageFile(path: string, iso: string): void {
  const sec = Date.parse(iso) / 1000;
  utimesSync(path, sec, sec);
}

const JUNE_2 = Date.parse("2026-06-02T00:00:00Z");

const NO_CACHE_CREATION = { cacheCreation: 0 };

// ---------- Codex ----------

function gptRow(report: CodexReport) {
  return report.get("copilot-env")?.byModel.get("gpt-5.6");
}

export const CODEX_SCENARIOS: readonly ReaderScenario<CodexReport>[] = [
  {
    name: "attributes turns to the model in effect and splits cached input",
    build(dir) {
      const root = join(dir, "sessions");
      writeRollout(root, "2026-06-01", "aaa", [
        sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
        turnContext("2026-06-01T10:00:01.000Z", "gpt-5.6"),
        // input 100 includes 40 cached -> input 60 / cacheRead 40.
        tokenCount("2026-06-01T10:00:05.000Z", codexUsage(100, 40, 20), codexUsage(100, 40, 20)),
        // A model switch a full day later: distinct local days in any runner zone (a fall-back
        // transition could stretch a day to 25h; June has none).
        turnContext("2026-06-02T10:00:01.000Z", "gpt-5.6-mini"),
        tokenCount("2026-06-02T10:00:05.000Z", codexUsage(300, 40, 50), codexUsage(200, 0, 30)),
      ]);
      return { roots: [root] };
    },
    check(byProvider) {
      const report = byProvider.get("copilot-env");
      expect([...byProvider.keys()]).toEqual(["copilot-env"]);
      expect(report?.byModel.get("gpt-5.6")).toEqual({
        input: 60,
        output: 20,
        cacheRead: 40,
        ...NO_CACHE_CREATION,
        events: 1,
      });
      expect(report?.byModel.get("gpt-5.6-mini")).toEqual({
        input: 200,
        output: 30,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 1,
      });
      // Days come from the per-line timestamps (local calendar days), not the
      // file's date path.
      expect([...(report?.perDay.keys() ?? [])].sort()).toEqual([
        localDayKey(Date.parse("2026-06-01T10:00:05.000Z")),
        localDayKey(Date.parse("2026-06-02T10:00:05.000Z")),
      ]);
      expect(report?.perDay.size).toBe(2);
    },
  },
  // The zone is NAMED rather than pinned through process.env.TZ, so this runs on
  // Windows too (a runtime TZ is honored on unix only). Asserting the SAME
  // event in two zones keeps the teeth on every runner: a reader that ignored the
  // zone, or sliced by UTC, would have to return one key for both, and these differ.
  ...[
    { zone: "America/New_York", day: "2026-06-01" },
    { zone: "UTC", day: "2026-06-02" },
  ].map(
    ({ zone, day }): ReaderScenario<CodexReport> => ({
      name: `buckets by the user's local day in ${zone}, not the UTC day`,
      build(dir) {
        const root = join(dir, "sessions");
        writeRollout(root, "2026-06-02", "aaa", [
          sessionMeta("2026-06-02T01:00:00.000Z", "aaa", { provider: "copilot-env" }),
          turnContext("2026-06-02T01:00:01.000Z", "gpt-5.6"),
          // 2026-06-02T01:00Z is 2026-06-01 21:00 in New York (UTC-4 in June).
          tokenCount("2026-06-02T01:00:05.000Z", codexUsage(10, 0, 1), codexUsage(10, 0, 1)),
        ]);
        return { roots: [root], timeZone: zone };
      },
      check(byProvider) {
        expect([...(byProvider.get("copilot-env")?.perDay.keys() ?? [])]).toEqual([day]);
      },
    }),
  ),
  {
    name: "keys rows by the canonical model spelling",
    build(dir) {
      const root = join(dir, "sessions");
      writeRollout(root, "2026-06-01", "aaa", [
        sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
        // Dashed claude id via turn_context folds into the dotted canonical row.
        turnContext("2026-06-01T10:00:01.000Z", "claude-opus-4-8"),
        tokenCount("2026-06-01T10:00:05.000Z", codexUsage(10, 0, 2), codexUsage(10, 0, 2)),
        // A thread_settings_applied model switch canonicalizes the same way.
        rolloutLine("2026-06-01T10:01:00.000Z", "event_msg", {
          type: "thread_settings_applied",
          thread_settings: { model: "claude-haiku-4-5-20251001" },
        }),
        tokenCount("2026-06-01T10:01:05.000Z", codexUsage(30, 0, 7), codexUsage(20, 0, 5)),
      ]);
      return { roots: [root] };
    },
    check(byProvider) {
      const report = byProvider.get("copilot-env");
      expect(report?.byModel.get("claude-opus-4.8")?.events).toBe(1);
      expect(report?.byModel.get("claude-haiku-4.5")?.events).toBe(1);
      expect(report?.byModel.size).toBe(2);
    },
  },
  {
    name: "groups sessions by model_provider (absent = default)",
    build(dir) {
      const root = join(dir, "sessions");
      writeRollout(root, "2026-06-01", "aaa", [
        sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
        turnContext("2026-06-01T10:00:01.000Z", "gpt-5.6"),
        tokenCount("2026-06-01T10:00:05.000Z", codexUsage(10, 0, 1), codexUsage(10, 0, 1)),
      ]);
      writeRollout(root, "2026-06-01", "bbb", [
        sessionMeta("2026-06-01T11:00:00.000Z", "bbb"),
        turnContext("2026-06-01T11:00:01.000Z", "gpt-5.6"),
        tokenCount("2026-06-01T11:00:05.000Z", codexUsage(20, 0, 2), codexUsage(20, 0, 2)),
      ]);
      return { roots: [root] };
    },
    check(byProvider) {
      expect([...byProvider.keys()].sort()).toEqual(["copilot-env", "default"]);
      expect(byProvider.get("copilot-env")?.byModel.get("gpt-5.6")?.input).toBe(10);
      expect(byProvider.get("default")?.byModel.get("gpt-5.6")?.input).toBe(20);
    },
  },
  {
    name: "does not double count a fork's copied prefix (parent scanned)",
    build(dir) {
      const root = join(dir, "sessions");
      const parentCounts = [
        tokenCount("2026-06-01T10:00:05.000Z", codexUsage(100, 0, 10), codexUsage(100, 0, 10)),
        tokenCount("2026-06-01T10:00:15.000Z", codexUsage(250, 90, 25), codexUsage(150, 90, 15)),
      ];
      writeRollout(root, "2026-06-01", "aaa", [
        sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
        turnContext("2026-06-01T10:00:01.000Z", "gpt-5.6"),
        ...parentCounts,
      ]);
      // The fork batch-writes copies of the parent's items (fresh line timestamps,
      // identical payloads), then continues cumulatively with its own turn.
      writeRollout(root, "2026-06-01", "bbb", [
        sessionMeta("2026-06-01T12:00:00.000Z", "bbb", {
          provider: "copilot-env",
          forkedFrom: "aaa",
        }),
        turnContext("2026-06-01T12:00:00.000Z", "gpt-5.6"),
        tokenCount("2026-06-01T12:00:00.000Z", codexUsage(100, 0, 10), codexUsage(100, 0, 10)),
        tokenCount("2026-06-01T12:00:00.000Z", codexUsage(250, 90, 25), codexUsage(150, 90, 15)),
        turnContext("2026-06-01T12:00:00.100Z", "gpt-5.6"),
        tokenCount("2026-06-01T12:00:09.000Z", codexUsage(450, 290, 45), codexUsage(200, 200, 20)),
      ]);
      return { roots: [root] };
    },
    check(byProvider) {
      // Parent's two turns once each, plus the fork's own turn: never the copies.
      expect(gptRow(byProvider)).toEqual({
        input: 100 + 60 + 0,
        output: 10 + 15 + 20,
        cacheRead: 0 + 90 + 200,
        ...NO_CACHE_CREATION,
        events: 3,
      });
    },
  },
  {
    name: "falls back to the batch-write window when the parent is missing",
    build(dir) {
      const root = join(dir, "sessions");
      writeRollout(root, "2026-06-01", "bbb", [
        sessionMeta("2026-06-01T12:00:00.000Z", "bbb", {
          provider: "copilot-env",
          forkedFrom: "gone",
        }),
        turnContext("2026-06-01T12:00:00.000Z", "gpt-5.6"),
        // Copied prefix: written within the batch window right after session_meta.
        tokenCount("2026-06-01T12:00:00.000Z", codexUsage(100, 0, 10), codexUsage(100, 0, 10)),
        tokenCount("2026-06-01T12:00:00.050Z", codexUsage(250, 90, 25), codexUsage(150, 90, 15)),
        // The fork's own turn lands well outside the window.
        tokenCount("2026-06-01T12:00:09.000Z", codexUsage(450, 290, 45), codexUsage(200, 200, 20)),
      ]);
      return { roots: [root] };
    },
    check(byProvider) {
      expect(gptRow(byProvider)).toEqual({
        input: 0,
        output: 20,
        cacheRead: 200,
        ...NO_CACHE_CREATION,
        events: 1,
      });
    },
  },
  {
    name: "applies the sinceMs cutoff per event and skips old files by name",
    build(dir) {
      const root = join(dir, "sessions");
      // Old file: skipped by its filename date + old mtime (never read).
      const oldFile = writeRollout(root, "2026-01-01", "old", [
        "this would fail to parse if it were read",
      ]);
      ageFile(oldFile, "2026-01-01T02:00:00Z");
      // Resumed session: the filename carries the ORIGINAL start date, but recent
      // events were appended (fresh mtime), so it must still be read.
      writeRollout(root, "2026-01-02", "res", [
        sessionMeta("2026-01-02T10:00:00.000Z", "res", { provider: "copilot-env" }),
        turnContext("2026-01-02T10:00:01.000Z", "gpt-5.6"),
        tokenCount("2026-01-02T10:00:05.000Z", codexUsage(999, 0, 99), codexUsage(999, 0, 99)),
        tokenCount("2026-06-03T09:00:05.000Z", codexUsage(1049, 0, 104), codexUsage(50, 0, 5)),
      ]);
      writeRollout(root, "2026-06-01", "aaa", [
        sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
        turnContext("2026-06-01T10:00:01.000Z", "gpt-5.6"),
        tokenCount("2026-06-01T10:00:05.000Z", codexUsage(100, 0, 10), codexUsage(100, 0, 10)),
        tokenCount("2026-06-03T10:00:05.000Z", codexUsage(300, 0, 30), codexUsage(200, 0, 20)),
      ]);
      return { roots: [root], sinceMs: JUNE_2 };
    },
    check(byProvider) {
      // aaa's second event plus the resumed session's recent event; nothing older.
      expect(gptRow(byProvider)).toEqual({
        input: 250,
        output: 25,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 2,
      });
    },
  },
  {
    name: "skips null-info counts and torn lines; an unnamed model defaults to unknown",
    build(dir) {
      const root = join(dir, "sessions");
      writeRollout(root, "2026-06-01", "aaa", [
        sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
        // No turn_context yet: the first count lands on the unknown bucket.
        tokenCount("2026-06-01T10:00:05.000Z", codexUsage(10, 0, 1), codexUsage(10, 0, 1)),
        // Rate-limit-only event: no info, never counted.
        rolloutLine("2026-06-01T10:00:06.000Z", "event_msg", { type: "token_count", info: null }),
        '{"timestamp":"2026-06-01T10:00:07.000Z","type":"event_msg","payload":{"type":"token_count"',
      ]);
      return { roots: [root] };
    },
    check(byProvider) {
      const report = byProvider.get("copilot-env");
      expect(report?.byModel.get("unknown")?.events).toBe(1);
      expect([...(report?.byModel.keys() ?? [])]).toEqual(["unknown"]);
    },
  },
  {
    name: "counts a session once when it exists both live and archived",
    build(dir) {
      const live = join(dir, "sessions");
      const archived = join(dir, "archived_sessions");
      mkdirSync(archived, { recursive: true });
      const lines = [
        sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
        turnContext("2026-06-01T10:00:01.000Z", "gpt-5.6"),
        tokenCount("2026-06-01T10:00:05.000Z", codexUsage(100, 0, 10), codexUsage(100, 0, 10)),
      ];
      writeRollout(live, "2026-06-01", "aaa", lines);
      // The archived twin (same basename, compressed) must not double count.
      writeFileSync(
        join(archived, "rollout-2026-06-01T01-00-00-aaa.jsonl.zst"),
        zstdCompressSync(Buffer.from(`${lines.join("\n")}\n`)),
      );
      return { roots: [live, archived] };
    },
    check(byProvider) {
      expect(gptRow(byProvider)).toEqual({
        input: 100,
        output: 10,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 1,
      });
    },
  },
  {
    name: "reads zstd-compressed archived rollouts",
    build(dir) {
      const root = join(dir, "archived_sessions");
      mkdirSync(root, { recursive: true });
      const lines = [
        sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
        turnContext("2026-06-01T10:00:01.000Z", "gpt-5.6"),
        tokenCount("2026-06-01T10:00:05.000Z", codexUsage(100, 0, 10), codexUsage(100, 0, 10)),
      ];
      writeFileSync(
        join(root, "rollout-2026-06-01T01-00-00-aaa.jsonl.zst"),
        zstdCompressSync(Buffer.from(`${lines.join("\n")}\n`)),
      );
      return { roots: [root] };
    },
    check(byProvider) {
      // The whole row: decompression that mangled counts (not just the input column)
      // must fail here, and events pins that the archive was read exactly once.
      expect(gptRow(byProvider)).toEqual({
        input: 100,
        output: 10,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 1,
      });
    },
  },
  {
    name: "does not count an unterminated final line",
    build(dir) {
      const root = join(dir, "sessions");
      const file = writeRollout(root, "2026-06-01", "aaa", [
        sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
        turnContext("2026-06-01T10:00:01.000Z", "gpt-5.6"),
        tokenCount("2026-06-01T10:00:05.000Z", codexUsage(10, 0, 1), codexUsage(10, 0, 1)),
      ]);
      // A writer mid-line: the fragment is complete JSON but has no terminator yet.
      appendFileSync(
        file,
        tokenCount("2026-06-01T10:00:09.000Z", codexUsage(30, 0, 3), codexUsage(20, 0, 2)),
      );
      return { roots: [root], files: [file] };
    },
    check(byProvider) {
      expect(gptRow(byProvider)?.events).toBe(1);
    },
  },
  {
    name: "ignores a needle that sits inside another line's content",
    build(dir) {
      const root = join(dir, "sessions");
      writeRollout(root, "2026-06-01", "aaa", [
        sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
        turnContext("2026-06-01T10:00:01.000Z", "gpt-5.6"),
        // A response item whose payload carries every needle as nested values,
        // token counts included: not an event_msg, so nothing may count.
        rolloutLine("2026-06-01T10:00:02.000Z", "response_item", {
          type: "custom_tool_call",
          name: "token_count",
          input: { type: "session_meta", turn_context: "turn_context" },
          thread_settings_applied: { info: { last_token_usage: codexUsage(999, 0, 999) } },
        }),
        tokenCount("2026-06-01T10:00:05.000Z", codexUsage(10, 0, 1), codexUsage(10, 0, 1)),
      ]);
      return { roots: [root] };
    },
    check(byProvider) {
      expect(gptRow(byProvider)).toEqual({
        input: 10,
        output: 1,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 1,
      });
    },
  },
  {
    name: "dedups a fork against its parent BEFORE the window filter",
    build(dir) {
      const root = join(dir, "sessions");
      // Parent: its only turn is OUTSIDE the window (the file itself is fresh, so it is read).
      writeRollout(root, "2026-06-01", "aaa", [
        sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
        turnContext("2026-06-01T10:00:01.000Z", "gpt-5.6"),
        tokenCount("2026-06-01T10:00:05.000Z", codexUsage(100, 0, 10), codexUsage(100, 0, 10)),
      ]);
      // Fork: the copied parent turn carries a fresh, IN-window line timestamp
      // and lands well after the batch-write window, so only the parent's hash
      // set can identify it as a copy.
      writeRollout(root, "2026-06-03", "bbb", [
        sessionMeta("2026-06-03T12:00:00.000Z", "bbb", {
          provider: "copilot-env",
          forkedFrom: "aaa",
        }),
        turnContext("2026-06-03T12:00:00.000Z", "gpt-5.6"),
        tokenCount("2026-06-03T12:00:09.000Z", codexUsage(100, 0, 10), codexUsage(100, 0, 10)),
        tokenCount("2026-06-03T12:00:19.000Z", codexUsage(300, 0, 30), codexUsage(200, 0, 20)),
      ]);
      return { roots: [root], sinceMs: JUNE_2 };
    },
    check(byProvider) {
      // Only the fork's own turn: the copied one was suppressed by a parent event
      // that itself never counted.
      expect(gptRow(byProvider)).toEqual({
        input: 200,
        output: 20,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 1,
      });
    },
  },
  {
    name: "counts a token_count re-emitted within one file once",
    build(dir) {
      const root = join(dir, "sessions");
      const turn = tokenCount(
        "2026-06-01T10:00:05.000Z",
        codexUsage(100, 0, 10),
        codexUsage(100, 0, 10),
      );
      writeRollout(root, "2026-06-01", "aaa", [
        sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
        turnContext("2026-06-01T10:00:01.000Z", "gpt-5.6"),
        turn,
        // A resume re-emits the last count with a fresh line timestamp: same info.
        turn.replace("2026-06-01T10:00:05.000Z", "2026-06-01T11:00:05.000Z"),
        tokenCount("2026-06-01T11:00:09.000Z", codexUsage(300, 0, 30), codexUsage(200, 0, 20)),
      ]);
      return { roots: [root] };
    },
    check(byProvider) {
      expect(gptRow(byProvider)).toEqual({
        input: 300,
        output: 30,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 2,
      });
    },
  },
  {
    name: "keeps a fork's own early turn when its parent WAS scanned",
    build(dir) {
      const root = join(dir, "sessions");
      writeRollout(root, "2026-06-01", "aaa", [
        sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
        turnContext("2026-06-01T10:00:01.000Z", "gpt-5.6"),
        tokenCount("2026-06-01T10:00:05.000Z", codexUsage(100, 0, 10), codexUsage(100, 0, 10)),
      ]);
      writeRollout(root, "2026-06-01", "bbb", [
        sessionMeta("2026-06-01T12:00:00.000Z", "bbb", {
          provider: "copilot-env",
          forkedFrom: "aaa",
        }),
        turnContext("2026-06-01T12:00:00.000Z", "gpt-5.6"),
        // The copied prefix: identical info, dropped through the parent's hashes.
        tokenCount("2026-06-01T12:00:00.000Z", codexUsage(100, 0, 10), codexUsage(100, 0, 10)),
        // A NEW turn inside the batch window: with the parent scanned, the
        // timestamp fallback must stay off and this counts.
        tokenCount("2026-06-01T12:00:01.000Z", codexUsage(150, 0, 15), codexUsage(50, 0, 5)),
      ]);
      return { roots: [root] };
    },
    check(byProvider) {
      expect(gptRow(byProvider)).toEqual({
        input: 150,
        output: 15,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 2,
      });
    },
  },
  {
    name: "treats a parent without any counts as unscanned for the fallback",
    build(dir) {
      const root = join(dir, "sessions");
      writeRollout(root, "2026-06-01", "aaa", [
        sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
        turnContext("2026-06-01T10:00:01.000Z", "gpt-5.6"),
      ]);
      writeRollout(root, "2026-06-01", "bbb", [
        sessionMeta("2026-06-01T12:00:00.000Z", "bbb", {
          provider: "copilot-env",
          forkedFrom: "aaa",
        }),
        turnContext("2026-06-01T12:00:00.000Z", "gpt-5.6"),
        // No parent hash set was registered (nothing to register), so the
        // batch-window fallback applies: inside the window drops, outside counts.
        tokenCount("2026-06-01T12:00:01.000Z", codexUsage(100, 0, 10), codexUsage(100, 0, 10)),
        tokenCount("2026-06-01T12:00:05.000Z", codexUsage(300, 0, 30), codexUsage(200, 0, 20)),
      ]);
      return { roots: [root] };
    },
    check(byProvider) {
      expect(gptRow(byProvider)).toEqual({
        input: 200,
        output: 20,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 1,
      });
    },
  },
  {
    name: "identifies a fork's copy outside the batch window only through the parent's hashes",
    build(dir) {
      const root = join(dir, "sessions");
      writeRollout(root, "2026-06-01", "aaa", [
        sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
        turnContext("2026-06-01T10:00:01.000Z", "gpt-5.6"),
        tokenCount("2026-06-01T10:00:05.000Z", codexUsage(100, 0, 10), codexUsage(100, 0, 10)),
      ]);
      // The copy lands outside the batch window, so only the parent's hashes (which
      // exist only if the parent was folded FIRST) can identify it.
      writeRollout(root, "2026-06-01", "bbb", [
        sessionMeta("2026-06-01T12:00:00.000Z", "bbb", {
          provider: "copilot-env",
          forkedFrom: "aaa",
        }),
        turnContext("2026-06-01T12:00:00.000Z", "gpt-5.6"),
        tokenCount("2026-06-01T12:00:09.000Z", codexUsage(100, 0, 10), codexUsage(100, 0, 10)),
      ]);
      return { roots: [root] };
    },
    check(byProvider) {
      expect(gptRow(byProvider)?.events).toBe(1);
    },
  },
  {
    name: "under a NaN cutoff counts nothing, as before",
    build(dir) {
      const root = join(dir, "sessions");
      const old = writeRollout(root, "2026-01-01", "old", [
        sessionMeta("2026-01-01T10:00:00.000Z", "old", { provider: "copilot-env" }),
        turnContext("2026-01-01T10:00:01.000Z", "gpt-5.6"),
        tokenCount("2026-01-01T10:00:05.000Z", codexUsage(10, 0, 1), codexUsage(10, 0, 1)),
      ]);
      ageFile(old, "2026-01-01T02:00:00Z");
      // A NaN cutoff fails every comparison: no event passes.
      return { roots: [root], sinceMs: Number.NaN };
    },
    check(byProvider) {
      expect(byProvider.size).toBe(0);
    },
  },
  // The archive path drops a leading byte order mark; the plain path does not, so its first
  // line stays unparseable and the session lands on the default provider.
  {
    name: "reads a zstd archive that starts with a byte order mark, as before",
    build(dir) {
      const root = join(dir, "archived_sessions");
      mkdirSync(root, { recursive: true });
      writeFileSync(
        join(root, "rollout-2026-06-01T01-00-00-aaa.jsonl.zst"),
        zstdCompressSync(bomRollout()),
      );
      return { roots: [root] };
    },
    check(byProvider) {
      expect([...byProvider.keys()]).toEqual(["copilot-env"]);
      expect(gptRow(byProvider)?.events).toBe(1);
    },
  },
  {
    name: "keeps a plain rollout's byte order mark, so its meta line fails as before",
    build(dir) {
      const live = join(dir, "sessions");
      mkdirSync(live, { recursive: true });
      writeFileSync(join(live, "rollout-2026-06-01T01-00-00-bbb.jsonl"), bomRollout());
      return { roots: [live] };
    },
    check(byProvider) {
      expect([...byProvider.keys()]).toEqual(["default"]);
      expect(byProvider.get("default")?.byModel.get("gpt-5.6")?.events).toBe(1);
    },
  },
];

function bomRollout(): Buffer {
  const lines = [
    sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
    turnContext("2026-06-01T10:00:01.000Z", "gpt-5.6"),
    tokenCount("2026-06-01T10:00:05.000Z", codexUsage(100, 0, 10), codexUsage(100, 0, 10)),
  ];
  return Buffer.from(`\ufeff${lines.join("\n")}\n`);
}

// ---------- Claude ----------

function opusRow(report: UsageReport) {
  return report.byModel.get("claude-opus-4.8");
}

export const CLAUDE_SCENARIOS: readonly ReaderScenario<UsageReport>[] = [
  {
    name: "maps the four usage buckets and buckets by local day",
    build(dir) {
      const root = join(dir, "projects");
      writeTranscript(join(root, "-Users-x-proj"), "aaa.jsonl", [
        '{"type":"user","message":{"role":"user","content":"hi"}}',
        assistantLine(
          "2026-06-01T10:00:00.000Z",
          "claude-opus-4-8",
          "msg_1",
          claudeUsage(10, 20, 300, 40),
        ),
        // A full day later: distinct local days in any runner zone (a fall-back transition
        // could stretch a day to 25h; June has none).
        assistantLine(
          "2026-06-02T10:00:01.000Z",
          "claude-fable-5",
          "msg_2",
          claudeUsage(5, 6, 0, 0),
        ),
        // Dated Anthropic snapshot ids fold into the canonical (dotted) row.
        assistantLine(
          "2026-06-02T10:00:02.000Z",
          "claude-haiku-4-5-20251001",
          "msg_3",
          claudeUsage(1, 2),
        ),
      ]);
      return { roots: [root] };
    },
    check(report) {
      // Rows are keyed canonically (dashed transcript ids become dotted).
      expect(opusRow(report)).toEqual({
        input: 10,
        output: 20,
        cacheRead: 300,
        cacheCreation: 40,
        events: 1,
      });
      expect(report.byModel.get("claude-fable-5")?.events).toBe(1);
      expect(report.byModel.get("claude-haiku-4.5")?.events).toBe(1);
      expect([...report.perDay.keys()].sort()).toEqual([
        localDayKey(Date.parse("2026-06-01T10:00:00.000Z")),
        localDayKey(Date.parse("2026-06-02T10:00:01.000Z")),
      ]);
      expect(report.perDay.size).toBe(2);
    },
  },
  // Same two-zone proof as the Codex catalog: one event, two named zones, two keys.
  ...[
    { zone: "America/New_York", day: "2026-06-01" },
    { zone: "UTC", day: "2026-06-02" },
  ].map(
    ({ zone, day }): ReaderScenario<UsageReport> => ({
      name: `buckets by the user's local day in ${zone}, not the UTC day`,
      build(dir) {
        const root = join(dir, "projects");
        writeTranscript(join(root, "-Users-x-proj"), "aaa.jsonl", [
          // 2026-06-02T01:00Z is 2026-06-01 21:00 in New York (UTC-4 in June).
          assistantLine("2026-06-02T01:00:00.000Z", "claude-opus-4-8", "msg_1", claudeUsage(1, 2)),
        ]);
        return { roots: [root], timeZone: zone };
      },
      check(report) {
        expect([...report.perDay.keys()]).toEqual([day]);
      },
    }),
  ),
  {
    name: "books a streamed message at its final (max) usage snapshot",
    build(dir) {
      const root = join(dir, "projects");
      const at = (ts: string, output: number) =>
        assistantLine(ts, "claude-opus-4-8", "msg_1", claudeUsage(10, output, 300, 40));
      writeTranscript(join(root, "-Users-x-proj"), "aaa.jsonl", [
        // Streaming writes one line per content block; the usage snapshot GROWS
        // (output_tokens rises toward the true final count, input side constant).
        at("2026-06-01T10:00:00.000Z", 3),
        // Snapshots can dip mid-stream (observed in real data); the booked value
        // must still end at the per-bucket max, never above it.
        at("2026-06-01T10:00:00.400Z", 9),
        at("2026-06-01T10:00:00.500Z", 5),
        at("2026-06-01T10:00:01.000Z", 20),
        // An exact repeat (resume copy) of the final snapshot adds nothing.
        at("2026-06-01T10:00:01.000Z", 20),
      ]);
      return { roots: [root] };
    },
    check(report) {
      expect(opusRow(report)).toEqual({
        input: 10,
        output: 20,
        cacheRead: 300,
        cacheCreation: 40,
        events: 1,
      });
    },
  },
  {
    name: "counts a resume-copied message once across files",
    build(dir) {
      const root = join(dir, "projects");
      const proj = join(root, "-Users-x-proj");
      const copied = assistantLine(
        "2026-06-01T10:00:00.000Z",
        "claude-opus-4-8",
        "msg_1",
        claudeUsage(10, 20),
      );
      writeTranscript(proj, "aaa.jsonl", [copied]);
      // A resumed/forked session carries the old line into the new file.
      writeTranscript(proj, "bbb.jsonl", [
        copied,
        assistantLine("2026-06-01T11:00:00.000Z", "claude-opus-4-8", "msg_2", claudeUsage(1, 2)),
      ]);
      return { roots: [root] };
    },
    check(report) {
      expect(opusRow(report)).toEqual({
        input: 11,
        output: 22,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 2,
      });
    },
  },
  {
    name: "finds nested subagent transcripts",
    build(dir) {
      const root = join(dir, "projects");
      writeTranscript(
        join(root, "-Users-x-proj", "session-1", "subagents", "workflows", "wf_1"),
        "agent-abc.jsonl",
        [
          assistantLine(
            "2026-06-01T10:00:00.000Z",
            "claude-opus-4-8",
            "msg_1",
            claudeUsage(10, 20),
          ),
        ],
      );
      return { roots: [root] };
    },
    check(report) {
      expect(opusRow(report)?.events).toBe(1);
    },
  },
  {
    name: "skips synthetic models, usage-less and torn lines; id-less lines count",
    build(dir) {
      const root = join(dir, "projects");
      writeTranscript(join(root, "-Users-x-proj"), "aaa.jsonl", [
        assistantLine("2026-06-01T10:00:00.000Z", "<synthetic>", "msg_1", claudeUsage(999, 999)),
        '{"type":"assistant","timestamp":"2026-06-01T10:00:01.000Z","message":{"model":"claude-opus-4-8","role":"assistant"}}',
        '{"type":"assistant","timestamp":"2026-06-01T10:00:02.000Z","message":{"model":"claude-opus-4-8"',
        assistantLine(
          "2026-06-01T10:00:03.000Z",
          "claude-opus-4-8",
          undefined,
          claudeUsage(10, 20),
        ),
        assistantLine(
          "2026-06-01T10:00:04.000Z",
          "claude-opus-4-8",
          undefined,
          claudeUsage(10, 20),
        ),
      ]);
      return { roots: [root] };
    },
    check(report) {
      // Only the two id-less lines count (each unconditionally); nothing synthetic.
      expect(opusRow(report)).toEqual({
        input: 20,
        output: 40,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 2,
      });
      expect(report.byModel.has("<synthetic>")).toBe(false);
    },
  },
  {
    name: "applies the sinceMs cutoff per event and skips stale files by mtime",
    build(dir) {
      const root = join(dir, "projects");
      const proj = join(root, "-Users-x-proj");
      // Stale file (old mtime): never read -- its valid in-window line must not count.
      const stale = writeTranscript(proj, "old.jsonl", [
        assistantLine(
          "2026-06-03T09:00:00.000Z",
          "claude-opus-4-8",
          "msg_stale",
          claudeUsage(500, 500),
        ),
      ]);
      ageFile(stale, "2026-01-01T00:00:00Z");
      // Fresh-mtime file mixing old and new events: only the new one counts.
      writeTranscript(proj, "aaa.jsonl", [
        assistantLine(
          "2026-06-01T10:00:00.000Z",
          "claude-opus-4-8",
          "msg_1",
          claudeUsage(100, 100),
        ),
        assistantLine("2026-06-03T10:00:00.000Z", "claude-opus-4-8", "msg_2", claudeUsage(10, 20)),
      ]);
      return { roots: [root], sinceMs: JUNE_2 };
    },
    check(report) {
      expect(opusRow(report)).toEqual({
        input: 10,
        output: 20,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 1,
      });
    },
  },
  {
    name: "does not count an unterminated final line",
    build(dir) {
      const root = join(dir, "projects");
      const file = writeTranscript(join(root, "-Users-x-proj"), "aaa.jsonl", [
        assistantLine("2026-06-01T10:00:00.000Z", "claude-opus-4-8", "msg_1", claudeUsage(10, 20)),
      ]);
      appendFileSync(
        file,
        assistantLine("2026-06-01T10:00:05.000Z", "claude-opus-4-8", "msg_2", claudeUsage(1, 2)),
      );
      return { roots: [root], files: [file] };
    },
    check(report) {
      expect(opusRow(report)?.events).toBe(1);
    },
  },
  {
    name: "ignores a needle that sits inside another line's content",
    build(dir) {
      const root = join(dir, "projects");
      writeTranscript(join(root, "-Users-x-proj"), "aaa.jsonl", [
        // A user line quoting a whole assistant record as a nested object.
        JSON.stringify({
          type: "user",
          timestamp: "2026-06-01T10:00:00.000Z",
          message: {
            role: "user",
            content: [
              {
                type: "assistant",
                message: { id: "msg_x", model: "claude-opus-4-8", usage: claudeUsage(999, 999) },
              },
            ],
          },
        }),
        assistantLine("2026-06-01T10:00:01.000Z", "claude-opus-4-8", "msg_1", claudeUsage(10, 20)),
      ]);
      return { roots: [root] };
    },
    check(report) {
      expect(opusRow(report)).toEqual({
        input: 10,
        output: 20,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 1,
      });
    },
  },
  {
    name: "applies the window BEFORE the running-max dedup",
    build(dir) {
      const root = join(dir, "projects");
      writeTranscript(join(root, "-Users-x-proj"), "aaa.jsonl", [
        // An out-of-window HIGHER snapshot of the same id must not pre-book the
        // in-window lower one down to a zero delta.
        assistantLine("2026-06-01T10:00:00.000Z", "claude-opus-4-8", "msg_1", claudeUsage(10, 20)),
        assistantLine("2026-06-03T10:00:00.000Z", "claude-opus-4-8", "msg_1", claudeUsage(10, 5)),
      ]);
      return { roots: [root], sinceMs: JUNE_2 };
    },
    check(report) {
      expect(opusRow(report)).toEqual({
        input: 10,
        output: 5,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 1,
      });
    },
  },
  {
    name: "records nothing for an exact repeat, even under another model or day",
    build(dir) {
      const root = join(dir, "projects");
      writeTranscript(join(root, "-Users-x-proj"), "aaa.jsonl", [
        assistantLine("2026-06-01T10:00:00.000Z", "claude-opus-4-8", "msg_1", claudeUsage(10, 20)),
        // The same id and snapshot again, relabelled: a zero delta must not seed a
        // row for the other model or a bucket for the other day.
        assistantLine("2026-06-02T10:00:00.000Z", "claude-fable-5", "msg_1", claudeUsage(10, 20)),
      ]);
      return { roots: [root] };
    },
    check(report) {
      expect([...report.byModel.keys()]).toEqual(["claude-opus-4.8"]);
      expect(report.perDay.size).toBe(1);
    },
  },
  {
    name: "under a NaN cutoff counts nothing, as before",
    build(dir) {
      const root = join(dir, "projects");
      const old = writeTranscript(join(root, "-Users-x-proj"), "old.jsonl", [
        assistantLine("2026-01-01T10:00:00.000Z", "claude-opus-4-8", "msg_1", claudeUsage(10, 20)),
      ]);
      ageFile(old, "2026-01-01T00:00:00Z");
      return { roots: [root], sinceMs: Number.NaN };
    },
    check(report) {
      expect(report.byModel.size).toBe(0);
    },
  },
  {
    name: "books the same id on two days across two files on the first path's day",
    build(dir) {
      const root = join(dir, "projects");
      const proj = join(root, "-Users-x-proj");
      // The first-folded occurrence books its snapshot on ITS day, so the fold order
      // (ascending path) decides attribution.
      writeTranscript(proj, "aaa.jsonl", [
        assistantLine("2026-06-01T10:00:00.000Z", "claude-opus-4-8", "msg_1", claudeUsage(10, 20)),
      ]);
      writeTranscript(proj, "bbb.jsonl", [
        assistantLine("2026-06-02T10:00:00.000Z", "claude-opus-4-8", "msg_1", claudeUsage(10, 5)),
      ]);
      return { roots: [root] };
    },
    check(report) {
      expect([...report.perDay.keys()]).toEqual([
        localDayKey(Date.parse("2026-06-01T10:00:00.000Z")),
      ]);
    },
  },
  {
    name: "counts lines carrying U+2028, U+2029, and NEL inside their content",
    build(dir) {
      const root = join(dir, "projects");
      // The pre-index readline reader split on U+2028 and U+2029 and dropped the
      // line (NEL rides along as a third non-LF separator); the scanner cuts on LF alone.
      writeTranscript(join(root, "-Users-x-proj"), "aaa.jsonl", [
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-06-01T10:00:00.000Z",
          message: {
            id: "msg_1",
            model: "claude-opus-4-8",
            role: "assistant",
            content: [{ type: "text", text: "odd \u2028 \u2029 \u0085 separators" }],
            usage: claudeUsage(10, 20),
          },
        }),
        assistantLine("2026-06-01T10:00:01.000Z", "claude-opus-4-8", "msg_2", claudeUsage(1, 2)),
      ]);
      return { roots: [root] };
    },
    check(report) {
      expect(opusRow(report)).toEqual({
        input: 11,
        output: 22,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 2,
      });
    },
  },
];

// ---------- Antigravity ----------

function haikuRow(report: UsageReport) {
  return report.byModel.get("claude-haiku-5.5");
}

export const ANTIGRAVITY_SCENARIOS: readonly ReaderScenario<UsageReport>[] = [
  {
    name: "maps the three usage counts, no cache writes, and buckets by local day",
    build(dir) {
      const brain = join(dir, "brain");
      // Through the gateway agy logs Copilot's id; its own modes log Google's.
      writeBrainTranscript(brain, "conv-a", [
        '{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-06-01T10:00:00Z","content":"hi"}',
        plannerLine("2026-06-01T10:00:01Z", "claude-haiku-5.5", 1, antigravityUsage(10, 20, 300)),
        plannerLine("2026-06-02T10:00:01Z", "gemini-4-carbon", 3, antigravityUsage(5, 6)),
      ]);
      return { roots: [brain] };
    },
    check(report) {
      expect(haikuRow(report)).toEqual({
        input: 10,
        output: 20,
        cacheRead: 300,
        ...NO_CACHE_CREATION,
        events: 1,
      });
      expect(report.byModel.get("gemini-4-carbon")?.events).toBe(1);
      expect([...report.perDay.keys()].sort()).toEqual([
        localDayKey(Date.parse("2026-06-01T10:00:01Z")),
        localDayKey(Date.parse("2026-06-02T10:00:01Z")),
      ]);
    },
  },
  ...[
    { zone: "America/New_York", day: "2026-06-01" },
    { zone: "UTC", day: "2026-06-02" },
  ].map(
    ({ zone, day }): ReaderScenario<UsageReport> => ({
      name: `buckets by the user's local day in ${zone}, not the UTC day`,
      build(dir) {
        const brain = join(dir, "brain");
        writeBrainTranscript(brain, "conv-a", [
          plannerLine("2026-06-02T01:00:00Z", "claude-haiku-5.5", 1, antigravityUsage(1, 2)),
        ]);
        return { roots: [brain], timeZone: zone };
      },
      check(report) {
        expect([...report.perDay.keys()]).toEqual([day]);
      },
    }),
  ),
  {
    name: "counts a step once across the brains, and a step with no index not at all",
    build(dir) {
      const cli = join(dir, "antigravity-cli", "brain");
      const ide = join(dir, "antigravity", "brain");
      const copied = plannerLine(
        "2026-06-01T10:00:01Z",
        "claude-haiku-5.5",
        1,
        antigravityUsage(10, 20),
      );
      writeBrainTranscript(cli, "conv-a", [
        copied,
        plannerLine(
          "2026-06-01T10:00:02Z",
          "claude-haiku-5.5",
          undefined,
          antigravityUsage(99, 99),
        ),
      ]);
      // The same conversation carried into the other brain repeats the step under its own id.
      writeBrainTranscript(ide, "conv-a", [
        copied,
        plannerLine("2026-06-01T10:00:03Z", "claude-haiku-5.5", 4, antigravityUsage(1, 2)),
      ]);
      return { roots: [cli, ide] };
    },
    check(report) {
      expect(haikuRow(report)).toEqual({
        input: 11,
        output: 22,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 2,
      });
    },
  },
  {
    name: "skips torn lines and other step types that carry the needle",
    build(dir) {
      const brain = join(dir, "brain");
      // A user step whose attachment carries the exact needle bytes: scanned, then dropped by type.
      writeBrainTranscript(brain, "conv-a", [
        '{"step_index":0,"type":"USER_INPUT","created_at":"2026-06-01T10:00:00Z","content":"hi","attachments":[{"type":"PLANNER_RESPONSE"}],"model":"x","input_tokens":500,"output_tokens":500}',
        '{"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-06-01T10:00:01Z","model":"claude-haiku-5.5"',
        plannerLine("2026-06-01T10:00:02Z", "claude-haiku-5.5", 2, antigravityUsage(10, 20)),
      ]);
      return { roots: [brain] };
    },
    check(report) {
      expect(haikuRow(report)).toEqual({
        input: 10,
        output: 20,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 1,
      });
      expect(report.byModel.has("x")).toBe(false);
    },
  },
  {
    name: "applies the sinceMs cutoff per step and skips stale files by mtime",
    build(dir) {
      const brain = join(dir, "brain");
      const stale = writeBrainTranscript(brain, "conv-old", [
        plannerLine("2026-06-03T09:00:00Z", "claude-haiku-5.5", 1, antigravityUsage(500, 500)),
      ]);
      ageFile(stale, "2026-01-01T00:00:00Z");
      writeBrainTranscript(brain, "conv-a", [
        plannerLine("2026-06-01T10:00:00Z", "claude-haiku-5.5", 1, antigravityUsage(100, 100)),
        plannerLine("2026-06-03T10:00:00Z", "claude-haiku-5.5", 3, antigravityUsage(10, 20)),
      ]);
      return { roots: [brain], sinceMs: JUNE_2 };
    },
    check(report) {
      expect(haikuRow(report)).toEqual({
        input: 10,
        output: 20,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 1,
      });
    },
  },
  {
    name: "does not count an unterminated final line",
    build(dir) {
      const brain = join(dir, "brain");
      const file = writeBrainTranscript(brain, "conv-a", [
        plannerLine("2026-06-01T10:00:00Z", "claude-haiku-5.5", 1, antigravityUsage(10, 20)),
      ]);
      appendFileSync(
        file,
        plannerLine("2026-06-01T10:00:05Z", "claude-haiku-5.5", 3, antigravityUsage(1, 2)),
      );
      return { roots: [brain], files: [file] };
    },
    check(report) {
      expect(haikuRow(report)?.events).toBe(1);
    },
  },
];

// ---------- Grok ----------

/** A tool call whose arguments carry the needle bytes of a turn_completed update as a nested
 *  object (a string value would escape the quotes), with a prompt id and counts beside it, so only
 *  the update kind tells it from a turn. */
function needleCarryingToolCall(at: string, sessionId: string): string {
  return grokUpdateLine(at, sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "call-x",
    title: "write_file",
    rawInput: {
      path: "/home/user/project/sample.jsonl",
      content: { sessionUpdate: "turn_completed" },
    },
    prompt_id: "prompt-x",
    usage: { ...grokUsage(500, 500), modelUsage: { x: grokUsage(500, 500) } },
  });
}

/** The working directory every grok fixture session ran in; grok names its directory by the URL-encoding. */
const GROK_CWD = "/home/user/project";

/** The resolved id grok logs for a dated OpenAI snapshot; it must reach the report unchanged. */
const GROK_DATED_MODEL = "gpt-6-astra-2027-01-15";

/** The clocks of a build that writes the envelope's seconds alone. */
const SECONDS_ONLY: GrokClocks = { agent: null, us: null };

/** The id most fixture turns run on, dotted as Copilot answers it. */
const HAIKU = "claude-haiku-5.5";

function grokHaikuRow(report: UsageReport) {
  return report.byModel.get(HAIKU);
}

/** A session and its `/fork`: the copy sorts first, keeps the prompt id and the turn's own June 1
 *  clock, and carries the fork's June 3 envelope clocks. */
function forkedSessions(dir: string): string {
  const root = join(dir, "sessions");
  const inherited = { [HAIKU]: grokUsage(10, 20) };
  writeGrokUpdates(root, GROK_CWD, "sess-a-fork", [
    turnCompletedLine("2026-06-01T10:00:01Z", "sess-a-fork", "prompt-1", inherited, {
      us: "2026-06-03T09:00:00Z",
      seconds: "2026-06-03T09:00:00Z",
    }),
    turnCompletedLine("2026-06-03T09:05:00Z", "sess-a-fork", "prompt-2", {
      [HAIKU]: grokUsage(1, 2),
    }),
  ]);
  writeGrokUpdates(root, GROK_CWD, "sess-b-parent", [
    turnCompletedLine("2026-06-01T10:00:01Z", "sess-b-parent", "prompt-1", inherited),
  ]);
  return root;
}

export const GROK_SCENARIOS: readonly ReaderScenario<UsageReport>[] = [
  {
    name: "maps the five counts per model with the cache reads and writes split out of the input, books a turn as its model calls, and buckets by local day or by none",
    build(dir) {
      const root = join(dir, "sessions");
      // A share with no call count books one request; a build writing the seconds alone still
      // lands the turn in its day. A line stamped 0 (the writer's clock failed) counts in the
      // totals and in no day.
      writeGrokUpdates(root, GROK_CWD, "sess-a", [
        grokUpdateLine("2026-06-01T10:00:00Z", "sess-a", {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "hi" },
          _meta: { modelId: HAIKU, promptIndex: 0 },
        }),
        grokUpdateLine("2026-06-01T10:00:00Z", "sess-a", {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "run_terminal_command",
          rawInput: { command: "echo ok" },
        }),
        turnCompletedLine("2026-06-01T10:00:01Z", "sess-a", "prompt-1", {
          [HAIKU]: grokUsage(10, 20, 300, 7, 2),
        }),
        turnCompletedLine(
          "2026-06-02T10:00:01Z",
          "sess-a",
          "prompt-2",
          { [GROK_DATED_MODEL]: (({ modelCalls: _calls, ...rest }) => rest)(grokUsage(5, 6)) },
          SECONDS_ONLY,
        ),
        turnCompletedLine(
          "2026-06-02T10:00:02Z",
          "sess-a",
          "prompt-3",
          { [GROK_DATED_MODEL]: grokUsage(1, 1) },
          { agent: null, us: null, seconds: 0 },
        ),
      ]);
      return { roots: [root] };
    },
    check(report) {
      expect(grokHaikuRow(report)).toEqual({
        input: 10,
        output: 20,
        cacheRead: 300,
        cacheCreation: 7,
        events: 2,
      });
      expect(report.byModel.get(GROK_DATED_MODEL)).toEqual({
        input: 6,
        output: 7,
        cacheRead: 0,
        cacheCreation: 0,
        events: 2,
      });
      expect([...report.perDay.keys()].sort()).toEqual([
        localDayKey(Date.parse("2026-06-01T10:00:01Z")),
        localDayKey(Date.parse("2026-06-02T10:00:01Z")),
      ]);
      expect(undatedUsage(report).get(GROK_DATED_MODEL)).toEqual({
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheCreation: 0,
        events: 1,
      });
    },
  },
  ...[
    { zone: "America/New_York", day: "2026-06-01" },
    { zone: "UTC", day: "2026-06-02" },
  ].map(
    ({ zone, day }): ReaderScenario<UsageReport> => ({
      name: `buckets by the user's local day in ${zone}, not the UTC day`,
      build(dir) {
        const root = join(dir, "sessions");
        writeGrokUpdates(root, GROK_CWD, "sess-a", [
          turnCompletedLine("2026-06-02T01:00:00Z", "sess-a", "prompt-1", {
            [HAIKU]: grokUsage(1, 2),
          }),
        ]);
        return { roots: [root], timeZone: zone };
      },
      check(report) {
        expect([...report.perDay.keys()]).toEqual([day]);
      },
    }),
  ),
  {
    name: "dates a turn by its own clock before the envelope's, and by timestamp_us before the seconds",
    build(dir) {
      const root = join(dir, "sessions");
      writeGrokUpdates(root, GROK_CWD, "sess-a", [
        turnCompletedLine(
          "2026-06-01T10:00:00Z",
          "sess-a",
          "prompt-1",
          { [HAIKU]: grokUsage(1, 2) },
          {
            us: "2026-06-03T10:00:00Z",
            seconds: "2026-06-05T10:00:00Z",
          },
        ),
        turnCompletedLine(
          "2026-06-02T10:00:00Z",
          "sess-a",
          "prompt-2",
          { [HAIKU]: grokUsage(1, 2) },
          {
            agent: null,
            seconds: "2026-06-05T10:00:00Z",
          },
        ),
      ]);
      return { roots: [root], timeZone: "UTC" };
    },
    check(report) {
      expect([...report.perDay.keys()].sort()).toEqual(["2026-06-01", "2026-06-02"]);
    },
  },
  {
    name: "counts a turn once across two homes, each model of a turn under its own id, and a turn with no prompt id not at all",
    build(dir) {
      const first = join(dir, "home-a", "sessions");
      const second = join(dir, "home-b", "sessions");
      const copied = turnCompletedLine("2026-06-01T10:00:01Z", "sess-a", "prompt-1", {
        [HAIKU]: grokUsage(10, 20),
      });
      writeGrokUpdates(first, GROK_CWD, "sess-a", [
        copied,
        turnCompletedLine("2026-06-01T10:00:02Z", "sess-a", undefined, {
          [HAIKU]: grokUsage(99, 99),
        }),
      ]);
      // The same session carried into the other home repeats the turn under its own prompt id.
      writeGrokUpdates(second, GROK_CWD, "sess-a", [
        copied,
        turnCompletedLine("2026-06-01T10:00:03Z", "sess-a", "prompt-2", {
          [HAIKU]: grokUsage(1, 2),
          [GROK_DATED_MODEL]: grokUsage(3, 4),
        }),
      ]);
      return { roots: [first, second] };
    },
    check(report) {
      expect(grokHaikuRow(report)).toEqual({
        input: 11,
        output: 22,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 2,
      });
      expect(report.byModel.get(GROK_DATED_MODEL)).toEqual({
        input: 3,
        output: 4,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 1,
      });
    },
  },
  {
    name: "counts a /fork's copied turn once, on the day of its own clock, though the copy sorts first under a later envelope",
    build(dir) {
      return { roots: [forkedSessions(dir)], timeZone: "UTC" };
    },
    check(report) {
      expect(grokHaikuRow(report)).toEqual({
        input: 11,
        output: 22,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 2,
      });
      expect([...report.perDay.keys()].sort()).toEqual(["2026-06-01", "2026-06-03"]);
      expect(report.perDay.get("2026-06-01")?.get(HAIKU)?.events).toBe(1);
    },
  },
  {
    name: "keeps a /fork's copied turn out of a window its original predates, whatever the fork's envelope says",
    build(dir) {
      return { roots: [forkedSessions(dir)], sinceMs: JUNE_2 };
    },
    check(report) {
      expect(grokHaikuRow(report)).toEqual({
        input: 1,
        output: 2,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 1,
      });
    },
  },
  {
    name: "skips torn lines and other updates whose text carries the needle",
    build(dir) {
      const root = join(dir, "sessions");
      // A tool call carrying the exact needle bytes: scanned, then dropped by its update kind.
      writeGrokUpdates(root, GROK_CWD, "sess-a", [
        needleCarryingToolCall("2026-06-01T10:00:00Z", "sess-a"),
        turnCompletedLine("2026-06-01T10:00:01Z", "sess-a", "prompt-1", {
          [HAIKU]: grokUsage(50, 50),
        }).slice(0, -40),
        turnCompletedLine("2026-06-01T10:00:02Z", "sess-a", "prompt-2", {
          [HAIKU]: grokUsage(10, 20),
        }),
      ]);
      return { roots: [root] };
    },
    check(report) {
      expect(grokHaikuRow(report)).toEqual({
        input: 10,
        output: 20,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 1,
      });
      expect(report.byModel.has("x")).toBe(false);
    },
  },
  {
    name: "applies the sinceMs cutoff per turn, on the seconds clock too, and skips stale files by mtime",
    build(dir) {
      const root = join(dir, "sessions");
      const stale = writeGrokUpdates(root, GROK_CWD, "sess-old", [
        turnCompletedLine("2026-06-03T09:00:00Z", "sess-old", "prompt-1", {
          [HAIKU]: grokUsage(500, 500),
        }),
      ]);
      ageFile(stale, "2026-01-01T00:00:00Z");
      writeGrokUpdates(root, GROK_CWD, "sess-a", [
        turnCompletedLine("2026-06-01T10:00:00Z", "sess-a", "prompt-1", {
          [HAIKU]: grokUsage(100, 100),
        }),
        turnCompletedLine(
          "2026-06-03T10:00:00Z",
          "sess-a",
          "prompt-2",
          { [HAIKU]: grokUsage(10, 20) },
          SECONDS_ONLY,
        ),
      ]);
      return { roots: [root], sinceMs: JUNE_2 };
    },
    check(report) {
      expect(grokHaikuRow(report)).toEqual({
        input: 10,
        output: 20,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 1,
      });
    },
  },
  {
    name: "contributes nothing for a child session, tagged in its summary or named by a parent's spawn, and counts the parent prompt that spawned two once",
    build(dir) {
      const root = join(dir, "sessions");
      // The parent's turn: its own call and both children's, folded in by grok.
      writeGrokUpdates(root, GROK_CWD, "sess-parent", [
        subagentSpawnedLine("2026-06-01T10:00:00Z", "sess-parent", "sess-tagged", "prompt-1"),
        subagentSpawnedLine("2026-06-01T10:00:01Z", "sess-parent", "sess-a-untagged", "prompt-1"),
        turnCompletedLine("2026-06-01T10:00:05Z", "sess-parent", "prompt-1", {
          [HAIKU]: grokUsage(30, 12, 0, 0, 3),
        }),
      ]);
      writeGrokUpdates(root, GROK_CWD, "sess-tagged", [
        turnCompletedLine("2026-06-01T10:00:02Z", "sess-tagged", "prompt-a", {
          [HAIKU]: grokUsage(20, 4),
        }),
      ]);
      writeGrokSummary(root, GROK_CWD, "sess-tagged", "subagent");
      // Sorts before its parent, so the spawn set must be gathered before the fold.
      writeGrokUpdates(root, GROK_CWD, "sess-a-untagged", [
        turnCompletedLine("2026-06-01T10:00:03Z", "sess-a-untagged", "prompt-b", {
          [HAIKU]: grokUsage(5, 6),
        }),
      ]);
      // A resumed child whose spawn sits in a log outside the roots: its tag alone hides it.
      writeGrokUpdates(root, GROK_CWD, "sess-resumed", [
        turnCompletedLine("2026-06-01T10:00:04Z", "sess-resumed", "prompt-c", {
          [HAIKU]: grokUsage(7, 8),
        }),
      ]);
      writeGrokSummary(root, GROK_CWD, "sess-resumed", "subagent_resume");
      return { roots: [root] };
    },
    check(report) {
      expect(grokHaikuRow(report)).toEqual({
        input: 30,
        output: 12,
        cacheRead: 0,
        ...NO_CACHE_CREATION,
        events: 3,
      });
    },
  },
];

// ---------- OpenCode ----------

function opencodeHaikuRow(report: UsageReport) {
  return report.byModel.get(HAIKU);
}

/** The instant most fixture rows carry. */
const OPENCODE_AT = "2026-06-01T10:00:00Z";

/** The database and its -wal (a build with persistent sidecars keeps one past the close) aged
 *  together, so the walk's identity is the aged one on every platform. */
function ageDatabase(path: string, iso: string): void {
  for (const file of [path, `${path}${SQLITE_WAL_SUFFIX}`]) {
    if (existsSync(file)) ageFile(file, iso);
  }
}

export const OPENCODE_SCENARIOS: readonly ReaderScenario<UsageReport>[] = [
  {
    name: "maps the five counts per row (the cache beside the input, the reasoning folded into the output), counts a completed compaction, skips a running one, another provider's row, and a row with no counts yet, and buckets by local day or by none",
    build(dir) {
      const db = writeOpencodeDb(join(dir, "opencode.db"), [
        userMessage("ses_a", 1, OPENCODE_AT),
        assistantMessage("ses_a", 2, OPENCODE_AT, HAIKU, opencodeUsage(10, 20, 300, 7, 4)),
        assistantMessage("ses_a", 3, "2026-06-01T10:01:00Z", HAIKU, opencodeUsage(5, 2), {
          provider: "anthropic",
        }),
        assistantMessage("ses_a", 4, "2026-06-01T10:02:00Z", HAIKU, null),
        compactionMessage("ses_a", 5, "2026-06-02T10:00:00Z", HAIKU, opencodeUsage(1000, 50)),
        compactionMessage("ses_a", 6, "2026-06-02T10:01:00Z", HAIKU, null),
        assistantMessage("ses_a", 7, "1970-01-01T00:00:00Z", HAIKU, opencodeUsage(1, 1)),
      ]);
      return { roots: [db] };
    },
    check(report) {
      expect(opencodeHaikuRow(report)).toEqual({
        input: 1011,
        output: 75,
        cacheRead: 300,
        cacheCreation: 7,
        events: 3,
      });
      expect([...report.perDay.keys()].sort()).toEqual([
        localDayKey(Date.parse(OPENCODE_AT)),
        localDayKey(Date.parse("2026-06-02T10:00:00Z")),
      ]);
      expect(undatedUsage(report).get(HAIKU)).toEqual({
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheCreation: 0,
        events: 1,
      });
    },
  },
  ...[
    { zone: "America/New_York", day: "2026-06-01" },
    { zone: "UTC", day: "2026-06-02" },
  ].map(
    ({ zone, day }): ReaderScenario<UsageReport> => ({
      name: `buckets by the user's local day in ${zone}, not the UTC day`,
      build(dir) {
        const db = writeOpencodeDb(join(dir, "opencode.db"), [
          assistantMessage("ses_a", 1, "2026-06-02T01:00:00Z", HAIKU, opencodeUsage(1, 2)),
        ]);
        return { roots: [db], timeZone: zone };
      },
      check(report) {
        expect([...report.perDay.keys()]).toEqual([day]);
      },
    }),
  ),
  {
    name: "counts a row once across two databases (a copy into a named profile's home) and a fork's copied history once, the fork's own turn on its own",
    build(dir) {
      const parent = [
        userMessage("ses_p", 1, OPENCODE_AT),
        assistantMessage("ses_p", 2, OPENCODE_AT, HAIKU, opencodeUsage(10, 20)),
      ];
      const first = writeOpencodeDb(
        join(dir, "data", "opencode.db"),
        [
          ...parent,
          ...parent.map((row) => ({
            ...row,
            id: opencodeMessageId("ses_f", row.seq),
            sessionId: "ses_f",
          })),
          assistantMessage("ses_f", 3, "2026-06-01T11:00:00Z", HAIKU, opencodeUsage(1, 2)),
        ],
        [
          {
            id: "ses_f",
            fork: { of: "ses_p", boundary: "through", messageId: opencodeMessageId("ses_p", 2) },
          },
        ],
      );
      mkdirSync(join(dir, "work"));
      const second = join(dir, "work", "opencode.db");
      copyFileSync(first, second);
      return { roots: [first, second] };
    },
    check(report) {
      expect(opencodeHaikuRow(report)).toEqual({
        input: 11,
        output: 22,
        cacheRead: 0,
        cacheCreation: 0,
        events: 2,
      });
    },
  },
  {
    name: "applies the sinceMs cutoff per row, by the row's clock, and skips a stale database by mtime",
    build(dir) {
      const fresh = writeOpencodeDb(join(dir, "fresh", "opencode.db"), [
        assistantMessage("ses_a", 1, OPENCODE_AT, HAIKU, opencodeUsage(10, 20)),
        assistantMessage("ses_a", 2, "2026-06-02T10:00:00Z", HAIKU, opencodeUsage(1, 2)),
      ]);
      const stale = writeOpencodeDb(join(dir, "stale", "opencode.db"), [
        assistantMessage("ses_b", 1, "2026-06-02T10:00:00Z", HAIKU, opencodeUsage(100, 200)),
      ]);
      ageDatabase(stale, "2026-01-01T00:00:00Z");
      return { roots: [fresh, stale], sinceMs: JUNE_2 };
    },
    check(report) {
      expect(opencodeHaikuRow(report)).toEqual({
        input: 1,
        output: 2,
        cacheRead: 0,
        cacheCreation: 0,
        events: 1,
      });
    },
  },
];
