// The stderr ledger of the fs seam: every file a command creates, rewrites, deletes, moves, links,
// or finds already holding its bytes (unchanged) outside copilot-env's own homes is named here,
// once per process. Raw stderr, not consola (a
// CONSOLA_LEVEL could silence it), so the machine-readable stdout contracts survive and the lines
// cannot be turned off. The writes themselves are src/lib/fs/disk.ts's, reached through the
// facade (src/lib/fs/facade.ts).
//
// Dedup is per path, with a delete as the epoch boundary: five saves of one path print once, and a
// delete re-arms it. A write disclosed for a process the command spawns (reportDisclosedWrite,
// reportValueWrite) is outside it: one line per disclosure, as the dry run's plan prints one row.
import { writeSync } from "node:fs";
import { resolve, sep } from "node:path";
import { terminalWidth, wrapMessage } from "../terminal/wrap.ts";
import { sleepSync } from "../time/time.ts";
import type { ScratchDir } from "./disk.ts";

export type WriteKind = "created" | "rewritten" | "unchanged" | "deleted" | "moved" | "linked";

/** The kinds already printed per path; a delete clears the path's set and so re-arms it. */
const REPORTED = new Map<string, Set<WriteKind>>();

/** Scratch this process minted (trackScratch): writes under one are never the user's, so silent. */
const SCRATCH_ROOTS = new Set<string>();

/** Registered by each home's owner as it loads; thunks, because a home follows the environment. */
const INTERNAL_ROOTS: (() => string)[] = [];

/** Each home's owner calls this as it loads: src/store/paths.ts, src/lib/self/root.ts. */
export function hideWritesUnder(root: () => string): void {
  INTERNAL_ROOTS.push(root);
}

/** One path as the platform compares it: resolved, the trailing separator dropped so a filesystem
 *  root (`/`, `C:\`) prefixes correctly, lower-cased on Windows. On POSIX a backslash is a byte of
 *  the name; stripping it would fold a home onto a sibling's prefix. The home comparisons share it. */
export function foldPath(path: string): string {
  const trailing = process.platform === "win32" ? /[\\/]+$/ : /\/+$/;
  const folded = resolve(path).replace(trailing, "");
  return process.platform === "win32" ? folded.toLowerCase() : folded;
}

/** Whether `path` is one of copilot-env's own homes or lies inside one: a write there is
 *  bookkeeping, which the import's confirmation lists only when it overwrites. */
export function underInternalRoot(path: string): boolean {
  const target = foldPath(path);
  return INTERNAL_ROOTS.map((root) => foldPath(root())).some(
    (root) => target === root || target.startsWith(root + sep),
  );
}

/** A home itself always prints, even nested inside another home (the data home under the install
 *  root), so the exact match is checked against every root before any prefix test. */
function insideInternalRoot(path: string): boolean {
  const target = foldPath(path);
  return !INTERNAL_ROOTS.some((root) => foldPath(root()) === target) && underInternalRoot(path);
}

let deferred: string[] | null = null;

/** Scratch this process minted (disk.ts scratchDir, the dry-run marker): silent until removed. */
export function trackScratch(dir: ScratchDir): void {
  SCRATCH_ROOTS.add(dir);
}

export function untrackScratch(dir: ScratchDir): void {
  if (!SCRATCH_ROOTS.has(dir)) throw new Error(`${dir} is not a scratch dir of this process`);
  SCRATCH_ROOTS.delete(dir);
}

export function underScratch(path: string): boolean {
  for (const root of SCRATCH_ROOTS) {
    if (path === root || path.startsWith(root + sep)) return true;
  }
  return false;
}

/** Nobody's news: under a scratch root this process minted, or inside one of copilot-env's homes. */
function silent(path: string): boolean {
  return underScratch(path) || insideInternalRoot(path);
}

const ENCODER = new TextEncoder();

const STDERR_FD = 2;

/** Synchronous and in full: a buffered stream write could still be pending when a process.exit()
 *  ends the process. A stderr the parent left non-blocking answers EAGAIN when its pipe is full;
 *  the write waits it out rather than dropping the line. */
function emit(line: string): void {
  if (deferred !== null) {
    deferred.push(line);
    return;
  }
  const bytes = ENCODER.encode(`${wrapMessage(line, terminalWidth(process.stderr))}\n`);
  let written = 0;
  while (written < bytes.length) {
    try {
      written += writeSync(STDERR_FD, bytes, written, bytes.length - written);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EAGAIN") throw e;
      sleepSync(1);
    }
  }
}

/** THE spelling of a ledger line, for the ledger itself and for a write owner that names a file
 *  inside copilot-env's own home (reportRendering), so the two never drift. */
export function writeReportLine(kind: WriteKind, path: string, detail?: string): string {
  return `${kind} -> ${path}${detail === undefined ? "" : ` (${detail})`}`;
}

/** Whether a path's epoch already said as much: a save after a save (created, rewritten, or an
 *  unchanged after either) adds nothing, an unchanged after an unchanged repeats it, and a
 *  rewrite after an unchanged is news; every other kind prints once. */
function alreadyNamed(kinds: ReadonlySet<WriteKind>, kind: WriteKind): boolean {
  if (kind === "created" || kind === "rewritten" || kind === "unchanged") {
    if (kinds.has("created") || kinds.has("rewritten")) return true;
    return kind === "unchanged" && kinds.has("unchanged");
  }
  return kinds.has(kind);
}

/** The primitive for a writer whose mutation happens through another API (the tree a spawned
 *  `codex exec` leaves, src/harness/codex/host_farm.ts) or that found nothing to write (the TOML
 *  saver's `unchanged`); everything else goes through the facade. */
export function reportWrite(kind: WriteKind, path: string, detail?: string): void {
  if (silent(path)) return;
  const kinds = REPORTED.get(path) ?? new Set<WriteKind>();
  if (alreadyNamed(kinds, kind)) return;
  if (kind === "deleted") {
    kinds.clear();
    forgetBelow(path);
  } else {
    kinds.delete("deleted");
  }
  kinds.add(kind);
  REPORTED.set(path, kinds);
  emit(writeReportLine(kind, path, detail));
}

/** A write a process this command spawns makes (a vendor's installer), told before it runs: one
 *  line per disclosure, as the plan prints one row (src/lib/fs/dry_run_report.ts), outside the
 *  per-path dedup, which is for the seam's own saves. */
export function reportDisclosedWrite(kind: WriteKind, path: string, detail: string): void {
  if (silent(path)) return;
  emit(writeReportLine(kind, path, detail));
}

/** A write to a value that is no file (the Windows User PATH, a registry value an installer
 *  edits), disclosed as reportDisclosedWrite's are: no home can contain it, so no root check
 *  (resolved against the cwd it could fall under one), and it always reads as rewritten. */
export function reportValueWrite(label: string, detail: string): void {
  emit(writeReportLine("rewritten", label, detail));
}

/** A path that moved away is a fresh epoch at its old name, and every recorded descendant goes
 *  with it. */
export function forgetReported(path: string): void {
  REPORTED.delete(path);
  forgetBelow(path);
}

/** A tree that went takes every recorded descendant with it, so a child re-created afterwards is
 *  announced again. */
function forgetBelow(path: string): void {
  for (const recorded of REPORTED.keys()) {
    if (recorded.startsWith(path + sep)) REPORTED.delete(recorded);
  }
}

/** A look that failed reads as present, so the weaker claim is made. */
export function kindOf(was: { kind: "present" | "absent" | "unknown" }): "created" | "rewritten" {
  return was.kind === "absent" ? "created" : "rewritten";
}

// --- deferral --------------------------------------------------------------------------

/** For a command that hands the terminal to another program, so the lines land after it returns
 *  instead of being cleared by its screen. */
export function deferWriteReports(): void {
  if (deferred !== null) return;
  deferred = [];
  process.once("exit", flushWriteReports);
}

export function flushWriteReports(): string[] {
  const lines = deferred ?? [];
  deferred = null;
  process.off("exit", flushWriteReports);
  for (const line of lines) emit(line);
  return lines;
}
