// The filesystem a dry run writes into: a memfs Volume holding what the run planned, unioned here
// with the disk underneath and keyed by canonical path (every link resolved, so an alias and its
// target are one entry). A read answers from the volume where the run planned and from the disk
// elsewhere; a listing merges the disk's names with the volume's minus the run's tombstones. For
// the sequences the writers issue, an error the planned state alone determines is mirrored with the
// platform's own node:fs code and syscall name, so a caller's catch logic reads the same whichever
// mode runs. Not simulated: permissions and disk space (EACCES, ENOSPC), and a rename onto an
// existing destination (no writer issues one); a dry run reports what the real run would attempt.
//
// The union is ours, never memfs's: memfs knows nothing of the disk, so the walk that resolves a
// path against planned links and disk links, the tombstones, the fresh-directory shadowing, the
// modes, and the per-platform errno table live here, and every volume call takes a canonical key.
// What the volume owns is what the run planned at those keys: bytes, links, directories, listings.
// Modes stay out of it: memfs enforces permission bits (a 0444 file refuses a write, a directory
// without execute bits refuses traversal, which is every Windows directory once folded), and the
// run simulates no permission failure, so the volume keeps memfs's defaults and each entry's
// reported mode is recorded here.
//
//   rm -rf ~/.codex; mkdir ~/.codex           -> ~/.codex lists nothing the disk has under it
//   chmod ~/.codex 0700 (disk dir, no rm)     -> mode recorded, the disk's children still list
//   write ~/.codex/a; rm ~/.codex/a           -> a tombstone; the report drops it (absent both sides)
//
// A disk entry the run carries (a chmod, a rename, a copy) is loaded into the volume by value; its
// bytes are never decoded here, and the report prints its verdict alone. A directory the volume
// holds only as a planned entry's ancestor is the disk's own: no row, and the disk speaks below it.

import type { Stats } from "node:fs";
import { basename, dirname, join, parse, resolve, sep } from "node:path";
import type { Volume } from "memfs";
import type { ShownValue } from "./disk.ts";
import * as disk from "./disk.ts";
import {
  alreadyHolds,
  type DirEntry,
  type EntryStats,
  errno,
  platformMode,
  rmDirectoryRefused,
} from "./disk.ts";
import { RenameRefusedError } from "./errno.ts";
import { realpathProbes, underRealAncestor } from "./real_ancestor.ts";

/** What the run holds at a key, for the report: a planned file (its text when the run wrote it as
 *  text, else its bytes alone), a directory (fresh: the disk below it is hidden), a link, or a
 *  tombstone. */
export type OverlayEntry =
  | { kind: "file"; text: string | null; bytes: () => Uint8Array; mode: number }
  | { kind: "dir"; mode: number; fresh: boolean }
  | { kind: "link"; target: string }
  | { kind: "gone" };

interface OverlayWrite {
  /** Recorded here for the report, never set on the volume (memfs would enforce the bits). */
  mode?: number;

  /** A staged file renamed over the path: a fresh inode's mode, even when the file exists. */
  replace?: boolean;

  /** Dotted keys the report prints as `<redacted>`; once declared for a path, kept for the run. */
  secretKeys?: Iterable<string>;

  /** Dotted keys the report prints through a function of the value; kept for the run likewise. */
  shownKeys?: Readonly<Record<string, ShownValue>>;

  /** The whole file holds secrets (a settings bundle): the report prints its verdict alone. */
  secret?: boolean;
}

type Seen = { kind: "own"; stats: EntryStats } | { kind: "disk"; stats: Stats };

/** What the walk does at one component: descends into it (with whether the disk still speaks
 *  below), or follows the link there. */
type WalkStep = { kind: "descend"; diskSpeaks: boolean } | { kind: "follow"; target: string };

/** A volume entry a rename carries: its key relative to the moved root (`rel`; the root is ""),
 *  the same path in the entries' own names (`name`), and its flags. */
interface MovedEntry {
  rel: string;
  name: string;
  dir: boolean;
  text: boolean;
  mode: number | undefined;
  keptMtime: number | undefined;
}

/** The kernel's bound on a chain of links. */
const MAX_LINK_HOPS = 40;

/** Case folding, the drive-letter mapping, and the errno table switch on it. */
const WINDOWS = process.platform === "win32";

/** `ignoreBOM` keeps a leading BOM in the decoded text, so a planned file prints as written. */
const DECODER = new TextDecoder("utf-8", { ignoreBOM: true });

/** A fresh overlay on a fresh volume. memfs is loaded here, not at import: its module builds a
 *  default volume that asks the process for its uid, a cost and a permission only a dry run pays. */
export async function openOverlay(): Promise<Overlay> {
  const { Volume } = await import("memfs");
  return new Overlay(new Volume());
}

/** The volume is posix-rooted, and on win32 memfs strips a drive letter it is handed: a key maps
 *  under `/` with its separators turned (`C:\a` -> `/C:/a`, `\\srv\share\a` -> `/srv/share/a`), so
 *  the volume never sees a root of its own to rewrite. */
function volPath(key: string): string {
  if (!WINDOWS) return key;
  const { root } = parse(key);
  const rest = key.slice(root.length);
  return `/${root.replaceAll("\\", "/").replace(/^\/+/, "")}${rest.replaceAll("\\", "/")}`;
}

function isEnoent(e: unknown): boolean {
  return (e as NodeJS.ErrnoException).code === "ENOENT";
}

/** The mode a fresh entry lands with on the disk side (disk.ts). A file's explicit mode is set
 *  by a chmod after the create, so it lands exactly; a directory's goes to the OS, which applies
 *  the umask, as it does to either default. */
function freshMode(mode: number | undefined, kind: "file" | "dir"): number {
  if (mode !== undefined && kind === "file") return platformMode(mode);
  return platformMode((mode ?? (kind === "file" ? 0o666 : 0o777)) & ~umask());
}

/** What a lookup under a regular file raises: ENOTDIR on POSIX; Windows reports the path as not
 *  found, except that node's own recursive mkdir says ENOTDIR. */
function underFile(syscall: string): string {
  return !WINDOWS || syscall === "mkdir" ? "ENOTDIR" : "ENOENT";
}

/** Windows has no umask (the call throws there), and no bits for one to mask. */
function umask(): number {
  try {
    return process.umask();
  } catch {
    return 0;
  }
}

/** Windows opens a directory for writing with EINVAL, and refuses the staged rename over one with
 *  the EPERM the real writer wraps as RenameRefusedError (the installer answers that class with a
 *  direct write). */
function directoryWriteRefusal(path: string, replace: boolean): Error {
  if (replace) {
    const staged = join(dirname(path), `${basename(path)}.tmp.${process.pid}`);
    if (WINDOWS) return new RenameRefusedError(path, errno("EPERM", "rename", staged, path));
    return errno("EISDIR", "rename", staged, path);
  }
  // bun's node:fs on Windows opens the directory and fails the write, with no path in the
  // message; node refused the open with EINVAL. The dry run says what this runtime says.
  if (WINDOWS) return errno("EISDIR", "write", null);
  return errno("EISDIR", "open", path);
}

/** The mode a landed file reports: an explicit mode, or a fresh inode (nothing there, a staged
 *  write, a link replaced), lands a fresh file's; an in-place write over a file keeps its mode. */
function landedMode(write: OverlayWrite, seen: Seen | null): number {
  if (write.mode !== undefined || seen === null || write.replace || seen.stats.isSymbolicLink()) {
    return freshMode(write.mode, "file");
  }
  return seen.stats.mode & 0o777;
}

/** An absolute path as its root (`/`, `C:\`) and the components under it. resolve() has already
 *  normalized the separators, so only the platform's own splits: a backslash is a byte of a POSIX
 *  name. */
function split(abs: string): { root: string; parts: string[] } {
  const { root } = parse(abs);
  return {
    root: foldKey(root),
    parts: abs
      .slice(root.length)
      .split(sep)
      .filter((part) => part !== ""),
  };
}

/** A key as the run's tables hold it. Windows names an entry whatever the case of its path, so a
 *  key there is folded to lower case (the root too) and every spelling of a path is one entry; the
 *  spelling the run used lives in `names` for the report, an entry's own name in `spellings` for
 *  the listings. */
function foldKey(key: string): string {
  return WINDOWS ? key.toLowerCase() : key;
}

/** The union of the volume and the disk, keyed by canonical path. The tables below hold what the
 *  volume cannot: `rows` lists every key the run planned (the volume holds it) or tombstoned, in
 *  first-touch order (a re-touch keeps its place; a key a tree removal dropped and a later write
 *  re-created takes the later place), and `hidden` the keys under the run's own scratch, which
 *  goes before exit and was never the user's.
 *
 *  On Windows an entry's true-case name has two owners: the disk's spelling for an entry the disk
 *  holds (absorbed, or written over), and the mutation's own walk for one the run creates
 *  (`walked`: the component that produced the key, so a link's target names the entry, never the
 *  alias). A lookup never names anything; a case-only rename and a move set it outright. */
export class Overlay {
  /** The report's rows, by canonical key in first-touch order; a re-touch keeps its place. */
  private readonly rows = new Set<string>();

  /** The exact mtime a file kept through an in-place write of the bytes it already held (land). */
  private readonly keptMtimes = new Map<string, number>();

  /** Planned deletions: a read sees nothing there, whatever the disk holds. */
  private readonly gone = new Set<string>();

  /** Directories the run made or moved where the disk did not speak: the disk below is hidden. */
  private readonly fresh = new Set<string>();

  /** Written as text, so the report may decode them; a byte write or carried disk file never is. */
  private readonly texts = new Set<string>();

  /** The mode each planned file or directory reports (a link reports 0777, as node's lstat does). */
  private readonly modes = new Map<string, number>();

  /** The path as the first write spelled it: what the report prints, not where a link led. */
  private readonly names = new Map<string, string>();

  /** Windows only: each planned key's true-case name, for listings and a moved tree's rows. */
  private readonly spellings = new Map<string, string>();

  /** Windows only: the component each key was last walked through; every walk overwrites it. */
  private readonly walked = new Map<string, string>();

  /** Per key, every attribute any write declared secret; omitting it later changes nothing. */
  private readonly secrets = new Map<string, Set<string>>();

  /** Per key, every attribute any write declared shown and how it prints; omitting it later changes nothing. */
  private readonly shown = new Map<string, Map<string, ShownValue>>();

  /** Keys declared secret as a whole: the report prints their verdict alone. */
  private readonly secretFiles = new Set<string>();

  /** Landed under the run's own scratch (a move or copy into it): the report never names them. */
  private readonly hidden = new Set<string>();

  constructor(private readonly vol: Volume) {}

  // --- the report's view -------------------------------------------------------------------------

  /** First-touch order, which the report relies on. */
  *entries(): IterableIterator<[string, OverlayEntry]> {
    for (const key of this.rows) yield [key, this.entryAt(key)];
  }

  private entryAt(key: string): OverlayEntry {
    if (this.gone.has(key)) return { kind: "gone" };
    const path = volPath(key);
    const stats = this.vol.lstatSync(path);
    if (stats.isSymbolicLink()) {
      return { kind: "link", target: String(this.vol.readlinkSync(path)) };
    }
    const mode = this.modeOf(key);
    if (stats.isDirectory()) return { kind: "dir", mode, fresh: this.fresh.has(key) };
    return {
      kind: "file",
      text: this.texts.has(key) ? DECODER.decode(this.volBytes(path)) : null,
      bytes: () => this.volBytes(path),
      mode,
    };
  }

  private modeOf(key: string): number {
    const mode = this.modes.get(key);
    if (mode === undefined) throw new Error(`${key}: a planned entry with no mode`);
    return mode;
  }

  private ownStats(key: string): EntryStats {
    const stats = this.vol.lstatSync(volPath(key));
    const link = stats.isSymbolicLink();
    return {
      isFile: () => stats.isFile(),
      isDirectory: () => stats.isDirectory(),
      isSymbolicLink: () => link,
      mode: (stats.mode & ~0o777) | (link ? 0o777 : this.modeOf(key)),
      size: stats.size,
      mtimeMs: this.keptMtimes.get(key) ?? stats.mtimeMs,
    };
  }

  touched(key: string): boolean {
    return this.rows.has(foldKey(key));
  }

  nameOf(key: string): string {
    return this.names.get(key) ?? key;
  }

  /** The entry's own name as a listing prints it. */
  private basenameOf(key: string): string {
    return WINDOWS ? (this.spellings.get(key) ?? basename(key)) : basename(key);
  }

  /** The disk's own spelling of a non-link entry it holds at `key` (realpath restores the case a
   *  folded key lost); a key the run already planned keeps the name the run gave it. */
  private diskSpelling(key: string): void {
    if (!WINDOWS || this.rows.has(key)) return;
    try {
      this.spellings.set(key, basename(disk.realpath(key)));
    } catch {
      // Gone from the disk since it was seen: nothing to spell it by.
    }
  }

  private volHas(path: string): boolean {
    try {
      this.vol.lstatSync(path);
      return true;
    } catch (e) {
      if (isEnoent(e)) return false;
      throw e;
    }
  }

  /** Marks what stands at `path` (and below) as the run's own scratch, off the report. */
  hide(path: string): void {
    this.hidden.add(this.key(path, "lstat", false));
  }

  isHidden(key: string): boolean {
    for (const root of this.hidden) if (key === root || isBelow(key, root)) return true;
    return false;
  }

  secretKeysOf(key: string): ReadonlySet<string> {
    return this.secrets.get(key) ?? new Set();
  }

  shownKeysOf(key: string): ReadonlyMap<string, ShownValue> {
    return this.shown.get(key) ?? new Map();
  }

  isSecretFile(key: string): boolean {
    return this.secretFiles.has(key);
  }

  // --- the volume, by canonical key ------------------------------------------------------------

  /** A copy, so a caller's edits never reach the planned bytes. */
  private volBytes(path: string): Uint8Array {
    return new Uint8Array(this.vol.readFileSync(path) as Uint8Array);
  }

  private volNames(path: string): string[] {
    return (this.vol.readdirSync(path) as (string | Uint8Array)[]).map((name) => String(name));
  }

  /** The ancestors a volume entry needs: a directory the disk holds is made in the volume as its
   *  stand-in (no row, and the disk still speaks below it). */
  private scaffold(dir: string): void {
    this.vol.mkdirSync(volPath(dir), { recursive: true });
  }

  /** Takes the volume's entry at `key` away, whole. memfs's rm follows a link, so a link (and a
   *  file) goes through unlink. */
  private unplan(key: string): void {
    const path = volPath(key);
    let stats: EntryStats;
    try {
      stats = this.vol.lstatSync(path);
    } catch (e) {
      if (isEnoent(e)) return;
      throw e;
    }
    if (stats.isDirectory()) this.vol.rmSync(path, { recursive: true, force: true });
    else this.vol.unlinkSync(path);
  }

  /** The disk entry at `key` loaded into the volume as it stands (a link by its target text, a
   *  file by its bytes, a directory with its mode), and with `deep` every disk child below a
   *  directory that the run has not planned or tombstoned. */
  private absorb(key: string, stats: Stats, deep: boolean): void {
    const path = volPath(key);
    this.scaffold(dirname(key));
    if (!stats.isSymbolicLink()) this.diskSpelling(key);
    // An entry an earlier absorb loaded (a case-only rename of its parent) is loaded once.
    const held = this.volHas(path);
    if (stats.isSymbolicLink()) {
      if (!held) this.vol.symlinkSync(disk.readlink(key), path);
      return;
    }
    if (stats.isDirectory()) {
      if (!held) this.vol.mkdirSync(path);
      this.modes.set(key, stats.mode & 0o777);
      if (deep) this.absorbChildren(key);
      return;
    }
    if (!held) this.vol.writeFileSync(path, disk.readBytes(key));
    this.modes.set(key, stats.mode & 0o777);
  }

  /** Every disk child of `key` the run has not planned or tombstoned; a planned directory the
   *  disk still speaks below (a chmod'd one) carries its own disk children the same way. */
  private absorbChildren(key: string): void {
    for (const name of disk.readdir(key)) {
      const child = foldKey(join(key, name));
      if (this.gone.has(child)) continue;
      // The disk's spelling of an entry the run left alone; a planned one keeps the run's.
      if (WINDOWS && !this.rows.has(child)) this.spellings.set(child, name);
      if (this.rows.has(child)) {
        if (this.vol.lstatSync(volPath(child)).isDirectory() && !this.fresh.has(child)) {
          this.absorbChildren(child);
        }
        continue;
      }
      this.absorb(child, disk.lstat(child), true);
    }
  }

  // --- the union's bookkeeping -----------------------------------------------------------------

  /** The name a key prints under is the spelling of the first write that touched it. */
  private set(key: string, spelled: string): void {
    if (!this.names.has(key)) this.names.set(key, spelled);
    if (WINDOWS && !this.spellings.has(key)) {
      this.spellings.set(key, this.walked.get(key) ?? basename(spelled));
    }
    this.gone.delete(key);
    this.rows.add(key);
  }

  private markGone(key: string, spelled: string): void {
    if (!this.names.has(key)) this.names.set(key, spelled);
    this.fresh.delete(key);
    this.texts.delete(key);
    this.modes.delete(key);
    this.keptMtimes.delete(key);
    this.spellings.delete(key);
    this.rows.add(key);
    this.gone.add(key);
  }

  private tombstone(key: string, spelled: string): void {
    this.dropBelow(key);
    this.unplan(key);
    this.markGone(key, spelled);
  }

  /** Nothing of the run's below `key` survives: its rows, and the modes of the disk entries a move
   *  or chmod absorbed there without a row of their own. */
  private dropBelow(key: string): void {
    for (const recorded of [...this.rows]) {
      if (!isBelow(recorded, key)) continue;
      this.rows.delete(recorded);
      this.gone.delete(recorded);
      this.fresh.delete(recorded);
      this.texts.delete(recorded);
    }
    for (const table of [this.modes, this.spellings, this.keptMtimes]) {
      for (const recorded of [...table.keys()]) {
        if (isBelow(recorded, key)) table.delete(recorded);
      }
    }
  }

  /** The key `path` names, resolved one component at a time against the run's own state: a
   *  component the run planned is taken as planned (a tombstoned or planned path is never a disk
   *  link to follow), a link (planned, or on the disk while the disk still speaks there) is followed
   *  one hop with the walk restarting at its target, so every hop meets the planned state, and the
   *  last component stays a link when `follow` is off (lstat, rm, rename, readlink, and a staged
   *  write act on the link itself). */
  private key(path: string, syscall: string, follow = true): string {
    let { root: cur, parts: pending } = split(resolve(path));
    let diskSpeaks = true;
    let hops = 0;
    while (pending.length > 0) {
      const part = pending.shift() as string;
      const next = foldKey(join(cur, part));
      if (WINDOWS) this.walked.set(next, part);
      const step = this.walkStep(next, { diskSpeaks, stopAtLink: !follow && pending.length === 0 });
      if (step.kind === "descend") {
        cur = next;
        diskSpeaks = step.diskSpeaks;
        continue;
      }
      // The kernel's own bound on a chain of links (a link to itself included).
      hops += 1;
      if (hops > MAX_LINK_HOPS) throw errno("ELOOP", syscall, path);
      const restart = split(resolve(dirname(next), step.target));
      cur = restart.root;
      pending = [...restart.parts, ...pending];
      diskSpeaks = true;
    }
    return cur;
  }

  /** A tombstoned or planned path is never a disk link to follow; a disk link is followed only
   *  while the disk speaks there; `stopAtLink` keeps the last component a link for the callers that
   *  act on the link itself. */
  private walkStep(next: string, walk: { diskSpeaks: boolean; stopAtLink: boolean }): WalkStep {
    if (this.gone.has(next)) return { kind: "descend", diskSpeaks: false };
    if (this.rows.has(next)) {
      const own = this.vol.lstatSync(volPath(next));
      if (!own.isSymbolicLink() || walk.stopAtLink) {
        return { kind: "descend", diskSpeaks: own.isDirectory() && !this.fresh.has(next) };
      }
      return { kind: "follow", target: String(this.vol.readlinkSync(volPath(next))) };
    }
    if (!walk.diskSpeaks || walk.stopAtLink) {
      return { kind: "descend", diskSpeaks: walk.diskSpeaks };
    }
    try {
      if (disk.lstat(next).isSymbolicLink()) return { kind: "follow", target: disk.readlink(next) };
    } catch {
      // Absent or under a file: the tail stays as spelled and view() judges it.
    }
    return { kind: "descend", diskSpeaks: walk.diskSpeaks };
  }

  /** Whether the disk still speaks for `key`, judged by the nearest ancestor the run planned or
   *  tombstoned. A planned file above `key` is what node reports for a lookup under a regular
   *  file. */
  private diskBelow(key: string, syscall: string, path: string): boolean {
    for (let cur = dirname(key); ; cur = dirname(cur)) {
      if (this.gone.has(cur)) return false;
      if (this.rows.has(cur)) {
        const above = this.vol.lstatSync(volPath(cur));
        if (above.isFile()) throw errno(underFile(syscall), syscall, path);
        return above.isDirectory() && !this.fresh.has(cur);
      }
      if (dirname(cur) === cur) return true;
    }
  }

  private view(key: string, syscall: string, path: string, follow = true): Seen | null {
    if (this.gone.has(key)) return null;
    if (this.rows.has(key)) return { kind: "own", stats: this.ownStats(key) };
    if (!this.diskBelow(key, syscall, path)) return null;
    try {
      return { kind: "disk", stats: follow ? disk.stat(key) : disk.lstat(key) };
    } catch (e) {
      if (isEnoent(e)) return null;
      // A lookup under a regular file on the disk: the syscall's own refusal, the platform's code.
      if ((e as NodeJS.ErrnoException).code === "ENOTDIR") {
        throw errno(underFile(syscall), syscall, path);
      }
      throw e;
    }
  }

  private fileAt(path: string, syscall: string): { key: string; seen: Seen } {
    const key = this.key(path, syscall);
    const seen = this.view(key, syscall, path);
    if (seen === null) throw errno("ENOENT", syscall, path);
    if (seen.stats.isDirectory()) throw errno("EISDIR", syscall, path);
    return { key, seen };
  }

  /** The parent a write lands under, judged as node judges it (absent is ENOENT, a file ENOTDIR). */
  private landingParent(key: string, syscall: string, path: string, dest?: string): void {
    const parent = this.view(dirname(key), syscall, path);
    if (parent === null) throw errno("ENOENT", syscall, path, dest);
    if (!parent.stats.isDirectory()) throw errno(underFile(syscall), syscall, path, dest);
  }

  // --- reads -------------------------------------------------------------------------------------

  readText(path: string): string {
    const { key, seen } = this.fileAt(path, "open");
    return seen.kind === "own" ? DECODER.decode(this.volBytes(volPath(key))) : disk.readText(key);
  }

  readBytes(path: string): Uint8Array {
    const { key, seen } = this.fileAt(path, "open");
    return seen.kind === "own" ? this.volBytes(volPath(key)) : disk.readBytes(key);
  }

  stat(path: string, follow = true): EntryStats {
    const syscall = follow ? "stat" : "lstat";
    const seen = this.view(this.key(path, syscall, follow), syscall, path, follow);
    if (seen === null) throw errno("ENOENT", syscall, path);
    return seen.stats;
  }

  exists(path: string): boolean {
    try {
      return this.view(this.key(path, "access"), "access", path) !== null;
    } catch {
      return false;
    }
  }

  readdir(path: string): string[] {
    const key = this.key(path, "scandir");
    const seen = this.view(key, "scandir", path);
    if (seen === null) throw errno("ENOENT", "scandir", path);
    if (!seen.stats.isDirectory()) throw errno("ENOTDIR", "scandir", path);
    // By folded name, so Windows lists one entry per spelling: the disk's for an entry the run
    // left alone (a scaffold stand-in included), the entry's own for one the run planned.
    const listed = new Map<string, string>();
    if (!this.fresh.has(key)) {
      for (const name of disk.readdir(key)) listed.set(foldKey(name), name);
    }
    if (this.vol.existsSync(volPath(key))) {
      for (const name of this.volNames(volPath(key))) {
        const child = join(key, name);
        if (this.rows.has(child) || !listed.has(name)) listed.set(name, this.basenameOf(child));
      }
    }
    for (const recorded of this.gone) {
      if (dirname(recorded) === key) listed.delete(basename(recorded));
    }
    return [...listed.values()].sort();
  }

  /** A link is the link, as node's `readdir` with file types lists it. */
  readdirEntries(path: string): DirEntry[] {
    return this.readdir(path).map((name) => {
      const stats = this.stat(join(path, name), false);
      return {
        name,
        isFile: () => stats.isFile(),
        isDirectory: () => stats.isDirectory(),
        isSymbolicLink: () => stats.isSymbolicLink(),
      };
    });
  }

  readlink(path: string): string {
    const key = this.key(path, "readlink", false);
    const seen = this.view(key, "readlink", path, false);
    if (seen === null) throw errno("ENOENT", "readlink", path);
    if (!seen.stats.isSymbolicLink()) throw errno("EINVAL", "readlink", path);
    return seen.kind === "own" ? String(this.vol.readlinkSync(volPath(key))) : disk.readlink(key);
  }

  /** The canonical path, every link (planned or on the disk) resolved; absent is node's ENOENT.
   *  On Windows the key is folded, so the part the disk holds takes the OS's own spelling
   *  (`realpathSync.native`: case and 8.3 names) and the planned tail follows it as keyed. */
  realpath(path: string): string {
    const key = this.key(path, "lstat");
    if (this.view(key, "lstat", path) === null) throw errno("ENOENT", "lstat", path);
    if (!WINDOWS) return key;
    try {
      return underRealAncestor(key, realpathProbes(disk.realpath));
    } catch {
      // Nothing of it on the disk down to the root (an absent drive): the key is the spelling.
      return key;
    }
  }

  // --- writes ------------------------------------------------------------------------------------

  /** An explicit mode lands whether the file exists or not (the disk side chmods after the
   *  write); without one an existing file keeps its mode and a fresh inode takes the default. A
   *  staged write (`replace`) lands at the path itself, so a link there is replaced, as the real
   *  rename does. */
  writeText(path: string, text: string, write: OverlayWrite = {}): void {
    this.land(path, new TextEncoder().encode(text), true, write, !write.replace);
  }

  writeBytes(path: string, bytes: Uint8Array, write: OverlayWrite = {}): void {
    // The caller's buffer may be reused; the volume keeps its own copy.
    this.land(path, bytes.slice(), false, write, !write.replace);
  }

  /** The bytes of `from` as the run sees them, landed at `to` with the source's mode, as
   *  copyFileSync lands them. The source's text-ness and secret declarations travel with them. */
  copyFile(from: string, to: string): void {
    const { key: src, seen } = this.fileAt(from, "copyfile");
    const bytes = seen.kind === "own" ? this.volBytes(volPath(src)) : disk.readBytes(src);
    this.land(to, bytes, seen.kind === "own" && this.texts.has(src), {
      mode: seen.stats.mode & 0o777,
    });
    this.carryDeclarations(src, this.key(to, "copyfile"));
  }

  /** `inPlace`: the disk side's in-place write (disk.ts alreadyLanded) leaves a file already holding
   *  the bytes under its mode untouched, mtime included; a copy (copyFileSync) always lands. */
  private land(
    path: string,
    bytes: Uint8Array,
    text: boolean,
    write: OverlayWrite,
    inPlace = false,
  ): void {
    const syscall = write.replace ? "rename" : "open";
    const key = this.key(path, syscall, !write.replace);
    this.landingParent(key, "open", path);
    const seen = this.view(key, "open", path, !write.replace);
    if (seen?.stats.isDirectory()) throw directoryWriteRefusal(path, write.replace === true);
    const mode = landedMode(write, seen);
    // The plan's row still reads unchanged, as the ledger's line does; only the mtime stands, kept
    // beside the volume, which rounds a time to the millisecond.
    const held = inPlace && seen !== null && this.holdsBytes(key, seen, bytes, write.mode);
    const target = volPath(key);
    this.scaffold(dirname(key));
    // A staged write over a planned link replaces the link itself.
    if (seen?.kind === "own" && seen.stats.isSymbolicLink()) this.vol.unlinkSync(target);
    this.vol.writeFileSync(target, bytes);
    if (held && seen !== null) this.keptMtimes.set(key, seen.stats.mtimeMs);
    else this.keptMtimes.delete(key);
    // A write over a disk file keeps the disk's name, as Windows does.
    if (seen?.kind === "disk" && !seen.stats.isSymbolicLink()) this.diskSpelling(key);
    this.modes.set(key, mode);
    if (text) this.texts.add(key);
    else this.texts.delete(key);
    this.declareSecrets(key, write);
    this.set(key, resolve(path));
  }

  /** The volume's probes for alreadyHolds (disk.ts): the entry as the run sees it, its bytes from
   *  the volume for a planned file and from the disk otherwise. */
  private holdsBytes(
    key: string,
    seen: Seen,
    bytes: Uint8Array,
    mode: number | undefined,
  ): boolean {
    const read = (): Uint8Array =>
      seen.kind === "own" ? this.volBytes(volPath(key)) : disk.readBytes(key);
    return alreadyHolds({ stat: () => seen.stats, read }, bytes, mode);
  }

  /** A key once declared secret stays so for the run, whether or not a later writer repeats it. */
  private declareSecrets(key: string, write: OverlayWrite): void {
    if (write.secretKeys !== undefined) {
      const declared = this.secrets.get(key) ?? new Set<string>();
      for (const k of write.secretKeys) declared.add(k);
      this.secrets.set(key, declared);
    }
    if (write.shownKeys !== undefined) {
      const declared = this.shown.get(key) ?? new Map<string, ShownValue>();
      for (const [k, show] of Object.entries(write.shownKeys)) declared.set(k, show);
      this.shown.set(key, declared);
    }
    if (write.secret) this.secretFiles.add(key);
  }

  /** Always recursive (`mkdir -p`): an existing directory is a no-op, a regular file at the path or
   *  above it fails as node's recursive mkdir does. */
  mkdir(path: string, mode?: number): void {
    const asked = this.key(path, "mkdir");
    this.refuseDanglingLink(path);
    for (const [dir, said] of this.missingAncestors(asked, path)) {
      this.scaffold(dirname(dir));
      this.vol.mkdirSync(volPath(dir));
      this.modes.set(dir, freshMode(mode, "dir"));
      this.fresh.add(dir);
      this.set(dir, said);
    }
  }

  /** A link on the way whose target is gone (a `~/.local` link whose target the run removed) is
   *  what mkdir meets: node's recursive mkdir reports the missing target as ENOENT rather than
   *  creating it behind the link. */
  private refuseDanglingLink(path: string): void {
    const spelled = split(resolve(path));
    let cur = spelled.root;
    for (const part of spelled.parts) {
      cur = join(cur, part);
      const link = this.view(this.key(cur, "mkdir", false), "mkdir", path, false);
      if (!link?.stats.isSymbolicLink()) continue;
      if (this.view(this.key(cur, "mkdir"), "mkdir", path) === null) {
        throw errno("ENOENT", "mkdir", path);
      }
    }
  }

  /** The directories mkdir makes, outermost first, each with the path the caller spelled it by:
   *  the canonical and the spelled path climb together, so an ancestor made here is named as the
   *  caller spelled it. */
  private missingAncestors(asked: string, path: string): [string, string][] {
    const missing: [string, string][] = [];
    for (let cur = asked, said = resolve(path); ; cur = dirname(cur), said = dirname(said)) {
      const seen = this.view(cur, "mkdir", path);
      if (seen !== null) {
        if (!seen.stats.isDirectory()) {
          throw errno(cur === asked ? "EEXIST" : "ENOTDIR", "mkdir", path);
        }
        return missing;
      }
      missing.unshift([cur, said]);
      if (dirname(cur) === cur) return missing;
    }
  }

  /** node's rmSync: a directory needs `recursive` (ERR_FS_EISDIR), an absent path needs `force`.
   *  Returns whether anything was there. */
  rm(path: string, options: { recursive?: boolean; force?: boolean } = {}): boolean {
    const key = this.key(path, "lstat", false);
    let seen: Seen | null;
    try {
      seen = this.view(key, "lstat", path, false);
    } catch (e) {
      // Windows reads a path under a file as absent, which `force` forgives.
      if (options.force && isEnoent(e)) return false;
      throw e;
    }
    if (seen === null) {
      if (options.force) return false;
      throw errno("ENOENT", "lstat", path);
    }
    if (seen.stats.isDirectory() && !options.recursive) throw rmDirectoryRefused(path);
    this.tombstone(key, resolve(path));
    return true;
  }

  /** node's rmdirSync: an empty directory goes (the run's own creations and removals under it
   *  count), a file is ENOTDIR, entries are ENOTEMPTY. A link is the entry itself: Windows removes a
   *  junction with rmdir, POSIX refuses a symlink as not a directory. */
  rmdir(path: string): void {
    const key = this.key(path, "rmdir", false);
    const seen = this.view(key, "rmdir", path, false);
    if (seen === null) throw errno("ENOENT", "rmdir", path);
    if (seen.stats.isSymbolicLink()) {
      if (!WINDOWS) throw errno("ENOTDIR", "rmdir", path);
    } else {
      // At a regular file (not under one): ENOTDIR on POSIX; bun's Windows rmdir says ENOENT
      // (node's said ENOTDIR).
      if (!seen.stats.isDirectory()) throw errno(WINDOWS ? "ENOENT" : "ENOTDIR", "rmdir", path);
      if (this.readdir(path).length > 0) throw errno("ENOTEMPTY", "rmdir", path);
    }
    this.tombstone(key, resolve(path));
  }

  /** A disk entry is carried into the volume with its mode changed: the diff must be able to tell a
   *  mode-only change from untouched content. */
  chmod(path: string, mode: number): void {
    const key = this.key(path, "chmod");
    const seen = this.view(key, "chmod", path);
    if (seen === null) throw errno("ENOENT", "chmod", path);
    if (seen.kind === "disk") this.absorb(key, seen.stats, false);
    this.modes.set(key, platformMode(mode));
    this.set(key, resolve(path));
  }

  /** node's symlinkSync: the parent must exist, the path must not. */
  symlink(target: string, path: string): void {
    const key = this.key(path, "symlink", false);
    this.landingParent(key, "symlink", target, path);
    if (this.view(key, "symlink", path, false) !== null) {
      throw errno("EEXIST", "symlink", target, path);
    }
    this.scaffold(dirname(key));
    this.vol.symlinkSync(target, volPath(key));
    this.set(key, resolve(path));
  }

  /** A link built aside and renamed over `link`: a file or a link there is replaced, a directory
   *  is the rename's own refusal (EISDIR; EPERM on Windows), raw, as the disk side raises it. */
  atomicSymlink(target: string, link: string): void {
    // A stale staging entry from a crashed run under this pid goes first, with its own row, as the
    // disk side removes it before building the link beside the target.
    const staged = join(dirname(link), `.${basename(link)}-next-${process.pid}`);
    this.rm(staged, { force: true });
    const key = this.key(link, "rename", false);
    this.landingParent(key, "rename", link);
    const seen = this.view(key, "rename", link, false);
    if (seen?.stats.isDirectory()) {
      throw errno(WINDOWS ? "EPERM" : "EISDIR", "rename", link);
    }
    if (seen?.kind === "own") {
      this.vol.unlinkSync(volPath(key));
      this.texts.delete(key);
      this.modes.delete(key);
      this.keptMtimes.delete(key);
    }
    this.scaffold(dirname(key));
    this.vol.symlinkSync(target, volPath(key));
    this.set(key, resolve(link));
  }

  /** The source subtree moves in the volume under `to` (a disk source, and the disk children a
   *  planned directory still lists, are loaded first) and `from` is tombstoned. A destination that
   *  exists is replaced without a refusal: every writer moves onto a path it has cleared or that
   *  was never there. */
  rename(from: string, to: string): void {
    const src = this.key(from, "rename", false);
    const dst = this.key(to, "rename", false);
    const source = this.view(src, "rename", from, false);
    if (source === null) throw errno("ENOENT", "rename", from, to);
    this.landingParent(dst, "rename", from, to);
    if (isBelow(dst, src)) throw errno("EINVAL", "rename", from, to);
    if (source.kind === "disk") this.absorb(src, source.stats, true);
    if (src === dst) {
      // One key: a case-only rename on Windows (or a path renamed onto itself), which the disk
      // performs as a no-op that takes the new spelling.
      if (WINDOWS) this.spellings.set(src, basename(resolve(to)));
      this.set(src, resolve(to));
      return;
    }
    if (source.kind === "own" && source.stats.isDirectory() && !this.fresh.has(src)) {
      this.absorbChildren(src);
    }
    const moved = this.subtree(src);
    this.dropBelow(src);
    this.markGone(src, resolve(from));
    this.dropBelow(dst);
    this.unplan(dst);
    this.scaffold(dirname(dst));
    this.moveInVolume(src, dst, source.stats.isSymbolicLink());
    this.rekeyMoved(moved, src, dst, resolve(to));
  }

  /** memfs's rename follows a link at the source; a link moves as its target text. */
  private moveInVolume(src: string, dst: string, link: boolean): void {
    if (!link) {
      this.vol.renameSync(volPath(src), volPath(dst));
      return;
    }
    const target = String(this.vol.readlinkSync(volPath(src)));
    this.vol.unlinkSync(volPath(src));
    this.vol.symlinkSync(target, volPath(dst));
  }

  /** The moved entries' rows and flags under their keys below `dst`, named as `spelled` names the
   *  root. */
  private rekeyMoved(moved: MovedEntry[], src: string, dst: string, spelled: string): void {
    for (const entry of moved) {
      const was = entry.rel === "" ? src : join(src, entry.rel);
      const key = entry.rel === "" ? dst : join(dst, entry.rel);
      const said = entry.rel === "" ? spelled : join(spelled, entry.name);
      this.placeMoved(entry, { was, key, said });
    }
  }

  /** The destination's own flags go with what stood there: the moved entry's are the truth. */
  private placeMoved(entry: MovedEntry, at: { was: string; key: string; said: string }): void {
    const { was, key, said } = at;
    this.set(key, said);
    if (WINDOWS && entry.rel !== "") this.spellings.set(key, basename(entry.name));
    if (entry.dir) this.fresh.add(key);
    else this.fresh.delete(key);
    if (entry.text) this.texts.add(key);
    else this.texts.delete(key);
    if (entry.mode === undefined) this.modes.delete(key);
    else this.modes.set(key, entry.mode);
    if (entry.keptMtime === undefined) this.keptMtimes.delete(key);
    else this.keptMtimes.set(key, entry.keptMtime);
    // What a path declared secret travels with its content, so the report at the new path
    // redacts the same values.
    this.carryDeclarations(was, key);
  }

  /** Every volume entry at and below `key`, in the order the report lists a moved tree: each
   *  directory before its children, children sorted. */
  private subtree(key: string, rel = "", name = ""): MovedEntry[] {
    const path = volPath(key);
    const dir = this.vol.lstatSync(path).isDirectory();
    const out: MovedEntry[] = [
      {
        rel,
        name,
        dir,
        text: this.texts.has(key),
        mode: this.modes.get(key),
        keptMtime: this.keptMtimes.get(key),
      },
    ];
    if (!dir) return out;
    for (const child of this.volNames(path).sort()) {
      const childKey = join(key, child);
      const childName = this.basenameOf(childKey);
      out.push(
        ...this.subtree(childKey, rel === "" ? child : join(rel, child), join(name, childName)),
      );
    }
    return out;
  }

  /** A moved or copied file keeps its redaction. */
  private carryDeclarations(from: string, to: string): void {
    const keys = this.secrets.get(from);
    if (keys !== undefined) {
      const declared = this.secrets.get(to) ?? new Set<string>();
      for (const k of keys) declared.add(k);
      this.secrets.set(to, declared);
    }
    const shown = this.shown.get(from);
    if (shown !== undefined) {
      const declared = this.shown.get(to) ?? new Map<string, ShownValue>();
      for (const [k, show] of shown) declared.set(k, show);
      this.shown.set(to, declared);
    }
    if (this.secretFiles.has(from)) this.secretFiles.add(to);
  }
}

/** `path` and `dir` are canonical keys. */
function isBelow(path: string, dir: string): boolean {
  for (let cur = dirname(path); ; cur = dirname(cur)) {
    if (cur === dir) return true;
    if (dirname(cur) === cur) return false;
  }
}
