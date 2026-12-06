// Where copilot-env runs from, and what it may read there. PROJECT_ROOT is the on-disk root every
// path handed to another program is built from: in a versioned layout it is the `<top>/current`
// link, the one prefix that survives updates and version GC, and the installer
// (src/install/installer.ts) builds that layout from the same VERSIONS_DIR and CURRENT_LINK names
// root detection reads.
//
// ASSET_ROOT is distinct because an install materializes only some assets onto disk
// (`copilot-env.config` in particular is read out of the binary): the compile step
// (scripts/build/compile.ts) bundles every module into one file at the virtual root and embeds the
// assets beside it at their repository paths, so under a standalone this module's own directory
// IS the asset root.
import { basename, dirname, join, resolve } from "node:path";
import * as fs from "../fs/facade.ts";
import { hideWritesUnder } from "../fs/report_write.ts";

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
export function isVersionedInstallTop(top: string): boolean {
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

/** This module sits at `src/lib/self/`, so in a checkout the asset root is three steps up. */
const ASSET_ROOT_FROM_HERE = ["..", "..", ".."] as const;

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

// The install root is copilot-env's own: writes inside it are bookkeeping, never reported.
hideWritesUnder(() => installStateRoot(PROJECT_ROOT));
