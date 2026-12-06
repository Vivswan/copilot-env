// install.sh / install.ps1 smoke, one sub-step per workflow step (installer-sh.yml,
// installer-ps1.yml). The workflow compiles the host binary and points
// COPILOT_ENV_DOWNLOAD_BASE at dist/, so the installer's real fetch/verify/handoff path runs
// on every PR instead of only once a release exists.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launcherFunctionLines } from "../../src/commands/run/env.ts";
import {
  AGENT_CLIS,
  type AgentCli,
  cliVersion,
  currentHost,
  hostSearchPath,
  resolveAgentCli,
} from "../../src/harness/cli/clis.ts";
import { installProofTarget } from "../../src/harness/cli/install.ts";
import { AGY_PROFILE_FILES, AGY_PROFILE_MARKER, VENDORS } from "../../src/harness/cli/vendors.ts";
import { installedBinaryName } from "../../src/install/targets.ts";
import { isRecord } from "../../src/lib/text/json.ts";
import { CopilotApiPaths } from "../../src/store/paths.ts";

const step = process.argv[2];
const isWindows = process.platform === "win32";

function envBool(name: string, fallback = false): boolean {
  const value = process.env[name];
  if (value === undefined || value === "") {
    return fallback;
  }
  return value === "true";
}

function installerArgs(): string[] {
  const args = process.env.INSTALLER_ARGS ?? "";
  return args.trim() === "" ? [] : args.trim().split(/\s+/);
}

function run(command: string, args: string[], extraEnv: Record<string, string> = {}): void {
  const proc = spawnSync(command, args, {
    stdio: "inherit",
    shell: false,
    env: { ...process.env, ...extraEnv },
  });
  if (proc.error) {
    throw proc.error;
  }
  if (proc.status !== 0) {
    process.exit(proc.status ?? 1);
  }
}

/** Run the INSTALLED launcher shim with `args` (through pwsh for the .ps1 on Windows). */
function runLauncher(
  launcher: string,
  args: string[],
  extraEnv: Record<string, string> = {},
): void {
  if (isWindows) {
    run("pwsh", ["-NoProfile", "-File", launcher, ...args], extraEnv);
  } else {
    run(launcher, args, extraEnv);
  }
}

function output(command: string, args: string[]): string | null {
  const proc = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    shell: false,
  });
  if (proc.status !== 0) {
    return null;
  }
  return proc.stdout.trim();
}

/** stdout of a command whose exit code is NOT the signal: `health` exits 1 on
 *  any environment-dependent failure, but its JSON body is what we assert on. */
function outputAnyExit(command: string, args: string[]): string {
  const proc = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    shell: false,
  });
  if (proc.error) {
    throw proc.error;
  }
  return (proc.stdout ?? "").trim();
}

type Presence =
  | { kind: "absent" }
  | { kind: "broken"; path: string; detail: string }
  | { kind: "works"; path: string; version: string };

/** The judge `agent shell clis` itself applies, a step later (installProofTarget), so the smoke
 *  and the pass cannot disagree. */
function cliPresence(cli: AgentCli): Presence {
  const searchPath = hostSearchPath();
  const target = installProofTarget(cli, currentHost(), resolveAgentCli(cli.command, searchPath));
  if (target.kind === "absent") return { kind: "absent" };
  const proof = cliVersion(target.path, searchPath);
  return proof.kind === "failed"
    ? { kind: "broken", path: target.path, detail: proof.detail }
    : { kind: "works", path: target.path, version: proof.line };
}

function runInstaller(args: string[]): void {
  if (isWindows) {
    run("pwsh", ["-NoProfile", "-File", "./install.ps1", ...args]);
  } else {
    run("bash", ["install.sh", ...args]);
  }
}

function runInstall(): void {
  const args = installerArgs();
  runInstaller(args);

  if (envBool("RERUN")) {
    console.log("--- repeat install run (must still succeed) ---");
    runInstaller(args);
  }
}

function assertNoOptionalClis(): void {
  for (const cli of AGENT_CLIS) {
    if (cliPresence(cli).kind !== "absent") {
      console.error(
        `::error::${cli.command} must NOT be installed by installer ${process.env.INSTALLER_ARGS ?? ""}`,
      );
      process.exit(1);
    }
    console.log(`${cli.command} correctly absent after installer`);
  }
}

function verifyOptionalClis(): void {
  const expectClis = envBool("EXPECT_CLIS");
  for (const cli of AGENT_CLIS) {
    const presence = cliPresence(cli);
    if (expectClis && presence.kind !== "works") {
      const why =
        presence.kind === "absent"
          ? "absent"
          : `${presence.path} --version did not run: ${presence.detail}`;
      console.error(`::error::${cli.command} was not installed by agent shell clis (${why})`);
      process.exit(1);
    }
    if (!expectClis && presence.kind !== "absent") {
      console.error(
        `::error::${cli.command} must NOT have been installed without agent shell clis`,
      );
      process.exit(1);
    }
    console.log(
      presence.kind === "works"
        ? `${cli.command} works: ${presence.version} (${presence.path})`
        : `${cli.command} correctly absent`,
    );
  }
}

/** The PATH edit `agy install` (the step the Antigravity installer ends with) makes, as the vendor
 *  row (VENDORS.agy) discloses it: on POSIX its marker and line appended to each of its profile
 *  files that exists, on Windows the user Path value. The smoke proves the row's claim on the real
 *  installer; the CLI rows run in order, so the files earlier installers created exist by then. */
function verifyAgyInstallerWrites(): void {
  const host = currentHost();
  const binDir = VENDORS.agy.binDir(host);
  if (isWindows) {
    const userPath =
      output("pwsh", [
        "-NoProfile",
        "-Command",
        "[Environment]::GetEnvironmentVariable('Path','User')",
      ]) ?? "";
    const entries = userPath
      .split(";")
      .map((entry) => entry.trim().replace(/\\+$/, "").toLowerCase());
    if (!entries.includes(binDir.toLowerCase())) {
      console.error(
        `::error::agy install did not add ${binDir} to the user Path (value: ${userPath})`,
      );
      process.exit(1);
    }
    console.log(`agy install added ${binDir} to the user Path`);
    return;
  }
  const candidates = AGY_PROFILE_FILES.map((segments) => join(host.home, ...segments));
  const present = candidates.filter((file) => existsSync(file));
  // A zero carries its evidence: with none of the files present nothing was proven, and the
  // earlier installers (Codex's, Copilot's) create a bash profile on every leg of the matrix.
  if (present.length === 0) {
    console.error(
      `::error::none of agy's profile files exists, so its PATH line was not proven: ${candidates.join(", ")}`,
    );
    process.exit(1);
  }
  for (const file of present) {
    if (!fileContains(file, AGY_PROFILE_MARKER)) {
      console.error(
        `::error::agy install left ${file} without its PATH line (${AGY_PROFILE_MARKER})`,
      );
      process.exit(1);
    }
  }
  console.log(`agy install appended its PATH line to ${present.join(", ")}`);
}

function profilePaths(): string[] {
  if (isWindows) {
    const docs = join(process.env.USERPROFILE ?? "", "Documents");
    return [
      join(docs, "WindowsPowerShell", "Microsoft.PowerShell_profile.ps1"),
      join(docs, "PowerShell", "Microsoft.PowerShell_profile.ps1"),
    ];
  }
  return [join(process.env.HOME ?? "", ".bashrc"), join(process.env.HOME ?? "", ".zshrc")];
}

function fileContains(path: string, marker: string): boolean {
  return existsSync(path) && readFileSync(path, "utf8").includes(marker);
}

function verifyShellWiring(): void {
  const marker = isWindows ? "agents.ps1" : "copilot-env shell integration";
  const wired = profilePaths().some((path) => fileContains(path, marker));
  if (envBool("EXPECT_WIRING", true) && !wired) {
    console.error("::error::expected shell wiring, but none found");
    process.exit(1);
  }
  if (!envBool("EXPECT_WIRING", true) && wired) {
    console.error(
      `::error::expected NO shell wiring (${
        process.env.INSTALLER_ARGS ?? ""
      }), but a profile was wired`,
    );
    process.exit(1);
  }
}

/** Captured stdout of the installed launcher (through pwsh for the .ps1 on Windows),
 *  or null when it exits nonzero. */
function launcherOutput(launcher: string, args: string[]): string | null {
  return isWindows
    ? output("pwsh", ["-NoProfile", "-File", launcher, ...args])
    : output(launcher, args);
}

function verifyLauncherWiring(launcher: string): void {
  // `agent config set shell.launchers true` turns the key on, and so does `agent shell clis`.
  if (!envBool("SETUP_LAUNCHERS") && !envBool("EXPECT_CLIS")) {
    return;
  }
  // The launchers are `agent profile env` emissions gated on the `shell.launchers` key, not an rc block,
  // so both halves of that contract are asserted.
  const stored = launcherOutput(launcher, ["config", "get", "shell.launchers"]);
  if (stored !== "true") {
    console.error(
      `::error::expected the shell.launchers config key to read true after the launchers were turned on (got ${
        stored ?? "a failing read"
      })`,
    );
    process.exit(1);
  }
  const envArgs = isWindows ? ["profile", "env", "--format", "powershell"] : ["profile", "env"];
  const emitted = launcherOutput(launcher, envArgs);
  // The same source constant test/commands/run/env.e2e.test.ts pins verbatim, so the smoke can
  // never assert a spelling the emitter no longer produces.
  const expected = launcherFunctionLines(isWindows);
  const missing = expected.filter((line) => emitted === null || !emitted.includes(line));
  if (missing.length > 0) {
    console.error(
      `::error::agent profile env does not emit the launcher functions with the key on (missing: ${missing.join(
        " | ",
      )})`,
    );
    process.exit(1);
  }
  console.log(
    "launcher opt-in verified: config key on, agent profile env emits the launcher functions",
  );
}

/** Everything after run-install addresses the INSTALLED tree, never the checkout. */
function installRoot(args: string[], home: string): string {
  const flag = isWindows ? "-installdir" : "--dir";
  const index = args.findIndex((arg) => arg.toLowerCase() === flag);
  const paired = index >= 0 ? args[index + 1] : undefined;
  const inline = args.find((arg) => arg.startsWith("--dir="))?.slice("--dir=".length);
  return paired ?? inline ?? join(home, ".copilot-env");
}

/** The installed launcher shim -- what a user actually runs after install. */
function verifyInstalledLauncher(): string {
  const home = (isWindows ? process.env.USERPROFILE : process.env.HOME) ?? "";
  const launcher = join(
    installRoot(installerArgs(), home),
    "bin",
    isWindows ? "agent.ps1" : "agent",
  );
  if (!existsSync(launcher)) {
    console.error(`::error::installed launcher missing at ${launcher}`);
    process.exit(1);
  }
  runLauncher(launcher, ["--version"]);
  console.log(`installed launcher works: ${launcher}`);
  return launcher;
}

/**
 * Every expectation is positive, so a renamed id or reshaped value fails rather than passing
 * silently. The report's exit code is never asserted: a fresh install fails the proxy runtime
 * probes, so it depends on the environment. `same` is the seam the unit tests' negative controls
 * use.
 */
export function compiledHealthFailures(
  reportJson: unknown,
  binary: string,
  same: (a: string, b: string) => boolean = sameExecutable,
): string[] {
  const checks =
    isRecord(reportJson) && Array.isArray(reportJson.checks) ? reportJson.checks : null;
  if (checks === null) {
    return ["health --json did not produce a checks array"];
  }
  const failures: string[] = [];
  const row = (id: string): { status: unknown; value: unknown } | undefined => {
    const found = checks.find((c): c is Record<string, unknown> => isRecord(c) && c.id === id);
    if (found === undefined) {
      failures.push(`health --json has no ${id} check (renamed or removed?)`);
      return undefined;
    }
    return { status: found.status, value: found.value };
  };
  const nodeModules = row("bootstrap.nodeModules");
  if (
    nodeModules !== undefined &&
    (!isRecord(nodeModules.value) || nodeModules.value.embedded !== true)
  ) {
    failures.push("bootstrap.nodeModules must read as embedded on a compiled install");
  }
  const pkg = row("proxy.package");
  if (pkg !== undefined && pkg.status !== "ok") {
    failures.push(
      `proxy.package must be ok on a fresh compiled install (got ${JSON.stringify(pkg.status)})`,
    );
  }
  const runtime = row("bootstrap.runtime");
  if (runtime !== undefined) {
    const executable = isRecord(runtime.value) ? runtime.value.executable : undefined;
    // The daemon is spawned from process.execPath: on a compiled install that is the installed
    // binary, never a bun from PATH (the one a checkout would report).
    if (typeof executable !== "string" || !same(executable, binary)) {
      failures.push(
        `bootstrap.runtime must name the installed binary ${binary} as the executable (got ${JSON.stringify(
          executable,
        )})`,
      );
    }
  }
  return failures;
}

function verifyCompiledHealth(launcher: string): void {
  const healthArgs = ["health", "--json", "--scope", "proxy"];
  const raw = isWindows
    ? outputAnyExit("pwsh", ["-NoProfile", "-File", launcher, ...healthArgs])
    : outputAnyExit(launcher, healthArgs);
  const failures = compiledHealthFailures(JSON.parse(raw), installedBinary());
  for (const failure of failures) {
    console.error(`::error::${failure}`);
  }
  if (failures.length > 0) {
    process.exit(1);
  }
  console.log("compiled-install health invariants hold");
}

/** The installed binary behind the `current` link. */
function installedBinary(): string {
  const home = (isWindows ? process.env.USERPROFILE : process.env.HOME) ?? "";
  return join(installRoot(installerArgs(), home), "current", "bin", installedBinaryName());
}

/** One executable under two spellings. Bun's Windows realpathSync keeps a non-link path's own
 *  spelling (drive-letter case, an 8.3 name), so two spellings of one file compare unequal; the
 *  native call resolves both to the OS's one, compared without case where the filesystem has none. */
function sameExecutable(a: string, b: string): boolean {
  const canonical = (path: string): string => {
    const resolved = realpathSync.native(path);
    return isWindows ? resolved.toLowerCase() : resolved;
  };
  return canonical(a) === canonical(b);
}

/**
 * The compiled binary spawns the daemon from ITSELF, as a bun CLI (BUN_BE_BUN), never from a runtime
 * found on the runner. Offline: the fake proxy logs the executable it runs under, and that must be
 * the installed binary.
 */
function verifyDaemonSpawn(launcher: string): void {
  const binary = installedBinary();
  const entryEnv = {
    COPILOT_API_ENTRY: fileURLToPath(
      new URL("../../test/helpers/fakes/copilot-api.mjs", import.meta.url),
    ),
  };
  // `agent start` refuses without a credential; the fake proxy never reads the token, and the
  // identity pin and host literal keep the launch from probing Copilot with it.
  runLauncher(launcher, ["profile", "set", "identity", "copilot-developer-cli"], entryEnv);
  runLauncher(launcher, ["profile", "set", "host", "https://copilot.invalid"], entryEnv);
  runLauncher(launcher, ["auth", "--set", "fake-default-token"], entryEnv);
  runLauncher(launcher, ["start"], entryEnv);
  runLauncher(launcher, ["stop"], entryEnv);
  // The fake's "Runtime:" line (test/helpers/fakes/copilot-api.mjs) is process.execPath inside the daemon.
  const logFile = new CopilotApiPaths().logFile;
  let log: string;
  try {
    log = readFileSync(logFile, "utf8");
  } catch (e) {
    console.error(
      `::error::the compiled start left no readable daemon log at ${logFile}: ${String(e)}`,
    );
    process.exit(1);
  }
  const runtime = /^Runtime: (.+)$/m.exec(log)?.[1]?.trim();
  if (runtime === undefined) {
    console.error(`::error::the daemon log at ${logFile} names no runtime executable`);
    process.exit(1);
  }
  // `current` is a link, and bun reports the resolved executable: one file, two spellings.
  if (!sameExecutable(runtime, binary)) {
    console.error(`::error::the daemon ran under ${runtime}, not the installed binary ${binary}`);
    process.exit(1);
  }
  console.log(`compiled daemon spawned from the installed binary itself (${runtime})`);
}

/** Held to the reader's FULL contract (readInstallManifest in src/install/manifest.ts), so a writer
 *  regression fails here. Layout first: a missing link and a missing manifest must read as
 *  different failures in CI. */
function verifyInstallManifest(): void {
  const home = (isWindows ? process.env.USERPROFILE : process.env.HOME) ?? "";
  const root = installRoot(installerArgs(), home);
  if (!existsSync(join(root, "versions"))) {
    console.error(`::error::versioned layout missing: no versions/ dir under ${root}`);
    process.exit(1);
  }
  if (!existsSync(join(root, "current"))) {
    console.error(`::error::versioned layout missing: no current link under ${root}`);
    process.exit(1);
  }
  const manifest = join(root, "current", ".copilot-env-install.json");
  if (!existsSync(manifest)) {
    console.error(`::error::install manifest missing at ${manifest}`);
    process.exit(1);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifest, "utf8"));
  } catch (e) {
    console.error(`::error::install manifest at ${manifest} is not valid JSON: ${String(e)}`);
    process.exit(1);
  }
  if (!isRecord(parsed) || parsed.kind !== "installed") {
    console.error(`::error::install manifest at ${manifest} must carry kind == "installed"`);
    process.exit(1);
  }
  if (typeof parsed.version !== "string") {
    console.error(`::error::install manifest at ${manifest} must carry a string version`);
    process.exit(1);
  }
  const assets = parsed.assets;
  if (!Array.isArray(assets) || !assets.every((entry) => typeof entry === "string")) {
    console.error(
      `::error::install manifest at ${manifest} must carry a string-array assets inventory`,
    );
    process.exit(1);
  }
  console.log(`install manifest ok: ${manifest}`);
}

function verifyOutcome(): void {
  const launcher = verifyInstalledLauncher();
  verifyInstallManifest();
  verifyCompiledHealth(launcher);
  verifyDaemonSpawn(launcher);
  verifyOptionalClis();
  if (envBool("EXPECT_CLIS")) verifyAgyInstallerWrites();
  verifyShellWiring();
  verifyLauncherWiring(launcher);
  console.log(
    `${isWindows ? "install.ps1" : "install.sh"} ${process.env.INSTALLER_ARGS ?? ""} verified on ${
      process.env.RUNNER_OS ?? process.platform
    }`,
  );
}

// Guarded so the unit tests can import compiledHealthFailures without running a step.
if (import.meta.main) {
  switch (step) {
    case "run-install":
      runInstall();
      break;
    case "assert-no-optional-clis":
      assertNoOptionalClis();
      break;
    case "verify-outcome":
      verifyOutcome();
      break;
    default:
      console.error("usage: installer-smoke.ts run-install|assert-no-optional-clis|verify-outcome");
      process.exit(2);
  }
}
