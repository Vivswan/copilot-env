// The agent CLIs copilot-env installs (`agent shell clis`), probes (`agent health`), and spawns:
// the look for an agent CLI, and the host facts the vendors' installers read.
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { win32 } from "node:path";
import { consola } from "consola";
import { errMessage } from "../../lib/errors/error.ts";
import { isEnoentOrNotdir } from "../../lib/fs/errno.ts";
import * as fs from "../../lib/fs/facade.ts";
import {
  type CommandLook,
  childEnv,
  currentPath,
  findCommand,
  LOOK_KILL_SIGNAL,
} from "../../lib/os/command.ts";
import { userHomeDir } from "../../lib/os/home.ts";
import { configuredNpmRegistry } from "../../lib/os/npm_config.ts";
import {
  POWERSHELL_COMMAND_TIMEOUT_MS,
  scratchPowershellProfile,
  withPowershellChildEnv,
} from "../../lib/os/powershell.ts";
import { type HostEntry, type InstallHost, type Interpreter, pathOf, VENDORS } from "./vendors.ts";

export const AGENT_CLIS = [
  { command: "claude", name: "Claude Code CLI" },
  { command: "copilot", name: "GitHub Copilot CLI" },
  { command: "codex", name: "Codex CLI" },
  { command: "agy", name: "Antigravity CLI" },
  { command: "grok", name: "Grok CLI" },
  { command: "opencode", name: "OpenCode CLI" },
] as const;

export type AgentCli = (typeof AGENT_CLIS)[number];
export type CliCommand = AgentCli["command"];

/** A `--version` can cold-start a CLI, so seconds; a minute would be a hang. */
const CLI_VERSION_TIMEOUT_MS = 15_000;

/** One sysctl, ldd, cpuinfo, or shell SHELL read answers at once; the bound is for a hung call, never a wait. */
const HOST_PROBE_TIMEOUT_MS = 5_000;

/** What each interpreter fills an unset SHELL with, asked once per process (hostLoginShell): the answer cannot change under a running plan. */
const LOGIN_SHELLS = new Map<Interpreter, string | null>();

/** The CLIs also looked for at their install dir, which their installers put on PATH through one shell's rc file alone (resolveAgentCli says why). */
const OFF_PATH_CLIS: ReadonlySet<CliCommand> = new Set<CliCommand>(["grok", "opencode"]);

export type VersionProof = { kind: "version"; line: string } | { kind: "failed"; detail: string };

/** `command-script` is a `.cmd` or `.bat` on PATH (npm's shim, or any other), which no spawn of
 *  ours can run; `note` says how to clear it. */
export type AgentCliLook =
  | { kind: "found"; path: string }
  | { kind: "absent" }
  | { kind: "command-script"; path: string; note: string };

/** findCommand's shape: the raw look resolveAgentCli takes over PATH, then over an off-PATH CLI's
 *  install dir; a test injects one. */
export type CommandFind = (command: string, path: string) => CommandLook;

/** The line that removes a vendor's npm copy, or null for a vendor that ships no npm package. */
export function npmUninstallLine(command: CliCommand): string | null {
  const { npmPackage } = VENDORS[command];
  return npmPackage === null ? null : `npm uninstall -g ${npmPackage}`;
}

/** The classification over a raw PATH look (the install fixtures inject one). Pure. */
export function classifyAgentCli(command: CliCommand, look: CommandLook): AgentCliLook {
  if (look.kind === "absent") return look;
  // A .cmd or .bat command script (npm's shim, or any other) needs cmd.exe, which no launch or look
  // of ours routes through (a direct spawn is EINVAL).
  if (!/\.(?:cmd|bat)$/i.test(look.path)) return { kind: "found", path: look.path };
  const uninstall = npmUninstallLine(command);
  const note =
    uninstall === null
      ? `${look.path} is a command script of ${command} this build cannot run; remove it, then agent shell clis`
      : `${look.path} is an npm-installed copy of ${command} this build cannot run; ${uninstall}, then agent shell clis`;
  return { kind: "command-script", path: look.path, note };
}

export function installedBinaryPath(cli: AgentCli, host: InstallHost): string {
  const name = host.platform === "win32" ? `${cli.command}.exe` : cli.command;
  return pathOf(host).join(VENDORS[cli.command].binDir(host), name);
}

/** What lstat finds at `path` (HostEntry): only lstat's own ENOENT or ENOTDIR reads as absent, a
 *  refused look as `unreadable`, so a reader that must not touch another tool's file errs toward
 *  present. */
function hostEntry(path: string): HostEntry {
  let stats: fs.EntryStats;
  try {
    stats = fs.lstat(path);
  } catch (e) {
    return isEnoentOrNotdir(e) ? { kind: "absent" } : { kind: "unreadable" };
  }
  if (!stats.isSymbolicLink()) return { kind: "other" };
  try {
    return { kind: "symlink", target: fs.readlink(path) };
  } catch {
    return { kind: "unreadable" };
  }
}

/** The output of `sysctl -n <key>` (on PATH, else /usr/sbin/sysctl), trimmed, or null when it
 *  fails: the macOS probes the Grok and OpenCode installers make. */
function sysctlRead(key: string): string | null {
  const sysctl = findCommand("sysctl").kind === "found" ? "sysctl" : "/usr/sbin/sysctl";
  const probe = spawnSync(sysctl, ["-n", key], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: HOST_PROBE_TIMEOUT_MS,
    killSignal: LOOK_KILL_SIGNAL,
  });
  return probe.status === 0 ? (probe.stdout?.trim() ?? null) : null;
}

/** The build the Grok installer selects: an x86_64 macOS process may be a Rosetta shell on Apple
 *  Silicon, which its install.sh detects through `sysctl -n hw.optional.arm64`; the same probe
 *  here, so the download checked is the one it makes. */
function hostArch(): NodeJS.Architecture {
  if (process.platform !== "darwin" || process.arch !== "x64") return process.arch;
  return sysctlRead("hw.optional.arm64") === "1" ? "arm64" : process.arch;
}

/** Whether the CPU has AVX2, asked as the OpenCode installer asks on Linux and macOS (install
 *  lines 136-149): the word in /proc/cpuinfo, `sysctl -n hw.optional.avx2_0`. A probe that fails
 *  reads as no AVX2, as the script's does. Not asked on Windows, where copilot-env's own steps
 *  download the plain build. */
function hostAvx2(): boolean {
  switch (process.platform) {
    case "linux":
      return /\bavx2\b/i.test(fs.readTextOrNull("/proc/cpuinfo") ?? "");
    case "darwin":
      return sysctlRead("hw.optional.avx2_0") === "1";
    default:
      return true;
  }
}

/** Whether the libc is musl, as the OpenCode installer tells (install lines 122-133): an Alpine
 *  release file, or the `ldd` on PATH saying so on either stream of `--version`. */
function hostMusl(): boolean {
  if (process.platform !== "linux") return false;
  if (fs.exists("/etc/alpine-release")) return true;
  const ldd = findCommand("ldd");
  if (ldd.kind === "absent") return false;
  const version = spawnSync(ldd.path, ["--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: HOST_PROBE_TIMEOUT_MS,
    killSignal: LOOK_KILL_SIGNAL,
  });
  return /musl/i.test(`${version.stdout ?? ""}${version.stderr ?? ""}`);
}

/** The shell `interpreter` fills an unset SHELL with, asked of the interpreter a vendor's line pipes
 *  its installer into (bash: the account's login shell, else its own /bin/sh; dash: nothing), with
 *  SHELL taken out of its environment; null on Windows, with no such interpreter, or when it fills
 *  nothing. Asked once per interpreter per process, only when a plan needs it (InstallHost.shell). */
function hostLoginShell(interpreter: Interpreter): string | null {
  if (process.platform === "win32") return null;
  const cached = LOGIN_SHELLS.get(interpreter);
  if (cached !== undefined) return cached;

  const probe = spawnSync(interpreter, ["-c", 'printf %s "$SHELL"'], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: HOST_PROBE_TIMEOUT_MS,
    killSignal: LOOK_KILL_SIGNAL,
    env: childEnv({ omit: (key) => key === "SHELL" }),
  });
  const shell = probe.status === 0 && probe.stdout ? probe.stdout : null;
  LOGIN_SHELLS.set(interpreter, shell);
  return shell;
}

export function currentHost(): InstallHost {
  const home = userHomeDir();
  // SHELL leaves the planners' env view on POSIX (the host's `shell` owns it); Windows keeps
  // process.env itself, whose lookup is case-insensitive, as the vendors' knobs need.
  const { SHELL, ...posixEnv } = process.env;
  const env = process.platform === "win32" ? process.env : posixEnv;
  return {
    platform: process.platform,
    arch: hostArch(),
    home,
    localAppData: process.env.LOCALAPPDATA ?? win32.join(home, "AppData", "Local"),
    env,
    shell: (interpreter) => SHELL ?? hostLoginShell(interpreter),
    root: process.platform !== "win32" && process.getuid?.() === 0,
    exists: fs.exists,
    entry: hostEntry,
    realpath: fs.realpath,
    isFile: fs.isFile,
    readText: fs.readTextOrNull,
    avx2: hostAvx2,
    musl: hostMusl,
    tmpdir: tmpdir(),
    npmConfiguredRegistry: () => configuredNpmRegistry(home),
  };
}

/** The look for an agent CLI: PATH (`searchPath`), then for the CLIs of OFF_PATH_CLIS the same look
 *  over their installer's bin dir, for a shell whose PATH lacks it. Those installers put their bin
 *  dir (~/.grok/bin, ~/.opencode/bin) on PATH through the rc file $SHELL names, so a shell $SHELL
 *  does not name (zsh under a bash $SHELL) can have the binary and not the entry. The path found
 *  is the one spawned. Every presence read of an agent CLI outside the installer's own PATH check
 *  is this look, over `find` (the raw look, findCommand; a test injects one). */
export function resolveAgentCli(
  command: CliCommand,
  opts: { searchPath?: string; find?: CommandFind } = {},
): AgentCliLook {
  const { searchPath = currentPath(), find = findCommand } = opts;
  let look = find(command, searchPath);
  if (look.kind === "absent" && OFF_PATH_CLIS.has(command)) {
    look = find(command, VENDORS[command].binDir(currentHost()));
  }
  return classifyAgentCli(command, look);
}

/** Exported for the installer smoke, which judges the same way. `extra` rides on the child's
 *  environment (a harness whose CLI writes under its roots on any start moves them to a scratch dir). */
export function cliVersion(
  path: string,
  searchPath: string,
  extra: Record<string, string> = {},
): VersionProof {
  const result = spawnSync(path, ["--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: CLI_VERSION_TIMEOUT_MS,
    killSignal: LOOK_KILL_SIGNAL,
    env: childEnv({ path: searchPath, extra }),
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    return {
      kind: "failed",
      detail: `spawn failed${code ? ` (${code})` : ""}: ${errMessage(result.error)}`,
    };
  }
  const lines = (text: string | null | undefined): string[] =>
    (text ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
  const stderrTail = lines(result.stderr).at(-1);
  const said = stderrTail === undefined ? "" : `; stderr: ${stderrTail}`;
  if (result.status !== 0) {
    const exit =
      result.status === null ? `killed by ${result.signal ?? "a signal"}` : `exit ${result.status}`;
    return { kind: "failed", detail: `${exit}${said}` };
  }
  const first = lines(result.stdout)[0] ?? stderrTail;
  return first === undefined
    ? { kind: "failed", detail: "exit 0 with no output" }
    : { kind: "version", line: first };
}

/** The PATH a Windows installer may just have changed in the registry, re-read so the proof
 *  walks it. */
function refreshWindowsPath(): string | null {
  if (process.platform !== "win32") return null;
  const profile = scratchPowershellProfile();
  try {
    const result = withPowershellChildEnv("powershell", (env) =>
      spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          "$machine=[Environment]::GetEnvironmentVariable('Path','Machine');" +
            "$user=[Environment]::GetEnvironmentVariable('Path','User');" +
            "($machine,$user,$env:Path) -join ';'",
        ],
        {
          encoding: "utf8",
          env: { ...env, ...profile.env },
          timeout: POWERSHELL_COMMAND_TIMEOUT_MS,
          killSignal: LOOK_KILL_SIGNAL,
        },
      ),
    );
    if (result.status !== 0 || !result.stdout.trim()) {
      consola.warn("Could not re-read the PATH after the install; checking this process's own.");
      return null;
    }
    return result.stdout.trim();
  } finally {
    profile.dispose();
  }
}

export function hostSearchPath(): string {
  return refreshWindowsPath() ?? currentPath();
}
