// A live daemon and its neighbours as fixtures: the credential resolution `agent start` runs, a
// real detached fake daemon over a home, daemon-side children run the way the daemon runs (the
// running bun as a bun CLI, a shim under `--preload`), the waits that bound themselves by the test
// deadline, and the shared-home stop refusal.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { abortable, poll } from "@std/async";
import { DEFAULT_COPILOT_API_BASE } from "../../../src/copilot/integration_identity.ts";
import { releaseFileLock } from "../../../src/lib/fs/file_lock.ts";
import { pidAlive } from "../../../src/lib/os/pid.ts";
import { acquireDaemonLockForLife, daemonLockPath } from "../../../src/proxy/daemon/daemon_lock.ts";
import { proxyHome, proxyInstallDir, renderProxyManifest } from "../../../src/proxy/float/home.ts";
import { PROXY_PACKAGE_NAME } from "../../../src/proxy/float/version.ts";
import {
  type DaemonLaunchAuth,
  daemonClientHeaders,
  type LaunchCredentialDeps,
  readLaunchToken,
  resolveLaunchCredential,
} from "../../../src/proxy/launch_credential.ts";
import { BUN_CLI_ENV, type DaemonCredential, launchDaemon } from "../../../src/proxy/spawn.ts";
import { CopilotEnvConfig } from "../../../src/store/env_config.ts";
import { resolveRootHome } from "../../../src/store/paths.ts";
import type { Profile, ProfileName } from "../../../src/store/profile.ts";
import { writeRunState } from "../agent_files.ts";
import { bunRunArgs, ROOT, type RunOptions, runSync, spawnChild } from "../run.ts";
import { tempDir, testAbortSignal } from "../testing.ts";

/** `agent start`'s two credential steps as one call, the refusal gate and the resolution it feeds,
 *  so a decision table holds refusals and resolved credentials side by side (a refusal rejects). */
export async function launchAuth(
  profile: Profile,
  deps: LaunchCredentialDeps,
): Promise<DaemonLaunchAuth> {
  return await resolveLaunchCredential(
    profile,
    readLaunchToken(profile),
    new CopilotEnvConfig(),
    deps,
  );
}

/** A launch without a credential and a host is refused; the fake proxy reads neither, so fixtures share these. */
export const FAKE_DAEMON_CREDENTIAL: DaemonCredential = {
  kind: "token",
  token: "gho_fake_daemon",
  clientHeaders: daemonClientHeaders("copilot-env-test/0", null),
};

/** The host half of the placeholder pair; the fake proxy reads it no more than the credential. */
export const FAKE_DAEMON_HOST = DEFAULT_COPILOT_API_BASE;

/** The fake proxy as a file entry under the resolved root home's proxy home, the shape
 *  COPILOT_API_ENTRY resolves to. */
export function fakeProxyEntry(): {
  kind: "file";
  path: string;
  proxyHome: string;
  nodeModules: string;
} {
  const rootHome = resolveRootHome();
  return {
    kind: "file",
    path: join(ROOT, "test", "helpers", "fakes", "copilot-api.mjs"),
    proxyHome: proxyHome(rootHome),
    nodeModules: join(proxyInstallDir(rootHome), "node_modules"),
  };
}

/**
 * A complete install tree in `rootHome`'s proxy home, as a float leaves it: this build's manifest
 * for `version` (null: the shims-only tree), a lockfile, the proxy package's own manifest naming
 * its bin and that file, and every shim package's manifest. Returns the proxy's entry path.
 */
export function plantProxyInstall(rootHome: string, version: string | null): string {
  const dir = proxyInstallDir(rootHome);
  const manifest = renderProxyManifest(version);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), manifest);
  writeFileSync(join(dir, "bun.lock"), "{}\n");
  const dependencies = (JSON.parse(manifest) as { dependencies: Record<string, string> })
    .dependencies;
  for (const [name, range] of Object.entries(dependencies)) {
    const packageDir = join(dir, "node_modules", ...name.split("/"));
    mkdirSync(join(packageDir, "dist"), { recursive: true });
    writeFileSync(
      join(packageDir, "package.json"),
      JSON.stringify({
        name,
        version: name === PROXY_PACKAGE_NAME ? range : "0.0.0",
        bin: { "copilot-api": "./dist/main.js" },
      }),
    );
    writeFileSync(join(packageDir, "dist", "main.js"), "");
  }
  return join(dir, "node_modules", ...PROXY_PACKAGE_NAME.split("/"), "dist", "main.js");
}

/** A real detached daemon over `home`, preloads included, so it takes the daemon.lock at boot like
 *  production: the running bun spawned as the daemon's runtime. */
export function launchFakeDaemon(home: string, port: number): number {
  mkdirSync(home, { recursive: true });
  const logFile = join(home, "daemon.log");
  writeFileSync(logFile, "");
  return launchDaemon({
    port,
    logFile,
    home,
    env: {},
    credential: FAKE_DAEMON_CREDENTIAL,
    idleWatchdog: false,
    muteProxyLogs: false,
    copilotHost: FAKE_DAEMON_HOST,
    entry: fakeProxyEntry(),
  });
}

/**
 * Shaped so the owner-filtered scan (isDaemonProcess) classifies it as our daemon: bun running an
 * entry whose basename starts with `copilot-api`, `start` next on argv, and a `--preload` under
 * this root home's proxy home, the mark only our spawn leaves.
 *
 *   stdin: a pipe held until the decoy is gone -> the parent-exit preload exits on stdin's EOF, so
 *                                                 `ignore` would end the decoy before its entry ran
 *   stderr: inherited                          -> a child that dies says why in the run
 */
export function spawnDaemonShapedChild(
  entry: string,
  args: string[] = ["start"],
  env: Record<string, string> = {},
): Bun.Subprocess<"pipe", "ignore", "inherit"> {
  const preload = join(proxyHome(resolveRootHome()), "decoy_preload.ts");
  mkdirSync(join(preload, ".."), { recursive: true });
  writeFileSync(
    preload,
    `import ${JSON.stringify(pathToFileURL(join(ROOT, "test", "helpers", "fakes", "exit_with_parent_preload.ts")).href)};\n`,
  );
  const child = spawnChild(process.execPath, {
    args: [...bunRunArgs("--preload", preload), entry, ...args],
    env: { ...env, ...BUN_CLI_ENV },
    stdin: "pipe",
    stdout: "ignore",
    stderr: "inherit",
  });
  void child.exited.then(() => child.stdin.end());
  return child;
}

/** `source` written under a fresh temp dir and run with `--preload shim` ahead of it, the way the
 *  daemon launcher loads the shims; `args` follow the target on its argv. Returns the target's
 *  trimmed stdout: a target that exits non-zero is a broken fixture, thrown with its stderr. */
export function runWithPreload(
  shim: string,
  source: string,
  opts: RunOptions & { args?: string[]; targetDir?: string } = {},
): string {
  const { args = [], targetDir = tempDir("preload-target-"), ...run } = opts;
  const target = join(targetDir, "target.ts");
  writeFileSync(target, source);
  const res = runSync(process.execPath, [...bunRunArgs("--preload", shim), target, ...args], {
    ...run,
    env: { ...(run.env ?? process.env), ...BUN_CLI_ENV },
  });
  if (res.exitCode !== 0) {
    throw new Error(`target under --preload ${shim} failed (exit ${res.exitCode}): ${res.stderr}`);
  }
  return res.stdout.trim();
}

/**
 * Resolves once `probe` answers true. No clock of its own: the test deadline is the one budget.
 * A pending probe or sleep rejects with the deadline's reason the moment it fires, so a `finally`
 * behind the wait runs before the runner can exit; a sync probe already true is still answered
 * after it, so an abandoned body's `finally` finishes the cleanup it can (test/helpers/fakes/daemon.e2e.test.ts).
 * `poll` refuses an aborted signal before its first probe and awaits a probe in flight, so the
 * first answer is taken here and the async branch races the deadline itself.
 */
export async function until(probe: () => boolean | Promise<boolean>): Promise<void> {
  const signal = testAbortSignal();
  if (signal === undefined) throw new Error("until: no test deadline to bound the wait");
  const ask = (): boolean | Promise<boolean> => {
    const answer = probe();
    return typeof answer === "boolean" ? answer : abortable(answer, signal);
  };
  if (await ask()) return;
  await poll(ask, (done) => done, { interval: 50, signal });
}

/** Returns once the pid is gone: a daemon outliving its test would hold the temp home open into
 *  removeDir. */
export async function killAndAwaitExit(pid: number): Promise<void> {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
  await until(() => !pidAlive(pid));
}

/**
 * The thrower carries no errno `code`, the one shape pidLiveness (src/lib/os/pid.ts) reads as
 * "unproven" rather than alive or dead. Inside `body` every liveness read is "unproven" and every
 * signal fails, as they do for a daemon whose probe cannot run.
 */
export async function withUnprovablePidProbe(body: () => Promise<void>): Promise<void> {
  const realKill = process.kill;
  process.kill = ((_pid: number, _signal?: string | number): true => {
    throw new Error("the liveness probe cannot run");
  }) as typeof process.kill;
  try {
    await body();
  } finally {
    process.kill = realKill;
  }
}

// --- the refused-stop fixture -------------------------------------------------------

interface RefusedStopFixture {
  /** The live local pid the marker and run state both name (never a daemon). */
  bystanderPid: number;

  /** Kills the bystander, releases this process's lock, and waits for the pid to go. */
  teardown: () => Promise<void>;
}

/**
 * The shared-home stop refusal; `home` must be `profile`'s effective home under the current env.
 *   this process holds home's daemon.lock (the remote host's daemon) -> the lock reads alive
 *   marker and slot run state name a live local bystander            -> the pid is uncorroborated
 *   stopTrackedProxy refuses with tracking kept  -> { signalled: false, stopped: false }
 */
export function stageRefusedStop(home: string, profile?: ProfileName): RefusedStopFixture {
  mkdirSync(home, { recursive: true });
  const script = join(home, "bystander.ts");
  writeFileSync(script, "setInterval(() => {}, 60_000);\n");
  const child = spawnChild(process.execPath, {
    args: [...bunRunArgs(), script],
    stdout: "ignore",
    stderr: "ignore",
  });
  if (!acquireDaemonLockForLife(home, { waitMs: 0 })) {
    throw new Error(`could not hold ${home}'s daemon.lock for the refused-stop fixture`);
  }
  writeFileSync(daemonLockPath(home), `${child.pid}\n${Date.now()}\n`);
  writeRunState({ pid: child.pid, port: 4141 }, profile);
  return {
    bystanderPid: child.pid,
    teardown: async () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
      // Our own lock first: the wait below can end with the deadline's error.
      releaseFileLock(daemonLockPath(home));
      await until(() => !pidAlive(child.pid));
    },
  };
}
