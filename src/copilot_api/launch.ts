// The `agent start` launch pipeline, one named function per step; src/commands/start.ts orchestrates
// them. String literals here are external contracts (config-file keys, copilot-api model ids, log
// markers): never change them in a refactor.
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { consola } from "consola";
import { assertNever } from "../lib/errors/assert.ts";
import * as fs from "../lib/fs/facade.ts";
import { withFileLock } from "../lib/fs/file_lock.ts";
import { pidAlive } from "../lib/os/pid.ts";
import { type ProjectConfig, readProjectConfig } from "../lib/self/project_config.ts";
import { rootMode } from "../lib/self/root.ts";
import { colorEnabled, paintFor } from "../lib/terminal/ansi.ts";
import {
  caught,
  rethrown,
  ScannableError,
  type ScannableMessage,
  scannable,
} from "../lib/terminal/message.ts";
import { formatTable } from "../lib/terminal/table.ts";
import { terminalWidth } from "../lib/terminal/wrap.ts";
import { isRecord } from "../lib/text/json.ts";
import {
  ensureShimDependencies,
  floatProxy,
  type ProxyFloatDeps,
  proxyFloatVerifyStatus,
} from "../proxy_float.ts";
import { CopilotAdminClient } from "./admin.ts";
import { CopilotApiConfig, ensureDict } from "./config.ts";
import {
  type CatalogFallback,
  CONFIG_REGISTRY,
  type ConfigKey,
  type ConfigValue,
  type ProxyConfigPath,
} from "./config_registry.ts";
import { Credential } from "./credential.ts";
import { directOverlay, landDirectPair, renderDirectPair } from "./direct_pair.ts";
import {
  CopilotEnvConfig,
  configSetCommand,
  isStoredSource,
  resolveSettingIn,
  type SettingSource,
} from "./env_config.ts";
import { type AuthProvider, assertProfileSlot } from "./env_state.ts";
import {
  daemonClientHeaders,
  type selectDirectIdentityAndHost,
  usePatPassthrough,
} from "./integration_identity.ts";
import {
  type AvailableModel,
  type CatalogModel,
  catalogModelPick,
  generateAliases,
  parseAvailableModels,
  parseCatalogModels,
} from "./models.ts";
import { CopilotApiPaths, DAEMON_KEEP_PORT_ENV, ROOT_HOME_ENV, resolveRootHome } from "./paths.ts";
import {
  checkProxyPort,
  copilotApiFindPort,
  copilotApiResolvePort,
  daemonPolicy,
  proxyPortFree,
  proxyPortRange,
  reserveProfilePort,
} from "./port.ts";
import {
  type CopilotApiEntry,
  type DaemonCredential,
  LAUNCH_SETTLE_MS,
  launchDaemon,
  printLogTail,
  type RunnableEntry,
  resolveCopilotApiEntry,
} from "./process.ts";
import { agentAuthCommand, type Profile } from "./profile.ts";
import { CopilotEnvRunState } from "./run_state.ts";
import { installedProxyVersion, PROXY_PACKAGE_NAME, proxyVersionFloorStatus } from "./version.ts";

// --- the start lock -----------------------------------------------------------

// The poll while another start holds the lock (withStartLock).
const START_LOCK_RETRY_MS = 250;

// A waiter says so after this long; the wait itself is unbounded (withStartLock).
const START_LOCK_NOTICE_MS = 2000;

/** ONE GLOBAL lock in the DEFAULT run dir: the orphan sweep scans machine-wide, so two starts of
 *  DIFFERENT profiles could each reap the other's not-yet-tracked daemon. PURE (no dir creation):
 *  the default-home migration probes this path without materializing run dirs. */
export function startLockPath(): string {
  return join(new CopilotApiPaths().runDir, ".start.lock");
}

/** Two concurrent `agent start` (two agents auto-starting at once) would each reap the OTHER's freshly
 *  launched daemon, so the wait is UNBOUNDED and never proceeds unlocked. Only a DEAD holder is
 *  reclaimed (staleMs Infinity): a start may hold the lock for a while (the float, the cleanup), and
 *  age-stealing it would let the waiter kill its daemon.
 *
 *  So a live holder keeps every other start waiting for as long as it runs -- and an uncreatable
 *  `.start.lock` (EACCES) retries forever, with no holder. fn ALWAYS runs held: the launch critical
 *  section (ensureProxyFloor, cleanupExistingProxies) runs inside it, an order its one caller
 *  (commands/start.ts) keeps. */
export function withStartLock<T>(fn: () => Promise<T>): Promise<T> {
  const lockPath = startLockPath();
  fs.mkdir(dirname(lockPath));
  return withFileLock(
    lockPath,
    {
      staleMs: Number.POSITIVE_INFINITY,
      waitMs: Number.POSITIVE_INFINITY,
      retryMs: START_LOCK_RETRY_MS,
      noticeAfterMs: START_LOCK_NOTICE_MS,
      onWait: () =>
        consola.info("Another `agent start` is in progress; waiting for it to finish ..."),
    },
    fn,
  );
}

// --- the proxy freshness + floor gate ---------------------------------------------

/** null when the version cannot be known ahead of the launch: nothing resolved, or a file override
 *  that runs whatever the file is (the CI fake has no version at all). */
export function entryProxyVersion(entry: CopilotApiEntry): string | null {
  switch (entry.kind) {
    case "floated":
      return entry.version;
    case "package":
      return installedProxyVersion();
    case "file":
    case "unresolved":
      return null;
    default:
      return assertNever(entry);
  }
}

/**
 * Runs INSIDE the start lock (withStartLock, held by its one caller in commands/start.ts) so two
 * concurrent starts never re-warm the float's cache over each other, and BEFORE spawnConfiguredDaemon,
 * which runs the entry judged here. The float is best-effort (offline keeps what is cached), but the
 * floor is a hard contract: fail-closed, before disturbing any running daemon. A `COPILOT_API_ENTRY`
 * override skips both: it runs a file we did not resolve or version. Because the gate runs ahead of
 * the cleanup, the float never swaps under the daemon that is still running (proxy_float.ts
 * runningDaemon): the caller runs the gate once more after the cleanup stopped it. `deps` are the
 * float's seams (the registry fetch, the installer), for the tests.
 */
export async function ensureProxyFloor(deps: ProxyFloatDeps = {}): Promise<RunnableEntry> {
  const preflight = resolveCopilotApiEntry();
  if (preflight.kind === "file") {
    // The shims' packages come from the proxy home on a compiled install; a checkout resolves
    // them from its own node_modules, so it installs nothing for a file entry.
    if (rootMode().kind === "compiled") await ensureShimDependencies(deps);
    return preflight;
  }

  const status = await proxyFloatVerifyStatus(deps);
  if (!status.upToDate) {
    consola.info(status.message);
    try {
      await floatProxy(deps);
    } catch (e) {
      consola.warn(
        caught(
          e,
          (message) => `proxy float failed (${message}); checking what is already available`,
        ),
      );
    }
  }

  // A successful float just wrote the record and the install, which moves the entry from the
  // checkout fallback to the floated version.
  return judgeProxyFloor();
}

/** The start preview's floor gate, at the point in the order the live gate holds: the verify look
 *  (read-only) and the same judgment of the resolved entry, without the float that would install
 *  into the real proxy home. A refusal is the live gate's, word for word. */
export async function previewProxyFloor(): Promise<void> {
  if (resolveCopilotApiEntry().kind === "file") return;
  const status = await proxyFloatVerifyStatus();
  if (!status.upToDate) consola.info(status.message);
  judgeProxyFloor();
}

function judgeProxyFloor(): RunnableEntry {
  const entry = resolveCopilotApiEntry();
  const version = entryProxyVersion(entry);
  if (entry.kind === "unresolved" || version === null) {
    throw new ScannableError({
      headline: `${PROXY_PACKAGE_NAME} is not resolved or installed.`,
      lead: "Fix:",
      actions: [["agent start", "re-run online to float it"]],
    });
  }
  let config: ProjectConfig;
  try {
    config = readProjectConfig();
  } catch (e) {
    throw rethrown(
      e,
      (message) => `could not read the proxy floor from copilot-env.config: ${message}`,
    );
  }
  const floorStatus = proxyVersionFloorStatus(version, config);
  if (!floorStatus.ok && floorStatus.reason === "belowFloor") {
    throw new ScannableError({
      headline: `${PROXY_PACKAGE_NAME} ${floorStatus.version} is below the required ${floorStatus.floor} floor.`,
      evidence: [
        "a likely failed proxy float (offline?)",
        "or every agent wired Direct, the float skipped",
      ],
      lead: "Pick one:",
      actions: [
        ["agent start", "re-run online to float the proxy"],
        ["COPILOT_API_VERSION=<version>", "set a known-good release"],
        ["agent init --proxy", "rewire an agent to the proxy first"],
      ],
    });
  }
  return entry;
}

// --- port resolution --------------------------------------------------------------

/** The pinned port's gate: used as-is when free, else the refusal naming why (out of range, busy). */
async function requirePinnedPort(
  pinned: number,
  range: { min: number; max: number },
): Promise<number> {
  switch (await checkProxyPort(pinned)) {
    case "out-of-range":
      throw new ScannableError({
        headline: `requested port ${paintFor(colorEnabled()).cyan(String(pinned))} is out of range.`,
        evidence: [`proxy port range ${range.min}-${range.max}`],
        lead: "Pick one:",
        actions: [
          [configSetCommand("daemon.min-port", "<n>"), "lower the range's floor"],
          [configSetCommand("daemon.max-port", "<n>"), "raise the range's ceiling"],
        ],
      });
    case "busy":
      throw new Error(
        `requested port ${pinned} is busy (held by another process). Free it or pick another --port.`,
      );
    case "free":
      return pinned;
  }
}

/** The port the launch tries first. */
interface StartPortCandidate {
  /** The stored default, the profile's recorded reservation, or a fresh pick for it. */
  port: number;

  /** An EXISTING reservation is honored even when min/max later narrowed past it (the range governs NEW allocations), so it gets a liveness-only probe instead of the range gate. */
  honoredReservation: boolean;
}

/** The soft base is PERSISTED only when `reserve` (the live launch path; the dry run peeks without recording). */
function startPortCandidate(
  profile: Profile,
  reserve: boolean,
  config: CopilotEnvConfig,
): StartPortCandidate {
  const policy = daemonPolicy(profile);
  if (policy.port.source === "config") {
    return { port: config.defaultPort(), honoredReservation: false };
  }
  const name = policy.port.name;
  const recorded = CopilotEnvRunState.forProfile(name).read().port;
  if (recorded !== undefined) return { port: recorded, honoredReservation: true };
  const port = reserve ? reserveProfilePort(name) : Number(copilotApiResolvePort(name));
  return { port, honoredReservation: false };
}

/** The next free port above the busy `base`; the move is announced when `announce`. */
async function nextFreePort(base: number, announce: boolean): Promise<number> {
  if (announce) consola.warn(`Port ${base} is busy (held by another process/user).`);
  let port: number;
  try {
    port = await copilotApiFindPort(base + 1);
  } catch {
    throw new Error("could not find a free port to start the proxy.");
  }
  if (announce) consola.success(`Using alternative port: ${port}`);
  return port;
}

/**
 * A pinned `--port` must be free: never silently move off the port the user asked for. The soft base
 * is PERSISTED only when `reserve` (the live launch path; the dry run peeks without recording).
 */
export async function resolveStartPort(
  pinned: number | undefined,
  announce: boolean,
  profile: Profile,
  reserve: boolean,
  config: CopilotEnvConfig = new CopilotEnvConfig(),
): Promise<number> {
  const range = proxyPortRange(config);
  if (pinned !== undefined) return requirePinnedPort(pinned, range);

  const { port: def, honoredReservation } = startPortCandidate(profile, reserve, config);
  switch (await checkProxyPort(def)) {
    case "free":
      return def;
    case "out-of-range":
      if (honoredReservation) {
        if (await proxyPortFree(def)) return def;
        break; // a busy reservation auto-increments back inside the range
      }
      throw new Error(
        `configured port ${def} is outside the allowed range ${range.min}-${range.max}; run ` +
          `\`${configSetCommand(
            "daemon.port",
            "<n>",
          )}\` within the range, or adjust daemon.min-port/daemon.max-port.`,
      );
    case "busy":
      break;
  }
  if (daemonPolicy(profile).strictPortEligible && config.strictPortEnabled()) {
    throw new Error(
      `port ${def} is busy and auto-increment is disabled (\`daemon.strict-port\`); free it, pick another ` +
        `\`--port\`, or set \`${configSetCommand("daemon.strict-port", "false")}\`.`,
    );
  }
  return nextFreePort(def, announce);
}

// --- credential resolution ---------------------------------------------------------

/** What the refusal gate read from the slot: the token the daemon runs with and the provider that
 *  stored it, handed on to the resolution so a launch reads its slot once. */
export interface LaunchToken {
  token: string;
  provider: AuthProvider | null;
}

/**
 * The launch's refusal, and NOTHING else: reads of state.json alone (a recorded gh-cli's `gh auth
 * token` IS the credential), so `agent start` refuses before it takes the start lock, makes a
 * directory, stops the running daemon (`--force`), probes a port, or spawns anything, the codex
 * User-Agent's version lookup included. A named profile must exist (`agent profile <name> add` is its one
 * creator): its slot's own reason would otherwise send the user to an `agent profile <name> auth` that
 * cannot create it. It resolves ONLY its own slot, never the default credential, and NO credential
 * refuses the launch: the daemon never logs in on its own (a token it minted would live in the
 * proxy's files, outside the store), so the refusal names the `agent auth` the slot needs.
 */
export function readLaunchToken(profile: Profile): LaunchToken {
  if (profile !== null) assertProfileSlot(profile);
  const credential = new Credential(undefined, profile);
  // Passed as `--github-token`, copilot-api holds the token in memory and writes no github_token file
  // of its own, so the proxy stays on our single source of truth.
  const resolved = credential.resolveWithReason();
  if (resolved.token === null) {
    throw new Error(`cannot start the proxy without a credential: ${resolved.reason}`);
  }
  return { token: resolved.token, provider: credential.provider() };
}

/** `userAgent` is REQUIRED: the daemon sends the codex User-Agent the agent configs bake
 *  (codexUserAgent(), the codex layer), and the probe must run under the bytes the daemon then
 *  sends. */
export interface LaunchCredentialDeps {
  userAgent: string;
  selectIdentity?: typeof selectDirectIdentityAndHost;
}

/** What a daemon launch resolved: the credential it runs with and the Copilot host it is pinned
 *  to, one pair, so the daemon never sends an identity to a host that was not judged under it. */
export interface DaemonLaunchAuth {
  credential: DaemonCredential;
  copilotHost: string;
}

/**
 * The daemon's DaemonCredential itself for the token the gate read (readLaunchToken), so the launch
 * never carries a passthrough decision apart from the token it applies to. The client identity is
 * THE one per credential, read and landed through direct_pair.ts like every Direct re-render; the
 * daemon then applies it upstream through the client-headers preload, so the proxy serves the
 * catalog the Direct configs see. This half may probe Copilot and land the pair: it runs after the
 * gate, under the start lock, never before a refusal could.
 */
export async function resolveLaunchCredential(
  profile: Profile,
  launch: LaunchToken,
  config: CopilotEnvConfig,
  deps: LaunchCredentialDeps,
): Promise<DaemonLaunchAuth> {
  const overlay = directOverlay(profile, config);
  const githubToken = launch.token;
  // A gh-cli OAuth token or a PAT cannot perform copilot-api's editor token exchange, so the
  // passthrough shim fakes it and hands the token straight through as the Copilot bearer.
  const forcePassthrough = config.passthroughOverride(profile);
  const patPassthrough = usePatPassthrough({
    force: forcePassthrough,
    token: githubToken,
    provider: launch.provider,
  });
  if (patPassthrough) {
    consola.info(
      "Token passthrough on: faking the editor token exchange so the proxy uses the token directly.",
    );
  } else if (forcePassthrough === false) {
    consola.info("Token passthrough off: using the standard editor token exchange.");
  }
  // A half the slot never probed is landed here, BEFORE launching, so an unusable credential fails
  // with the real reason instead of an opaque daemon-side "Failed to get models".
  const { integrationId, apiBase } =
    renderDirectPair(profile, overlay) ??
    (await landDirectPair(profile, githubToken, deps.userAgent, {
      ...overlay,
      selectIdentity: deps.selectIdentity,
    }));
  const clientHeaders = daemonClientHeaders(deps.userAgent, integrationId);
  return {
    credential: patPassthrough
      ? { kind: "pat", token: githubToken, clientHeaders }
      : { kind: "token", token: githubToken, clientHeaders },
    copilotHost: apiBase,
  };
}

// --- the configured daemon spawn ------------------------------------------------------

/** `relaunch` blanks the log and launches on a new port with the IDENTICAL env and preloads (the
 *  EADDRINUSE bind-race retry); the caller seeds the watchdog heartbeat after readiness. */
export interface SpawnedDaemon {
  pid: number;
  idleWatchdog: boolean;
  relaunch: (port: number) => number;
}

/**
 * Every daemon runs against its OWN home (paths.ts), so concurrent daemons never contend on one.
 *
 *   the root home rides alongside      -> the in-daemon preloads still find the ACCOUNT-WIDE files
 *   keep-port is set, never inherited  -> a stale environment cannot steer the idle watchdog's auto-stop clear
 */
export function daemonLifecycleEnv(
  profile: Profile,
  paths: CopilotApiPaths,
): Record<string, string> {
  return {
    COPILOT_API_SQLITE_DB_PATH: paths.sqliteDb,
    [ROOT_HOME_ENV]: resolveRootHome(),
    [DAEMON_KEEP_PORT_ENV]: daemonPolicy(profile).releasesPortOnStop ? "0" : "1",
  };
}

/** The credential's own environment and preload set are derived inside launchDaemon from the
 *  DaemonCredential, so they cannot disagree with it here. `copilotHost` is resolveLaunchCredential's
 *  host for `credential` (one pair), so the spawn never re-probes; `entry` is the one ensureProxyFloor
 *  judged (the caller runs that gate first), and every bind-race relaunch runs exactly it. */
export function spawnConfiguredDaemon(opts: {
  port: number;

  logFile: string;

  profile: Profile;

  paths: CopilotApiPaths;

  credential: DaemonCredential;

  copilotHost: string;

  entry: RunnableEntry;

  config?: CopilotEnvConfig;
}): SpawnedDaemon {
  const { port, logFile, profile, paths, credential, copilotHost, entry } = opts;
  const config = opts.config ?? new CopilotEnvConfig();
  const daemonEnv = daemonLifecycleEnv(profile, paths);
  // The idle watchdog lives in the daemon process, so server and watchdog are one unit (no orphan
  // either way) and every (re)start re-attaches it. With `daemon.auto-start` off there is no watchdog.
  const idleWatchdog = config.autoStartEnabled();
  // Activity detection is unaffected by the mute: the always-loaded inference observer watches inbound
  // requests, not log files.
  const muteProxyLogs = !config.proxyLogsEnabled();
  if (muteProxyLogs) {
    consola.info("Proxy request logs off: discarding writes under <home>/logs (`daemon.logs`).");
  }
  const relaunch = (p: number): number => {
    // Blanked only HERE, at spawn time: a failure BEFORE launch (a login error, an identity-probe
    // rejection) keeps the previous run's log for diagnosis. In place (not atomic): the file the
    // daemon holds open is the one truncated.
    fs.writeText(logFile, "", { atomic: false, detail: "proxy log, blanked for this launch" });
    return launchDaemon({
      port: p,
      logFile,
      home: paths.home,
      env: daemonEnv,
      credential,
      copilotHost,
      idleWatchdog,
      muteProxyLogs,
      entry,
    });
  };
  return { pid: relaunch(port), idleWatchdog, relaunch };
}

// --- the readiness wait ---------------------------------------------------------------

/** The daemon logs "Failed to get Copilot token" when the exchange returns 404/403. A gh-cli or PAT
 *  credential needs the passthrough; anything else needs a Copilot-capable login. */
function copilotTokenFailureHint(log: string, profile: Profile): ScannableMessage | null {
  if (!/Failed to get Copilot token/i.test(log)) return null;
  return scannable({
    headline: "The credential was not accepted by Copilot's token exchange.",
    lead: "Pick one:",
    actions: [
      [
        configSetCommand("passthrough", "on", profile),
        "a gh-cli or PAT credential needs passthrough",
      ],
      [
        `${agentAuthCommand(profile)} --provider copilot`,
        "any other credential: re-authenticate with a Copilot-capable login",
      ],
    ],
  });
}

/** Why a daemon died right after its spawn, read from its log: the port the retry should try
 *  when it lost a bind race (EADDRINUSE) and may move; every other death, and a lost race on a
 *  port that may not move, throws with the log tail. */
async function portAfterLostBindRace(opts: {
  port: number;
  logFile: string;
  profile: Profile;
  pinnedPort: number | undefined;
  config: CopilotEnvConfig;
  findPort: (start: number) => Promise<number>;
}): Promise<number> {
  const { port, logFile, profile, pinnedPort, config, findPort } = opts;
  let logContent = "";
  try {
    logContent = fs.readText(logFile);
  } catch {
    logContent = "";
  }
  if (!/address already in use|EADDRINUSE|bind.*failed/i.test(logContent)) {
    printLogTail(logFile, 20);
    const hint = copilotTokenFailureHint(logContent, profile);
    if (hint) consola.error(hint);
    throw new Error(`the proxy failed to start. See ${logFile}`);
  }
  // Same exemption as resolveStartPort: `daemon.strict-port` gates only the policy-eligible daemon.
  const strictPort = daemonPolicy(profile).strictPortEligible && config.strictPortEnabled();
  if (pinnedPort !== undefined || strictPort) {
    printLogTail(logFile, 20);
    const why =
      strictPort && pinnedPort === undefined
        ? " (daemon.strict-port is on, so no auto-increment)"
        : "";
    throw new Error(
      `port ${port} was taken by another process just before launch${why}. See ${logFile}`,
    );
  }
  consola.warn(
    `Port ${port} was taken by another process just before launch; retrying on a different port ...`,
  );
  try {
    return await findPort(port + 1);
  } catch {
    throw new Error("could not find a free port after the retry.");
  }
}

/** Writes the log's bytes past `printedBytes` to stderr; returns the whole log and the new mark,
 *  which starts over from the first byte when the file is shorter than the mark. */
function tailLogToStderr(
  logFile: string,
  printedBytes: number,
): { log: string; printedBytes: number } {
  const logBytes = fs.readBytes(logFile);
  let printed = logBytes.length < printedBytes ? 0 : printedBytes;
  if (logBytes.length > printed) {
    process.stderr.write(logBytes.subarray(printed));
    printed = logBytes.length;
  }
  return { log: new TextDecoder().decode(logBytes), printedBytes: printed };
}

/** Tails the log to stderr until its "Listening on:" line, for up to `maxWait` seconds; a daemon
 *  that exits meanwhile throws (after the token-exchange hint when its log carries it), as does the
 *  wait running out. */
async function awaitListening(opts: {
  pid: number;
  port: number;
  logFile: string;
  profile: Profile;
}): Promise<void> {
  const { pid, port, logFile, profile } = opts;
  const maxWait = 120;
  let printedLogBytes = 0;
  for (let i = 0; i < maxWait; i++) {
    if (!pidAlive(pid)) {
      try {
        const hint = copilotTokenFailureHint(fs.readText(logFile), profile);
        if (hint) consola.error(hint);
      } catch {
        // A missing or unreadable log just means no hint.
      }
      throw new Error(`the proxy (PID ${pid}) exited during startup. See ${logFile}.`);
    }
    let logContent = "";
    try {
      const tailed = tailLogToStderr(logFile, printedLogBytes);
      printedLogBytes = tailed.printedBytes;
      logContent = tailed.log;
    } catch {
      // A failed read is not a proven "not listening", but the loop RE-READS every second, so a
      // transient failure self-heals; a persistently unreadable log still fails loudly below,
      // pointing at the file, never as a confident health verdict.
      logContent = "";
    }
    if (logContent.includes("Listening on:")) return;
    await sleep(LAUNCH_SETTLE_MS);
  }

  consola.warn(`The proxy did not start listening on port ${port} within ${maxWait}s.`);
  consola.warn(`It may still be coming up; check the log file: ${logFile}`);
  throw new Error(`the proxy did not start listening on port ${port} within ${maxWait}s`);
}

/**
 * A lost bind race (EADDRINUSE in the log) retries ONCE on another port, unless the port was pinned by
 * `--port` (`pinnedPort`: a lost race there fails, never moves) or `daemon.strict-port` steers the
 * DEFAULT daemon; a named profile's reservation is soft, so its bind race always retries. Readiness is
 * the "Listening on:" log line. `findPort` is a test seam, to avoid real port scans.
 */
export async function awaitReadiness(opts: {
  pid: number;

  port: number;

  logFile: string;

  profile: Profile;

  pinnedPort: number | undefined;

  state: CopilotEnvRunState;

  relaunch: (port: number) => number;

  config?: CopilotEnvConfig;

  findPort?: (start: number) => Promise<number>;
}): Promise<{ pid: number; port: number }> {
  const { logFile, profile, pinnedPort, state, relaunch } = opts;
  const config = opts.config ?? new CopilotEnvConfig();
  const findPort = opts.findPort ?? copilotApiFindPort;
  let { pid, port } = opts;

  let retried = false;
  for (;;) {
    await sleep(LAUNCH_SETTLE_MS);
    if (pidAlive(pid)) break;
    if (retried) {
      printLogTail(logFile, 20);
      throw new Error(
        `the proxy failed to start after retrying on a different port. See ${logFile}`,
      );
    }
    port = await portAfterLostBindRace({ port, logFile, profile, pinnedPort, config, findPort });
    pid = relaunch(port);
    retried = true;
  }
  if (retried) consola.success(`Started on port ${port} after retry.`);

  state.set({ pid, port });
  consola.info(`Started the proxy (PID ${pid}) on port ${port}, detached.`);

  consola.start("Waiting for the proxy to start (tailing its log) ...");
  await awaitListening({ pid, port, logFile, profile });

  consola.success(`The proxy is up on port ${port} (PID ${pid}).`);
  return { pid, port };
}

// --- proxy-config defaults + the post-start alias sync ------------------------------------

/** Merges into existing nested records so sibling keys the daemon owns (`contextManagement.messages`)
 *  survive; a non-record in the way is replaced. */
function setProxyConfigValue(
  doc: Record<string, unknown>,
  path: ProxyConfigPath,
  value: ConfigValue,
): void {
  const [head, ...rest] = path;
  let node = doc;
  let leaf = head;
  for (const key of rest) {
    node = ensureDict(node, leaf);
    leaf = key;
  }
  node[leaf] = value;
}

/** A missing or non-record parent means nothing of ours can be there; parents are never created or pruned. */
function deleteProxyConfigValue(doc: Record<string, unknown>, path: ProxyConfigPath): void {
  const [head, ...rest] = path;
  let node = doc;
  let leaf = head;
  for (const key of rest) {
    const child = node[leaf];
    if (!isRecord(child)) return;
    node = child;
    leaf = key;
  }
  delete node[leaf];
}

/** One projected path, as it lands. A `value` of undefined is an opt-in key with nothing stored: the
 *  path is CLEARED so the proxy's own default stands, whatever a previous start wrote there. In the
 *  second arm `value` is the catalog's pick (CatalogFallback) over the built-in model default in
 *  `replaced`, which the catalog given lacked. */
export type ProjectedProxyEntry =
  | {
      key: ConfigKey;

      path: ProxyConfigPath;

      value: ConfigValue | undefined;

      replaced?: undefined;
    }
  | {
      key: ConfigKey;

      path: ProxyConfigPath;

      value: string;

      replaced: string;
    };

/** The catalog's model for a force-projected key, or null to keep the resolution: no catalog
 *  known, a stored value (the user's), a key with no fallback, or a default the catalog lists.
 *  A fallback key's value type is string (CatalogFallback's conditional); the check restates it. */
function catalogStandIn(
  fallback: CatalogFallback | undefined,
  source: SettingSource,
  value: ConfigValue,
  catalog: readonly AvailableModel[] | null,
): { value: string; replaced: string } | null {
  if (fallback === undefined || catalog === null || source !== "default") return null;
  if (typeof value !== "string") return null;

  const pick = catalogModelPick(catalog, value, fallback.wire);
  return pick === value ? null : { value: pick, replaced: value };
}

/** What `agent start` lands in `profile`'s daemon config.json (applyDefaultConfig below): one
 *  entry per projected key, each as it resolves FOR THAT PROFILE (resolveSettingIn's precedence).
 *  Before launch no catalog is known; once the daemon is up its own model list comes as
 *  `catalog`, and a model default it lacks is replaced (catalogStandIn). Lives here, not in the
 *  store: the store sits in the daemon shims' import closure and the catalog picks must not. */
export function projectedProxyConfig(
  profile: Profile,
  config: CopilotEnvConfig = new CopilotEnvConfig(),
  catalog: readonly AvailableModel[] | null = null,
): ProjectedProxyEntry[] {
  const data = config.read();
  const out: ProjectedProxyEntry[] = [];
  for (const def of CONFIG_REGISTRY) {
    if (def.proxyDefault !== undefined) {
      // Force-projected: the built-in default IS proxyDefault, so the resolution always has a value.
      const resolved = resolveSettingIn(data, def.key, { profile });
      const value = resolved.value ?? def.proxyDefault;
      const standIn = catalogStandIn(def.catalogFallback, resolved.source, value, catalog);
      if (standIn === null) out.push({ key: def.key, path: def.proxyPath, value });
      else out.push({ key: def.key, path: def.proxyPath, ...standIn });
    } else if (def.proxyProjected === true) {
      const resolved = resolveSettingIn(data, def.key, { profile });
      out.push({
        key: def.key,
        path: def.proxyPath,
        value: isStoredSource(resolved.source) ? resolved.value : undefined,
      });
    }
  }
  return out;
}

/** `catalog` is the daemon's own model list once it is up: the post-launch pass renders the same
 *  projection with the model defaults the catalog lacks replaced (CatalogFallback), and the
 *  model-mappings POST that follows reloads the daemon's config. Returns what landed. */
export function applyDefaultConfig(
  profile: Profile,
  paths: CopilotApiPaths,
  envConfig: CopilotEnvConfig = new CopilotEnvConfig(),
  catalog: readonly AvailableModel[] | null = null,
): ProjectedProxyEntry[] {
  // The projected preferences are static defaults the daemon reads at startup with no admin REST
  // endpoint, so they go into config.json before launch (model aliases are pushed live instead),
  // resolved for THIS daemon's profile. Every projected path lands on every start: set as it
  // resolves, cleared while its opt-in key is unset, so `agent config unset` reverts the daemon to
  // the proxy's own default. The daemon's config.json is an output: a value at one of our paths is
  // re-rendered from the store whoever wrote it, and the daemon's own keys are never touched.
  const config = new CopilotApiConfig(paths.configFile);
  const entries = projectedProxyConfig(profile, envConfig, catalog);
  config.update((d) => {
    for (const entry of entries) {
      if (entry.value === undefined) deleteProxyConfigValue(d, entry.path);
      else setProxyConfigValue(d, entry.path, entry.value);
    }
  });
  // Without an admin key the live `/admin/config/model-mappings` route (syncModelAliases) 401s.
  config.ensureAdminApiKey();
  return entries;
}

/** Each model default the catalog's pick replaced, said once per start: the key itself stays at
 *  its default (so `agent config` still shows it), and this line is where the daemon's actual
 *  model is told. */
function reportCatalogStandIns(entries: readonly ProjectedProxyEntry[]): void {
  for (const entry of entries) {
    if (entry.replaced === undefined) continue;
    consola.info(
      `${entry.key}: ${entry.replaced} is not in this daemon's catalog; using ${entry.value} ` +
        `(the cheapest it lists) until \`${configSetCommand(entry.key, "<model>")}\` names one.`,
    );
  }
}

/**
 * The floated proxy re-adds any MISSING default extraPrompt key on every config reload
 * (`mergeDefaultConfig`), so an empty or absent map is futile; every key the daemon has already
 * written is blanked instead, and discovering the set at runtime survives new default prompts. Must
 * run after the daemon is up (config.json then holds the full default set) and before the
 * model-mappings POST, whose reloadConfig() applies the blanks.
 */
function disableExtraPrompts(config: CopilotApiConfig): void {
  config.update((d) => {
    const current = d.extraPrompts;
    const blanked: Record<string, string> = {};
    if (isRecord(current)) {
      for (const key of Object.keys(current)) {
        blanked[key] = "";
      }
    }
    d.extraPrompts = blanked;
  });
}

/** Best-effort: on failure no aliases are set and the proxy still resolves plain dash-form ids via
 *  its own normalizer, and the daemon keeps the config it launched with (the POST is what reloads
 *  it) until the next start. */
async function syncModelAliases(admin: CopilotAdminClient, catalog: CatalogModel[]): Promise<void> {
  try {
    const aliases = generateAliases(catalog);
    await admin.setModelMappings(aliases);
    consola.success(`Synced ${Object.keys(aliases).length} model aliases from catalog.`);
  } catch (e) {
    consola.warn(
      caught(
        e,
        (message) =>
          `Could not sync model aliases from catalog (${message}); the daemon keeps its launch config until the next start; check \`agent health\`.`,
      ),
    );
  }
  await printModelAliases(admin);
}

async function printModelAliases(admin: CopilotAdminClient): Promise<void> {
  let mappings: Record<string, string>;
  try {
    mappings = await admin.getModelMappings();
  } catch (e) {
    consola.warn(
      caught(
        e,
        (message) => `Could not read live model mappings (${message}); check \`agent health\`.`,
      ),
    );
    return;
  }
  // One message, one consola timestamp: a stamp per row wraps and interleaves at terminal width.
  consola.info(renderModelAliases(mappings));
}

export function renderModelAliases(
  mappings: Record<string, string>,
  width: number | null = terminalWidth(),
  color = colorEnabled(),
): string {
  const sources = Object.keys(mappings);
  const byTarget = new Map<string, string[]>();
  for (const source of sources) {
    const target = mappings[source];
    if (target === undefined) {
      continue;
    }
    const list = byTarget.get(target) ?? [];
    list.push(source);
    byTarget.set(target, list);
  }
  const targets = [...byTarget.keys()].sort();
  const rows = formatTable(
    targets.map((target) => [target, "<-", (byTarget.get(target) ?? []).sort().join(", ")]),
    { indent: "   ", wrap: [false, false, true], width, color },
  );
  const heading = paintFor(color).bold(
    `Model aliases (${sources.length} -> ${targets.length} models):`,
  );
  return `${heading}\n${rows.join("\n")}`;
}

/** The extraPrompts blank must precede the alias sync: the setModelMappings POST triggers the daemon's
 *  reloadConfig(), which applies it. */
/**
 * The daemon's catalog, fetched ONCE for the two landings derived from it: the model defaults it
 * lacks replaced in config.json (applyDefaultConfig with the catalog), then the aliases pushed
 * live, whose POST reloads the daemon's config and so applies the replacements. Best-effort: on a
 * failed fetch the pre-launch render (the built-in defaults) stands and the warning says so.
 */
export async function syncCatalogAfterStart(
  ctx: {
    profile: Profile;
    paths: CopilotApiPaths;
    config: CopilotApiConfig;
    envConfig: CopilotEnvConfig;
  },
  port: number,
): Promise<void> {
  disableExtraPrompts(ctx.config);
  const admin = new CopilotAdminClient({
    port,
    apiKey: ctx.config.ensureApiKey(),
    adminKey: ctx.config.ensureAdminApiKey(),
  });
  let raw: unknown;
  try {
    raw = await admin.getRawModels();
  } catch (e) {
    consola.warn(
      caught(
        e,
        (message) =>
          `Could not read the daemon's catalog (${message}); no model aliases synced and the built-in model defaults stand; check \`agent health\`.`,
      ),
    );
    await printModelAliases(admin);
    return;
  }

  const landed = applyDefaultConfig(
    ctx.profile,
    ctx.paths,
    ctx.envConfig,
    parseAvailableModels(raw),
  );
  reportCatalogStandIns(landed);
  await syncModelAliases(admin, parseCatalogModels(raw));
}
