// Recognising an install: the marker layout, the per-version manifest the installer writes, and
// the versioned top, so the destructive gates (uninstall, update) never aim at a directory that
// is not ours.
import { dirname, join, resolve } from "node:path";
import * as fs from "../lib/fs/facade.ts";
import { userHomeDir } from "../lib/os/home.ts";
import { CURRENT_LINK, isVersionedInstallTop, VERSIONS_DIR } from "../lib/self/root.ts";
import { parseJsonRecord } from "../lib/text/json.ts";

/** `bin` alone is no proof: ~/.local/bin/copilot-env would make ~/.local, which has one, a root. */
const FIXED_INSTALL_MARKERS = ["bin", "shell"] as const;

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

/** The daemon's preload shims sit at src/scripts in an install made before their move to
 *  src/proxy/preload, and there in one made after it: a root is recognised with either spelling.
 *  `agent uninstall` removes the resolved root wholesale, and that root is derived (two levels up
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
