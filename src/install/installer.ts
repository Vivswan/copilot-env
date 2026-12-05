// The in-binary `agent install`: finalize an install root around the compiled binary that
// install.sh / install.ps1 downloaded to <root>/bin/copilot-env(.exe). A plan/apply split, like
// planImport/applyImportPlan in src/harness/settings_bundle/import.ts. Assets are read under ASSET_ROOT (the
// binary's embedded virtual filesystem, or the checkout); that source root equalling the install
// root is what makes a run in-place.
//
//   in-place (dev checkout)   -> shell integration only; the checkout's own files are never touched
//   assets-only (compiled)    -> the embedded assets into the aimed root; `agent update` runs the
//                                NEW binary this way inside the staged version root
//   full (compiled)           -> the VERSIONED layout at the top:
//       <top>/versions/vX.Y.Z/   one complete root per release
//       <top>/current            a link naming the live version (POSIX symlink, Windows junction)
//       <top>/bin/agent(.ps1)    stable shims dispatching THROUGH `current`
//
// Every path that outlives a release goes through `<top>/current/...`, so flipping the link is
// the whole commit of an update and old version dirs can be garbage-collected safely.
//
// A spawned binary is aimed at the root it must manage through INSTALL_ROOT_ENV: `agent update`
// aims `install --assets-only` inside the staged version root, and every post-flip spawn at
// `<top>/current`.
import { type StdioOptions, spawnSync } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import { consola } from "consola";
import { RenameRefusedError } from "../lib/fs/errno.ts";
import * as fs from "../lib/fs/facade.ts";
import { userHomeDir } from "../lib/os/home.ts";
import {
  ASSET_ROOT,
  CURRENT_LINK,
  installStateRoot,
  isStandaloneBinary,
  PROJECT_ROOT,
  stripExtendedLengthPrefix,
  VERSIONS_DIR,
} from "../lib/self/root.ts";
import { packageVersion } from "../lib/self/version.ts";
import {
  caught,
  printWrapped,
  ScannableError,
  type ScannableMessage,
} from "../lib/terminal/message.ts";
import { byCodeUnit } from "../lib/text/order.ts";
import { stripV } from "../lib/text/semver.ts";
import { quotePowerShell } from "../lib/text/shell_quote.ts";
import { runShellIntegration } from "../shell/integration.ts";
import { configSetCommand } from "../store/env_config.ts";
import { INSTALL_MANIFEST_FILE, type InstallManifest } from "./manifest.ts";
import {
  INSTALLED_BINARY_POSIX,
  INSTALLED_BINARY_WINDOWS,
  installedBinaryName,
} from "./targets.ts";

/** Embedded AND materialized whole: something outside this process opens them by path. */
export const MATERIALIZED_ASSET_DIRS = [
  "src/proxy/preload",
  "shell",
  "skills",
  ".claude-plugin",
] as const;

/** Single files the src/proxy/preload shims import; a missing one kills the daemon at module load. */
export const MATERIALIZED_ASSET_FILES = [
  "src/proxy/daemon/daemon_env.ts",
  "src/proxy/daemon/daemon_lock.ts",
  "src/proxy/daemon/daemon_shutdown.ts",
  "src/proxy/daemon/idle_watchdog.ts",
  "src/proxy/daemon/inference_activity.ts",
  "src/proxy/run_state.ts",
  "src/store/config_registry.ts",
  "src/store/env_config.ts",
  "src/store/json_store.ts",
  "src/store/paths.ts",
  "src/store/profile.ts",
  "src/store/state_store.ts",
  "src/lib/net/loopback.ts",
  "src/lib/terminal/ansi.ts",
  "src/lib/errors/error.ts",
  "src/lib/fs/file_lock.ts",
  "src/lib/fs/errno.ts",
  "src/lib/fs/disk.ts",
  "src/lib/fs/facade.ts",
  "src/lib/fs/overlay.ts",
  "src/lib/os/home.ts",
  "src/lib/os/hostname.ts",
  "src/lib/text/json.ts",
  "src/lib/terminal/logger.ts",
  "src/lib/terminal/message.ts",
  "src/lib/os/pid.ts",
  "src/lib/fs/report_write.ts",
  "src/lib/terminal/table.ts",
  "src/lib/terminal/wrap.ts",
  "src/lib/time/time.ts",
] as const;

/** NEVER materialized: read in-process through ASSET_ROOT; a copy would drift from the binary. */
export const BUNDLED_ONLY_ASSETS = ["copilot-env.config", "bunfig.toml"] as const;

/** root.ts's ROOT_OVERRIDE_ENV: aims a SPAWNED binary at the root it must manage; never rename. */
export const INSTALL_ROOT_ENV = "COPILOT_ENV_INSTALL_ROOT";

// --- The versioned layout ---------------------------------------------------------

export function versionDirName(version: string): string {
  return `v${stripV(version)}`;
}

function versionsDirPath(top: string): string {
  return join(top, VERSIONS_DIR);
}

export function versionRootPath(top: string, versionName: string): string {
  return join(top, VERSIONS_DIR, versionName);
}

export function currentLinkPath(top: string): string {
  return join(top, CURRENT_LINK);
}

/** The link target in the spelling the platform stores: RELATIVE on POSIX (the install stays
 *  relocatable), ABSOLUTE on Windows (a junction has no relative form). The plan and the flip
 *  both take it from here, so the dry run and the seam cannot disagree. */
function currentLinkTarget(top: string, versionName: string): string {
  return process.platform === "win32"
    ? versionRootPath(top, versionName)
    : join(VERSIONS_DIR, versionName);
}

/** The Windows flip: remove-then-create with a RESTORE. If the new junction cannot be created
 *  (antivirus, transient locks) the old one is put back before the error surfaces. The layout is
 *  left linkless when the restore fails too (the error below says so), when there was no previous
 *  target to put back (a first install), or when the process dies between the two calls; each is
 *  repaired by re-running the update or installer. */
function pointCurrentJunctionAt(top: string, versionName: string): void {
  const link = currentLinkPath(top);
  const target = currentLinkTarget(top, versionName);
  const previous = readCurrentTargetPath(top);
  if (!fs.entryAbsent(link)) fs.rmdir(link);
  try {
    fs.symlink(target, link, "junction");
  } catch (error) {
    if (previous === null) throw error;
    try {
      fs.symlink(previous, link, "junction");
    } catch {
      // Double fault: the layout is now LINKLESS. Say so, instead of reporting only the
      // creation failure as if nothing else changed. The `agent` shim dispatches through the
      // missing link, so the installer, aimed at this root, is the way back.
      throw new ScannableError({
        headline: "could not create the current link, nor restore its previous target.",
        evidence: [link, caught(error, (message) => message)],
        lead: "Fix:",
        actions: [
          [
            `$env:COPILOT_ENV_DIR = ${quotePowerShell(top)}; irm https://github.com/Vivswan/copilot-env/releases/latest/download/install.ps1 | iex`,
            "re-run the installer in PowerShell to re-point it",
          ],
        ],
      });
    }
    throw error;
  }
}

/**
 * THE commit step of an install or update. POSIX: build the replacement link aside and rename
 * it over, so a concurrent reader sees the old link or the new one (only the corrupt-layout
 * repair below removes first). Windows: a directory junction
 * (resolvable by every Win32 path API, PowerShell 5.1 included, and creatable without the
 * symlink privilege); Windows cannot rename over a directory entry, so replace = remove the old
 * junction (an entry delete; the target's contents are untouched), then create the new one.
 */
export function pointCurrentAt(top: string, versionName: string): void {
  if (process.platform === "win32") {
    pointCurrentJunctionAt(top, versionName);
    return;
  }
  const link = currentLinkPath(top);
  const target = currentLinkTarget(top, versionName);
  // A corrupt layout may leave a REAL directory at the link path; rename cannot replace one.
  // rmdir is non-recursive on purpose: an empty stray dir is repaired, a non-empty one is
  // unknown data and fails the flip loudly.
  try {
    if (!fs.lstat(link).isSymbolicLink()) fs.rmdir(link);
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
  }
  fs.atomicSymlink(target, link);
}

/** Targets currentLinkTarget wrote are relative on POSIX and absolute on Windows. */
function readCurrentTargetPath(top: string): string | null {
  try {
    return stripExtendedLengthPrefix(fs.readlink(currentLinkPath(top)));
  } catch {
    return null;
  }
}

export function readCurrentVersionName(top: string): string | null {
  const target = readCurrentTargetPath(top);
  if (target === null) return null;
  const name = basename(target.replace(/[\\/]+$/, ""));
  return name.length > 0 ? name : null;
}

/** Skips when the text already matches (the steady state: an update never touches the file a
 *  user's PATH points at), else writes beside and renames over; the direct-write fallback covers
 *  a rename refused by an open handle on the live file. Every shim write is announced here, once
 *  per path, on the caller's logger so an update inside the autoupdate preflight stays
 *  stderr-only. */
function writeShimFile(to: string, text: string, executable: boolean, logger: Logger): void {
  let current: string | null;
  try {
    current = fs.readText(to);
  } catch {
    current = null; // absent or unreadable: write it below
  }
  if (current === text) {
    // Still repair a lost exec bit: a crash between an earlier write and its chmod would
    // otherwise persist across retries.
    if (executable && (fs.stat(to).mode & 0o100) === 0) fs.chmod(to, 0o755);
    return;
  }
  try {
    fs.writeText(to, text, { mode: executable ? 0o755 : undefined });
  } catch (error) {
    // Only a refused publish falls back to the direct, in-place write; a failure to stage the
    // text (disk full, I/O) propagates and never truncates the live shim.
    if (!(error instanceof RenameRefusedError)) throw error;
    fs.writeText(to, text, { atomic: false });
    if (executable) fs.chmod(to, 0o755);
  }
  logger.info(`Wrote launcher shim ${to}`);
}

/** Where progress and warnings are announced: the global consola, or an update's stderr-only
 *  logger (src/autoupdate/preflight.ts), so a shim write or a post-flip problem inside
 *  `agent start` never reaches stdout. */
export interface Logger {
  info(message: string): void;
  warn(message: string | ScannableMessage): void;
  success(message: string): void;
}

function topLevelShims(top: string): FileWrite<string>[] {
  return [
    { to: join(top, "bin", "agent"), body: POSIX_CURRENT_SHIM, executable: true },
    { to: join(top, "bin", "agent.ps1"), body: POWERSHELL_CURRENT_SHIM, executable: false },
  ];
}

/** Post-flip, so warned and never raised: a locked shim must not undo a landed flip, and a
 *  failure on one shim must not skip the other (Windows can lock `agent` while `agent.ps1` is
 *  absent, and the bootstrap binary goes right after). */
function writeShimBestEffort(shim: FileWrite<string>, logger: Logger): void {
  try {
    writeShimFile(shim.to, shim.body, shim.executable, logger);
  } catch (error) {
    logger.warn(
      caught(error, (message) => `Could not refresh the launcher shim ${shim.to}: ${message}`),
    );
  }
}

/** Idempotent and cheap in the steady state (identical text with its exec bit intact is never
 *  rewritten), so every install and update commit can refresh the shims, which is also what heals a
 *  crash that flipped `current` but got no further. */
export function writeTopLevelShims(top: string, logger: Logger = consola): void {
  for (const shim of topLevelShims(top)) writeShimBestEffort(shim, logger);
}

/** Markers + .git: the shape of a LIVE source checkout (see CHECKOUT_MARKERS).
 *  Every destructive sweep in this module refuses such a root outright. */
export function isCheckoutShapedRoot(root: string): boolean {
  return (
    CHECKOUT_MARKERS.some((marker) => fs.exists(join(root, marker))) &&
    fs.exists(join(root, ".git"))
  );
}

/** The bootstrap `copilot-env(.exe)` install.sh / install.ps1 downloaded to `<top>/bin`, superseded
 *  once the plan copied it into `versions/<v>/bin/...`. */
export function bootstrapBinaryPaths(top: string): string[] {
  const binDir = join(top, "bin");
  let entries: string[];
  try {
    entries = fs.readdir(binDir);
  } catch {
    return [];
  }
  const liveName = installedBinaryName();
  return entries.filter((entry) => entry === liveName).map((entry) => join(binDir, entry));
}

export function removeBootstrapBinary(paths: readonly string[]): void {
  for (const path of paths) {
    try {
      fs.rm(path, { force: true });
    } catch {
      // still the running image (Windows); the next update sweeps it
    }
  }
}

/** The update flow keeps the new version plus the previous one, when there was one, as the
 *  rollback candidate. */
export function removeVersionDirsExcept(top: string, keep: ReadonlySet<string>): void {
  let entries: string[];
  try {
    entries = fs.readdir(versionsDirPath(top));
  } catch {
    return;
  }
  for (const entry of entries) {
    if (keep.has(entry)) continue;
    try {
      fs.rm(join(versionsDirPath(top), entry), { recursive: true, force: true });
    } catch {
      // in use; the next update retries
    }
  }
}

// --- Launcher shim texts ---------------------------------------------------------

/** Per-version bin/agent INSIDE the version root; configs reach it as `<top>/current/bin/agent`. */
const POSIX_SHIM = `#!/bin/sh
# copilot-env launcher (installed): dispatch to the compiled agent binary.
HERE="$(cd "$(dirname "$0")" && pwd)"
exec "$HERE/${INSTALLED_BINARY_POSIX}" "$@"
`;

/** POSIX_SHIM's Windows twin; exported so the installer test can pin the written text. */
export const POWERSHELL_SHIM = `# copilot-env launcher (installed): dispatch to the compiled agent binary.
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
& (Join-Path $Here '${INSTALLED_BINARY_WINDOWS}') @args
exit $LASTEXITCODE
`;

/** Top-level bin/agent, the PATH entry: a hop through `current`, rewritten only when its text or exec bit drifted. */
export const POSIX_CURRENT_SHIM = `#!/bin/sh
# copilot-env launcher (installed): dispatch through the current version link.
HERE="$(cd "$(dirname "$0")" && pwd)"
exec "$HERE/../${CURRENT_LINK}/bin/${INSTALLED_BINARY_POSIX}" "$@"
`;

/** POSIX_CURRENT_SHIM's Windows twin; a junction resolves in every Win32 path API, 5.1 included. */
const POWERSHELL_CURRENT_SHIM = `# copilot-env launcher (installed): dispatch through the current version link.
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
& (Join-Path (Split-Path -Parent $Here) '${CURRENT_LINK}\\bin\\${INSTALLED_BINARY_WINDOWS}') @args
exit $LASTEXITCODE
`;

/** The install's knobs. `assetsOnly` is how `agent update` runs the NEW binary INSIDE the staged
 *  version root, so the release that owns the assets writes them before the `current` flip makes it
 *  live. */
export interface InstallOptions {
  /** Skips the shell integration pass; 'agent shell' adds it later (the epilogue says so). */
  noShellIntegration: boolean;

  /** Wires the all-hosts PowerShell profile (profile.ps1) instead of the per-host one on Windows. */
  allHosts: boolean;

  /** Only the assets and shims, into the aimed root: no layout work, shell wiring, or epilogue. */
  assetsOnly: boolean;

  /** Print each file, shim, link, and installed-binary pass the install would do; write nothing. */
  dryRun?: boolean;
}

/** Only a checkout has these at its root; beside `.git` they mark one that no plan may clobber. */
export const CHECKOUT_MARKERS = ["package.json", "bun.lock"] as const;

/** One shell-integration pass (Windows may need two: per-host and all-hosts profiles are
 *  separate targets). */
interface ShellWiring {
  allHosts: boolean;
}

interface FileWrite<Body extends string | Uint8Array = string | Uint8Array> {
  to: string;
  body: Body;
  executable: boolean;
}

/** The complete materialization of ONE version root, in landing order: every embedded asset,
 *  the per-version launcher shims, and LAST the per-version install manifest, the sentinel root
 *  detection reads (src/install/manifest.ts), so a half-laid root never reads as installed. */
interface Materialization {
  writes: FileWrite[];
}

/** The plan applyInstallPlan runs. In the versioned arm, `binary` is null when the binary already
 *  sits in the version root or no standalone binary is running (a dev process aimed at a foreign
 *  root has none); `migration` is null when nothing was live (a fresh install) or the same version
 *  is refreshed in place; `shellWires` run through the INSTALLED binary because this process may be
 *  rooted at the top itself (the bootstrap), so its own PROJECT_ROOT-derived rc paths would not
 *  survive the layout change. */
export type InstallPlan =
  | { kind: "in-place"; root: string; shell: ShellWiring | null }
  | {
      kind: "installed";
      root: string;
      writes: FileWrite[];
      shell: ShellWiring | null;
    }
  | {
      /** The full install of a compiled binary: the versioned layout at the top root. */
      kind: "versioned";

      /** The layout's top: `<top>/bin` is on the user's PATH, `<top>/current` the live link. */
      top: string;

      /** `v<version>` (versionDirName), the directory under `<top>/versions`. */
      versionName: string;

      /** `<top>/versions/<versionName>`, the root the materialization lands in. */
      versionRoot: string;

      /** The version root's materialization, in landing order (Materialization). */
      writes: FileWrite[];

      /** Null when the binary already sits in the version root, or no standalone binary runs. */
      binary: { from: string; to: string } | null;

      /** The commit step (pointCurrentAt). */
      currentLink: { path: string; target: string };

      /** POSIX_CURRENT_SHIM and its Windows twin at `<top>/bin`, written after the flip. */
      topShims: FileWrite<string>[];

      /** The bootstrap binary at `<top>/bin`, swept once the top shims dispatch through the link. */
      bootstrapBinaryRemovals: string[];

      /** runPostFlipMigrations' range: from the version `current` named before, to this one. */
      migration: { from: string; to: string } | null;

      /** Post-flip, through the INSTALLED binary, never this process (the doc above says why). */
      shellWires: ShellWiring[];
    };

/** Canonicalize for the unsafe-target guard: the longest existing prefix resolved physically
 *  (symlinks; on Windows also junctions and 8.3 short names, via the OS realpath), the
 *  not-yet-existing tail re-appended lexically. Null when the prefix cannot be resolved (a
 *  dangling symlink, a loop, an unreadable parent), so the guard refuses rather than trust a
 *  path it cannot prove. */
function canonicalizeForGuard(path: string): string | null {
  let base = resolve(path);
  const tail: string[] = [];
  while (fs.entryAbsent(base)) {
    const parent = dirname(base);
    if (parent === base) break; // walked off the root; realpath below decides
    tail.unshift(basename(base));
    base = parent;
  }
  try {
    base = fs.realpath(base);
  } catch {
    return null;
  }
  return tail.length > 0 ? join(base, ...tail) : base;
}

/** The REAL canonical twin of the shell installers' pre-download check: they only absolutize
 *  lexically and compare strings, so an alias of the home directory (a symlink, a Windows
 *  junction or 8.3 short name) or of a filesystem root has to be caught here, where the writes
 *  and removals are planned. */
function unsafeRootReason(root: string): string | null {
  const canonical = canonicalizeForGuard(root);
  if (canonical === null) return "its canonical path cannot be resolved";
  if (canonical === dirname(canonical)) return "it is a filesystem root";
  const home = canonicalizeForGuard(userHomeDir());
  if (home !== null) {
    const sameAsHome =
      process.platform === "win32"
        ? canonical.toLowerCase() === home.toLowerCase()
        : canonical === home;
    if (sameAsHome) return "it is the home directory";
  }
  return null;
}

/** The bytes are read here, in-process, rather than copied at apply time: the source side may be
 *  a compiled VFS path, which only in-process reads reach. `.sh` files get the executable bit:
 *  they are the only embedded assets ever handed to an OS exec directly. */
function assetWrite(sourceRoot: string, root: string, rel: string): FileWrite {
  return {
    to: join(root, rel),
    body: fs.readBytes(join(sourceRoot, rel)),
    executable: rel.endsWith(".sh"),
  };
}

/** Sorted for determinism. */
function collectAssetCopies(sourceRoot: string, root: string, dir: string): FileWrite[] {
  const copies: FileWrite[] = [];
  const walk = (rel: string): void => {
    const names = fs.readdir(join(sourceRoot, rel)).sort(byCodeUnit);
    for (const name of names) {
      const entryRel = join(rel, name);
      if (fs.stat(join(sourceRoot, entryRel)).isDirectory()) walk(entryRel);
      else copies.push(assetWrite(sourceRoot, root, entryRel));
    }
  };
  walk(dir);
  return copies;
}

function guardInstalledTarget(root: string): void {
  // The root is DERIVED (from the binary's location, or the COPILOT_ENV_INSTALL_ROOT override)
  // and the writes and removals aim at it, so an unsafe target is refused before anything is
  // planned. The shell installers keep only a lexical pre-check; this is the canonical one.
  const unsafe = unsafeRootReason(root);
  if (unsafe !== null) {
    throw new Error(`refusing to install into ${root}: ${unsafe}`);
  }

  // A live checkout reached through COPILOT_ENV_INSTALL_ROOT (`.git` is a directory, or a file in
  // a worktree).
  if (isCheckoutShapedRoot(root)) {
    throw new Error(
      `refusing to install into ${root}: it holds ${CHECKOUT_MARKERS.join(
        " or ",
      )} beside .git, so it is a source checkout, and installing would overwrite its bin/agent ` +
        `and working files`,
    );
  }
}

/** The writes of one version root. The per-version shims are the installed variant: the checkout's
 *  bin/agent is the dev one, and an install never overwrites a checkout, so the two texts never
 *  compete for one file. What each embedded asset class is for:
 *    MATERIALIZED_ASSET_DIRS   -> opened by path from outside this process: the daemon's
 *                                 `--preload` shims, the shell payload the rc block sources, the
 *                                 plugin/skill surface other tools read; `src/proxy/preload` goes WHOLE
 *                                 because the daemon loads a per-credential subset of the shims
 *                                 (src/proxy/float/shims.ts) whose entrypoints import siblings
 *    MATERIALIZED_ASSET_FILES  -> the shims' local import closure OUTSIDE those dirs, which the
 *                                 daemon's bun resolves on real disk in the install root; pinned
 *                                 bidirectionally by test/install/installer_pinning.e2e.test.ts
 *    BUNDLED_ONLY_ASSETS       -> read in-process through ASSET_ROOT, the binary's embedded virtual
 *                                 filesystem, so a copy in the install root would be read by
 *                                 nothing; still verified present here, since absent from the
 *                                 binary means a broken build (copilot-env.config:
 *                                 readProjectConfig, the float bounds; bunfig.toml:
 *                                 readInstallMinimumReleaseAge, the float's default release
 *                                 cooldown) */
function planMaterialization(root: string, sourceRoot: string): Materialization {
  const embedded = [
    ...MATERIALIZED_ASSET_DIRS,
    ...MATERIALIZED_ASSET_FILES,
    ...BUNDLED_ONLY_ASSETS,
  ];
  for (const asset of embedded) {
    if (!fs.exists(join(sourceRoot, asset))) {
      throw new Error(
        `embedded assets are missing ${asset}; the compile step (scripts/compile.ts) did not embed it`,
      );
    }
  }
  const writes: FileWrite[] = [];
  for (const dir of MATERIALIZED_ASSET_DIRS) {
    writes.push(...collectAssetCopies(sourceRoot, root, dir));
  }
  for (const file of MATERIALIZED_ASSET_FILES) writes.push(assetWrite(sourceRoot, root, file));
  const manifest: InstallManifest = {
    version: packageVersion(),
    kind: "installed",
    assets: [...MATERIALIZED_ASSET_DIRS, ...MATERIALIZED_ASSET_FILES],
  };
  writes.push(
    { to: join(root, "bin", "agent"), body: POSIX_SHIM, executable: true },
    { to: join(root, "bin", "agent.ps1"), body: POWERSHELL_SHIM, executable: false },
    {
      to: join(root, INSTALL_MANIFEST_FILE),
      body: `${JSON.stringify(manifest, null, 2)}\n`,
      executable: false,
    },
  );
  return { writes };
}

function defaultBinarySource(): string | null {
  return isStandaloneBinary() ? process.execPath : null;
}

/** Exported for tests; `runInstall` is the composed entry point. */
export function buildInstallPlan(
  options: InstallOptions,
  root: string = PROJECT_ROOT,
  sourceRoot: string = ASSET_ROOT,
  binarySource: string | null = defaultBinarySource(),
): InstallPlan {
  const shell: ShellWiring | null =
    options.noShellIntegration || options.assetsOnly ? null : { allHosts: options.allHosts };

  // The discriminant IS rootMode's, over the arguments: root.ts sets ASSET_ROOT === PROJECT_ROOT
  // for a checkout and splits them for a compiled binary (embedded files vs install root). Gating
  // on `rootMode()` would ignore the parameters and make the installed branch unreachable from a
  // test, which is exactly the branch worth testing.
  if (resolve(sourceRoot) === resolve(root)) {
    return { kind: "in-place", root, shell };
  }

  if (options.assetsOnly) {
    // INTO the aimed root exactly: an update aims this inside a staged version root.
    guardInstalledTarget(root);
    return {
      kind: "installed",
      root,
      ...planMaterialization(root, sourceRoot),
      shell: null,
    };
  }

  // A FULL install builds the versioned layout at the top root, whichever spelling of it this
  // process was aimed at (the top during bootstrap, the `current` link from an installed binary).
  const top = installStateRoot(root);
  guardInstalledTarget(top);

  const versionName = versionDirName(packageVersion());
  const versionRoot = versionRootPath(top, versionName);
  const previous = readCurrentVersionName(top);
  const binaryTarget = join(versionRoot, "bin", installedBinaryName());
  // CANONICAL identity, not lexical: a binary running through the `current` link names its own
  // file twice (`<top>/current/bin/...` vs the version path), and copyFileSync onto the same
  // inode TRUNCATES it before reading.
  const sameFile =
    binarySource !== null &&
    canonicalizeForGuard(binarySource) !== null &&
    canonicalizeForGuard(binarySource) === canonicalizeForGuard(binaryTarget);
  const binary =
    binarySource !== null && !sameFile ? { from: binarySource, to: binaryTarget } : null;

  return {
    kind: "versioned",
    top,
    versionName,
    versionRoot,
    ...planMaterialization(versionRoot, sourceRoot),
    binary,
    currentLink: { path: currentLinkPath(top), target: currentLinkTarget(top, versionName) },
    topShims: topLevelShims(top),
    bootstrapBinaryRemovals: bootstrapBinaryPaths(top),
    migration:
      previous === null || previous === versionName ? null : { from: previous, to: versionName },
    shellWires: shell === null ? [] : [shell],
  };
}

/** In place: a same-version reinstall refreshes the live version root where it stands. */
function applyMaterialization(m: Materialization): void {
  for (const { to, body, executable } of m.writes) {
    fs.mkdir(dirname(to));
    if (typeof body === "string") fs.writeText(to, body, { atomic: false });
    else fs.writeBytes(to, body, { atomic: false });
    if (executable) fs.chmod(to, 0o755);
  }
}

/**
 * THE post-flip migration step, for every path that moves `current` from one version to another:
 * `agent update` (src/autoupdate/apply.ts) and a full `agent install` over a prior version. Runs
 * `agent migrate <from> <to>` on the INSTALLED binary aimed at `<top>/current`: the migrations must
 * load from the new code and see the finished layout, and this process may be the OLD binary (an
 * update) or the bootstrap rooted at the top itself (an install). Best-effort by contract: `current`
 * has already moved, so a failure warns with the manual command and never fails the run.
 */
export function runPostFlipMigrations(
  top: string,
  binary: string,
  from: string,
  to: string,
  stdio: StdioOptions,
  logger: Logger,
): void {
  const args = ["migrate", stripV(from), stripV(to)];
  const retry = `re-run it with \`agent ${args.join(" ")}\``;
  if (fs.dryRunActive()) {
    logger.warn(
      `Would run the new release's migrations through ${binary}: agent ${args.join(
        " ",
      )} (preview them: agent ${args.join(" ")} --dry-run).`,
    );
    return;
  }
  try {
    // biome-ignore lint/plugin/no_unbounded_child_spawn: the new release's migrations run for the user on inherited stdio
    const result = spawnSync(binary, args, {
      cwd: top,
      stdio,
      env: { ...process.env, [INSTALL_ROOT_ENV]: currentLinkPath(top) },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      logger.warn(
        `Post-update migrations reported a problem; see the output above, then ${retry}.`,
      );
    }
  } catch (error) {
    logger.warn(
      caught(error, (message) => `Post-update migrations could not run: ${message}; ${retry}.`),
    );
  }
}

/** Runs through the INSTALLED binary aimed at `<top>/current`, because only a process rooted at
 *  the link derives rc-block paths that survive updates and GC. A failed pass warns with the
 *  manual command and the install stands. */
function wireShellsThroughInstalledBinary(
  top: string,
  versionRoot: string,
  wires: readonly ShellWiring[],
): void {
  if (wires.length === 0) return;
  const binary = join(versionRoot, "bin", installedBinaryName());
  if (!fs.exists(binary)) {
    consola.warn("No installed binary to wire the shell with; run 'agent shell' afterwards.");
    return;
  }
  for (const wire of wires) {
    const args = ["shell", ...(wire.allHosts ? ["--all-hosts"] : [])];
    if (fs.dryRunActive()) {
      consola.info(
        `Would wire the shell integration through ${binary}: agent ${args.join(
          " ",
        )} (preview it: agent ${args.join(" ")} --dry-run).`,
      );
      continue;
    }
    // biome-ignore lint/plugin/no_unbounded_child_spawn: the shell integration runs for the user on inherited stdio
    const result = spawnSync(binary, args, {
      cwd: top,
      stdio: "inherit",
      env: { ...process.env, [INSTALL_ROOT_ENV]: currentLinkPath(top) },
    });
    if (result.error || result.status !== 0) {
      consola.warn("Shell integration reported a problem; run 'agent shell' to retry.");
    }
  }
}

export function applyInstallPlan(plan: InstallPlan): void {
  if (plan.kind === "installed") {
    applyMaterialization(plan);
    consola.success("Installed the copilot-env runtime files.");
  }

  if (plan.kind === "versioned") {
    // Prepare the version root completely BEFORE the flip: any failure up to pointCurrentAt
    // leaves whatever was live before fully live. Deliberate exception: a SAME-VERSION reinstall
    // refreshes the live version root in place; staging plus a dir swap is not available under
    // a running image on Windows.
    applyMaterialization(plan);
    if (plan.binary !== null) {
      fs.mkdir(dirname(plan.binary.to));
      fs.copyFile(plan.binary.from, plan.binary.to);
      if (process.platform !== "win32") fs.chmod(plan.binary.to, 0o755);
    }
    pointCurrentAt(plan.top, plan.versionName);
    for (const shim of plan.topShims) writeShimBestEffort(shim, consola);
    consola.success(`Installed copilot-env ${plan.versionName} (live via the current link).`);
    if (plan.migration !== null) {
      runPostFlipMigrations(
        plan.top,
        join(plan.versionRoot, "bin", installedBinaryName()),
        plan.migration.from,
        plan.migration.to,
        "inherit",
        consola,
      );
    }
    wireShellsThroughInstalledBinary(plan.top, plan.versionRoot, plan.shellWires);
    removeBootstrapBinary(plan.bootstrapBinaryRemovals);
    return;
  }

  if (plan.shell === null) return;
  runShellIntegration({ kind: "wire", allHosts: plan.shell.allHosts });
}

/** `--assets-only` is src/autoupdate/apply.ts's internal step, so it gets no first-install epilogue. */
function printEpilogue(options: InstallOptions): void {
  console.log("");
  if (options.noShellIntegration) {
    printWrapped("Done. Shell integration was skipped; run 'agent shell' to enable it.");
  } else {
    printWrapped(
      process.platform === "win32"
        ? "Done. Restart PowerShell to load the integration."
        : "Done. Restart your shell to load the integration.",
    );
  }
  console.log("");
  printWrapped("Next steps:");
  // CLIs first: `agent init` auto-detects Direct by smoke-testing the installed CLI, so a
  // machine without one lands on the proxy.
  printWrapped(
    `  1. Run 'agent shell clis' to install the Claude and Codex CLIs ('${configSetCommand(
      "shell.launchers",
      "true",
    )}' adds the cl/co/cx shortcuts).`,
  );
  printWrapped(
    "  2. Run 'agent init' to set up Codex + Claude (it picks GitHub Copilot Direct or the local proxy), then tells you whether you need 'agent start' (only for the proxy).",
  );
}

export function runInstall(options: InstallOptions): void {
  applyInstallPlan(buildInstallPlan(options));
  // The CLI boundary collects a dry run (this layer never imports the command layer); the plan
  // print stands in for the epilogue.
  if (options.assetsOnly || options.dryRun) return;
  if (options.noShellIntegration) {
    consola.info("Skipping shell integration (--no-shell-integration).");
  }
  printEpilogue(options);
}
