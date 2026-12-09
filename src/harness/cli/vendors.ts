// How each vendor installs its CLI, run as the vendor documents it: the vendor owns PATH, checksums,
// and self-update, and every write its installer makes outside copilot-env's homes is named here.
import { posix, win32 } from "node:path";
import type { ReleaseRepo } from "../../install/resolve-release.ts";
import type { CliCommand } from "./clis.ts";

/** Claude Code's documented POSIX one-liner; `bash -s stable` is the cooldown's channel pin. */
const CLAUDE_INSTALL_SH = "https://claude.ai/install.sh";

/** The Windows twin; a pin needs the scriptblock form, since `irm | iex` takes no argument. */
const CLAUDE_INSTALL_PS1 = "https://claude.ai/install.ps1";

/** GitHub's short link to the Copilot CLI installer; `VERSION=<pin>` in its environment pins it. */
const COPILOT_INSTALL_SH = "https://gh.io/copilot-install";

/** The Copilot CLI's winget package id: on Windows winget is the vendor's only installer. */
const COPILOT_WINGET_ID = "GitHub.Copilot";

/** Named as the manual download when winget is unavailable (an MSI, or the zip onto PATH). */
export const COPILOT_RELEASES_URL = "https://github.com/github/copilot-cli/releases";

/** The winget community source's id: the second half of a portable's package directory name. */
const WINGET_SOURCE_ID = "Microsoft.Winget.Source_8wekyb3d8bbwe";

/** winget's own package data under %LOCALAPPDATA%: its tracking catalog, settings, and logs. */
const WINGET_PACKAGE_DATA = ["Packages", "Microsoft.DesktopAppInstaller_8wekyb3d8bbwe"];

/** The source package a due source refresh deploys, its version decided at the time. */
const WINGET_SOURCE_PACKAGE = "Microsoft.Winget.Source_<version>_neutral__8wekyb3d8bbwe";

/** The package directory name and Apps & features key of the GitHub.Copilot portable. */
const COPILOT_WINGET_PACKAGE = `${COPILOT_WINGET_ID}_${WINGET_SOURCE_ID}`;

/** The Apps & features hive a user-scope portable's uninstall entry goes under. */
const WINDOWS_UNINSTALL_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall";

/** The PowerShell MSIX's full package name, version and architecture decided at install time. */
const PWSH_MSIX_PACKAGE = "Microsoft.PowerShell_<version>_<arch>__8wekyb3d8bbwe";

/** The Codex installer: CODEX_NON_INTERACTIVE=1 stops its prompts; `--release <pin>` pins it. */
const CODEX_INSTALL_SH = "https://chatgpt.com/codex/install.sh";

/** The Windows twin; a pin travels as `-Release <version>` through the scriptblock form. */
const CODEX_INSTALL_PS1 = "https://chatgpt.com/codex/install.ps1";

/** Antigravity's documented one-liner; its only flag is `--dir`, so no pin travels. */
const AGY_INSTALL_SH = "https://antigravity.google/cli/install.sh";

/** The Windows twin, the same shape. */
const AGY_INSTALL_PS1 = "https://antigravity.google/cli/install.ps1";

/** The Grok CLI's documented one-liner; a positional version (`bash -s <version>`) pins it. */
const GROK_INSTALL_SH = "https://x.ai/cli/install.sh";

/** The Windows twin; `$env:GROK_VERSION` set before the line pins it. */
const GROK_INSTALL_PS1 = "https://x.ai/cli/install.ps1";

/** The profile files `agy install` appends its PATH line to, each that exists (it creates none, whatever SHELL says; agy 1.5.25 in scratch homes), in its order. */
export const AGY_PROFILE_FILES = [
  [".bashrc"],
  [".bash_profile"],
  [".profile"],
  [".zshrc"],
  [".zprofile"],
  [".config", "fish", "config.fish"],
] as const;

/** The comment `agy install` writes above its PATH line in each of those files (agy 1.5.25). */
export const AGY_PROFILE_MARKER = "# Added by Antigravity CLI installer";

/** The User PATH the Codex and Antigravity Windows installers and winget edit. */
const WINDOWS_USER_PATH = "HKCU\\Environment\\Path";

/** The host an install is planned for: what the vendors' install scripts read to decide where
 *  they write. The knobs `env` carries, as the installers read them: CODEX_INSTALL_DIR and
 *  CODEX_HOME (Codex), PREFIX, ZDOTDIR, and XDG_CONFIG_HOME (the Copilot CLI), XDG_DATA_HOME,
 *  XDG_STATE_HOME, XDG_CACHE_HOME, and CLAUDE_CONFIG_DIR (Claude Code), GROK_BIN_DIR (the Grok
 *  CLI), and SHELL (both profile picks). */
export interface InstallHost {
  /** Picks the path flavour and each vendor's Windows arm, so any OS's plan is computable here. */
  platform: NodeJS.Platform;

  /** The POSIX installers' default prefix root and profile home (Claude's Windows writes too). */
  home: string;

  /** %LOCALAPPDATA%: winget's portable layout and the Codex Windows install land under it. */
  localAppData: string;

  /** The vendors' own knobs, read as their installers read them (the list is in the doc above). */
  env: Record<string, string | undefined>;

  /** Root on POSIX: the Copilot installer's PREFIX then defaults to /usr/local. */
  root: boolean;

  /** The Copilot installer picks a bash profile by which of the user's files exist. */
  exists(path: string): boolean;

  /** A dry run only: the files the installers planned before this one may create (a real run plans each after the last ran, so the disk answers). */
  planned?: ReadonlySet<string>;
}

/** One write an installer makes outside copilot-env's homes; a `value` is a registry value, no
 *  file. */
export type VendorWrite =
  | { kind: "file"; path: string; detail?: string }
  | { kind: "link"; path: string; target: string; detail?: string }
  | { kind: "value"; path: string; detail: string };

/** What `--cooldown` can pin for a vendor: a GitHub release old enough (`version` spells its tag
 *  the way the installer takes it), a channel the installer takes in a version's place, or nothing
 *  because the installer takes no version at all, or publishes no release list to pick one from. */
type VendorReleases =
  | { kind: "github"; repo: ReleaseRepo; version(tag: string): string }
  | { kind: "channel"; pin: string; label: string }
  | { kind: "none"; label: string };

/** How one vendor installs its CLI. `pin` is what `--cooldown` resolved: the channel, a release
 *  version, or null for the vendor's latest. */
interface Vendor {
  /** What `--cooldown` can pin for this vendor (VendorReleases). */
  releases: VendorReleases;

  /** The npm package an older install came from (it shadows the new one); null for a vendor that ships none. */
  npmPackage: string | null;

  /** The vendor's documented one-liner for a POSIX shell. */
  posixLine(pin: string | null): string;

  /** The vendor's PowerShell installer, or winget where that is all the vendor offers. */
  windows:
    | { kind: "powershell"; line(pin: string | null): string }
    | { kind: "winget"; id: string; manualDownload: string };

  /** The directory the installer puts the binary in, as its script resolves it from `host`
   *  (winget: the package directory of its portable layout). */
  binDir(host: InstallHost): string;

  /** What the installer writes outside copilot-env's homes, in the order it lands them, `binary`
   *  (installedBinaryPath) among them. */
  writes(host: InstallHost, binary: string): VendorWrite[];
}

export function pathOf(host: InstallHost): typeof posix | typeof win32 {
  return host.platform === "win32" ? win32 : posix;
}

/** A directory spelled with its trailing separator, as the disclosures name a tree. */
function tree(host: InstallHost, ...segments: string[]): string {
  const path = pathOf(host);
  return `${path.join(...segments)}${path.sep}`;
}

/** A vendor knob as the installers read it: `${VAR:-default}` in the shell scripts takes an empty
 *  value as unset, IsNullOrWhiteSpace in the PowerShell one a blank one too. */
function knob(host: InstallHost, name: string): string | undefined {
  const value = host.env[name];
  if (value === undefined) return undefined;
  const unset = host.platform === "win32" ? value.trim() === "" : value === "";
  return unset ? undefined : value;
}

/** The Codex installer's pick_profile: `case "$os:$SHELL"` on a SHELL ending in /zsh or /bash,
 *  else ~/.profile. */
function codexProfile(host: InstallHost): string {
  const shell = host.env.SHELL ?? "";
  const darwin = host.platform === "darwin";
  if (shell.endsWith("/zsh")) return posix.join(host.home, darwin ? ".zprofile" : ".zshrc");
  if (shell.endsWith("/bash")) return posix.join(host.home, darwin ? ".bash_profile" : ".bashrc");
  return posix.join(host.home, ".profile");
}

/** The Copilot installer's RC_FILE: zsh's `${ZDOTDIR:-$HOME}/.zprofile`; for bash the first of
 *  ~/.bash_profile and ~/.bash_login that exists, else ~/.profile; fish's conf.d file; else
 *  ~/.profile. */
function copilotProfile(host: InstallHost): string {
  switch (posix.basename(host.env.SHELL || "/bin/sh")) {
    case "zsh":
      return posix.join(knob(host, "ZDOTDIR") ?? host.home, ".zprofile");
    case "bash": {
      const candidates = [".bash_profile", ".bash_login"].map((name) =>
        posix.join(host.home, name),
      );
      return candidates.find((path) => host.exists(path)) ?? posix.join(host.home, ".profile");
    }
    case "fish":
      return posix.join(
        knob(host, "XDG_CONFIG_HOME") ?? posix.join(host.home, ".config"),
        "fish",
        "conf.d",
        "copilot.fish",
      );
    default:
      return posix.join(host.home, ".profile");
  }
}

/** The Copilot installer's bin: winget's package directory on Windows; `$PREFIX/bin`, with the
 *  prefix /usr/local for root and ~/.local otherwise, elsewhere. */
function copilotBinDir(host: InstallHost): string {
  if (host.platform === "win32") {
    return win32.join(host.localAppData, "Microsoft", "WinGet", "Packages", COPILOT_WINGET_PACKAGE);
  }
  const prefix =
    knob(host, "PREFIX") ?? (host.root ? "/usr/local" : posix.join(host.home, ".local"));
  return posix.join(prefix, "bin");
}

function codexBinDir(host: InstallHost): string {
  const set = knob(host, "CODEX_INSTALL_DIR");
  if (set !== undefined) return set;
  return host.platform === "win32"
    ? win32.join(host.localAppData, "Programs", "OpenAI", "Codex", "bin")
    : posix.join(host.home, ".local", "bin");
}

/** The Grok installer's bin: GROK_BIN_DIR, else `.grok/bin` under the home on every platform. */
function grokBinDir(host: InstallHost): string {
  return knob(host, "GROK_BIN_DIR") ?? pathOf(host).join(host.home, ".grok", "bin");
}

export const VENDORS = {
  claude: {
    // Claude's `stable` channel runs about a week behind `latest`.
    releases: {
      kind: "channel",
      pin: "stable",
      label: "the stable channel, about a week behind latest",
    },
    npmPackage: "@anthropic-ai/claude-code",
    posixLine: (pin) => `curl -fsSL ${CLAUDE_INSTALL_SH} | bash${pin === null ? "" : ` -s ${pin}`}`,
    windows: {
      kind: "powershell",
      line: (pin) =>
        pin === null
          ? `irm ${CLAUDE_INSTALL_PS1} | iex`
          : `& ([scriptblock]::Create((irm ${CLAUDE_INSTALL_PS1}))) ${pin}`,
    },
    binDir: (host) => pathOf(host).join(host.home, ".local", "bin"),
    // As the vendor lists them: the launcher, a symlink into the data home's versions/; the data,
    // state, and cache homes under their XDG knobs; the download; and the global config file,
    // under CLAUDE_CONFIG_DIR when set. Windows is documented as writing under %USERPROFILE%.
    writes: (host, binary) => {
      const downloads: VendorWrite = {
        kind: "file",
        path: tree(host, host.home, ".claude", "downloads"),
        detail: "a download it removes again",
      };
      const config: VendorWrite = {
        kind: "file",
        path: pathOf(host).join(knob(host, "CLAUDE_CONFIG_DIR") ?? host.home, ".claude.json"),
        detail: "the install method it records",
      };
      if (host.platform === "win32") {
        return [
          { kind: "file", path: binary },
          { kind: "file", path: tree(host, host.home, ".local", "share", "claude") },
          downloads,
          config,
        ];
      }
      const xdg = (name: string, ...fallback: string[]): string =>
        knob(host, name) ?? posix.join(host.home, ...fallback);
      const data = xdg("XDG_DATA_HOME", ".local", "share");
      return [
        {
          kind: "link",
          path: binary,
          target: `${tree(host, data, "claude", "versions")}<version>`,
        },
        { kind: "file", path: tree(host, data, "claude"), detail: "each version it downloads" },
        {
          kind: "file",
          path: tree(host, xdg("XDG_STATE_HOME", ".local", "state"), "claude"),
          detail: "its lock files",
        },
        {
          kind: "file",
          path: tree(host, xdg("XDG_CACHE_HOME", ".cache"), "claude"),
          detail: "staged downloads",
        },
        downloads,
        config,
      ];
    },
  },
  copilot: {
    releases: {
      kind: "github",
      repo: { repo: "github/copilot-cli", tagPattern: /^v\d+\.\d+\.\d+$/ },
      version: (tag) => tag,
    },
    npmPackage: "@github/copilot",
    posixLine: (pin) =>
      `curl -fsSL ${COPILOT_INSTALL_SH} | ${pin === null ? "" : `VERSION=${pin} `}bash`,
    // The GitHub.Copilot manifest: a zip whose portable is copilot.exe, command `copilot`, and a
    // Microsoft.PowerShell 7 dependency winget installs first where the host lacks it.
    windows: {
      kind: "winget",
      id: COPILOT_WINGET_ID,
      manualDownload: `${COPILOT_RELEASES_URL} (copilot-x64.msi, or copilot-win32-x64.zip onto PATH)`,
    },
    binDir: copilotBinDir,
    writes: (host, binary) => {
      if (host.platform !== "win32") {
        return [
          { kind: "file", path: binary },
          {
            kind: "file",
            path: copilotProfile(host),
            detail: "a PATH line it offers to append when its directory is not on PATH",
          },
        ];
      }
      const windowsApps = win32.join(host.env.ProgramFiles ?? "C:\\Program Files", "WindowsApps");
      const pwsh = win32.join(windowsApps, PWSH_MSIX_PACKAGE);
      return [
        { kind: "file", path: binary },
        // The archive's files land beside winget's portable index, <PackageId>_<SourceId>.db.
        {
          kind: "file",
          path: tree(host, copilotBinDir(host)),
          detail: "the archive's other files and winget's portable index",
        },
        // The alias is a symlink where the process may make one (Developer Mode or elevation);
        // otherwise the package directory goes on the PATH in the Links directory's place.
        {
          kind: "link",
          path: win32.join(host.localAppData, "Microsoft", "WinGet", "Links", "copilot.exe"),
          target: binary,
          detail: "where winget can make a symlink; else its directory goes on the PATH",
        },
        { kind: "value", path: WINDOWS_USER_PATH, detail: "the User PATH" },
        {
          kind: "value",
          path: `${WINDOWS_UNINSTALL_KEY}\\${COPILOT_WINGET_PACKAGE}`,
          detail: "its Apps & features entry",
        },
        {
          kind: "file",
          path: tree(host, host.localAppData, ...WINGET_PACKAGE_DATA),
          detail: "winget's own state: tracking, settings, logs",
        },
        {
          kind: "file",
          path: tree(host, windowsApps, WINGET_SOURCE_PACKAGE),
          detail: "its source index, when winget refreshes its source",
        },
        // Under the user scope winget takes the dependency's MSIX arm (its MSI arms are machine
        // scope): the package lands under WindowsApps, with pwsh.exe as an execution alias. Its
        // package family is Microsoft.PowerShell_8wekyb3d8bbwe.
        {
          kind: "file",
          path: `${pwsh}${win32.sep}`,
          detail: "pwsh 7 as its MSIX package, when PowerShell 7 is absent",
        },
        {
          kind: "link",
          path: win32.join(host.localAppData, "Microsoft", "WindowsApps", "pwsh.exe"),
          target: win32.join(pwsh, "pwsh.exe"),
          detail: "its execution alias, when PowerShell 7 is absent",
        },
      ];
    },
  },
  codex: {
    releases: {
      kind: "github",
      repo: { repo: "openai/codex", tagPattern: /^rust-v\d+\.\d+\.\d+$/ },
      version: (tag) => tag.slice("rust-v".length),
    },
    npmPackage: "@openai/codex",
    posixLine: (pin) =>
      `curl -fsSL ${CODEX_INSTALL_SH} | CODEX_NON_INTERACTIVE=1 sh${
        pin === null ? "" : ` -s -- --release ${pin}`
      }`,
    windows: {
      kind: "powershell",
      line: (pin) =>
        `$env:CODEX_NON_INTERACTIVE = '1'; ${
          pin === null
            ? `irm ${CODEX_INSTALL_PS1} | iex`
            : `& ([scriptblock]::Create((irm ${CODEX_INSTALL_PS1}))) -Release ${pin}`
        }`,
    },
    binDir: codexBinDir,
    // The visible command is a link into the release the standalone tree's `current` link
    // selects: on Windows the bin directory itself is a junction (its install.ps1 Ensure-Junction),
    // holding codex.exe and rg.exe; on POSIX codex, and on macOS codex-code-mode-host, are symlinks
    // (its install.sh update_visible_command), and rg lives inside the tree.
    writes: (host, binary) => {
      const path = pathOf(host);
      const codexHome = knob(host, "CODEX_HOME") ?? path.join(host.home, ".codex");
      const current = (...segments: string[]): string =>
        path.join(codexHome, "packages", "standalone", "current", ...segments);
      const standalone: VendorWrite = {
        kind: "file",
        path: tree(host, codexHome, "packages", "standalone"),
      };
      if (host.platform === "win32") {
        const bin = codexBinDir(host);
        return [
          {
            kind: "link",
            path: bin,
            target: `${current("bin")}${win32.sep}`,
            detail: "a junction",
          },
          { kind: "file", path: binary },
          { kind: "file", path: win32.join(bin, "rg.exe"), detail: "ripgrep, beside codex.exe" },
          standalone,
          { kind: "value", path: WINDOWS_USER_PATH, detail: "the User PATH" },
        ];
      }
      return [
        { kind: "link", path: binary, target: current("bin", "codex") },
        ...(host.platform === "darwin"
          ? [
              {
                kind: "link" as const,
                path: posix.join(codexBinDir(host), "codex-code-mode-host"),
                target: current("bin", "codex-code-mode-host"),
              },
            ]
          : []),
        standalone,
        {
          kind: "file",
          path: codexProfile(host),
          detail: "a PATH block it appends when its directory is not on PATH",
        },
      ];
    },
  },
  // Antigravity's installer reads a manifest for the newest build and takes no version (agy
  // updates itself in the background afterwards). Both scripts stage the download, verify it, copy
  // the binary, then hand over to `agy install` for the PATH edit: the User PATH on Windows, the
  // AGY_PROFILE_FILES rule on POSIX.
  agy: {
    releases: {
      kind: "none",
      label: "latest; the installer takes no version and leaves an existing agy to update itself",
    },
    npmPackage: null,
    posixLine: () => `curl -fsSL ${AGY_INSTALL_SH} | bash`,
    windows: { kind: "powershell", line: () => `irm ${AGY_INSTALL_PS1} | iex` },
    binDir: (host) =>
      host.platform === "win32"
        ? win32.join(host.localAppData, "agy", "bin")
        : posix.join(host.home, ".local", "bin"),
    writes: (host, binary) => {
      if (host.platform === "win32") {
        return [
          { kind: "file", path: binary },
          {
            kind: "file",
            path: tree(host, host.localAppData, "antigravity", "staging"),
            detail: "a download it removes again",
          },
          { kind: "value", path: WINDOWS_USER_PATH, detail: "the User PATH" },
        ];
      }
      const profiles = AGY_PROFILE_FILES.map((segments) => posix.join(host.home, ...segments));
      return [
        { kind: "file", path: binary },
        {
          kind: "file",
          path: tree(host, host.home, ".cache", "antigravity", "staging"),
          detail: "a download it removes again",
        },
        ...profiles.flatMap((path): VendorWrite[] => {
          if (host.exists(path)) return [{ kind: "file", path, detail: "a PATH line it appends" }];
          if (host.planned?.has(path)) {
            const detail = "a PATH line it appends, once the earlier installer creates the file";
            return [{ kind: "file", path, detail }];
          }
          return [];
        }),
      ];
    },
  },
  grok: {
    releases: {
      kind: "none",
      label: "latest; the installer publishes no release list an older build could be picked from",
    },
    npmPackage: "@xai-official/grok",
    posixLine: () => `curl -fsSL ${GROK_INSTALL_SH} | bash`,
    windows: { kind: "powershell", line: () => `irm ${GROK_INSTALL_PS1} | iex` },
    binDir: grokBinDir,
    writes: (_host, binary) => [{ kind: "file", path: binary }],
  },
} satisfies Record<CliCommand, Vendor>;
