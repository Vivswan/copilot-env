// The `agent start` launch pipeline, one named function per step; src/commands/run/start.ts orchestrates
// them. String literals here are external contracts (config-file keys, copilot-api model ids, log
// markers): never change them in a refactor.
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { consola } from "consola";
import { discloseToDryRun } from "../lib/fs/dry_run.ts";
import * as fs from "../lib/fs/facade.ts";
import { withFileLock } from "../lib/fs/file_lock.ts";
import { reportWrite, underInternalRoot } from "../lib/fs/report_write.ts";
import { pidAlive } from "../lib/os/pid.ts";
import { colorEnabled, paintFor } from "../lib/terminal/ansi.ts";
import { ScannableError, type ScannableMessage, scannable } from "../lib/terminal/message.ts";
import { CopilotEnvConfig, configSetCommand } from "../store/env_config.ts";
import { CopilotApiPaths, ROOT_HOME_ENV, resolveRootHome } from "../store/paths.ts";
import { agentAuthCommand, type Profile } from "../store/profile.ts";
import { DAEMON_KEEP_PORT_ENV } from "./daemon/daemon_env.ts";
import type { RunnableEntry } from "./float/entry.ts";
import { PROXY_PACKAGE_NAME } from "./float/version.ts";
import {
  checkProxyPort,
  copilotApiFindPort,
  copilotApiResolvePort,
  daemonPolicy,
  proxyPortFree,
  proxyPortRange,
  reserveProfilePort,
} from "./port.ts";
import { LAUNCH_SETTLE_MS } from "./process_scan.ts";
import { CopilotEnvRunState } from "./run_state.ts";
import { type DaemonCredential, launchDaemon, printLogTail } from "./spawn.ts";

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
 *  (commands/run/start.ts) keeps. */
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

/** Idempotent only in the managed lifecycle: there the resolver auto-starts and the watchdog
 *  auto-stops, so a redundant manual `start` must leave the running daemon (and any connected
 *  agent) alone. Unmanaged, `start` is an explicit (re)start; `--force` and an explicit `--port`
 *  always (re)launch. */
export function isIdempotentNoOp(
  action: { force: boolean; port?: number },
  envConfig: CopilotEnvConfig,
): boolean {
  return !action.force && action.port === undefined && envConfig.autoStartEnabled();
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

// --- the configured daemon spawn ------------------------------------------------------

/** `relaunch` blanks the log and launches on a new port with the IDENTICAL env and preloads (the
 *  EADDRINUSE bind-race retry); the caller seeds the watchdog heartbeat after readiness. */
export interface SpawnedDaemon {
  pid: number;
  idleWatchdog: boolean;
  relaunch: (port: number) => number;
}

/**
 * Every daemon runs against its OWN home (store/paths.ts), so concurrent daemons never contend on one.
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

/** Where copilot-api keeps the device id it sends Copilot, as its own source spells it
 *  (https://github.com/caozhiyuan/copilot-api/blob/main/src/lib/providers/deviceid.ts); null where
 *  the daemon writes no file outside copilot-env's homes:
 *
 *    Windows                 -> a registry value (`HKCU\SOFTWARE\Microsoft\DeveloperTools`, `deviceid`)
 *    no HOME, no XDG cache   -> it persists nothing
 *    XDG_CACHE_HOME empty    -> a path relative to its cwd, the proxy home
 */
function proxyDeviceIdFile(env: NodeJS.ProcessEnv = process.env): string | null {
  const home = env.HOME;
  switch (process.platform) {
    case "linux": {
      const cache = env.XDG_CACHE_HOME ?? (home ? join(home, ".cache") : null);
      if (!cache) return null;
      return join(cache, "Microsoft", "DeveloperTools", "deviceid");
    }
    case "darwin":
      if (!home) return null;
      return join(
        home,
        "Library",
        "Application Support",
        "Microsoft",
        "DeveloperTools",
        "deviceid",
      );
    default:
      return null;
  }
}

/** The daemon writes its device id once, on the start that finds none stored, outside the fs
 *  seam. That start names it on the ledger before the spawn, or on a dry run's plan, the way
 *  src/harness/cli/install.ts names a vendor installer's writes. A later start says nothing, as
 *  does one whose path sits inside copilot-env's own homes, which no ledger line names. */
export function discloseDeviceIdWrite(): void {
  const path = proxyDeviceIdFile();
  if (path === null || underInternalRoot(path) || fs.exists(path)) return;
  const detail = `the device id the proxy sends Copilot, by ${PROXY_PACKAGE_NAME}`;
  if (fs.dryRunActive()) discloseToDryRun({ kind: "created", path, detail });
  else reportWrite("created", path, detail);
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
  discloseDeviceIdWrite();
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
