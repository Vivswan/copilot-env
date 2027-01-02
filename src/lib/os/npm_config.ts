// The registry npm is configured for on this machine: npm's own answer, else the user's npmrc,
// read once per process for the one installer that downloads from npm (the OpenCode CLI's).
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseIni } from "ini";
import * as fs from "../fs/facade.ts";
import { childEnv, LOOK_KILL_SIGNAL } from "./command.ts";

/** npm cold-starts node to print one line: seconds under load; a minute would be a hang. */
const NPM_CONFIG_TIMEOUT_MS = 15_000;

/** The answer of configuredNpmRegistry per home, asked once per process: it cannot change under a running command. */
const CONFIGURED = new Map<string, ConfiguredNpmRegistry | null>();

/** The registry npm is configured for, and where it was read. */
export interface ConfiguredNpmRegistry {
  /** As npm printed it, or as the npmrc line holds it. */
  url: string;

  /** `npm config get registry`'s own answer, or the user's npmrc read when npm answers none. */
  via: "npm" | "npmrc";
}

/** The `registry` key of an npmrc's text as npm reads it (ini: a comment, quotes, the last of a
 *  repeated key); null with none. A scoped `@scope:registry` is another key. */
export function npmrcRegistry(text: string): string | null {
  const value: unknown = parseIni(text).registry;
  if (typeof value !== "string" || value === "") return null;
  return value;
}

/** `npm config get registry` as a child with `env`: npm itself on POSIX; on Windows npm is
 *  npm.cmd, which only cmd.exe runs, so the line goes through the shell there, one literal of ours. */
function spawnNpmConfig(env: Record<string, string>): SpawnSyncReturns<string> {
  if (process.platform === "win32") {
    // nosemgrep: javascript.lang.security.audit.spawn-shell-true.spawn-shell-true -- the command is this literal, nothing of the user's or the machine's spliced in; npm is npm.cmd on Windows, which only cmd.exe runs
    return spawnSync("npm config get registry", {
      shell: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      timeout: NPM_CONFIG_TIMEOUT_MS,
      killSignal: LOOK_KILL_SIGNAL,
      env,
    });
  }
  return spawnSync("npm", ["config", "get", "registry"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: NPM_CONFIG_TIMEOUT_MS,
    killSignal: LOOK_KILL_SIGNAL,
    env,
  });
}

/** What `npm config get registry` prints, npm's own reading of its config files and environment;
 *  null without npm on PATH, or when it exits non-zero, hangs, or prints anything but one token.
 *  npm makes its cache and log dirs, writes its debug log, sweeps older logs, would ask the registry
 *  about its own updates, and has its node fill a compile cache under the OS temp dir: the probe
 *  points the cache and the log dir (an npmrc may name one apart from the cache) into a scratch
 *  dir removed again, and turns the update check and the compile cache off. */
function printedNpmRegistry(): string | null {
  const scratch = fs.scratchDir(join(tmpdir(), "copilot-env-npm-"));
  try {
    const env = childEnv({
      extra: {
        npm_config_cache: scratch,
        npm_config_logs_dir: join(scratch, "_logs"),
        npm_config_update_notifier: "false",
        NODE_DISABLE_COMPILE_CACHE: "1",
      },
    });
    const probe = spawnNpmConfig(env);
    const printed = probe.status === 0 ? probe.stdout.trim() : "";
    return printed === "" || /\s/.test(printed) ? null : printed;
  } finally {
    fs.removeScratchDir(scratch);
  }
}

/** npm's own answer first, else the `registry` key of `<home>/.npmrc`; null with neither. */
function readConfiguredNpmRegistry(home: string): ConfiguredNpmRegistry | null {
  const printed = printedNpmRegistry();
  if (printed !== null) return { url: printed, via: "npm" };

  const text = fs.readTextOrNull(join(home, ".npmrc"));
  const line = text === null ? null : npmrcRegistry(text);
  return line === null ? null : { url: line, via: "npmrc" };
}

/** The registry npm is configured for on this machine: what `npm config get registry` prints, else
 *  the `registry` key of `<home>/.npmrc` when npm is off PATH or answers nothing; null with
 *  neither. Asked once per process and home. */
export function configuredNpmRegistry(home: string): ConfiguredNpmRegistry | null {
  const cached = CONFIGURED.get(home);
  if (cached !== undefined) return cached;

  const configured = readConfiguredNpmRegistry(home);
  CONFIGURED.set(home, configured);
  return configured;
}
