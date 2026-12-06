// The one account-wide store (`state.json`): three maps, one file, one lock; settings and state
// keys share `global` and each `profiles.<name>`, and every reader picks its own keys out. The
// readers' own semantics are pinned in their files (state, env_config, ownership); this pins the
// store and the per-key setting|state rule.

import { afterEach, beforeEach } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runConfig } from "../../src/commands/settings/config.ts";
import { CLAUDE_DESKTOP_CLAIM } from "../../src/harness/claude/desktop/entry.ts";
import { CopilotEnvConfig } from "../../src/store/env_config.ts";
import { CopilotEnvState } from "../../src/store/env_state.ts";
import { OwnershipLedger } from "../../src/store/ownership.ts";
import { CopilotApiPaths } from "../../src/store/paths.ts";
import { envSnapshot, isolateProxyHome } from "../helpers/env.ts";
import { expect, test } from "../helpers/testing.ts";

const restoreEnv = envSnapshot();

beforeEach(() => {
  isolateProxyHome("copilot-state-store-");
});

afterEach(() => {
  restoreEnv();
});

test("the three writers share one file under one lock, and each preserves the keys it does not own", () => {
  const paths = new CopilotApiPaths();
  new CopilotEnvConfig().set({ "daemon.port": 4242 });
  new CopilotEnvConfig().setProfile(null, { passthrough: "on" });
  new CopilotEnvState().setCredential(null, {
    kind: "stored",
    provider: "gh-token",
    token: "ghu_x",
  });
  new OwnershipLedger().record(CLAUDE_DESKTOP_CLAIM, "/lib/uuid.json");
  // One lock marker for the whole store, under locks/, released on return; none per former store.
  expect(existsSync(paths.stateStoreLock)).toBe(false);
  expect(existsSync(join(paths.locksDir, "credentials.json.lock"))).toBe(false);
  // A newer release's keys in `global` and in a profile map survive a settings write, and the
  // state keys sharing the maps survive it too.
  const doc = JSON.parse(readFileSync(paths.stateStoreFile, "utf8")) as {
    global: Record<string, unknown>;
    profiles: { default: Record<string, unknown> };
  };
  doc.global.future = 1;
  doc.profiles.default.futureSlotKey = true;
  writeFileSync(paths.stateStoreFile, `${JSON.stringify(doc)}\n`);
  new CopilotEnvConfig().set({ "daemon.port": 4243 });
  new CopilotEnvConfig().delProfile(null, "passthrough");
  const after = JSON.parse(readFileSync(paths.stateStoreFile, "utf8")) as typeof doc;
  expect(after.global.future).toBe(1);
  expect(after.global["daemon.port"]).toBe(4243);
  expect(after.profiles.default).toEqual({
    githubToken: "ghu_x",
    authProvider: "gh-token",
    futureSlotKey: true,
  });
  expect(new OwnershipLedger().ownedPaths(CLAUDE_DESKTOP_CLAIM)).toEqual(["/lib/uuid.json"]);
});

test("a settings reader never surfaces a state key, so the export bundle carries settings only", () => {
  new CopilotEnvState().setCredential(null, {
    kind: "stored",
    provider: "gh-token",
    token: "ghu_x",
  });
  new CopilotEnvState().set({ codexCatalogLastAttemptMs: 5 });
  expect(new CopilotEnvConfig().read()).toEqual({ global: {}, profiles: {} });
  // Control: a setting beside the slot is read, and the slot stays whole beside it.
  new CopilotEnvConfig().setProfile(null, { passthrough: "on" });
  expect(new CopilotEnvConfig().read().profiles).toEqual({ default: { passthrough: "on" } });
  expect(new CopilotEnvState().readCredential(null)).toEqual({
    kind: "stored",
    provider: "gh-token",
    token: "ghu_x",
  });
});

test("a map emptied by its writer leaves the file; a missing or non-object map reads empty", () => {
  const paths = new CopilotApiPaths();
  new OwnershipLedger().record(CLAUDE_DESKTOP_CLAIM, "/lib/uuid.json");
  new OwnershipLedger().release(CLAUDE_DESKTOP_CLAIM, "/lib/uuid.json");
  expect(existsSync(paths.stateStoreFile)).toBe(true);
  expect(new OwnershipLedger().ownedPaths(CLAUDE_DESKTOP_CLAIM)).toEqual([]);
  writeFileSync(paths.stateStoreFile, `${JSON.stringify({ ownership: 7, global: [] })}\n`);
  expect(new OwnershipLedger().ownedPaths(CLAUDE_DESKTOP_CLAIM)).toEqual([]);
  expect(new CopilotEnvConfig().read()).toEqual({ global: {}, profiles: {} });
  expect(new CopilotEnvState().read().codexCatalogLastAttemptMs).toBe(0);
});

test("the state-key refusal at 80 columns: the owner, the rule, then the two listing verbs", () => {
  // A thrown message reads its width at the throw.
  process.env.COLUMNS = "80";
  try {
    expect(() =>
      runConfig({
        kind: "set",
        key: "githubToken",
        value: "x",
        view: { kind: "config" },
        dryRun: false,
      }),
    ).toThrow(
      [
        "'githubToken' is state written by `agent auth`, `agent profile`, and the wiring commands (the profile's slot).",
        "  preference verbs: preferences only",
        "Pick one:",
        "  agent config get            lists the machine's keys and the shared defaults",
        "  agent profile [<name>] get  lists a profile's",
      ].join("\n"),
    );
  } finally {
    delete process.env.COLUMNS;
  }
});

test("`agent config` writes settings only: a state key, bare or as a path into the file, is refused with its owner", () => {
  const cases: [string, RegExp][] = [
    ["githubToken", /`agent auth`, `agent profile`/],
    ["mode", /the wiring commands/],
    ["profiles.default.githubToken", /`agent auth`/],
    ["codexCatalogLastAttemptMs", /Codex catalog sync/],
    ["claudeDesktopPaths", /claims on the files they wrote/],
    ["ownership", /claims on the files they wrote/],
  ];
  for (const [key, owner] of cases) {
    expect(() =>
      runConfig({ kind: "set", key: key, value: "x", view: { kind: "config" }, dryRun: false }),
    ).toThrow(owner);
    expect(() =>
      runConfig({ kind: "unset", key: key, view: { kind: "config" }, dryRun: false }),
    ).toThrow(/preference verbs: preferences only/);
  }
  // Control: a settings key still lands, and an unknown key still gets the unknown-key error.
  runConfig({
    kind: "set",
    key: "daemon.port",
    value: "4250",
    view: { kind: "config" },
    dryRun: false,
  });
  expect(new CopilotEnvConfig().defaultPort()).toBe(4250);
  expect(() =>
    runConfig({
      kind: "set",
      key: "global.daemon.port",
      value: "1",
      view: { kind: "config" },
      dryRun: false,
    }),
  ).toThrow(/unknown config key/);
});
