// The detached daemon spawn: the preload file, the environment the credential rides in, and the
// argv, all derived from one DaemonSpec so no caller can hand over a combination the credential
// does not support.
import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as fs from "../lib/fs/facade.ts";
import { terminalWidth, wrapMessage } from "../lib/terminal/wrap.ts";
import {
  DAEMON_CLIENT_HEADERS_ENV,
  DAEMON_COPILOT_HOST_ENV,
  DAEMON_GH_TOKEN_ENV,
} from "./daemon/daemon_env.ts";
import { clearDeadDaemonLock } from "./daemon/daemon_lock.ts";
import { copilotApiArgv, type RunnableEntry } from "./float/entry.ts";
import { type DaemonShimFile, shimPath } from "./float/shims.ts";
import type { DaemonClientHeaders } from "./launch_credential.ts";

/**
 * `pat` is a variant, not a boolean beside an optional token: the passthrough shim reads the token
 * back from argv, so passthrough-without-a-token would load a shim that can do nothing. Every
 * credential carries the `clientHeaders` the client-headers preload applies upstream (the one
 * identity resolved for it, daemonClientHeaders): a daemon never runs under the proxy's own.
 */
export type DaemonCredential =
  | { kind: "token"; token: string; clientHeaders: DaemonClientHeaders }
  | { kind: "pat"; token: string; clientHeaders: DaemonClientHeaders };

/** The preload set and the credential environment are DERIVED from this, never passed alongside it,
 *  so no caller can hand over a combination the credential does not support. */
export interface DaemonSpec {
  /** Passed as `--port`; an unpinned, non-strict launch relaunches on another port after a lost bind race (launch.ts). */
  port: number;

  /** Takes the daemon's stdout and stderr; readiness and the bind-race verdict are read from it. */
  logFile: string;

  /** Pinned into COPILOT_API_HOME on EVERY spawn, else the package's default home splits the files from ours. */
  home: string;

  /** Extra daemon environment the launch pipeline assembles (sqlite path, root home). */
  env: Record<string, string>;

  /** Rides in the environment, never argv (applyCredentialEnv); its kind picks the PAT shim. */
  credential: DaemonCredential;

  /** resolveLaunchCredential's host (launch_credential.ts); the copilot-host preload points `endpoints.api` at it. */
  copilotHost: string;

  /** The `daemon.auto-start` config key. */
  idleWatchdog: boolean;

  /** The `daemon.logs` config key. */
  muteProxyLogs: boolean;

  /** Resolved ONCE per launch: argv and environment derive from one answer, and a bind-race relaunch reuses it. */
  entry: RunnableEntry;
}

/**
 * The daemon's one `--preload`: a file in the proxy home that imports this build's shims. The argv
 * then names the root home for every entry kind, which is the mark daemonOwnership reads (a shim
 * path under the checkout would name every scratch root home's daemon alike), while the shim set
 * still derives from the spec. launchDaemon writes it before each spawn; the start lock covers the
 * spawn through readiness, so no second start rewrites it under a daemon still booting.
 */
export function daemonPreloadFile(proxyHome: string): string {
  return join(proxyHome, "daemon_preload.ts");
}

/** Every shim is a RUNTIME shim touching none of copilot-api's files, so none of them pins the floated
 *  proxy version. One line of imports: a module's imports evaluate in order, so this IS the preload
 *  order; file URLs, the one spelling an import accepts on every platform. */
export function renderDaemonPreload(spec: DaemonSpec): string {
  // FIRST, ALWAYS: the liveness lock (`<home>/daemon.lock`, src/proxy/daemon/daemon_lock.ts) must be held
  // before anything else touches the home.
  const shims: DaemonShimFile[] = ["daemon_lock_preload.ts"];
  // Must precede the PAT shim, which reads the spliced token back from argv.
  shims.push("token_argv_preload.ts");
  shims.push("daemon_runtime_preload.ts");
  shims.push("copilot_host_preload.ts");
  // Every credential runs under its resolved client identity; only passthrough fakes the exchange.
  shims.push("client_headers_preload.ts");
  // The system message's shape every chat-completions client sends is healed for Copilot.
  shims.push("chat_system_text_preload.ts");
  if (spec.credential.kind === "pat") shims.push("pat_passthrough_preload.ts");
  if (spec.idleWatchdog) shims.push("idle_watchdog_preload.ts");
  if (spec.muteProxyLogs) shims.push("log_mute_preload.ts");
  const imports = shims.map(
    (shim) => `import ${JSON.stringify(pathToFileURL(shimPath(shim)).href)};`,
  );
  return `${imports.join(" ")}\n`;
}

/**
 * The token travels through the ENVIRONMENT (owner-only: /proc/<pid>/environ is 0600, `ps e` shows
 * only your own processes), never argv; the token-argv shim splices it back in-process, so the proxy
 * uses it in memory and never writes its own github_token file. Every daemon carries one: a launch
 * without a credential is refused before the spawn (readLaunchToken). The token-argv preload
 * (src/proxy/preload/token_argv_preload.ts) is import-free and re-declares DAEMON_GH_TOKEN_ENV as a
 * literal; test/proxy/daemon/daemon_env.test.ts pins the two.
 */
function applyCredentialEnv(env: NodeJS.ProcessEnv, credential: DaemonCredential): void {
  env[DAEMON_GH_TOKEN_ENV] = credential.token;
  env[DAEMON_CLIENT_HEADERS_ENV] = JSON.stringify(credential.clientHeaders);
  // The client-headers preload rewrites copilot-api's DEFAULT upstream path; an inherited
  // COPILOT_API_OAUTH_APP=opencode would route around it with another header set entirely.
  delete env.COPILOT_API_OAUTH_APP;
}

/** Without these a corporate HTTP_PROXY swallows the daemon's own admin traffic and every local client's calls. */
const LOOPBACK_NO_PROXY = ["127.0.0.1", "::1", "localhost"] as const;

export function noProxyWithLoopback(current: string | undefined): string {
  const entries = (current ?? "")
    .split(",")
    .map((e) => e.trim())
    .filter((e) => e !== "");
  for (const host of LOOPBACK_NO_PROXY) {
    if (!entries.some((e) => e.toLowerCase() === host)) entries.push(host);
  }
  return entries.join(",");
}

/** Without BUN_BE_BUN a compiled binary's spawn of process.execPath re-runs the CLI: a fork bomb. */
export const BUN_CLI_ENV = { BUN_BE_BUN: "1" } as const;

/** `base` is inherited wholesale so TLS and outbound-proxy settings (NODE_EXTRA_CA_CERTS,
 *  HTTP_PROXY/HTTPS_PROXY) reach the daemon exactly as the user set them for us. BUN_CLI_ENV is the
 *  bun-CLI environment a compiled binary needs to run anything but its own entry; the runtime flags
 *  live in copilotApiArgv, and test/proxy/spawn.e2e.test.ts pins the pair. */
export function daemonEnvironment(spec: DaemonSpec, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...BUN_CLI_ENV, ...spec.env };
  // The preload shims sit beside the binary, where no node_modules is: their imports resolve from
  // the proxy home's install. Set, never appended: an inherited NODE_PATH could shadow it.
  env.NODE_PATH = spec.entry.nodeModules;
  env.COPILOT_API_HOME = spec.home;
  applyCredentialEnv(env, spec.credential);
  // copilot-api's own host selectors (COPILOT_API_ENTERPRISE_URL, COPILOT_API_OAUTH_APP=opencode)
  // answer before the rewritten state, so a pinned daemon never inherits either.
  env[DAEMON_COPILOT_HOST_ENV] = spec.copilotHost;
  delete env.COPILOT_API_ENTERPRISE_URL;
  delete env.COPILOT_API_OAUTH_APP;
  // Both spellings are written so the exemption holds whichever name the HTTP client consults first.
  const noProxy = noProxyWithLoopback(env.NO_PROXY ?? env.no_proxy);
  env.NO_PROXY = noProxy;
  env.no_proxy = noProxy;
  return env;
}

export function daemonArgv(spec: DaemonSpec): string[] {
  return copilotApiArgv(
    ["start", "--verbose", "--port", String(spec.port)],
    ["--preload", daemonPreloadFile(spec.entry.proxyHome)],
    spec.entry,
  );
}

export function launchDaemon(spec: DaemonSpec): number {
  // A dead predecessor's marker would otherwise refuse the new daemon's acquire for its whole
  // budget: the daemon cannot signal the pid, this process can.
  clearDeadDaemonLock(spec.home);
  const logFd = fs.openWriteFd(spec.logFile);
  // The disk's `/dev/null` in every mode, a dry run included: the raw open the fs lint exempts.
  const devnull = openSync(devNull, "r");
  // The daemon's cwd is the proxy home, whatever the caller's was: bun's own discovery (bunfig,
  // package.json) then lands on the float's files, and a directory the user later deletes cannot
  // take a running daemon's cwd with it. Created here because the file entry may run before any
  // float made it.
  fs.mkdir(spec.entry.proxyHome);
  fs.writeText(daemonPreloadFile(spec.entry.proxyHome), renderDaemonPreload(spec), {
    secretKeys: [],
  });
  // biome-ignore lint/plugin/no_unbounded_child_spawn: the daemon runs for the user, detached and long-lived
  const proc = spawn(process.execPath, daemonArgv(spec), {
    cwd: spec.entry.proxyHome,
    stdio: [devnull, logFd, logFd],
    detached: true,
    // Defensive: redirected stdio already avoids a console window on Windows.
    windowsHide: true,
    env: daemonEnvironment(spec, process.env),
  });
  proc.unref();
  closeSync(devnull);
  closeSync(logFd);
  if (proc.pid === undefined) {
    throw new Error("Failed to start the proxy; check `agent health` and retry `agent start`");
  }
  return proc.pid;
}

export function printLogTail(logfile: string, lines: number): void {
  try {
    const allLines = fs.readText(logfile).split("\n");
    const tail = allLines.slice(-lines).join("\n");
    // Raw, not line-by-line through consola.error: copilot-api already formats its lines, and a tagged
    // ERROR badge on each (blank stack-trace lines included) buried the real failure in padded gaps.
    const heading = wrapMessage(
      `--- proxy log tail (${logfile}) ---`,
      terminalWidth(process.stderr),
    );
    process.stderr.write(`\n${heading}\n${tail}\n`);
  } catch (_e) {
    // ignore
  }
}
