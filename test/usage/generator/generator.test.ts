// The generator's one smoke: one seed writes the pinned bytes on every OS, and the readers
// return exactly what an adversarial tree's ledger planted (per provider, canonical model,
// UTC day); a raised snapshot, an extra count, and a moved timestamp each break that match.
import { readFileSync, writeFileSync } from "node:fs";
import { zstdDecompressSync } from "node:zlib";
import { must } from "../../../src/lib/errors/assert.ts";
import { MILLISECONDS_PER_DAY } from "../../../src/lib/time/time.ts";
import { parseEveryCandidate } from "../../../src/usage/contribution.ts";
import {
  discoverCodexSessionRoots,
  readCodexSessions,
} from "../../../src/usage/transcripts/codex.ts";
import {
  TRANSCRIPT_SOURCE_IDS,
  TRANSCRIPT_SOURCES,
  type TranscriptSourceId,
} from "../../../src/usage/transcripts/sources.ts";
import type { ReadonlyUsageTotals } from "../../../src/usage/usage.ts";
import { expect, tempDir, test } from "../../helpers/testing.ts";
import { canonicalLedger, type GeneratedTree, generateUsageTree, treeSha256 } from "./generator.ts";

const PINNED_CORPUS_DIGEST = "2f92ec77d6e39297520559570fd0f1285c1705398671cd8be65dc2d73de75d96";

/** The readers' reports over the tree: Codex's by provider, each transcript source's through the
 *  registry's own reader over the roots the tree wrote (both agy brains: the IDE copy counts once). */
async function readBack(tree: GeneratedTree): Promise<{
  codex: Map<string, ReadonlyUsageTotals>;
  transcripts: Record<TranscriptSourceId, ReadonlyUsageTotals>;
}> {
  const transcripts = {} as Record<TranscriptSourceId, ReadonlyUsageTotals>;
  for (const id of TRANSCRIPT_SOURCE_IDS) {
    transcripts[id] = await TRANSCRIPT_SOURCES[id].read(
      tree.readerRoots[id],
      undefined,
      parseEveryCandidate,
      undefined,
      "UTC",
    );
  }
  return {
    codex: await readCodexSessions(
      discoverCodexSessionRoots([tree.codexRoot]),
      undefined,
      "UTC",
      parseEveryCandidate,
    ),
    transcripts,
  };
}

function byModel(report: ReadonlyUsageTotals): Record<string, unknown> {
  return Object.fromEntries([...report.byModel].sort(([a], [b]) => a.localeCompare(b)));
}

function perDay(report: ReadonlyUsageTotals): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    [...report.perDay]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, models]) => [
        day,
        Object.fromEntries([...models].sort(([a], [b]) => a.localeCompare(b))),
      ]),
  );
}

function textOf(file: string): string {
  const raw = readFileSync(file);
  return file.endsWith(".zst") ? zstdDecompressSync(raw).toString("utf8") : raw.toString("utf8");
}

/** Every report of a tree equals its ledger, roll-up and per-day split alike. */
function expectLedgerMatch(tree: GeneratedTree, got: Awaited<ReturnType<typeof readBack>>): void {
  expect([...got.codex.keys()].sort()).toEqual([...tree.expected.codex.keys()].sort());
  for (const [provider, expected] of tree.expected.codex) {
    const report = must(got.codex.get(provider), "readBack reports every ledger provider");
    expect(byModel(report)).toEqual(byModel(canonicalLedger(expected)));
    expect(perDay(report)).toEqual(perDay(canonicalLedger(expected)));
  }
  for (const id of TRANSCRIPT_SOURCE_IDS) {
    expect(byModel(got.transcripts[id]), id).toEqual(byModel(canonicalLedger(tree.expected[id])));
    expect(perDay(got.transcripts[id]), id).toEqual(perDay(canonicalLedger(tree.expected[id])));
  }
}

/** The JSONL lines of the first file of `source` whose text carries `needle`. */
function linesOf(tree: GeneratedTree, source: "codex" | "claude", needle: string) {
  const file = must(
    tree.files.find((f) => f.source === source && textOf(f.path).includes(needle)),
    `a ${source} file carries ${needle}`,
  );
  const lines = readFileSync(file.path, "utf8")
    .split("\n")
    .filter((l) => l !== "");
  const at = lines.findIndex((l) => l.includes(needle));
  return { file, lines, at, line: must(lines[at], "the file was chosen for carrying the needle") };
}

test("generateUsageTree writes the pinned bytes, and the readers return exactly its ledger", async () => {
  // The cross-OS pin: one seed, one digest over every file's relative path and bytes (treeSha256,
  // the goldens' own recipe).
  const pinnedRoot = tempDir("usage-fixtures-");
  const pinned = await generateUsageTree({ root: pinnedRoot, mb: 1, seed: 7, days: 5 });
  expect(treeSha256(pinned)).toBe(PINNED_CORPUS_DIGEST);

  // The drift canary: an adversarial tree (forks, an archived duplicate, repeated counts,
  // resumes, a torn tail, pasted needles) reads back as exactly what the ledger booked,
  // with more than one day and more than one provider in play.
  const tree = await generateUsageTree({
    root: tempDir("usage-fixtures-"),
    mb: 5,
    seed: 20260904,
  });
  expect(discoverCodexSessionRoots([tree.codexRoot]).length).toBe(2);
  const got = await readBack(tree);
  expectLedgerMatch(tree, got);
  expect([...got.codex.values()].some((r) => r.perDay.size > 1)).toBe(true);
  expect(got.transcripts.claude.perDay.size).toBeGreaterThan(1);

  // The oracle bites, three ways, on a plain tree: a raised Claude snapshot and an extra
  // Codex count move the roll-ups; a message moved a day later leaves the roll-up alone
  // and moves the per-day split.
  const plain = await generateUsageTree({
    root: tempDir("usage-fixtures-"),
    mb: 2,
    seed: 11,
    adversarial: false,
  });
  expectLedgerMatch(plain, await readBack(plain));
  const claude = linesOf(plain, "claude", '"type":"assistant"');
  const raised = JSON.parse(claude.line) as {
    message: { usage: { output_tokens: number } };
  };
  raised.message.usage.output_tokens += 1_000;
  writeFileSync(claude.file.path, `${[...claude.lines, JSON.stringify(raised)].join("\n")}\n`);
  const codex = linesOf(plain, "codex", '"token_count"');
  const extra = JSON.parse(codex.line) as {
    payload: { info: { total_token_usage: { total_tokens: number } } };
  };
  extra.payload.info.total_token_usage.total_tokens += 1;
  writeFileSync(codex.file.path, `${[...codex.lines, JSON.stringify(extra)].join("\n")}\n`);
  const tampered = await readBack(plain);
  expect(byModel(tampered.transcripts.claude)).not.toEqual(
    byModel(canonicalLedger(plain.expected.claude)),
  );
  expect(
    [...plain.expected.codex].some(
      ([provider, expected]) =>
        JSON.stringify(byModel(must(tampered.codex.get(provider), "a ledger provider"))) !==
        JSON.stringify(byModel(canonicalLedger(expected))),
    ),
  ).toBe(true);

  const shifted = await generateUsageTree({
    root: tempDir("usage-fixtures-"),
    mb: 2,
    seed: 11,
    adversarial: false,
  });
  const target = linesOf(shifted, "claude", '"type":"assistant"');
  const moved = JSON.parse(target.line) as { timestamp: string };
  moved.timestamp = new Date(Date.parse(moved.timestamp) + MILLISECONDS_PER_DAY).toISOString();
  target.lines[target.at] = JSON.stringify(moved);
  writeFileSync(target.file.path, `${target.lines.join("\n")}\n`);
  const day = await readBack(shifted);
  expect(byModel(day.transcripts.claude)).toEqual(
    byModel(canonicalLedger(shifted.expected.claude)),
  );
  expect(perDay(day.transcripts.claude)).not.toEqual(
    perDay(canonicalLedger(shifted.expected.claude)),
  );
}, 120_000);
