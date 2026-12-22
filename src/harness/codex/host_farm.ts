// The per-host CODEX_HOME symlink farm (Linux/macOS): its path under the `codex.home` root, the
// probe that proves a farm ours, the plan the `codex.host` key derives, and the build.
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { errMessage } from "../../lib/errors/error.ts";
import { isEnoentOrNotdir } from "../../lib/fs/errno.ts";
import * as fs from "../../lib/fs/facade.ts";
import { isDir, isFile } from "../../lib/fs/facade.ts";
import { reportWrite } from "../../lib/fs/report_write.ts";
import { getSanitizedHostname } from "../../lib/os/hostname.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { CopilotEnvRunState } from "../../proxy/run_state.ts";
import type { CodexHomePrefs } from "../../store/config_registry.ts";
import { CopilotEnvConfig } from "../../store/env_config.ts";
import { resolveAgentCli } from "../cli/clis.ts";
import { readTomlConfig } from "../toml_config.ts";
import {
  CODEX_PROVIDER_ID,
  CODEX_TELEMETRY_OFF,
  codexConfigPath,
  codexFarmHostsDir,
} from "./paths.ts";

const logger = createStderrLogger();

// Resolved absolute at its one source: it is recorded, exported into shells, and removed by this
// path, so a relative HOME must never make it cwd-dependent. The farm lives under the `codex.home`
// root when that key is set (`<codex-home>/hosts/<hostname>`), else under ~/.codex.
export function getHostLocalCodexHome(
  root: string | null = codexHomePrefsOrDerived().explicit,
): string {
  return path.resolve(codexFarmHostsDir(root ?? undefined), getSanitizedHostname());
}

/** What probeCodexFarm found at the host home; "not wired" covers the build's empty seed, a foreign
 *  config, and an unparseable one alike. */
interface CodexHostFarm {
  /** The farm's CODEX_HOME (getHostLocalCodexHome), whether it exists yet or not. */
  hostHome: string;

  /** The farm directory exists (a half-built farm counts). */
  present: boolean;

  /** Its config.toml selects OUR managed provider: proof the farm is copilot-env's. */
  wired: boolean;

  /** The dir or config.toml probe failed other than by absence, so `present` and `wired` are unproven. */
  probeError: string | null;

  /** Recorded in run state AFTER the config write succeeded. */
  active: boolean;
}

export function codexHostFarm(prefs: CodexHomePrefs = codexHomePrefsOrDerived()): CodexHostFarm {
  const hostHome = getHostLocalCodexHome(prefs.explicit);
  return {
    hostHome,
    ...probeCodexFarm(hostHome),
    active: new CopilotEnvRunState().read().codexHome === hostHome,
  };
}

/** The farm facts for any path, ours or not: `agent uninstall` asks it about the recorded farm before
 *  deleting, since the record alone never authorizes a delete (see isOurFarm). */
export function probeCodexFarm(
  hostHome: string,
): Pick<CodexHostFarm, "present" | "wired" | "probeError"> {
  let viaLink: boolean;
  try {
    viaLink = fs.lstat(hostHome).isSymbolicLink();
  } catch (e) {
    return { present: false, wired: false, probeError: isEnoentOrNotdir(e) ? null : errMessage(e) };
  }
  try {
    // Wiring reached THROUGH a symlink (the home or its config.toml) is someone else's tree, never
    // proof the farm is ours.
    const configPath = codexConfigPath(hostHome);
    if (viaLink || (lexists(configPath) && isSymlinkPath(configPath))) {
      return { present: true, wired: false, probeError: null };
    }
    const read = readTomlConfig(configPath);
    const wired = read.kind === "ok" && read.doc.model_provider === CODEX_PROVIDER_ID;
    return { present: true, wired, probeError: null };
  } catch (e) {
    return { present: true, wired: false, probeError: isEnoentOrNotdir(e) ? null : errMessage(e) };
  }
}

/** The single decision the derivation (withCodexHostFarm) and the settings-import plan share.
 *  `leave` = something sits at the farm path that is not proven ours (no record, no managed
 *  wiring). */
type CodexHostFarmPlan = { action: "build" | "verify" | "remove" | "leave" | "none" };

/** The activation record alone proves only that we built something there once; the user may have
 *  replaced it since, so it never authorizes a delete. */
function isOurFarm(farm: CodexHostFarm): boolean {
  return farm.wired;
}

export function planCodexHostFarm(
  enabled: boolean,
  farm: CodexHostFarm,
  platform: NodeJS.Platform = process.platform,
): CodexHostFarmPlan {
  if (platform === "win32") return { action: "none" };
  if (enabled) return { action: farm.present ? "verify" : "build" };
  if (!farm.present && farm.probeError === null) return { action: "none" };
  // Never delete what we cannot prove is ours right now: a foreign dir, a symlink, a half-built
  // leftover, an unprobeable path.
  return isOurFarm(farm) ? { action: "remove" } : { action: "leave" };
}

/** Runs on every read path (`--check`, health, the wiring read-back), where an unreadable store
 *  must not throw: it reads as the built-in derivation (no path, farm off). */
export function codexHomePrefsOrDerived(): CodexHomePrefs {
  try {
    return new CopilotEnvConfig().codexHomePrefs();
  } catch {
    return { explicit: null, hostFarm: false };
  }
}

/** The farm's disagreement with the `codex.host` key (each kind's line says what the next wiring
 *  pass does about it), or null when they agree. */
export type CodexHostDrift = { kind: "missing" | "inactive" | "disabled"; hostHome: string };

export function codexHostDrift(
  config: CopilotEnvConfig = new CopilotEnvConfig(),
): CodexHostDrift | null {
  // No farm can exist on Windows, so a farm-shaped path there (a shared home) is not ours.
  if (process.platform === "win32") return null;
  const prefs = config.codexHomePrefs();
  return codexHostDriftFrom(prefs.hostFarm, codexHostFarm(prefs));
}

/** Over already-gathered farm facts: health probes them through its own seams. */
export function codexHostDriftFrom(enabled: boolean, farm: CodexHostFarm): CodexHostDrift | null {
  if (!enabled) return isOurFarm(farm) ? { kind: "disabled", hostHome: farm.hostHome } : null;
  if (!farm.wired) return { kind: "missing", hostHome: farm.hostHome };
  return farm.active ? null : { kind: "inactive", hostHome: farm.hostHome };
}

/** The one-line report of a drift, shared by `agent profile check --codex` and `agent health`. */
export function codexHostDriftLine(drift: CodexHostDrift): string {
  switch (drift.kind) {
    case "missing":
      return `codex.host is on but the per-host CODEX_HOME farm is missing at ${drift.hostHome}; run \`agent profile sync\` to rebuild it`;
    case "inactive":
      // A farm built under another root (or before a rebuild) is wired but unrecorded: `agent
      // uninstall` would not delete it until a pass records it again.
      return (
        `codex.host is on but no completed wiring pass is recorded for the per-host CODEX_HOME ` +
        `farm at ${drift.hostHome}; run \`agent profile sync\` to record it`
      );
    case "disabled":
      return `codex.host is off but a per-host CODEX_HOME farm is still present at ${drift.hostHome}; run \`agent profile sync\` to remove it`;
  }
}

// --- small fs probes ---------------------------------------------------------
// A stat/read failure means "not that kind of thing", never an error. The mutating operations below
// are the opposite: they throw, and the failure surfaces through the farm error.

function lexists(p: string): boolean {
  try {
    fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

function readlinkOrEmpty(p: string): string {
  try {
    return fs.readlink(p);
  } catch {
    return "";
  }
}

// An unreadable side counts as "not equal", so callers refuse rather than merge.
function filesEqual(a: string, b: string): boolean {
  try {
    return Buffer.compare(fs.readBytes(a), fs.readBytes(b)) === 0;
  } catch {
    return false;
  }
}

function isSymlinkPath(p: string): boolean {
  try {
    return fs.lstat(p).isSymbolicLink();
  } catch {
    return false;
  }
}

// --- fs operations that throw on failure --------------------------------------
// Every mutation goes through the reporting seam, which names the path it changed (nothing hidden);
// what the farm did to it rides as the line's detail.

// Symlinked directories are not descended into.
function listDescendants(root: string): string[] {
  return fs.readdirEntries(root).flatMap((entry) => {
    const entryPath = path.join(root, entry.name);
    const descend = !entry.isSymbolicLink() && entry.isDirectory();
    return descend ? [entryPath, ...listDescendants(entryPath)] : [entryPath];
  });
}

// Symlinks are preserved as links.
function mergeDirInto(localPath: string, sharedPath: string): void {
  const entries = fs.readdirEntries(localPath);
  for (const entry of entries) {
    const src = path.join(localPath, entry.name);
    const dst = path.join(sharedPath, entry.name);
    if (entry.isSymbolicLink()) {
      const target = fs.readlink(src);
      if (lexists(dst)) {
        const dstIsSymlink = isSymlinkPath(dst);
        const dstIsDir = isDir(dst);
        if (dstIsSymlink || !dstIsDir) fs.rm(dst, { force: true, detail: "replaced by a link" });
      }
      fs.symlink(target, dst);
    } else if (entry.isDirectory()) {
      copyTree(src, dst);
    } else {
      fs.copyFile(src, dst, `copied from ${src}`);
    }
  }
}

/** Names every entry it writes; symlinks are copied as links. */
function copyTree(src: string, dst: string): void {
  fs.mkdir(dst);
  for (const entry of fs.readdirEntries(src)) {
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isSymbolicLink()) {
      const target = fs.readlink(from);
      // An existing link here already passed the merge validation (same target).
      fs.rm(to, { force: true, detail: "replaced by a link" });
      fs.symlink(target, to);
    } else if (entry.isDirectory()) {
      copyTree(from, to);
    } else {
      fs.copyFile(from, to, `copied from ${from}`);
    }
  }
}

function ensureParentDir(p: string): void {
  fs.mkdir(path.dirname(p));
}

// === CODEX_HOME symlink farm (seeding) ===

function warnExistingCodexPath(p: string): void {
  logger.warn(`Leaving existing Codex path unchanged: ${p}`);
}

// "refused" is a normal outcome (the caller warns and moves on), not an error; filesystem failures
// throw instead.
type PromoteResult = "promoted" | "refused";

/** How a host-local directory reaches the shared root, judged once (reads only) by the preflight
 *  and the builder alike. The builder creates the shared directory first, so a missing one is an
 *  empty one here and every local entry is copied into it.
 *    merge    -> every local entry fits the shared directory (same-target links, equal files,
 *                directories where directories go): copied in, the local tree removed
 *    refused  -> the merge would overwrite shared content: warned, local left unchanged, no link */
type PromoteDecision = "merge" | "refused";

/** Whether one local entry fits where it would land in the shared directory: a link onto nothing
 *  or onto a link with the same target text, a directory onto nothing or a directory, a file onto
 *  nothing or an equal file. A link in the way, or an entry of any other kind, does not. */
function entryFits(entry: string, targetPath: string): boolean {
  if (isSymlinkPath(entry)) {
    if (isSymlinkPath(targetPath)) return readlinkOrEmpty(entry) === readlinkOrEmpty(targetPath);
    return !lexists(targetPath);
  }
  if (!lexists(targetPath)) return isDir(entry) || isFile(entry);
  if (isSymlinkPath(targetPath)) return false;
  if (isDir(entry)) return isDir(targetPath);
  if (isFile(entry)) return isFile(targetPath) && filesEqual(entry, targetPath);
  return false;
}

function promoteDecision(localPath: string, sharedPath: string): PromoteDecision {
  if (lexists(sharedPath) && (isSymlinkPath(sharedPath) || !isDir(sharedPath))) {
    return "refused";
  }
  for (const entry of listDescendants(localPath)) {
    const targetPath = path.join(sharedPath, path.relative(localPath, entry));
    if (!entryFits(entry, targetPath)) return "refused";
  }
  return "merge";
}

// Refused (warning, local dir left unchanged) when the merge would overwrite existing shared
// content.
function promoteCodexDirToSharedIfSafe(localPath: string, sharedPath: string): PromoteResult {
  switch (promoteDecision(localPath, sharedPath)) {
    case "refused":
      warnExistingCodexPath(localPath);
      return "refused";
    case "merge":
      // TOCTOU: the merge below races the decision above; accepted, startup-only flow.
      mergeDirInto(localPath, sharedPath);
      fs.rm(localPath, { recursive: true, force: true, detail: "merged into the shared root" });
      return "promoted";
  }
}

/** The prime runs before any config exists in the home, so its switches ride as `-c` overrides. */
function telemetryOffArgs(): string[] {
  return Object.entries(CODEX_TELEMETRY_OFF).flatMap(([table, keys]) =>
    Object.entries(keys).flatMap(([key, value]) => ["-c", `${table}.${key}=${value}`]),
  );
}

function primeSharedCodexHomeIfMissing(sharedRoot: string): void {
  // The prime is codex's own first run, outside the seam: a dry run must not spawn it, and lands
  // the shared root's mkdir through the facade instead.
  if (fs.dryRunActive()) return;
  // Proven absence only: a look that failed (permissions, a blip) must not start a prime whose scan
  // below would then name an existing tree as newly created.
  try {
    fs.lstat(sharedRoot);
    return;
  } catch (e) {
    if (!isEnoentOrNotdir(e)) return;
  }
  // No codex, or an npm shim this build cannot spawn (the launch refuses it by name): the prime
  // is a convenience, so either skips it.
  const codex = resolveAgentCli("codex");
  if (codex.kind !== "found") return;

  // Codex itself creates the shared home before we seed and symlink into it. The prime is a
  // convenience, never a build failure, so spawnSync's result (a nonzero exit, ENOENT, and the
  // timeout land there; none throw) is ignored on purpose.
  //   CODEX_HOME set explicitly -> an inherited value (our own farm export) would send codex's
  //                                writes elsewhere; the scan below covers exactly the home given
  spawnSync(codex.path, ["exec", ...telemetryOffArgs()], {
    input: "hi\n",
    stdio: ["pipe", "ignore", "ignore"],
    timeout: 10_000,
    env: { ...process.env, CODEX_HOME: sharedRoot },
  });
  // The root was absent, so everything under it now is what the prime made: a write asked for by
  // us, named by us. A root that came back as a symlink is named as the one entry it is, never
  // walked into.
  if (!lexists(sharedRoot)) return;
  reportWrite("created", sharedRoot);
  if (isDir(sharedRoot) && !isSymlinkPath(sharedRoot)) reportTreeCreated(sharedRoot);
}

/** Each level names all its entries in readdir order, then recurses into its directories; a level
 *  that cannot be listed leaves its whole subtree unnamed. */
function reportTreeCreated(dir: string): void {
  let entries: fs.DirEntry[];
  try {
    entries = fs.readdirEntries(dir);
  } catch {
    return;
  }
  const dirs: string[] = [];
  for (const entry of entries) {
    const made = path.join(dir, entry.name);
    reportWrite("created", made);
    if (!entry.isSymbolicLink() && entry.isDirectory()) dirs.push(made);
  }
  for (const sub of dirs) reportTreeCreated(sub);
}

function seedLocalCodexFileIfMissing(
  localPath: string,
  sharedPath: string,
  createPlaceholder: boolean,
  role: string,
): void {
  if (lexists(localPath)) {
    if (isSymlinkPath(localPath)) {
      logger.warn(
        `Skipping local Codex seed because the path already exists as a symlink: ${localPath}`,
      );
    }
    return;
  }

  if (isFile(sharedPath)) {
    ensureParentDir(localPath);
    fs.copyFile(sharedPath, localPath, `${role}, seeded from ${sharedPath}`);
  } else if (createPlaceholder) {
    ensureParentDir(localPath);
    fs.writeText(localPath, "", { atomic: false, detail: `${role}, empty`, secretKeys: [] });
  }
}

// Without `createPlaceholder` the shared file only appears once Codex writes it (the host symlink
// dangles until then).
function seedSharedCodexFileIfMissing(sharedPath: string, createPlaceholder: boolean): void {
  if (createPlaceholder && !lexists(sharedPath)) {
    ensureParentDir(sharedPath);
    fs.writeText(sharedPath, "", { atomic: false, detail: "empty seed", secretKeys: [] });
  }
}

function ensureCodexDirSymlink(localPath: string, sharedPath: string): void {
  if (isSymlinkPath(localPath)) {
    if (readlinkOrEmpty(localPath) !== sharedPath) warnExistingCodexPath(localPath);
    return;
  }

  if (isDir(localPath)) {
    if (promoteCodexDirToSharedIfSafe(localPath, sharedPath) === "refused") return;
  } else if (lexists(localPath)) {
    warnExistingCodexPath(localPath);
    return;
  }

  if (!lexists(localPath)) {
    ensureParentDir(localPath);
    fs.symlink(sharedPath, localPath);
  }
}

// A host-local copy identical to the shared file becomes a symlink, so future desktop updates read
// and write the same shared state.
function ensureCodexFileSymlink(localPath: string, sharedPath: string): void {
  if (isSymlinkPath(localPath)) {
    if (readlinkOrEmpty(localPath) !== sharedPath) warnExistingCodexPath(localPath);
    return;
  }

  if (isFile(localPath)) {
    if (!filesEqual(localPath, sharedPath)) {
      warnExistingCodexPath(localPath);
      return;
    }
    fs.rm(localPath, { force: true, detail: "identical to the shared copy" });
  } else if (lexists(localPath)) {
    warnExistingCodexPath(localPath);
    return;
  }

  ensureParentDir(localPath);
  fs.symlink(sharedPath, localPath);
}

// --- the farm layout, as data ------------------------------------------------
// Every entry name is an on-disk contract with the Codex desktop app: renaming one is a layout
// change, not a refactor.

// Host-local scratch: real directories, never shared or symlinked.
const HOST_LOCAL_DIRS = [
  ".tmp", // Host-local scratch/cache state, including plugin temp data.
  "log", // Host-local runtime logs.
  "tmp", // Host-local transient working files.
];

// Seeded once from the shared root or empty (`placeholder`), then the host's own; `role` is the seed line's name.
const HOST_LOCAL_SEED_FILES = [
  { name: ".personality_migration", placeholder: true, role: "host-local seed" },
  { name: "config.toml", placeholder: false, role: "Codex config" },
  { name: "history.jsonl", placeholder: true, role: "host-local seed" },
];

// A real directory at the shared root, symlinked from the host home (host-local content promoted in when safe).
const SHARED_DIRS = [
  "ambient-suggestions", // Background suggestion state surfaced by Codex.
  "archived_sessions", // Older conversation transcripts kept by the desktop app.
  "memories", // Long-term memory state.
  "memories_extensions", // Extension-generated memory enrichments.
  "plugins", // Installed plugins and their persistent data.
  "rules", // Synced Codex rules and instructions.
  "sessions", // Active conversation transcripts.
  "shell_snapshots", // Reusable shell context captured by Codex.
  "skills", // Installed skills available to Codex.
  "vendor_imports", // Imported third-party agent bundles.
  "worktrees", // Shared worktree metadata used across checkouts.
];

// Seeded at the shared root, symlinked from the host home; `placeholder: false` is state Codex itself creates.
const SHARED_FILES: readonly { name: string; placeholder: boolean }[] = [
  { name: ".codex-global-state.json", placeholder: true }, // Desktop workspace and project state.
  { name: "AGENTS.md", placeholder: true }, // Shared agent instructions exposed inside Codex home.
  { name: "session_index.jsonl", placeholder: true }, // Session lookup index maintained by the desktop app.
  { name: "version.json", placeholder: true }, // Codex home layout/schema version marker.
  { name: "installation_id", placeholder: false }, // Per-install identifier, present once Codex has run.
  { name: "shell-init.sh", placeholder: false }, // User shell hook, present only when configured.
];

/** Every look the build takes is taken before its first write, so a refused build leaves nothing
 *  half-made: mkdir fails on anything that is not a directory where one goes (a link to one
 *  included, as mkdir follows it; the error is mkdir's own), and a promotion's listing of a
 *  host-local tree fails where it would fail the merge. */
function preflightCodexSymlinkFarm(codexHome: string, sharedRoot: string): void {
  const slots = [
    sharedRoot,
    codexHome,
    ...HOST_LOCAL_DIRS.map((name) => path.join(codexHome, name)),
    ...SHARED_DIRS.map((name) => path.join(sharedRoot, name)),
  ];
  for (const p of slots) {
    if (lexists(p) && !isDir(p)) throw new Error(`EEXIST: file already exists, mkdir '${p}'`);
  }
  for (const name of SHARED_DIRS) {
    const local = path.join(codexHome, name);
    if (isDir(local) && !isSymlinkPath(local)) {
      promoteDecision(local, path.join(sharedRoot, name));
    }
  }
}

/** config.toml is seeded with no placeholder: the default config write that follows every build
 *  rewrites it, silently when the seed already named it (the seam names a path once per process),
 *  so a fresh farm's config.toml is named by that write instead. A shared file Codex itself creates
 *  gets no placeholder either, so no empty shared file is fabricated (the host symlink dangles
 *  until it exists). */
export function buildCodexSymlinkFarm(codexHome: string): void {
  // Both halves from the ONE resolved host path (<shared root>/hosts/<host>): a shared root spelled
  // relative would make every symlink target relative to the link's own directory, pointing back
  // inside the farm.
  const sharedRoot = path.dirname(path.dirname(codexHome));
  preflightCodexSymlinkFarm(codexHome, sharedRoot);
  primeSharedCodexHomeIfMissing(sharedRoot);
  fs.mkdir(sharedRoot);
  fs.mkdir(codexHome, { detail: "per-host CODEX_HOME farm" });

  for (const name of HOST_LOCAL_DIRS) {
    fs.mkdir(path.join(codexHome, name));
  }

  for (const { name, placeholder, role } of HOST_LOCAL_SEED_FILES) {
    seedLocalCodexFileIfMissing(
      path.join(codexHome, name),
      path.join(sharedRoot, name),
      placeholder,
      role,
    );
  }

  for (const name of SHARED_DIRS) {
    fs.mkdir(path.join(sharedRoot, name));
    ensureCodexDirSymlink(path.join(codexHome, name), path.join(sharedRoot, name));
  }

  for (const { name, placeholder } of SHARED_FILES) {
    seedSharedCodexFileIfMissing(path.join(sharedRoot, name), placeholder);
    ensureCodexFileSymlink(path.join(codexHome, name), path.join(sharedRoot, name));
  }
}
