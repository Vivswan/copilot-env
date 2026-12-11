// What no scenario in session_scenarios.ts pins on its own: a row's counts map to the buckets as
// OpenCode stores them (the cache buckets beside the input, the reasoning count beside the
// output) for an assistant message and a compaction alike, a row another provider answered, a torn
// row, or one with no counts yet contributes nothing and says nothing, no message or session id
// reaches the stored contribution, a fork's copied history is skipped by its clock while a fork
// whose parent is gone keeps it, the database walks with its -wal
// so a live writer's rows are read and change the row's identity, through a symlink too, a
// database that will not open throws rather than parsing empty, the long-context tier is cut on
// the message's whole prompt, and the roots are every OpenCode home's database, the named
// profiles' included.
import { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { opencodeDbPath } from "../../../src/harness/opencode/paths.ts";
import { profileHome } from "../../../src/store/paths.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import {
  CONTRIBUTION_VERSION,
  type FileRecord,
  type OpencodeContribution,
  type WalkedFile,
} from "../../../src/usage/contribution.ts";
import { dayKeyIn } from "../../../src/usage/day_key.ts";
import {
  discoverOpencodeDbRoots,
  foldOpencode,
  opencodeDbCandidates,
  parseOpencodeWhole,
  walkOpencodeDbs,
} from "../../../src/usage/transcripts/opencode.ts";
import { type UsageReport, undatedUsage } from "../../../src/usage/usage.ts";
import { envSnapshot } from "../../helpers/env.ts";
import { captureAllWrites } from "../../helpers/output.ts";
import { expect, tempDir, test } from "../../helpers/testing.ts";
import {
  assistantMessage,
  compactionMessage,
  insertOpencodeMessage,
  type OpencodeMessage,
  opencodeMessageId,
  opencodeUsage as usage,
  userMessage,
  writeOpencodeDb,
} from "../sessions/session_lines.ts";

const AT = "2026-06-01T10:00:00Z";

/** Every candidate parsed whole, then folded: the no-index read. */
function readOpencode(roots: string[], sinceMs?: number, timeZone?: string): UsageReport {
  const records: FileRecord<OpencodeContribution>[] = [];
  for (const file of walkOpencodeDbs(roots, sinceMs)) {
    if (!file.candidate) continue;
    records.push({ path: file.path, contribution: parseOpencodeWhole(file).contribution });
  }
  return foldOpencode(records, sinceMs, dayKeyIn(timeZone));
}

/** The one walked record of the database at `dbPath`. */
function walkOne(dbPath: string): WalkedFile {
  const [file] = walkOpencodeDbs([dbPath], undefined);
  if (file === undefined) throw new Error(`no database at ${dbPath}`);
  return file;
}

function parseWhole(dbPath: string): OpencodeContribution {
  return parseOpencodeWhole(walkOne(dbPath)).contribution;
}

/** A live writer on `dbPath` with an empty -wal: a build with persistent sidecars (macOS's system
 *  SQLite) keeps a stale one past the fixture's close, so the identity before the live row is the
 *  same everywhere. */
function liveWriter(dbPath: string): Database {
  const writer = new Database(dbPath);
  writer.run("PRAGMA wal_checkpoint(TRUNCATE)");
  return writer;
}

test("parseOpencodeWhole books one occurrence per request the managed provider answered, an assistant message or a compaction, with OpenCode's buckets and the reasoning folded into the output, says nothing of the rest, and stores no id", async () => {
  const dir = tempDir("opencode-db-");
  const session = "ses_secret_1";
  const torn: OpencodeMessage = {
    id: opencodeMessageId(session, 5),
    sessionId: session,
    type: "assistant",
    seq: 5,
    timeCreated: Date.parse(AT),
    data: "{torn",
  };
  const dbPath = writeOpencodeDb(join(dir, "opencode.db"), [
    userMessage(session, 1, AT),
    assistantMessage(session, 2, AT, "gpt-6-astra", usage(10, 1, 300, 20, 7), {
      durationMs: 90_000,
    }),
    assistantMessage(session, 4, AT, "claude-haiku-5.5", usage(5, 2), { provider: "anthropic" }),
    torn,
    assistantMessage(session, 6, AT, "gpt-6-astra", null),
    assistantMessage(session, 7, "2026-06-02T10:00:00Z", "gpt-6-astra", usage(4, 3), {
      ownClock: false,
    }),
    assistantMessage(session, 8, "1970-01-01T00:00:00Z", "gpt-6-astra", usage(1, 1)),
    compactionMessage(session, 9, "2026-06-01T10:30:00Z", "gpt-6-astra", usage(1000, 50, 0, 0, 9), {
      durationMs: 40_000,
    }),
    compactionMessage(session, 10, "2026-06-01T10:31:00Z", "gpt-6-astra", null),
  ]);
  let contribution: OpencodeContribution = {
    v: CONTRIBUTION_VERSION,
    source: "opencode",
    occurrences: [],
  };
  const output = await captureAllWrites(() => {
    contribution = parseWhole(dbPath);
  });
  expect(output).toBe("");
  const occurrences = contribution.occurrences;
  // The RAW model id (the fold canonicalizes); the undated message sorts first by its zero clock;
  // the end clock is a response's stream end or a compaction's completion write, none for a row
  // with no `time` at all.
  expect(occurrences.map((o) => o.slice(1))).toEqual([
    [null, "gpt-6-astra", 1, 1, 0, 0, null],
    [Date.parse(AT), "gpt-6-astra", 10, 8, 300, 20, Date.parse(AT) + 90_000],
    [
      Date.parse("2026-06-01T10:30:00Z"),
      "gpt-6-astra",
      1000,
      59,
      0,
      0,
      Date.parse("2026-06-01T10:30:00Z") + 40_000,
    ],
    [Date.parse("2026-06-02T10:00:00Z"), "gpt-6-astra", 4, 3, 0, 0, null],
  ]);
  expect(new Set(occurrences.map((o) => o[0])).size).toBe(4);
  expect(JSON.stringify(contribution)).not.toContain("secret");

  const report = foldOpencode([{ path: dbPath, contribution }], undefined, dayKeyIn("UTC"));
  expect(report.byModel.get("gpt-6-astra")?.events).toBe(4);
  expect([...report.perDay.keys()]).toEqual(["2026-06-01", "2026-06-02"]);
  expect(undatedUsage(report).get("gpt-6-astra")?.events).toBe(1);
});

// OpenCode's fork copies the parent's settled rows into the new session with new ids and the parent's
// clocks, then continues the sequence above the last copy with its own rows (projector.ts), while the
// parent goes on with its own: a cutoff at the parent's last seq would drop a fork's own response
// below it. A parent deleted later takes its rows with it (cascade), and the fork's copies are then
// the only record.
test("a fork's copied history is skipped by its clock, its own later response counted below the parent's last seq, a fork whose parent is gone keeps its copies, and one database under two roots counts once", () => {
  const dir = tempDir("opencode-db-");
  const before = [
    userMessage("ses_parent", 1, AT),
    assistantMessage("ses_parent", 2, AT, "gpt-6-astra", usage(10, 1)),
  ];
  // The parent's turn after the fork: its last seq, 9, is above the fork's own response at 5.
  const after = [
    userMessage("ses_parent", 8, "2026-06-01T10:45:00Z"),
    assistantMessage("ses_parent", 9, "2026-06-01T10:45:00Z", "gpt-6-astra", usage(20, 2)),
  ];
  const copiedInto = (session: string): OpencodeMessage[] =>
    before.map((m) => ({ ...m, id: opencodeMessageId(session, m.seq), sessionId: session }));
  const forkedAt = Date.parse("2026-06-01T10:30:00Z");
  const dbPath = writeOpencodeDb(
    join(dir, "a", "opencode.db"),
    [
      ...before,
      ...after,
      ...copiedInto("ses_fork"),
      // The fork's own turn, created after the fork, its seq continuing above its two copies.
      userMessage("ses_fork", 4, "2026-06-01T11:00:00Z"),
      assistantMessage("ses_fork", 5, "2026-06-01T11:00:00Z", "gpt-6-astra", usage(30, 3)),
      ...copiedInto("ses_orphan"),
    ],
    [
      { id: "ses_fork", timeCreated: forkedAt, fork: { of: "ses_parent" } },
      { id: "ses_orphan", timeCreated: forkedAt, fork: { of: "ses_gone" } },
    ],
  );
  mkdirSync(join(dir, "b"));
  copyFileSync(dbPath, join(dir, "b", "opencode.db"));

  const report = readOpencode([dbPath, join(dir, "b", "opencode.db")], undefined, "UTC");
  // The parent's two, the fork's own, and the orphan's copy of the parent's first.
  expect(report.byModel.get("gpt-6-astra")).toEqual({
    input: 10 + 20 + 30 + 10,
    output: 1 + 2 + 3 + 1,
    cacheRead: 0,
    cacheCreation: 0,
    events: 4,
  });
});

// A live TUI or `opencode service` holds the database open in WAL mode: its new rows sit in the
// -wal until the checkpoint while the main file's size and mtime stand still, so an identity on the
// main file alone would reuse a stale index row over rows the full parse counts.
test("a live writer's uncheckpointed rows are read and change the database's walked identity", () => {
  const dir = tempDir("opencode-db-");
  const dbPath = writeOpencodeDb(join(dir, "opencode.db"), [
    assistantMessage("ses_1", 1, AT, "gpt-6-astra", usage(10, 1)),
  ]);
  using writer = liveWriter(dbPath);
  const mainBefore = statSync(dbPath).size;
  const before = walkOne(dbPath);
  insertOpencodeMessage(
    writer,
    assistantMessage("ses_1", 2, "2026-06-01T10:05:00Z", "gpt-6-astra", usage(20, 2)),
  );
  const during = walkOne(dbPath);
  expect(statSync(dbPath).size).toBe(mainBefore);
  expect(during.size).toBeGreaterThan(before.size);
  expect(parseOpencodeWhole(during).contribution.occurrences).toHaveLength(2);
});

// SQLite keeps the -wal beside the file its VFS opened, the link's target on unix, so a database
// reached through a symlink (an OPENCODE_DB alias) must find the sidecar there for the identity and
// the read alike. A file symlink needs a privilege on Windows that a junction does not, so the case
// runs elsewhere.
test.skipIf(process.platform === "win32")(
  "a database reached through a symlink walks and reads with the sidecar beside the real file",
  () => {
    const dir = tempDir("opencode-db-");
    const real = writeOpencodeDb(join(dir, "data", "opencode.db"), [
      assistantMessage("ses_1", 1, AT, "gpt-6-astra", usage(10, 1)),
    ]);
    const alias = join(dir, "alias.db");
    symlinkSync(real, alias);
    using writer = liveWriter(real);
    const before = walkOne(alias);
    insertOpencodeMessage(
      writer,
      assistantMessage("ses_1", 2, "2026-06-01T10:05:00Z", "gpt-6-astra", usage(20, 2)),
    );
    const during = walkOne(alias);
    expect(during.size).toBeGreaterThan(before.size);
    expect(parseOpencodeWhole(during).contribution.occurrences).toHaveLength(2);
  },
);

test("discoverOpencodeDbRoots keeps a database file and skips a directory and an absent path in silence", async () => {
  const dir = tempDir("opencode-db-");
  const dbPath = writeOpencodeDb(join(dir, "data", "opencode.db"), []);
  let roots: string[] = [];
  const output = await captureAllWrites(() => {
    roots = discoverOpencodeDbRoots([
      join(dir, "data"),
      dbPath,
      join(dir, "absent", "opencode.db"),
    ]);
  });
  expect(roots).toEqual([dbPath]);
  expect(output).toBe("");
});

// A named profile's OpenCode home holds its own database, and the store knows a profile by its slot
// or by its daemon home on disk alone (allProfileNames), so a half-created profile's database is
// swept too; the default profile's is OPENCODE_DB when the shell exports one.
test("opencodeDbCandidates names the default profile's database and every named profile's the store knows", () => {
  const restore = envSnapshot();
  const dir = tempDir("opencode-db-");
  try {
    process.env.COPILOT_ENV_ROOT_HOME = join(dir, "root-home");
    process.env.OPENCODE_DB = join(dir, "data", "opencode.db");
    mkdirSync(profileHome(parseProfileName("work")), { recursive: true });
    expect(opencodeDbCandidates()).toEqual([
      join(dir, "data", "opencode.db"),
      opencodeDbPath(parseProfileName("work")),
    ]);
  } finally {
    restore();
  }
});

// The reconcile warns a parse that throws by path and drops the file; a database that opens but
// holds no messages table must throw too, never parse as empty, or `agent cost` would print "no
// OpenCode sessions" over a file that is there.
test("a file that is no database and a database without the messages table throw, never parse as empty", () => {
  const dir = tempDir("opencode-db-");
  const garbage = join(dir, "garbage.db");
  writeFileSync(garbage, "not a database\n");
  const other = new Database(join(dir, "other.db"));
  other.run('CREATE TABLE "kv" ("key" TEXT)');
  other.close(true);
  expect(() => parseWhole(garbage)).toThrow("file is not a database");
  expect(() => parseWhole(join(dir, "other.db"))).toThrow("no such table: session_message");
});

// One message is one request, so the tier is cut on its whole prompt (input, cache reads, and cache
// writes): a message two cache-write tokens over the cut lands in the tier's sub-report, the same
// counts without them do not, and a prompt the cache reads carry over the cut does.
test("the long-context tier is cut on the message's whole prompt, cache reads and writes included", () => {
  const dir = tempDir("opencode-db-");
  const dbPath = writeOpencodeDb(join(dir, "opencode.db"), [
    assistantMessage("ses_1", 1, AT, "gpt-6-astra", usage(271_999, 50, 0, 2)),
    assistantMessage("ses_1", 2, "2026-06-01T10:01:00Z", "gpt-6-astra", usage(271_999, 60)),
    assistantMessage("ses_1", 3, "2026-06-01T10:02:00Z", "gpt-6-astra", usage(200_000, 70, 72_001)),
  ]);
  const report = readOpencode([dbPath], undefined, "UTC");
  expect(report.longContext.byModel.get("gpt-6-astra")).toEqual({
    input: 471_999,
    output: 120,
    cacheRead: 72_001,
    cacheCreation: 2,
    events: 2,
  });
  expect(report.byModel.get("gpt-6-astra")?.events).toBe(3);
});
