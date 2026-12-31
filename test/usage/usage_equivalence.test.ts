// The index may change how long `agent cost` takes, never its answer: every
// reader fixture is read three ways (no index, a cold index, a warm index) and
// the three reports must be identical. The IndexStats of each run are the
// oracle for what the index did (parsed whole, reused, tail-parsed, deleted).

import { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import { appendFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Fetch } from "../../src/lib/net/fetch.ts";
import {
  emptyIndexStats,
  type IndexStats,
  parseEveryCandidate,
  type Reconcile,
  TAIL_PROBE_BYTES,
  type UsageSource,
} from "../../src/usage/contribution.ts";
import { type CostArgs, ReconcileMeter, runCost } from "../../src/usage/cost.ts";
import { openUsageIndex, USAGE_INDEX_DB_NAME } from "../../src/usage/index.ts";
import { readAntigravitySessions } from "../../src/usage/transcripts/antigravity.ts";
import { readClaudeSessions } from "../../src/usage/transcripts/claude.ts";
import { readCodexSessions } from "../../src/usage/transcripts/codex.ts";
import { readGrokSessions } from "../../src/usage/transcripts/grok.ts";
import { readOpencodeSessions, walkOpencodeDbs } from "../../src/usage/transcripts/opencode.ts";
import { captureAllWrites } from "../helpers/output.ts";
import { expect, removeDir, tempDir, test } from "../helpers/testing.ts";
import { storedIndexPaths } from "./index/index_db.ts";
import {
  antigravityUsage,
  assistantLine,
  assistantMessage,
  claudeUsage,
  codexUsage,
  grokUsage,
  insertOpencodeMessage,
  opencodeUsage,
  plannerLine,
  sessionMeta,
  sessionRootsOf,
  tokenCount,
  turnCompletedLine,
  turnContext,
  writeBrainTranscript,
  writeGrokUpdates,
  writeOpencodeDb,
  writeRollout,
  writeTranscript,
} from "./sessions/session_lines.ts";
import {
  ANTIGRAVITY_SCENARIOS,
  CLAUDE_SCENARIOS,
  CODEX_SCENARIOS,
  GROK_SCENARIOS,
  OPENCODE_SCENARIOS,
} from "./sessions/session_scenarios.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

function trackedDir(): string {
  const dir = tempDir("usage-equivalence-");
  dirs.push(dir);
  return dir;
}

// ---------- reading three ways ----------

interface MeteredRead<T> {
  report: T;
  stats: IndexStats;
}

async function readWith<T>(
  read: (reconcile: Reconcile) => Promise<T>,
  reconcile: Reconcile,
): Promise<MeteredRead<T>> {
  const meter = new ReconcileMeter(reconcile);
  const report = await read(meter.reconcile);
  return { report, stats: meter.stats };
}

async function readIndexed<T>(
  read: (reconcile: Reconcile) => Promise<T>,
  indexDir: string,
): Promise<MeteredRead<T>> {
  const index = openUsageIndex({ dir: indexDir });
  if (index === null) throw new Error("index did not open");
  try {
    return await readWith(read, index.reconcile);
  } finally {
    index.close();
  }
}

async function assertThreeWaysAgree<T>(
  dir: string,
  read: (reconcile: Reconcile) => Promise<T>,
): Promise<T> {
  const indexDir = join(dir, "index");
  const plain = await readWith(read, parseEveryCandidate);
  const cold = await readIndexed(read, indexDir);
  const warm = await readIndexed(read, indexDir);

  expect(cold.report).toEqual(plain.report);
  expect(warm.report).toEqual(plain.report);

  // The no-index run defines the candidates and the bytes; a cold index does the
  // same work and stores it, a warm one reuses every row and reads nothing.
  const { filesSeen, filesParsedWhole: candidates, bytesRead } = plain.stats;
  expect(plain.stats).toEqual({
    ...emptyIndexStats(),
    filesSeen,
    filesParsedWhole: candidates,
    bytesRead,
  });
  expect(cold.stats).toEqual(plain.stats);
  expect(warm.stats).toEqual({ ...emptyIndexStats(), filesSeen, filesReused: candidates });
  return plain.report;
}

// Every catalog fixture, three ways; the catalog's own check on the no-index
// report is the positive control that the fixture exercised what it claims.
for (const scenario of CODEX_SCENARIOS) {
  test(`codex fixture reads the same three ways: ${scenario.name}`, async () => {
    const dir = trackedDir();
    const { roots, sinceMs, timeZone } = scenario.build(dir);
    scenario.check(
      await assertThreeWaysAgree(dir, (reconcile) =>
        readCodexSessions(roots, sinceMs, timeZone, reconcile),
      ),
    );
  });
}

for (const scenario of CLAUDE_SCENARIOS) {
  test(`claude fixture reads the same three ways: ${scenario.name}`, async () => {
    const dir = trackedDir();
    const { roots, sinceMs, timeZone } = scenario.build(dir);
    scenario.check(
      await assertThreeWaysAgree(dir, (reconcile) =>
        readClaudeSessions(roots, sinceMs, timeZone, reconcile),
      ),
    );
  });
}

for (const scenario of ANTIGRAVITY_SCENARIOS) {
  test(`antigravity fixture reads the same three ways: ${scenario.name}`, async () => {
    const dir = trackedDir();
    const { roots, sinceMs, timeZone } = scenario.build(dir);
    scenario.check(
      await assertThreeWaysAgree(dir, (reconcile) =>
        readAntigravitySessions(roots, sinceMs, timeZone, reconcile),
      ),
    );
  });
}

for (const scenario of GROK_SCENARIOS) {
  test(`grok fixture reads the same three ways: ${scenario.name}`, async () => {
    const dir = trackedDir();
    const { roots, sinceMs, timeZone } = scenario.build(dir);
    scenario.check(
      await assertThreeWaysAgree(dir, (reconcile) =>
        readGrokSessions(roots, sinceMs, timeZone, reconcile),
      ),
    );
  });
}

for (const scenario of OPENCODE_SCENARIOS) {
  test(`opencode fixture reads the same three ways: ${scenario.name}`, async () => {
    const dir = trackedDir();
    const { roots, sinceMs, timeZone } = scenario.build(dir);
    scenario.check(
      await assertThreeWaysAgree(dir, (reconcile) =>
        readOpencodeSessions(roots, sinceMs, timeZone, reconcile),
      ),
    );
  });
}

// ---------- change between runs ----------

/** The index database is opened read-only. */
function storedPaths(indexDir: string): string[] {
  return storedIndexPaths(join(indexDir, USAGE_INDEX_DB_NAME));
}

/** One source's append check, with the reader's result type tied to the event
 *  selector by the generic: a Codex selector cannot be paired with the Claude reader. */
function appendCase<T>(
  source: string,
  seed: (dir: string) => { file: string; read(reconcile: Reconcile): Promise<T>; appended: string },
  events: (report: T) => number | undefined,
): { source: string; check(dir: string): Promise<void> } {
  return {
    source,
    async check(dir) {
      const indexDir = join(dir, "index");
      const { file, read, appended } = seed(dir);
      await readIndexed(read, indexDir);

      appendFileSync(file, appended);

      const warm = await readIndexed(read, indexDir);
      expect(warm.stats.filesParsedTail).toBe(1);
      expect(warm.stats.filesParsedWhole).toBe(0);
      // The new bytes plus two probe reads: the index verifies the stored probe, then
      // the scanner seeds the next probe from the same bytes before resuming.
      expect(warm.stats.bytesRead).toBe(Buffer.byteLength(appended) + 2 * TAIL_PROBE_BYTES);
      expect(warm.report).toEqual((await readWith(read, parseEveryCandidate)).report);
      expect(events(warm.report)).toBe(2);
    },
  };
}

const APPEND_CASES = [
  appendCase(
    "claude",
    (dir) => {
      const root = join(dir, "projects");
      const file = writeTranscript(join(root, "-Users-x-proj"), "aaa.jsonl", [
        assistantLine("2026-06-01T10:00:00.000Z", "claude-opus-4-8", "msg_1", claudeUsage(10, 20)),
      ]);
      return {
        file,
        read: (reconcile) => readClaudeSessions([root], undefined, undefined, reconcile),
        appended: `${assistantLine(
          "2026-06-01T10:00:05.000Z",
          "claude-opus-4-8",
          "msg_2",
          claudeUsage(1, 2),
        )}\n`,
      };
    },
    (report) => report.byModel.get("claude-opus-4.8")?.events,
  ),
  appendCase(
    "codex",
    (dir) => {
      const root = join(dir, "sessions");
      const file = writeRollout(root, "2026-06-01", "aaa", [
        sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
        turnContext("2026-06-01T10:00:01.000Z", "gpt-5.6"),
        tokenCount("2026-06-01T10:00:05.000Z", codexUsage(10, 0, 1), codexUsage(10, 0, 1)),
      ]);
      return {
        file,
        read: (reconcile) => readCodexSessions([root], undefined, undefined, reconcile),
        appended: `${tokenCount(
          "2026-06-01T10:00:09.000Z",
          codexUsage(30, 0, 3),
          codexUsage(20, 0, 2),
        )}\n`,
      };
    },
    (report) => report.get("copilot-env")?.byModel.get("gpt-5.6")?.events,
  ),
  appendCase(
    "antigravity",
    (dir) => {
      const brain = join(dir, "brain");
      const file = writeBrainTranscript(brain, "conv-a", [
        plannerLine("2026-06-01T10:00:00Z", "claude-haiku-5.5", 1, antigravityUsage(10, 20)),
      ]);
      return {
        file,
        read: (reconcile) => readAntigravitySessions([brain], undefined, undefined, reconcile),
        appended: `${plannerLine("2026-06-01T10:00:05Z", "claude-haiku-5.5", 3, antigravityUsage(1, 2))}\n`,
      };
    },
    (report) => report.byModel.get("claude-haiku-5.5")?.events,
  ),
  appendCase(
    "grok",
    (dir) => {
      const root = join(dir, "sessions");
      const file = writeGrokUpdates(root, "/home/user/project", "sess-a", [
        turnCompletedLine("2026-06-01T10:00:00Z", "sess-a", "prompt-1", {
          "claude-haiku-5.5": grokUsage(10, 20),
        }),
      ]);
      return {
        file,
        read: (reconcile) => readGrokSessions([root], undefined, undefined, reconcile),
        appended: `${turnCompletedLine("2026-06-01T10:00:05Z", "sess-a", "prompt-2", {
          "claude-haiku-5.5": grokUsage(1, 2),
        })}\n`,
      };
    },
    (report) => report.byModel.get("claude-haiku-5.5")?.events,
  ),
];

for (const { source, check } of APPEND_CASES) {
  test(`an appended ${source} file is tail-parsed once, reading only the new bytes and the probe`, () =>
    check(trackedDir()));
}

// A database changes in place (a live writer's row lands in its -wal while the main file stands
// still), never by an append the index could resume from, so a change is parsed whole again: no
// tail parse, no probe read, the file and its -wal read as they are now, the writer still open.
test("a changed opencode database is parsed whole again, never from a tail, its live writer's row read from the -wal", async () => {
  const dir = trackedDir();
  const indexDir = join(dir, "index");
  const dbPath = writeOpencodeDb(join(dir, "opencode.db"), [
    assistantMessage("ses_1", 1, "2026-06-01T10:00:00Z", "claude-haiku-5.5", opencodeUsage(10, 20)),
  ]);
  const read = (reconcile: Reconcile) =>
    readOpencodeSessions([dbPath], undefined, undefined, reconcile);
  using writer = new Database(dbPath);
  // A build with persistent sidecars keeps a stale -wal past the fixture's close: emptied first.
  writer.run("PRAGMA wal_checkpoint(TRUNCATE)");
  await readIndexed(read, indexDir);
  const mainBefore = statSync(dbPath);

  insertOpencodeMessage(
    writer,
    assistantMessage("ses_1", 2, "2026-06-01T10:00:05Z", "claude-haiku-5.5", opencodeUsage(1, 2)),
  );

  const [walked] = walkOpencodeDbs([dbPath], undefined);
  const warm = await readIndexed(read, indexDir);
  // Both halves of the walked identity on the main file stand still: the -wal alone moved it.
  const mainAfter = statSync(dbPath);
  expect([mainAfter.size, mainAfter.mtimeMs]).toEqual([mainBefore.size, mainBefore.mtimeMs]);
  expect(warm.stats.filesParsedWhole).toBe(1);
  expect(warm.stats.filesParsedTail).toBe(0);
  expect(warm.stats.bytesRead).toBe(walked?.size);
  expect(warm.report).toEqual((await readWith(read, parseEveryCandidate)).report);
  expect(warm.report.byModel.get("claude-haiku-5.5")?.events).toBe(2);
});

test("a deleted transcript leaves the next report and the database", async () => {
  const dir = trackedDir();
  const indexDir = join(dir, "index");
  const root = join(dir, "projects");
  const proj = join(root, "-Users-x-proj");
  const kept = writeTranscript(proj, "aaa.jsonl", [
    assistantLine("2026-06-01T10:00:00.000Z", "claude-opus-4-8", "msg_1", claudeUsage(10, 20)),
  ]);
  const gone = writeTranscript(proj, "bbb.jsonl", [
    assistantLine("2026-06-01T11:00:00.000Z", "claude-fable-5", "msg_2", claudeUsage(1, 2)),
  ]);
  const read = (reconcile: Reconcile) =>
    readClaudeSessions([root], undefined, undefined, reconcile);
  const cold = await readIndexed(read, indexDir);
  expect(cold.report.byModel.has("claude-fable-5")).toBe(true);
  expect(storedPaths(indexDir)).toEqual([kept, gone]);

  rmSync(gone);

  const warm = await readIndexed(read, indexDir);
  expect(warm.stats.filesDeleted).toBe(1);
  expect(warm.stats.filesReused).toBe(1);
  expect(warm.report.byModel.has("claude-fable-5")).toBe(false);
  expect(warm.report).toEqual((await readWith(read, parseEveryCandidate)).report);
  expect(storedPaths(indexDir)).toEqual([kept]);
});

// ---------- the whole command ----------

/** Never fetched for real: pricedFetch answers under it. */
const PRICE_URL = "https://pricing.example/models";

/** A fetch serving one priced model per source so the JSON carries dollar amounts too. */
const pricedFetch = ((): Promise<Response> =>
  Promise.resolve(
    new Response(
      JSON.stringify({
        data: [
          {
            id: "anthropic/claude-opus-4.8",
            pricing: { prompt: "0.000015", completion: "0.000075" },
          },
          { id: "openai/gpt-5.6", pricing: { prompt: "0.00000125", completion: "0.00001" } },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ),
  )) as Fetch;

async function costJson(
  args: Pick<CostArgs, "index">,
  roots: Partial<Record<UsageSource, string[]>>,
): Promise<Record<string, unknown>> {
  const out = await captureAllWrites(() =>
    runCost(
      { json: true, perDay: true, pricingUrl: PRICE_URL, ...args },
      { fetchImpl: pricedFetch, sessionRoots: sessionRootsOf(roots) },
    ),
  );
  const payload: unknown = JSON.parse(out.slice(out.indexOf("{")));
  if (typeof payload !== "object" || payload === null) throw new Error("no JSON payload");
  return payload as Record<string, unknown>;
}

test("agent cost --json is identical without the index, cold, and warm, except runtime", async () => {
  const dir = trackedDir();
  const savedHome = process.env.COPILOT_API_HOME;
  process.env.COPILOT_API_HOME = join(dir, "copilot-api");
  try {
    const codexRoot = join(dir, "sessions");
    writeRollout(codexRoot, "2026-06-01", "aaa", [
      sessionMeta("2026-06-01T10:00:00.000Z", "aaa", { provider: "copilot-env" }),
      turnContext("2026-06-01T10:00:01.000Z", "gpt-5.6"),
      tokenCount("2026-06-01T10:00:05.000Z", codexUsage(100, 40, 20), codexUsage(100, 40, 20)),
    ]);
    const claudeRoot = join(dir, "projects");
    writeTranscript(join(claudeRoot, "-Users-x-proj"), "aaa.jsonl", [
      assistantLine(
        "2026-06-01T10:00:00.000Z",
        "claude-opus-4-8",
        "msg_1",
        claudeUsage(10, 20, 300, 40),
      ),
    ]);
    const brain = join(dir, "brain");
    writeBrainTranscript(brain, "conv-a", [
      plannerLine("2026-06-01T10:00:00Z", "claude-opus-4.8", 1, antigravityUsage(10, 20, 300)),
    ]);
    const grokRoot = join(dir, "grok-sessions");
    writeGrokUpdates(grokRoot, "/home/user/project", "sess-a", [
      turnCompletedLine("2026-06-01T10:00:00Z", "sess-a", "prompt-1", {
        "claude-opus-4.8": grokUsage(10, 20, 300, 40, 2),
      }),
    ]);
    const opencodeDb = writeOpencodeDb(join(dir, "opencode", "opencode.db"), [
      assistantMessage(
        "ses_1",
        1,
        "2026-06-01T10:00:00Z",
        "claude-opus-4.8",
        opencodeUsage(10, 20, 300, 40),
      ),
    ]);
    const roots = {
      codex: [codexRoot],
      claude: [claudeRoot],
      antigravity: [brain],
      grok: [grokRoot],
      opencode: [opencodeDb],
    };

    const plain = await costJson({ index: "none" }, roots);
    const cold = await costJson({}, roots);
    const warm = await costJson({}, roots);

    const withoutRuntime = (payload: Record<string, unknown>) => {
      const { runtime: _runtime, ...rest } = payload;
      return rest;
    };
    expect(withoutRuntime(cold)).toEqual(withoutRuntime(plain));
    expect(withoutRuntime(warm)).toEqual(withoutRuntime(plain));
    // Last key by contract: its `total` is stamped after everything else is built.
    for (const payload of [plain, cold, warm]) {
      expect(Object.keys(payload).at(-1)).toBe("runtime");
    }
    // The three reports came from three different paths, not one: the warm run
    // reused every row where the others parsed.
    const runtimeOf = (payload: Record<string, unknown>) =>
      payload.runtime as { indexed: boolean; index: IndexStats };
    expect(runtimeOf(plain).indexed).toBe(false);
    expect(runtimeOf(warm).index.filesReused).toBe(5);
    expect(runtimeOf(warm).index.bytesRead).toBe(0);
  } finally {
    process.env.COPILOT_API_HOME = savedHome;
  }
});
