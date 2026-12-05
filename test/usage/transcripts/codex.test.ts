import {
  appendFileSync,
  mkdirSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { must } from "../../../src/lib/errors/assert.ts";
import { errMessage } from "../../../src/lib/errors/error.ts";
import { dedupKey, parseEveryCandidate, type WalkedFile } from "../../../src/usage/contribution.ts";
import { dayKeyIn } from "../../../src/usage/day_key.ts";
import { estimateCost, type PricingTier, withGitHubRates } from "../../../src/usage/pricing.ts";
import {
  discoverCodexSessionRoots,
  foldCodex,
  parseCodexTail,
  parseCodexWhole,
  readCodexSessions,
  walkCodexSessions,
} from "../../../src/usage/transcripts/codex.ts";
import { captureAllWrites } from "../../helpers/output.ts";
import { expect, tempDir, test } from "../../helpers/testing.ts";
import {
  rolloutLine,
  sessionMeta,
  tokenCount,
  turnContext,
  codexUsage as usage,
  writeRollout,
} from "../sessions/session_lines.ts";
import { CODEX_SCENARIOS, scenarioNamed } from "../sessions/session_scenarios.ts";

test("readCodexSessions counts an unterminated final line once its LF lands", async () => {
  const scenario = scenarioNamed(CODEX_SCENARIOS, "does not count an unterminated final line");
  const { roots, files } = scenario.build(tempDir("codex-sessions-"));
  scenario.check(await readCodexSessions(roots, undefined, undefined, parseEveryCandidate));
  appendFileSync(must(files?.[0], "the scenario builds one transcript file"), "\n");
  expect(
    (await readCodexSessions(roots, undefined, undefined, parseEveryCandidate))
      .get("copilot-env")
      ?.byModel.get("gpt-5.6"),
  ).toEqual({
    input: 30,
    output: 3,
    cacheRead: 0,
    cacheCreation: 0,
    events: 2,
  });
});

test("readCodexSessions warns about a corrupt archive and still counts the valid ones", async () => {
  const root = join(tempDir("codex-sessions-"), "archived_sessions");
  mkdirSync(root, { recursive: true });
  const lines = [
    sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
    turnContext("2026-06-01T10:00:01.000Z", "gpt-5.6"),
    tokenCount("2026-06-01T10:00:05.000Z", usage(100, 0, 10), usage(100, 0, 10)),
  ];
  writeFileSync(
    join(root, "rollout-2026-06-01T01-00-00-aaa.jsonl.zst"),
    zstdCompressSync(Buffer.from(`${lines.join("\n")}\n`)),
  );
  const corrupt = join(root, "rollout-2026-06-01T02-00-00-bbb.jsonl.zst");
  writeFileSync(corrupt, "not zstd at all");

  let byProvider: Awaited<ReturnType<typeof readCodexSessions>> | undefined;
  const output = await captureAllWrites(async () => {
    byProvider = await readCodexSessions([root], undefined, undefined, parseEveryCandidate);
  });
  expect(output).toContain(`could not read ${corrupt} (`);
  expect([...(byProvider?.keys() ?? [])]).toEqual(["copilot-env"]);
  expect(byProvider?.get("copilot-env")?.byModel.get("gpt-5.6")).toEqual({
    input: 100,
    output: 10,
    cacheRead: 0,
    cacheCreation: 0,
    events: 1,
  });
});

test("walkCodexSessions under a NaN cutoff keeps every file a candidate", () => {
  // A NaN cutoff fails every comparison, so no file is skipped by its date.
  const { roots } = scenarioNamed(
    CODEX_SCENARIOS,
    "under a NaN cutoff counts nothing, as before",
  ).build(tempDir("codex-sessions-"));
  expect(walkCodexSessions(roots, Number.NaN).map((f) => f.candidate)).toEqual([true]);
});

test("discoverCodexSessionRoots dedupes farm symlinks by realpath", () => {
  const dir = tempDir("codex-sessions-");
  const shared = join(dir, "dot-codex");
  mkdirSync(join(shared, "sessions"), { recursive: true });
  mkdirSync(join(shared, "archived_sessions"), { recursive: true });
  const farmHome = join(shared, "hosts", "some-host");
  mkdirSync(farmHome, { recursive: true });
  // Farm homes link their session dirs back into the shared home ("junction"
  // keeps this working on Windows; POSIX ignores the type argument).
  symlinkSync(join(shared, "sessions"), join(farmHome, "sessions"), "junction");

  const roots = discoverCodexSessionRoots([shared, farmHome]);
  expect(roots.sort()).toEqual([join(shared, "archived_sessions"), join(shared, "sessions")]);
});

function walkedFile(path: string): WalkedFile {
  const { size, mtimeMs } = statSync(path);
  return { path, size, mtimeMs, candidate: true, resumable: !path.endsWith(".zst") };
}

test("parseCodexTail resumed from a prefix parse equals one whole parse", () => {
  const dir = tempDir("codex-sessions-");
  const lines = [
    sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env", forkedFrom: "p" }),
    turnContext("2026-06-01T10:00:01.000Z", "gpt-5.6"),
    tokenCount("2026-06-01T10:00:05.000Z", usage(100, 40, 20), usage(100, 40, 20)),
    turnContext("2026-06-01T10:00:06.000Z", "claude-haiku-4-5-20251001"),
    tokenCount("2026-06-01T10:00:09.000Z", usage(300, 40, 50), usage(200, 0, 30)),
    tokenCount("2026-06-01T10:00:19.000Z", usage(500, 40, 70), usage(200, 0, 20)),
  ];
  const wholePath = writeRollout(join(dir, "whole"), "2026-06-01", "aaa", lines);
  const whole = parseCodexWhole(walkedFile(wholePath));
  expect(whole.contribution.events.length).toBe(3);
  // The contribution keeps the RAW ids (state and per event); the fold canonicalizes.
  expect(whole.contribution.state.model).toBe("claude-haiku-4-5-20251001");
  expect(whole.contribution.events.map((e) => e[2])).toEqual([
    "gpt-5.6",
    "claude-haiku-4-5-20251001",
    "claude-haiku-4-5-20251001",
  ]);

  const grownPath = writeRollout(join(dir, "grown"), "2026-06-01", "aaa", lines.slice(0, 3));
  const prefix = parseCodexWhole(walkedFile(grownPath));
  const priorSnapshot = JSON.stringify(prefix.contribution);
  appendFileSync(grownPath, `${lines.slice(3).join("\n")}\n`);
  const tail = parseCodexTail(walkedFile(grownPath), prefix.parsedThrough, prefix.contribution);
  expect(tail.contribution).toEqual(whole.contribution);
  expect(tail.parsedThrough).toBe(whole.parsedThrough);
  expect(tail.tailProbeHex).toBe(whole.tailProbeHex);
  // The prior the index handed over is untouched.
  expect(JSON.stringify(prefix.contribution)).toBe(priorSnapshot);
});

test("walkCodexSessions reports every rollout with its candidacy verdict, in fold order", () => {
  const dir = tempDir("codex-sessions-");
  const live = join(dir, "sessions");
  const archived = join(dir, "archived_sessions");
  mkdirSync(archived, { recursive: true });
  const stale = writeRollout(live, "2026-01-01", "old", ["x"]);
  const oldMs = Date.parse("2026-01-01T02:00:00Z") / 1000;
  utimesSync(stale, oldMs, oldMs);
  const kept = writeRollout(live, "2026-06-01", "aaa", ["x"]);
  const twin = join(archived, "rollout-2026-06-01T01-00-00-aaa.jsonl.zst");
  writeFileSync(twin, zstdCompressSync(Buffer.from("x\n")));
  const archivedOnly = join(archived, "rollout-2026-06-01T02-00-00-bbb.jsonl.zst");
  writeFileSync(archivedOnly, zstdCompressSync(Buffer.from("x\n")));
  writeFileSync(join(live, "notes.txt"), "not a rollout");

  const walked = walkCodexSessions([live, archived], Date.parse("2026-06-01T00:00:00Z"));
  expect(walked.map((f) => basename(f.path))).toEqual(
    [stale, kept, twin, archivedOnly].map((p) => basename(p)),
  );
  expect(walked.map((f) => [f.candidate, f.resumable])).toEqual([
    [false, true], // stale by name and mtime
    [true, true], // the live copy wins
    [false, false], // its compressed twin is demoted
    [true, false], // an archive without a live twin is parsed
  ]);
  const kept0 = must(walked[1], "the walk lists the live copy second");
  expect(kept0.size).toBe(statSync(kept).size);
  expect(kept0.mtimeMs).toBe(statSync(kept).mtimeMs);
});

// File symlinks need a privilege on Windows that CI runners do not always hold.
test.skipIf(process.platform === "win32")(
  "walkCodexSessions warns about a rollout it cannot stat and leaves it out",
  async () => {
    const dir = tempDir("codex-sessions-");
    const root = join(dir, "sessions");
    const kept = writeRollout(root, "2026-06-01", "aaa", ["x"]);
    const dangling = join(root, "rollout-2026-06-01T02-00-00-bbb.jsonl");
    symlinkSync(join(dir, "gone.jsonl"), dangling, "file");

    let statError = "";
    try {
      statSync(dangling);
    } catch (e) {
      statError = errMessage(e);
    }

    let walked: WalkedFile[] = [];
    const output = await captureAllWrites(async () => {
      walked = walkCodexSessions([root], undefined);
    });
    expect(walked.map((f) => f.path)).toEqual([kept]);
    expect(output).toContain(`could not read ${dangling} (${statError}).`);
  },
);

test("foldCodex books a request over 272K prompt tokens as long-context and one at exactly 272K as not", () => {
  const dir = tempDir("codex-sessions-");
  // GitHub's boundary: a prompt of 272,000 tokens is default-tier, 272,001 is long-context.
  const at = 272_000;
  const cached = 100_000;
  const path = writeRollout(join(dir, "s"), "2026-06-01", "aaa", [
    sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
    turnContext("2026-06-01T10:00:01.000Z", "gpt-6-astra"),
    // Codex's input_tokens INCLUDES the cached part: the whole of it is the prompt the tier cuts on.
    tokenCount("2026-06-01T10:00:05.000Z", usage(at, cached, 10), usage(at, cached, 10)),
    tokenCount(
      "2026-06-01T10:00:09.000Z",
      usage(2 * at + 1, 2 * cached, 20),
      usage(at + 1, cached, 10),
    ),
  ]);
  const { contribution } = parseCodexWhole(walkedFile(path));
  const report = must(
    foldCodex([{ path, contribution }], undefined, dayKeyIn("UTC")).get("copilot-env"),
    "the rollout's provider is copilot-env",
  );
  const flat = { input: at - cached, output: 10, cacheRead: cached, cacheCreation: 0, events: 1 };
  const long = { ...flat, input: at + 1 - cached };
  expect(report.byModel.get("gpt-6-astra")).toEqual({
    ...flat,
    input: flat.input + long.input,
    output: 20,
    cacheRead: 2 * cached,
    events: 2,
  });
  expect(report.longContext.byModel.get("gpt-6-astra")).toEqual(long);
  expect(report.longContext.perDay.get("2026-06-01")?.get("gpt-6-astra")).toEqual(long);

  // Priced: the first request at astra's list rate, the second at the card's long-context tier
  // (20/75/2).
  const pricing = withGitHubRates(
    new Map<string, PricingTier>([
      ["openai/gpt-6-astra", { input: 10, output: 50, cacheRead: 1, cacheCreation: 12.5 }],
    ]),
    {
      rates: new Map(),
      longContext: new Map([
        [
          "openai/gpt-6-astra",
          {
            promptTokens: 272_000,
            tier: { input: 20, output: 75, cacheRead: 2, cacheCreation: 25 },
          },
        ],
      ]),
      unmapped: [],
    },
    { source: "fetched", fetchedAtMs: Date.parse("2026-06-01T00:00:00.000Z") },
  );
  const cost = estimateCost(report, pricing).perModel["gpt-6-astra"];
  const perMillion = 1e-6;
  expect(cost?.estimatedCostUsd).toBeCloseTo(
    (flat.input * 10 + 10 * 50 + cached * 1) * perMillion +
      (long.input * 20 + 10 * 75 + cached * 2) * perMillion,
    10,
  );
});

test("parseCodexWhole honours session_meta until an id is known, then ignores later ones", () => {
  const dir = tempDir("codex-sessions-");
  const path = writeRollout(join(dir, "s"), "2026-06-01", "aaa", [
    // No id: the gate stays open, so the NEXT meta line still applies.
    rolloutLine("2026-06-01T10:00:00.000Z", "session_meta", { model_provider: "first" }),
    tokenCount("2026-06-01T10:00:01.000Z", usage(1, 0, 1), usage(1, 0, 1)),
    sessionMeta("2026-06-01T10:00:02.000Z", "aaa", { provider: "second", forkedFrom: "p" }),
    tokenCount("2026-06-01T10:00:03.000Z", usage(3, 0, 3), usage(2, 0, 2)),
    // Id known: a third meta changes nothing.
    sessionMeta("2026-06-01T10:00:04.000Z", "zzz", { provider: "third" }),
    tokenCount("2026-06-01T10:00:05.000Z", usage(6, 0, 6), usage(3, 0, 3)),
  ]);
  const { contribution } = parseCodexWhole(walkedFile(path));
  const { state, events } = contribution;
  expect(events.map((e) => e[1])).toEqual(["first", "second", "second"]);
  expect(state.provider).toBe("second");
  expect(state.sessionIdHash).toBe(dedupKey("aaa"));
  expect(state.fork).toEqual({ parentHash: dedupKey("p"), knownAfter: 1 });
  expect(state.metaTsMs).toBe(Date.parse("2026-06-01T10:00:02.000Z"));

  // The fold applies the fork rules from the event the fork was learned before: the
  // first count (before the meta) was an ordinary turn, the second (1 s after the
  // meta, parent unscanned) is the copied prefix, the third (3 s after) is a turn.
  const folded = foldCodex([{ path, contribution }], undefined, dayKeyIn("UTC"));
  expect([...folded.keys()]).toEqual(["first", "second"]);
  expect(folded.get("first")?.byModel.get("unknown")).toEqual({
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheCreation: 0,
    events: 1,
  });
  expect(folded.get("second")?.byModel.get("unknown")).toEqual({
    input: 3,
    output: 3,
    cacheRead: 0,
    cacheCreation: 0,
    events: 1,
  });
});
