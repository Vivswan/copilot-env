// The generator's one smoke: one seed writes the pinned bytes on every OS, and the readers
// return exactly what an adversarial tree's ledger planted (per provider, canonical model,
// UTC day); a raised snapshot, an extra count, and a moved timestamp each break that match.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { must } from "../../../src/lib/errors/assert.ts";
import { byCodeUnit } from "../../../src/lib/text/order.ts";
import { MILLISECONDS_PER_DAY } from "../../../src/lib/time/time.ts";
import { parseEveryCandidate } from "../../../src/usage/contribution.ts";
import { canonicalModelName } from "../../../src/usage/pricing.ts";
import {
  discoverClaudeSessionRoots,
  readClaudeSessions,
} from "../../../src/usage/transcripts/claude.ts";
import {
  discoverCodexSessionRoots,
  readCodexSessions,
} from "../../../src/usage/transcripts/codex.ts";
import type { ModelUsage, ReadonlyUsageTotals } from "../../../src/usage/usage.ts";
import { expect, tempDir, test } from "../../helpers/testing.ts";
import { type ExpectedReport, type GeneratedTree, generateUsageTree } from "./generator.ts";

const PINNED_CORPUS_DIGEST = "5e66f4e3ef8450b06883a725b14e90d335321bf7f6891908f0f9fb1230540fbc";

/** The ledger with its raw model ids folded onto the readers' canonical spelling. */
function canonical(report: ExpectedReport): ExpectedReport {
  const fold = (row: Map<string, ModelUsage>): Map<string, ModelUsage> => {
    const out = new Map<string, ModelUsage>();
    for (const [model, u] of row) {
      const key = canonicalModelName(model);
      const prev = out.get(key);
      out.set(
        key,
        prev === undefined
          ? { ...u }
          : {
              input: prev.input + u.input,
              output: prev.output + u.output,
              cacheRead: prev.cacheRead + u.cacheRead,
              cacheCreation: prev.cacheCreation + u.cacheCreation,
              events: prev.events + u.events,
            },
      );
    }
    return out;
  };
  return {
    byModel: fold(report.byModel),
    perDay: new Map([...report.perDay].map(([day, row]) => [day, fold(row)])),
  };
}

async function readBack(
  tree: GeneratedTree,
): Promise<{ codex: Map<string, ReadonlyUsageTotals>; claude: ReadonlyUsageTotals }> {
  return {
    codex: await readCodexSessions(
      discoverCodexSessionRoots([tree.codexRoot]),
      undefined,
      "UTC",
      parseEveryCandidate,
    ),
    claude: await readClaudeSessions(
      discoverClaudeSessionRoots([tree.claudeRoot]),
      undefined,
      "UTC",
      parseEveryCandidate,
    ),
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
    expect(byModel(report)).toEqual(byModel(canonical(expected)));
    expect(perDay(report)).toEqual(perDay(canonical(expected)));
  }
  expect(byModel(got.claude)).toEqual(byModel(canonical(tree.expected.claude)));
  expect(perDay(got.claude)).toEqual(perDay(canonical(tree.expected.claude)));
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
  // The cross-OS pin: one seed, one digest over every file's relative path and bytes. A `.zst`
  // member is hashed decompressed: every zstd encoder (deno's, bun's, the next runtime's) emits
  // its own bytes for the same input, and the readers see only the inflated content.
  const pinnedRoot = tempDir("usage-fixtures-");
  const pinned = await generateUsageTree({ root: pinnedRoot, mb: 1, seed: 7, days: 5 });
  const hash = createHash("sha256");
  const entries = pinned.files
    .map((f) => ({ rel: relative(pinnedRoot, f.path).replaceAll("\\", "/"), path: f.path }))
    .sort((a, b) => byCodeUnit(a.rel, b.rel));
  for (const entry of entries) {
    hash.update(`${entry.rel}\n`);
    hash.update(
      entry.rel.endsWith(".zst")
        ? zstdDecompressSync(readFileSync(entry.path))
        : readFileSync(entry.path),
    );
  }
  expect(hash.digest("hex")).toBe(PINNED_CORPUS_DIGEST);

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
  expect(got.claude.perDay.size).toBeGreaterThan(1);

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
  expect(byModel(tampered.claude)).not.toEqual(byModel(canonical(plain.expected.claude)));
  expect(
    [...plain.expected.codex].some(
      ([provider, expected]) =>
        JSON.stringify(byModel(must(tampered.codex.get(provider), "a ledger provider"))) !==
        JSON.stringify(byModel(canonical(expected))),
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
  expect(byModel(day.claude)).toEqual(byModel(canonical(shifted.expected.claude)));
  expect(perDay(day.claude)).not.toEqual(perDay(canonical(shifted.expected.claude)));
}, 120_000);
