import { afterEach } from "bun:test";
import { chmodSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { CLAUDE_DESKTOP_CLAIM } from "../../src/harness/claude/desktop/entry.ts";
import { WEB_SEARCH_DENY_CLAIM } from "../../src/harness/claude/web_search.ts";
import { CODEX_CATALOG_CLAIM } from "../../src/harness/codex/catalog/reference.ts";
import { deferWriteReports, flushWriteReports } from "../../src/lib/fs/report_write.ts";
import { OwnershipLedger } from "../../src/store/ownership.ts";
import { CopilotApiPaths } from "../../src/store/paths.ts";
import { envSnapshot, isolateProxyHome } from "../helpers/env.ts";
import { expect, removeDir, test } from "../helpers/testing.ts";

const restoreEnv = envSnapshot();
let dir = "";

afterEach(() => {
  restoreEnv();
  dir = removeDir(dir);
});

function isolate(): CopilotApiPaths {
  dir = isolateProxyHome("copilot-ownership-");
  return new CopilotApiPaths();
}

test("ownership round-trips per kind; kinds never bleed into one another", () => {
  const paths = isolate();
  const ledger = new OwnershipLedger();
  expect(ledger.owns(WEB_SEARCH_DENY_CLAIM, "/a/settings.json")).toBe(false);

  ledger.record(WEB_SEARCH_DENY_CLAIM, "/a/settings.json");
  ledger.record(CLAUDE_DESKTOP_CLAIM, "/lib/uuid.json");
  ledger.record(CODEX_CATALOG_CLAIM, "/home/.codex/config.toml");

  const reread = new OwnershipLedger(paths);
  expect(reread.owns(WEB_SEARCH_DENY_CLAIM, "/a/settings.json")).toBe(true);
  // Exact-path doctrine: a different path (or the same path under another kind)
  // is never ours.
  expect(reread.owns(WEB_SEARCH_DENY_CLAIM, "/b/settings.json")).toBe(false);
  expect(reread.owns(CLAUDE_DESKTOP_CLAIM, "/a/settings.json")).toBe(false);
  expect(reread.ownedPaths(CODEX_CATALOG_CLAIM)).toEqual(["/home/.codex/config.toml"]);

  ledger.record(WEB_SEARCH_DENY_CLAIM, "/a/settings.json");
  expect(ledger.ownedPaths(WEB_SEARCH_DENY_CLAIM)).toEqual(["/a/settings.json"]);

  ledger.release(WEB_SEARCH_DENY_CLAIM, "/a/settings.json");
  expect(new OwnershipLedger(paths).owns(WEB_SEARCH_DENY_CLAIM, "/a/settings.json")).toBe(false);
});

test("a release with nothing recorded never materializes the ledger file", () => {
  const paths = isolate();
  new OwnershipLedger().release(CLAUDE_DESKTOP_CLAIM, "/lib/uuid.json");
  expect(existsSync(paths.stateStoreFile)).toBe(false);
});

test("reads write nothing on a fresh home (no lock sidecar); a mutation takes the lock", () => {
  const paths = isolate();
  const before = readdirSync(dirname(paths.stateStoreFile)).sort();
  const ledger = new OwnershipLedger();
  const reported = (fn: () => void): string[] => {
    deferWriteReports();
    try {
      fn();
      return flushWriteReports();
    } catch (e) {
      flushWriteReports();
      throw e;
    }
  };
  expect(
    reported(() => {
      expect(ledger.owns(CLAUDE_DESKTOP_CLAIM, "/lib/uuid.json")).toBe(false);
      expect(ledger.ownedPaths(CODEX_CATALOG_CLAIM)).toEqual([]);
    }),
  ).toEqual([]);
  expect(readdirSync(dirname(paths.stateStoreFile)).sort()).toEqual(before);
  // The control, on disk: a mutation takes the store's one lock (the marker under locks/, released
  // on return) and writes the ledger -- bookkeeping inside the data home, so it prints nothing
  // either.
  expect(reported(() => ledger.record(CLAUDE_DESKTOP_CLAIM, "/lib/uuid.json"))).toEqual([]);
  expect(existsSync(paths.stateStoreLock)).toBe(false);
  expect(existsSync(paths.stateStoreFile)).toBe(true);
});

test("a junk-degraded ledger owns less, never crashes; survivors come back trimmed", () => {
  const paths = isolate();
  writeFileSync(
    paths.stateStoreFile,
    `${JSON.stringify({
      ownership: {
        webSearchDenyPaths: ["/a/settings.json", 7, "", null, "  /b/settings.json  "],
        codexCatalogConfigPaths: { bogus: true },
        unknownKey: "ignored",
      },
    })}\n`,
  );
  const ledger = new OwnershipLedger();
  expect(ledger.ownedPaths(WEB_SEARCH_DENY_CLAIM)).toEqual([
    "/a/settings.json",
    "/b/settings.json",
  ]);
  expect(ledger.owns(WEB_SEARCH_DENY_CLAIM, "/b/settings.json")).toBe(true);
  expect(ledger.ownedPaths(CODEX_CATALOG_CLAIM)).toEqual([]);
});

// owns()/ownedPaths() gate every take-back, so an unreadable record must throw, never read as
// owns-nothing: a false "not ours" leaves a WebSearch deny with its replacement removed.
//   junk CONTENT  -> degrades (the tests above)
//   failed READ   -> throws
// POSIX, non-root only: root bypasses file modes.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "an unreadable ownership record THROWS at the read instead of owning nothing",
  () => {
    const paths = isolate();
    const ledger = new OwnershipLedger();
    ledger.record(WEB_SEARCH_DENY_CLAIM, "/a/settings.json");

    chmodSync(paths.stateStoreFile, 0o000);
    try {
      expect(() => ledger.owns(WEB_SEARCH_DENY_CLAIM, "/a/settings.json")).toThrow(
        "refusing to treat an unreadable store as empty",
      );
      expect(() => ledger.ownedPaths(WEB_SEARCH_DENY_CLAIM)).toThrow(paths.stateStoreFile);
    } finally {
      chmodSync(paths.stateStoreFile, 0o600);
    }
    // Control: readable again, the recorded claims still answer in full.
    expect(ledger.owns(WEB_SEARCH_DENY_CLAIM, "/a/settings.json")).toBe(true);
  },
);
