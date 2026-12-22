import { afterEach } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Credential } from "../../src/copilot/auth/credential.ts";
import {
  COPILOT_CLI_INTEGRATION_ID,
  DEFAULT_COPILOT_API_BASE,
  INTEGRATION_ID_HEADER,
  resetIntegrationIdentityCache,
  type selectDirectIdentityAndHost,
  setIntegrationProbeFetch,
} from "../../src/copilot/integration_identity.ts";
import {
  type AvailableModel,
  type CatalogView,
  RESPONSES_ENDPOINT,
} from "../../src/copilot/models/models.ts";
import { errMessage } from "../../src/lib/errors/error.ts";
import { releaseFileLock } from "../../src/lib/fs/file_lock.ts";
import type { Fetch } from "../../src/lib/net/fetch.ts";
import { pidAlive } from "../../src/lib/os/pid.ts";
import {
  acquireDaemonLockForLife,
  daemonLockHolderPid,
  daemonLockPath,
  daemonLockVerdict,
} from "../../src/proxy/daemon/daemon_lock.ts";
import { previewProxyFloor } from "../../src/proxy/float/floor.ts";
import { proxyHome } from "../../src/proxy/float/home.ts";
import { awaitReadiness, daemonLifecycleEnv, withStartLock } from "../../src/proxy/launch.ts";
import {
  type CleanupAction,
  cleanupExistingProxies,
  listUntrackedOrphans,
  lockProtectedDaemonPids,
  planCleanup,
  trackedDaemonPids,
} from "../../src/proxy/launch_cleanup.ts";
import { daemonClientHeaders } from "../../src/proxy/launch_credential.ts";
import { syncCatalogAfterStart } from "../../src/proxy/model_aliases.ts";
import { classifyOwnedDaemonPid, isCopilotApiPid } from "../../src/proxy/process_scan.ts";
import {
  applyDefaultConfig,
  ProxyConfig,
  reportCatalogLandings,
} from "../../src/proxy/proxy_config.ts";
import { CopilotEnvRunState } from "../../src/proxy/run_state.ts";
import type { GlobalMapKey } from "../../src/store/config_registry.ts";
import { CopilotEnvConfig, type GlobalPatch } from "../../src/store/env_config.ts";
import { CopilotEnvState } from "../../src/store/env_state.ts";
import { CopilotApiPaths, profileHome } from "../../src/store/paths.ts";
import { type Profile, parseProfileName } from "../../src/store/profile.ts";
import { writeRunState } from "../helpers/agent_files.ts";
import { withColumns } from "../helpers/columns.ts";
import { defaultHomeDir, envSnapshot, isolateProxyHome } from "../helpers/env.ts";
import {
  killAndAwaitExit,
  launchAuth,
  launchFakeDaemon,
  spawnDaemonShapedChild,
  until,
  withUnprovablePidProbe,
} from "../helpers/fakes/daemon.ts";
import { requestUrl } from "../helpers/fetch_input.ts";
import { closeServer, freePort } from "../helpers/net.ts";
import { captureAllWrites, captureChannels, captureChannelsSync } from "../helpers/output.ts";
import {
  bunRunArgs,
  CHILD_VALUES,
  childValuesEnv,
  importSpecifier,
  ROOT,
  spawnChild,
} from "../helpers/run.ts";
import { expect, removeDir, test } from "../helpers/testing.ts";

// A branded fixture name: parseProfileName is the only mint for ProfileName.
const WORK = parseProfileName("work");

// A pid no real process holds (far above any OS pid ceiling we run on).
const DEAD_PID = 2_147_483_646;

// The kill command the lock-holder hint names, as this platform spells it.
const KILL = process.platform === "win32" ? "taskkill /F /PID" : "kill";

// Taken at module load, before any test touches the environment; afterEach restores it.
const restoreEnv = envSnapshot();

let dir = "";

afterEach(() => {
  restoreEnv();
  resetIntegrationIdentityCache();
  setIntegrationProbeFetch(null);
});

/** Returns the DEFAULT daemon's home, not the isolated root; `dir` (the root) owns cleanup. */
function tmpHome(): string {
  dir = isolateProxyHome("copilot-launch-");
  return defaultHomeDir();
}

// The env keys are pinned as LITERALS: they are the spawn-to-preload contract, so a
// rename on either side must fail here.
test("daemonLifecycleEnv transports home, root, and the keep-port policy per daemon", () => {
  tmpHome();
  const defaults = daemonLifecycleEnv(null, new CopilotApiPaths());
  expect(defaults.COPILOT_ENV_ROOT_HOME).toBe(dir);
  expect(defaults.COPILOT_API_SQLITE_DB_PATH).toBe(new CopilotApiPaths().sqliteDb);
  // The default daemon releases its port on auto-stop (DaemonPolicy.releasesPortOnStop).
  expect(defaults.COPILOT_ENV_DAEMON_KEEP_PORT).toBe("0");
  // A named profile's port is its stable reservation: the watchdog must keep it.
  const work = daemonLifecycleEnv(WORK, new CopilotApiPaths(WORK));
  expect(work.COPILOT_ENV_DAEMON_KEEP_PORT).toBe("1");
  expect(work.COPILOT_ENV_ROOT_HOME).toBe(dir);
});

const UA = "codex_exec/1";

function probeSpy(
  id: string | null,
  apiBase = DEFAULT_COPILOT_API_BASE,
): {
  calls: Array<{ token: string | null; userAgent: string; pinned: string | null }>;
  resolve: typeof selectDirectIdentityAndHost;
} {
  const calls: Array<{ token: string | null; userAgent: string; pinned: string | null }> = [];
  return {
    calls,
    resolve: (token, userAgent, opts = {}) => {
      calls.push({ token, userAgent, pinned: opts.pinned ?? null });
      return Promise.resolve({ integrationId: id, apiBase });
    },
  };
}

// --- resolveLaunchCredential: the decision table -------------------------------------

test("resolveLaunchCredential: a stored PAT auto-enables passthrough and probes the identity under the daemon's User-Agent", async () => {
  tmpHome();
  new Credential().store("gh-token", "ghp_stored_pat");
  const probe = probeSpy(COPILOT_CLI_INTEGRATION_ID);

  const result = (
    await launchAuth(null, {
      userAgent: UA,
      selectIdentity: probe.resolve,
    })
  ).credential;

  expect(result).toEqual({
    kind: "pat",
    token: "ghp_stored_pat",
    clientHeaders: daemonClientHeaders(UA, COPILOT_CLI_INTEGRATION_ID),
  });
  expect(probe.calls).toEqual([{ token: "ghp_stored_pat", userAgent: UA, pinned: null }]);
  // The probe was the credential's landing: its pair is the slot's now, and the next launch reads
  // it back without a request.
  expect(new CopilotEnvState().readProfileDirectPair(null)).toEqual({
    integrationId: COPILOT_CLI_INTEGRATION_ID,
    host: DEFAULT_COPILOT_API_BASE,
  });
  const never = probeSpy("copilot-developer-sandbox");
  const replayed = await launchAuth(null, {
    userAgent: UA,
    selectIdentity: never.resolve,
  });
  expect(never.calls).toEqual([]);
  expect(replayed).toEqual({
    credential: {
      kind: "pat",
      token: "ghp_stored_pat",
      clientHeaders: daemonClientHeaders(UA, COPILOT_CLI_INTEGRATION_ID),
    },
    copilotHost: DEFAULT_COPILOT_API_BASE,
  });
  // A credential write takes the pair with it: the next launch probes again, and the daemon's host
  // is the selection's own, the host its identity was accepted on, forwarded, not assumed (the spy
  // names a host the launch would never pick on its own).
  new Credential().store("gh-token", "ghp_rotated_pat");
  const moved = probeSpy(COPILOT_CLI_INTEGRATION_ID, "https://api.enterprise.githubcopilot.com");
  const { copilotHost } = await launchAuth(null, {
    userAgent: UA,
    selectIdentity: moved.resolve,
  });
  expect(copilotHost).toBe("https://api.enterprise.githubcopilot.com");
  expect(new CopilotEnvState().readProfileDirectPair(null)?.host).toBe(
    "https://api.enterprise.githubcopilot.com",
  );
});

type Launched = Awaited<ReturnType<typeof launchAuth>>["credential"];

const acceptingProbe = (): Promise<Response> =>
  Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }));

interface LaunchRow {
  /** The row's label in the assertion messages. */
  name: string;

  /** The profile launched: the default (null), or WORK, whose slot may be missing. */
  profile: Profile;

  /** The DEFAULT slot's stored credential. */
  stored: { provider: "gh-token" | "copilot"; token: string } | null;

  /** The default profile's `passthrough` setting before the launch; absent leaves it unset. */
  passthrough?: "on" | "off";

  /** A spy answering this id, or the real selector over a probe fetch that accepts. */
  identity: { spy: string | null } | "real";

  /** The credential handed to the daemon, or the refusal (no daemon is spawned). */
  credential: Launched | { refused: string };

  /** The tokens the spy was asked about, in order; the real selector leaves it empty. */
  probedTokens: string[];
}

// One decision table over the single-step launches: (profile, stored credential, passthrough
// config, identity selector) -> the credential handed to the daemon, or the refusal, and the tokens
// probed. A wrong row is a PAT sent raw, a daemon under the wrong identity, or a probe (or a daemon)
// where no credential, or a profile that was never created, forbids one.

const LAUNCH_ROWS: LaunchRow[] = [
  {
    // The daemon exchanges the token itself, and the codex identity (no id header) is what the
    // client-headers shim applies upstream: one identity per credential, passthrough or not.
    name: "copilot device-flow token: no passthrough, probed identity",
    profile: null,
    stored: { provider: "copilot", token: "gho_device_flow" },
    identity: { spy: null },
    credential: {
      kind: "token",
      token: "gho_device_flow",
      clientHeaders: daemonClientHeaders(UA, null),
    },
    probedTokens: ["gho_device_flow"],
  },
  {
    name: "passthrough off overrides even a PAT; the identity is selected all the same",
    profile: null,
    stored: { provider: "gh-token", token: "ghp_forced_off" },
    passthrough: "off",
    identity: { spy: COPILOT_CLI_INTEGRATION_ID },
    credential: {
      kind: "token",
      token: "ghp_forced_off",
      clientHeaders: daemonClientHeaders(UA, COPILOT_CLI_INTEGRATION_ID),
    },
    probedTokens: ["ghp_forced_off"],
  },
  {
    // The real selector: every credential is probed, and the codex identity is accepted first.
    name: "passthrough on forces the shim for a non-PAT token, probed like any credential",
    profile: null,
    stored: { provider: "gh-token", token: "ghu_user_to_server" },
    passthrough: "on",
    identity: "real",
    credential: {
      kind: "pat",
      token: "ghu_user_to_server",
      clientHeaders: daemonClientHeaders(UA, null),
    },
    probedTokens: [],
  },
  {
    // The daemon never logs in on its own: no credential is a refusal naming the login, on a
    // TTY or headless alike, before anything is probed or spawned.
    name: "nothing resolved: refused with the `agent auth` hint, nothing probed",
    profile: null,
    stored: null,
    identity: { spy: null },
    credential: {
      refused:
        "cannot start the proxy without a credential: no GitHub credential configured - run `agent auth` to log in",
    },
    probedTokens: [],
  },
  {
    // Hard-empty, not the default token: a named profile NEVER falls back to the default
    // credential, and one that was never created is named as such (not sent to `agent auth`).
    name: "a named profile never falls back to the default credential",
    profile: WORK,
    stored: { provider: "gh-token", token: "ghp_default_only" },
    identity: { spy: COPILOT_CLI_INTEGRATION_ID },
    credential: {
      refused: [
        "no such profile 'work'.",
        "  no profiles exist",
        "Fix:",
        "  agent profile work add --direct|--proxy  create it",
      ].join("\n"),
    },
    probedTokens: [],
  },
];

test("a daemon launch: the credential, refusal, and probe decision per stored credential and config", async () => {
  for (const row of LAUNCH_ROWS) {
    dir = removeDir(dir);
    resetIntegrationIdentityCache();
    setIntegrationProbeFetch(null);
    tmpHome();
    if (row.stored) new Credential().store(row.stored.provider, row.stored.token);
    if (row.passthrough) new CopilotEnvConfig().setProfile(null, { passthrough: row.passthrough });
    const probe = probeSpy(row.identity === "real" ? null : row.identity.spy);
    if (row.identity === "real") setIntegrationProbeFetch(acceptingProbe);

    const credential: Launched | { refused: string } = await launchAuth(row.profile, {
      userAgent: UA,
      ...(row.identity === "real" ? {} : { selectIdentity: probe.resolve }),
    }).then(
      (auth) => auth.credential,
      (e: unknown) => ({ refused: errMessage(e) }),
    );

    expect({ name: row.name, credential, probedTokens: probe.calls.map((c) => c.token) }).toEqual({
      name: row.name,
      credential: row.credential,
      probedTokens: row.probedTokens,
    });
    // Every probe runs under the daemon's User-Agent, unpinned.
    for (const call of probe.calls) {
      expect(call).toMatchObject({ userAgent: UA, pinned: null });
    }
  }
});

test("resolveLaunchCredential: a pinned integration-id reaches the probe as the pin", async () => {
  tmpHome();
  new Credential().store("gh-token", "ghp_pinned");
  new CopilotEnvConfig().setProfile(null, { identity: "copilot-developer-sandbox" });
  const probe = probeSpy("copilot-developer-sandbox");

  const result = (
    await launchAuth(null, {
      userAgent: UA,
      selectIdentity: probe.resolve,
    })
  ).credential;

  expect(result).toEqual({
    kind: "pat",
    token: "ghp_pinned",
    clientHeaders: daemonClientHeaders(UA, "copilot-developer-sandbox"),
  });
  expect(probe.calls).toEqual([
    { token: "ghp_pinned", userAgent: UA, pinned: "copilot-developer-sandbox" },
  ]);
  // The probe ran under the pin, so only the host half is the probe's own answer and only it is
  // stored (landDirectPair's rule): the identity half stays unprobed for the day the pin clears.
  expect(new CopilotEnvState().readProfileDirectPair(null)).toEqual({
    host: DEFAULT_COPILOT_API_BASE,
  });
  // With both halves known (the pin, the stored host) nothing probes; the daemon sends the pin.
  const never = probeSpy(COPILOT_CLI_INTEGRATION_ID);
  const overlaid = (
    await launchAuth(null, {
      userAgent: UA,
      selectIdentity: never.resolve,
    })
  ).credential;
  expect(never.calls).toEqual([]);
  expect(overlaid).toEqual({
    kind: "pat",
    token: "ghp_pinned",
    clientHeaders: daemonClientHeaders(UA, "copilot-developer-sandbox"),
  });
  // Clearing the pin leaves the identity half unprobed: the next launch selects again (under
  // `auto` the host is the selection's too) and stores what it probed.
  new CopilotEnvConfig().setProfile(null, { identity: "auto" });
  const probe2 = probeSpy(COPILOT_CLI_INTEGRATION_ID);
  const cleared = (
    await launchAuth(null, {
      userAgent: UA,
      selectIdentity: probe2.resolve,
    })
  ).credential;
  expect(probe2.calls).toEqual([{ token: "ghp_pinned", userAgent: UA, pinned: null }]);
  expect(cleared).toEqual({
    kind: "pat",
    token: "ghp_pinned",
    clientHeaders: daemonClientHeaders(UA, COPILOT_CLI_INTEGRATION_ID),
  });
  expect(new CopilotEnvState().readProfileDirectPair(null)).toEqual({
    integrationId: COPILOT_CLI_INTEGRATION_ID,
    host: DEFAULT_COPILOT_API_BASE,
  });
});

test("resolveLaunchCredential: PAT + real probe -- the injected fetch's accepted identity wins", async () => {
  tmpHome();
  new Credential().store("gh-token", "github_pat_finegrained");
  // Mirrors the live endpoint: a PAT under the codex identity draws the 400 below, the CLI id is accepted.
  const stub: Fetch = (input, init) => {
    const url = requestUrl(input);
    if (url.includes("/copilot_internal/user")) {
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    }
    const id = new Headers(init?.headers).get(INTEGRATION_ID_HEADER);
    return Promise.resolve(
      id === COPILOT_CLI_INTEGRATION_ID
        ? new Response(JSON.stringify({ data: [] }), { status: 200 })
        : new Response("Personal Access Tokens are not supported", { status: 400 }),
    );
  };
  setIntegrationProbeFetch(stub);

  const result = (
    await launchAuth(null, {
      userAgent: UA,
    })
  ).credential;

  expect(result).toEqual({
    kind: "pat",
    token: "github_pat_finegrained",
    clientHeaders: daemonClientHeaders(UA, COPILOT_CLI_INTEGRATION_ID),
  });
});

// --- the orphan-sweep exclusion set --------------------------------------------------

test("an UNPROVEN process scan skips the sweep and SAYS so; a proven-empty scan is silent", async () => {
  tmpHome();
  // A silent [] off a failed scan would read as a clean machine, so the skip must be said.
  const unproven = await captureAllWrites(async () => {
    expect(
      await listUntrackedOrphans(1, 2, new Set(), () => Promise.resolve("unproven" as const)),
    ).toEqual([]);
  });
  expect(unproven).toContain("Skipping the orphan sweep");
  expect(unproven).toContain("the process scan failed");
  // Control: a completed empty scan is silent.
  const provenEmpty = await captureAllWrites(async () => {
    expect(await listUntrackedOrphans(1, 2, new Set(), () => Promise.resolve([]))).toEqual([]);
  });
  expect(provenEmpty).not.toContain("Skipping the orphan sweep");
});

// The lock keep-signal reads every daemon home, default and profile alike: a daemon whose run-state
// tracking was lost is protected by its lock alone, so a home the scan skipped would let the sweep
// list it. This test process holds the lock, standing in for that daemon under an empty keep set.
test("a live daemon.lock holder in any daemon home is never listed for the sweep, whatever its argv", async () => {
  const home = tmpHome();
  const listPids = () => Promise.resolve([process.pid, 333]);
  // Acquiring creates the profile home dir, which is what profileHomeNames enumerates.
  for (const lockedHome of [home, profileHome(WORK)]) {
    expect(acquireDaemonLockForLife(lockedHome, { waitMs: 0 })).toBe(true);
    try {
      expect({ lockedHome, spares: lockProtectedDaemonPids() }).toEqual({
        lockedHome,
        spares: { kind: "pids", pids: new Set([process.pid]) },
      });
      expect(await listUntrackedOrphans(1, 2, new Set(), listPids), lockedHome).toEqual([333]);
    } finally {
      releaseFileLock(daemonLockPath(lockedHome));
    }
    // Control: with the lock released, the same pid IS sweepable again.
    expect(lockProtectedDaemonPids(), lockedHome).toEqual({ kind: "pids", pids: new Set() });
    expect(await listUntrackedOrphans(1, 2, new Set(), listPids), lockedHome).toEqual([
      process.pid,
      333,
    ]);
  }
});

// A lock probe that cannot read the marker (the marker IS the lock, so a malformed one is a
// leftover to take over, never a nameless holder) reads indeterminate: the sweep lists nothing and
// the holder stop skips. Reading it as "nobody there" would sweep a protected daemon.
test("a lock probe that cannot name a holder reads indeterminate: the sweep lists nothing, the holder stop skips", async () => {
  const home = tmpHome();
  const listPids = () => Promise.resolve([333]);
  // Control: with no lock at all, 333 is sweepable.
  expect(await listUntrackedOrphans(1, 2, new Set(), listPids)).toEqual([333]);

  const rows: Array<{ name: string; arrange: () => void; restore: () => void }> = [
    {
      // A directory at the marker path: the probe's marker read fails with a non-ENOENT error,
      // so the home's lock state is "failed to look", not "nobody there".
      name: "unreadable marker",
      arrange: () => mkdirSync(daemonLockPath(home), { recursive: true }),
      restore: () => rmSync(daemonLockPath(home), { recursive: true, force: true }),
    },
  ];
  for (const row of rows) {
    row.arrange();
    try {
      expect({ name: row.name, spares: lockProtectedDaemonPids() }).toEqual({
        name: row.name,
        spares: { kind: "indeterminate", home },
      });
      expect(await listUntrackedOrphans(1, 2, new Set(), listPids), row.name).toEqual([]);
      // The full cleanup neither signals anyone (the anonymous holder is us) nor throws.
      await cleanupUnderLock(null, new CopilotEnvRunState(), NO_ORPHANS);
    } finally {
      row.restore();
    }
  }
});

// The keep set spans the default daemon AND every profile's; a port-only reservation tracks no pid.
test("the exclusion set end-to-end: the default's and another profile's tracked daemons are not orphans", async () => {
  tmpHome();
  writeRunState({ pid: 111 });
  writeRunState({ pid: 222, port: 4242 }, WORK);
  writeRunState({ port: 4343 }, parseProfileName("portonly"));
  const listPids = () => Promise.resolve([111, 222, 333]);
  const orphans = await listUntrackedOrphans(
    process.pid,
    process.ppid,
    trackedDaemonPids(),
    listPids,
  );
  expect(orphans).toEqual([333]);
});

// --- cleanupExistingProxies: the this-home lock-holder recovery --------------------------
//
// A live daemon.lock holder whose run state was lost is spared by the sweep and out of the
// tracked stop's reach, so the start cleanup stops THIS home's holder, tracked or not, but
// only when the owner-filtered process scan corroborates it as our daemon. On a shared
// (NFS/SMB) home the lock can be another host's daemon and its marker pid names an innocent
// local process; run state only proves a pid was ours once.
//   another home's holder   -> spared
//   uncorroborated holder   -> left; the preload's lock acquisition fails legibly

/** An inert machine-wide scan: no orphans, so only the tracked/holder stops can act. */
const NO_ORPHANS = (): Promise<number[]> => Promise.resolve([]);

async function cleanupUnderLock(
  profile: Profile,
  state: CopilotEnvRunState,
  listPids?: (myPid: number, myPpid: number) => Promise<number[]>,
): Promise<void> {
  await withStartLock(() => cleanupExistingProxies(profile, state, listPids));
}

// --- planCleanup: the enumerated decision source (executed live, narrated by --dry-run) --

test("planCleanup: a dead tracked pid plans only the tracking clear, orphans enumerated", async () => {
  const home = tmpHome();
  writeRunState({ pid: DEAD_PID, port: 4141 });
  // process.pid stands in as the injected "orphan": alive, untracked, holding no lock.
  const plan = await planCleanup(home, null, new CopilotEnvRunState(), () =>
    Promise.resolve([process.pid]),
  );
  expect(plan).toEqual([
    { kind: "clear-tracking", pid: DEAD_PID },
    { kind: "stop-orphan", pid: process.pid },
  ] satisfies CleanupAction[]);
  // Planning is read-only: the stale tracking survives until the EXECUTION clears it.
  expect(new CopilotEnvRunState().read().pid).toBe(DEAD_PID);
});

test("planCleanup: a corroborated lock holder is planned for the stop even while tracked (the deferred tracked stop)", async () => {
  const home = tmpHome();
  const pid = launchFakeDaemon(home, await freePort());
  try {
    await until(() => daemonLockVerdict(home, pid) === "alive");
    writeRunState({ pid, port: 4141 });

    // The lock's "alive" verdict defers the tracked stop to the holder stop, and the
    // corroboration must not refuse the holder over the very tracking this plan clears.
    expect(await planCleanup(home, null, new CopilotEnvRunState(), NO_ORPHANS)).toEqual([
      { kind: "clear-tracking", pid },
      { kind: "stop-holder", pid },
    ] satisfies CleanupAction[]);

    // Planning is read-only: nothing signalled, nothing cleared.
    expect(pidAlive(pid)).toBe(true);
    expect(new CopilotEnvRunState().read().pid).toBe(pid);
  } finally {
    await killAndAwaitExit(pid);
  }
}, 60_000);

// The corroboration exempts the RECORD this plan clears, never the pid: a second slot tracking
// the same pid still refuses the holder stop. A pid-equality exemption would pass here.
test("planCleanup: a holder another slot ALSO tracks is refused, even with this slot's clear planned", async () => {
  const home = tmpHome();
  const pid = launchFakeDaemon(home, await freePort());
  try {
    await until(() => daemonLockVerdict(home, pid) === "alive");
    writeRunState({ pid, port: 4141 });
    writeRunState({ pid, port: 4242 }, WORK); // the surviving second claim

    expect(await planCleanup(home, null, new CopilotEnvRunState(), NO_ORPHANS)).toEqual([
      { kind: "clear-tracking", pid },
      { kind: "leave-holder", pid },
    ] satisfies CleanupAction[]);

    // Executed, the leave is said in the scannable shape, laid out at 80 columns, and the holder
    // lives on under its lock.
    const said = await withColumns(80, () =>
      captureAllWrites(() => cleanupUnderLock(null, new CopilotEnvRunState(), NO_ORPHANS)),
    );
    // The kill is the host's own (taskkill on Windows), and its cell width moves the wrap with the
    // pid's digits, so the Fix row is compared with its whitespace collapsed.
    expect(said).toContain(
      [
        `Leaving the daemon.lock holder (pid=${pid}) alone.`,
        "  that pid not identifiable as our daemon from this host",
        "  a shared home's daemon on another host, or an unreadable process table",
        "  the launch below blocked at its lock acquisition by the held lock",
        "Fix:",
        "",
      ].join("\n"),
    );
    expect(said.replace(/\s+/g, " ")).toContain(
      `Fix: ${KILL} ${pid} on the host whose daemon holds the lock; the pid is that host's`,
    );
    expect(pidAlive(pid)).toBe(true);
    expect(daemonLockHolderPid(home)).toBe(pid);
  } finally {
    await killAndAwaitExit(pid);
  }
}, 60_000);

test("planCleanup: a tracked pre-lock daemon (no lock) plans the argv-gated stop, then the clear", async () => {
  const home = tmpHome();
  // The fake proxy WITHOUT the daemon preloads: daemon-shaped argv, no daemon.lock --
  // exactly the "unproven" verdict the argv-gated tracked stop exists for.
  const child = spawnDaemonShapedChild(join(ROOT, "test", "helpers", "fakes", "copilot-api.mjs"));
  try {
    // Wait until the argv scan can actually see the spawn (the plan's identity gate).
    await until(() => isCopilotApiPid(child.pid));
    writeRunState({ pid: child.pid, port: 4141 });

    expect(await planCleanup(home, null, new CopilotEnvRunState(), NO_ORPHANS)).toEqual([
      { kind: "stop-tracked", pid: child.pid },
      { kind: "clear-tracking", pid: child.pid },
    ] satisfies CleanupAction[]);

    // Planning is read-only: the daemon-shaped child was never signalled.
    expect(pidAlive(child.pid)).toBe(true);
  } finally {
    await killAndAwaitExit(child.pid);
  }
}, 30_000);

test("cleanupExistingProxies: a live lock holder with NO run state is stopped, and a new daemon re-acquires", async () => {
  const home = tmpHome();
  const oldPid = launchFakeDaemon(home, await freePort());
  let newPid: number | null = null;
  try {
    await until(() => daemonLockVerdict(home, oldPid) === "alive");
    // The lost-run-state premise: nothing tracked, so the tracked stop cannot reach the
    // holder and the sweep (inert here regardless) would only spare it.
    expect(new CopilotEnvRunState().read().pid).toBeUndefined();

    await cleanupUnderLock(null, new CopilotEnvRunState(), NO_ORPHANS);

    // The holder was stopped and its lock reads dead by pid -- genuinely released, not
    // merely unobserved.
    await until(() => !pidAlive(oldPid));
    await until(() => daemonLockVerdict(home, oldPid) === "dead");

    // And the recovery is real: a NEW daemon launches and re-acquires this home's lock
    // (what the preload's bounded acquisition does at every `agent start`).
    newPid = launchFakeDaemon(home, await freePort());
    const started = newPid;
    await until(() => daemonLockVerdict(home, started) === "alive");
    expect(daemonLockHolderPid(home)).toBe(started);
  } finally {
    // Nested: the first wait can end with the deadline's error, and neither daemon is the
    // harness's to kill.
    try {
      await killAndAwaitExit(oldPid);
    } finally {
      if (newPid !== null) await killAndAwaitExit(newPid);
    }
  }
}, 60_000);

test("cleanupExistingProxies: a DIFFERENT home's live lock holder is untouched by this start", async () => {
  const home = tmpHome();
  const workPid = launchFakeDaemon(profileHome(WORK), await freePort());
  try {
    await until(() => daemonLockVerdict(profileHome(WORK), workPid) === "alive");
    // Control: the DEFAULT home (the one this start cleans) holds no lock, and the
    // machine-wide scan DOES see the profile's daemon -- only the lock spares it.
    expect(daemonLockHolderPid(home)).toBe(null);

    await cleanupUnderLock(null, new CopilotEnvRunState(), () => Promise.resolve([workPid]));

    expect(pidAlive(workPid)).toBe(true);
    expect(daemonLockHolderPid(profileHome(WORK))).toBe(workPid);
  } finally {
    await killAndAwaitExit(workPid);
  }
}, 60_000);

test("cleanupExistingProxies: a pre-lock daemon (no lock) with lost run state is still swept by argv signature", async () => {
  const home = tmpHome();
  const port = await freePort();
  // The fake proxy WITHOUT the daemon preloads -- exactly what a pre-lock release
  // launched: daemon-shaped argv, no daemon.lock.
  const child = spawnDaemonShapedChild(join(ROOT, "test", "helpers", "fakes", "copilot-api.mjs"), [
    "start",
    "--port",
    String(port),
  ]);
  try {
    // Controls: alive, no lock, nothing tracked, so only the argv-signature sweep can reach it.
    expect(pidAlive(child.pid)).toBe(true);
    expect(daemonLockHolderPid(home)).toBe(null);
    expect(new CopilotEnvRunState().read().pid).toBeUndefined();

    await cleanupUnderLock(null, new CopilotEnvRunState(), () => Promise.resolve([child.pid]));

    await child.exited; // the sweep's SIGTERM (TerminateProcess on Windows) ends it
    expect(pidAlive(child.pid)).toBe(false);
  } finally {
    await killAndAwaitExit(child.pid);
  }
}, 30_000);

// A pid the plan listed but a fresh scan no longer returns (exited and recycled during the
// tracked/holder grace) is never signalled. The bystander is not daemon-shaped and pidAlive
// alone would pass it, so only the fresh-scan intersect protects it.
test("cleanupExistingProxies: a planned orphan a fresh scan no longer lists is not signalled", async () => {
  const home = tmpHome();
  const script = join(home, "bystander.ts");
  writeFileSync(script, "setInterval(() => {}, 60_000);\n");
  const child = spawnChild(process.execPath, {
    args: [...bunRunArgs(), script],
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    let scans = 0;
    await cleanupUnderLock(null, new CopilotEnvRunState(), () => {
      scans++;
      return Promise.resolve(scans === 1 ? [child.pid] : []);
    });

    // Never TERM'd (a signal would have ended the plain script), and the empty
    // confirmation also ended the sweep: no grace wait, no survivor pass.
    expect(pidAlive(child.pid)).toBe(true);
    expect(scans).toBe(2);
  } finally {
    await killAndAwaitExit(child.pid);
  }
}, 30_000);

test("cleanupExistingProxies: the tracked-pid path still stops a tracked daemon and clears state", async () => {
  const home = tmpHome();
  const port = await freePort();
  const pid = launchFakeDaemon(home, port);
  try {
    await until(() => daemonLockVerdict(home, pid) === "alive");
    writeRunState({ pid, port });

    await cleanupUnderLock(null, new CopilotEnvRunState(), NO_ORPHANS);

    await until(() => !pidAlive(pid));
    const after = new CopilotEnvRunState().read();
    expect(after.pid).toBeUndefined();
    expect(after.port).toBeUndefined(); // the default daemon releases its port on stop
  } finally {
    await killAndAwaitExit(pid);
  }
}, 60_000);

test("cleanupExistingProxies: a lock-dead tracked pid is never signalled, and tracking clears", async () => {
  const home = tmpHome();
  // The tracked pid is OUR OWN live pid under a FREE lock naming it (the daemon that
  // wrote the marker died): neither the tracked stop nor the holder stop may signal it,
  // or this very test process would be killed here.
  mkdirSync(home, { recursive: true });
  writeFileSync(daemonLockPath(home), `${process.pid}\n${Date.now()}\n`);
  writeRunState({ pid: process.pid, port: 4141 });

  await cleanupUnderLock(null, new CopilotEnvRunState(), NO_ORPHANS);

  expect(new CopilotEnvRunState().read().pid).toBeUndefined();
});

test("cleanupExistingProxies: a lock THIS process holds is never signalled (self-guard)", async () => {
  const home = tmpHome();
  // Not a production shape (the CLI never holds a daemon lock), but the safety bias is
  // pinned: when the holder is ourselves, fall through to the preload's legible
  // two-daemons failure rather than signalling the running process.
  expect(acquireDaemonLockForLife(home, { waitMs: 0 })).toBe(true);
  try {
    await cleanupUnderLock(null, new CopilotEnvRunState(), NO_ORPHANS);
    // Still alive (this line runs) and still the holder.
    expect(daemonLockHolderPid(home)).toBe(process.pid);
  } finally {
    releaseFileLock(daemonLockPath(home));
  }
});

// Windows has no trappable SIGTERM (process.kill maps to TerminateProcess), so the escalation
// tests below are POSIX-only. Their holder scripts are named copilot-api-* and given `start`:
// the argv signature classifyDaemonPid needs before an untracked holder is signalled.

/** The lock module as the holder scripts import it from their temp dir. */
const DAEMON_LOCK_SPECIFIER = importSpecifier(
  join(ROOT, "src", "proxy", "daemon", "daemon_lock.ts"),
);

/** The holder fixtures trap SIGTERM, which Windows cannot deliver. */
const posixTest = process.platform === "win32" ? test.skipIf(true) : test;

posixTest(
  "cleanupExistingProxies: a holder that ignores SIGTERM draws the SIGKILL escalation, bound to the lock",
  async () => {
    const home = tmpHome();
    const ready = join(home, "ready");
    const holderScript = join(home, "copilot-api-holder.ts");
    // A daemon-shaped holder that swallows SIGTERM while keeping the lock -- the
    // escalation must fire on "still the holder after the grace", not on a bare
    // pid-liveness read.
    writeFileSync(
      holderScript,
      `import { writeFileSync } from "node:fs";\n` +
        `import { acquireDaemonLockForLife } from ${DAEMON_LOCK_SPECIFIER};\n` +
        `if (!acquireDaemonLockForLife(${CHILD_VALUES}.home)) process.exit(1);\n` +
        `process.on("SIGTERM", () => {});\n` +
        `writeFileSync(${CHILD_VALUES}.ready, "locked");\n` +
        "setInterval(() => {}, 60_000);\n",
    );
    const child = spawnDaemonShapedChild(holderScript, ["start"], childValuesEnv({ home, ready }));
    try {
      await until(() => existsSync(ready));
      expect(daemonLockHolderPid(home)).toBe(child.pid);

      await cleanupUnderLock(null, new CopilotEnvRunState(), NO_ORPHANS);

      // SIGTERM was ignored, so only the SIGKILL escalation explains the death -- and the
      // lock reads dead by pid afterwards (released by the OS at process death).
      await until(() => !pidAlive(child.pid));
      await until(() => daemonLockVerdict(home, child.pid) === "dead");
    } finally {
      await killAndAwaitExit(child.pid);
    }
  },
  30_000,
);

// Negative control: the SIGKILL is bound to still holding the lock, not to pid liveness,
// which a recycled pid would satisfy.
posixTest(
  "cleanupExistingProxies: a holder that releases the lock on SIGTERM but stays alive is NOT force-killed",
  async () => {
    const home = tmpHome();
    const ready = join(home, "ready");
    const holderScript = join(home, "copilot-api-holder.ts");
    writeFileSync(
      holderScript,
      `import { writeFileSync } from "node:fs";\n` +
        `import { acquireDaemonLockForLife, daemonLockPath } from ${DAEMON_LOCK_SPECIFIER};\n` +
        `import { releaseFileLock } from ${importSpecifier(
          join(ROOT, "src", "lib", "fs", "file_lock.ts"),
        )};\n` +
        `if (!acquireDaemonLockForLife(${CHILD_VALUES}.home)) process.exit(1);\n` +
        `process.on("SIGTERM", () => releaseFileLock(daemonLockPath(${CHILD_VALUES}.home)));\n` +
        `writeFileSync(${CHILD_VALUES}.ready, "locked");\n` +
        "setInterval(() => {}, 60_000);\n",
    );
    const child = spawnDaemonShapedChild(holderScript, ["start"], childValuesEnv({ home, ready }));
    try {
      await until(() => existsSync(ready));
      expect(daemonLockHolderPid(home)).toBe(child.pid);

      await cleanupUnderLock(null, new CopilotEnvRunState(), NO_ORPHANS);

      // The lock is gone (the SIGTERM handler released it) but the process was left
      // alive: the escalation re-derived its proof and found no holder to kill.
      expect(daemonLockHolderPid(home)).toBe(null);
      expect(pidAlive(child.pid)).toBe(true);
    } finally {
      await killAndAwaitExit(child.pid);
    }
  },
  30_000,
);

// Shared-home hazard (a daemon home can sit on NFS/SMB; run state is per-host, the lock is
// one file): another host's daemon holds the lock and its marker pid names an innocent local
// process. The remote holder keeps the lock through the whole grace, so a lock-bound
// escalation without host-local corroboration would kill the bystander every time.
test("cleanupExistingProxies: a held lock naming a local NON-daemon pid is never signalled (shared home)", async () => {
  const home = tmpHome();
  // The bystander: a live local process whose argv is nothing like a daemon.
  const script = join(home, "bystander.ts");
  writeFileSync(script, "setInterval(() => {}, 60_000);\n");
  const child = spawnChild(process.execPath, {
    args: [...bunRunArgs(), script],
    stdout: "ignore",
    stderr: "ignore",
  });
  // This test process stands in for the remote daemon: it holds the lock through the whole
  // cleanup while the marker names the bystander's pid.
  expect(acquireDaemonLockForLife(home, { waitMs: 0 })).toBe(true);
  try {
    writeFileSync(daemonLockPath(home), `${child.pid}\n${Date.now()}\n`);
    // Controls: the consult DOES name the bystander, and it is alive.
    expect(daemonLockHolderPid(home)).toBe(child.pid);
    expect(pidAlive(child.pid)).toBe(true);

    await cleanupUnderLock(null, new CopilotEnvRunState(), NO_ORPHANS);

    // Never signalled (a TERM would have ended the plain script), and the lock is
    // still held: a real start now fails legibly in the preload's lock acquisition.
    expect(pidAlive(child.pid)).toBe(true);
    expect(daemonLockHolderPid(home)).toBe(child.pid);
  } finally {
    // Our own lock first: the wait can end with the deadline's error.
    releaseFileLock(daemonLockPath(home));
    await killAndAwaitExit(child.pid);
  }
}, 30_000);

// The tracked variant: our daemon crashed with its state pid uncleared, the remote daemon's
// marker wrote the same number, and the local number was recycled onto an innocent process.
// Run state only proves the pid was ours once, so the lock's "alive" verdict alone must not
// authorize a signal.
test("cleanupExistingProxies: stale tracking + a held lock naming a local NON-daemon pid is never signalled", async () => {
  const home = tmpHome();
  const script = join(home, "bystander.ts");
  writeFileSync(script, "setInterval(() => {}, 60_000);\n");
  const child = spawnChild(process.execPath, {
    args: [...bunRunArgs(), script],
    stdout: "ignore",
    stderr: "ignore",
  });
  expect(acquireDaemonLockForLife(home, { waitMs: 0 })).toBe(true);
  try {
    writeFileSync(daemonLockPath(home), `${child.pid}\n${Date.now()}\n`);
    writeRunState({ pid: child.pid, port: 4141 }); // the stale record naming the bystander
    // Control: held lock + marker naming the tracked pid reads "alive", the verdict that must
    // not authorize a signal on its own.
    expect(daemonLockVerdict(home, child.pid)).toBe("alive");

    await cleanupUnderLock(null, new CopilotEnvRunState(), NO_ORPHANS);

    // Never signalled, tracking cleared, lock still held: the start would then fail
    // legibly in the preload rather than kill the innocent local process.
    expect(pidAlive(child.pid)).toBe(true);
    expect(daemonLockHolderPid(home)).toBe(child.pid);
    expect(new CopilotEnvRunState().read().pid).toBeUndefined();
  } finally {
    // Our own lock first: the wait can end with the deadline's error.
    releaseFileLock(daemonLockPath(home));
    await killAndAwaitExit(child.pid);
  }
}, 30_000);

test("cleanupExistingProxies: an unreadable lock in ANOTHER home defers the holder stop (fail closed)", async () => {
  const home = tmpHome();
  const pid = launchFakeDaemon(home, await freePort());
  try {
    await until(() => daemonLockVerdict(home, pid) === "alive");
    // Another profile home whose lock state cannot be read: corroboration can no longer
    // prove the holder is not THAT home's daemon, so nothing may be signalled.
    mkdirSync(daemonLockPath(profileHome(WORK)), { recursive: true });

    await cleanupUnderLock(null, new CopilotEnvRunState(), NO_ORPHANS);

    expect(pidAlive(pid)).toBe(true);
    expect(daemonLockHolderPid(home)).toBe(pid);

    // Control: with the other home readable again, the same start recovers as usual.
    rmSync(daemonLockPath(profileHome(WORK)), { recursive: true, force: true });
    await cleanupUnderLock(null, new CopilotEnvRunState(), NO_ORPHANS);
    await until(() => !pidAlive(pid));
  } finally {
    await killAndAwaitExit(pid);
  }
}, 60_000);

// The escalation re-runs FULL corroboration at the deadline: a TERM survivor that BECOMES
// another home's lock holder during the grace no longer corroborates, so it draws no
// SIGKILL even though it still holds this home's lock and still looks like a daemon.
posixTest(
  "cleanupExistingProxies: a TERM survivor that acquires another home's lock mid-grace is NOT force-killed",
  async () => {
    const home = tmpHome();
    const workHome = profileHome(WORK);
    const ready = join(home, "ready");
    const holderScript = join(home, "copilot-api-holder.ts");
    writeFileSync(
      holderScript,
      `import { writeFileSync } from "node:fs";\n` +
        `import { acquireDaemonLockForLife } from ${DAEMON_LOCK_SPECIFIER};\n` +
        `if (!acquireDaemonLockForLife(${CHILD_VALUES}.home)) process.exit(1);\n` +
        `process.on("SIGTERM", () => {\n` +
        `  if (!acquireDaemonLockForLife(${CHILD_VALUES}.workHome, { waitMs: 0 })) process.exit(1);\n` +
        `});\n` +
        `writeFileSync(${CHILD_VALUES}.ready, "locked");\n` +
        "setInterval(() => {}, 60_000);\n",
    );
    const child = spawnDaemonShapedChild(
      holderScript,
      ["start"],
      childValuesEnv({ home, ready, workHome }),
    );
    try {
      await until(() => existsSync(ready));
      expect(daemonLockHolderPid(home)).toBe(child.pid);

      await cleanupUnderLock(null, new CopilotEnvRunState(), NO_ORPHANS);

      // Alive and holding BOTH locks: the TERM was corroborated and sent, then the
      // SIGKILL was refused once the pid read as another home's holder.
      expect(pidAlive(child.pid)).toBe(true);
      expect(daemonLockHolderPid(home)).toBe(child.pid);
      expect(daemonLockHolderPid(workHome)).toBe(child.pid);
    } finally {
      await killAndAwaitExit(child.pid);
    }
  },
  30_000,
);

// --- awaitReadiness: the EADDRINUSE bind race ------------------------------------------

function seedLog(home: string, content: string): string {
  const logFile = join(home, "start.log");
  writeFileSync(logFile, content);
  return logFile;
}

// (log content, pin, strict-port) -> the failure's own wording, and never a relaunch. A wrong row
// relaunches off a pinned port, or reports a lost bind race as a plain start failure.
test("awaitReadiness: a lost bind race under a pin or strict-port, or a dead daemon, fails in its own words and never relaunches", async () => {
  const rows: Array<{
    log: string;
    port: number;
    pinnedPort: number | undefined;
    strict: boolean;
    error: (logFile: string) => string;
    hint?: string;
  }> = [
    {
      log: "error: EADDRINUSE address already in use\n",
      port: 4545,
      pinnedPort: 4545,
      strict: false,
      error: (logFile) =>
        `port 4545 was taken by another process just before launch. See ${logFile}`,
    },
    {
      log: "EADDRINUSE\n",
      port: 4646,
      pinnedPort: undefined,
      strict: true,
      error: (logFile) =>
        `port 4646 was taken by another process just before launch (daemon.strict-port is on, so no auto-increment). See ${logFile}`,
    },
    {
      log: "Failed to get Copilot token: 403\n",
      port: 4747,
      pinnedPort: undefined,
      strict: false,
      error: (logFile) => `the proxy failed to start. See ${logFile}`,
      // The token-exchange hint in the scannable shape at 80 columns: the second description
      // wraps under its own column, never under the command.
      hint: [
        "The credential was not accepted by Copilot's token exchange.",
        "Pick one:",
        "  agent profile set passthrough on  a gh-cli or PAT credential needs passthrough",
        "  agent auth --provider copilot     any other credential: re-authenticate with a",
        "                                    Copilot-capable login",
        "",
      ].join("\n"),
    },
  ];
  for (const row of rows) {
    dir = removeDir(dir);
    const home = tmpHome();
    if (row.strict) new CopilotEnvConfig().set({ "daemon.strict-port": true });
    const logFile = seedLog(home, row.log);
    let relaunches = 0;
    const said = await withColumns(80, () =>
      captureAllWrites(async () => {
        await expect(
          awaitReadiness({
            pid: DEAD_PID,
            port: row.port,
            logFile,
            profile: null,
            pinnedPort: row.pinnedPort,
            state: new CopilotEnvRunState(),
            relaunch: () => {
              relaunches++;
              return DEAD_PID;
            },
            config: new CopilotEnvConfig(),
          }),
        ).rejects.toThrow(row.error(logFile));
      }),
    );
    expect({ port: row.port, relaunches }).toEqual({ port: row.port, relaunches: 0 });
    if (row.hint !== undefined) expect(said).toContain(row.hint);
  }
});

test("awaitReadiness: an unpinned bind race retries on a different port and tails to readiness", async () => {
  const home = tmpHome();
  const base = await freePort();
  const logFile = seedLog(home, "EADDRINUSE\n");
  const state = new CopilotEnvRunState();
  const relaunchPorts: number[] = [];

  const live = await awaitReadiness({
    pid: DEAD_PID,
    port: base,
    logFile,
    profile: null,
    pinnedPort: undefined,
    state,
    relaunch: (port) => {
      relaunchPorts.push(port);
      writeFileSync(logFile, "Listening on: http://127.0.0.1\n");
      return process.pid; // alive, and the log already reads ready
    },
    config: new CopilotEnvConfig(),
    // Injected: a real scan from an ephemeral base can hit the top of the range
    // on Windows runners (reserved blocks near 65535) and find nothing.
    findPort: (start) => Promise.resolve(start),
  });

  expect(relaunchPorts.length).toBe(1);
  expect(relaunchPorts[0]).toBeGreaterThan(base); // moved OFF the raced port
  expect(live.port).toBe(relaunchPorts[0] as number);
  expect(live.pid).toBe(process.pid);
  expect(state.read().pid).toBe(process.pid);
  expect(state.read().port).toBe(live.port);
  expect(readFileSync(logFile, "utf-8")).toContain("Listening on:");
});

// --- the unprovable-liveness posture (probe cannot run: every pid reads "unproven") ------

// Only a PROVEN death may enter the failed-to-start or bind-race branch (the real NotCapable
// probe shape is pinned in test/lib/os/pid.test.ts). An unprovable read defers to the log's
// "Listening on:" verdict; reading it as dead threw "the proxy failed to start" over a live
// daemon and left it running untracked.
test("awaitReadiness: an unprovable liveness read defers to the log's readiness verdict", async () => {
  const home = tmpHome();
  const logFile = seedLog(home, "Listening on: http://127.0.0.1\n");
  const state = new CopilotEnvRunState();
  await withUnprovablePidProbe(async () => {
    const live = await awaitReadiness({
      pid: process.pid,
      port: 4848,
      logFile,
      profile: null,
      pinnedPort: undefined,
      state,
      relaunch: () => {
        throw new Error("an unprovable read must never trigger the bind-race relaunch");
      },
      config: new CopilotEnvConfig(),
    });
    expect(live).toEqual({ pid: process.pid, port: 4848 });
  });
  // Recorded, so the daemon stays tracked and stoppable.
  expect(state.read().pid).toBe(process.pid);
  expect(state.read().port).toBe(4848);
}, 30_000);

// The scan already corroborated the pid as a live daemon-shaped process, so only a PROVEN
// death drops it from the plan; a failed look keeps the scan's verdict.
test("planCleanup: an unprovable liveness read keeps a scanned orphan planned", async () => {
  const home = tmpHome();
  const listPids = (): Promise<number[] | "unproven"> => Promise.resolve([DEAD_PID]);
  // Control first: a runnable probe proves the scanned pid died since the scan -> dropped.
  expect(await planCleanup(home, null, new CopilotEnvRunState(), listPids)).toEqual([]);
  // Unprovable probe: the scan's verdict stands and the stop is planned (the execute
  // path re-proves against a fresh scan before any signal).
  await withUnprovablePidProbe(async () => {
    expect(await planCleanup(home, null, new CopilotEnvRunState(), listPids)).toEqual([
      { kind: "stop-orphan", pid: DEAD_PID },
    ]);
  });
});

// --- applyDefaultConfig: the pre-launch config.json projection --------------------------

function projectionFixture(): { paths: CopilotApiPaths; config: ProxyConfig } {
  tmpHome();
  const paths = new CopilotApiPaths();
  return { paths, config: new ProxyConfig(paths.configFile) };
}

test("applyDefaultConfig: a nested projection merges into contextManagement", () => {
  const { paths, config } = projectionFixture();
  new CopilotEnvConfig().set({ "proxy.responses.context-management": true });
  // A daemon-owned sibling and a top-level key copilot-env never projects: both must survive.
  config.save({
    contextManagement: { messages: true },
    useResponsesApiContextManagement: false,
  });

  applyDefaultConfig(null, paths);

  const doc = config.load();
  expect(doc.contextManagement).toEqual({ messages: true, responses: true });
  expect(doc.useResponsesApiContextManagement).toBe(false); // not ours: untouched
});

// The WebSocket transport is a force-projected key: the bytes the proxy reads say true with
// nothing stored, and false only when the operator stored it. The proxy's config.json is the
// boundary, not the projection list.
test("applyDefaultConfig: useResponsesApiWebSocket lands true by default and false when stored", () => {
  const { paths } = projectionFixture();
  const written = (): unknown =>
    (JSON.parse(readFileSync(paths.configFile, "utf8")) as Record<string, unknown>)
      .useResponsesApiWebSocket;
  applyDefaultConfig(null, paths);
  expect(written()).toBe(true);
  new CopilotEnvConfig().set({ "proxy.responses.websocket": false });
  applyDefaultConfig(null, paths);
  expect(written()).toBe(false);
});

// Every opt-in key, nested or top-level: after --del the next apply clears its path and nothing
// else. A key the clearing missed would outlive the operator's unset.
test("applyDefaultConfig: --del of any opt-in key clears its path on the next apply", () => {
  // `absentKey`: a top-level key the clear must remove outright, not leave as undefined.
  const rows: Array<{
    key: GlobalMapKey;
    set: GlobalPatch;
    seed: Record<string, unknown>;
    projected: (doc: Record<string, unknown>) => unknown;
    afterSet: unknown;
    afterDel: unknown;
    absentKey?: string;
  }> = [
    {
      key: "proxy.responses.context-management",
      set: { "proxy.responses.context-management": true },
      seed: { contextManagement: { messages: true } },
      projected: (doc) => doc.contextManagement,
      afterSet: { messages: true, responses: true },
      afterDel: { messages: true },
    },
    {
      key: "proxy.claude-token-multiplier",
      set: { "proxy.claude-token-multiplier": 1.3 },
      seed: {},
      projected: (doc) => doc.claudeTokenMultiplier,
      afterSet: 1.3,
      afterDel: undefined,
      absentKey: "claudeTokenMultiplier",
    },
  ];
  for (const row of rows) {
    dir = removeDir(dir);
    const { paths, config } = projectionFixture();
    const envConfig = new CopilotEnvConfig();
    envConfig.set(row.set);
    config.save(row.seed);
    applyDefaultConfig(null, paths);
    expect({ key: row.key, value: row.projected(config.load()) }).toEqual({
      key: row.key,
      value: row.afterSet,
    });

    envConfig.del(row.key);
    applyDefaultConfig(null, paths);

    const doc = config.load();
    expect({ key: row.key, value: row.projected(doc) }).toEqual({
      key: row.key,
      value: row.afterDel,
    });
    if (row.absentKey !== undefined) expect(row.absentKey in doc).toBe(false);
  }
});

// The daemon's config.json is an output: a value at one of our opt-in paths is re-rendered from
// the store on every start, whoever wrote it, while the daemon's own sibling keys are left alone.
test("applyDefaultConfig: with the opt-in key unset, a value at its path is cleared and its siblings kept", () => {
  const { paths, config } = projectionFixture();
  config.save({
    contextManagement: { messages: false, responses: true },
    auth: { apiKeys: ["k"] },
  });

  applyDefaultConfig(null, paths);

  const doc = config.load();
  expect(doc.contextManagement).toEqual({ messages: false });
  expect(doc.auth).toMatchObject({ apiKeys: ["k"] });
});

test("applyDefaultConfig: a non-record in a nested path's way is replaced, not crashed on", () => {
  const { paths, config } = projectionFixture();
  new CopilotEnvConfig().set({ "proxy.responses.context-management": false });
  config.save({ contextManagement: "corrupt" });

  applyDefaultConfig(null, paths);

  expect(config.load().contextManagement).toEqual({ responses: false });
});

/** The daemon's catalog at the post-launch pass: a lightweight Responses model behind a powerful one. */
const DAEMON_MODELS: AvailableModel[] = [
  { id: "gpt-6-sol", category: "powerful", endpoints: [RESPONSES_ENDPOINT] },
  { id: "gpt-6-luna", category: "lightweight", endpoints: [RESPONSES_ENDPOINT] },
];

/** That catalog as the landing reads it: the luna is `gpt-small`, the sol `gpt-latest`. */
const DAEMON_CATALOG: CatalogView = {
  models: DAEMON_MODELS,
  aliases: { "gpt-latest": "gpt-6-sol", "gpt-small": "gpt-6-luna" },
};

// The post-launch pass is the SAME projection with the daemon's catalog: each model key lands
// its alias's target in config.json while the keys stay at their defaults, and the entries
// returned carry how each landed for `agent start` to tell.
test("applyDefaultConfig with the daemon's catalog lands each model default's alias target and returns the landing; before launch the paths are cleared; a stored value and the daemon's own sibling under smallModels are untouched", () => {
  const { paths, config } = projectionFixture();
  applyDefaultConfig(null, paths);
  const before = config.load();
  expect(before).not.toHaveProperty("alphaSearchModel");
  expect(before).not.toHaveProperty("messageApiWebSearchModel");
  expect(before).not.toHaveProperty("smallModels");

  const landed = applyDefaultConfig(null, paths, new CopilotEnvConfig(), DAEMON_CATALOG);

  expect(config.load()).toMatchObject({
    smallModels: { copilot: "gpt-6-luna" },
    alphaSearchModel: "gpt-6-luna",
    messageApiWebSearchModel: "gpt-6-luna",
  });
  expect(
    landed
      .filter((e) => e.landing !== undefined)
      .map((e) => [e.key, e.value, e.landing?.alias, e.landing?.source]),
  ).toEqual([
    ["proxy.alpha-search.model", "gpt-6-luna", "gpt-small", "alias"],
    ["proxy.message-websearch-model", "gpt-6-luna", "gpt-small", "alias"],
    ["proxy.small-model", "gpt-6-luna", "gpt-small", "alias"],
  ]);

  new CopilotEnvConfig().set({ "proxy.small-model": "gpt-5-mini" });
  config.update((d) => {
    d.smallModels = { ...(d.smallModels as Record<string, unknown>), codex: "theirs" };
  });
  const stored = applyDefaultConfig(null, paths, new CopilotEnvConfig(), DAEMON_CATALOG);
  expect(config.load().smallModels).toEqual({ copilot: "gpt-5-mini", codex: "theirs" });
  expect(stored.find((e) => e.key === "proxy.small-model")?.landing).toBeUndefined();
});

// A clean alias resolution is silent (the alias table that follows shows it); the two outcomes a
// user must hear about are said once each, with the repair for the daemon's own profile (a shared
// `agent config set` would move every profile's key), and nothing else is printed.
test("reportCatalogLandings prints one line for a fallback and one for a miss, each with the profile's set command, and nothing for an alias target or a plain entry", () => {
  const out = captureChannelsSync(() =>
    reportCatalogLandings(
      [
        { key: "proxy.messages-api", path: ["useMessagesApi"], value: true },
        {
          key: "proxy.message-websearch-model",
          path: ["messageApiWebSearchModel"],
          value: "gpt-6-luna",
          landing: { alias: "gpt-small", source: "alias" },
        },
        {
          key: "proxy.small-model",
          path: ["smallModels", "copilot"],
          value: "claude-haiku-5.5",
          landing: { alias: "gpt-small", source: "fallback" },
        },
        {
          key: "proxy.alpha-search.model",
          path: ["alphaSearchModel"],
          value: undefined,
          landing: { alias: "gpt-small", source: "none" },
        },
      ],
      parseProfileName("work"),
    ),
  );
  expect(out.all.split("\n").filter((l) => l.trim() !== "")).toEqual([
    "[info] proxy.small-model: gpt-small has no match this key can use in this daemon's catalog; " +
      "using claude-haiku-5.5 (the cheapest this key can use) until `agent profile work set proxy.small-model <model>` names one.",
    "[info] proxy.alpha-search.model: gpt-small has no match this key can use in this daemon's catalog, " +
      "and nothing it lists fits; the proxy's own default stands until `agent profile work set proxy.alpha-search.model <model>` names one.",
  ]);
});

// The daemon reloads its config on the model-mappings POST and on nothing else, so the landings
// must be in config.json when that POST arrives: the fake daemon reads the file as the POST lands.
test("syncCatalogAfterStart: one catalog read lands the model keys' alias targets in config.json BEFORE the model-mappings POST that reloads the daemon, says nothing for a clean resolution, and syncs the aliases from the same read", async () => {
  const { paths, config } = projectionFixture();
  applyDefaultConfig(null, paths);
  const atPost: { config: Record<string, unknown>; body: unknown }[] = [];
  const catalogReads: string[] = [];
  const daemon = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    const json = (body: unknown): void => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (path === "/models") {
      catalogReads.push(req.method ?? "");
      json({
        data: DAEMON_MODELS.map((m) => ({
          id: m.id,
          model_picker_enabled: true,
          model_picker_category: m.category,
          policy: { state: "enabled" },
          capabilities: { type: "chat" },
          supported_endpoints: m.endpoints,
        })),
      });
      return;
    }
    if (path === "/admin/config/model-mappings" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        atPost.push({
          config: JSON.parse(readFileSync(paths.configFile, "utf8")),
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        });
        json({ modelMappings: {} });
      });
      return;
    }
    json({ modelMappings: {} });
  });
  await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", () => resolve()));
  const port = (daemon.address() as AddressInfo).port;
  try {
    const out = await captureChannels(() =>
      syncCatalogAfterStart(
        { profile: null, paths, config, envConfig: new CopilotEnvConfig() },
        port,
      ),
    );

    expect(catalogReads).toEqual(["GET"]);
    expect(atPost).toHaveLength(1);
    expect(atPost[0]?.config).toMatchObject({
      smallModels: { copilot: "gpt-6-luna" },
      alphaSearchModel: "gpt-6-luna",
      messageApiWebSearchModel: "gpt-6-luna",
    });
    // Every key landed its alias's own target: nothing to tell beyond the alias table.
    expect(out.all).not.toContain("has no match");
    // The aliases come from the same read: gpt-latest is the newest non-reduced GPT (sol),
    // gpt-small the newest lightweight one (luna).
    expect(atPost[0]?.body).toEqual({
      modelMappings: { "gpt-latest": "gpt-6-sol", "gpt-small": "gpt-6-luna" },
    });
    expect(out.all).toContain("Synced 2 model aliases from catalog.");
  } finally {
    daemon.closeAllConnections();
    await closeServer(daemon);
  }
});

// --- withStartLock: the ONE owning scope of the global start lock ------------------------

test("withStartLock releases the start lock on return and on throw alike", async () => {
  tmpHome();
  expect(await withStartLock(() => Promise.resolve(41))).toBe(41);
  await expect(withStartLock(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
  // If either scope above had leaked the lock, this take would wait forever
  // (the start lock's wait is unbounded) and time the suite out.
  expect(await withStartLock(() => Promise.resolve(true))).toBe(true);
});

// --- unproven tracked-pid identity scans (the plan gate + the signal boundary) ----------
//
// A FAILED identity scan ("unknown") and a confirmed "no" both skip the courtesy SIGTERM, but
// the failed look is SAID (a warn naming the pid), never flattened into "proven not ours".
// Pinned at both sites: the plan gate and the signal-boundary re-check.

/** Not daemon-shaped: with the classifier injected it only needs to be alive, so a skipped
 *  SIGTERM shows as survival. */
function spawnInertChild(): Bun.Subprocess {
  return spawnChild(process.execPath, {
    args: ["-e", "setTimeout(() => {}, 60000)"],
    stdout: "ignore",
    stderr: "ignore",
  });
}

// --- unproven tracked-pid identity scans ---------------------------------------------

test("classifyOwnedDaemonPid: confirms our daemon-shaped child, denies self and a dead pid", async () => {
  tmpHome();
  // The lockless daemon-shaped fake (argv signature, no daemon.lock) -- the shape
  // the courtesy stop's default classifier must confirm as OURS.
  const child = spawnDaemonShapedChild(join(ROOT, "test", "helpers", "fakes", "copilot-api.mjs"));
  try {
    await until(async () => (await classifyOwnedDaemonPid(child.pid)) === "yes");
    // Controls: a live NON-daemon (this test process) and a dead pid read "no".
    expect(await classifyOwnedDaemonPid(process.pid)).toBe("no");
    expect(await classifyOwnedDaemonPid(DEAD_PID)).toBe("no");
  } finally {
    await killAndAwaitExit(child.pid);
  }
}, 30_000);

// (classifier verdict) -> the plan and whether the skip is said. A wrong row stops a pid whose
// identity was never proven, or flattens a FAILED look into a silent "proven not ours".
test("planCleanup: 'yes' plans the stop, 'no' skips silently, a FAILED scan skips but SAYS so; the clear always lands", async () => {
  const rows: Array<{
    verdict: "yes" | "no" | "unknown";
    plan: CleanupAction[];
    saysSkip: boolean;
  }> = [
    {
      verdict: "yes",
      plan: [
        { kind: "stop-tracked", pid: DEAD_PID },
        { kind: "clear-tracking", pid: DEAD_PID },
      ],
      saysSkip: false,
    },
    { verdict: "no", plan: [{ kind: "clear-tracking", pid: DEAD_PID }], saysSkip: false },
    { verdict: "unknown", plan: [{ kind: "clear-tracking", pid: DEAD_PID }], saysSkip: true },
  ];
  const home = tmpHome();
  writeRunState({ pid: DEAD_PID, port: 4141 });
  // The skip in the scannable shape at 80 columns: the why is evidence, the way out a command.
  const skip = [
    `Skipping the tracked-pid stop (pid=${DEAD_PID}).`,
    "  identity unproven by the process scan",
    "  no signal sent by this stop (fail-closed)",
    "Fix:",
    ...(process.platform === "win32"
      ? [
          `  taskkill /F /PID ${DEAD_PID}  if it remains running, from a shell that can read`,
          "                               the process table",
        ]
      : [
          `  kill ${DEAD_PID}  if it remains running, from a shell that can read the process`,
          "                   table",
        ]),
    "",
  ].join("\n");
  for (const row of rows) {
    let plan: CleanupAction[] = [];
    const out = await withColumns(80, () =>
      captureAllWrites(async () => {
        plan = await planCleanup(home, null, new CopilotEnvRunState(), NO_ORPHANS, () =>
          Promise.resolve(row.verdict),
        );
      }),
    );
    expect({ verdict: row.verdict, plan, saysSkip: out.includes(skip) }).toEqual({
      verdict: row.verdict,
      plan: row.plan,
      saysSkip: row.saysSkip,
    });
  }
});

// (boundary re-scan verdict, after a plan-time CONFIRM) -> whether the SIGTERM lands and whether
// the skip is said. A wrong row signals a pid the boundary could not re-prove, or stops saying so.
test("cleanupExistingProxies: a boundary scan that CONFIRMS stops the daemon, one that FAILS skips the SIGTERM and says so", async () => {
  const rows: Array<{ verdict: "yes" | "unknown"; stopped: boolean; saysSkip: boolean }> = [
    { verdict: "yes", stopped: true, saysSkip: false },
    { verdict: "unknown", stopped: false, saysSkip: true },
  ];
  for (const row of rows) {
    dir = removeDir(dir);
    tmpHome();
    const child = spawnInertChild();
    try {
      writeRunState({ pid: child.pid, port: 4141 });
      let calls = 0;
      const out = await captureAllWrites(async () => {
        await withStartLock(() =>
          cleanupExistingProxies(null, new CopilotEnvRunState(), NO_ORPHANS, () =>
            Promise.resolve(++calls === 1 ? ("yes" as const) : row.verdict),
          ),
        );
      });
      const exitDeadline = Date.now() + 10_000;
      if (row.stopped) await until(() => !pidAlive(child.pid) || Date.now() > exitDeadline);
      expect({
        verdict: row.verdict,
        alive: pidAlive(child.pid),
        saysStop: out.includes(`Stopping tracked proxy (pid=${child.pid})`),
        saysSkip: out.includes(`Skipping the tracked-pid stop (pid=${child.pid})`),
        tracked: new CopilotEnvRunState().read().pid,
      }).toEqual({
        verdict: row.verdict,
        alive: !row.stopped,
        saysStop: row.stopped,
        saysSkip: row.saysSkip,
        tracked: undefined,
      });
    } finally {
      await killAndAwaitExit(child.pid);
    }
  }
}, 60_000);

// Windows has no trappable SIGTERM (process.kill maps to TerminateProcess), so the
// escalation branch this pins is only reachable on POSIX.
test.skipIf(process.platform === "win32")(
  "cleanupExistingProxies hands ITS classifier to the SIGKILL escalation (one identity standard)",
  async () => {
    tmpHome();
    const ready = join(dir, "term-trap-ready");
    // A TERM-trapping child: only the escalation's SIGKILL can end it, and that kill
    // must re-prove identity through the SAME injected seam as the plan and the TERM.
    const child = spawnChild(process.execPath, {
      args: [
        "-e",
        `process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${CHILD_VALUES}.ready, "r"); setTimeout(() => {}, 60000);`,
      ],
      env: childValuesEnv({ ready }),
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      await until(() => existsSync(ready));
      writeRunState({ pid: child.pid, port: 4141 });
      await captureAllWrites(async () => {
        await withStartLock(() =>
          cleanupExistingProxies(null, new CopilotEnvRunState(), NO_ORPHANS, () =>
            Promise.resolve("yes" as const),
          ),
        );
      });
      // SIGKILLed: the owner-blind default classifier reads this inert child as "no" and
      // would refuse the escalation, so only the injected seam ends it.
      await until(() => !pidAlive(child.pid));
    } finally {
      await killAndAwaitExit(child.pid);
    }
  },
  30_000,
);

// The start preview runs the floor gate's read-only half: with nothing recorded it names the
// install the live gate would make and makes none, so a dry run reaches no registry and writes
// nothing under the proxy home.
test("previewProxyFloor installs nothing: an empty proxy home stays absent", async () => {
  tmpHome();
  delete process.env.COPILOT_API_ENTRY;
  const said = await captureAllWrites(() => previewProxyFloor());
  expect(said).toContain("install needed: no resolved proxy version is recorded");
  expect(existsSync(proxyHome(dir))).toBe(false);
});
