// Where copilot-env runs from, and what it may read there. PROJECT_ROOT is the on-disk root every
// path handed to another program is built from: in a versioned layout it is the `<top>/current`
// link, the one prefix that survives updates and version GC, and the installer
// (src/install/installer.ts) builds that layout from the same VERSIONS_DIR and CURRENT_LINK names
// root detection reads.
//
// ASSET_ROOT is distinct because an install materializes only some assets onto disk
// (`copilot-env.config` in particular is read out of the binary): the compile step
// (scripts/compile.ts) bundles every module into one file at the virtual root and embeds the
// assets beside it at their repository paths, so under a standalone this module's own directory
// IS the asset root.
import { basename, dirname, join, resolve } from "node:path";
import type { Profile } from "../copilot_api/profile.ts";
import { powershellFileArgs } from "./command.ts";
import * as fs from "./fs_facade.ts";
import { userHomeDir } from "./home.ts";
import { parseJsonRecord } from "./json.ts";
import { hideWritesUnder } from "./report_write.ts";

/** `kind` is the single source of the checkout/installed distinction: nothing downstream re-derives
 *  it from an ambient file probe, so a test can inject a sandbox root and get the matching policy
 *  with it. */
export type RootMode =
  /** The root is the source tree itself: the code we execute and the files we manage are one
   *  directory. */
  | { readonly kind: "checkout"; readonly root: string }
  /** Derived from `process.execPath`, never `import.meta.url`: inside a compiled binary that URL
   *  points into the embedded virtual filesystem, a path that exists only in-process. Paths handed
   *  to other programs (Codex's `auth.command`, Claude's `apiKeyHelper`, the preload shims) must be
   *  real on-disk paths. */
  | { readonly kind: "compiled"; readonly root: string };

/** For relocatable and staged installs. */
const ROOT_OVERRIDE_ENV = "COPILOT_ENV_INSTALL_ROOT";

/** `<top>/versions/vX.Y.Z`; the installer builds the layout root detection reads from this name. */
export const VERSIONS_DIR = "versions";

/** `<top>/current`, a symlink or junction: the one path prefix surviving updates and version GC. */
export const CURRENT_LINK = "current";

/** A junction's target reads back in the Win32 extended-length spelling (`\\?\C:\...`); the
 *  prefix is dropped so the target joins and compares like any other path. */
export function stripExtendedLengthPrefix(target: string): string {
  return target.replace(/^\\\\\?\\/, "");
}

/** Names alone must never qualify: a flat install that happens to sit at `<x>/versions/<name>`
 *  beside an unrelated `<x>/current` directory would be misrooted, and the destructive gates would
 *  then aim at `<x>`. A dangling link still qualifies: readlink works without a target, and a
 *  broken link is repairable. */
function isVersionedInstallTop(top: string): boolean {
  const link = join(top, CURRENT_LINK);
  try {
    if (!fs.lstat(link).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  let target: string;
  try {
    target = fs.readlink(link);
  } catch {
    return false;
  }
  // Junction targets read back absolute, possibly `\\?\`-prefixed and with a trailing separator; a
  // POSIX target is relative (`versions/<name>`).
  const normalized = stripExtendedLengthPrefix(target).replace(/[\\/]+$/, "");
  const parent = dirname(resolve(top, normalized));
  const versionsDir = resolve(join(top, VERSIONS_DIR));
  const sameDir =
    process.platform === "win32"
      ? parent.toLowerCase() === versionsDir.toLowerCase()
      : parent === versionsDir;
  return sameDir && !fs.entryAbsent(versionsDir);
}

/** Under a standalone, `process.execPath` is OUR binary: a bun CLI only under BUN_BE_BUN, and the
 *  root of an install rather than a checkout. Observed from the runtime's own report rather than
 *  sniffed from `import.meta.url`: the virtual filesystem root is a plain path whose spelling no
 *  contract pins. */
export function isStandaloneBinary(): boolean {
  return Bun.isStandaloneExecutable;
}

/** This module sits at `src/utils/`, so in a checkout the asset root is two steps up. */
const ASSET_ROOT_FROM_HERE = ["..", ".."] as const;

/** The embedded files, or the checkout root: read in-process only, never written or handed out. */
export const ASSET_ROOT: string = isStandaloneBinary()
  ? import.meta.dir
  : resolve(import.meta.dir, ...ASSET_ROOT_FROM_HERE);

/** `<root>/bin/copilot-env` -> `<root>`; nothing else may define the layout. In a versioned layout
 *  execPath resolves the `current` link, so the derivation lands on the version dir and the root
 *  must be the link instead: every path persisted outside the install (agent configs, rc blocks,
 *  preload paths) is built from this root and has to survive version GC. Exported for tests. */
export function derivedCompiledRoot(binaryPath: string): string {
  const derived = dirname(dirname(binaryPath));
  const versionsDir = dirname(derived);
  if (basename(versionsDir) === VERSIONS_DIR && isVersionedInstallTop(dirname(versionsDir))) {
    return join(dirname(versionsDir), CURRENT_LINK);
  }
  return derived;
}

function detectRootMode(): RootMode {
  if (!isStandaloneBinary()) return { kind: "checkout", root: ASSET_ROOT };
  const override = process.env[ROOT_OVERRIDE_ENV];
  // Taken literally, never re-derived: `agent update` uses it to aim the staged binary inside a
  // not-yet-live version root.
  if (override) return { kind: "compiled", root: resolve(override) };
  return { kind: "compiled", root: derivedCompiledRoot(process.execPath) };
}

const ROOT_MODE: RootMode = detectRootMode();

export function rootMode(): RootMode {
  return ROOT_MODE;
}

export const PROJECT_ROOT: string = ROOT_MODE.root;

/** Machine state (`.env`, `.autoupdate`) must survive updates and version GC, so it lives at the
 *  top of a versioned layout, never in a version dir.
 *
 *    <top>/current     -> <top>
 *    <top>/versions/vN -> itself, where an update's provision stage aims the child binary before
 *                         `current` moves; safe while `install --assets-only` reads no state */
export function installStateRoot(root: string = PROJECT_ROOT): string {
  const resolved = resolve(root);
  if (basename(resolved) === CURRENT_LINK && isVersionedInstallTop(dirname(resolved))) {
    return dirname(resolved);
  }
  return resolved;
}

/** Whole-root destructive operations (uninstall, update, the autoupdate preflight) refuse without
 *  `--force` on a checkout: it may hold uncommitted work, and a nuked clone is unrecoverable while
 *  a leftover install directory is a one-line `rm`. */
export function isProtectedRoot(mode: RootMode = rootMode()): boolean {
  return mode.kind === "checkout";
}

/** `bin` alone is no proof: ~/.local/bin/copilot-env would make ~/.local, which has one, a root. */
const FIXED_INSTALL_MARKERS = ["bin", "shell"] as const;

// The daemon's preload shims sit at src/scripts in an install made before their move to
// src/proxy/preload, and there in one made after it. A root is recognised with either spelling.

/** The two spellings of the shims' dir; an install root carries one of them. */
const PRELOAD_SHIM_DIRS = [join("src", "scripts"), join("src", "proxy", "preload")] as const;

/** The layout this release's `agent install` lays down; the installer's tests assert it produces exactly this. */
export const INSTALL_ROOT_MARKERS = [...FIXED_INSTALL_MARKERS, PRELOAD_SHIM_DIRS[0]] as const;

/** A checkout never has one, so it proves an install; renamed, every install reads pre-manifest. */
export const INSTALL_MANIFEST_FILE = ".copilot-env-install.json";

export interface InstallManifest {
  version: string;
  kind: "installed";
  assets: string[];
}

/** `unreadable` means we could not even look; the destructive gates read it as "cannot prove",
 *  never as `absent`. */
type InstallManifestReading =
  | { kind: "absent" }
  | { kind: "unreadable" }
  | { kind: "invalid" }
  | { kind: "valid"; manifest: InstallManifest };

export function readInstallManifest(root: string): InstallManifestReading {
  const read = fs.readTextResult(join(root, INSTALL_MANIFEST_FILE));
  if (read.kind !== "text") return { kind: read.kind };
  const record = parseJsonRecord(read.text);
  if (record === null) return { kind: "invalid" };
  const { version, kind, assets } = record;
  if (typeof version !== "string" || kind !== "installed" || !Array.isArray(assets)) {
    return { kind: "invalid" };
  }
  if (!assets.every((entry): entry is string => typeof entry === "string")) {
    return { kind: "invalid" };
  }
  return { kind: "valid", manifest: { version, kind, assets } };
}

/** The manifest requirement (through the link, or in any version dir when the link dangles) keeps
 *  the destructive gates honest: layout-shaped entries alone never qualify a versioned top for
 *  recursive deletion. */
function looksLikeVersionedInstallTop(resolved: string): boolean {
  if (!isVersionedInstallTop(resolved)) return false;
  if (readInstallManifest(join(resolved, CURRENT_LINK)).kind === "valid") return true;
  let names: string[];
  try {
    names = fs.readdir(join(resolved, VERSIONS_DIR));
  } catch {
    return false;
  }
  return names.some(
    (name) => readInstallManifest(join(resolved, VERSIONS_DIR, name)).kind === "valid",
  );
}

/** `agent uninstall` removes the resolved root wholesale, and that root is derived (two levels up
 *  from the binary, or an env override), so a binary copied somewhere unexpected would otherwise
 *  aim `rm -rf` at an unrelated directory. The mirror image of install.sh's refusal to install into
 *  `$HOME` or a filesystem root. INSTALL_ROOT_MARKERS is exported so the installer's tests can
 *  assert it produces exactly that layout. */
export function looksLikeInstallRoot(root: string): boolean {
  const resolved = resolve(root);
  if (resolved === dirname(resolved)) return false; // a filesystem root
  if (resolved === resolve(userHomeDir())) return false;
  // A valid manifest alone qualifies: a user-deleted asset dir must not make a real install
  // invisible to uninstall. A root we cannot inspect is not one we may delete. Absent or invalid
  // falls back to the markers.
  const reading = readInstallManifest(resolved);
  if (reading.kind === "valid") return true;
  if (reading.kind === "unreadable") return false;
  // A versioned top has no root manifest (the sentinel is per-version).
  if (looksLikeVersionedInstallTop(resolved)) return true;
  const present = (marker: string): boolean => fs.exists(join(resolved, marker));
  return FIXED_INSTALL_MARKERS.every(present) && PRELOAD_SHIM_DIRS.some(present);
}

/** The bash `agent` shim a program spawns directly; on Windows it is not executable. */
const AGENT_LAUNCHER: string = join(PROJECT_ROOT, "bin", "agent");

/** The Windows twin, run through PowerShell with powershellFileArgs. */
const AGENT_LAUNCHER_PS1: string = join(PROJECT_ROOT, "bin", "agent.ps1");

/** One spelling for the write sites and health's verify, or health misreads a fresh config. */
const AGENT_AUTH_GET_ARGS: readonly string[] = ["auth", "--get"];

/** The resolver argv the write sites (Codex `auth.command`, Claude apiKeyHelper) and the health
 *  verify site share byte for byte; if they drift, health stops recognizing the config the writer
 *  just wrote. `agent auth` is the default profile's alias of `agent profile auth`; a named
 *  profile's puts its name after `profile`. */
export function agentAuthGetArgs(profile: Profile = null): string[] {
  return profile === null ? [...AGENT_AUTH_GET_ARGS] : ["profile", profile, "auth", "--get"];
}

/** `--yes` because Codex and Claude run the resolver on a timer and cannot answer a prompt. One
 *  spelling, like AGENT_AUTH_GET_ARGS, so the write sites and the wiring inspectors stay
 *  byte-identical: `agent profile [<name>] proxy-token --yes`. */
export function proxyTokenArgs(profile: Profile = null): string[] {
  return ["profile", ...(profile === null ? [] : [profile]), "proxy-token", "--yes"];
}

export function proxyTokenCommand(profile: Profile = null): AgentLauncher {
  return agentLauncherCommand(proxyTokenArgs(profile));
}

/** `kind` is what a spawner switches on to put a 5.1 child inside withPowershellChildEnv, so the
 *  decision never rests on the spelling of `command`. */
export type AgentLauncher =
  | { kind: "powershell"; command: "powershell"; args: string[] }
  | { kind: "direct"; command: string; args: string[] };

/** For a program (Codex's `auth.command`) spawning `agent` directly, not from a shell: on Windows
 *  the bash launcher is not executable, so it goes through PowerShell and the `.ps1`. */
export function agentLauncherCommand(subArgs: readonly string[]): AgentLauncher {
  if (process.platform === "win32") {
    return {
      kind: "powershell",
      command: "powershell",
      args: powershellFileArgs(AGENT_LAUNCHER_PS1, subArgs),
    };
  }
  return { kind: "direct", command: AGENT_LAUNCHER, args: [...subArgs] };
}

// The install root is copilot-env's own: writes inside it are bookkeeping, never reported.
hideWritesUnder(() => installStateRoot(PROJECT_ROOT));
