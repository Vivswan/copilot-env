import { afterEach } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import type { Server } from "node:net";
import { delimiter, join, relative } from "node:path";
import { consola } from "consola";
import { UPDATE_LOCK_POLICY } from "../../../src/autoupdate/lock.ts";
import { type PreflightOptions, runPreflight } from "../../../src/autoupdate/preflight.ts";
import { AutoupdateState } from "../../../src/autoupdate/state.ts";
import { parseStartAction, renderStartSummary, runStart } from "../../../src/commands/run/start.ts";
import { Credential } from "../../../src/copilot/auth/credential.ts";
import {
  resetIntegrationIdentityCache,
  setIntegrationProbeFetch,
} from "../../../src/copilot/integration_identity.ts";
import {
  CI_NO_LIVE_LOOKUPS_ENV,
  resetCodexVersionMemo,
} from "../../../src/harness/codex/version.ts";
import { probeFileLock, withFileLock } from "../../../src/lib/fs/file_lock.ts";
import { pidAlive } from "../../../src/lib/os/pid.ts";
import { packageVersion } from "../../../src/lib/self/version.ts";
import { MILLISECONDS_PER_DAY } from "../../../src/lib/time/time.ts";
import { daemonLockHolderPid } from "../../../src/proxy/daemon/daemon_lock.ts";
import { proxyHome, proxyInstallDir } from "../../../src/proxy/float/home.ts";
import {
  readResolvedVersionRecord,
  writeResolvedVersionRecord,
} from "../../../src/proxy/float/record.ts";
import { installedProxyVersion, PROXY_PACKAGE_NAME } from "../../../src/proxy/float/version.ts";
import { startLockPath } from "../../../src/proxy/launch.ts";
import { portListening } from "../../../src/proxy/port.ts";
import { classifyDaemonPid } from "../../../src/proxy/process_scan.ts";
import { CopilotEnvRunState } from "../../../src/proxy/run_state.ts";
import { CopilotEnvConfig } from "../../../src/store/env_config.ts";
import { CopilotEnvState } from "../../../src/store/env_state.ts";
import { CopilotApiPaths, resolveRootHome } from "../../../src/store/paths.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import { writeRunState } from "../../helpers/agent_files.ts";
import { fingerprintTree } from "../../helpers/dry_run.ts";
import { defaultHomeDir, envSnapshot, isolateProxyHome, resetExitCode } from "../../helpers/env.ts";
import {
  killAndAwaitExit,
  launchFakeDaemon,
  plantProxyInstall,
  stageRefusedStop,
  until,
} from "../../helpers/fakes/daemon.ts";
import {
  docFetch,
  fakeInstall,
  installCalls,
  NOW_MS,
  registryDoc,
} from "../../helpers/fakes/proxy_float.ts";
import { closeServer, freePort, listenEphemeral } from "../../helpers/net.ts";
import { captureChannels } from "../../helpers/output.ts";
import { ROOT } from "../../helpers/run.ts";
import { expect, step, test } from "../../helpers/testing.ts";

// `start --record-event` (the heartbeat) and `start --check` (the is-it-up probe) are the
// primitives the proxy-token resolver orchestrates.

// A branded fixture name: parseProfileName is the only mint for ProfileName.
const WORK = parseProfileName("work");

/** The `work` slot in the store: a named profile hard-fails on every arm of `start` without one. */
function seedWork(): void {
  new CopilotEnvState().commitProfile(WORK, {
    credential: { kind: "stored", provider: "gh-token", token: "ghp_work" },
    mode: "proxy",
  });
}

// A pid no real process holds (far above any OS pid ceiling we run on).
const DEAD_PID = 2_147_483_646;

// Taken at module load, before any test touches the environment; afterEach restores it.
const restoreEnv = envSnapshot(["COPILOT_API_ENTRY", "PATH", CI_NO_LIVE_LOOKUPS_ENV, "COLUMNS"]);

let dir = "";

afterEach(() => {
  setIntegrationProbeFetch(null);
  resetIntegrationIdentityCache();
  restoreEnv();
  resetExitCode();
});

/** The start's credential resolution selects the daemon's identity over the network; the stub
 *  accepts the first candidate on the default host, offline. */
function stubIdentityProbe(): void {
  setIntegrationProbeFetch(() =>
    Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 })),
  );
}

/** The DEFAULT daemon's home (profiles/default under the root, `dir`), created on disk: what the
 *  dry-run plan and the lock/holder staging both resolve. */
function tmpHome(): string {
  dir = isolateProxyHome("copilot-lifecycle-");
  return defaultHomeDir();
}

/** Everything a bare `start --dry-run` prints: the narration (consola's streams) and the plan
 *  block (console output), interleaved. */
async function dryRunNarration(): Promise<string> {
  const captured = await captureChannels(() =>
    runStart({ kind: "launch", dryRun: true, force: false, port: undefined, profile: null }),
  );
  return captured.all;
}

test("start --dry-run runs the launch's credential gate: no credential is the real refusal, a stored one is named in the plan", async () => {
  tmpHome();
  const refusal = /cannot start the proxy without a credential/;
  step("dry run with no credential: the credential gate refuses");
  await expect(dryRunNarration()).rejects.toThrow(refusal);
  // The real launch refuses the same way, before any side effect.
  step("live start with no credential: the credential gate refuses");
  await expect(
    captureChannels(() =>
      runStart({ kind: "launch", dryRun: false, force: false, port: undefined, profile: null }),
    ),
  ).rejects.toThrow(refusal);
  new Credential().store("gh-token", "ghp_fake_for_the_plan");
  stubIdentityProbe();
  // A bare `start --dry-run` collects its own plan: the port and the credential pair it would
  // record print as store rows, the spawn as its one line, and nothing is written.
  const before = fingerprintTree(dir);
  step("dry run with a stored credential: the plan");
  const preview = await captureChannels(() =>
    runStart({ kind: "launch", dryRun: true, force: false, port: undefined, profile: null }),
  );
  expect(preview.all).toMatch(
    /Would spawn the proxy daemon on port \d+ with the gh-token credential/,
  );
  expect(preview.stdout).toContain("DRY RUN: nothing was written.");
  expect(preview.stdout).toMatch(/\bport {2}\(absent\) -> \d+/);
  expect(fingerprintTree(dir)).toEqual(before);
  // The projected configuration lands in the preview as in the real start, so a config.json the
  // real start refuses to rewrite (not JSON) refuses the preview the same way.
  writeFileSync(new CopilotApiPaths().configFile, "{");
  const notJson = /is not valid JSON/;
  step("dry run over a config.json that is not JSON: the refusal");
  await expect(dryRunNarration()).rejects.toThrow(notJson);
  // The refusal comes where the real start's does, before the port and the credential pair land:
  // the plan printed up to it carries neither.
  step("dry run over a config.json that is not JSON: the plan printed up to the refusal");
  const refused = await captureChannels(async () => {
    await runStart({
      kind: "launch",
      dryRun: true,
      force: false,
      port: undefined,
      profile: null,
    }).catch(() => {});
  });
  expect(refused.stdout).not.toContain(".state.json");
  expect(refused.stdout).not.toContain("integrationIdentity");
  // The live start reaches the config refusal only after its floor gate, which would float the
  // proxy from the registry; the fake entry is the file entry that gate takes as resolved.
  process.env.COPILOT_API_ENTRY = join(ROOT, "test", "helpers", "fakes", "copilot-api.mjs");
  step("live start over a config.json that is not JSON: the floor gate, then the refusal");
  await expect(
    captureChannels(() =>
      runStart({ kind: "launch", dryRun: false, force: false, port: undefined, profile: null }),
    ),
  ).rejects.toThrow(notJson);
});

// The floor gate precedes even the managed no-op in the real start (ensureProxyFloor): a recorded
// proxy below the floor refuses the preview with the gate's own error, and the preview neither
// floats (which would warm the cache) nor writes anything.
test("start --dry-run refuses a recorded proxy below the version floor with the real gate's error", async () => {
  tmpHome();
  new Credential().store("gh-token", "ghp_fake_for_the_plan");
  writeResolvedVersionRecord(dir, "0.0.1", Date.now());
  // Installed complete, so the entry IS the recorded version: a record alone resolves to the
  // checkout's copy (floatedProxyEntry), which clears the floor.
  plantProxyInstall(dir, "0.0.1");
  const before = fingerprintTree(dir);
  // The gate's error in the scannable shape, laid out at 80 columns (it reads its width at the
  // throw): the floor is whatever copilot-env.config pins.
  process.env.COLUMNS = "80";
  await expect(dryRunNarration()).rejects.toThrow(
    new RegExp(
      [
        `${PROXY_PACKAGE_NAME} 0\\.0\\.1 is below the required \\S+ floor\\.`,
        "  a likely failed proxy float \\(offline\\?\\)",
        "  or every agent wired Direct, the float skipped",
        "Pick one:",
        "  agent start                    re-run online to float the proxy",
        "  COPILOT_API_VERSION=<version>  set a known-good release",
        "  agent init --proxy             rewire an agent to the proxy first",
      ].join("\n"),
    ),
  );
  expect(fingerprintTree(dir)).toEqual(before);
});

// The gate's passes are counted at the seam, not by installs: a fresh record short-circuits a
// second pass before any install. Every entry into the float (the verify look, the float itself)
// reads `nowMs` once.
//   gate pass over a stale record          -> two reads
//   gate pass over the record just written -> one read, the verify look alone

// Above the floor copilot-env.config pins; the fake proxy is planted as the package's bin, so the launch runs it.
const FLOATED_A = "2.9.0";

// Also above the floor; the registry doc offers it over FLOATED_A, so the float moves to it.
const FLOATED_B = "2.9.1";

// The cooldown the float deps get: the 30-day-old seeded record is stale under it.
const WEEK_SECONDS = 604_800;

function updateToB(): {
  calls: ReturnType<typeof fakeInstall>["calls"];
  floatEntries: () => number;
  deps: {
    fetchLike: ReturnType<typeof docFetch>["fetchLike"];
    runner: ReturnType<typeof fakeInstall>["runner"];
    cooldownSeconds: number;
    readonly nowMs: number;
  };
} {
  const { fetchLike } = docFetch(registryDoc({ [FLOATED_A]: 40, [FLOATED_B]: 8 }));
  const install = fakeInstall({
    entrySource: readFileSync(join(ROOT, "test", "helpers", "fakes", "copilot-api.mjs"), "utf8"),
  });
  let entries = 0;
  return {
    calls: install.calls,
    floatEntries: () => entries,
    deps: {
      fetchLike,
      runner: install.runner,
      cooldownSeconds: WEEK_SECONDS,
      get nowMs(): number {
        entries += 1;
        return NOW_MS;
      },
    },
  };
}

function seedFloatedA(): void {
  writeResolvedVersionRecord(dir, FLOATED_A, NOW_MS - 30 * MILLISECONDS_PER_DAY);
  plantProxyInstall(dir, FLOATED_A);
}

/** The floated tree and record as the daemon reads them. */
function floated(): { installed: string | null; recorded: string | undefined } {
  return {
    installed: installedProxyVersion(proxyInstallDir(dir)),
    recorded: readResolvedVersionRecord(dir)?.version,
  };
}

test("start --force over a running daemon lands an available update in one invocation", async () => {
  const home = tmpHome();
  delete process.env.COPILOT_API_ENTRY;
  process.env[CI_NO_LIVE_LOOKUPS_ENV] = "1";
  new Credential().store("gh-token", "ghp_fake_for_the_launch");
  stubIdentityProbe();
  seedFloatedA();
  const runningPort = await freePort();
  const running = launchFakeDaemon(home, runningPort);
  const update = updateToB();
  try {
    await until(() => daemonLockHolderPid(home) === running);
    await until(() => portListening(runningPort));
    writeRunState({ pid: running, port: runningPort });
    const port = await freePort();

    await captureChannels(() =>
      runStart(
        { kind: "launch", dryRun: false, force: true, port, profile: null },
        () => Promise.resolve(),
        update.deps,
      ),
    );

    // Twice: the float ahead of the cleanup found the daemon running and kept A; the pass after
    // the cleanup installed and swapped B. Two gate passes over a stale record: four entries.
    expect(installCalls(update.calls).map((c) => c.args)).toEqual([["install"], ["install"]]);
    expect(update.floatEntries()).toBe(4);
    expect(floated()).toEqual({ installed: FLOATED_B, recorded: FLOATED_B });
    const launched = new CopilotEnvRunState().read().pid ?? null;
    expect(launched).not.toBeNull();
    expect(launched).not.toBe(running);
    expect(pidAlive(launched as number)).toBe(true);
    expect(pidAlive(running)).toBe(false);
  } finally {
    const launched = new CopilotEnvRunState().read().pid ?? null;
    if (launched !== null && launched !== running) await killAndAwaitExit(launched);
    await killAndAwaitExit(running);
  }
}, 90_000);

test("start with nothing to stop runs the floor gate once", async () => {
  tmpHome();
  delete process.env.COPILOT_API_ENTRY;
  process.env[CI_NO_LIVE_LOOKUPS_ENV] = "1";
  new Credential().store("gh-token", "ghp_fake_for_the_launch");
  stubIdentityProbe();
  seedFloatedA();
  const update = updateToB();
  const port = await freePort();
  try {
    await captureChannels(() =>
      runStart(
        { kind: "launch", dryRun: false, force: false, port, profile: null },
        () => Promise.resolve(),
        update.deps,
      ),
    );

    expect(installCalls(update.calls).map((c) => c.args)).toEqual([["install"]]);
    // One gate pass (the verify look, then the float): a second pass, which the fresh record
    // would short-circuit at its verify look, would make three.
    expect(update.floatEntries()).toBe(2);
    expect(floated()).toEqual({ installed: FLOATED_B, recorded: FLOATED_B });
    const launched = new CopilotEnvRunState().read().pid ?? null;
    expect(launched).not.toBeNull();
    expect(pidAlive(launched as number)).toBe(true);
  } finally {
    const launched = new CopilotEnvRunState().read().pid ?? null;
    if (launched !== null) await killAndAwaitExit(launched);
  }
}, 90_000);

// The heartbeat lands in the NAMED daemon's run state alone. A real proxy profile always has run
// state before its resolver heartbeats (the port reservation writes it); a profile WITHOUT state
// must not be fabricated, and the other slot's state is left exactly as it was.
test("start --record-event writes the lastEnsureAt heartbeat to the named run state only, and never launches", async () => {
  tmpHome();
  seedWork();
  writeRunState({ port: 4242 }, WORK);
  const rows = [
    { profile: WORK, own: CopilotEnvRunState.forProfile(WORK), other: new CopilotEnvRunState() },
    { profile: null, own: new CopilotEnvRunState(), other: CopilotEnvRunState.forProfile(WORK) },
  ];
  for (const { profile, own, other } of rows) {
    const slot = profile ?? "(default)";
    expect(own.read().lastEnsureAt, slot).toBeUndefined();
    const otherBefore = other.read().lastEnsureAt;
    const before = Date.now();
    await runStart({ kind: "record-event", profile });

    // A real clock reading, not just "some number" (NaN/0 would satisfy typeof).
    const at = own.read().lastEnsureAt;
    expect(at, slot).toBeGreaterThanOrEqual(before);
    expect(at, slot).toBeLessThanOrEqual(Date.now());
    expect(other.read().lastEnsureAt, slot).toBe(otherBefore);
    expect(own.read().pid, slot).toBeUndefined(); // no daemon was started
  }
});

test("renderStartSummary keeps the label column and splits a long path inside the value column at width 80", () => {
  const logs = "/home/me/.local/share/copilot-env/logs/copilot-api-default-profile-very-long.log";
  const lines = renderStartSummary(
    [
      ["Logs", logs],
      ["PID", "48213"],
      ["Install root", "/home/me/Projects/copilot-env"],
    ],
    80,
    false,
  ).split("\n");
  expect(lines.length).toBeGreaterThan(3);
  for (const line of lines) {
    expect(line.length).toBeLessThanOrEqual(80);
    // Every line starts in the label column or, for a continuation, in the value column.
    expect(line).toMatch(/^ {3}(Logs|PID|Install root):|^ {18}\S/);
  }
  // The split loses no character of the path, and no value moves to another row.
  expect(lines.join("").replace(/ +/g, "")).toBe(
    `Logs:${logs}PID:48213Installroot:/home/me/Projects/copilot-env`,
  );
});

// A conflicting flag combination is rejected at the boundary, never resolved by dispatch order:
// the old shape silently dropped `--record-event` when `--check` was present. A valid shape
// parses into its single action, knobs kept.
test("parseStartAction: each flag shape is one action, or a boundary rejection", () => {
  const CONFLICT =
    "--check and --record-event are mutually exclusive and cannot combine with --dry-run/--port/--force";
  const rows: Array<
    { flags: Parameters<typeof parseStartAction>[0] } & (
      | { action: ReturnType<typeof parseStartAction> }
      | { throws: string }
    )
  > = [
    { flags: { check: true, recordEvent: true }, throws: CONFLICT },
    { flags: { check: true, force: true }, throws: CONFLICT },
    { flags: { check: true, dryRun: true }, throws: CONFLICT },
    { flags: { recordEvent: true, port: 4141 }, throws: CONFLICT },
    { flags: { check: true, recordEvent: true, dryRun: true }, throws: CONFLICT },
    { flags: { check: true, profile: "work" }, action: { kind: "check", profile: WORK } },
    { flags: { recordEvent: true }, action: { kind: "record-event", profile: null } },
    // A launch keeps its knobs; --dry-run with --force/--port stays a valid combination.
    {
      flags: { dryRun: true, force: true, port: 4141 },
      action: { kind: "launch", dryRun: true, force: true, port: 4141, profile: null },
    },
    {
      flags: {},
      action: { kind: "launch", dryRun: false, force: false, port: undefined, profile: null },
    },
  ];
  for (const row of rows) {
    if ("throws" in row) {
      expect(() => parseStartAction(row.flags), JSON.stringify(row.flags)).toThrow(row.throws);
    } else {
      expect(parseStartAction(row.flags), JSON.stringify(row.flags)).toEqual(row.action);
    }
  }
});

// The dry run plans through planCleanup (the SHARED decision source) and never acts on it: the
// tracking clear lands as the plan's pid row, a signal is one line. In the refused-stop fixture the
// test process holds the lock through both dry runs, while the marker and run state name a live
// local bystander the plan cannot corroborate.
test("start --dry-run plans the refused holder and the tracking clear, and never acts", async () => {
  const home = tmpHome();
  // The plan runs the launch's credential gate first, so the preview needs a credential.
  new Credential().store("gh-token", "ghp_fake_for_the_plan");
  stubIdentityProbe();
  const fixture = stageRefusedStop(home);
  try {
    // The leave is the scannable shape: the headline keeps "Would", the two facts are evidence.
    const leaveLine = [
      `Would leave the daemon.lock holder alone (pid ${fixture.bystanderPid}).`,
      "  not identifiable as our daemon from this host",
      "  the launch blocked by the held lock",
      "",
    ].join("\n");
    const clearRow = new RegExp(`\\bpid {2}${fixture.bystanderPid} -> \\(absent\\)`);

    // Tracked control: the lock's "alive" verdict plans no tracked signal -- only the
    // tracking clear, landed as the pid row -- and the uncorroborated holder plans a leave,
    // never a stop.
    const tracked = await dryRunNarration();
    expect(tracked).toMatch(clearRow);
    expect(tracked).toContain(leaveLine);
    expect(tracked).not.toContain("Would stop the proxy processes");
    // The honest "never acts" detector: the live cleanup ALWAYS clears a tracked pid
    // (even when it defers or refuses the signal), so tracking surviving the dry run
    // proves the cleanup never ran.
    expect(new CopilotEnvRunState().read().pid).toBe(fixture.bystanderPid);

    // The untracked state: run state lost, only the lock names the (refused) holder.
    writeRunState({ pid: null, port: null });
    const untracked = await dryRunNarration();
    expect(untracked).toContain(leaveLine);
    expect(untracked).not.toMatch(clearRow);

    // Never signalled: the bystander lives and the lock is still held over it.
    expect(pidAlive(fixture.bystanderPid)).toBe(true);
    expect(daemonLockHolderPid(home)).toBe(fixture.bystanderPid);
  } finally {
    await fixture.teardown();
  }
}, 30_000);

// Stale tracking of a DEAD pid (live: a durable state-file clear) beside a corroborated
// daemon.lock holder (live: the holder stop): the dry run must plan both and perform neither.
test("start --dry-run plans the corroborated holder stop and the dead-pid tracking clear without acting", async () => {
  const home = tmpHome();
  // The plan runs the launch's credential gate first, so the preview needs a credential.
  new Credential().store("gh-token", "ghp_fake_for_the_plan");
  stubIdentityProbe();
  const daemonPid = launchFakeDaemon(home, await freePort());
  try {
    await until(() => daemonLockHolderPid(home) === daemonPid);
    writeRunState({ pid: DEAD_PID, port: 4141 });

    const narration = await dryRunNarration();
    expect(narration).toMatch(new RegExp(`\\bpid {2}${DEAD_PID} -> \\(absent\\)`));
    // The dead pid is never signalled: the holder alone is in the stop line.
    expect(narration).toContain(
      `Would stop the proxy processes in the way first (pid ${daemonPid}).`,
    );

    // Never acts: the live cleanup would clear this tracking and stop this daemon.
    expect(new CopilotEnvRunState().read().pid).toBe(DEAD_PID);
    // And installs nothing: the floor gate's preview never floats, so an empty proxy home gets no
    // tree, no stage, and no record.
    expect(
      ["install", "install.next", "resolved-version.json"].filter((name) =>
        existsSync(join(proxyHome(resolveRootHome()), name)),
      ),
    ).toEqual([]);
    expect(pidAlive(daemonPid)).toBe(true);
    expect(daemonLockHolderPid(home)).toBe(daemonPid);
  } finally {
    await killAndAwaitExit(daemonPid);
  }
}, 60_000);

/** A release listing whose newest release is the running version, in the global fetch's place;
 *  `urls` records every request. */
function stubReleaseListing(): { urls: string[]; restore: () => void } {
  const urls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    urls.push(String(input));
    return Promise.resolve(
      new Response(
        JSON.stringify([
          {
            tag_name: `v${packageVersion()}`,
            published_at: "2026-01-01T00:00:00Z",
            draft: false,
            prerelease: false,
          },
        ]),
        { status: 200 },
      ),
    );
  }) as typeof fetch;
  return {
    urls,
    restore: () => {
      globalThis.fetch = realFetch;
    },
  };
}

/** What a start is watched for: the launch outcome ("[start:noop]" on stdout) and the preflight
 *  call, in order, and the start lock's holder at each preflight. */
interface StartWatch {
  events: string[];
  lockHolders: (number | null)[];
  onStdout: (chunk: string) => void;
  preflight: (opts: PreflightOptions) => ReturnType<typeof runPreflight>;
}

/** runStart's preflight seam, recording. It runs INSIDE the start lock (the marker names this
 *  process now, and is gone after), writes one line through the SHARED consola the way the
 *  installer's shim writer does from inside an applied update (it must reach stderr, while
 *  start's own narration, which precedes it, is on stdout), then runs the real preflight on its
 *  own state file and lock, so the checkout's own are untouched. */
function watchStart(stateFile: string): StartWatch {
  const events: string[] = [];
  const lockHolders: (number | null)[] = [];
  return {
    events,
    lockHolders,
    onStdout: (chunk) => {
      if (chunk.includes("[start:noop]")) events.push("noop");
    },
    preflight: (opts) => {
      events.push("preflight");
      const lock = probeFileLock(startLockPath());
      lockHolders.push(lock.kind === "held" ? lock.markerPid : null);
      consola.info("shared-consola narration from inside the preflight");
      return runPreflight({
        ...opts,
        state: new AutoupdateState(stateFile),
        lock: (nowMs, fn) =>
          withFileLock(join(dir, "update.lock"), { ...UPDATE_LOCK_POLICY, nowMs }, fn),
      });
    },
  };
}

// A fake daemon holds the home's lock AND listens on the tracked port, so the launch resolves
// as the managed-lifecycle no-op and spawns nothing. Both are awaited: the lock is taken at
// boot before the server listens, and a lock without a listener reads as a stale holder to stop.
//
//   release listing            -> a stubbed fetch whose newest release is the running version
//   preflight's state and lock -> runStart's seam, so the checkout's own are untouched
test("start runs the self-update preflight after a live launch's outcome, gated on the auto-update key", async () => {
  const home = tmpHome();
  const port = await freePort();
  const daemonPid = launchFakeDaemon(home, port);
  const stateFile = join(dir, "autoupdate-state.json");
  const { events, lockHolders, onStdout, preflight } = watchStart(stateFile);
  const listing = stubReleaseListing();
  try {
    await until(() => daemonLockHolderPid(home) === daemonPid);
    await until(() => portListening(port));
    writeRunState({ pid: daemonPid, port });
    process.env.COPILOT_API_ENTRY = join(ROOT, "test", "helpers", "fakes", "copilot-api.mjs");
    const config = new CopilotEnvConfig();
    config.set({ "daemon.auto-start": true, "update.cooldown": 0 });
    // The refusal gate runs before the managed no-op (a refusal precedes every side effect, the
    // heartbeat included); on this path the token is read, never probed.
    new Credential().store("gh-token", "ghp_fake_for_the_noop");
    const launch = {
      kind: "launch",
      dryRun: false,
      force: false,
      port: undefined,
      profile: null,
    } as const;

    // Key off (the default), a check long due: the no-op outcome, then the preflight
    // call, which checks nothing.
    writeFileSync(stateFile, JSON.stringify({ lastCheckMs: 1, lastResult: "old" }));
    await captureChannels(() => runStart(launch, preflight), { onStdout });
    expect(events).toEqual(["noop", "preflight"]);
    expect(listing.urls).toEqual([]);
    expect(JSON.parse(readFileSync(stateFile, "utf8"))).toEqual({
      lastCheckMs: 1,
      lastResult: "old",
    });

    // Key on, still due: the release check runs and its result is recorded.
    config.set({ "update.auto": true });
    const { stdout, stderr } = await captureChannels(() => runStart(launch, preflight), {
      onStdout,
    });
    expect(events).toEqual(["noop", "preflight", "noop", "preflight"]);
    // Stream routing: the preflight's shared-consola line is the ONLY stderr output (its
    // prefix is consola's reporter glyph, which differs between a TTY and CI), and none
    // of it is on stdout.
    const stderrLines = stderr.split(/\r?\n/).filter((line) => line.length > 0);
    expect(stderrLines).toHaveLength(1);
    expect(stderrLines[0]).toContain("shared-consola narration from inside the preflight");
    expect(stdout).not.toContain("shared-consola narration");
    expect(lockHolders).toEqual([process.pid, process.pid]); // both starts, under the lock
    expect(existsSync(startLockPath())).toBe(false); // released after the preflight
    expect(listing.urls).toHaveLength(1);
    expect(listing.urls[0]).toContain("/repos/Vivswan/copilot-env/releases");
    expect(JSON.parse(readFileSync(stateFile, "utf8")).lastResult).toBe("up to date");
    // Left up, never relaunched: the tracked daemon is still the fake.
    expect(new CopilotEnvRunState().read().pid).toBe(daemonPid);
    expect(pidAlive(daemonPid)).toBe(true);
  } finally {
    listing.restore();
    await killAndAwaitExit(daemonPid);
  }
}, 60_000);

// The full UP path is not reproducible here: classifyDaemonPid needs a `copilot-api ... start`
// command line, which the test runner's own pid cannot satisfy (see the "stays DOWN" test
// below). This pins the TCP liveness half alone, one listener state per row. The probe connects
// to 127.0.0.1 and ::1 concurrently and settles on the first success, so a daemon bound only to
// IPv6 loopback is still found; that row skips itself where ::1 is unavailable.
test("portListening: a real v4 or v6-only loopback listener reads true, a closed port false", async () => {
  const rows: Array<{ host: string; close: boolean; listening: boolean }> = [
    { host: "127.0.0.1", close: false, listening: true },
    { host: "127.0.0.1", close: true, listening: false },
    { host: "::1", close: false, listening: true },
  ];
  for (const row of rows) {
    let listener: { server: Server; port: number };
    try {
      listener = await listenEphemeral(row.host);
    } catch {
      if (row.host === "::1") continue; // no IPv6 loopback on this machine
      throw new Error(`could not listen on ${row.host}`);
    }
    try {
      if (row.close) await closeServer(listener.server);
      expect({ ...row, got: await portListening(listener.port, 2000) }).toEqual({
        ...row,
        got: row.listening,
      });
    } finally {
      if (!row.close) await closeServer(listener.server);
    }
  }
});

// The guard is load-bearing: a live, IDENTIFIABLE pid whose command line is not
// `copilot-api ... start`, plus a genuinely listening port, must still be DOWN, never a false UP.
//   identifiable non-daemon pid -> "no"      -> exit 1, whatever the port says
//   unreadable command line     -> "unknown" -> the port probe decides
// The true exit-0 path runs in the start/stop lifecycle against the fake proxy, whose command
// line does match. The controls: with nothing tracked (default or a named profile) the check is
// DOWN too, and the classifier's definitive "no" for a dead pid and for this runner is what keeps
// the guard honest; "unknown" (a restricted token that cannot read a command line) is reserved for
// sandboxed callers and is not reproducible here.
test("start --check stays DOWN for a live pid + listening port that is not a copilot-api daemon", async () => {
  tmpHome();
  // A named profile the store does not hold is the refusal, never a "not running" verdict.
  await expect(runStart({ kind: "check", profile: WORK })).rejects.toThrow(
    "no such profile 'work'",
  );
  seedWork();
  for (const profile of [null, WORK]) {
    await runStart({ kind: "check", profile });
    expect(process.exitCode, profile ?? "(default)").toBe(1); // nothing tracked
    resetExitCode();
  }
  expect(await classifyDaemonPid(DEAD_PID)).toBe("no");
  expect(await classifyDaemonPid(process.pid)).toBe("no");

  const { server, port } = await listenEphemeral();
  try {
    // process.pid is alive and the port listens, but the runner is identifiable as not a daemon.
    writeRunState({ pid: process.pid, port });
    expect(new CopilotEnvRunState().read().pid).toBe(process.pid);
    expect(new CopilotEnvRunState().read().port).toBe(port);

    await runStart({ kind: "check", profile: null });
    expect(process.exitCode).toBe(1);
  } finally {
    await closeServer(server);
  }
});

// No credential: the launch is refused naming the login, and the proxy is never spawned into a
// login of its own (a token it minted would live in its files, outside the store).
test("start with no stored credential refuses with the `agent auth` hint and spawns no daemon", async () => {
  const home = tmpHome();
  process.env.COPILOT_API_ENTRY = join(ROOT, "test", "helpers", "fakes", "copilot-api.mjs");
  const preflight = () => Promise.resolve();
  const launch = {
    kind: "launch",
    dryRun: false,
    force: false,
    port: undefined,
    profile: null,
  } as const;
  const before = fingerprint(dir);

  await expect(runStart(launch, preflight)).rejects.toThrow(
    "cannot start the proxy without a credential: no GitHub credential configured - run `agent auth` to log in",
  );
  // A profile that was never created is refused by name.
  await expect(runStart({ ...launch, profile: WORK }, preflight)).rejects.toThrow(
    "no such profile 'work'",
  );

  // Nothing was spawned and nothing written: no run directory, no tracked pid, no start lock
  // marker, no daemon home for the unknown profile, and no daemon.lock holder.
  expect(fingerprint(dir)).toEqual(before);
  expect(daemonLockHolderPid(home)).toBeNull();
}, 30_000);

/** Every entry under `root`, relative path -> sha256 of a file's bytes, a directory recorded as
 *  itself (so an empty run or daemon directory counts): the "nothing written" detector for a
 *  refused start, lock markers, run files, and daemon homes included. */
function fingerprint(root: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) {
        hashes[`${relative(root, path)}/`] = "directory";
        walk(path);
      } else {
        hashes[relative(root, path)] = createHash("sha256")
          .update(readFileSync(path))
          .digest("hex");
      }
    }
  };
  walk(root);
  return hashes;
}

/** A `codex` that shadows any real one on PATH and records each spawn: with the live-lookup seam
 *  OFF, the codex User-Agent's version road really spawns `codex --version`. */
function fakeCodexOnPath(): { spawns: () => string[] } {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const spawns = join(bin, "spawns");
  writeFileSync(join(bin, "codex"), `#!/bin/sh\necho codex >> "${spawns}"\necho codex-cli 1.2.3\n`);
  chmodSync(join(bin, "codex"), 0o755);
  writeFileSync(
    join(bin, "codex.cmd"),
    `@echo off\r\necho codex>>"${spawns}"\r\necho codex-cli 1.2.3\r\n`,
  );
  process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
  delete process.env[CI_NO_LIVE_LOOKUPS_ENV];
  resetCodexVersionMemo();
  return {
    spawns: () => (existsSync(spawns) ? readFileSync(spawns, "utf8").trim().split("\n") : []),
  };
}

// The refusal comes before ANY side effect: a `--force` with no credential must not stop the
// running daemon first and refuse second, which would leave the user worse off than before the
// command. The detectors: a hash of every file under the root (no lock marker, no daemon home, no
// cleared run state, the tracked pid included), the daemon alive and holding its lock, and a spawn
// ledger for the codex User-Agent's version lookup, the one spawn the refusal path used to reach.
test("start --force with no stored credential refuses before any side effect: nothing written, nothing spawned, the running daemon untouched", async () => {
  const home = tmpHome();
  const port = await freePort();
  const daemonPid = launchFakeDaemon(home, port);
  try {
    await until(() => daemonLockHolderPid(home) === daemonPid);
    await until(() => portListening(port));
    // The daemon's one log line has landed, so the log cannot change under the fingerprint.
    await until(() => readFileSync(join(home, "daemon.log"), "utf8").includes("Listening on:"));
    writeRunState({ pid: daemonPid, port });
    process.env.COPILOT_API_ENTRY = join(ROOT, "test", "helpers", "fakes", "copilot-api.mjs");
    const codex = fakeCodexOnPath();
    const before = fingerprint(dir);

    await expect(
      runStart({ kind: "launch", dryRun: false, force: true, port: undefined, profile: null }, () =>
        Promise.resolve(),
      ),
    ).rejects.toThrow(
      "cannot start the proxy without a credential: no GitHub credential configured - run `agent auth` to log in",
    );

    expect(fingerprint(dir)).toEqual(before);
    expect(pidAlive(daemonPid)).toBe(true);
    expect(daemonLockHolderPid(home)).toBe(daemonPid);
    expect(codex.spawns()).toEqual([]);
  } finally {
    await killAndAwaitExit(daemonPid);
  }
}, 60_000);
