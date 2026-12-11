// The disk side of the fs seam (facade.ts): the one file in src/ that touches the filesystem,
// reads included. Every write outside copilot-env's own homes is named on stderr through the ledger
// in report_write.ts, and a write that failed is named only for what a before/after look PROVES
// changed. test/lint/no_unreported_fs_writes.ts refuses a raw node:fs filesystem call
// anywhere else, bar the lock protocol's internals (file_lock.ts), the dry-run marker (dry_run.ts),
// the preloads that run before the seam or patch the proxy's own stream (src/proxy/preload/), the usage
// scanners' partial reads (src/usage/), the daemon spawn's raw `/dev/null` handle
// (copilot_api/process.ts), and src/migrations/.
//
// What does not print:
//
//   inside a home registered via hideWritesUnder -> silent; the root itself still prints
//   scratch this process creates and removes     -> silent
//   a recipe's transient side (a temp file)      -> silent
//   a write that failed                          -> only what a before/after look PROVES changed

import { Buffer } from "node:buffer";
import { once } from "node:events";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  type Stats,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  isEnoentOrNotdir,
  isOpenHandleRefusal,
  RenameRefusedError,
  retryOpenHandleRefusal,
} from "./errno.ts";
import {
  forgetReported,
  kindOf,
  reportWrite,
  trackScratch,
  underScratch,
  untrackScratch,
} from "./report_write.ts";

declare const scratchBrand: unique symbol;

/** The only thing removeScratchDir accepts, so a permanent directory can never be removed silently
 *  through the scratch path. */
export type ScratchDir = string & { readonly [scratchBrand]: true };

/** The subset of node's Stats the CLI reads; a real Stats satisfies it. */
export interface EntryStats {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  mode: number;
  size: number;
  mtimeMs: number;
}

/** The subset of node's Dirent the CLI reads; a real Dirent satisfies it. */
export interface DirEntry {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

// --- the reads -------------------------------------------------------------------------------------

export function exists(path: string): boolean {
  return existsSync(path);
}

export function stat(path: string): Stats {
  return statSync(path);
}

export function lstat(path: string): Stats {
  return lstatSync(path);
}

export function readdir(path: string): string[] {
  return readdirSync(path);
}

export function readlink(path: string): string {
  return readlinkSync(path);
}

export function readText(path: string): string {
  return readFileSync(path, "utf8");
}

export function readBytes(path: string): Uint8Array {
  return new Uint8Array(readFileSync(path));
}

export function readdirEntries(path: string): DirEntry[] {
  return readdirSync(path, { withFileTypes: true });
}

/** The canonical path as the OS spells it (`realpathSync.native`): on Windows a junction and an
 *  8.3 short name resolve, which the JS walk leaves alone. */
export function realpath(path: string): string {
  return realpathSync.native(path);
}

// --- the before/after look -----------------------------------------------------------------------

/** A look that FAILED (permissions, a transient error) never reads as absent, or a report would be
 *  fabricated from it; a dangling symlink IS present. A deep look fingerprints the whole tree keyed
 *  by full relative path, so moving an entry between levels changes it even when no directory
 *  metadata does. */
type Look = { kind: "present"; fingerprint: string } | { kind: "absent" } | { kind: "unknown" };

function look(path: string, deep = false): Look {
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch (e) {
    return isEnoentOrNotdir(e) ? { kind: "absent" } : { kind: "unknown" };
  }
  const own = entryFingerprint(stat);
  if (!deep || !stat.isDirectory()) return { kind: "present", fingerprint: own };
  const lines = [own];
  return fingerprintTree(path, "", lines)
    ? { kind: "present", fingerprint: lines.join("\n") }
    : { kind: "unknown" };
}

function entryFingerprint(stat: Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.size}`;
}

function fingerprintTree(dir: string, rel: string, lines: string[]): boolean {
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return false;
  }
  for (const name of names) {
    const childRel = rel === "" ? name : `${rel}/${name}`;
    let stat: Stats;
    try {
      stat = lstatSync(join(dir, name));
    } catch {
      return false;
    }
    lines.push(`${childRel}=${entryFingerprint(stat)}`);
    if (stat.isDirectory() && !fingerprintTree(join(dir, name), childRel, lines)) return false;
  }
  return true;
}

function reportTransition(path: string, was: Look, detail?: string, deep = false): void {
  const now = look(path, deep);
  if (was.kind === "unknown" || now.kind === "unknown") return;
  if (now.kind === "absent") {
    if (was.kind === "absent") return;
    reportWrite("deleted", path, detail);
  } else if (was.kind === "absent") {
    reportWrite("created", path, detail);
  } else if (was.fingerprint !== now.fingerprint) {
    reportWrite("rewritten", path, detail);
  }
}

/** A transient whose removal fails is a file the user now keeps, so it is named (the one moment a
 *  transient is reported), but only as the transition `was` proves: a recipe that never wrote it
 *  says nothing. */
function dropTransient(path: string, was: Look, recursive = false): void {
  try {
    rmSync(path, { recursive, force: true });
  } catch {
    reportTransition(path, was, "left behind", recursive);
  }
}

// --- the errors node raises, spelled as it spells them -------------------------------------------

const ERRNO_TEXT: Record<string, string> = {
  ENOENT: "no such file or directory",
  EEXIST: "file already exists",
  EISDIR: "illegal operation on a directory",
  ENOTDIR: "not a directory",
  ENOTEMPTY: "directory not empty",
  EINVAL: "invalid argument",
  EPERM: "operation not permitted",
  ELOOP: "too many symbolic links encountered",
};

/** An error shaped as node:fs throws it, so `(e as NodeJS.ErrnoException).code` reads the same.
 *  `path` null renders the message without a target, as bun's Windows write onto a directory does. */
export function errno(code: string, syscall: string, path: string | null, dest?: string): Error {
  let target = "";
  if (path !== null) target = dest === undefined ? ` '${path}'` : ` '${path}' -> '${dest}'`;
  const e: NodeJS.ErrnoException = new Error(`${code}: ${ERRNO_TEXT[code]}, ${syscall}${target}`);
  e.code = code;
  e.syscall = syscall;
  if (path !== null) e.path = path;
  return e;
}

/** node's rmSync refusal of a directory without `recursive`: a SystemError, not an errno. */
export function rmDirectoryRefused(path: string): Error {
  const e: NodeJS.ErrnoException = new Error(
    `Path is a directory: rm returned EISDIR (is a directory) ${path}`,
  );
  e.code = "ERR_FS_EISDIR";
  return e;
}

/**
 * The errors are mkdir's own, so the walk fails exactly where the create would; a dangling link is
 * ENOENT because node reports the link's missing target. An unreadable entry (EACCES) reads as
 * present: the create itself then says what is wrong.
 */
export function missingDirectories(path: string): string[] {
  const missing: string[] = [];
  for (let cur = path; ; cur = dirname(cur)) {
    const entry = lookEntry(cur);
    if (entry === "unreadable") return missing;
    if (entry === "dangling") throw errno("ENOENT", "mkdir", path);
    if (entry === "absent") {
      missing.unshift(cur);
      if (dirname(cur) === cur) return missing;
      continue;
    }
    if (entry.isDirectory()) return missing;
    throw errno(cur === path ? "EEXIST" : "ENOTDIR", "mkdir", path);
  }
}

function lookEntry(path: string): Stats | "dangling" | "absent" | "unreadable" {
  let entry: Stats;
  try {
    entry = lstatSync(path);
  } catch (e) {
    return isEnoentOrNotdir(e) ? "absent" : "unreadable";
  }
  if (!entry.isSymbolicLink()) return entry;
  try {
    return statSync(path);
  } catch (e) {
    return isEnoentOrNotdir(e) ? "dangling" : "unreadable";
  }
}

// --- the writes ------------------------------------------------------------------------------------

/** `atomic: false` is for a file another process holds open, or a path that may be a user's own
 *  symlink: the write then lands through the link instead of replacing it. */
export interface WriteOptions {
  /** Set on the file whether it is fresh or exists: the write chmods after it lands. */
  mode?: number;

  /** Staged and renamed over the target (default); `false` writes in place, through a link. */
  atomic?: boolean;

  /** Rides on the stderr write line. */
  detail?: string;

  /** Dotted keys of this file whose values a dry run prints as `<redacted>`. */
  secretKeys?: Iterable<string>;

  /** Dotted keys a dry run prints through the given function on both sides of a change row (a URL by host and path). */
  shownKeys?: Readonly<Record<string, ShownValue>>;

  /** The whole file holds secrets (a settings bundle): a dry run prints its verdict alone. */
  secret?: boolean;
}

/** How a dry run prints one leaf's value: the text the row shows for it. */
export type ShownValue = (value: unknown) => string;

export function writeText(path: string, text: string, options: WriteOptions = {}): void {
  if (options.atomic === false) writeInPlace(path, text, options);
  else writeStaged(path, text, options);
}

export function writeBytes(path: string, bytes: Uint8Array, options: WriteOptions = {}): void {
  if (options.atomic === false) writeInPlace(path, bytes, options);
  else writeStaged(path, bytes, options);
}

/** The mode the platform reports for `mode`. Windows keeps one bit, read-only: stat there says
 *  0666 for anything writable and 0444 otherwise, for a directory too. The dry-run overlay
 *  (overlay.ts) lands its modes through the same fold, so the two sides agree on a write. */
export function platformMode(mode: number): number {
  if (process.platform === "win32") return (mode & 0o222) === 0 ? 0o444 : 0o666;
  return mode & 0o777;
}

/** What a holder's compare reads: the entry's stat (throws when nothing is there) and its bytes.
 *  The disk probes the filesystem (alreadyLanded), the dry-run overlay its own view (holdsBytes). */
export interface HeldProbes {
  stat(): { isFile(): boolean; mode: number; size: number };
  read(): Uint8Array;
}

/** The in-place rule both sides share: whether what `probes` reach is a regular file already
 *  holding `bytes` and, when a mode is asked, carrying it as the platform reports it
 *  (platformMode; the dry run's rule too: a same-bytes write is a rewrite only where the mode it
 *  lands differs): the size first, then the mode, then the bytes. */
export function alreadyHolds(
  probes: HeldProbes,
  bytes: Uint8Array,
  mode: number | undefined,
): boolean {
  const stat = probes.stat();
  if (!stat.isFile() || stat.size !== bytes.byteLength) return false;
  if (mode !== undefined && (stat.mode & 0o777) !== platformMode(mode)) return false;
  return Buffer.compare(probes.read(), bytes) === 0;
}

/** The disk's probes for alreadyHolds; a look that fails reads as not landed, so the write runs
 *  and raises its own error. */
function alreadyLanded(path: string, data: string | Uint8Array, mode: number | undefined): boolean {
  const bytes = typeof data === "string" ? Buffer.from(data) : data;
  try {
    return alreadyHolds(
      { stat: () => statSync(path), read: () => readFileSync(path) },
      bytes,
      mode,
    );
  } catch {
    return false;
  }
}

function writeInPlace(path: string, data: string | Uint8Array, options: WriteOptions): void {
  // A file already holding the bytes is not written, so its mtime stands and the ledger says
  // `unchanged` (a re-render of Claude's settings-<name>.json read as `rewritten`, 2026-12-11).
  if (alreadyLanded(path, data, options.mode)) {
    reportWrite("unchanged", path, options.detail);
    return;
  }
  const was = look(path);
  try {
    writeFileSync(path, data, { mode: options.mode });
    // node applies `mode` to a fresh inode only; the seam's contract is that an explicit mode
    // lands on an existing file too.
    if (options.mode !== undefined) chmodSync(path, options.mode);
  } catch (err) {
    reportTransition(path, was, "write failed");
    throw err;
  }
  reportWrite(kindOf(was), path, options.detail);
}

/** A same-directory temp file (`<name>.tmp.<pid>`: one writer per process at a time, so the pid
 *  alone keeps writers apart) written, fsynced, and renamed over the target, so a reader never
 *  sees a torn file. `mode` restricts the temp file from creation, so the rename publishes an
 *  already-restricted inode. */
function writeStaged(path: string, data: string | Uint8Array, options: WriteOptions): void {
  mkdir(dirname(path));
  const was = look(path);
  const tmp = join(dirname(path), `${basename(path)}.tmp.${process.pid}`);
  // A stale temp from a crashed run under this pid goes first: `mode` applies only to a fresh
  // inode, so writing into it would publish its old permissions. Through the seam, because with pid
  // reuse the path could be a file the user made.
  rm(tmp, { force: true, detail: "stale temp file" });
  const tmpWas = look(tmp);
  try {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    const fd = openSync(tmp, "w", options.mode);
    try {
      for (let written = 0; written < bytes.length; ) {
        written += writeSync(fd, bytes, written, bytes.length - written);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // The open applied the umask; an explicit mode lands exactly (the seam's contract).
    if (options.mode !== undefined) chmodSync(tmp, options.mode);
  } catch (err) {
    dropTransient(tmp, tmpWas);
    throw err;
  }
  try {
    renameWithRetry(tmp, path);
  } catch (err) {
    dropTransient(tmp, tmpWas);
    if (isOpenHandleRefusal(err)) throw new RenameRefusedError(path, err);
    throw err;
  }
  reportWrite(kindOf(was), path, options.detail);
}

export function copyFile(from: string, to: string, detail?: string): void {
  const was = look(to);
  try {
    copyFileSync(from, to);
  } catch (err) {
    reportTransition(to, was, "copy failed");
    throw err;
  }
  reportWrite(kindOf(was), to, detail);
}

/** Names every directory actually created, outermost first; `detail` rides on the directory asked
 *  for. An ancestor that exists as a regular file is mkdir's ENOTDIR. */
export function mkdir(path: string, mode?: number, detail?: string): void {
  const missing = missingDirectories(path);
  try {
    mkdirSync(path, { recursive: true, mode });
  } catch (err) {
    for (const made of missing) reportTransition(made, { kind: "absent" });
    throw err;
  }
  for (const made of missing) reportWrite("created", made, made === path ? detail : undefined);
}

/** A mode change is a rewrite of the entry, deduped away when this process already announced the
 *  path. */
export function chmod(path: string, mode: number): void {
  chmodSync(path, mode);
  reportWrite("rewritten", path);
}

export interface RemoveOptions {
  /** A directory needs it, as in node (rmDirectoryRefused without it). */
  recursive?: boolean;

  /** An absent path is no error, as in node. */
  force?: boolean;

  /** Rides on the stderr `deleted ->` line. */
  detail?: string;
}

/** node's rmSync, named: a directory needs `recursive` (ERR_FS_EISDIR), an absent path needs
 *  `force` (ENOENT), and a lookup under a file is its ENOTDIR whatever `force` says. Returns
 *  whether anything was there. A removal that fails partway is named for what it provably changed. */
export function rm(path: string, options: RemoveOptions = {}): boolean {
  const recursive = options.recursive ?? false;
  // node's own refusals first; a look that failed for another reason (EACCES) is left to the
  // removal itself.
  let entry: Stats | null = null;
  try {
    entry = lstatSync(path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      if (options.force) return false;
      throw errno("ENOENT", "lstat", path);
    }
    if (code === "ENOTDIR") throw e;
  }
  if (entry?.isDirectory() && !recursive) throw rmDirectoryRefused(path);
  const was = look(path, recursive);
  try {
    rmSync(path, { recursive, force: true });
  } catch (err) {
    reportTransition(path, was, "partly removed", recursive);
    throw err;
  }
  reportWrite("deleted", path, options.detail);
  return true;
}

/** node's rmdirSync, named: an empty directory (or a Windows junction) goes; entries (ENOTEMPTY),
 *  a file (ENOTDIR, on Windows too), and an absent path (ENOENT) are its own refusals. */
export function rmdir(path: string): void {
  rmdirSync(path);
  reportWrite("deleted", path);
}

/** A move OUT of a scratch dir is the creation of `to` (the source never existed for the user); a
 *  move INTO one is the deletion of `from`. */
export function rename(from: string, to: string): void {
  const was = look(to, true);
  try {
    renameSync(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    const source = look(from, true);
    try {
      cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    } catch (err) {
      // A partial copy is a change.
      reportTransition(to, was, "copy failed", true);
      throw err;
    }
    try {
      rmSync(from, { recursive: true, force: true });
    } catch (err) {
      // The copy landed but the source would not (fully) go: no move happened.
      reportWrite(kindOf(was), to);
      reportTransition(from, source, "partly removed", true);
      throw err;
    }
  }
  if (underScratch(from)) {
    reportWrite(kindOf(was), to);
    return;
  }
  if (underScratch(to)) {
    reportWrite("deleted", from);
    return;
  }
  forgetReported(from);
  reportWrite("moved", to, `from ${from}`);
}

/** node's symlinkSync: an entry at the path is its EEXIST (atomicSymlink is the replacing shape). */
export function symlink(target: string, path: string, type?: "junction"): void {
  symlinkSync(target, path, type);
  reportWrite("linked", path, `to ${target}`);
}

/** The replacement link is built aside and renamed over `link`, so a concurrent reader never sees a
 *  missing link. */
export function atomicSymlink(target: string, link: string): void {
  const staged = join(dirname(link), `.${basename(link)}-next-${process.pid}`);
  // A stale staging entry from a crashed run under this pid goes first, through the seam: with
  // pid reuse the path could be a file the user made, so its removal is named.
  rm(staged, { force: true, detail: "stale staging file" });
  const was = look(staged);
  symlinkSync(target, staged);
  try {
    renameSync(staged, link);
  } catch (err) {
    dropTransient(staged, was);
    throw err;
  }
  reportWrite("linked", link, `to ${target}`);
}

/** The one way runtime code streams bytes to a path (a release download): a web stream, so a fetched body pipes straight in, and `pipeTo` closes the file with
 *  the stream on success and on abort alike. The open is awaited so a path that cannot be opened
 *  fails here, not inside the pipe. */
export async function openWritable(path: string): Promise<WritableStream<Uint8Array>> {
  const was = look(path);
  const file = createWriteStream(path);
  await once(file, "open");
  reportWrite(kindOf(was), path);
  return Writable.toWeb(file) as WritableStream<Uint8Array>;
}

/** The one way runtime code streams bytes FROM a path (a downloaded release's digest). The open is
 *  awaited so a path that cannot be opened fails here, not inside the consumer's read. */
export async function openReadable(path: string): Promise<ReadableStream<Uint8Array>> {
  const file = createReadStream(path);
  await once(file, "open");
  // bun-types answers ReadableStream<any>, whose reader overloads do not narrow to the byte stream
  // a file read is.
  return Readable.toWeb(file) as unknown as ReadableStream<Uint8Array>;
}

/** openWritable as a node fd, for a child's stdio. */
export function openWriteFd(path: string): number {
  const was = look(path);
  const fd = openSync(path, "w");
  reportWrite(kindOf(was), path);
  return fd;
}

/** Nothing written under it is reported, because removeScratchDir takes it all away before exit. */
export function scratchDir(prefix: string): ScratchDir {
  const dir = mkdtempSync(prefix) as ScratchDir;
  trackScratch(dir);
  return dir;
}

/** A removal that fails names the root it left behind, the one scratch fact the user then keeps. */
export function removeScratchDir(dir: ScratchDir): void {
  untrackScratch(dir);
  // Minted by us from nothing: whatever a failed removal leaves is a creation.
  dropTransient(dir, { kind: "absent" }, true);
}

// --- the rename over a live file -------------------------------------------------------------------

/** `rename` is the test seam. */
export function renameWithRetry(
  from: string,
  to: string,
  attempts = 5,
  rename: (f: string, t: string) => void = renameSync,
): void {
  retryOpenHandleRefusal(() => rename(from, to), attempts);
}
