// How each vendor installs its CLI, run as the vendor documents it: the vendor owns PATH, checksums,
// and self-update, and every write its installer makes outside copilot-env's homes is named here.
import { posix, win32 } from "node:path";
import type { ReleaseRepo } from "../../install/resolve-release.ts";
import { type ScannableMessage, scannable } from "../../lib/terminal/message.ts";
import { quotePowerShell } from "../../lib/text/shell_quote.ts";
import type { CliCommand } from "./clis.ts";

/** Claude Code's documented POSIX one-liner; `bash -s stable` is the cooldown's channel pin. */
const CLAUDE_INSTALL_SH = "https://claude.ai/install.sh";

/** The Windows twin; a pin needs the scriptblock form, since `irm | iex` takes no argument. */
const CLAUDE_INSTALL_PS1 = "https://claude.ai/install.ps1";

/** The npm package an older Claude Code came from; the binary's `install` step runs `npm uninstall --global` of it when npm is on PATH. */
const CLAUDE_NPM_PACKAGE = "@anthropic-ai/claude-code";

/** npm's global prefix as the rows spell it: npm's config decides it (npm_config_prefix, an npmrc, else node's parent dir), beyond any host knob. Absolute, as the ledger folds a relative path against the cwd and hides one under a checkout. */
const NPM_PREFIX = "/<npm prefix>";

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

/** The npm package the Grok CLI's builds are also published as: its `time` map dates each version for `--cooldown`, and its `latest` tag is the installer's `stable` pointer. */
const GROK_NPM_PACKAGE = "@xai-official/grok";

/** Where the Grok installer downloads `grok-<version>-<os>-<arch>` from: x.ai, then the GCS fallback it takes when x.ai cannot be reached. */
const GROK_ARTIFACT_BASES = [
  "https://x.ai/cli",
  "https://storage.googleapis.com/grok-build-public-artifacts/cli",
] as const;

/** The installer's `os` word per platform; anything else is `linux`. */
const GROK_OS: Partial<Record<NodeJS.Platform, string>> = { darwin: "macos", win32: "windows" };

/** The names the Grok installer gives one download in its bin dir (grok 1.0.106): `agent` collides with copilot-env's launcher wherever that dir leads PATH. */
export const GROK_LINK_NAMES = ["grok", "agent", "gork"] as const;

/** The one of GROK_LINK_NAMES copilot-env removes once the installer finished: its own CLI's name. */
export const GROK_REMOVED_NAME = "agent" satisfies (typeof GROK_LINK_NAMES)[number];

/** What an `agent shell clis` install leaves of GROK_LINK_NAMES in the bin dir. */
export const GROK_KEPT_NAMES = GROK_LINK_NAMES.filter((name) => name !== GROK_REMOVED_NAME);

/** The lines the Grok POSIX installer fences its rc block with; a re-run replaces the block. */
export const GROK_PROFILE_MARKERS = [
  "# >>> grok installer >>>",
  "# <<< grok installer <<<",
] as const;

/** The profile files `agy install` appends its PATH line to, each that exists (it creates none, whatever SHELL says; agy 1.5.27 in scratch homes, 2026-12-10), in its order. */
export const AGY_PROFILE_FILES = [
  [".bashrc"],
  [".bash_profile"],
  [".profile"],
  [".zshrc"],
  [".zprofile"],
  [".config", "fish", "config.fish"],
] as const;

/** The comment `agy install` writes above its PATH line in each of those files (agy 1.5.27). */
export const AGY_PROFILE_MARKER = "# Added by Antigravity CLI installer";

/** The User PATH the Codex and Antigravity Windows installers and winget edit. */
const WINDOWS_USER_PATH = "HKCU\\Environment\\Path";

/** What lstat finds at a path: nothing, a symlink with its raw target (dangling or not), anything
 *  else, or a refusal to look (EACCES, a transient fault). Fail-closed: a reader that must not
 *  touch another tool's file treats `unreadable` as present. */
export type HostEntry =
  | { kind: "absent" }
  | { kind: "symlink"; target: string }
  | { kind: "other" }
  | { kind: "unreadable" };

/** The host an install is planned for: what the vendors' install scripts read to decide where
 *  they write. The knobs `env` carries, as the installers read them: CODEX_INSTALL_DIR and
 *  CODEX_HOME (Codex), PREFIX, ZDOTDIR, and XDG_CONFIG_HOME (the Copilot CLI), XDG_DATA_HOME,
 *  XDG_STATE_HOME, XDG_CACHE_HOME, and CLAUDE_CONFIG_DIR (Claude Code), GROK_BIN_DIR,
 *  GROK_HOME, GROK_VERSION, GROK_CHANNEL, GROK_DEPLOYMENT_KEY, and TMPDIR (the Grok CLI), and
 *  SHELL (the profile picks). */
export interface InstallHost {
  /** Picks the path flavour and each vendor's Windows arm, so any OS's plan is computable here. */
  platform: NodeJS.Platform;

  /** Picks the build a vendor's download URL names, where a pin is proven to exist before it is announced. */
  arch: NodeJS.Architecture;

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

  /** What sits at a path by lstat (HostEntry): the Grok installer's bin dir is read this way, a
   *  dangling link being as much in its way as a file. */
  entry(path: string): HostEntry;

  /** The canonical file a link chain reaches; throws where it dangles. */
  realpath(path: string): string;

  /** A regular file, through links (the shell's `-f`): what Grok's own aliases must reach to be its, and what ends Antigravity's installer early. */
  isFile(path: string): boolean;

  /** A dry run only: the files the installers planned before this one may create (a real run plans each after the last ran, so the disk answers). */
  planned?: ReadonlySet<string>;
}

/** One write an installer makes outside copilot-env's homes; a `value` is a registry value, no
 *  file, and a `remove` a deletion. A `remove` signed `by: "copilot-env"` is copilot-env's own,
 *  made once the installer finished (Vendor.ownsAlias says when); the ledger credits it so. */
export type VendorWrite =
  | { kind: "file"; path: string; detail?: string }
  | { kind: "link"; path: string; target: string; detail?: string }
  | { kind: "value"; path: string; detail: string }
  | { kind: "remove"; path: string; detail: string; by?: "copilot-env" };

/** What `--cooldown` can pin for a vendor: a GitHub release old enough (`version` spells its tag
 *  the way the installer takes it), an npm package whose `time` map dates the versions the
 *  installer takes verbatim (`artifacts` names the download the installer would make on a host;
 *  a pin is announced only once it answers), a channel the installer takes in a version's place,
 *  or nothing because the installer takes no version at all. */
type VendorReleases =
  | { kind: "github"; repo: ReleaseRepo; version(tag: string): string }
  | {
      kind: "npm";
      package: string;
      artifacts(version: string, host: InstallHost, has: (tool: string) => boolean): Artifact;
    }
  | { kind: "channel"; pin: string; label: string }
  | { kind: "none"; label: string };

/** A vendor's download for one version on one host, as its installer would make it: the
 *  pointer it probes first, the URLs it tries at that host in its order (the extensions `has`
 *  says the host can decode), and the same at its fallback host, taken only when the pointer
 *  does not answer. */
export interface Artifact {
  name: string;
  pointer: string;
  urls: string[];
  fallbackUrls: string[];
}

/** A version an installer reads from this process's environment when its line names none. */
interface InheritedPin {
  /** The variable, as the installer reads it. */
  variable: string;

  /** Its value, taken verbatim as the pin. */
  value: string;
}

/** How one vendor installs its CLI. `pin` is what `--cooldown` resolved: the channel, a release
 *  version, or null for the vendor's latest. */
export interface Vendor {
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

  /** Directories led onto the installer child's PATH, each spelled as the script itself spells
   *  it (a script's PATH test is a string match); absent for a script whose writes do not depend
   *  on what PATH holds. */
  leadPath?(host: InstallHost): string[];

  /** The pin the installer would take from this process's environment with none on its line: the
   *  plan narrates it instead of announcing latest, and leaves the variable in the child's
   *  environment as it is; absent for a script that reads none. */
  inheritedPin?(host: InstallHost): InheritedPin | null;

  /** Why the plan must not run this installer on `host` (a file of someone else's it would
   *  replace), or null; absent for an installer that replaces nothing it did not make. */
  refusal?(host: InstallHost): ScannableMessage | null;

  /** What the installer writes outside copilot-env's homes, in the order it lands them, `binary`
   *  (installedBinaryPath) among them. */
  writes(host: InstallHost, binary: string): VendorWrite[];

  /** Whether the entry at `path`, a `remove` row of `writes` signed by copilot-env, is this
   *  vendor's own alias now: the removal runs only then, never over a file of someone else's.
   *  Absent for a vendor whose names collide with nothing. */
  ownsAlias?(host: InstallHost, path: string): boolean;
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

/** The Grok installer's bin dir as its POSIX script spells it, `${GROK_BIN_DIR:-$HOME/.grok/bin}`
 *  by string concatenation: its PATH test compares strings, so a HOME with a trailing slash keeps
 *  it. The filesystem path is this normalized (grokBinDir). */
function grokBinDirSpelled(host: InstallHost): string {
  return knob(host, "GROK_BIN_DIR") ?? `${host.home}/.grok/bin`;
}

function grokBinDir(host: InstallHost): string {
  return pathOf(host).normalize(grokBinDirSpelled(host));
}

/** The Grok installer's download of `version` on `host`, as its script makes it: `grok-<version>-
 *  <os>-<arch>` from x.ai while the channel pointer there answers, else from the GCS fallback;
 *  `.zst` only with zstd on the host, `.gz` only with gzip, then the bare file (`.exe`, then bare,
 *  on Windows). */
function grokArtifacts(
  version: string,
  host: InstallHost,
  has: (tool: string) => boolean,
): Artifact {
  const os = GROK_OS[host.platform] ?? "linux";
  const arch = host.arch === "arm64" ? "aarch64" : "x86_64";
  const name = `grok-${version}-${os}-${arch}`;
  const suffixes =
    host.platform === "win32"
      ? [".exe", ""]
      : [...(has("zstd") ? [".zst"] : []), ...(has("gzip") ? [".gz"] : []), ""];
  const [primary, fallback] = GROK_ARTIFACT_BASES;
  const channel = knob(host, "GROK_CHANNEL") ?? "stable";
  return {
    name,
    pointer: `${primary}/${channel}`,
    urls: suffixes.map((suffix) => `${primary}/${name}${suffix}`),
    fallbackUrls: suffixes.map((suffix) => `${fallback}/${name}${suffix}`),
  };
}

/** The rc file the Grok POSIX installer appends its block to, by `basename "$SHELL"`: bash, zsh,
 *  and fish each have one, any other shell none. */
export function grokProfile(host: InstallHost): string | null {
  switch (posix.basename(host.env.SHELL ?? "")) {
    case "bash":
      return posix.join(host.home, ".bashrc");
    case "zsh":
      return posix.join(host.home, ".zshrc");
    case "fish":
      return posix.join(host.home, ".config", "fish", "config.fish");
    default:
      return null;
  }
}

/** A write an installer makes only when `present` exists: disclosed as it is when the file is on
 *  disk, as conditional when a dry run's earlier plan may create it, else not at all. */
function whenPresent(
  host: InstallHost,
  present: string,
  write: { path: string; detail: string },
): VendorWrite[] {
  if (host.exists(present)) return [{ kind: "file", ...write }];
  if (host.planned?.has(present)) {
    const detail = `${write.detail}, once the earlier installer creates the file`;
    return [{ kind: "file", path: write.path, detail }];
  }
  return [];
}

/** The file a chain of symlinks at `path` ends at, whether or not it exists, as the Grok installer
 *  follows it (relative targets against the link's own directory, forty links deep; a cycle or a
 *  longer chain leaves the path itself). A write through the link lands there. */
function followLinks(host: InstallHost, path: string): string {
  let current = path;
  for (let depth = 0; depth < 40; depth++) {
    const entry = host.entry(current);
    if (entry.kind !== "symlink") return current;
    current = posix.normalize(
      posix.isAbsolute(entry.target)
        ? entry.target
        : posix.join(posix.dirname(current), entry.target),
    );
  }
  return path;
}

/** The Grok POSIX installer's rc file edits, at the file a symlinked rc resolves to (the script
 *  follows the link first, dangling or not), in landing order: a `.bak.<timestamp>` copy of a file
 *  that exists and holds no block yet, on macOS bash a line sourcing ~/.bashrc in a ~/.bash_profile
 *  that exists (through its own symlink), a re-run's `.tmp.<pid>` staging file where a block
 *  already sits, then the fenced block itself. */
function grokProfileWrites(host: InstallHost): VendorWrite[] {
  const picked = grokProfile(host);
  if (picked === null) return [];
  const rc = followLinks(host, picked);
  const bashProfile = posix.join(host.home, ".bash_profile");
  const sourcingLine =
    host.platform === "darwin" && picked.endsWith(".bashrc")
      ? whenPresent(host, bashProfile, {
          path: followLinks(host, bashProfile),
          detail: "a line sourcing ~/.bashrc, when it has none",
        })
      : [];
  const rewrite: VendorWrite[] = host.exists(picked)
    ? [
        {
          kind: "file",
          path: `${rc}.tmp.<pid>`,
          detail: "a re-run's staging file where a block already sits, renamed into place",
        },
      ]
    : [];
  return [
    ...whenPresent(host, picked, {
      path: `${rc}.bak.<timestamp>`,
      detail: "a copy it keeps before its first block",
    }),
    ...sourcingLine,
    ...rewrite,
    { kind: "file", path: rc, detail: "a PATH and completions block it appends" },
  ];
}

/** The two files both Grok installers write with GROK_DEPLOYMENT_KEY set: each written when the
 *  deployment answers with it and removed when it answers without it; a request that fails leaves
 *  both in place, and none is touched without the key. */
function grokDeploymentWrites(host: InstallHost, grokHome: string): VendorWrite[] {
  if (knob(host, "GROK_DEPLOYMENT_KEY") === undefined) return [];
  const path = pathOf(host);
  return [
    {
      kind: "file",
      path: path.join(grokHome, "managed_config.toml"),
      detail:
        "the deployment's managed config, written when the deployment answers with one and removed when it answers without it",
    },
    {
      kind: "file",
      path: path.join(grokHome, "requirements.toml"),
      detail:
        "the deployment's requirements, written when the deployment answers with them and removed when it answers without them",
    },
  ];
}

/** The canonical file `path` reaches, or null for a link that dangles. */
function resolvedOrNull(host: InstallHost, path: string): string | null {
  try {
    return host.realpath(path);
  } catch {
    return null;
  }
}

/** Whether the symlink at `link` is one of Grok's own aliases: it reaches a regular file under
 *  ~/.grok/downloads/ named `grok-*`. A link that dangles, or reaches anything else, is someone
 *  else's. */
function grokOwnLink(host: InstallHost, link: string): boolean {
  const downloads = posix.join(host.home, ".grok", "downloads");
  const canonical = resolvedOrNull(host, downloads) ?? downloads;
  const target = resolvedOrNull(host, link);
  if (target === null || !host.isFile(target)) return false;
  return posix.dirname(target) === canonical && posix.basename(target).startsWith("grok-");
}

/** Whether the entry at `path`, one of the names the Grok installer gives its download in its bin
 *  dir, is Grok's own: on POSIX a symlink reaching its download (grokOwnLink); on Windows a regular
 *  file with grok.exe beside it, the rule grokForeignEntry tells a Windows alias by. */
function grokOwnsAlias(host: InstallHost, path: string): boolean {
  if (host.platform !== "win32") {
    return host.entry(path).kind === "symlink" && grokOwnLink(host, path);
  }
  return host.isFile(path) && host.isFile(win32.join(win32.dirname(path), "grok.exe"));
}

/** The entry in the Grok bin dir its installer would replace that is not Grok's own, or null,
 *  each alias classified by one lstat. On POSIX `ln -sf` takes every one of its three names, so
 *  anything there but Grok's own link is in the way; on Windows Install-Exe copies over agent.exe
 *  and gork.exe, and a Grok install always has grok.exe beside them, so an alias with no grok.exe
 *  is another tool's. */
function grokForeignEntry(host: InstallHost, bin: string): string | null {
  if (host.platform !== "win32") {
    for (const name of GROK_LINK_NAMES) {
      const path = posix.join(bin, name);
      const entry = host.entry(path);
      if (entry.kind === "absent") continue;
      if (entry.kind === "symlink" && grokOwnLink(host, path)) continue;
      return path;
    }
    return null;
  }
  if (host.entry(win32.join(bin, "grok.exe")).kind !== "absent") return null;
  for (const name of GROK_LINK_NAMES.filter((name) => name !== "grok")) {
    const path = win32.join(bin, `${name}.exe`);
    if (host.entry(path).kind !== "absent") return path;
  }
  return null;
}

/** Why the Grok installer must not run on `host`: a replacement inside its own bin dir that no
 *  PATH lead prevents (copilot-env's own `agent` under a GROK_BIN_DIR of ~/.local/bin, say). Null
 *  when the dir is free or holds Grok's own aliases. */
function grokRefusal(host: InstallHost): ScannableMessage | null {
  const bin = grokBinDir(host);
  const path = grokForeignEntry(host, bin);
  if (path === null) return null;

  const override = knob(host, "GROK_BIN_DIR");
  const where = override === undefined ? "its bin dir" : `GROK_BIN_DIR=${override}`;
  const how = host.platform === "win32" ? "a copy of" : "a link to";
  const clear = host.platform === "win32" ? "Remove-Item Env:GROK_BIN_DIR" : "unset GROK_BIN_DIR";
  return scannable({
    headline: `Grok CLI is left alone: ${path} is not Grok's, and its installer would replace it with ${how} its download (${where}).`,
    lead: "Pick one:",
    actions: [
      [`move ${path} away`, "let the installer write there"],
      ...(override === undefined ? [] : [[clear, "install under ~/.grok/bin"] as [string, string]]),
    ],
  });
}

/** The OS temp scratch the Grok POSIX installer stages in and removes again: its mktemp file and
 *  chunk directory, and with GROK_DEPLOYMENT_KEY the file the key is sent through. The tree named
 *  is the one TMPDIR spells; mktemp on macOS may pick the per-user temp dir ahead of it, which the
 *  detail says. */
function grokScratchWrite(host: InstallHost): VendorWrite {
  const staged = [
    "a compressed download and its chunk directory",
    ...(knob(host, "GROK_DEPLOYMENT_KEY") === undefined
      ? []
      : ["the authorization header file GROK_DEPLOYMENT_KEY is sent through"]),
  ].join(", ");
  const picked =
    host.platform === "darwin" ? " (on macOS, the per-user temp dir mktemp picks)" : "";
  return {
    kind: "file",
    path: tree(host, knob(host, "TMPDIR") ?? "/tmp"),
    detail: `${staged}, removed again${picked}`,
  };
}

/** Grok's user guide: docs/ under GROK_HOME, else ~/.grok, written by the binary when the
 *  installer runs it for `--version`. */
function grokGuideWrite(host: InstallHost): VendorWrite {
  const grokHome = pathOf(host).join(host.home, ".grok");
  return {
    kind: "file",
    path: tree(host, knob(host, "GROK_HOME") ?? grokHome, "docs"),
    detail: "its user guide, written by the binary when the installer runs it",
  };
}

/** The [cli] block of ~/.grok/config.toml both Grok installers own. */
function grokConfigWrite(host: InstallHost): VendorWrite {
  return {
    kind: "file",
    path: pathOf(host).join(host.home, ".grok", "config.toml"),
    detail:
      "the [cli] block it owns: the installer, and the channel when it is alpha or enterprise",
  };
}

/** Where grok's second name sits on `host`: `agent` (`agent.exe` on Windows) in its bin dir, the
 *  path the removal below takes out and health's alias row reads. */
export function grokSecondNamePath(host: InstallHost): string {
  const name = host.platform === "win32" ? `${GROK_REMOVED_NAME}.exe` : GROK_REMOVED_NAME;
  return pathOf(host).join(grokBinDir(host), name);
}

/** copilot-env's own step once the Grok installer finished: grok's `agent` is the same name as
 *  copilot-env's launcher, and a shell without the shell integration runs whichever leads PATH.
 *  Removed after each `agent shell clis` install; grok's auto-updater may put it back, which
 *  health's alias row watches. */
function grokSecondNameRemoval(host: InstallHost): VendorWrite {
  return {
    kind: "remove",
    path: grokSecondNamePath(host),
    detail: "grok's second name, the same as copilot-env's agent; copilot-env removes it",
    by: "copilot-env",
  };
}

/** The Grok Windows installer's writes (install.ps1): Install-Exe copies the download under each
 *  of its names, a copy in use renamed aside, its git helpers and MinGit best-effort, then the
 *  User PATH; copilot-env's removal of the second name last. */
function grokWindowsWrites(host: InstallHost, binary: string): VendorWrite[] {
  const grokHome = win32.join(host.home, ".grok");
  const bin = grokBinDir(host);
  return [
    {
      kind: "file",
      path: tree(host, grokHome, "downloads"),
      detail: "the binary the copies are made from, and downloads it removes again",
    },
    grokGuideWrite(host),
    {
      kind: "file",
      path: binary,
      detail:
        "a copy of the download; a copy in use is renamed aside as grok.exe.old, an older .old removed first",
    },
    {
      kind: "file",
      path: win32.join(bin, "agent.exe"),
      detail: "its second name, agent.exe.old the same way",
    },
    {
      kind: "file",
      path: win32.join(bin, "gork.exe"),
      detail: "its third name from a build that knows it, gork.exe.old the same way",
    },
    {
      kind: "file",
      path: win32.join(bin, "grove.exe"),
      detail:
        "its git hook helpers, grove-fsmonitor.exe and grove-credential.exe beside it, all three or none; an older set waits as <name>.exe.bak-<pid> meanwhile, one in use is renamed aside as <name>.exe.old",
    },
    {
      kind: "file",
      path: tree(host, host.localAppData, "grok", "git"),
      detail: "a bundled MinGit, one directory per version, when the release ships one",
    },
    {
      kind: "file",
      path: tree(host, grokHome, "completions"),
      detail: "its PowerShell completions",
    },
    grokConfigWrite(host),
    ...grokDeploymentWrites(host, grokHome),
    { kind: "value", path: WINDOWS_USER_PATH, detail: "the User PATH" },
    grokSecondNameRemoval(host),
  ];
}

export const VENDORS = {
  claude: {
    // Claude's `stable` channel runs about a week behind `latest`.
    releases: {
      kind: "channel",
      pin: "stable",
      label: "the stable channel, about a week behind latest",
    },
    npmPackage: CLAUDE_NPM_PACKAGE,
    posixLine: (pin) => `curl -fsSL ${CLAUDE_INSTALL_SH} | bash${pin === null ? "" : ` -s ${pin}`}`,
    windows: {
      kind: "powershell",
      line: (pin) =>
        pin === null
          ? `irm ${CLAUDE_INSTALL_PS1} | iex`
          : `& ([scriptblock]::Create((irm ${CLAUDE_INSTALL_PS1}))) ${pin}`,
    },
    binDir: (host) => pathOf(host).join(host.home, ".local", "bin"),
    // install.sh (read 2026-12-10) makes the download dir itself and hands over to the binary's
    // `install` step; the POSIX rows are what that step landed in a scratch home, the Windows rows
    // the vendor's documented %USERPROFILE% homes, checked against install.ps1's text alone. The
    // removals are npm's own for `uninstall --global` (the scratch home held no copy to remove).
    writes: (host, binary) => {
      const path = pathOf(host);
      const configRoot = knob(host, "CLAUDE_CONFIG_DIR");
      const downloads: VendorWrite = {
        kind: "file",
        path: tree(host, host.home, ".claude", "downloads"),
        detail: "a download it removes again",
      };
      const config: VendorWrite = {
        kind: "file",
        path: path.join(configRoot ?? host.home, ".claude.json"),
        detail: "the install method it records, when not recorded yet",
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
      const configDir = configRoot ?? posix.join(host.home, ".claude");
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
          detail: "a lock it takes and releases, in a locks/ directory made once",
        },
        {
          kind: "file",
          path: tree(host, xdg("XDG_CACHE_HOME", ".cache"), "claude"),
          detail: "staged downloads, in a staging/ directory made once",
        },
        downloads,
        { kind: "file", path: tree(host, configDir, "sessions"), detail: "made once, empty" },
        {
          kind: "file",
          path: tree(host, configDir, "backups"),
          detail: "a copy of .claude.json before each rewrite",
        },
        config,
        {
          kind: "remove",
          path: tree(host, NPM_PREFIX, "lib", "node_modules", CLAUDE_NPM_PACKAGE),
          detail: "an older npm copy, when npm holds one",
        },
        {
          kind: "remove",
          path: posix.join(NPM_PREFIX, "bin", "claude"),
          detail: "the older npm copy's launcher, when npm holds one",
        },
        {
          kind: "file",
          path: tree(host, host.home, ".npm", "_logs"),
          detail: `npm's log of the \`npm uninstall --global ${CLAUDE_NPM_PACKAGE}\` it runs, when npm is on PATH`,
        },
        {
          kind: "file",
          path: posix.join(host.home, ".npm", "_update-notifier-last-checked"),
          detail: "npm's update-check stamp from that run, when the daily check is due",
        },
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
  // AGY_PROFILE_FILES rule on POSIX. An agy already at the binary path ends either script before
  // its first write (install.sh `-f`, install.ps1 Test-Path; read 2026-12-10).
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
      const installed = host.platform === "win32" ? host.exists(binary) : host.isFile(binary);
      if (installed) return [];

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
        ...profiles.flatMap((path) =>
          whenPresent(host, path, { path, detail: "a PATH line it appends" }),
        ),
      ];
    },
  },
  // The Grok installer downloads one binary and gives it three names (GROK_LINK_NAMES): symlinks
  // in its bin dir on POSIX, copies on Windows. The binary writes its user guide under its home
  // when the installer runs it for `--version`; gork comes from a build that answers
  // `completions --name gork`.
  grok: {
    releases: { kind: "npm", package: GROK_NPM_PACKAGE, artifacts: grokArtifacts },
    npmPackage: GROK_NPM_PACKAGE,
    posixLine: (pin) => `curl -fsSL ${GROK_INSTALL_SH} | bash${pin === null ? "" : ` -s ${pin}`}`,
    windows: {
      kind: "powershell",
      line: (pin) =>
        pin === null
          ? `irm ${GROK_INSTALL_PS1} | iex`
          : `$env:GROK_VERSION = ${quotePowerShell(pin)}; irm ${GROK_INSTALL_PS1} | iex`,
    },
    binDir: grokBinDir,
    // The script links into ~/.local/bin or /usr/local/bin only when its string-match PATH test
    // misses its own BIN_DIR, so the child's PATH carries that exact spelling.
    leadPath: (host) => (host.platform === "win32" ? [] : [grokBinDirSpelled(host)]),
    refusal: grokRefusal,
    ownsAlias: grokOwnsAlias,
    // GROK_VERSION in the shell is the user's pin, as GROK_CHANNEL is their channel: install.ps1
    // reads it when its line names no version, so the plan says so instead of announcing latest
    // and leaves the value for the script to read. install.sh takes a version on its line alone.
    inheritedPin: (host) => {
      const value = knob(host, "GROK_VERSION");
      if (host.platform !== "win32" || value === undefined) return null;
      return { variable: "GROK_VERSION", value };
    },
    writes: (host, binary) => {
      if (host.platform === "win32") return grokWindowsWrites(host, binary);

      const grokHome = posix.join(host.home, ".grok");
      const bin = grokBinDir(host);
      const config = grokConfigWrite(host);
      const download = posix.join(grokHome, "downloads", "grok-<platform>");
      const link = (name: string, detail?: string): VendorWrite => ({
        kind: "link",
        path: posix.join(bin, name),
        target: download,
        ...(detail === undefined ? {} : { detail }),
      });
      return [
        grokScratchWrite(host),
        {
          kind: "file",
          path: tree(host, grokHome, "downloads"),
          detail: "the binary, and the .tmp.<pid> it is renamed from",
        },
        grokGuideWrite(host),
        link("grok"),
        link("agent", "its second name"),
        link("gork", "its third name, from a build that knows it"),
        {
          kind: "file",
          path: tree(host, grokHome, "completions"),
          detail: "its bash and zsh completions",
        },
        {
          kind: "file",
          path: posix.join(host.home, ".config", "fish", "completions", "grok.fish"),
          detail: "its fish completions, gork.fish beside it",
        },
        ...(host.exists(config.path)
          ? [
              {
                kind: "file" as const,
                path: `${config.path}.tmp.<pid>`,
                detail:
                  "a re-run's staging file where a [cli] block already sits, renamed into place",
              },
            ]
          : []),
        config,
        ...grokDeploymentWrites(host, grokHome),
        ...grokProfileWrites(host),
        grokSecondNameRemoval(host),
      ];
    },
  },
} satisfies Record<CliCommand, Vendor>;
