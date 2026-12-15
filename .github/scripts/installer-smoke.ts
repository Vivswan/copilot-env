// install.sh / install.ps1 smoke, one sub-step per workflow step (installer-sh.yml,
// installer-ps1.yml). The workflow compiles the host binary and points
// COPILOT_ENV_DOWNLOAD_BASE at dist/, so the installer's real fetch/verify/handoff path runs
// on every PR instead of only once a release exists.
import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { launcherFunctionLines } from "../../src/commands/run/env.ts";
import {
  AGENT_CLIS,
  type AgentCli,
  cliVersion,
  currentHost,
  hostSearchPath,
  installedBinaryPath,
  resolveAgentCli,
} from "../../src/harness/cli/clis.ts";
import { installProofTarget } from "../../src/harness/cli/install.ts";
import {
  AGY_PROFILE_FILES,
  AGY_PROFILE_MARKER,
  GROK_KEPT_NAMES,
  GROK_LINK_NAMES,
  GROK_PROFILE_MARKERS,
  GROK_REMOVED_NAME,
  grokProfile,
  type InstallHost,
  OPENCODE_SHIM_CMD,
  OPENCODE_SHIM_SH,
  VENDORS,
} from "../../src/harness/cli/vendors.ts";
import { harnesses } from "../../src/harness/registry.ts";
import { fileSha256 } from "../../src/install/checksums.ts";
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
  const target = installProofTarget(
    cli,
    currentHost(),
    resolveAgentCli(cli.command, { searchPath }),
  );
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

/** The log OpenCode's binary writes at its first run, under the data root the row names. */
function opencodeLog(home: string): string {
  return join(home, ".local", "share", "opencode", "log", "opencode.log");
}

/** Before `agent shell clis`: the two readings verify-outcome credits to it must be absent now, or
 *  they prove nothing then: the OpenCode binary's first-run log, and its bin dir on a later step's
 *  PATH (the GITHUB_PATH append). */
function assertOpencodeControls(): void {
  const host = currentHost();
  const log = opencodeLog(host.home);
  if (entryAt(log)) {
    console.error(
      `::error::${log} exists before agent shell clis, so its first-run write cannot be proven`,
    );
    process.exit(1);
  }
  const binDir = VENDORS.opencode.binDir(host);
  if ((process.env.PATH ?? "").split(delimiter).includes(binDir)) {
    console.error(
      `::error::${binDir} is on PATH before agent shell clis, so its GITHUB_PATH append cannot be proven`,
    );
    process.exit(1);
  }
  console.log(`before agent shell clis: no ${log}, and ${binDir} is off PATH`);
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
  assertOpencodeControls();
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

/** The user Path's entries, trimmed, their trailing separators dropped, lower-cased. */
function userPathEntries(value: string): string[] {
  return value.split(";").map((entry) => entry.trim().replace(/\\+$/, "").toLowerCase());
}

/** A Windows installer's user Path edit, as the vendor rows disclose it: `binDir` must be absent
 *  from the value the workflow recorded before `agent shell clis` (USER_PATH_BEFORE) and present
 *  after, so a stale entry never passes as the installer's write. */
function assertUserPathAdded(binDir: string, who: string): void {
  const control = process.env.USER_PATH_BEFORE;
  if (control === undefined || !existsSync(control)) {
    console.error(
      `::error::USER_PATH_BEFORE must name the user Path recorded before agent shell clis, or an entry already there would pass as ${who}'s write`,
    );
    process.exit(1);
  }
  const before = userPathEntries(readFileSync(control, "utf8"));
  const after = userPathEntries(
    output("pwsh", [
      "-NoProfile",
      "-Command",
      "[Environment]::GetEnvironmentVariable('Path','User')",
    ]) ?? "",
  );
  const entry = binDir.toLowerCase();
  if (before.includes(entry)) {
    console.error(
      `::error::${binDir} was on the user Path before agent shell clis ran, so ${who}'s edit cannot be proven`,
    );
    process.exit(1);
  }
  if (!after.includes(entry)) {
    console.error(
      `::error::${who} did not add ${binDir} to the user Path (value: ${after.join(";")})`,
    );
    process.exit(1);
  }
  console.log(`${who} added ${binDir} to the user Path`);
}

/** The PATH edit `agy install` (the step the Antigravity installer ends with) makes, as the vendor
 *  row (VENDORS.agy) discloses it: on POSIX its marker and line appended to each of its profile
 *  files that exists, on Windows the user Path value. The smoke proves the row's claim on the real
 *  installer; the CLI rows run in order, so the files earlier installers created exist by then. */
function verifyAgyInstallerWrites(): void {
  const host = currentHost();
  if (isWindows) {
    assertUserPathAdded(VENDORS.agy.binDir(host), "agy install");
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

/** A symlink's target, or null for anything else at `path` (a file, nothing at all). */
function linkTarget(path: string): string | null {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null;
  } catch {
    return null;
  }
}

/** Whether anything sits at `path`: a file, a directory, or a link, dangling or not. Only
 *  lstat's own ENOENT reads as absence; any other refusal (EACCES, a transient fault) fails the
 *  smoke rather than counting as nothing there. */
function entryAt(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    console.error(`::error::could not look at ${path}: ${String(e)}`);
    process.exit(1);
  }
}

/** The positive control for the absence read below: the Grok script links into `dir` only when
 *  it is on the PATH it inherits, exists, and is writable, and only when its own `binDir` is NOT
 *  on that PATH (then the plan's lead is what keeps it off the folder). An absence proves the lead
 *  only once all four held when `agent shell clis` ran; the workflow arms the dir before that step
 *  through GITHUB_PATH, which this step inherits too, and nothing of ours puts the bin dir there. */
function assertFallbackArmed(dir: string, binDir: string): void {
  const entries = (process.env.PATH ?? "").split(delimiter);
  const onPath = entries.includes(dir);
  const binOff = !entries.includes(binDir);
  let writableDir = false;
  try {
    accessSync(dir, constants.W_OK);
    writableDir = statSync(dir).isDirectory();
  } catch {
    writableDir = false;
  }
  if (!onPath || !writableDir || !binOff) {
    console.error(
      `::error::before agent shell clis ${dir} must be a writable directory on PATH and ${binDir} ` +
        "must be off it, or the Grok installer links nowhere and the absence check proves nothing " +
        `(fallback on PATH: ${onPath}, writable dir: ${writableDir}, bin dir off PATH: ${binOff})`,
    );
    process.exit(1);
  }
  console.log(
    `${dir} is a writable directory on PATH and ${binDir} is off it: the Grok installer's fallback branch was armed`,
  );
}

/** The canonical file a link reaches, or null when it dangles or reaches no regular file. */
function resolveOrNull(link: string): string | null {
  try {
    const target = realpathSync(link);
    return statSync(target).isFile() ? target : null;
  } catch {
    return null;
  }
}

/** The Grok bin dir as `agent shell clis` leaves it: GROK_KEPT_NAMES as symlinks, each resolving
 *  to the one download under ~/.grok/downloads/, GROK_REMOVED_NAME gone (copilot-env takes its own
 *  CLI's name out once the installer finished), and none of GROK_LINK_NAMES anywhere in
 *  ~/.local/bin or /usr/local/bin: the installer child's PATH leads with the bin dir, so the
 *  script's links into a PATH folder never land, and copilot-env's own `agent` there survives (the
 *  smoke installs under ~/.copilot-env, so a bare `agent` in either folder could only be Grok's). */
function assertGrokLinks(binDir: string, home: string): void {
  const downloads = realpathSync(join(home, ".grok", "downloads"));
  const resolved = new Set<string>();
  for (const name of GROK_KEPT_NAMES) {
    const link = join(binDir, name);
    const target = linkTarget(link) === null ? null : resolveOrNull(link);
    if (target === null || dirname(target) !== downloads || !basename(target).startsWith("grok-")) {
      console.error(
        `::error::${link} must be a symlink resolving to the download under ${downloads}; it is ${target ?? "missing, not a link, or dangling"}`,
      );
      process.exit(1);
    }
    resolved.add(target);
  }
  if (resolved.size !== 1) {
    console.error(
      `::error::the kept Grok names resolve to different files: ${[...resolved].join(", ")}`,
    );
    process.exit(1);
  }
  console.log(
    `the Grok installer linked ${GROK_KEPT_NAMES.join(", ")} in ${binDir} to ${[...resolved][0]}`,
  );
  const removed = join(binDir, GROK_REMOVED_NAME);
  if (entryAt(removed)) {
    console.error(
      `::error::${removed} exists: agent shell clis must remove Grok's ${GROK_REMOVED_NAME} once its installer finished`,
    );
    process.exit(1);
  }
  console.log(`agent shell clis removed ${removed}: Grok's link under copilot-env's own CLI name`);
  for (const dir of [join(home, ".local", "bin"), "/usr/local/bin"]) {
    for (const name of GROK_LINK_NAMES) {
      if (entryAt(join(dir, name))) {
        console.error(
          `::error::${join(dir, name)} exists: the Grok installer linked into a PATH folder, so its PATH check did not see ${binDir}`,
        );
        process.exit(1);
      }
    }
  }
  console.log(
    `the Grok installer left nothing named ${GROK_LINK_NAMES.join(", ")} in ~/.local/bin or /usr/local/bin`,
  );
}

/** The fenced block in the rc file the Grok installer picks from SHELL. */
function assertGrokProfileBlock(host: InstallHost): void {
  const rc = grokProfile(host);
  // A zero carries its evidence: with no rc file picked, the block was not proven.
  if (rc === null) {
    console.error(
      `::error::SHELL (${process.env.SHELL ?? "unset"}) picks no rc file for the Grok installer, so its block was not proven`,
    );
    process.exit(1);
  }
  for (const marker of GROK_PROFILE_MARKERS) {
    if (!fileContains(rc, marker)) {
      console.error(`::error::the Grok installer left ${rc} without its block (${marker})`);
      process.exit(1);
    }
  }
  console.log(`the Grok installer fenced its block in ${rc}`);
}

/** The Grok installer's writes as the vendor row (VENDORS.grok) discloses them: its names in its
 *  bin dir (links on POSIX, copies on Windows) less the one `agent shell clis` removes again, the
 *  fenced block in the rc file SHELL picks, the user Path on Windows. */
async function verifyGrokInstallerWrites(): Promise<void> {
  const host = currentHost();
  const binDir = VENDORS.grok.binDir(host);
  if (!isWindows) {
    assertFallbackArmed(join(host.home, ".local", "bin"), binDir);
    assertGrokLinks(binDir, host.home);
    assertGrokProfileBlock(host);
    return;
  }
  for (const name of GROK_KEPT_NAMES) {
    const exe = join(binDir, `${name}.exe`);
    if (!existsSync(exe)) {
      console.error(`::error::the Grok installer left no ${exe}`);
      process.exit(1);
    }
  }
  const removedExe = join(binDir, `${GROK_REMOVED_NAME}.exe`);
  if (entryAt(removedExe)) {
    console.error(
      `::error::${removedExe} exists: agent shell clis must remove Grok's ${GROK_REMOVED_NAME}.exe once its installer finished`,
    );
    process.exit(1);
  }
  // The kept names are copies of the download, not merely files: the same bytes as it.
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  const download = join(host.home, ".grok", "downloads", `grok-windows-${arch}.exe`);
  const expected = await fileSha256(download);
  for (const name of GROK_KEPT_NAMES) {
    const exe = join(binDir, `${name}.exe`);
    if ((await fileSha256(exe)) !== expected) {
      console.error(`::error::${exe} is not a copy of the download ${download}`);
      process.exit(1);
    }
  }
  console.log(
    `the Grok installer copied ${GROK_KEPT_NAMES.join(", ")} into ${binDir}, each the bytes of ${download}; agent shell clis removed ${removedExe}`,
  );
  assertUserPathAdded(binDir, "the Grok installer");
}

/** The OpenCode CLI's census entry, for the installed binary path the smoke proves. */
function opencodeCli(): AgentCli {
  const cli = AGENT_CLIS.find((candidate) => candidate.command === "opencode");
  if (cli === undefined) throw new Error("AGENT_CLIS names no opencode");
  return cli;
}

/** The OpenCode bin dir as `agent shell clis` leaves it, as the vendor row (VENDORS.opencode)
 *  discloses it: the binary a regular file at installedBinaryPath, the shim beside it holding the
 *  script's bytes (copilot-env's steps write the same on Windows) and mode 755 as the script
 *  chmods it, and nothing else there. */
function assertOpencodeBinDir(host: InstallHost, binDir: string): void {
  const binary = installedBinaryPath(opencodeCli(), host);
  if (!lstatSync(binary).isFile()) {
    console.error(
      `::error::${binary} must be a regular file: the OpenCode install moves the tarball's binary there`,
    );
    process.exit(1);
  }
  const shim = join(binDir, isWindows ? "opencode2.cmd" : "opencode2");
  const expected = isWindows ? OPENCODE_SHIM_CMD : OPENCODE_SHIM_SH;
  const content = readFileSync(shim, "utf8");
  if (content !== expected) {
    console.error(
      `::error::${shim} holds ${JSON.stringify(content)}, not the shim the row discloses: ${JSON.stringify(expected)}`,
    );
    process.exit(1);
  }
  if (!isWindows && (lstatSync(shim).mode & 0o777) !== 0o755) {
    console.error(`::error::${shim} is not mode 755, as the OpenCode installer chmods its shim`);
    process.exit(1);
  }
  const names = readdirSync(binDir).sort();
  const disclosed = [basename(binary), basename(shim)].sort();
  if (!isDeepStrictEqual(names, disclosed)) {
    console.error(
      `::error::${binDir} holds ${names.join(", ")}: the OpenCode row discloses ${disclosed.join(" and ")} alone`,
    );
    process.exit(1);
  }
  console.log(
    `the OpenCode install left ${disclosed.join(" and ")} in ${binDir}, the shim byte for byte`,
  );
}

/** The log the OpenCode binary writes at its first run, which `agent shell clis` makes with its
 *  --version proof: read before any command of this smoke runs opencode itself, so the smoke's own
 *  probe cannot make it; assertOpencodeControls proved it absent before setup. */
function assertOpencodeFirstRunLog(home: string): void {
  const log = opencodeLog(home);
  const stats = lstatSync(log, { throwIfNoEntry: false });
  if (stats === undefined || !stats.isFile()) {
    console.error(
      `::error::${log} is missing: the row says the binary writes it when agent shell clis runs it for --version`,
    );
    process.exit(1);
  }
  console.log(`the OpenCode binary wrote ${log} at agent shell clis's --version proof`);
}

/** The rc row of OpenCode's plan, as the workflow recorded `agent shell clis --dry-run` before the
 *  install (CLIS_PLAN): the file the plan said the installer would edit or make, and which line. */
function opencodePlannedProfile(): { path: string; line: string } {
  const planFile = process.env.CLIS_PLAN;
  if (planFile === undefined || !existsSync(planFile)) {
    console.error("::error::CLIS_PLAN must name the plan recorded before agent shell clis");
    process.exit(1);
  }
  const row =
    /^\s*(?:created|rewritten) -> (.+?) \((a PATH|a fish_add_path|made when the shell)[^\n]*by the OpenCode CLI installer\)\s*$/m.exec(
      readFileSync(planFile, "utf8"),
    );
  // A zero carries its evidence: with no rc row planned, the line was not proven.
  if (row === null || row[1] === undefined) {
    console.error(
      `::error::the plan in ${planFile} names no rc file for the OpenCode installer (SHELL ${process.env.SHELL ?? "unset"}), so its PATH line was not proven`,
    );
    process.exit(1);
  }
  const dir = `${process.env.HOME}/.opencode/bin`;
  const fish =
    row[2] === "a fish_add_path" ||
    readFileSync(planFile, "utf8").includes("fish_add_path line appended");
  return { path: row[1], line: fish ? `fish_add_path ${dir}` : `export PATH=${dir}:$PATH` };
}

/** The PATH line under its `# opencode` comment in the rc file the pre-install plan disclosed:
 *  the script's own spelling of its bin dir, `$HOME/.opencode/bin`. */
function assertOpencodeProfileLine(): void {
  const rc = opencodePlannedProfile();
  const lines = readFileSync(rc.path, "utf8").split("\n");
  const at = lines.indexOf(rc.line);
  if (at === -1 || lines[at - 1] !== "# opencode") {
    console.error(
      `::error::the OpenCode installer left ${rc.path} without its PATH line under its comment (${rc.line})`,
    );
    process.exit(1);
  }
  console.log(
    `the OpenCode installer appended its PATH line to ${rc.path}, the file its plan named`,
  );
}

/** The GITHUB_PATH append (the script's under Actions, copilot-env's Windows steps' the same): the
 *  step after `agent shell clis` carries the bin dir on its PATH, which the User Path edit alone
 *  never gives a later step; assertOpencodeControls proved it off PATH before setup. */
function assertOpencodeOnStepPath(binDir: string): void {
  if (!(process.env.PATH ?? "").split(delimiter).includes(binDir)) {
    console.error(
      `::error::this step's PATH lacks ${binDir}: the OpenCode install did not append it to GITHUB_PATH`,
    );
    process.exit(1);
  }
  console.log(
    `the OpenCode install appended ${binDir} to GITHUB_PATH: this step's PATH carries it`,
  );
}

/** The OpenCode CLI as `agent shell clis` leaves it, as the vendor row (VENDORS.opencode) discloses
 *  it: its bin dir (assertOpencodeBinDir), no `opencode` in a PATH folder the row never names, the
 *  rc line on POSIX, the user Path on Windows, and the GITHUB_PATH append on both; the first-run
 *  log is read earlier (assertOpencodeFirstRunLog), before the smoke's own probes run opencode. */
function verifyOpencodeInstallerWrites(): void {
  const host = currentHost();
  const binDir = VENDORS.opencode.binDir(host);
  assertOpencodeBinDir(host, binDir);
  if (isWindows) {
    assertUserPathAdded(binDir, "copilot-env's OpenCode steps");
  } else {
    for (const dir of [join(host.home, ".local", "bin"), "/usr/local/bin"]) {
      if (entryAt(join(dir, "opencode"))) {
        console.error(
          `::error::${join(dir, "opencode")} exists: the OpenCode installer wrote where its row names nothing`,
        );
        process.exit(1);
      }
    }
    assertOpencodeProfileLine();
  }
  assertOpencodeOnStepPath(binDir);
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
  // A fresh install manages every agent, so every harness's launchers are expected.
  const expected = launcherFunctionLines(isWindows, harnesses());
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

async function verifyOutcome(): Promise<void> {
  const launcher = verifyInstalledLauncher();
  verifyInstallManifest();
  verifyCompiledHealth(launcher);
  verifyDaemonSpawn(launcher);
  // Before verifyOptionalClis runs each CLI's --version itself.
  if (envBool("EXPECT_CLIS")) assertOpencodeFirstRunLog(currentHost().home);
  verifyOptionalClis();
  if (envBool("EXPECT_CLIS")) {
    verifyAgyInstallerWrites();
    await verifyGrokInstallerWrites();
    verifyOpencodeInstallerWrites();
  }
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
      await verifyOutcome();
      break;
    default:
      console.error("usage: installer-smoke.ts run-install|assert-no-optional-clis|verify-outcome");
      process.exit(2);
  }
}
