import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { consola } from "consola";
import { runShell } from "../../../src/commands/maintain/shell.ts";
import {
  AGENT_CLIS,
  type AgentCli,
  classifyAgentCli,
  currentHost,
  installedBinaryPath,
} from "../../../src/harness/cli/clis.ts";
import {
  type CliInstallDeps,
  type CliSetup,
  defaultCliInstallDeps,
  type InstallerCommand,
  type InstallerResult,
  judgeInstallerExit,
  judgePin,
  planCliInstall,
  registryEvidence,
  resolvePin,
  spelledPin,
  WINGET_UPDATE_NOT_APPLICABLE,
} from "../../../src/harness/cli/install.ts";
import {
  GROK_LINK_NAMES,
  type HostEntry,
  type InstallerNpmRegistry,
  type InstallHost,
  type Interpreter,
  VENDORS,
  type VendorWrite,
} from "../../../src/harness/cli/vendors.ts";
import { type CommandLook, findCommand } from "../../../src/lib/os/command.ts";
import { CI_RC_DIR_ENV, MARKER } from "../../../src/shell/integration.ts";
import { CopilotEnvConfig } from "../../../src/store/env_config.ts";
import { linesNaming } from "../../helpers/dry_run.ts";
import { envSnapshot, isolateProxyHome } from "../../helpers/env.ts";
import { captureChannels } from "../../helpers/output.ts";
import { expect, removeDir, tempDir, test } from "../../helpers/testing.ts";

/** The CLIs in census order, each a fixture's subject. */
const [CLAUDE, COPILOT, CODEX, AGY, GROK, OPENCODE] = AGENT_CLIS;

/** `shell clis` with no knob: every vendor's latest, the system package manager allowed. */
const INSTALL: CliSetup = { mode: "install", cooldown: null, noSudo: false };

/** `shell clis --cooldown 7`. */
const AGED: CliSetup = { mode: "install", cooldown: 7, noSudo: false };

/** `shell clis --no-prereqs`. */
const VERIFY: CliSetup = { mode: "verify-only" };

// The rc writes ride the suite's rc-dir/Documents seams, so this runs for real on every OS.
test("runShell reports the launchers key on a plain wire and never writes it", async () => {
  const restore = envSnapshot();
  let dir = isolateProxyHome("copilot-setup-");
  const lines: string[] = [];
  const orig = consola.info;
  consola.info = ((msg: string) => {
    lines.push(String(msg));
  }) as typeof consola.info;
  try {
    await runShell({});
    expect(lines.at(-1)).toContain("Launchers: disabled (the shell.launchers config key)");
    expect(new CopilotEnvConfig().read().global["shell.launchers"]).toBeUndefined();
    new CopilotEnvConfig().set({ "shell.launchers": true });
    await runShell({});
    expect(lines.at(-1)).toContain("Launchers: enabled (the shell.launchers config key)");
    await runShell({ remove: true }); // the unwire is the rc block's; the key is the user's
    expect(new CopilotEnvConfig().launchersEnabled()).toBe(true);
  } finally {
    consola.info = orig;
    restore();
    dir = removeDir(dir);
  }
});

// --- the installer commands ------------------------------------------------------

const CLAUDE_SH = "https://claude.ai/install.sh";
const CLAUDE_PS1 = "https://claude.ai/install.ps1";
const COPILOT_SH = "https://gh.io/copilot-install";
const CODEX_SH = "https://chatgpt.com/codex/install.sh";
const CODEX_PS1 = "https://chatgpt.com/codex/install.ps1";
const AGY_SH = "https://antigravity.google/cli/install.sh";
const AGY_PS1 = "https://antigravity.google/cli/install.ps1";
const GROK_SH = "https://x.ai/cli/install.sh";
const GROK_PS1 = "https://x.ai/cli/install.ps1";
const OPENCODE_SH = "https://opencode.ai/v2/install";
const POWERSHELL_ARGS = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command"];
const COPILOT_PACKAGE_DIR =
  "C:\\Users\\user\\AppData\\Local\\Microsoft\\WinGet\\Packages\\GitHub.Copilot_Microsoft.Winget.Source_8wekyb3d8bbwe";

const WINGET_ARGS = [
  "install",
  "--id",
  "GitHub.Copilot",
  "--exact",
  // The scope and the package directory are pinned, so winget's own settings move nothing the ledger names.
  "--scope",
  "user",
  "--location",
  COPILOT_PACKAGE_DIR,
  "--accept-package-agreements",
  "--accept-source-agreements",
];

/** Hand-written hosts for the pure planner and path tests: a user on each platform with a bash
 *  login shell, no vendor knobs set, no profile file present, no npm on PATH. A SHELL given in
 *  `env` is what the host's `shell` answers for every interpreter, as currentHost splits the real
 *  environment. */
function host(platform: NodeJS.Platform, over: Partial<InstallHost> = {}): InstallHost {
  const windows = platform === "win32";
  const { SHELL, ...env } = over.env ?? {};
  // bash fills an unset SHELL with the login shell; the fixture's sh is dash, which fills nothing.
  const shell = (interpreter: Interpreter): string | null =>
    SHELL ?? (windows || interpreter === "sh" ? null : "/bin/bash");
  return {
    platform,
    arch: "x64",
    home: windows ? "C:\\Users\\user" : "/home/user",
    localAppData: windows ? "C:\\Users\\user\\AppData\\Local" : "/home/user/.local",
    root: false,
    exists: () => false,
    entry: () => ({ kind: "absent" }),
    realpath: (path) => path,
    isFile: () => false,
    readText: () => null,
    avx2: () => true,
    musl: () => false,
    tmpdir: windows ? "C:\\Users\\user\\AppData\\Local\\Temp" : "/tmp",
    npmConfiguredRegistry: () => null,
    ...over,
    env,
    shell: over.shell ?? shell,
  };
}

/** What a POSIX `shell clis` run spawns with nothing pinned: each vendor's latest installer line. */
const LATEST_POSIX_LINES = [
  `curl -fsSL ${CLAUDE_SH} | bash`,
  `curl -fsSL ${COPILOT_SH} | bash`,
  `curl -fsSL ${CODEX_SH} | CODEX_NON_INTERACTIVE=1 sh`,
  `curl -fsSL ${AGY_SH} | bash`,
  `curl -fsSL ${GROK_SH} | bash`,
  `curl -fsSL ${OPENCODE_SH} | bash`,
];

/** The latest lines less grok's: what a run that refuses grok spawns. */
const LATEST_WITHOUT_GROK = LATEST_POSIX_LINES.filter((line) => !line.includes(GROK_SH));

/** Each vendor's documented POSIX installer line, latest and pinned; agy's takes no pin, grok's a positional version. */
const POSIX_INSTALLER_ROWS: Array<[AgentCli, string | null, string]> = [
  [CLAUDE, null, `curl -fsSL ${CLAUDE_SH} | bash`],
  [CLAUDE, "stable", `curl -fsSL ${CLAUDE_SH} | bash -s stable`],
  [COPILOT, null, `curl -fsSL ${COPILOT_SH} | bash`],
  [COPILOT, "v1.0.95", `curl -fsSL ${COPILOT_SH} | VERSION=v1.0.95 bash`],
  [CODEX, null, `curl -fsSL ${CODEX_SH} | CODEX_NON_INTERACTIVE=1 sh`],
  [CODEX, "0.163.0", `curl -fsSL ${CODEX_SH} | CODEX_NON_INTERACTIVE=1 sh -s -- --release 0.163.0`],
  [AGY, null, `curl -fsSL ${AGY_SH} | bash`],
  [GROK, null, `curl -fsSL ${GROK_SH} | bash`],
  [GROK, "2.3.9", `curl -fsSL ${GROK_SH} | bash -s 2.3.9`],
];

/** Each vendor's documented Windows installer, latest and pinned: the scripts, and winget for Copilot. */
const WINDOWS_INSTALLER_ROWS: Array<
  [AgentCli, string | null, Pick<InstallerCommand, "kind" | "file" | "args" | "line">]
> = [
  [
    CLAUDE,
    null,
    {
      kind: "powershell",
      file: "powershell",
      args: [...POWERSHELL_ARGS, `irm ${CLAUDE_PS1} | iex`],
      line: `irm ${CLAUDE_PS1} | iex`,
    },
  ],
  [
    CLAUDE,
    "stable",
    {
      kind: "powershell",
      file: "powershell",
      args: [...POWERSHELL_ARGS, `& ([scriptblock]::Create((irm ${CLAUDE_PS1}))) stable`],
      line: `& ([scriptblock]::Create((irm ${CLAUDE_PS1}))) stable`,
    },
  ],
  [
    CODEX,
    null,
    {
      kind: "powershell",
      file: "powershell",
      args: [...POWERSHELL_ARGS, `$env:CODEX_NON_INTERACTIVE = '1'; irm ${CODEX_PS1} | iex`],
      line: `$env:CODEX_NON_INTERACTIVE = '1'; irm ${CODEX_PS1} | iex`,
    },
  ],
  [
    CODEX,
    "0.163.0",
    {
      kind: "powershell",
      file: "powershell",
      args: [
        ...POWERSHELL_ARGS,
        `$env:CODEX_NON_INTERACTIVE = '1'; & ([scriptblock]::Create((irm ${CODEX_PS1}))) -Release 0.163.0`,
      ],
      line: `$env:CODEX_NON_INTERACTIVE = '1'; & ([scriptblock]::Create((irm ${CODEX_PS1}))) -Release 0.163.0`,
    },
  ],
  [
    COPILOT,
    null,
    {
      kind: "winget",
      file: "winget",
      args: WINGET_ARGS,
      line: `winget ${WINGET_ARGS.join(" ")}`,
    },
  ],
  [
    COPILOT,
    "v1.0.95",
    {
      kind: "winget",
      file: "winget",
      args: [...WINGET_ARGS, "--version", "v1.0.95"],
      line: `winget ${WINGET_ARGS.join(" ")} --version v1.0.95`,
    },
  ],
  [
    AGY,
    null,
    {
      kind: "powershell",
      file: "powershell",
      args: [...POWERSHELL_ARGS, `irm ${AGY_PS1} | iex`],
      line: `irm ${AGY_PS1} | iex`,
    },
  ],
  [
    GROK,
    null,
    {
      kind: "powershell",
      file: "powershell",
      args: [...POWERSHELL_ARGS, `irm ${GROK_PS1} | iex`],
      line: `irm ${GROK_PS1} | iex`,
    },
  ],
  [
    GROK,
    "2.3.9",
    {
      kind: "powershell",
      file: "powershell",
      args: [...POWERSHELL_ARGS, `$env:GROK_VERSION = '2.3.9'; irm ${GROK_PS1} | iex`],
      line: `$env:GROK_VERSION = '2.3.9'; irm ${GROK_PS1} | iex`,
    },
  ],
];

// The vendors' documented installers, read 2026-10-17: https://code.claude.com/docs/en/setup
// (stable / latest / a version as the script's argument), https://github.com/github/copilot-cli
// (install.sh takes VERSION; Windows is winget GitHub.Copilot), and https://github.com/openai/codex
// (install.sh --release, install.ps1 -Release, CODEX_NON_INTERACTIVE skips its prompts); the Grok
// scripts at https://x.ai/cli/install.sh and install.ps1 (read 2026-12-09) take a positional
// version, the PowerShell one $env:GROK_VERSION too. CI runs only the unpinned lines live (the
// installer smoke legs), so the pinned spellings and the --no-sudo refusal are pinned here per
// platform. The POSIX line runs under `bash -o pipefail`: a curl that fails must not leave the
// pipeline at `sh`'s exit 0.
test("planCliInstall spells each vendor's documented installer per platform under bash -o pipefail, splices the pin --cooldown resolved, and refuses winget under --no-sudo", () => {
  for (const platform of ["linux", "darwin"] as const) {
    for (const [cli, pin, line] of POSIX_INSTALLER_ROWS) {
      // --no-sudo changes nothing here: every POSIX installer is user-local.
      for (const noSudo of [false, true]) {
        expect(
          planCliInstall(cli, pin, host(platform), noSudo),
          `${platform} ${cli.command} ${pin}`,
        ).toEqual({
          kind: "run",
          command: {
            cli: cli.command,
            kind: "posix",
            file: "bash",
            args: ["-o", "pipefail", "-c", line],
            line,
            leadPath: cli === GROK ? ["/home/user/.grok/bin"] : [],
            env: { HOME: "/home/user" },
            registry: null,
            writes: expect.any(Array),
          },
        });
      }
    }
  }
  for (const [cli, pin, command] of WINDOWS_INSTALLER_ROWS) {
    expect(planCliInstall(cli, pin, host("win32"), false), `win32 ${cli.command} ${pin}`).toEqual({
      kind: "run",
      command: {
        cli: cli.command,
        ...command,
        leadPath: [],
        env: { USERPROFILE: "C:\\Users\\user" },
        registry: null,
        writes: expect.any(Array),
      },
    });
  }
  // The argv stays literal; the narrated line quotes, for PowerShell, a path a shell would split
  // at its space.
  const spaced = planCliInstall(
    COPILOT,
    null,
    host("win32", { localAppData: "C:\\Users\\example user\\AppData\\Local" }),
    false,
  );
  const spacedDir =
    "C:\\Users\\example user\\AppData\\Local\\Microsoft\\WinGet\\Packages\\GitHub.Copilot_Microsoft.Winget.Source_8wekyb3d8bbwe";
  expect(spaced.kind === "run" ? spaced.command.args : null).toContain(spacedDir);
  expect(spaced.kind === "run" ? spaced.command.line : null).toContain(`--location '${spacedDir}'`);

  // The vendor PowerShell installers are user-local, so --no-sudo keeps them.
  expect(planCliInstall(CLAUDE, null, host("win32"), true).kind).toBe("run");
  expect(planCliInstall(CODEX, null, host("win32"), true).kind).toBe("run");

  const refused = planCliInstall(COPILOT, null, host("win32"), true);
  expect(refused.kind).toBe("refused");
  if (refused.kind === "refused") {
    const text = refused.message.render(null);
    expect(text).toContain("--no-sudo rules out winget, its only installer on Windows");
    expect(text).toContain("https://github.com/github/copilot-cli/releases");
  }
});

/** Where each vendor's script installs the binary, per platform and per knob. */
const BINARY_PATH_ROWS: Array<[string, AgentCli, InstallHost, string]> = [
  ["claude linux", CLAUDE, host("linux"), "/home/user/.local/bin/claude"],
  ["copilot darwin", COPILOT, host("darwin"), "/home/user/.local/bin/copilot"],
  ["codex linux", CODEX, host("linux"), "/home/user/.local/bin/codex"],
  [
    "codex honors CODEX_INSTALL_DIR",
    CODEX,
    host("linux", { env: { CODEX_INSTALL_DIR: "/opt/codex-bin" } }),
    "/opt/codex-bin/codex",
  ],
  [
    "copilot honors PREFIX",
    COPILOT,
    host("linux", { env: { PREFIX: "/home/user/custom" } }),
    "/home/user/custom/bin/copilot",
  ],
  // `${VAR:-default}` in the POSIX scripts: only an EMPTY knob is unset, a blank one is a
  // directory named by a space; the PowerShell installer's IsNullOrWhiteSpace takes a blank as
  // unset too.
  [
    "an empty knob is unset",
    CODEX,
    host("linux", { env: { CODEX_INSTALL_DIR: "" } }),
    "/home/user/.local/bin/codex",
  ],
  [
    "a blank knob names a directory on POSIX",
    CODEX,
    host("linux", { env: { CODEX_INSTALL_DIR: " " } }),
    " /codex",
  ],
  [
    "a blank knob is unset on Windows",
    CODEX,
    host("win32", { env: { CODEX_INSTALL_DIR: " " } }),
    "C:\\Users\\user\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe",
  ],
  [
    "an empty PREFIX is unset",
    COPILOT,
    host("linux", { env: { PREFIX: "" } }),
    "/home/user/.local/bin/copilot",
  ],
  [
    "copilot as root defaults to /usr/local",
    COPILOT,
    host("linux", { root: true }),
    "/usr/local/bin/copilot",
  ],
  ["claude win32", CLAUDE, host("win32"), "C:\\Users\\user\\.local\\bin\\claude.exe"],
  [
    "codex win32",
    CODEX,
    host("win32"),
    "C:\\Users\\user\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe",
  ],
  [
    "codex win32 honors CODEX_INSTALL_DIR",
    CODEX,
    host("win32", { env: { CODEX_INSTALL_DIR: "D:\\tools\\codex" } }),
    "D:\\tools\\codex\\codex.exe",
  ],
  [
    "copilot win32 is winget's package directory",
    COPILOT,
    host("win32"),
    `${COPILOT_PACKAGE_DIR}\\copilot.exe`,
  ],
  ["grok linux", GROK, host("linux"), "/home/user/.grok/bin/grok"],
  [
    "grok honors GROK_BIN_DIR",
    GROK,
    host("linux", { env: { GROK_BIN_DIR: "/opt/grok-bin" } }),
    "/opt/grok-bin/grok",
  ],
  ["grok win32", GROK, host("win32"), "C:\\Users\\user\\.grok\\bin\\grok.exe"],
];

// The install paths the vendors' scripts resolve (the same sources as above, read in their
// install.sh / install.ps1): where an install is proven when this process's PATH predates the
// installer's PATH edit, and what the disclosure names.
test(
  "installedBinaryPath follows each vendor's script: ~/.local/bin by default, CODEX_INSTALL_DIR " +
    "and PREFIX when set, /usr/local for a root Copilot install, the Windows dirs, winget's package " +
    "directory for the Copilot CLI, and ~/.grok/bin (GROK_BIN_DIR) for the Grok CLI",
  () => {
    for (const [name, cli, at, path] of BINARY_PATH_ROWS) {
      expect(installedBinaryPath(cli, at), name).toBe(path);
    }
    // The Codex POSIX installer symlinks codex (and on macOS codex-code-mode-host) into the release
    // its `current` link selects.
    const plan = planCliInstall(CODEX, null, host("darwin", { env: { SHELL: "/bin/zsh" } }), false);
    const writes = plan.kind === "run" ? plan.command.writes : [];
    expect(writes.slice(0, 4)).toEqual([
      {
        kind: "link",
        path: "/home/user/.local/bin/codex",
        target: "/home/user/.codex/packages/standalone/current/bin/codex",
      },
      {
        kind: "link",
        path: "/home/user/.local/bin/codex-code-mode-host",
        target: "/home/user/.codex/packages/standalone/current/bin/codex-code-mode-host",
      },
      { kind: "file", path: "/home/user/.codex/packages/standalone/" },
      {
        kind: "file",
        path: "/home/user/.zprofile",
        detail: "a PATH block it appends when its directory is not on PATH",
      },
    ]);
    // The binary's own per-run dir follows the installer's rows; its OS word is Rust's (macos).
    expect(writes.slice(4).map((write) => write.path)).toEqual([
      "/home/user/.codex/tmp/arg0-macos/codex-arg0<random>/",
    ]);
  },
);

// The Claude installer's writes, as install.sh (https://claude.ai/install.sh, read 2026-12-10)
// and the binary's `install` step it hands over to landed them in a scratch home that day: the
// script makes ~/.claude/downloads under HOME alone; the binary links the launcher into the data
// home's versions/, makes the state home's locks/ and the cache home's staging/, makes the config
// dir's sessions/ and backups/, records the install method in .claude.json, and runs
// `npm uninstall --global @anthropic-ai/claude-code`, which npm logs under ~/.npm. XDG_DATA_HOME,
// XDG_STATE_HOME, and XDG_CACHE_HOME replace ~/.local/share, ~/.local/state, and ~/.cache;
// CLAUDE_CONFIG_DIR replaces ~/.claude as the config dir and moves .claude.json into it. Windows
// (install.ps1, the same day) is documented as writing under %USERPROFILE% only.
test("the Claude writes follow the XDG homes and CLAUDE_CONFIG_DIR on POSIX, an empty knob unset, and stay under the profile on Windows", () => {
  const writes = (at: InstallHost): VendorWrite[] | null => {
    const plan = planCliInstall(CLAUDE, null, at, false);
    return plan.kind === "run" ? plan.command.writes : null;
  };
  expect(writes(host("linux"))).toEqual([
    {
      kind: "link",
      path: "/home/user/.local/bin/claude",
      target: "/home/user/.local/share/claude/versions/<version>",
    },
    { kind: "file", path: "/home/user/.local/share/claude/", detail: "each version it downloads" },
    {
      kind: "file",
      path: "/home/user/.local/state/claude/",
      detail: "a lock it takes and releases, in a locks/ directory made once",
    },
    {
      kind: "file",
      path: "/home/user/.cache/claude/",
      detail: "staged downloads, in a staging/ directory made once",
    },
    { kind: "file", path: "/home/user/.claude/downloads/", detail: "a download it removes again" },
    { kind: "file", path: "/home/user/.claude/sessions/", detail: "made once, empty" },
    {
      kind: "file",
      path: "/home/user/.claude/backups/",
      detail: "a copy of .claude.json before each rewrite",
    },
    {
      kind: "file",
      path: "/home/user/.claude.json",
      detail: "the install method it records, when not recorded yet",
    },
    {
      kind: "remove",
      path: "/<npm prefix>/lib/node_modules/@anthropic-ai/claude-code/",
      detail: "an older npm copy, when npm holds one",
    },
    {
      kind: "remove",
      path: "/<npm prefix>/bin/claude",
      detail: "the older npm copy's launcher, when npm holds one",
    },
    {
      kind: "file",
      path: "/home/user/.npm/_logs/",
      detail:
        "npm's log of the `npm uninstall --global @anthropic-ai/claude-code` it runs, when npm is on PATH",
    },
    {
      kind: "file",
      path: "/home/user/.npm/_update-notifier-last-checked",
      detail: "npm's update-check stamp from that run, when the daily check is due",
    },
  ]);
  const knobs = host("linux", {
    env: {
      XDG_DATA_HOME: "/mnt/data",
      XDG_STATE_HOME: "/mnt/state",
      XDG_CACHE_HOME: "",
      CLAUDE_CONFIG_DIR: "/home/user/cfg/claude",
    },
  });
  expect(writes(knobs)?.map((write) => write.path)).toEqual([
    "/home/user/.local/bin/claude",
    "/mnt/data/claude/",
    "/mnt/state/claude/",
    "/home/user/.cache/claude/",
    "/home/user/.claude/downloads/",
    "/home/user/cfg/claude/sessions/",
    "/home/user/cfg/claude/backups/",
    "/home/user/cfg/claude/.claude.json",
    "/<npm prefix>/lib/node_modules/@anthropic-ai/claude-code/",
    "/<npm prefix>/bin/claude",
    "/home/user/.npm/_logs/",
    "/home/user/.npm/_update-notifier-last-checked",
  ]);
  expect(writes(knobs)?.[0]).toEqual({
    kind: "link",
    path: "/home/user/.local/bin/claude",
    target: "/mnt/data/claude/versions/<version>",
  });
  expect(writes(host("win32"))).toEqual([
    { kind: "file", path: "C:\\Users\\user\\.local\\bin\\claude.exe" },
    { kind: "file", path: "C:\\Users\\user\\.local\\share\\claude\\" },
    {
      kind: "file",
      path: "C:\\Users\\user\\.claude\\downloads\\",
      detail: "a download it removes again",
    },
    {
      kind: "file",
      path: "C:\\Users\\user\\.claude.json",
      detail: "the install method it records, when not recorded yet",
    },
  ]);
});

// `agy install` (the step both Antigravity scripts end with: install.sh line 239 and install.ps1
// line 144 under https://antigravity.google/cli/, read 2026-12-10) appends its PATH line to each
// of six profile files that already exists, whatever SHELL names, and creates none (agy 1.5.27 in
// scratch homes that day). An agy already at the binary path ends either script before its first
// write (install.sh `-f` at line 57, install.ps1 Test-Path at line 44), so the plan discloses
// nothing then. The binary and staging rows are the vendor table's own and are not restated here.
test("the Antigravity writes name only the profile files already present, or planned by an earlier installer, whatever SHELL says, and nothing once agy is installed", () => {
  const writes = (at: InstallHost): VendorWrite[] | null => {
    const plan = planCliInstall(AGY, null, at, false);
    return plan.kind === "run" ? plan.command.writes : null;
  };
  const profileEdits = (at: InstallHost) =>
    writes(at)?.filter((write) => write.detail === "a PATH line it appends");
  expect(profileEdits(host("linux"))).toEqual([]);
  const present = new Set([
    "/home/user/.bashrc",
    "/home/user/.zshrc",
    "/home/user/.bash_login",
    "/home/user/.config/fish/config.fish",
  ]);
  const some = host("darwin", { env: { SHELL: "/bin/zsh" }, exists: (path) => present.has(path) });
  expect(profileEdits(some)).toEqual([
    { kind: "file", path: "/home/user/.bashrc", detail: "a PATH line it appends" },
    { kind: "file", path: "/home/user/.zshrc", detail: "a PATH line it appends" },
    { kind: "file", path: "/home/user/.config/fish/config.fish", detail: "a PATH line it appends" },
  ]);
  expect(profileEdits(host("win32"))).toEqual([]);
  // A dry run after an earlier plan under a symlinked home (/home -> /var/home): the conditional
  // row names the canonical file the earlier installer's row names, so the ledger pairs the two.
  const linkedHome = host("linux", {
    exists: (path) => path === "/home/user",
    realpath: (path) => path.replace("/home/user", "/var/home/user"),
    planned: new Set(["/var/home/user/.bashrc"]),
  });
  expect(writes(linkedHome)?.at(-1)).toEqual({
    kind: "file",
    path: "/var/home/user/.bashrc",
    detail: "a PATH line it appends, once the earlier installer creates the file",
  });
  // The script's test is `-f`: a directory at the destination lets the installer run on (cp then
  // fails at it), so the guard rests on isFile, and a host answering exists alone still discloses.
  const agy = "/home/user/.local/bin/agy";
  const inTheWay = (path: string): boolean => path === agy || present.has(path);
  expect(writes(host("linux", { exists: inTheWay }))?.map((write) => write.path)).toEqual([
    agy,
    "/home/user/.cache/antigravity/staging/",
    "/home/user/.bashrc",
    "/home/user/.zshrc",
    "/home/user/.config/fish/config.fish",
  ]);
  const installed = host("linux", { exists: inTheWay, isFile: (path) => path === agy });
  expect(writes(installed)).toEqual([]);
  const agyExe = "C:\\Users\\user\\AppData\\Local\\agy\\bin\\agy.exe";
  expect(writes(host("win32", { exists: (path) => path === agyExe }))).toEqual([]);
});

/** The Grok plan's writes for `at`, copilot-env's own row signed by it left out (it has its own
 *  pin below), and the PATH lead. */
function grokPlan(at: InstallHost): { writes: VendorWrite[]; leadPath: readonly string[] } {
  const plan = planCliInstall(GROK, null, at, false);
  if (plan.kind !== "run") throw new Error("the Grok plan always runs");
  const writes = plan.command.writes.filter((write) => !isOwnRow(write));
  return { writes, leadPath: plan.command.leadPath };
}

/** Whether a row is copilot-env's own (VendorWrite.by), not the installer's. */
function isOwnRow(write: VendorWrite): boolean {
  return write.kind === "remove" && write.by !== undefined;
}

/** The last row of the Grok plan for `at`: copilot-env's own, the one isOwnRow names. */
function grokLastRow(at: InstallHost): VendorWrite | undefined {
  const plan = planCliInstall(GROK, null, at, false);
  return plan.kind === "run" ? plan.command.writes.at(-1) : undefined;
}

/** The paths of the last `count` writes of the Grok plan for `at`. */
function grokTail(at: InstallHost, count: number): string[] {
  return grokPlan(at)
    .writes.slice(-count)
    .map((write) => write.path);
}

/** A host whose lstat finds `links` (path -> raw target) and `files`, nothing else. */
function entriesOf(
  files: readonly string[],
  links: Record<string, string> = {},
): InstallHost["entry"] {
  return (path) => {
    const target = links[path];
    if (target !== undefined) return { kind: "symlink", target };
    return files.includes(path) ? { kind: "other" } : { kind: "absent" };
  };
}

// The Grok scripts (install.sh and install.ps1 at x.ai/cli, read 2026-12-09): the rc file
// `basename "$SHELL"` picks (the login shell's with SHELL unset, which the bash the script runs
// under fills it with) is followed through its symlinks, dangling or not, to the file the script
// writes; the .bak copy and the re-run's staging file exist only where that file does; the knobs
// move their trees; and the PATH lead is spelled as the script spells BIN_DIR, since its PATH test
// is a string match (a HOME with a trailing slash keeps it) and `ln -sf` into ~/.local/bin would
// otherwise replace copilot-env's own `agent`.
test("the Grok plan leads the child's PATH with the bin dir spelled as the script spells it, moves with GROK_BIN_DIR, GROK_HOME, and TMPDIR, and picks the rc file by SHELL, else the login shell", () => {
  expect(grokPlan(host("linux")).leadPath).toEqual(["/home/user/.grok/bin"]);
  expect(grokPlan(host("linux", { home: "/home/user/" })).leadPath).toEqual([
    "/home/user//.grok/bin",
  ]);
  expect(grokPlan(host("win32")).leadPath).toEqual([]);
  const moved = grokPlan(host("linux", { env: { GROK_BIN_DIR: "/opt/grok/bin" } }));
  expect(moved.writes.filter((write) => write.kind === "link").map((write) => write.path)).toEqual([
    "/opt/grok/bin/grok",
    "/opt/grok/bin/agent",
    "/opt/grok/bin/gork",
  ]);
  expect(moved.leadPath).toEqual(["/opt/grok/bin"]);
  const knobs = grokPlan(host("linux", { env: { TMPDIR: "/scratch", GROK_HOME: "/srv/grok" } }));
  expect(knobs.writes.slice(0, 3).map((write) => write.path)).toEqual([
    "/scratch/",
    "/home/user/.grok/downloads/",
    "/srv/grok/docs/",
  ]);
  // No SHELL and no bash to ask, or a shell the script's case does not name: no rc file, no .bak copy.
  expect(grokTail(host("linux", { shell: () => null }), 1)).toEqual([
    "/home/user/.grok/config.toml",
  ]);
  expect(grokTail(host("linux", { env: { SHELL: "/usr/bin/ksh" } }), 1)).toEqual([
    "/home/user/.grok/config.toml",
  ]);
  // No SHELL: the login shell's file.
  expect(grokTail(host("linux", { shell: () => "/usr/bin/zsh" }), 1)).toEqual([
    "/home/user/.zshrc",
  ]);
  // bash, zsh, and fish pick their files; one that does not exist gets no .bak copy and no staging file.
  expect(grokTail(host("linux", { env: { SHELL: "/bin/bash" } }), 2)).toEqual([
    "/home/user/.grok/config.toml",
    "/home/user/.bashrc",
  ]);
  expect(grokTail(host("linux", { env: { SHELL: "/usr/bin/zsh" } }), 1)).toEqual([
    "/home/user/.zshrc",
  ]);
  expect(grokTail(host("darwin", { env: { SHELL: "/opt/homebrew/bin/fish" } }), 1)).toEqual([
    "/home/user/.config/fish/config.fish",
  ]);
});

// The script follows the rc file's symlinks before it writes, dangling or not, and writes the
// macOS login profile through its own link: the copy, the staging file, and the block land at
// the target; a dry run's conditional copy names the file an earlier installer may create.
test(
  "the Grok rc rows follow the rc file's symlinks to the file the script writes, keep the .bak and " +
    "staging rows to a file that exists, write the macOS login line through its link, name a dry " +
    "run's conditional copy, and stage a re-run's config rewrite beside the deployment files",
  () => {
    // An existing rc file: its .bak copy, the re-run's staging file, then the block.
    const existing = host("linux", {
      env: { SHELL: "/bin/bash" },
      exists: (path) => path === "/home/user/.bashrc",
      isFile: rcFiles("/home/user/.bashrc"),
      entry: entriesOf(["/home/user/.bashrc"]),
    });
    expect(grokTail(existing, 3)).toEqual([
      "/home/user/.bashrc.bak.<timestamp>",
      "/home/user/.bashrc.tmp.<pid>",
      "/home/user/.bashrc",
    ]);
    // A symlinked rc file (realpath answers as the disk would): every row lands at the target.
    const linked = host("linux", {
      env: { SHELL: "/usr/bin/zsh" },
      exists: (path) => path === "/home/user/.zshrc",
      isFile: rcFiles("/home/user/.zshrc"),
      realpath: (path) => (path === "/home/user/.zshrc" ? "/home/user/dotfiles/zshrc" : path),
    });
    expect(grokTail(linked, 3)).toEqual([
      "/home/user/dotfiles/zshrc.bak.<timestamp>",
      "/home/user/dotfiles/zshrc.tmp.<pid>",
      "/home/user/dotfiles/zshrc",
    ]);
    // A dangling one: the script follows it too and creates the target; nothing exists to copy.
    const dangling = host("linux", {
      env: { SHELL: "/usr/bin/zsh" },
      entry: entriesOf([], { "/home/user/.zshrc": "/srv/dotfiles/zshrc" }),
    });
    expect(grokTail(dangling, 2)).toEqual(["/home/user/.grok/config.toml", "/srv/dotfiles/zshrc"]);
    // macOS bash: the line sourcing ~/.bashrc goes into a ~/.bash_profile that exists, through its
    // own symlink, before the block.
    const macBash = host("darwin", {
      env: { SHELL: "/bin/bash" },
      exists: (path) => path === "/home/user/.bash_profile",
      isFile: rcFiles("/home/user/.bash_profile"),
      realpath: (path) =>
        path === "/home/user/.bash_profile" ? "/home/user/dotfiles/bash_profile" : path,
    });
    expect(grokPlan(macBash).writes.slice(-2)).toEqual([
      {
        kind: "file",
        path: "/home/user/dotfiles/bash_profile",
        detail: "a line sourcing ~/.bashrc, when it has none",
      },
      {
        kind: "file",
        path: "/home/user/.bashrc",
        detail: "a PATH and completions block it appends",
      },
    ]);
    // A dry run after Codex's plan may see ~/.bashrc created first: the .bak copy is conditional,
    // and a file another installer creates holds no block to stage a rewrite of.
    const planned = host("linux", {
      env: { SHELL: "/bin/bash" },
      planned: new Set(["/home/user/.bashrc"]),
    });
    expect(grokPlan(planned).writes.slice(-2)).toEqual([
      {
        kind: "file",
        path: "/home/user/.bashrc.bak.<timestamp>",
        detail:
          "a copy it keeps before its first block, once the earlier installer creates the file",
      },
      {
        kind: "file",
        path: "/home/user/.bashrc",
        detail: "a PATH and completions block it appends",
      },
    ]);
    // A config.toml with a [cli] block gets the re-run's staging file; GROK_DEPLOYMENT_KEY the
    // deployment's two files and the header file in the OS temp scratch; macOS names mktemp's own
    // pick. No shell to pick an rc file by, so the deployment files close the plan.
    const rerun = host("linux", {
      env: { GROK_DEPLOYMENT_KEY: "k" },
      exists: (path) => path === "/home/user/.grok/config.toml",
      isFile: rcFiles("/home/user/.grok/config.toml"),
      readText: () => '[cli]\ninstaller = "curl"\n',
      shell: () => null,
    });
    expect(grokTail(rerun, 4)).toEqual([
      "/home/user/.grok/config.toml.tmp.<pid>",
      "/home/user/.grok/config.toml",
      "/home/user/.grok/managed_config.toml",
      "/home/user/.grok/requirements.toml",
    ]);
    expect(grokPlan(rerun).writes[0]?.detail).toContain(
      "the authorization header file GROK_DEPLOYMENT_KEY is sent through",
    );
    expect(grokPlan(host("darwin")).writes[0]?.detail).toContain(
      "the per-user temp dir mktemp picks",
    );
  },
);

/** A Linux fish host whose ~/.config/fish and its config.fish exist, with realpath answering as
 *  the disk would for `physical` (the whole path's canonical form), the rest unchanged. */
function linkedFishDir(physical: Record<string, string>): InstallHost {
  return host("linux", {
    env: { SHELL: "/usr/bin/fish" },
    exists: (path) =>
      path === "/home/user/.config/fish" || path === "/home/user/.config/fish/config.fish",
    isFile: rcFiles("/home/user/.config/fish/config.fish"),
    realpath: (path) => physical[path] ?? path,
  });
}

// The script resolves the rc file with `pwd -P` per hop before it copies, stages, and appends:
// under a symlinked directory (a dotfiles ~/.config/fish) the three rows land under the directory's
// target, and a relative link inside it resolves against that target, never against the link's
// own directory. The rows take the whole path's realpath, not a leaf-first walk.
test("the Grok rc rows under a symlinked directory land where the whole path's realpath lands", () => {
  const dirLinked = linkedFishDir({
    "/home/user/.config/fish": "/home/user/dotfiles/fish",
    "/home/user/.config/fish/config.fish": "/home/user/dotfiles/fish/config.fish",
  });
  expect(grokTail(dirLinked, 3)).toEqual([
    "/home/user/dotfiles/fish/config.fish.bak.<timestamp>",
    "/home/user/dotfiles/fish/config.fish.tmp.<pid>",
    "/home/user/dotfiles/fish/config.fish",
  ]);
  // config.fish -> ../common.fish inside the linked directory: the target is the directory's
  // target's sibling, not ~/.config/common.fish.
  const relative: InstallHost = {
    ...linkedFishDir({
      "/home/user/.config/fish": "/srv/dotfiles/shells/fish",
      "/home/user/.config/fish/config.fish": "/srv/dotfiles/shells/common.fish",
    }),
    entry: entriesOf([], { "/home/user/.config/fish/config.fish": "../common.fish" }),
  };
  expect(grokTail(relative, 3)).toEqual([
    "/srv/dotfiles/shells/common.fish.bak.<timestamp>",
    "/srv/dotfiles/shells/common.fish.tmp.<pid>",
    "/srv/dotfiles/shells/common.fish",
  ]);
});

// The script's tests are `-f`: a directory named ~/.bash_profile gets no macOS sourcing line, and
// a directory named ~/.bashrc no .bak copy and no staging file, the block row alone, even in a dry
// run after Codex's plan named ~/.bashrc: no installer turns the directory into the file.
test("the Grok rc rows that need a regular file skip a directory of that name, whatever an earlier plan says", () => {
  const bashProfileDir = host("darwin", {
    env: { SHELL: "/bin/bash" },
    exists: (path) => path === "/home/user/.bash_profile",
  });
  expect(grokTail(bashProfileDir, 2)).toEqual([
    "/home/user/.grok/config.toml",
    "/home/user/.bashrc",
  ]);
  const bashrcDir = host("linux", {
    env: { SHELL: "/bin/bash" },
    exists: (path) => path === "/home/user/.bashrc",
  });
  const codex = planCliInstall(CODEX, null, bashrcDir, false);
  const planned = new Set(codex.kind === "run" ? codex.command.writes.map((w) => w.path) : []);
  expect(planned.has("/home/user/.bashrc")).toBe(true);
  expect(grokTail(host("linux", { ...bashrcDir, planned }), 2)).toEqual([
    "/home/user/.grok/config.toml",
    "/home/user/.bashrc",
  ]);
});

// The POSIX script's config.toml branches (install lines 511-528): a regular file holding a `[cli]`
// line is rewritten through a staged sibling moved over the entry, so a symlinked config.toml with
// a block names the link and the sibling beside it; one without a block is appended through, so
// the row names the dotfiles target and no staging file is planned. The header match is grep's
// `^`: a `[cli]` after a U+2028 inside a comment is no line start.
test("the Grok config.toml rows name the entry and its staging sibling where a [cli] block sits, else the file the path resolves to", () => {
  const config = "/home/user/.grok/config.toml";
  const target = "/home/user/dotfiles/grok.toml";
  const linked = (text: string | null): InstallHost =>
    host("linux", {
      shell: () => null,
      exists: (path) => path === config,
      entry: entriesOf([], { [config]: target }),
      isFile: rcFiles(config),
      readText: (path) => (path === config ? text : null),
      realpath: (path) => (path === config ? target : path),
    });
  const configRows = (at: InstallHost): string[] =>
    grokPlan(at)
      .writes.map((write) => write.path)
      .filter((path) => path.includes("config.toml") || path.includes("grok.toml"));
  expect(configRows(linked('[model]\nname = "x"\n'))).toEqual([target]);
  expect(configRows(linked("# example\u2028[cli]\n[model]\n"))).toEqual([target]);
  expect(configRows(linked('[cli]\ninstaller = "curl"\n'))).toEqual([
    `${config}.tmp.<pid>`,
    config,
  ]);
  // The detail says which write: through the link to its target, or onto a plain regular file.
  const detailOf = (at: InstallHost, path: string): string | undefined =>
    grokPlan(at).writes.find((write) => write.path === path)?.detail;
  expect(detailOf(linked("[model]\n"), target)).toContain(`appended through the link to ${target}`);
  const plain = host("linux", {
    shell: () => null,
    exists: (path) => path === config,
    isFile: rcFiles(config),
    readText: () => "[model]\n",
  });
  expect(detailOf(plain, config)).toContain("; appended to");
  // A regular file under a symlinked directory (~/.grok -> /srv/dotfiles/grok): the open follows the
  // directory's link, the file itself is none, so the row sits under the directory's target and
  // reads as a plain append.
  const linkedDir = host("linux", {
    shell: () => null,
    exists: (path) => path === "/home/user/.grok" || path === config,
    entry: entriesOf([config]),
    isFile: rcFiles(config),
    readText: () => "[model]\n",
    realpath: (path) => path.replace("/home/user/.grok", "/srv/dotfiles/grok"),
  });
  expect(detailOf(linkedDir, "/srv/dotfiles/grok/config.toml")).toContain("; appended to");
});

// The plan's link and removal rows under a bin dir that is itself a link: the boundary's parent rule
// puts them under the dir's target with each entry's own name, an existing alias link not followed
// to its target. What the installer then does with a redirected default bin dir is its own.
test("the Grok alias rows and the agent removal sit under the bin dir's real path, each entry by its own name", () => {
  const bin = "/home/user/.grok/bin";
  const download = "/home/user/.grok/downloads/grok-linux-x86_64";
  const at = host("linux", {
    exists: (path) => path === bin || path === `${bin}/grok`,
    entry: entriesOf([], { [`${bin}/grok`]: download }),
    isFile: (path) => path === download,
    realpath: (path) => (path === `${bin}/grok` ? download : path.replace(bin, "/srv/grok/bin")),
  });
  const links = grokPlan(at).writes.filter((write) => write.kind === "link");
  expect(links.map((write) => write.path)).toEqual([
    "/srv/grok/bin/grok",
    "/srv/grok/bin/agent",
    "/srv/grok/bin/gork",
  ]);
  expect(grokLastRow(at)?.path).toBe("/srv/grok/bin/agent");
});

// The planners' env view: SHELL leaves it on POSIX (installerShell reads the host's `shell`); on
// Windows the view is process.env itself, whose lookup is case-insensitive, as the vendors' knobs
// (a `Codex_Install_Dir` spelled by hand) need.
test("currentHost hands the planners an env without SHELL on POSIX, and process.env itself on Windows", () => {
  const restore = envSnapshot(["SHELL"]);
  try {
    // A SHELL set for the probe: a process started without one would pass a leaking view too.
    process.env.SHELL = "/bin/zsh";
    const live = currentHost();
    if (process.platform === "win32") {
      expect(live.env).toBe(process.env);
      return;
    }
    expect(live.env.SHELL).toBeUndefined();
    expect(live.shell("bash")).toBe("/bin/zsh");
    expect(live.shell("sh")).toBe("/bin/zsh");
    expect(live.env.PATH).toBe(process.env.PATH);
  } finally {
    restore();
  }
});

/** A Linux host with GROK_BIN_DIR at ~/.local/bin whose `agent` lstat reads as `entry`, reaching
 *  `target` through realpath (a regular file when `file`), or nothing when `target` is null. */
function launcherDir(entry: HostEntry, target: string | null = null, file = true): InstallHost {
  const agent = "/home/user/.local/bin/agent";
  return host("linux", {
    env: { GROK_BIN_DIR: "/home/user/.local/bin" },
    entry: (path) => (path === agent ? entry : { kind: "absent" }),
    realpath: (path) => {
      if (path !== agent) return path;
      if (target === null) throw new Error("ENOENT");
      return target;
    },
    isFile: (path) => file && path === target,
  });
}

/** The refusal `at` earns, rendered, or null for a plan that runs. */
function refusalOf(at: InstallHost): string | null {
  const plan = planCliInstall(GROK, null, at, false);
  return plan.kind === "refused" ? plan.message.render(null) : null;
}

// The installer's `ln -sf` inside its own bin dir replaces whatever holds its three names, a
// replacement no PATH lead prevents: an `agent` under GROK_BIN_DIR that is not Grok's own link (a
// symlink reaching a regular file named grok-* under ~/.grok/downloads/) refuses the plan with the
// path and the override named, a dangling link, a plain file, a link elsewhere, or an entry lstat
// refuses as much as a launcher. On Windows the installer copies agent.exe and gork.exe over
// whatever is there, and a Grok install always has grok.exe beside them, so an alias with no
// grok.exe is another tool's.
test(
  "a GROK_BIN_DIR holding an agent that is not Grok's own link (a launcher, a dangling link, a link " +
    "elsewhere, an unreadable entry) refuses the plan with the path and the override named; Grok's " +
    "own link there runs; on Windows an agent.exe with no grok.exe beside it refuses",
  () => {
    const named =
      "/home/user/.local/bin/agent is not Grok's, and its installer would replace it with a link to its download (GROK_BIN_DIR=/home/user/.local/bin)";
    const download = "/home/user/.grok/downloads/grok-linux-x86_64";
    expect(refusalOf(launcherDir({ kind: "other" }))).toContain(named);
    expect(
      refusalOf(
        launcherDir({ kind: "symlink", target: "../../.grok/downloads/grok-linux-x86_64" }),
      ),
    ).toContain(named);
    expect(refusalOf(launcherDir({ kind: "unreadable" }))).toContain(named);
    expect(
      refusalOf(launcherDir({ kind: "symlink", target: "/elsewhere/agent" }, "/elsewhere/agent")),
    ).toContain(named);
    expect(
      refusalOf(launcherDir({ kind: "symlink", target: download }, download, false)),
    ).toContain(named);
    expect(
      refusalOf(
        launcherDir(
          { kind: "symlink", target: "../../.grok/downloads/grok-linux-x86_64" },
          download,
        ),
      ),
    ).toBeNull();
    expect(refusalOf(launcherDir({ kind: "absent" }))).toBeNull();
    const windows = (present: readonly string[]): InstallHost =>
      host("win32", { env: { GROK_BIN_DIR: "D:\\tools" }, entry: entriesOf(present) });
    expect(refusalOf(windows(["D:\\tools\\agent.exe"]))).toContain(
      "D:\\tools\\agent.exe is not Grok's, and its installer would replace it with a copy of its download (GROK_BIN_DIR=D:\\tools)",
    );
    expect(refusalOf(windows(["D:\\tools\\agent.exe"]))).toContain("Remove-Item Env:GROK_BIN_DIR");
    expect(refusalOf(windows(["D:\\tools\\gork.exe"]))).toContain(
      "D:\\tools\\gork.exe is not Grok's",
    );
    expect(refusalOf(windows(["D:\\tools\\agent.exe", "D:\\tools\\grok.exe"]))).toBeNull();
    expect(refusalOf(windows([]))).toBeNull();
  },
);

// grok's installer gives its download the name `agent` too (GROK_LINK_NAMES), copilot-env's own
// CLI's name: in a shell without the shell integration PATH order decides, and `agent health` once
// ran grok. The plan's last row is copilot-env's removal of that one name, signed so the ledger
// credits copilot-env, in the bin dir the knob moves it to, agent.exe on Windows; grok and gork
// stay. The Windows ownership rule (a copy with grok.exe beside it) runs nowhere else in the suite;
// the POSIX one (a link reaching the download) runs on a real disk in the install rows below.
test("the Grok plan ends with copilot-env's removal of grok's agent, signed as its own, under GROK_BIN_DIR and as agent.exe on Windows, where ownsAlias takes a copy with grok.exe beside it and nothing else", () => {
  const detail = "grok's second name, the same as copilot-env's agent; copilot-env removes it";
  expect(grokLastRow(host("linux"))).toEqual({
    kind: "remove",
    path: "/home/user/.grok/bin/agent",
    detail,
    by: "copilot-env",
  });
  expect(grokLastRow(host("linux", { env: { GROK_BIN_DIR: "/opt/grok/bin" } }))?.path).toBe(
    "/opt/grok/bin/agent",
  );
  expect(grokLastRow(host("win32"))).toEqual({
    kind: "remove",
    path: "C:\\Users\\user\\.grok\\bin\\agent.exe",
    detail,
    by: "copilot-env",
  });
  // The one row of its kind: grok and gork are never removed.
  for (const at of [host("linux"), host("win32")]) {
    const plan = planCliInstall(GROK, null, at, false);
    const own = plan.kind === "run" ? plan.command.writes.filter(isOwnRow) : [];
    expect(own.map((write) => write.path)).toEqual([grokLastRow(at)?.path]);
  }

  const windows = (files: readonly string[]): InstallHost =>
    host("win32", { isFile: (path) => files.includes(path) });
  const agentExe = "C:\\Users\\user\\.grok\\bin\\agent.exe";
  const grokExe = "C:\\Users\\user\\.grok\\bin\\grok.exe";
  expect(VENDORS.grok.ownsAlias(windows([agentExe, grokExe]), agentExe)).toBe(true);
  expect(VENDORS.grok.ownsAlias(windows([agentExe]), agentExe)).toBe(false);
  expect(VENDORS.grok.ownsAlias(windows([grokExe]), agentExe)).toBe(false);
});

/** The rc row of `cli`'s plan on `at`: the last of the installer's own rows (the binary's first-run rows follow it), at the path the plan discloses. */
function pathEdit(cli: AgentCli, at: InstallHost): VendorWrite | undefined {
  const plan = planCliInstall(cli, null, at, false);
  if (plan.kind !== "run") return undefined;
  return plan.command.writes
    .filter((write) => !(write.kind === "file" && write.by === "first-run"))
    .at(-1);
}

/** A Linux bash host on which exactly `present` are regular files. */
function bashProfile(...present: string[]): InstallHost {
  return host("linux", {
    env: { SHELL: "/bin/bash" },
    isFile: (path) => present.includes(path),
  });
}

/** The profile file Codex's pick_profile selects from `$os:${SHELL:-}`, SHELL as the `sh` its line runs under reads it: unset stays unset under dash, the login shell under a bash-as-sh. */
const CODEX_PROFILE_ROWS: Array<[string, InstallHost, string]> = [
  ["darwin zsh", host("darwin", { env: { SHELL: "/bin/zsh" } }), "/home/user/.zprofile"],
  ["darwin bash", host("darwin", { env: { SHELL: "/bin/bash" } }), "/home/user/.bash_profile"],
  ["linux zsh", host("linux", { env: { SHELL: "/usr/bin/zsh" } }), "/home/user/.zshrc"],
  ["linux bash", host("linux", { env: { SHELL: "/bin/bash" } }), "/home/user/.bashrc"],
  ["linux fish", host("linux", { env: { SHELL: "/usr/bin/fish" } }), "/home/user/.profile"],
  ["no SHELL, an sh that fills nothing (dash)", host("linux"), "/home/user/.profile"],
  [
    "no SHELL, an sh that fills it (bash as sh)",
    host("darwin", { shell: () => "/bin/zsh" }),
    "/home/user/.zprofile",
  ],
];

/** The profile file the Copilot installer selects from `basename "${SHELL:-/bin/sh}"` (the login shell's with SHELL unset) and the regular files present, at the file a symlinked one reaches. */
const COPILOT_PROFILE_ROWS: Array<[string, InstallHost, string]> = [
  ["zsh", host("linux", { env: { SHELL: "/bin/zsh" } }), "/home/user/.zprofile"],
  [
    "zsh with ZDOTDIR",
    host("linux", { env: { SHELL: "/bin/zsh", ZDOTDIR: "/home/user/.config/zsh" } }),
    "/home/user/.config/zsh/.zprofile",
  ],
  [
    "zsh through a symlinked .zprofile",
    host("linux", {
      env: { SHELL: "/bin/zsh" },
      exists: (path) => path === "/home/user/.zprofile",
      realpath: (path) => (path === "/home/user/.zprofile" ? "/home/user/dotfiles/zprofile" : path),
    }),
    "/home/user/dotfiles/zprofile",
  ],
  [
    "bash with a .bash_profile",
    bashProfile("/home/user/.bash_profile"),
    "/home/user/.bash_profile",
  ],
  ["bash with only a .bash_login", bashProfile("/home/user/.bash_login"), "/home/user/.bash_login"],
  ["bash with neither", bashProfile(), "/home/user/.profile"],
  [
    "bash with a directory named .bash_profile and a .bash_login",
    host("linux", {
      env: { SHELL: "/bin/bash" },
      exists: (path) => path === "/home/user/.bash_profile" || path === "/home/user/.bash_login",
      isFile: rcFiles("/home/user/.bash_login"),
    }),
    "/home/user/.bash_login",
  ],
  [
    "fish",
    host("linux", { env: { SHELL: "/usr/bin/fish" } }),
    "/home/user/.config/fish/conf.d/copilot.fish",
  ],
  [
    "fish with XDG_CONFIG_HOME",
    host("darwin", {
      env: { SHELL: "/opt/homebrew/bin/fish", XDG_CONFIG_HOME: "/home/user/cfg" },
    }),
    "/home/user/cfg/fish/conf.d/copilot.fish",
  ],
  [
    "no SHELL takes the login shell",
    host("linux", { shell: () => "/bin/zsh" }),
    "/home/user/.zprofile",
  ],
  ["no SHELL and no bash to ask (sh)", host("linux", { shell: () => null }), "/home/user/.profile"],
];

/** Codex's own row the plan puts after its installer's (Vendor.firstRun), in the Windows plan below. */
const CODEX_WINDOWS_FIRST_RUN_PATHS = [
  "C:\\Users\\user\\.codex\\tmp\\arg0-windows\\codex-arg0<random>\\",
];

/** Copilot's own rows the plan puts after winget's (Vendor.firstRun), in the Windows plan below. */
const COPILOT_WINDOWS_FIRST_RUN_PATHS = [
  "C:\\Users\\user\\AppData\\Local\\copilot\\pkg\\<os>-<arch>\\<version>\\",
  "C:\\Users\\user\\.copilot\\logs\\",
  "C:\\Users\\user\\AppData\\Local\\Temp\\node-compile-cache\\",
];

/** The visible bin dir is a junction (its Ensure-Junction) into the standalone tree's current release. */
const CODEX_WINDOWS_WRITES: VendorWrite[] = [
  {
    kind: "link",
    path: "C:\\Users\\user\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin",
    target: "C:\\Users\\user\\.codex\\packages\\standalone\\current\\bin\\",
    detail: "a junction",
  },
  {
    kind: "file",
    path: "C:\\Users\\user\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe",
  },
  {
    kind: "file",
    path: "C:\\Users\\user\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\rg.exe",
    detail: "ripgrep, beside codex.exe",
  },
  { kind: "file", path: "C:\\Users\\user\\.codex\\packages\\standalone\\" },
  { kind: "value", path: "HKCU\\Environment\\Path", detail: "the User PATH" },
];

/** The dependency's MSIX: the user scope rules out Microsoft.PowerShell's machine-scope MSI arms. */
const PWSH_PACKAGE_DIR =
  "D:\\Program Files\\WindowsApps\\Microsoft.PowerShell_<version>_<arch>__8wekyb3d8bbwe";

/** winget's footprint for GitHub.Copilot, ProgramFiles on D: (its manifest and sources, read 2026-10-17). */
const WINGET_WRITES: VendorWrite[] = [
  { kind: "file", path: `${COPILOT_PACKAGE_DIR}\\copilot.exe` },
  {
    kind: "file",
    path: `${COPILOT_PACKAGE_DIR}\\`,
    detail: "the archive's other files and winget's portable index",
  },
  {
    kind: "link",
    path: "C:\\Users\\user\\AppData\\Local\\Microsoft\\WinGet\\Links\\copilot.exe",
    target: `${COPILOT_PACKAGE_DIR}\\copilot.exe`,
    detail: "where winget can make a symlink; else its directory goes on the PATH",
  },
  { kind: "value", path: "HKCU\\Environment\\Path", detail: "the User PATH" },
  {
    kind: "value",
    path: "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\GitHub.Copilot_Microsoft.Winget.Source_8wekyb3d8bbwe",
    detail: "its Apps & features entry",
  },
  {
    kind: "file",
    path: "C:\\Users\\user\\AppData\\Local\\Packages\\Microsoft.DesktopAppInstaller_8wekyb3d8bbwe\\",
    detail: "winget's own state: tracking, settings, logs",
  },
  {
    kind: "file",
    path: "D:\\Program Files\\WindowsApps\\Microsoft.Winget.Source_<version>_neutral__8wekyb3d8bbwe\\",
    detail: "its source index, when winget refreshes its source",
  },
  {
    kind: "file",
    path: `${PWSH_PACKAGE_DIR}\\`,
    detail: "pwsh 7 as its MSIX package, when PowerShell 7 is absent",
  },
  {
    kind: "link",
    path: "C:\\Users\\user\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe",
    target: `${PWSH_PACKAGE_DIR}\\pwsh.exe`,
    detail: "its execution alias, when PowerShell 7 is absent",
  },
];

// The profile files the vendors' scripts edit, as their scripts pick them (read 2026-10-17):
// Codex's pick_profile switches on `$os:${SHELL:-}` (`*/zsh`, `*/bash`, else ~/.profile); the
// Copilot installer on `basename "${SHELL:-/bin/sh}"` (zsh: `${ZDOTDIR:-$HOME}/.zprofile`; bash:
// the first of ~/.bash_profile and ~/.bash_login that is a regular file, else ~/.profile; fish: its
// conf.d file; else ~/.profile), its `>>` landing through a symlinked file. The Codex Windows installer edits the User PATH in the registry, and its
// bin dir holds codex.exe and rg.exe (its required files); on POSIX rg lives inside the standalone
// tree.
test("the disclosed profile file is the one each vendor's script picks from the shell, the platform, and the files present", () => {
  for (const [name, at, path] of CODEX_PROFILE_ROWS) {
    expect(pathEdit(CODEX, at), `codex ${name}`).toEqual({
      kind: "file",
      path,
      detail: "a PATH block it appends when its directory is not on PATH",
    });
  }
  expect(pathEdit(CODEX, host("win32"))).toEqual({
    kind: "value",
    path: "HKCU\\Environment\\Path",
    detail: "the User PATH",
  });
  // The Grok installer (install.ps1's `-notcontains`) and copilot-env's OpenCode steps write the
  // User PATH only when their bin dir is no entry of it: the row carries the condition.
  for (const cli of [GROK, OPENCODE]) {
    const plan = planCliInstall(cli, null, host("win32"), false);
    const rows = plan.kind === "run" ? plan.command.writes : [];
    expect(
      rows.find((write) => write.kind === "value"),
      `${cli.command} win32`,
    ).toEqual({
      kind: "value",
      path: "HKCU\\Environment\\Path",
      detail: "the User PATH, when its directory is not on it",
    });
  }
  for (const [name, at, path] of COPILOT_PROFILE_ROWS) {
    expect(pathEdit(COPILOT, at), `copilot ${name}`).toEqual({
      kind: "file",
      path,
      detail: "a PATH line it offers to append when its directory is not on PATH",
    });
  }
  // The plan's rows: the installer's, then the binary's own (Vendor.firstRun), pinned by path.
  const codexWindows = planCliInstall(CODEX, null, host("win32"), false);
  const codexWrites = codexWindows.kind === "run" ? codexWindows.command.writes : [];
  expect(codexWrites.slice(0, CODEX_WINDOWS_WRITES.length)).toEqual(CODEX_WINDOWS_WRITES);
  expect(codexWrites.slice(CODEX_WINDOWS_WRITES.length).map((write) => write.path)).toEqual(
    CODEX_WINDOWS_FIRST_RUN_PATHS,
  );
  const winget = planCliInstall(
    COPILOT,
    null,
    host("win32", { env: { ProgramFiles: "D:\\Program Files" } }),
    false,
  );
  const wingetWrites = winget.kind === "run" ? winget.command.writes : [];
  expect(wingetWrites.slice(0, WINGET_WRITES.length)).toEqual(WINGET_WRITES);
  expect(wingetWrites.slice(WINGET_WRITES.length).map((write) => write.path)).toEqual(
    COPILOT_WINDOWS_FIRST_RUN_PATHS,
  );
});

// --cooldown pins a release; the proof's `--version` line names whatever landed. A substring
// match took 1.0.98 for a pinned 1.0.9, so the line's version token is compared as a semver.
test("judgePin compares the --version line's version token with the pin as a semver: the v prefix and the vendor's wording ignored, a prefix no match, a line without a version unverifiable", () => {
  const rows: Array<[string, string, ReturnType<typeof judgePin>]> = [
    ["codex-cli 0.163.0", "0.163.0", { kind: "pinned" }],
    ["1.0.95", "v1.0.95", { kind: "pinned" }],
    ["2.0.14 (Claude Code)", "2.0.14", { kind: "pinned" }],
    ["GitHub Copilot CLI 1.0.98", "v1.0.9", { kind: "other", proved: "1.0.98" }],
    ["copilot 1.0.98-1", "v1.0.98", { kind: "other", proved: "1.0.98-1" }],
    ["copilot 9.9.9 (fake)", "v1.0.95", { kind: "other", proved: "9.9.9" }],
    ["codex (fake)", "0.163.0", { kind: "unverifiable" }],
    ["codex 0.163.0", "stable", { kind: "unverifiable" }],
  ];
  for (const [line, pin, judgement] of rows) {
    expect(judgePin(line, pin), `${line} vs ${pin}`).toEqual(judgement);
  }
});

// An npm-installed CLI on Windows is a `.cmd` shim that only cmd.exe runs, and no launch or look of
// ours routes through cmd.exe: one classification, shared by every spawn site, decides by
// the extension, not by the EINVAL a spawn would give.
test("classifyAgentCli reads a .cmd or .bat path as an npm shim this build cannot run, with the uninstall line; any other path is found; absent stays absent", () => {
  const found = (path: string): CommandLook => ({ kind: "found", path });
  const shim = (path: string): ReturnType<typeof classifyAgentCli> => ({
    kind: "command-script",
    path,
    note: `${path} is an npm-installed copy of codex this build cannot run; npm uninstall -g @openai/codex, then agent shell clis`,
  });
  const rows: Array<[CommandLook, ReturnType<typeof classifyAgentCli>]> = [
    [found("C:\\npm\\codex.cmd"), shim("C:\\npm\\codex.cmd")],
    [found("C:\\npm\\codex.CMD"), shim("C:\\npm\\codex.CMD")],
    [found("C:\\npm\\codex.bat"), shim("C:\\npm\\codex.bat")],
    [
      found("C:\\Users\\user\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe"),
      {
        kind: "found",
        path: "C:\\Users\\user\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe",
      },
    ],
    [found("/home/user/.local/bin/codex"), { kind: "found", path: "/home/user/.local/bin/codex" }],
    [{ kind: "absent" }, { kind: "absent" }],
  ];
  for (const [look, classified] of rows) {
    expect(classifyAgentCli("codex", look), JSON.stringify(look)).toEqual(classified);
  }
  const claude = classifyAgentCli("claude", found("C:\\npm\\claude.cmd"));
  expect(claude.kind === "command-script" ? claude.note : null).toContain(
    "npm uninstall -g @anthropic-ai/claude-code",
  );
  // Antigravity ships no npm package, so its command script is named as one to remove, with no npm line.
  const agy = classifyAgentCli("agy", found("C:\\tools\\agy.cmd"));
  expect(agy.kind === "command-script" ? agy.note : null).toBe(
    "C:\\tools\\agy.cmd is a command script of agy this build cannot run; remove it, then agent shell clis",
  );
});

// winget answers 0x8A15002B (APPINSTALLER_CLI_ERROR_UPDATE_NOT_APPLICABLE, -1978335189 as the
// int32 a spawn reports) when the package is installed and no upgrade applies: a re-run of `shell clis`
// with the Copilot CLI current is not a failed install. Nothing on CI re-runs winget, so the code
// is pinned here.
test("judgeInstallerExit: exit 0 installed, winget's no-applicable-upgrade code already current, every other exit or spawn error failed with the reason", () => {
  const posix = planCliInstall(CLAUDE, null, host("linux"), false);
  const winget = planCliInstall(COPILOT, null, host("win32"), false);
  if (posix.kind !== "run" || winget.kind !== "run") throw new Error("both plans must run");
  const rows: Array<
    [
      string,
      InstallerCommand,
      Parameters<typeof judgeInstallerExit>[1],
      ReturnType<typeof judgeInstallerExit>,
    ]
  > = [
    ["exit 0", posix.command, { status: 0 }, { kind: "installed" }],
    [
      "winget already current",
      winget.command,
      { status: WINGET_UPDATE_NOT_APPLICABLE },
      { kind: "already-current" },
    ],
    [
      "the same code from another installer is a failure",
      posix.command,
      { status: WINGET_UPDATE_NOT_APPLICABLE },
      { kind: "failed", detail: "the installer exited -1978335189" },
    ],
    ["exit 1", posix.command, { status: 1 }, { kind: "failed", detail: "the installer exited 1" }],
    [
      "a signal death",
      posix.command,
      { status: null, signal: "SIGKILL" },
      { kind: "failed", detail: "the installer was killed by SIGKILL" },
    ],
    [
      "a spawn error",
      posix.command,
      { status: null, error: new Error("spawnSync bash ENOENT") },
      { kind: "failed", detail: "the installer did not start: spawnSync bash ENOENT" },
    ],
  ];
  for (const [name, command, result, verdict] of rows) {
    expect(judgeInstallerExit(command, result), name).toEqual(verdict);
  }
});

// --- the best-effort `shell clis` install run ---------------------------------
//
// POSIX-only: the installs and the `--version` proofs run real `sh` shims.

type Command = AgentCli["command"];

type Landing = "vendor-dir" | "unversioned" | "broken" | "nowhere";

interface Fixture {
  /** The temp root holding pathBin, the HOME and the rc dir. */
  dir: string;

  /** The first PATH entry: where pre-existing copies sit. */
  pathBin: string;

  /** The vendors' install dir under the fixture HOME, on PATH unless the row says otherwise. */
  vendorBin: string;

  /** The Grok installer's bin dir under the fixture HOME, on PATH beside vendorBin. */
  grokBin: string;

  /** The OpenCode installer's bin dir under the fixture HOME, on PATH beside vendorBin. */
  opencodeBin: string;

  /** HOME for the run: the vendors' writes, CODEX_HOME and CLAUDE_CONFIG_DIR all sit under it. */
  home: string;

  /** The rc file the wire targets (pre-created so rcFiles picks it). */
  bashrc: string;

  /** Every installer command the run handed the fake, in order. */
  runs: InstallerCommand[];

  /** The seams: a recording fake runner, a fetch over the row's releases, the real version and (unless given) look. */
  deps: CliInstallDeps;
}

/** The unit `release` ages a published_at by. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** What a fake installer's binary answers `--version` with per landing; `nowhere` lands none. */
const LANDING_BODY: Record<Exclude<Landing, "nowhere">, (command: Command) => string> = {
  "vendor-dir": (command) => `echo "${command} 9.9.9 (fake)"`,
  unversioned: (command) => `echo "${command} (fake, no version)"`,
  broken: () => "echo boom >&2; exit 1",
};

/** The vendor knobs the planners read, cleared per fixture so every write lands under the fixture HOME: an inherited GROK_BIN_DIR would send the fake grok into a developer's real install, and a shell's npm registry would be narrated as the shell's. */
const VENDOR_KNOBS = [
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "CODEX_INSTALL_DIR",
  "PREFIX",
  "ZDOTDIR",
  "GROK_BIN_DIR",
  "GROK_HOME",
  "GROK_VERSION",
  "GROK_DEPLOYMENT_KEY",
  "TMPDIR",
  "TMP",
  "TEMP",
  "VERSION",
  "NPM_CONFIG_REGISTRY",
  "npm_config_registry",
  "OPENCODE_CONFIG_DIR",
  "GITHUB_PATH",
] as const;

/** A hand-written GitHub release row published `daysAgo` days before the run. */
function release(tag: string, daysAgo: number, flags: { prerelease?: boolean } = {}): unknown {
  return {
    tag_name: tag,
    published_at: new Date(Date.now() - daysAgo * DAY_MS).toISOString(),
    draft: false,
    prerelease: flags.prerelease ?? false,
  };
}

/** Each vendor's releases as API pages, newest first; a short page is the last one. */
const COPILOT_PAGES: unknown[][] = [
  [
    release("v1.0.99", 1),
    release("v1.0.100-1", 0, { prerelease: true }),
    release("v1.0.95", 8),
    release("v1.0.90", 20),
  ],
];

/** openai/codex's page: today's alpha first, the stable release two days behind it. */
const CODEX_PAGES: unknown[][] = [
  [
    release("rust-v0.164.0-alpha.1", 0, { prerelease: true }),
    release("rust-v0.164.0", 2),
    release("rust-v0.163.0", 9),
    release("rust-v0.160.0", 30),
  ],
];

/** A full first page of fresh alphas (openai/codex most days); the week-old stable release sits on the page after. */
const CODEX_PAGED: unknown[][] = [
  Array.from({ length: 100 }, (_, i) =>
    release(`rust-v0.165.0-alpha.${i}`, 0, { prerelease: true }),
  ),
  [release("rust-v0.163.0", 9)],
];

/** A hand-written packument for the Grok rows: `latest` 2.4.0 two days old, 2.3.9 eight days old,
 *  2.3.4 twenty; 2.4.7 is the alpha tag's build, 2.3.8-alpha.1 a suffixed one, 0.0.1 dated but
 *  unpublished. */
function grokPackument(): object {
  const at = (daysAgo: number): string => new Date(Date.now() - daysAgo * DAY_MS).toISOString();
  return {
    "dist-tags": { latest: "2.4.0", alpha: "2.4.7" },
    time: {
      created: at(60),
      modified: at(0),
      "0.0.1": at(60),
      "2.3.4": at(20),
      "2.3.8-alpha.1": at(9),
      "2.3.9": at(8),
      "2.4.0": at(2),
      "2.4.7": at(0),
    },
    versions: { "2.3.4": {}, "2.3.8-alpha.1": {}, "2.3.9": {}, "2.4.0": {}, "2.4.7": {} },
  };
}

/** A hand-written packument for the OpenCode rows: `latest` 2.4.6 two days old, 2.4.5 six, 2.4.4
 *  eight; the `dev` tag's build carries no plain version. */
function opencodePackument(): object {
  const at = (daysAgo: number): string => new Date(Date.now() - daysAgo * DAY_MS).toISOString();
  return {
    "dist-tags": { latest: "2.4.6", dev: "0.0.0-dev-9" },
    time: {
      created: at(90),
      modified: at(0),
      "2.4.4": at(8),
      "2.4.5": at(6),
      "2.4.6": at(2),
      "0.0.0-dev-9": at(0),
    },
    versions: { "2.4.4": {}, "2.4.5": {}, "2.4.6": {}, "0.0.0-dev-9": {} },
  };
}

/** The npm answers an aged row's fixture gives: the Grok packument above. */
const GROK_NPM = { "@xai-official/grok": grokPackument() };

/** The npm answers for both npm vendors. */
const NPM_PACKUMENTS = { ...GROK_NPM, "@opencode/cli": opencodePackument() };

/** The download the Grok pick must have on the fixture's host: this OS, the arch the fixture pins (x64, whatever the real probe would find under Rosetta or on Apple Silicon). */
const GROK_BUILD = `grok-2.3.9-${process.platform === "darwin" ? "macos" : "linux"}-x86_64`;

/** The file the fake Grok installer lands under ~/.grok/downloads/ and links its names to, named as the real one names its download. */
const GROK_DOWNLOAD = `grok-${process.platform === "darwin" ? "macos" : "linux"}-x86_64`;

/** The tarball the OpenCode pick must have on npm for the fixture's host: this OS, x64 with AVX2 on a glibc libc, as the fixture pins them. */
const OPENCODE_BUILD = `cli-${process.platform === "darwin" ? "darwin" : "linux"}-x64-2.4.4.tgz`;

/** The base the Grok installer reads its channel pointer and downloads from first. */
const XAI = "https://x.ai/cli";

/** What a bare `agent shell clis` takes where no shell variable pins Grok. */
const TAKE_LATEST = "take the vendor's latest instead";

/** The base the installer falls back to for both when the x.ai pointer fails. */
const GCS = "https://storage.googleapis.com/grok-build-public-artifacts/cli";

/** What a fake answers a URL with: a status (a 2xx carrying a version body, a 204 none), a thrown
 *  fetch, or a 200 whose body is a bare LF, a bare CRLF, empty, or a lone space. */
type Answer = number | "throw" | "blank" | "crlf" | "empty" | "space";

/** The response an answer stands for; a successful pointer GET carries the channel's version. */
function responseFor(answer: Answer): Promise<Response> {
  if (answer === "throw") return Promise.reject(new Error("ECONNRESET"));
  if (answer === "blank") return Promise.resolve(new Response("\n", { status: 200 }));
  if (answer === "crlf") return Promise.resolve(new Response("\r\n", { status: 200 }));
  if (answer === "empty") return Promise.resolve(new Response("", { status: 200 }));
  if (answer === "space") return Promise.resolve(new Response(" ", { status: 200 }));
  return Promise.resolve(new Response(answer === 204 ? null : "2.4.0\n", { status: answer }));
}

/** A fetch answering the npm registry's packuments from `npm` (a packument, or an HTTP status)
 *  and every other URL, the vendors' pointers and downloads and the registry's tarballs (`/-/`)
 *  among them, from `answer`; `asked` collects `METHOD url` in order. */
function webFetch(
  npm: Record<string, object | number>,
  answer: (url: URL) => Answer = () => 200,
  asked: string[] = [],
): CliInstallDeps["fetch"] {
  return (input, init) => {
    const url = new URL(input);
    asked.push(`${init?.method ?? "GET"} ${url.href}`);
    const packument = url.hostname === "registry.npmjs.org" && !url.pathname.includes("/-/");
    if (!packument) return responseFor(answer(url));
    const document = npm[decodeURIComponent(url.pathname.slice(1))] ?? 404;
    return typeof document === "number"
      ? responseFor(document)
      : Promise.resolve(Response.json(document));
  };
}

/** The requests a fake saw beyond the registry read; each line is `METHOD url`. */
function beyondRegistry(asked: readonly string[]): string[] {
  return asked.filter(
    (line) => new URL(line.slice(line.indexOf(" ") + 1)).hostname !== "registry.npmjs.org",
  );
}

/** Whether a request went to the GCS fallback rather than x.ai. */
function atGcs(url: URL): boolean {
  return url.hostname === new URL(GCS).hostname;
}

/** A look answering zstd found and gzip absent, anything else as PATH does. */
function zstdOnly(command: string, path: string): CommandLook {
  if (command === "zstd") return { kind: "found", path: "/usr/bin/zstd" };
  if (command === "gzip") return { kind: "absent" };
  return findCommand(command, path);
}

// install.ps1 takes the version its line names, else $env:GROK_VERSION (install.sh reads no such
// variable): an inherited one is the pin the proof compares with, carried off the line, which
// stays the vendor's plain one (a value re-spelled onto it could change what the vendor sees).
// --cooldown's npm pick comes first: the flag, then the environment, then latest. The pick never
// lands an alpha-channel build (2.4.7 sits above the `latest` tag), and it is announced only once
// its build is found the way the installer finds it: the channel pointer's GET at x.ai decides the
// host, then each extension the host can decode is asked with a HEAD in the script's order, GCS
// only when the pointer fails. A 404 on every extension is no build; a 5xx or a dropped request
// leaves the question open and says so.
test(
  "resolvePin carries an inherited GROK_VERSION on Windows as the pin the proof compares with while " +
    "the line stays bare, lets --cooldown override it with the newest npm version old enough whose " +
    "build x.ai serves this host, ignores it on POSIX, and skips grok with the reason when npm has " +
    "no version that old or cannot be read",
  async () => {
    const asked: string[] = [];
    const deps = { ...defaultCliInstallDeps(), fetch: webFetch(GROK_NPM, () => 200, asked) };
    const inherited = host("win32", { env: { GROK_VERSION: "2.3.4" } });
    const fromEnv = await resolvePin(GROK, null, deps, inherited);
    expect(fromEnv).toEqual({
      kind: "version",
      value: "2.3.4",
      source: "env",
      label: "GROK_VERSION=2.3.4 in this shell",
    });
    // The command: the headline carries the label, the line stays the vendor's plain one.
    const spelled = fromEnv.kind === "skipped" ? null : spelledPin(fromEnv);
    expect(spelled).toBeNull();
    const plan = planCliInstall(GROK, spelled, inherited, false);
    expect(plan.kind === "run" ? plan.command.line : null).toBe(`irm ${GROK_PS1} | iex`);
    const picked = await resolvePin(GROK, 7, deps, inherited);
    expect(picked).toEqual({
      kind: "version",
      value: "2.3.9",
      source: "cooldown",
      label: "2.3.9, the newest version at least 7 days old",
    });
    expect(picked.kind === "skipped" ? null : spelledPin(picked)).toBe("2.3.9");
    // Windows: the pointer's GET at x.ai, then the .exe HEAD; nothing at GCS while x.ai answers.
    expect(beyondRegistry(asked)).toEqual([
      `GET ${XAI}/stable`,
      `HEAD ${XAI}/grok-2.3.9-windows-x86_64.exe`,
    ]);
    expect(await resolvePin(GROK, 0, deps, inherited)).toEqual({
      kind: "version",
      value: "2.4.0",
      source: "cooldown",
      label: "2.4.0, the newest version at least 0 days old",
    });
    const latest = { kind: "latest", label: "latest" };
    expect(await resolvePin(GROK, null, deps, host("win32"))).toEqual(latest);
    expect(
      await resolvePin(GROK, null, deps, host("linux", { env: { GROK_VERSION: "2.3.4" } })),
    ).toEqual(latest);
    expect(await resolvePin(GROK, 30, deps, host("linux"))).toEqual({
      kind: "skipped",
      fallback: TAKE_LATEST,
      headline: "No @xai-official/grok version on npm is at least 30 days old; skipping Grok CLI.",
    });
    // Where GROK_VERSION pins the bare run, the advice says so instead of promising latest.
    expect(await resolvePin(GROK, 30, deps, inherited)).toEqual({
      kind: "skipped",
      fallback: "take GROK_VERSION=2.3.4 from this shell instead",
      headline: "No @xai-official/grok version on npm is at least 30 days old; skipping Grok CLI.",
    });
    const unread = { ...deps, fetch: webFetch({ "@xai-official/grok": 404 }) };
    expect(await resolvePin(GROK, 7, unread, host("linux"))).toEqual({
      kind: "skipped",
      fallback: TAKE_LATEST,
      headline:
        "Could not read @xai-official/grok's versions on npm to pick one at least 7 days old; skipping Grok CLI.",
    });
  },
);

// The build is found the way the installer finds it: the channel pointer's GET at x.ai decides
// the host, then each extension the host can decode is asked with a HEAD in the script's order,
// GCS only when the pointer fails. A 404 on every extension is no build, named; a 5xx or a
// dropped request leaves the question open and says so, never "no build".
test("the Grok build check asks the pointer's GET then HEADs in the host's decoder order at x.ai, consults GCS only when the pointer fails, names a missing build, and reports a 5xx or a dropped request as unchecked", async () => {
  const deps = { ...defaultCliInstallDeps(), fetch: webFetch(GROK_NPM) };
  // POSIX: the decoders on PATH pick the extensions asked (zstd here, no gzip); GROK_CHANNEL the pointer.
  const posixAsked: string[] = [];
  const decoders = { ...deps, fetch: webFetch(GROK_NPM, () => 200, posixAsked), look: zstdOnly };
  const mac = host("darwin", { arch: "arm64", env: { GROK_CHANNEL: "alpha" } });
  expect((await resolvePin(GROK, 7, decoders, mac)).kind).toBe("version");
  expect(beyondRegistry(posixAsked)).toEqual([
    `GET ${XAI}/alpha`,
    `HEAD ${XAI}/grok-2.3.9-macos-aarch64.zst`,
  ]);
  // Every extension 404 at x.ai while GCS has the build: no build, named; GCS not consulted.
  const windowsArm = host("win32", { arch: "arm64" });
  const gone: string[] = [];
  const noBuild = {
    ...deps,
    fetch: webFetch(
      GROK_NPM,
      (url) => (atGcs(url) || url.pathname.endsWith("/stable") ? 200 : 404),
      gone,
    ),
  };
  expect(await resolvePin(GROK, 7, noBuild, windowsArm)).toEqual({
    kind: "skipped",
    fallback: TAKE_LATEST,
    headline:
      "No grok-2.3.9-windows-aarch64 to download for Grok CLI (2.3.9, the newest version at least 7 days old); skipping Grok CLI.",
  });
  expect(beyondRegistry(gone)).toEqual([
    `GET ${XAI}/stable`,
    `HEAD ${XAI}/grok-2.3.9-windows-aarch64.exe`,
    `HEAD ${XAI}/grok-2.3.9-windows-aarch64`,
  ]);
  // A 5xx, or a request that throws, leaves the question open: could not check, never no build.
  const unchecked =
    "Could not check that grok-2.3.9-windows-aarch64 is there to download for Grok CLI (2.3.9, the newest version at least 7 days old); skipping Grok CLI.";
  const flaky = {
    ...deps,
    fetch: webFetch(GROK_NPM, (url) => (url.pathname.endsWith("/stable") ? 200 : 503)),
  };
  expect(await resolvePin(GROK, 7, flaky, windowsArm)).toEqual({
    kind: "skipped",
    fallback: TAKE_LATEST,
    headline: unchecked,
  });
  const dropped = {
    ...deps,
    fetch: webFetch(GROK_NPM, (url) =>
      url.pathname.endsWith("/stable") || atGcs(url) ? 200 : "throw",
    ),
  };
  expect(await resolvePin(GROK, 7, dropped, windowsArm)).toEqual({
    kind: "skipped",
    fallback: TAKE_LATEST,
    headline: unchecked,
  });
  // The pointer itself failing sends the installer to GCS, and the check follows it there.
  const fallback: string[] = [];
  const viaGcs = {
    ...deps,
    fetch: webFetch(GROK_NPM, (url) => (atGcs(url) ? 200 : "throw"), fallback),
  };
  expect((await resolvePin(GROK, 7, viaGcs, host("win32"))).kind).toBe("version");
  expect(beyondRegistry(fallback)).toEqual([
    `GET ${XAI}/stable`,
    `HEAD ${GCS}/grok-2.3.9-windows-x86_64.exe`,
  ]);
});

/** An answer that gives the x.ai pointer `nothing`, serves every GCS URL, and 404s the rest. */
function pointerSays(nothing: Answer): (url: URL) => Answer {
  return (url) => {
    if (url.pathname.endsWith("/stable")) return nothing;
    return atGcs(url) ? 200 : 404;
  };
}

// Each installer reads the pointer's body, not its status, and tests it its own way: bash's command
// substitution strips every trailing LF and nothing else, PowerShell tests the raw string. Nothing
// left means the fallback host. With both decoders on PATH the extensions are asked in the
// script's order.
/** A look with neither decoder on PATH, so a POSIX check asks the bare file alone. */
function noDecoders(command: string, path: string): CommandLook {
  return command === "zstd" || command === "gzip" ? { kind: "absent" } : findCommand(command, path);
}

test("the Grok build check tests the pointer's body per platform (POSIX strips trailing LFs only, Windows tests the raw string), goes to GCS on nothing and stays at x.ai otherwise, and asks the decoders' extensions in the script's order", async () => {
  const deps = { ...defaultCliInstallDeps(), fetch: webFetch(GROK_NPM), look: noDecoders };
  const xaiBuild = (at: InstallHost, name: string, asked: readonly string[]): void =>
    expect(beyondRegistry(asked), `${at.platform} ${name}`).toEqual([
      `GET ${XAI}/stable`,
      ...(at.platform === "win32"
        ? [`HEAD ${XAI}/${name}.exe`, `HEAD ${XAI}/${name}`]
        : [`HEAD ${XAI}/${name}`]),
    ]);
  const gcsBuild = (at: InstallHost, name: string, asked: readonly string[]): void =>
    expect(beyondRegistry(asked), `${at.platform} ${name}`).toEqual([
      `GET ${XAI}/stable`,
      `HEAD ${GCS}/${name}${at.platform === "win32" ? ".exe" : ""}`,
    ]);
  const rows: Array<[InstallHost, Answer, "x.ai" | "GCS"]> = [
    [host("win32"), "empty", "GCS"],
    [host("win32"), 204, "GCS"],
    [host("win32"), "blank", "x.ai"],
    [host("win32"), "space", "x.ai"],
    [host("linux"), "empty", "GCS"],
    [host("linux"), 204, "GCS"],
    [host("linux"), "blank", "GCS"],
    [host("linux"), "crlf", "x.ai"],
    [host("linux"), "space", "x.ai"],
  ];
  for (const [at, body, stays] of rows) {
    const asked: string[] = [];
    const build = `grok-2.3.9-${at.platform === "win32" ? "windows" : "linux"}-x86_64`;
    const fetch = webFetch(GROK_NPM, pointerSays(body), asked);
    const pin = await resolvePin(GROK, 7, { ...deps, fetch }, at);
    // pointerSays: x.ai builds answer 404 and GCS 200, so a pointer kept at x.ai skips and one
    // that failed finds the build at GCS.
    expect(pin.kind, `${at.platform} ${String(body)}`).toBe(
      stays === "x.ai" ? "skipped" : "version",
    );
    if (stays === "x.ai") xaiBuild(at, build, asked);
    else gcsBuild(at, build, asked);
  }
  // Both decoders on PATH: .zst first, then .gz when the first is absent, the bare file last.
  const ordered: string[] = [];
  const bothDecoders = {
    ...deps,
    fetch: webFetch(GROK_NPM, (url) => (url.pathname.endsWith(".zst") ? 404 : 200), ordered),
    look: (command: string, path: string): CommandLook =>
      command === "zstd" || command === "gzip"
        ? { kind: "found", path: `/usr/bin/${command}` }
        : findCommand(command, path),
  };
  expect((await resolvePin(GROK, 7, bothDecoders, host("linux"))).kind).toBe("version");
  expect(beyondRegistry(ordered)).toEqual([
    `GET ${XAI}/stable`,
    `HEAD ${XAI}/grok-2.3.9-linux-x86_64.zst`,
    `HEAD ${XAI}/grok-2.3.9-linux-x86_64.gz`,
  ]);
});

/** OpenCode's plan on `at`, which always runs: no refusal, no PATH lead. */
function opencodePlan(at: InstallHost): InstallerCommand {
  const plan = planCliInstall(OPENCODE, null, at, false);
  if (plan.kind !== "run") throw new Error("the OpenCode plan runs on every host");
  return plan.command;
}

/** The rc rows of OpenCode's plan, as paths: the rows at a path of the shell's, not one of OpenCode's own. */
function opencodeRcRows(at: InstallHost): string[] {
  return opencodePlan(at)
    .writes.filter((write) => !write.path.includes("opencode"))
    .map((write) => write.path);
}

/** A host's `isFile` answering yes for `present` alone. */
function rcFiles(...present: string[]): InstallHost["isFile"] {
  return (path) => present.includes(path);
}

/** The rc file the OpenCode plan names per shell and files present (the test below says the rule). */
const OPENCODE_RC_ROWS: Array<[string, InstallHost, string[]]> = [
  [
    "bash, .profile alone",
    host("linux", { env: { SHELL: "/bin/bash" }, isFile: rcFiles("/home/user/.profile") }),
    ["/home/user/.profile"],
  ],
  [
    "bash, .bash_profile before .profile",
    host("linux", {
      env: { SHELL: "/bin/bash" },
      isFile: rcFiles("/home/user/.bash_profile", "/home/user/.profile"),
    }),
    ["/home/user/.bash_profile"],
  ],
  [
    "bash under XDG_CONFIG_HOME",
    host("linux", {
      env: { SHELL: "/bin/bash", XDG_CONFIG_HOME: "/home/user/cfg" },
      isFile: rcFiles("/home/user/cfg/bash/.bashrc"),
    }),
    ["/home/user/cfg/bash/.bashrc"],
  ],
  ["bash with none", host("linux", { env: { SHELL: "/bin/bash" } }), []],
  [
    "bash with a directory named .bashrc",
    host("linux", { env: { SHELL: "/bin/bash" }, exists: rcFiles("/home/user/.bashrc") }),
    [],
  ],
  [
    "zsh with none makes .zshrc",
    host("darwin", { env: { SHELL: "/bin/zsh" } }),
    ["/home/user/.zshrc"],
  ],
  [
    "zsh under ZDOTDIR",
    host("darwin", {
      env: { SHELL: "/bin/zsh", ZDOTDIR: "/home/user/.config/zsh" },
      isFile: rcFiles("/home/user/.config/zsh/.zshenv"),
    }),
    ["/home/user/.config/zsh/.zshenv"],
  ],
  [
    "zsh through a symlinked .zshrc",
    host("linux", {
      env: { SHELL: "/usr/bin/zsh" },
      isFile: rcFiles("/home/user/.zshrc"),
      exists: (path) => path === "/home/user/.zshrc",
      realpath: (path) => (path === "/home/user/.zshrc" ? "/home/user/dotfiles/zshrc" : path),
    }),
    ["/home/user/dotfiles/zshrc"],
  ],
  [
    "fish with none makes config.fish",
    host("linux", { env: { SHELL: "/usr/bin/fish" } }),
    ["/home/user/.config/fish/config.fish"],
  ],
  [
    "fish",
    host("linux", {
      env: { SHELL: "/usr/bin/fish" },
      isFile: rcFiles("/home/user/.config/fish/config.fish"),
    }),
    ["/home/user/.config/fish/config.fish"],
  ],
  [
    "sh takes /etc/profile",
    host("linux", { env: { SHELL: "/bin/sh" }, isFile: rcFiles("/etc/profile") }),
    ["/etc/profile"],
  ],
  [
    "ksh gets no edit",
    host("linux", { env: { SHELL: "/usr/bin/ksh" }, isFile: rcFiles("/home/user/.bashrc") }),
    [],
  ],
  [
    "no SHELL takes the login shell",
    host("linux", { shell: () => "/usr/bin/zsh", isFile: rcFiles("/home/user/.zshrc") }),
    ["/home/user/.zshrc"],
  ],
  [
    "an earlier plan's .bashrc",
    host("linux", { env: { SHELL: "/bin/bash" }, planned: new Set(["/home/user/.bashrc"]) }),
    ["/home/user/.bashrc"],
  ],
  [
    "an earlier plan's .bashrc under a symlinked home, a .bash_profile present",
    host("linux", {
      env: { SHELL: "/bin/bash" },
      exists: (path) => path === "/home/user" || path === "/home/user/.bash_profile",
      isFile: rcFiles("/home/user/.bash_profile"),
      realpath: (path) => path.replace("/home/user", "/var/home/user"),
      planned: new Set(["/var/home/user/.bashrc"]),
    }),
    ["/var/home/user/.bashrc"],
  ],
];

// The OpenCode installer (https://opencode.ai/v2/install, read 2026-12-10) picks its rc file by
// `basename "$SHELL"`, which the bash it runs under fills from the login shell when the environment
// has none: the first of the shell's candidates that is a regular file, `${ZDOTDIR:-$HOME}`
// and `${XDG_CONFIG_HOME:-~/.config}` spelled in; a zsh or fish host with none gets its main file
// made; bash with none, or another shell, gets no edit. The script's `-f` is the host's isFile, so a
// file `exists` knows but `isFile` denies (a directory) is skipped as the script skips it, and a
// symlinked rc file is written through to its target. A dry run after an earlier plan takes the
// first candidate that plan may create, as conditional, the two compared as the disk lands them (a
// home under a symlinked /home).
test(
  "the OpenCode rc row is the first rc file of SHELL's (the login shell's with none) that is a regular file, under ZDOTDIR and " +
    "XDG_CONFIG_HOME, through a symlink to its target, a made ~/.zshrc or config.fish when zsh or " +
    "fish has none, nothing for bash with none or another shell, and an earlier plan's file as conditional",
  () => {
    for (const [name, at, expected] of OPENCODE_RC_ROWS) {
      expect(opencodeRcRows(at), name).toEqual(expected);
    }
  },
);

/** A hand-made tree under `dir`: ZDOTDIR links to a dotfiles dir whose .zshrc is a relative link
 *  to `target` (a regular file when `present`), on a host reading the real disk, lstat included. */
function linkedZdotdir(dir: string, target: string, present: boolean): InstallHost {
  mkdirSync(join(dir, "dotfiles", "zsh"), { recursive: true });
  mkdirSync(join(dir, ".config"), { recursive: true });
  if (present) {
    mkdirSync(dirname(join(dir, "dotfiles", "zsh", target)), { recursive: true });
    writeFileSync(join(dir, "dotfiles", "zsh", target), "");
  }
  symlinkSync(target, join(dir, "dotfiles", "zsh", ".zshrc"));
  symlinkSync(join(dir, "dotfiles", "zsh"), join(dir, ".config", "zsh"));
  return host("linux", {
    home: dir,
    env: { SHELL: "/bin/zsh", ZDOTDIR: join(dir, ".config", "zsh") },
    exists: existsSync,
    entry: currentHost().entry,
    isFile: (path) => existsSync(path) && statSync(path).isFile(),
    realpath: realpathSync,
  });
}

/** The rc rows of the OpenCode plan on `at`, by file name: the temp dir's own path may hold the word opencode. */
function zshrcRows(at: InstallHost): string[] {
  return opencodePlan(at)
    .writes.map((write) => write.path)
    .filter((path) => path.endsWith("zshrc"));
}

// The script's `>>` goes through the kernel, which resolves a relative link against the real path
// of the link's own directory: a `.zshrc` linking into a sibling dir lands there whether the target
// is present (the rc row, the whole chain resolved) or missing (the made row, the target beside the
// link's real directory), never under the ZDOTDIR spelling, where no such file is.
test.skipIf(process.platform === "win32")(
  "the OpenCode rc row under a linked ZDOTDIR names the file the kernel resolves a relative .zshrc link to, its target present or missing",
  () => {
    let dir = tempDir("copilot-setup-rc-links-");
    try {
      const present = linkedZdotdir(join(dir, "present"), join("..", "shared", "zshrc"), true);
      expect(zshrcRows(present)).toEqual([
        join(realpathSync(dir), "present", "dotfiles", "shared", "zshrc"),
      ]);
      const missing = linkedZdotdir(join(dir, "missing"), join("..", "common.zshrc"), false);
      expect(zshrcRows(missing)).toEqual([
        join(realpathSync(dir), "missing", "dotfiles", "common.zshrc"),
      ]);
    } finally {
      dir = removeDir(dir);
    }
  },
);

// The OpenCode write table per platform, as the script (lines 353-417, 428-524) and the binary's
// first run (opencode 2.5.1, scratch home, 2026-12-10) land them: the staging dir under the
// script's ${TMPDIR:-/tmp}, the binary and the shim in the fixed ~/.opencode/bin, the rc row,
// under GitHub Actions the GITHUB_PATH append, then the binary's roots under the XDG homes
// (OPENCODE_CONFIG_DIR over the config one), its logger's lock dir beside its log, and its own dir
// under the runtime's temp dir, which is node's os.tmpdir rule (TMP counts, the script's TMPDIR
// read does not); on Windows copilot-env's steps stage under that runtime dir, then the copy, the
// cmd shim, the User PATH, the append, and the same roots under the profile.
test(
  "the OpenCode writes follow TMPDIR for the staging dir, the runtime's temp dir for the binary's " +
    "own, the XDG homes and OPENCODE_CONFIG_DIR, GITHUB_PATH under Actions, and the profile on " +
    "Windows, in landing order",
  () => {
    const paths = (at: InstallHost): string[] => opencodePlan(at).writes.map((write) => write.path);
    const linux = host("linux", {
      tmpdir: "/scratch",
      env: {
        SHELL: "/bin/bash",
        TMP: "/scratch",
        XDG_DATA_HOME: "/data",
        XDG_CACHE_HOME: "/cache",
        OPENCODE_CONFIG_DIR: "/cfg/oc",
        XDG_STATE_HOME: "/state",
        GITHUB_ACTIONS: "true",
        GITHUB_PATH: "/runner/add_path",
      },
    });
    expect(paths(linux)).toEqual([
      "/tmp/opencode_install_<pid>/",
      "/home/user/.opencode/bin/opencode",
      "/home/user/.opencode/bin/opencode2",
      "/runner/add_path",
      "/data/opencode/log/opencode.log",
      "/data/opencode/log/opencode.log.trim/",
      "/data/opencode/repos/",
      "/cache/opencode/bin/",
      "/cfg/oc/",
      "/state/opencode/",
      "/scratch/opencode/",
    ]);
    // GITHUB_ACTIONS without GITHUB_PATH appends nowhere; the defaults sit under the home.
    expect(paths(host("darwin", { env: { GITHUB_ACTIONS: "true" } }))).toEqual([
      "/tmp/opencode_install_<pid>/",
      "/home/user/.opencode/bin/opencode",
      "/home/user/.opencode/bin/opencode2",
      "/home/user/.local/share/opencode/log/opencode.log",
      "/home/user/.local/share/opencode/log/opencode.log.trim/",
      "/home/user/.local/share/opencode/repos/",
      "/home/user/.cache/opencode/bin/",
      "/home/user/.config/opencode/",
      "/home/user/.local/state/opencode/",
      "/tmp/opencode/",
    ]);
    const windows = opencodePlan(
      host("win32", { env: { GITHUB_ACTIONS: "true", GITHUB_PATH: "D:\\a\\_temp\\add_path" } }),
    );
    expect(windows.writes.map((write) => [write.kind, write.path])).toEqual([
      ["file", "C:\\Users\\user\\AppData\\Local\\Temp\\opencode_install_<pid>\\"],
      ["file", "C:\\Users\\user\\.opencode\\bin\\opencode.exe"],
      ["file", "C:\\Users\\user\\.opencode\\bin\\opencode2.cmd"],
      ["value", "HKCU\\Environment\\Path"],
      ["file", "D:\\a\\_temp\\add_path"],
      ["file", "C:\\Users\\user\\.local\\share\\opencode\\log\\opencode.log"],
      ["file", "C:\\Users\\user\\.local\\share\\opencode\\log\\opencode.log.trim\\"],
      ["file", "C:\\Users\\user\\.local\\share\\opencode\\repos\\"],
      ["file", "C:\\Users\\user\\.cache\\opencode\\bin\\"],
      ["file", "C:\\Users\\user\\.config\\opencode\\"],
      ["file", "C:\\Users\\user\\.local\\state\\opencode\\"],
      ["file", "C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\"],
    ]);
  },
);

// The OpenCode script reads `VERSION` when its line names none (line 31), on either OS through
// copilot-env's Windows steps too: an inherited one is the pin the proof compares with, carried
// off the line. --cooldown's npm pick comes first, and it is announced only once this host's
// tarball answers a HEAD, the build spelled as the script spells it: `-baseline` without AVX2,
// `-musl` on musl, `darwin-arm64` on Apple Silicon, `windows-x64` whatever the CPU (copilot-env's
// steps download no baseline build); a pinned install reads no version pointer, so nothing but
// the registry is asked, and a 404 on the tarball is no build.
test(
  "resolvePin carries an inherited VERSION for OpenCode on both platforms with the line bare, lets " +
    "--cooldown override it once the host's npm tarball answers a HEAD with no pointer asked, spells " +
    "the baseline, musl, and arm64 builds as the script does, and skips opencode naming the tarball " +
    "when npm holds none",
  async () => {
    const asked: string[] = [];
    const deps = { ...defaultCliInstallDeps(), fetch: webFetch(NPM_PACKUMENTS, () => 200, asked) };
    for (const platform of ["linux", "win32"] as const) {
      const inherited = host(platform, { env: { VERSION: "2.4.5" } });
      const fromEnv = await resolvePin(OPENCODE, null, deps, inherited);
      expect(fromEnv, platform).toMatchObject({ kind: "version", value: "2.4.5" });
      const spelled = fromEnv.kind === "skipped" ? null : spelledPin(fromEnv);
      const plan = planCliInstall(OPENCODE, spelled, inherited, false);
      expect(plan.kind === "run" ? plan.command.line : null, platform).toBe(
        opencodePlan(host(platform)).line,
      );
    }
    expect(
      await resolvePin(OPENCODE, 7, deps, host("linux", { env: { VERSION: "2.4.5" } })),
    ).toMatchObject({ kind: "version", value: "2.4.4" });
    expect(beyondRegistry(asked)).toEqual([]);
    expect(asked.filter((line) => line.startsWith("HEAD "))).toEqual([
      "HEAD https://registry.npmjs.org/@opencode/cli-linux-x64/-/cli-linux-x64-2.4.4.tgz",
    ]);
    const builds: Array<[string, InstallHost, string]> = [
      ["baseline", host("linux", { avx2: () => false }), "linux-x64-baseline"],
      ["musl", host("linux", { musl: () => true }), "linux-x64-musl"],
      [
        "baseline musl",
        host("linux", { avx2: () => false, musl: () => true }),
        "linux-x64-baseline-musl",
      ],
      ["apple silicon", host("darwin", { arch: "arm64", avx2: () => false }), "darwin-arm64"],
      ["intel mac without avx2", host("darwin", { avx2: () => false }), "darwin-x64-baseline"],
      ["windows arm64", host("win32", { arch: "arm64" }), "windows-arm64"],
      ["windows without avx2", host("win32", { avx2: () => false }), "windows-x64"],
    ];
    for (const [name, at, target] of builds) {
      const heads: string[] = [];
      const picked = await resolvePin(
        OPENCODE,
        7,
        { ...deps, fetch: webFetch(NPM_PACKUMENTS, () => 200, heads) },
        at,
      );
      expect(picked.kind, name).toBe("version");
      expect(
        heads.filter((line) => line.startsWith("HEAD ")),
        name,
      ).toEqual([
        `HEAD https://registry.npmjs.org/@opencode/cli-${target}/-/cli-${target}-2.4.4.tgz`,
      ]);
    }
    const missing = {
      ...deps,
      fetch: webFetch(NPM_PACKUMENTS, (url) => (url.pathname.includes("/-/") ? 404 : 200)),
    };
    const skipped = await resolvePin(OPENCODE, 7, missing, host("linux"));
    expect(skipped.kind).toBe("skipped");
    expect(skipped.kind === "skipped" ? skipped.headline : "").toContain(
      "No cli-linux-x64-2.4.4.tgz",
    );
  },
);

/** A host whose npm answers `url` for `npm config get registry`, or whose ~/.npmrc names it (`via`). */
function configured(
  url: string,
  via: "npm" | "npmrc" = "npm",
): InstallHost["npmConfiguredRegistry"] {
  return () => ({ url, via });
}

/** What the OpenCode plan decides per host (the test below says the rule): the registry, and the child's variables over this process's. */
const OPENCODE_REGISTRY_ROWS: Array<
  [string, InstallHost, InstallerNpmRegistry, Record<string, string>]
> = [
  [
    "NPM_CONFIG_REGISTRY in the shell, ahead of npm's configuration, its slashes stripped",
    host("linux", {
      env: { NPM_CONFIG_REGISTRY: "https://shell.example.com//" },
      npmConfiguredRegistry: configured("https://npm.example.com/"),
    }),
    { source: "shell", variable: "NPM_CONFIG_REGISTRY", url: "https://shell.example.com" },
    { HOME: "/home/user" },
  ],
  [
    "npm_config_registry in the shell, the second name the script reads",
    host("linux", {
      env: { npm_config_registry: "http://mirror.example.com" },
      npmConfiguredRegistry: configured("https://npm.example.com/"),
    }),
    { source: "shell", variable: "npm_config_registry", url: "http://mirror.example.com" },
    { HOME: "/home/user" },
  ],
  [
    "NPM_CONFIG_REGISTRY ahead of npm_config_registry",
    host("linux", {
      env: {
        NPM_CONFIG_REGISTRY: "https://shell.example.com",
        npm_config_registry: "http://mirror.example.com",
      },
    }),
    { source: "shell", variable: "NPM_CONFIG_REGISTRY", url: "https://shell.example.com" },
    { HOME: "/home/user" },
  ],
  [
    "an empty NPM_CONFIG_REGISTRY is unset, as the script's colon-dash default reads it",
    host("linux", {
      env: { NPM_CONFIG_REGISTRY: "" },
      npmConfiguredRegistry: configured("https://npm.example.com/"),
    }),
    { source: "configured", via: "npm", url: "https://npm.example.com" },
    { HOME: "/home/user", NPM_CONFIG_REGISTRY: "https://npm.example.com" },
  ],
  [
    "a shell value that is no http(s) URL is the script's default, the variable named as ignored",
    host("linux", {
      env: { NPM_CONFIG_REGISTRY: "npm.example.com" },
      npmConfiguredRegistry: configured("https://npm.example.com/"),
    }),
    { source: "default", ignored: "NPM_CONFIG_REGISTRY", url: "https://registry.npmjs.org" },
    { HOME: "/home/user" },
  ],
  [
    "a shell value with a leading space is no URL to the script either, so it is not trimmed",
    host("linux", { env: { NPM_CONFIG_REGISTRY: " https://shell.example.com/" } }),
    { source: "default", ignored: "NPM_CONFIG_REGISTRY", url: "https://registry.npmjs.org" },
    { HOME: "/home/user" },
  ],
  [
    "npm's configured registry, handed as NPM_CONFIG_REGISTRY",
    host("linux", { npmConfiguredRegistry: configured("https://npm.example.com/") }),
    { source: "configured", via: "npm", url: "https://npm.example.com" },
    { HOME: "/home/user", NPM_CONFIG_REGISTRY: "https://npm.example.com" },
  ],
  [
    "~/.npmrc's registry, with npm answering none",
    host("linux", { npmConfiguredRegistry: configured("https://npmrc.example.com/", "npmrc") }),
    { source: "configured", via: "npmrc", url: "https://npmrc.example.com" },
    { HOME: "/home/user", NPM_CONFIG_REGISTRY: "https://npmrc.example.com" },
  ],
  [
    "nothing named or configured is the script's default, with nothing handed over",
    host("darwin"),
    { source: "default", ignored: null, url: "https://registry.npmjs.org" },
    { HOME: "/home/user" },
  ],
  [
    "Windows: the same rule, over USERPROFILE",
    host("win32", { npmConfiguredRegistry: configured("https://npm.example.com/") }),
    { source: "configured", via: "npm", url: "https://npm.example.com" },
    { USERPROFILE: "C:\\Users\\user", NPM_CONFIG_REGISTRY: "https://npm.example.com" },
  ],
];

// The OpenCode installer (https://opencode.ai/v2/install, read 2027-01-02, lines 217-234) takes
// its registry from NPM_CONFIG_REGISTRY, then npm_config_registry, trailing slashes stripped and
// nothing else, a value that is no http(s) URL replaced by its default, and reads no npmrc. Where
// that default did not answer while npm's configured registry did, `agent shell clis` warned
// "Could not install OpenCode CLI (the installer exited 1)" (2027-01-02). The plan's hand-over,
// the cooldown's HEAD, and the Windows steps must agree on one registry.
test("the OpenCode plan hands its installer the shell's registry variable as it is, else npm's configured registry as NPM_CONFIG_REGISTRY in the child's env, else nothing; the --cooldown HEAD asks the same, and the Windows steps build the download from the same variable", async () => {
  for (const [name, at, registry, env] of OPENCODE_REGISTRY_ROWS) {
    const command = opencodePlan(at);
    expect({ registry: command.registry, env: command.env }, name).toEqual({ registry, env });
    // The Windows steps build the download from the variable the plan hands over, never from a
    // registry spelled into the line.
    if (at.platform === "win32") {
      expect(command.line, name).toContain("$r = $env:NPM_CONFIG_REGISTRY");
      expect(/-Uri \(([^)]*)\)/.exec(command.line)?.[1], name).toMatch(/^\$r \+ /);
    }
  }

  const heads = async (at: InstallHost): Promise<string[]> => {
    const asked: string[] = [];
    const deps = { ...defaultCliInstallDeps(), fetch: webFetch(NPM_PACKUMENTS, () => 200, asked) };
    const pin = await resolvePin(OPENCODE, 7, deps, at);
    expect(pin.kind).toBe("version");
    return asked.filter((line) => line.startsWith("HEAD "));
  };
  const npm = configured("https://npm.example.com/");
  expect(await heads(host("linux", { npmConfiguredRegistry: npm }))).toEqual([
    "HEAD https://npm.example.com/@opencode/cli-linux-x64/-/cli-linux-x64-2.4.4.tgz",
  ]);
  expect(await heads(host("win32", { npmConfiguredRegistry: npm }))).toEqual([
    "HEAD https://npm.example.com/@opencode/cli-windows-x64/-/cli-windows-x64-2.4.4.tgz",
  ]);
  expect(await heads(host("linux", { env: { NPM_CONFIG_REGISTRY: "npm.example.com" } }))).toEqual([
    "HEAD https://registry.npmjs.org/@opencode/cli-linux-x64/-/cli-linux-x64-2.4.4.tgz",
  ]);
});

/** The two narration arms whose URL the user did not type, each over a hand-written registry with a credential in it, and the line the run prints. */
const REGISTRY_EVIDENCE_ROWS: Array<[InstallerNpmRegistry, string]> = [
  [
    {
      source: "shell",
      variable: "npm_config_registry",
      url: "https://example-user:secret@shell.example.com/npm",
    },
    "downloads from https://shell.example.com/npm, the npm registry npm_config_registry names in this shell",
  ],
  [
    { source: "configured", via: "npmrc", url: "https://example-user:secret@npmrc.example.com" },
    "downloads from https://npmrc.example.com/, the npm registry ~/.npmrc names (npm answered none), handed to it as NPM_CONFIG_REGISTRY",
  ],
];

// A registry URL can carry a credential (an npmrc may hold `https://user:secret@host/`), and the
// narration is printed where anyone may read it: the destination alone survives, as displayUrl
// shows one (https://url.spec.whatwg.org/: origin and pathname carry no userinfo).
test("registryEvidence prints the registry's destination and never a credential its URL carries", () => {
  for (const [registry, line] of REGISTRY_EVIDENCE_ROWS) {
    expect(registryEvidence(registry), registry.source).toEqual([line]);
  }
});

/**
 * Nothing real may satisfy a look: PATH holds the fixture bin (`sh` for the shims plus any
 * pre-existing copies) and the vendors' install dirs under the fixture HOME; SHELL is bash and
 * CODEX_HOME the fixture's so the vendors' write picks are known; the rc seam targets a fresh dir.
 * Every vendor knob the planners read is cleared (VENDOR_KNOBS), so the fixture writes under its
 * scratch HOME alone.
 */
interface FixtureOpts {
  /** Where each CLI's installer leaves its binary; "vendor-dir" when absent. */
  lands?: Partial<Record<Command, Landing>>;

  /** CLIs whose installer exits 1. */
  fails?: readonly Command[];

  /** Copies already on PATH (ahead of the vendors' dir) before the run. */
  preinstalled?: readonly Command[];

  /** Copies already on PATH whose `--version` exits 1. */
  brokenOnPath?: readonly Command[];

  /** The vendors' install dir is NOT on PATH: a fresh host whose installer edit lands in new shells. */
  vendorOffPath?: boolean;

  /** A ~/.bashrc already in the fixture HOME: the rows the ledger and the plan name for it compare exactly, an edit of a file that exists carrying no conditional clause. */
  homeRc?: boolean;

  /** `owner/name` -> its release pages, or the HTTP status its lookup answers. */
  releases?: Record<string, unknown[][] | number>;

  /** An npm package -> its packument, or the HTTP status the registry answers. */
  npm?: Record<string, object | number>;

  /** The status the vendors' download URLs answer a HEAD with (x.ai's for a Grok pick); 200 unless the row says otherwise. */
  artifacts?: number;

  /** GROK_BIN_DIR pointed at the vendors' dir, where a fake copilot-env `agent` launcher already sits, or a real dangling `agent` symlink. */
  grokBinDir?: "launcher-dir" | "dangling-link";

  /** The fake Grok installer leaves a regular file of someone else's named `agent` beside its grok and gork links: no real run reaches that state (the refusal keeps such a file out beforehand), so the removal's own guard is the subject. */
  foreignGrokAgent?: boolean;

  /** The PATH look, where a row needs an answer no POSIX PATH can give (a `.cmd` shim). */
  look?: CliInstallDeps["look"];
}

/** An `sh` script at `dest` answering `--version` with `body`, the fake binary every landing is. */
function shim(dest: string, body = `echo "${basename(dest)} 9.9.9 (fake)"`): void {
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, `#!/bin/sh\n${body}\n`);
  chmodSync(dest, 0o755);
}

/** The fake installer's landing for `command`: the binary where the vendor's script puts it, by
 *  the fixture's own reckoning (~/.local/bin for most, ~/.opencode/bin for OpenCode), bar the Grok
 *  script, which lands one download under ~/.grok/downloads and links its three names in
 *  ~/.grok/bin to it. */
function landFake(
  opts: FixtureOpts,
  command: InstallerCommand,
  dirs: { home: string; vendorBin: string; grokBin: string },
): InstallerResult {
  if (opts.fails?.includes(command.cli)) return { status: 1 };
  const landing = opts.lands?.[command.cli] ?? "vendor-dir";
  if (landing === "nowhere") return { status: 0 };

  const body = LANDING_BODY[landing](command.cli);
  if (command.cli === "opencode") {
    shim(join(dirs.home, ".opencode", "bin", "opencode"), body);
    return { status: 0 };
  }
  if (command.cli !== "grok") {
    shim(join(dirs.vendorBin, command.cli), body);
    return { status: 0 };
  }

  const download = join(dirs.home, ".grok", "downloads", GROK_DOWNLOAD);
  shim(download, body);
  for (const name of GROK_LINK_NAMES) {
    if (name === "agent" && opts.foreignGrokAgent) {
      shim(join(dirs.grokBin, name), 'echo "copilot-env launcher"');
      continue;
    }
    symlinkSync(download, join(dirs.grokBin, name));
  }
  return { status: 0 };
}

/** A fetch answering api.github.com from `releases` (pages, or an HTTP status) and every other URL from `elsewhere`. */
function githubFetch(
  releases: Record<string, unknown[][] | number>,
  elsewhere: CliInstallDeps["fetch"],
): CliInstallDeps["fetch"] {
  return (input) => {
    const url = new URL(input);
    if (url.hostname !== "api.github.com") return elsewhere(input);
    const repo = Object.keys(releases).find((name) => url.pathname.includes(`/repos/${name}/`));
    const answer = repo === undefined ? 404 : (releases[repo] ?? 404);
    if (typeof answer === "number") return Promise.resolve(new Response("", { status: answer }));
    const page = Number(url.searchParams.get("page"));
    return Promise.resolve(Response.json(answer[page - 1] ?? []));
  };
}

function stageFixture(opts: FixtureOpts): Fixture {
  // The real path: the ledger's file rows are physical (canonicalWrites), so the rows below compare
  // at it, under macOS's /private and a symlinked suite root alike.
  const dir = realpathSync.native(tempDir("copilot-setup-clis-"));
  const pathBin = join(dir, "path-bin");
  const home = join(dir, "home");
  const vendorBin = join(home, ".local", "bin");
  const grokBin = join(home, ".grok", "bin");
  const opencodeBin = join(home, ".opencode", "bin");
  const rcDir = join(dir, "rc");
  for (const d of [pathBin, vendorBin, grokBin, opencodeBin, rcDir]) {
    mkdirSync(d, { recursive: true });
  }
  const bashrc = join(rcDir, ".bashrc");
  writeFileSync(bashrc, "");
  if (opts.homeRc) writeFileSync(join(home, ".bashrc"), "");
  symlinkSync("/bin/sh", join(pathBin, "sh"));
  for (const command of opts.preinstalled ?? []) shim(join(pathBin, command));
  for (const command of opts.brokenOnPath ?? [])
    shim(join(pathBin, command), "echo boom >&2; exit 1");

  process.env.PATH = opts.vendorOffPath
    ? pathBin
    : [pathBin, vendorBin, grokBin, opencodeBin].join(":");
  process.env.HOME = home;
  process.env.SHELL = "/bin/bash";
  for (const name of VENDOR_KNOBS) delete process.env[name];
  if (opts.grokBinDir !== undefined) process.env.GROK_BIN_DIR = vendorBin;
  if (opts.grokBinDir === "launcher-dir")
    shim(join(vendorBin, "agent"), 'echo "copilot-env launcher"');
  if (opts.grokBinDir === "dangling-link") {
    symlinkSync(join(vendorBin, "nowhere"), join(vendorBin, "agent"));
  }
  // The Codex installer reads CODEX_HOME for its package tree; the suite exports one, so the
  // fixture pins the home's own.
  process.env.CODEX_HOME = join(home, ".codex");
  // The Claude installer reads CLAUDE_CONFIG_DIR (the suite points it at its sandbox): the
  // fixture pins it under its home.
  process.env.CLAUDE_CONFIG_DIR = join(home, ".claude");
  process.env[CI_RC_DIR_ENV] = rcDir;

  const runs: InstallerCommand[] = [];
  const real = defaultCliInstallDeps();
  // The real host with its arch, AVX2, libc, and temp dir pinned: the build and the rows never
  // depend on a probe or on this process's TMP and TEMP. The runtime's temp dir is its own, apart
  // from the /tmp the installers stage under, so the two rows are pinned apart. npm's answer is
  // pinned too, so OpenCode's registry line and the variable its run is handed never depend on
  // the machine's npm or its ~/.npmrc.
  const host = (): InstallHost => ({
    ...currentHost(),
    arch: "x64",
    avx2: () => true,
    musl: () => false,
    tmpdir: join(dir, "tmp"),
    npmConfiguredRegistry: () => ({ url: `${FIXTURE_NPM_REGISTRY}/`, via: "npm" }),
  });
  const deps: CliInstallDeps = {
    run(command) {
      runs.push(command);
      return landFake(opts, command, { home, vendorBin, grokBin });
    },
    fetch: githubFetch(
      opts.releases ?? {},
      webFetch(opts.npm ?? {}, () => opts.artifacts ?? 200),
    ),
    look: opts.look ?? real.look,
    version: real.version,
    host,
  };
  return { dir, pathBin, vendorBin, grokBin, opencodeBin, home, bashrc, runs, deps };
}

/** The keys a row's own snapshot restores: PATH and SHELL as stageFixture rewrites them, the homes it pins, the knobs it clears. */
const CLI_ENV_EXTRAS = [
  "PATH",
  "Path",
  "SHELL",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  ...VENDOR_KNOBS,
] as const;

/** The Codex installer's bash profile pick on this platform (pick_profile in its install.sh). */
const CODEX_BASH_PROFILE = process.platform === "darwin" ? ".bash_profile" : ".bashrc";

/** The registry the fixture's npm answers `npm config get registry` with, slash stripped as the plan hands it over. */
const FIXTURE_NPM_REGISTRY = "https://npm.example.com";

/** The OS temp dir the OpenCode installer stages its directory under, at its real path: the ledger names a row under the real path of its directory, and macOS's `/tmp` is a symlink to `/private/tmp`. */
const REAL_TMP = process.platform === "win32" ? "/tmp" : realpathSync.native("/tmp");

interface CliInstallRow {
  /** The case, as the failure names it. */
  name: string;

  /** The fixture's landings, failures, copies on PATH, and web answers. */
  opts: Parameters<typeof stageFixture>[0];

  /** The `agent shell` arguments. */
  args: Parameters<typeof runShell>[0];

  /** Lines the run's output must carry. */
  lines: (fixture: Fixture) => readonly string[];

  /** Plan rows a dry run must carry once each, under its header. */
  plan?: (fixture: Fixture) => readonly string[];

  /** What the run left on disk beyond the rc file and the config, where a row changes it. */
  disk?: (fixture: Fixture) => void;

  /** Lines the run's output must not carry. */
  never: readonly string[];

  /** The installer lines handed to the fake runner, in order. */
  runs: readonly string[];

  /** Whether the launchers key reads true afterwards. */
  launchers: boolean;

  /** Whether the shell block landed in the rc file. */
  wired: boolean;
}

const CLI_INSTALL_ROWS: readonly CliInstallRow[] = [
  {
    name: "the plain run installs each CLI through its vendor's installer, names its writes on the ledger first, proves it with --version at the vendor's path, turns the launchers on, and wires the shell",
    opts: {},
    args: { clis: INSTALL },
    lines: (f) => [
      "Installing Claude Code CLI (latest) through its vendor's installer ...",
      `runs: curl -fsSL ${CLAUDE_SH} | bash`,
      `runs: curl -fsSL ${OPENCODE_SH} | bash`,
      `downloads from ${FIXTURE_NPM_REGISTRY}/, the npm registry npm is configured for (npm config get registry), handed to it as NPM_CONFIG_REGISTRY`,
      `linked -> ${join(f.vendorBin, "claude")} (to ${join(f.home, ".local", "share", "claude", "versions")}/<version>, by the Claude Code CLI installer)`,
      `created -> ${join(f.home, ".local", "share", "claude")}/ (each version it downloads, by the Claude Code CLI installer)`,
      `created -> ${join(f.home, ".local", "state", "claude")}/ (a lock it takes and releases, in a locks/ directory made once, by the Claude Code CLI installer)`,
      `created -> ${join(f.home, ".cache", "claude")}/ (staged downloads, in a staging/ directory made once, by the Claude Code CLI installer)`,
      `created -> ${join(f.home, ".claude", "downloads")}/ (a download it removes again, by the Claude Code CLI installer)`,
      `created -> ${join(f.home, ".claude", ".claude.json")} (the install method it records, when not recorded yet, by the Claude Code CLI installer)`,
      "deleted -> /<npm prefix>/lib/node_modules/@anthropic-ai/claude-code/ (an older npm copy, when npm holds one, by the Claude Code CLI installer)",
      "deleted -> /<npm prefix>/bin/claude (the older npm copy's launcher, when npm holds one, by the Claude Code CLI installer)",
      `created -> ${join(f.vendorBin, "copilot")} (by the GitHub Copilot CLI installer)`,
      `created -> ${join(f.home, ".profile")} (a PATH line it offers to append when its directory is not on PATH, by the GitHub Copilot CLI installer)`,
      `linked -> ${join(f.vendorBin, "codex")} (to ${join(f.home, ".codex", "packages", "standalone", "current", "bin", "codex")}, by the Codex CLI installer)`,
      `created -> ${join(f.home, ".codex", "packages", "standalone")}/ (by the Codex CLI installer)`,
      `created -> ${join(f.home, CODEX_BASH_PROFILE)} (a PATH block it appends when its directory is not on PATH, by the Codex CLI installer)`,
      `created -> ${join(f.vendorBin, "agy")} (by the Antigravity CLI installer)`,
      `created -> ${join(f.home, ".cache", "antigravity", "staging")}/ (a download it removes again, by the Antigravity CLI installer)`,
      `rewritten -> /tmp/ (a compressed download and its chunk directory, removed again${process.platform === "darwin" ? " (on macOS, the per-user temp dir mktemp picks)" : ""}, by the Grok CLI installer)`,
      `created -> ${join(f.home, ".grok", "downloads")}/ (the binary, and the .tmp.<pid> it is renamed from, by the Grok CLI installer)`,
      `created -> ${join(f.home, ".grok", "docs")}/ (its user guide, written by the binary when the installer runs it, by the Grok CLI installer)`,
      `linked -> ${join(f.grokBin, "grok")} (to ${join(f.home, ".grok", "downloads", "grok-<platform>")}, by the Grok CLI installer)`,
      `linked -> ${join(f.grokBin, "agent")} (to ${join(f.home, ".grok", "downloads", "grok-<platform>")}, its second name, by the Grok CLI installer)`,
      `linked -> ${join(f.grokBin, "gork")} (to ${join(f.home, ".grok", "downloads", "grok-<platform>")}, its third name, from a build that knows it, by the Grok CLI installer)`,
      `created -> ${join(f.home, ".grok", "completions")}/ (its bash and zsh completions, by the Grok CLI installer)`,
      `created -> ${join(f.home, ".config", "fish", "completions", "grok.fish")} (its fish completions, gork.fish beside it, by the Grok CLI installer)`,
      `created -> ${join(f.home, ".grok", "config.toml")} (the [cli] block it owns: the installer, and the channel when it is alpha or enterprise; the file made, by the Grok CLI installer)`,
      // One line per installer's row: on Linux Codex's row named ~/.bashrc already, and grok's
      // append to it is named all the same.
      `created -> ${join(f.home, ".bashrc")} (a PATH and completions block it appends, by the Grok CLI installer)`,
      // copilot-env's own line lands through the seam once the installer ran, before the proof.
      `deleted -> ${join(f.grokBin, "agent")} (grok's second name, the same as copilot-env's agent; copilot-env removes it, by copilot-env)`,
      // OpenCode's rows: the bash fixture HOME holds no rc file, so no PATH line is planned; the
      // binary's own first-run writes follow the installer's.
      `created -> ${REAL_TMP}/opencode_install_<pid>/ (the npm tarball and the package it unpacks, removed again, by the OpenCode CLI installer)`,
      `created -> ${join(f.opencodeBin, "opencode")} (the tarball's opencode, moved into place, by the OpenCode CLI installer)`,
      `created -> ${join(f.opencodeBin, "opencode2")} (its second name, a #!/bin/sh exec of opencode; an older opencode2, opencode2.exe, or opencode2.cmd removed first, by the OpenCode CLI installer)`,
      `created -> ${join(f.home, ".local", "share", "opencode", "log", "opencode.log")} (its log, by the OpenCode CLI's first run)`,
      `created -> ${join(f.home, ".local", "share", "opencode", "log", "opencode.log.trim")}/ (a lock dir its logger makes and removes again, by the OpenCode CLI's first run)`,
      `created -> ${join(f.home, ".local", "share", "opencode", "repos")}/ (empty, by the OpenCode CLI's first run)`,
      `created -> ${join(f.home, ".cache", "opencode", "bin")}/ (empty, by the OpenCode CLI's first run)`,
      `created -> ${join(f.home, ".config", "opencode")}/ (empty, by the OpenCode CLI's first run)`,
      `created -> ${join(f.home, ".local", "state", "opencode")}/ (empty, by the OpenCode CLI's first run)`,
      `created -> ${join(f.dir, "tmp", "opencode")}/ (a temp dir of its own, left empty, by the OpenCode CLI's first run)`,
      `Claude Code CLI: claude 9.9.9 (fake) (${join(f.vendorBin, "claude")}).`,
      `GitHub Copilot CLI: copilot 9.9.9 (fake) (${join(f.vendorBin, "copilot")}).`,
      `Codex CLI: codex 9.9.9 (fake) (${join(f.vendorBin, "codex")}).`,
      `Antigravity CLI: agy 9.9.9 (fake) (${join(f.vendorBin, "agy")}).`,
      `Grok CLI: grok 9.9.9 (fake) (${join(f.grokBin, "grok")}).`,
      `OpenCode CLI: opencode 9.9.9 (fake) (${join(f.opencodeBin, "opencode")}).`,
      "Set shell.launchers to true (`shell clis` turns the launchers on).",
      "Launchers: enabled (the shell.launchers config key)",
    ],
    // Grok's bin dir keeps grok and gork; agent, the name copilot-env's own CLI answers to, is gone.
    disk: (f) => {
      expect(readdirSync(f.grokBin).sort()).toEqual(["gork", "grok"]);
    },
    never: ["Could not", "shadows", "would write", "a PATH line it appends"],
    runs: LATEST_POSIX_LINES,
    launchers: true,
    wired: true,
  },
  {
    // The removal's own guard, past the refusal (which keeps a foreign agent out of the bin dir
    // before the installer runs): a regular file under that name is nobody's link, so it stays,
    // and no ledger line claims it went (pinned by the line's detail, which no other row carries).
    name: "copilot-env removes only Grok's own agent link: a file of someone else's under that name stays beside grok and gork, with no deleted line of its own",
    opts: { foreignGrokAgent: true },
    args: { clis: INSTALL },
    lines: (f) => [`Grok CLI: grok 9.9.9 (fake) (${join(f.grokBin, "grok")}).`],
    disk: (f) => {
      expect(readdirSync(f.grokBin).sort()).toEqual(["agent", "gork", "grok"]);
      expect(readFileSync(join(f.grokBin, "agent"), "utf8")).toContain("copilot-env launcher");
    },
    never: ["Could not", "copilot-env removes it"],
    runs: LATEST_POSIX_LINES,
    launchers: true,
    wired: true,
  },
  {
    name: "--no-rc installs every CLI and turns the launchers on, and writes no rc file: the block is the user's to source elsewhere",
    opts: {},
    args: { clis: INSTALL, noRc: true },
    lines: (f) => [
      `Antigravity CLI: agy 9.9.9 (fake) (${join(f.vendorBin, "agy")}).`,
      `Grok CLI: grok 9.9.9 (fake) (${join(f.grokBin, "grok")}).`,
      `OpenCode CLI: opencode 9.9.9 (fake) (${join(f.opencodeBin, "opencode")}).`,
      "Set shell.launchers to true (`shell clis` turns the launchers on).",
      "Shell block: not written (--no-rc); source it from a file of your own.",
      "Launchers: enabled (the shell.launchers config key)",
    ],
    never: ["Could not", "Shell integration", "Restart your shell"],
    runs: LATEST_POSIX_LINES,
    launchers: true,
    wired: false,
  },
  {
    name: "one installer failing warns as itself; the others still install and the wiring lands",
    opts: { fails: ["copilot"] },
    args: { clis: INSTALL },
    lines: () => [
      "Could not install GitHub Copilot CLI (the installer exited 1); continuing.",
      "Claude Code CLI: claude 9.9.9 (fake)",
      "Codex CLI: codex 9.9.9 (fake)",
      "Antigravity CLI: agy 9.9.9 (fake)",
      "Grok CLI: grok 9.9.9 (fake)",
      "OpenCode CLI: opencode 9.9.9 (fake)",
      "Launchers: enabled (the shell.launchers config key)",
    ],
    never: ["GitHub Copilot CLI: copilot"],
    runs: LATEST_POSIX_LINES,
    launchers: true,
    wired: true,
  },
  {
    name: "--cooldown pins codex and copilot to the newest stable release old enough, grok and opencode to the newest npm version old enough, puts claude on its stable channel, and leaves agy on its latest",
    opts: {
      releases: { "github/copilot-cli": COPILOT_PAGES, "openai/codex": CODEX_PAGES },
      npm: NPM_PACKUMENTS,
    },
    args: { clis: AGED },
    lines: () => [
      "Installing Claude Code CLI (the stable channel, about a week behind latest) through its vendor's installer ...",
      "Installing GitHub Copilot CLI (v1.0.95, the newest release at least 7 days old) through its vendor's installer ...",
      "Installing Codex CLI (0.163.0, the newest release at least 7 days old) through its vendor's installer ...",
      "Installing Antigravity CLI (latest; the installer takes no version and leaves an existing agy to update itself) through its vendor's installer ...",
      "Installing Grok CLI (2.3.9, the newest version at least 7 days old) through its vendor's installer ...",
      "Installing OpenCode CLI (2.4.4, the newest version at least 7 days old) through its vendor's installer ...",
      "GitHub Copilot CLI proved 9.9.9, not the pinned v1.0.95.",
      "Codex CLI proved 9.9.9, not the pinned 0.163.0.",
      "Grok CLI proved 9.9.9, not the pinned 2.3.9.",
      "OpenCode CLI proved 9.9.9, not the pinned 2.4.4.",
    ],
    never: ["Could not", "Antigravity CLI proved"],
    runs: [
      `curl -fsSL ${CLAUDE_SH} | bash -s stable`,
      `curl -fsSL ${COPILOT_SH} | VERSION=v1.0.95 bash`,
      `curl -fsSL ${CODEX_SH} | CODEX_NON_INTERACTIVE=1 sh -s -- --release 0.163.0`,
      `curl -fsSL ${AGY_SH} | bash`,
      `curl -fsSL ${GROK_SH} | bash -s 2.3.9`,
      `curl -fsSL ${OPENCODE_SH} | bash -s -- --version 2.4.4`,
    ],
    launchers: true,
    wired: true,
  },
  {
    name: "a --version line naming no version cannot be checked against the pin, and the proof says so instead of guessing",
    opts: {
      releases: { "github/copilot-cli": COPILOT_PAGES, "openai/codex": CODEX_PAGES },
      npm: NPM_PACKUMENTS,
      lands: { codex: "unversioned" },
    },
    args: { clis: AGED },
    lines: () => [
      'Codex CLI proved "codex (fake, no version)", a line naming no version to check against the pinned 0.163.0.',
    ],
    never: ["Could not", "not the pinned 0.163.0"],
    runs: [
      `curl -fsSL ${CLAUDE_SH} | bash -s stable`,
      `curl -fsSL ${COPILOT_SH} | VERSION=v1.0.95 bash`,
      `curl -fsSL ${CODEX_SH} | CODEX_NON_INTERACTIVE=1 sh -s -- --release 0.163.0`,
      `curl -fsSL ${AGY_SH} | bash`,
      `curl -fsSL ${GROK_SH} | bash -s 2.3.9`,
      `curl -fsSL ${OPENCODE_SH} | bash -s -- --version 2.4.4`,
    ],
    launchers: true,
    wired: true,
  },
  {
    name: "a week-old release on the second page is still the pin",
    opts: {
      releases: { "github/copilot-cli": COPILOT_PAGES, "openai/codex": CODEX_PAGED },
      npm: NPM_PACKUMENTS,
    },
    args: { clis: AGED },
    lines: () => ["Installing Codex CLI (0.163.0, the newest release at least 7 days old)"],
    never: ["Could not", "skipping"],
    runs: [
      `curl -fsSL ${CLAUDE_SH} | bash -s stable`,
      `curl -fsSL ${COPILOT_SH} | VERSION=v1.0.95 bash`,
      `curl -fsSL ${CODEX_SH} | CODEX_NON_INTERACTIVE=1 sh -s -- --release 0.163.0`,
      `curl -fsSL ${AGY_SH} | bash`,
      `curl -fsSL ${GROK_SH} | bash -s 2.3.9`,
      `curl -fsSL ${OPENCODE_SH} | bash -s -- --version 2.4.4`,
    ],
    launchers: true,
    wired: true,
  },
  {
    name: "a failed release lookup skips that CLI with its repo named; the rest still install",
    opts: {
      releases: { "github/copilot-cli": COPILOT_PAGES, "openai/codex": 404 },
      npm: NPM_PACKUMENTS,
    },
    args: { clis: AGED },
    lines: () => [
      "Could not read openai/codex's releases to pick one at least 7 days old; skipping Codex CLI.",
      "agent shell clis  take the vendor's latest instead",
      "Installing GitHub Copilot CLI (v1.0.95, the newest release at least 7 days old)",
    ],
    never: ["Installing Codex CLI", "Could not install"],
    runs: [
      `curl -fsSL ${CLAUDE_SH} | bash -s stable`,
      `curl -fsSL ${COPILOT_SH} | VERSION=v1.0.95 bash`,
      `curl -fsSL ${AGY_SH} | bash`,
      `curl -fsSL ${GROK_SH} | bash -s 2.3.9`,
      `curl -fsSL ${OPENCODE_SH} | bash -s -- --version 2.4.4`,
    ],
    launchers: true,
    wired: true,
  },
  {
    name: "a vendor whose releases are all fresher than the cooldown is skipped, never pinned to a fresh one",
    opts: {
      releases: {
        "github/copilot-cli": COPILOT_PAGES,
        "openai/codex": [[release("rust-v0.164.0", 2)]],
      },
      npm: NPM_PACKUMENTS,
    },
    args: { clis: AGED },
    lines: () => [
      "No openai/codex release among its newest 500 is at least 7 days old; skipping Codex CLI.",
      "agent shell clis  take the vendor's latest instead",
    ],
    never: ["Installing Codex CLI", "0.164.0"],
    runs: [
      `curl -fsSL ${CLAUDE_SH} | bash -s stable`,
      `curl -fsSL ${COPILOT_SH} | VERSION=v1.0.95 bash`,
      `curl -fsSL ${AGY_SH} | bash`,
      `curl -fsSL ${GROK_SH} | bash -s 2.3.9`,
      `curl -fsSL ${OPENCODE_SH} | bash -s -- --version 2.4.4`,
    ],
    launchers: true,
    wired: true,
  },
  {
    name: "a Grok packument the registry refuses skips grok with the package named; the GitHub vendors still pin",
    opts: {
      releases: { "github/copilot-cli": COPILOT_PAGES, "openai/codex": CODEX_PAGES },
      npm: { "@xai-official/grok": 404 },
    },
    args: { clis: AGED },
    lines: () => [
      "Could not read @xai-official/grok's versions on npm to pick one at least 7 days old; skipping Grok CLI.",
      "Installing Codex CLI (0.163.0, the newest release at least 7 days old)",
    ],
    never: ["Installing Grok CLI", "Could not install"],
    runs: [
      `curl -fsSL ${CLAUDE_SH} | bash -s stable`,
      `curl -fsSL ${COPILOT_SH} | VERSION=v1.0.95 bash`,
      `curl -fsSL ${CODEX_SH} | CODEX_NON_INTERACTIVE=1 sh -s -- --release 0.163.0`,
      `curl -fsSL ${AGY_SH} | bash`,
    ],
    launchers: true,
    wired: true,
  },
  {
    name: "a Grok pick x.ai holds no build of for this machine, or an OpenCode pick npm holds no tarball of, skips that CLI with the build named, never a fresher version",
    opts: {
      releases: { "github/copilot-cli": COPILOT_PAGES, "openai/codex": CODEX_PAGES },
      npm: NPM_PACKUMENTS,
      artifacts: 404,
    },
    args: { clis: AGED },
    lines: () => [
      `No ${GROK_BUILD} to download for Grok CLI (2.3.9, the newest version at least 7 days old); skipping Grok CLI.`,
      `No ${OPENCODE_BUILD} to download for OpenCode CLI (2.4.4, the newest version at least 7 days old); skipping OpenCode CLI.`,
    ],
    never: [
      "Installing Grok CLI",
      "Installing OpenCode CLI",
      "2.4.0",
      "2.4.6",
      "Could not install",
    ],
    runs: [
      `curl -fsSL ${CLAUDE_SH} | bash -s stable`,
      `curl -fsSL ${COPILOT_SH} | VERSION=v1.0.95 bash`,
      `curl -fsSL ${CODEX_SH} | CODEX_NON_INTERACTIVE=1 sh -s -- --release 0.163.0`,
      `curl -fsSL ${AGY_SH} | bash`,
    ],
    launchers: true,
    wired: true,
  },
  {
    // GROK_BIN_DIR=~/.local/bin on a `--dir ~/.local` install is the natural spelling, and the
    // installer's `ln -sf "$BIN_DIR/agent"` inside its own bin dir is a replacement no PATH lead
    // prevents: the plan refuses the vendor while the launcher sits there.
    name: "a GROK_BIN_DIR holding an agent that is not Grok's link leaves grok alone with the path and the override named; the other CLIs still install",
    opts: { grokBinDir: "launcher-dir" },
    args: { clis: INSTALL },
    lines: (f) => [
      `Grok CLI is left alone: ${join(f.vendorBin, "agent")} is not Grok's, and its installer would replace it with a link to its download (GROK_BIN_DIR=${f.vendorBin}).`,
      "unset GROK_BIN_DIR",
      `Antigravity CLI: agy 9.9.9 (fake) (${join(f.vendorBin, "agy")}).`,
    ],
    never: ["Installing Grok CLI", "Could not install"],
    runs: LATEST_WITHOUT_GROK,
    launchers: true,
    wired: true,
  },
  {
    // A dangling `agent` link at the override reads as nothing to a reader that follows links and
    // as an entry to lstat; the vendor's `ln -sf` would replace it, so the plan refuses it too.
    name: "a GROK_BIN_DIR holding a dangling agent link leaves grok alone with the path named: the entry is read by lstat, not through the link",
    opts: { grokBinDir: "dangling-link" },
    args: { clis: INSTALL },
    lines: (f) => [
      `Grok CLI is left alone: ${join(f.vendorBin, "agent")} is not Grok's, and its installer would replace it with a link to its download (GROK_BIN_DIR=${f.vendorBin}).`,
    ],
    never: ["Installing Grok CLI", "Could not install"],
    runs: LATEST_WITHOUT_GROK,
    launchers: true,
    wired: true,
  },
  {
    name: "on a host whose PATH predates the installer's edit, the binary is proven at the vendor's path and the missing PATH entry is named",
    opts: { vendorOffPath: true },
    args: { clis: INSTALL },
    lines: (f) => [
      `Claude Code CLI: claude 9.9.9 (fake) (${join(f.vendorBin, "claude")}); ${f.vendorBin} is not on this shell's PATH: add it where the installer did not, then open a new shell.`,
      `OpenCode CLI: opencode 9.9.9 (fake) (${join(f.opencodeBin, "opencode")}); ${f.opencodeBin} is not on this shell's PATH: add it where the installer did not, then open a new shell.`,
    ],
    never: ["Could not"],
    runs: LATEST_POSIX_LINES,
    launchers: true,
    wired: true,
  },
  {
    name: "an older copy ahead on PATH is never the one proven; it is named as shadowing the new install, with the npm uninstall line",
    opts: { preinstalled: ["claude"] },
    args: { clis: INSTALL },
    lines: (f) => [
      `Claude Code CLI: claude 9.9.9 (fake) (${join(f.vendorBin, "claude")}).`,
      `Claude Code CLI on PATH is ${join(f.pathBin, "claude")}, which shadows the new install at ${join(f.vendorBin, "claude")}.`,
      // The action table pads its columns, so the command and its meaning are pinned apart.
      "npm uninstall -g @anthropic-ai/claude-code",
      "remove an npm copy",
    ],
    never: ["Could not", `(${join("path-bin", "claude")})`],
    runs: LATEST_POSIX_LINES,
    launchers: true,
    wired: true,
  },
  {
    name: "an installer that lands nothing at the vendor's path fails that CLI, naming the path",
    opts: { lands: { codex: "nowhere" } },
    args: { clis: INSTALL },
    lines: (f) => [
      `Could not install Codex CLI (the installer finished, but ${join(f.vendorBin, "codex")} is absent; rerun 'agent shell clis'); continuing.`,
      "Launchers: enabled (the shell.launchers config key)",
    ],
    never: ["Codex CLI: codex"],
    runs: LATEST_POSIX_LINES,
    launchers: true,
    wired: true,
  },
  {
    name: "an installer that lands a binary whose --version fails has not proven the install, and the failure says what happened",
    opts: { lands: { copilot: "broken" } },
    args: { clis: INSTALL },
    lines: (f) => [
      `Could not install GitHub Copilot CLI (the installer finished, but '${join(f.vendorBin, "copilot")} --version' did not run (exit 1; stderr: boom)); continuing.`,
    ],
    never: ["GitHub Copilot CLI: copilot"],
    runs: LATEST_POSIX_LINES,
    launchers: true,
    wired: true,
  },
  {
    name: "an npm .cmd shim ahead on PATH is classified once with every spawn site: named as shadowing the new install, never spawned",
    opts: {
      look: (command, path) =>
        command === "codex"
          ? { kind: "found", path: "C:\\npm\\codex.cmd" }
          : findCommand(command, path),
    },
    args: { clis: INSTALL },
    lines: (f) => [
      `Codex CLI: codex 9.9.9 (fake) (${join(f.vendorBin, "codex")}).`,
      `Codex CLI on PATH is C:\\npm\\codex.cmd, which shadows the new install at ${join(f.vendorBin, "codex")}.`,
      "npm uninstall -g @openai/codex",
    ],
    never: ["Could not", "EINVAL", "spawn failed"],
    runs: LATEST_POSIX_LINES,
    launchers: true,
    wired: true,
  },
  {
    name: "the dry run names every installer line and the config write, carries every write the installers would make in the plan once, and runs and writes nothing",
    opts: {},
    args: { clis: INSTALL, dryRun: true },
    lines: (f) => [
      "Would install Claude Code CLI (latest) through its vendor's installer.",
      `runs: curl -fsSL ${CLAUDE_SH} | bash`,
      "Would install GitHub Copilot CLI (latest) through its vendor's installer.",
      `runs: curl -fsSL ${COPILOT_SH} | bash`,
      "Would install Codex CLI (latest) through its vendor's installer.",
      `runs: curl -fsSL ${CODEX_SH} | CODEX_NON_INTERACTIVE=1 sh`,
      "Would install Antigravity CLI (latest) through its vendor's installer.",
      `runs: curl -fsSL ${AGY_SH} | bash`,
      "Would install Grok CLI (latest) through its vendor's installer.",
      `runs: curl -fsSL ${GROK_SH} | bash`,
      `with PATH led by ${f.grokBin}, the rest this shell's`,
      "Would install OpenCode CLI (latest) through its vendor's installer.",
      `runs: curl -fsSL ${OPENCODE_SH} | bash`,
      "Would set shell.launchers to true (`shell clis` turns the launchers on).",
      "Launchers: enabled (the shell.launchers config key)",
      "DRY RUN: nothing was written.",
    ],
    plan: (f) => [
      `linked -> ${join(f.vendorBin, "claude")} (to ${join(f.home, ".local", "share", "claude", "versions")}/<version>, by the Claude Code CLI installer)`,
      `created -> ${join(f.home, ".claude", "downloads")}/ (a download it removes again, by the Claude Code CLI installer)`,
      `created -> ${join(f.home, ".claude", ".claude.json")} (the install method it records, when not recorded yet, by the Claude Code CLI installer)`,
      "deleted -> /<npm prefix>/lib/node_modules/@anthropic-ai/claude-code/ (an older npm copy, when npm holds one, by the Claude Code CLI installer)",
      "deleted -> /<npm prefix>/bin/claude (the older npm copy's launcher, when npm holds one, by the Claude Code CLI installer)",
      `created -> ${join(f.home, ".profile")} (a PATH line it offers to append when its directory is not on PATH, by the GitHub Copilot CLI installer)`,
      `linked -> ${join(f.vendorBin, "codex")} (to ${join(f.home, ".codex", "packages", "standalone", "current", "bin", "codex")}, by the Codex CLI installer)`,
      `created -> ${join(f.home, ".cache", "antigravity", "staging")}/ (a download it removes again, by the Antigravity CLI installer)`,
      `created -> ${join(f.home, ".grok", "downloads")}/ (the binary, and the .tmp.<pid> it is renamed from, by the Grok CLI installer)`,
      `linked -> ${join(f.grokBin, "agent")} (to ${join(f.home, ".grok", "downloads", "grok-<platform>")}, its second name, by the Grok CLI installer)`,
      // Codex's installer names ~/.bashrc first on Linux (its bash profile pick), so grok's row
      // is a rewrite of it; on macOS Codex picks ~/.bash_profile, so grok's is the first.
      `${process.platform === "darwin" ? "created" : "rewritten"} -> ${join(f.home, ".bashrc")} (a PATH and completions block it appends, by the Grok CLI installer)`,
      // copilot-env's own row reaches the plan by disclosure: the link it would remove never
      // reaches the overlay, since the installer never runs under a dry run.
      `deleted -> ${join(f.grokBin, "agent")} (grok's second name, the same as copilot-env's agent; copilot-env removes it, by copilot-env)`,
      // OpenCode's bash pick is ~/.bashrc, which Codex's (Linux) and grok's plans name first, so
      // its PATH line is conditional on that file being made; the shim row stands alone.
      `created -> ${join(f.opencodeBin, "opencode2")} (its second name, a #!/bin/sh exec of opencode; an older opencode2, opencode2.exe, or opencode2.cmd removed first, by the OpenCode CLI installer)`,
      `rewritten -> ${join(f.home, ".bashrc")} (a PATH line it appends when its directory is not on PATH, once the earlier installer creates the file, by the OpenCode CLI installer)`,
    ],
    never: ["Installing", "Set shell.launchers", "would write", "would link"],
    runs: [],
    launchers: false,
    wired: false,
  },
  {
    // Codex's installer appends to the bash profile (creating it) before agy's and grok's run; a
    // dry run that judged their edits by the file's existence at plan time hid them on an empty
    // HOME. Grok's conditional write is the .bak copy of ~/.bashrc on Linux; on macOS Codex plans
    // ~/.bash_profile instead, which grok's bash arm adds a line to.
    name: "the dry run plans agy's edit, and grok's copy or line, of the profile file an earlier installer may create, as conditional, and the edit of that file as a rewrite",
    opts: { vendorOffPath: true },
    args: { clis: INSTALL, dryRun: true },
    lines: () => ["DRY RUN: nothing was written."],
    plan: (f) => [
      `created -> ${join(f.home, CODEX_BASH_PROFILE)} (a PATH block it appends when its directory is not on PATH, by the Codex CLI installer)`,
      `rewritten -> ${join(f.home, CODEX_BASH_PROFILE)} (a PATH line it appends, once the earlier installer creates the file, by the Antigravity CLI installer)`,
      process.platform === "darwin"
        ? `rewritten -> ${join(f.home, ".bash_profile")} (a line sourcing ~/.bashrc, when it has none, once the earlier installer creates the file, by the Grok CLI installer)`
        : `created -> ${join(f.home, ".bashrc.bak.<timestamp>")} (a copy it keeps before its first block, once the earlier installer creates the file, by the Grok CLI installer)`,
    ],
    never: ["Installing", "would write"],
    runs: [],
    launchers: false,
    wired: false,
  },
  {
    name: "--no-prereqs reports each CLI as found, absent, or broken with the reason, puts a found binary's first-run rows on the ledger, installs nothing, and leaves the launchers off",
    opts: { preinstalled: ["claude", "opencode"], brokenOnPath: ["codex"] },
    args: { clis: VERIFY },
    lines: (f) => [
      `Claude Code CLI: claude 9.9.9 (fake) (${join(f.pathBin, "claude")}).`,
      // The basic reporter (NO_COLOR, pinned for the suite) keeps the backticks CI sees too.
      "GitHub Copilot CLI ('copilot') is not installed; `agent shell clis` installs it.",
      `Codex CLI: ${join(f.pathBin, "codex")} is installed, but 'codex --version' did not run (exit 1; stderr: boom).`,
      "Antigravity CLI ('agy') is not installed; `agent shell clis` installs it.",
      "Grok CLI ('grok') is not installed; `agent shell clis` installs it.",
      // The --version probe is the binary's first run: its writes are named before it runs, as the install pass names them.
      `created -> ${join(f.home, ".local", "share", "opencode", "log", "opencode.log")} (its log, by the OpenCode CLI's first run)`,
      `created -> ${join(f.dir, "tmp", "opencode")}${sep} (a temp dir of its own, left empty, by the OpenCode CLI's first run)`,
      `OpenCode CLI: opencode 9.9.9 (fake) (${join(f.pathBin, "opencode")}).`,
      "Launchers: disabled (the shell.launchers config key)",
    ],
    never: ["Installing", "Would", "shell.launchers to true"],
    runs: [],
    launchers: false,
    wired: true,
  },
  {
    name: "--no-prereqs under --dry-run plans a found binary's first-run rows and does not run it, still probes a binary with none, and writes nothing",
    opts: { preinstalled: ["claude", "opencode"] },
    args: { clis: VERIFY, dryRun: true },
    lines: (f) => [
      // A binary with no first-run rows is probed as ever: nothing of it writes.
      `Claude Code CLI: claude 9.9.9 (fake) (${join(f.pathBin, "claude")}).`,
      `OpenCode CLI: ${join(f.pathBin, "opencode")}, its version unchecked in the dry run (a run would write the files the plan names).`,
      "DRY RUN: nothing was written.",
    ],
    plan: (f) => [
      `created -> ${join(f.home, ".local", "share", "opencode", "log", "opencode.log")} (its log, its version unchecked in the dry run, by the OpenCode CLI's first run)`,
      `created -> ${join(f.dir, "tmp", "opencode")}${sep} (a temp dir of its own, left empty, its version unchecked in the dry run, by the OpenCode CLI's first run)`,
    ],
    // The fake prints its version when run, and a probe that fails warns: neither line, so no spawn.
    never: ["Installing", "Would install", "opencode 9.9.9", "'opencode --version' did not run"],
    runs: [],
    launchers: false,
    wired: false,
  },
  {
    name: "--no-prereqs reads an npm .cmd shim on PATH as broken by its extension, with the uninstall line, and never spawns it",
    opts: {
      preinstalled: ["claude", "copilot"],
      look: (command, path) =>
        command === "codex"
          ? { kind: "found", path: "C:\\npm\\codex.cmd" }
          : findCommand(command, path),
    },
    args: { clis: VERIFY },
    lines: () => [
      "Codex CLI: C:\\npm\\codex.cmd is installed, but 'codex --version' did not run (C:\\npm\\codex.cmd is an npm-installed copy of codex this build cannot run; npm uninstall -g @openai/codex, then agent shell clis).",
    ],
    never: ["Installing", "spawn failed", "EINVAL"],
    runs: [],
    launchers: false,
    wired: true,
  },
];

/** The one installer that downloads from npm is handed the fixture's configured registry at the
 *  spawn, in its own environment; no other run gets the variable. */
function expectRegistryHanded(runs: readonly InstallerCommand[], name: string): void {
  for (const command of runs) {
    expect(command.env.NPM_CONFIG_REGISTRY, `${name}: ${command.cli}`).toBe(
      command.cli === "opencode" ? FIXTURE_NPM_REGISTRY : undefined,
    );
  }
}

test.skipIf(process.platform === "win32")(
  "shell clis: every vendor installer runs as documented, its writes are on the ledger, each outcome is reported as itself, the other CLIs still install, the launchers turn on, and the wiring lands",
  async () => {
    for (const row of CLI_INSTALL_ROWS) {
      const restore = envSnapshot(CLI_ENV_EXTRAS);
      let dir = "";
      let proxyHome = isolateProxyHome("copilot-setup-clis-home-");
      try {
        const fixture = stageFixture(row.opts);
        dir = fixture.dir;
        const output = (
          await captureChannels(() => runShell(row.args, fixture.deps), { writeReports: true })
        ).all;
        for (const line of row.lines(fixture)) expect(output, row.name).toContain(line);
        for (const line of row.never) expect(output, row.name).not.toContain(line);
        // A plan row sits under the DRY RUN header and nowhere else: the headline never repeats it.
        const header = output.indexOf("DRY RUN: nothing was written.");
        for (const line of row.plan?.(fixture) ?? []) {
          expect(output.split(`  ${line}\n`).length - 1, row.name).toBe(1);
          expect(output.indexOf(line), row.name).toBeGreaterThan(header);
        }
        row.disk?.(fixture);
        expect(
          fixture.runs.map((command) => command.line),
          row.name,
        ).toEqual([...row.runs]);
        expectRegistryHanded(fixture.runs, row.name);
        expect(new CopilotEnvConfig().launchersEnabled(), row.name).toBe(row.launchers);
        expect(readFileSync(fixture.bashrc, "utf-8").includes(MARKER), row.name).toBe(row.wired);
        // A run that wires nothing leaves the pre-created file as it was, byte for byte.
        if (!row.wired) expect(readFileSync(fixture.bashrc, "utf-8"), row.name).toBe("");
        expect(existsSync(fixture.bashrc), row.name).toBe(true);
      } finally {
        restore();
        dir = removeDir(dir);
        proxyHome = removeDir(proxyHome);
      }
    }
  },
);

// The live ledger of `agent shell clis` named ~/.bashrc once (Codex's row) while its dry run named
// every installer's append to it (2026-12-11): the seam's per-path dedup had swallowed the rest.
// The plan prints one row per disclosure, so the live ledger must name the same rows.
test.skipIf(process.platform === "win32")(
  "the live ledger names every installer's edit of one rc file: the rows the dry run plans for it",
  async () => {
    const restore = envSnapshot(CLI_ENV_EXTRAS);
    let dir = "";
    let proxyHome = isolateProxyHome("copilot-setup-clis-home-");
    try {
      // The vendors' bin dirs off PATH, as on the fresh host whose rc files the installers edit.
      const fixture = stageFixture({ homeRc: true, vendorOffPath: true });
      dir = fixture.dir;
      const row = ` -> ${join(fixture.home, ".bashrc")} (`;
      const dry = await captureChannels(
        () => runShell({ clis: INSTALL, dryRun: true }, fixture.deps),
        { writeReports: true },
      );
      const live = await captureChannels(() => runShell({ clis: INSTALL }, fixture.deps), {
        writeReports: true,
      });
      const planned = linesNaming(dry.stdout, row).map((line) => line.trim());
      // Codex's bash pick is ~/.bash_profile on macOS; the other three append to ~/.bashrc everywhere.
      expect(planned.map((line) => line.slice(line.lastIndexOf(", by ") + 5, -1))).toEqual([
        ...(process.platform === "darwin" ? [] : ["the Codex CLI installer"]),
        "the Antigravity CLI installer",
        "the Grok CLI installer",
        "the OpenCode CLI installer",
      ]);
      expect(linesNaming(live.stderr, row)).toEqual(planned);
    } finally {
      restore();
      dir = removeDir(dir);
      proxyHome = removeDir(proxyHome);
    }
  },
);

// The fake runner above records the plan; this runs the real one. The Grok script links grok and
// agent into ~/.local/bin or /usr/local/bin when its bin dir is not on the PATH it inherits, and
// `ln -sf` over ~/.local/bin/agent replaces copilot-env's own launcher on a `--dir ~/.local`
// install: the child's PATH must lead with what the plan names, and its HOME must be the home the
// plan read (with HOME unset, bash would expand the vendor's default under `/`), the rest
// inherited. The plan's other variables ride the same way: the npm registry it hands OpenCode's
// script reaches the script's `${NPM_CONFIG_REGISTRY:-...}` read, over one this process has.
test.skipIf(process.platform === "win32")(
  "the real installer runner gives the child a PATH led by the plan's leadPath and the HOME and registry the plan read, the rest of the environment inherited",
  () => {
    const restore = envSnapshot(["NPM_CONFIG_REGISTRY"]);
    let dir = tempDir("copilot-setup-runner-");
    try {
      process.env.NPM_CONFIG_REGISTRY = "https://shell.example.com/";
      const out = join(dir, "env.txt");
      const lead = join(dir, "grok-bin");
      const home = join(dir, "home");
      const result = defaultCliInstallDeps().run({
        cli: "opencode",
        kind: "posix",
        file: "bash",
        args: ["-c", `printf '%s\\n%s\\n%s' "$PATH" "$HOME" "$NPM_CONFIG_REGISTRY" > "${out}"`],
        line: "",
        leadPath: [lead],
        env: { HOME: home, NPM_CONFIG_REGISTRY: "https://npm.example.com" },
        registry: { source: "configured", via: "npm", url: "https://npm.example.com" },
        writes: [],
      });
      expect(result.status).toBe(0);
      expect(readFileSync(out, "utf8")).toBe(
        `${lead}:${process.env.PATH}\n${home}\nhttps://npm.example.com`,
      );
    } finally {
      restore();
      dir = removeDir(dir);
    }
  },
);
