// What would drift silently: the reader's answers that no scenario in session_scenarios.ts pins
// on its own. A tail parse resumed from a prefix must equal one whole parse (the index relies on
// it), the conversation id must never reach the stored contribution, the walk must take the one
// transcript per conversation and nothing beside it, and a long prompt must book its tier. Root
// discovery is the shared helper's (roots.test.ts).
import { appendFileSync, mkdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { must } from "../../../src/lib/errors/assert.ts";
import { parseEveryCandidate, type WalkedFile } from "../../../src/usage/contribution.ts";
import {
  parseAntigravityTail,
  parseAntigravityWhole,
  readAntigravitySessions,
  walkAntigravitySessions,
} from "../../../src/usage/transcripts/antigravity.ts";
import { expect, tempDir, test } from "../../helpers/testing.ts";
import {
  plannerLine,
  antigravityUsage as usage,
  writeBrainTranscript,
  writeTranscript,
} from "../sessions/session_lines.ts";
import { ANTIGRAVITY_SCENARIOS, scenarioNamed } from "../sessions/session_scenarios.ts";

test("readAntigravitySessions counts an unterminated final line once its LF lands", async () => {
  const scenario = scenarioNamed(
    ANTIGRAVITY_SCENARIOS,
    "does not count an unterminated final line",
  );
  const { roots, files } = scenario.build(tempDir("antigravity-sessions-"));
  scenario.check(await readAntigravitySessions(roots, undefined, undefined, parseEveryCandidate));
  appendFileSync(must(files?.[0], "the scenario builds one transcript file"), "\n");
  expect(
    (await readAntigravitySessions(roots, undefined, undefined, parseEveryCandidate)).byModel.get(
      "claude-haiku-5.5",
    ),
  ).toEqual({ input: 11, output: 22, cacheRead: 0, cacheCreation: 0, events: 2 });
});

function walkedFile(path: string): WalkedFile {
  const { size, mtimeMs } = statSync(path);
  return { path, size, mtimeMs, candidate: true, resumable: true };
}

test("parseAntigravityTail resumed from a prefix parse equals one whole parse, and no conversation id is stored", () => {
  const dir = tempDir("antigravity-sessions-");
  const lines = [
    '{"step_index":0,"type":"USER_INPUT","created_at":"2026-06-01T10:00:00Z","content":"hi"}',
    plannerLine("2026-06-01T10:00:01Z", "claude-haiku-5.5", 1, usage(10, 3, 300)),
    plannerLine("2026-06-01T10:00:02Z", "claude-haiku-5.5", 3, usage(10, 20, 300)),
    plannerLine("2026-06-02T10:00:01Z", "gemini-4-carbon", 5, usage(5, 6)),
  ];
  const wholePath = writeBrainTranscript(join(dir, "whole"), "conv-secret-id", lines);
  const whole = parseAntigravityWhole(walkedFile(wholePath));
  // Every planner step with the RAW model id (the fold canonicalizes); the conversation id and
  // step are hashed together, never stored.
  expect(whole.contribution.occurrences.map((o) => o[2])).toEqual([
    "claude-haiku-5.5",
    "claude-haiku-5.5",
    "gemini-4-carbon",
  ]);
  expect(new Set(whole.contribution.occurrences.map((o) => o[0])).size).toBe(3);
  expect(JSON.stringify(whole.contribution)).not.toContain("conv-secret-id");

  const grownPath = writeBrainTranscript(join(dir, "grown"), "conv-secret-id", lines.slice(0, 2));
  const prefix = parseAntigravityWhole(walkedFile(grownPath));
  const priorSnapshot = JSON.stringify(prefix.contribution);
  appendFileSync(grownPath, `${lines.slice(2).join("\n")}\n`);
  const tail = parseAntigravityTail(
    walkedFile(grownPath),
    prefix.parsedThrough,
    prefix.contribution,
  );
  expect(tail.contribution).toEqual(whole.contribution);
  expect(tail.parsedThrough).toBe(whole.parsedThrough);
  expect(tail.tailProbeHex).toBe(whole.tailProbeHex);
  expect(JSON.stringify(prefix.contribution)).toBe(priorSnapshot);
});

test("walkAntigravitySessions reports each conversation's transcript with its candidacy verdict, ascending by path, and nothing beside it", () => {
  const dir = tempDir("antigravity-sessions-");
  const brain = join(dir, "brain");
  const stale = writeBrainTranscript(brain, "zzz-old", ["x"]);
  const oldSec = Date.parse("2026-01-01T00:00:00Z") / 1000;
  utimesSync(stale, oldSec, oldSec);
  const fresh = writeBrainTranscript(brain, "bbb", ["x"]);
  const logs = join(brain, "bbb", ".system_generated", "logs");
  // The full transcript and the writer's chunks repeat the steps; a conversation with no logs yet
  // and a stray file in the brain are not transcripts.
  writeTranscript(logs, "transcript_full.jsonl", ["x"]);
  writeTranscript(join(logs, "chunks", "transcript"), "00000000.jsonl", ["x"]);
  mkdirSync(join(brain, "ccc-empty"), { recursive: true });
  writeFileSync(join(brain, "notes.jsonl"), "not a conversation");

  const walked = walkAntigravitySessions([brain], Date.parse("2026-06-01T00:00:00Z"));
  expect(walked.map((f) => f.path)).toEqual([fresh, stale]);
  expect(walked.map((f) => f.candidate)).toEqual([true, false]);
  expect(walked.every((f) => f.resumable)).toBe(true);
  expect(walked[0]?.size).toBe(statSync(fresh).size);
});

// The rate card's long-context tier is cut on the prompt, input plus cache reads, as the Codex
// reader books it: a step over the cut lands in the tier's sub-report too.
test("a step whose prompt (input plus cache reads) passes the long-context cut is booked in the long-context tier too", async () => {
  const brain = join(tempDir("antigravity-sessions-"), "brain");
  writeBrainTranscript(brain, "conv-a", [
    plannerLine("2026-06-01T10:00:00Z", "gpt-6-astra", 1, usage(200_000, 50, 100_000)),
    plannerLine("2026-06-01T10:01:00Z", "gpt-6-astra", 3, usage(10, 20)),
  ]);
  const report = await readAntigravitySessions([brain], undefined, "UTC", parseEveryCandidate);
  const long = { input: 200_000, output: 50, cacheRead: 100_000, cacheCreation: 0, events: 1 };
  expect(report.longContext.byModel.get("gpt-6-astra")).toEqual(long);
  expect(report.longContext.perDay.get("2026-06-01")?.get("gpt-6-astra")).toEqual(long);
  expect(report.byModel.get("gpt-6-astra")?.events).toBe(2);
});
