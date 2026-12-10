// What no scenario in session_scenarios.ts pins on its own: a tail parse resumed from a prefix
// equals one whole parse (the spawns of the prefix included), no prompt id reaches the stored
// contribution, the walk takes one updates log per session directory and nothing beside it, the
// child tag is read at fold time, the long-context tier is cut on a turn's mean whole prompt per
// call, and the roots are every grok home's sessions directory, the named profiles' included.
import { appendFileSync, mkdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { grokProfileHome } from "../../../src/harness/grok/paths.ts";
import { profileHome } from "../../../src/store/paths.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import type { FileRecord, GrokContribution, WalkedFile } from "../../../src/usage/contribution.ts";
import { dayKeyIn } from "../../../src/usage/day_key.ts";
import {
  discoverGrokSessionRoots,
  foldGrok,
  grokSessionRootCandidates,
  parseGrokTail,
  parseGrokWhole,
  walkGrokSessions,
} from "../../../src/usage/transcripts/grok.ts";
import type { UsageReport } from "../../../src/usage/usage.ts";
import { envSnapshot } from "../../helpers/env.ts";
import { expect, tempDir, test } from "../../helpers/testing.ts";
import {
  grokUpdateLine,
  subagentSpawnedLine,
  turnCompletedLine,
  grokUsage as usage,
  writeGrokSummary,
  writeGrokUpdates,
  writeTranscript,
} from "../sessions/session_lines.ts";

const CWD = "/home/user/project";

/** Every candidate parsed whole, then folded: the no-index read. */
function readGrok(roots: string[], sinceMs?: number, timeZone?: string): UsageReport {
  const records: FileRecord<GrokContribution>[] = [];
  for (const file of walkGrokSessions(roots, sinceMs)) {
    if (!file.candidate) continue;
    records.push({ path: file.path, contribution: parseGrokWhole(file).contribution });
  }
  return foldGrok(records, sinceMs, dayKeyIn(timeZone));
}

function walkedFile(path: string): WalkedFile {
  const { size, mtimeMs } = statSync(path);
  return { path, size, mtimeMs, candidate: true, resumable: true };
}

test("parseGrokTail resumed from a prefix parse equals one whole parse, the prefix's spawn kept, and no id is stored", () => {
  const dir = tempDir("grok-sessions-");
  const lines = [
    grokUpdateLine("2026-06-01T10:00:00Z", "sess-secret-id", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "hi" },
    }),
    subagentSpawnedLine(
      "2026-06-01T10:00:00Z",
      "sess-secret-id",
      "child-secret-id",
      "prompt-secret-1",
    ),
    turnCompletedLine("2026-06-01T10:00:01Z", "sess-secret-id", "prompt-secret-1", {
      "claude-haiku-5.5": usage(10, 3, 300),
    }),
    turnCompletedLine("2026-06-01T10:00:02Z", "sess-secret-id", "prompt-secret-2", {
      "claude-haiku-5.5": usage(10, 20, 300),
    }),
    turnCompletedLine("2026-06-02T10:00:01Z", "sess-secret-id", "prompt-secret-3", {
      "gpt-6-astra-2027-01-15": usage(5, 6),
    }),
  ];
  const wholePath = writeGrokUpdates(join(dir, "whole"), CWD, "sess-secret-id", lines);
  const whole = parseGrokWhole(walkedFile(wholePath));
  // Every turn with the RAW model id (the fold canonicalizes); the prompt and model are hashed
  // together, never stored.
  expect(whole.contribution.occurrences.map((o) => o[2])).toEqual([
    "claude-haiku-5.5",
    "claude-haiku-5.5",
    "gpt-6-astra-2027-01-15",
  ]);
  expect(new Set(whole.contribution.occurrences.map((o) => o[0])).size).toBe(3);
  expect(whole.contribution.spawned).toHaveLength(1);
  expect(JSON.stringify(whole.contribution)).not.toContain("secret");

  const grownPath = writeGrokUpdates(join(dir, "grown"), CWD, "sess-secret-id", lines.slice(0, 3));
  const prefix = parseGrokWhole(walkedFile(grownPath));
  const priorSnapshot = JSON.stringify(prefix.contribution);
  appendFileSync(grownPath, `${lines.slice(3).join("\n")}\n`);
  const tail = parseGrokTail(walkedFile(grownPath), prefix.parsedThrough, prefix.contribution);
  expect(tail.contribution).toEqual(whole.contribution);
  expect(tail.parsedThrough).toBe(whole.parsedThrough);
  expect(tail.tailProbeHex).toBe(whole.tailProbeHex);
  expect(JSON.stringify(prefix.contribution)).toBe(priorSnapshot);
});

test("walkGrokSessions reports each session's updates log with its candidacy verdict, ascending by path, and nothing beside it", () => {
  const dir = tempDir("grok-sessions-");
  const root = join(dir, "sessions");
  const stale = writeGrokUpdates(root, CWD, "zzz-old", ["x"]);
  const oldSec = Date.parse("2026-01-01T00:00:00Z") / 1000;
  utimesSync(stale, oldSec, oldSec);
  const fresh = writeGrokUpdates(root, CWD, "bbb", ["x"]);
  const session = join(fresh, "..");
  // The session's other files repeat or index the turns; a session with no log yet, the prompt
  // history beside the session directories, the search index and a stray file at the root are
  // not logs.
  for (const name of ["usage.json", "summary.json", "chat_history.jsonl", "events.jsonl"]) {
    writeFileSync(join(session, name), "{}");
  }
  for (const name of ["updates.jsonl.lock", "usage.json.lock"]) {
    writeFileSync(join(session, name), "");
  }
  writeTranscript(join(session, "terminal"), "call-1.log", ["x"]);
  mkdirSync(join(root, encodeURIComponent(CWD), "ccc-empty"), { recursive: true });
  writeFileSync(join(root, encodeURIComponent(CWD), "prompt_history.jsonl"), "x\n");
  for (const name of ["session_search.sqlite", "session_search.sqlite-wal", "notes.jsonl"]) {
    writeFileSync(join(root, name), "x");
  }

  const roots = discoverGrokSessionRoots([root, join(dir, "absent", "sessions")]);
  expect(roots).toEqual([root]);
  const walked = walkGrokSessions(roots, Date.parse("2026-06-01T00:00:00Z"));
  expect(walked.map((f) => f.path)).toEqual([fresh, stale]);
  expect(walked.map((f) => f.candidate)).toEqual([true, false]);
});

// A named profile's grok home holds its own sessions, and the store knows a profile by its slot or
// by its daemon home on disk alone (allProfileNames), so a half-created profile's sessions are
// swept too; the default profile's home is GROK_HOME when the shell exports one.
test("grokSessionRootCandidates names the sessions directory of the default home and of every named profile the store knows", () => {
  const restore = envSnapshot();
  const dir = tempDir("grok-sessions-");
  try {
    process.env.COPILOT_ENV_ROOT_HOME = join(dir, "root-home");
    process.env.GROK_HOME = join(dir, "grok-home");
    mkdirSync(profileHome(parseProfileName("work")), { recursive: true });
    expect(grokSessionRootCandidates()).toEqual([
      join(dir, "grok-home", "sessions"),
      join(grokProfileHome(parseProfileName("work")), "sessions"),
    ]);
  } finally {
    restore();
  }
});

// The index keys a row by the log's size and mtime, which a summary.json written or repaired later
// never changes, so the fold must read the tag from the directory each time, never from the row.
test("a summary.json that tags the session a subagent's after its log was parsed still hides it", () => {
  const root = join(tempDir("grok-sessions-"), "sessions");
  const log = writeGrokUpdates(root, CWD, "sess-late-tag", [
    turnCompletedLine("2026-06-01T10:00:00Z", "sess-late-tag", "prompt-1", {
      "claude-haiku-5.5": usage(10, 20),
    }),
  ]);
  const parsed = parseGrokWhole(walkedFile(log));
  const records = [{ path: log, contribution: parsed.contribution }];
  expect(
    foldGrok(records, undefined, dayKeyIn("UTC")).byModel.get("claude-haiku-5.5")?.events,
  ).toBe(1);
  writeGrokSummary(root, CWD, "sess-late-tag", "subagent");
  expect(foldGrok(records, undefined, dayKeyIn("UTC")).byModel.size).toBe(0);
});

// The log sums a turn's calls, so the tier is cut on the mean whole prompt (input, cache reads,
// and cache writes) per call: a one-call turn two cache-write tokens over the cut lands in the
// tier's sub-report, the same turn without them does not, and a two-call turn whose sum alone is
// over it does not.
test("the long-context tier is cut on a turn's mean whole prompt per call, cache writes included, never on the turn's sum", () => {
  const root = join(tempDir("grok-sessions-"), "sessions");
  writeGrokUpdates(root, CWD, "sess-a", [
    turnCompletedLine("2026-06-01T10:00:00Z", "sess-a", "prompt-1", {
      "gpt-6-astra": usage(271_999, 50, 0, 2),
    }),
    turnCompletedLine("2026-06-01T10:01:00Z", "sess-a", "prompt-2", {
      "gpt-6-astra": usage(271_999, 60),
    }),
    turnCompletedLine("2026-06-01T10:02:00Z", "sess-a", "prompt-3", {
      "gpt-6-astra": usage(200_000, 70, 100_000, 0, 2),
    }),
  ]);
  const report = readGrok([root], undefined, "UTC");
  const long = { input: 271_999, output: 50, cacheRead: 0, cacheCreation: 2, events: 1 };
  expect(report.longContext.byModel.get("gpt-6-astra")).toEqual(long);
  expect(report.longContext.perDay.get("2026-06-01")?.get("gpt-6-astra")).toEqual(long);
  expect(report.byModel.get("gpt-6-astra")?.events).toBe(4);
});
