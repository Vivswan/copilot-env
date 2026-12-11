// What a dry run prints: the overlay diffed against the disk, path by path in first-touch order,
// and for a JSON or TOML file the leaves that differ, keyed by dotted path. The verdict is a tree
// diff, never a record of the operations: a file rewritten with its own bytes is `same`, a path
// created and deleted within the run is nothing, and a tree removed is one `delete` row (as the real
// run's one `deleted ->` line), unless the run made the directory again, when the disk's children
// it no longer lists are named. A disk file the run carried (a rename, a chmod, a copy), a byte
// write, a planned link, and a file declared secret as a whole print their verdict alone: no bytes
// of theirs were decoded, or none may print. The before-text is the disk's, read here through the
// disk side of the seam; the after-text is the volume's. Ahead of the diff come the writes
// disclosed for the processes the command would spawn (DisclosedWrite): the overlay never sees them.
import type { Stats } from "node:fs";
import { extname, join, sep } from "node:path";
import { diffArrays } from "diff";
import { type Doc, dottedKey, parseJsonRecord } from "../text/json.ts";
import { isTomlTable, parseToml } from "../text/toml.ts";
import type { ShownValue } from "./disk.ts";
import * as disk from "./disk.ts";
import type { Overlay, OverlayEntry } from "./overlay.ts";
import { writeReportLine } from "./report_write.ts";

type FileVerdict = "create" | "rewrite" | "same" | "delete";

type AttributeStatus = "set" | "change" | "same" | "remove";

/** One leaf of one file. `current` and `next` are the values as the file holds them (undefined =
 *  absent); a `secret` value never prints, a `shown` one prints through its function. */
interface AttributeRow {
  key: string;
  status: AttributeStatus;
  current: unknown;
  next: unknown;
  secret: boolean;
  shown: ShownValue | null;
}

export interface FileChange {
  /** As the run first spelled it: what the command named, not where a link led. */
  path: string;

  /** A tree diff's verdict, never an operation's: a file rewritten with its own bytes is `same`. */
  verdict: FileVerdict;

  /** A directory row; a fresh one's lost children follow it as `delete` rows of their own. */
  directory: boolean;

  /** The JSON or TOML leaves by dotted key, each with its status; none for other files or a secret file. */
  attributes: AttributeRow[];

  /** Planned text against the disk's (null: absent): the line diff of a file without leaf rows. */
  text?: { before: string | null; after: string };
}

/** A write a process the command would spawn makes (a vendor's installer under `agent shell clis`),
 *  on the word of the code that would spawn it: outside the seam, so it reaches the plan by
 *  disclosure alone, and prints as the real run's ledger line (src/lib/fs/report_write.ts). */
export interface DisclosedWrite {
  /** The ledger's verb: what the disclosing code would report before the process ran. */
  kind: "created" | "rewritten" | "linked" | "deleted";

  /** As the disclosing code spells it; a `value` write's label (the Windows User PATH) counts. */
  path: string;

  /** What the write is and who makes it (`..., by the X installer`); never empty. */
  detail: string;
}

/** What entryChange judges: the planned file or directory at `key`, the disk entry it lands on
 *  (`onDisk`, a link there followed; `replacesLink` says one stood there), and what the run
 *  declared secret in it. */
interface PlannedEntry {
  key: string;
  name: string;
  entry: Exclude<OverlayEntry, { kind: "gone" | "link" }>;
  onDisk: Stats | null;
  replacesLink: boolean;
  secretKeys: ReadonlySet<string>;
  shownKeys: ReadonlyMap<string, ShownValue>;
  secretFile: boolean;
}

function diskStat(key: string, follow: boolean): Stats | null {
  try {
    return follow ? disk.stat(key) : disk.lstat(key);
  } catch {
    return null;
  }
}

/** The report's rows: every key the run planned or tombstoned, in first-touch order, judged
 *  against the disk; a key under the run's own scratch is left out. */
export function diffOverlay(overlay: Overlay): FileChange[] {
  const changes: FileChange[] = [];
  for (const [key, entry] of overlay.entries()) {
    if (overlay.isHidden(key)) continue;
    changes.push(...keyChanges(overlay, key, entry));
  }
  return changes;
}

/** A delete is judged by lstat (the link itself goes); a planned file or directory by stat, and a
 *  link at its path is replaced by the plain entry, which is a rewrite whatever the bytes; a
 *  planned link by lstat, against the disk link's target. */
function keyChanges(overlay: Overlay, key: string, entry: OverlayEntry): FileChange[] {
  const name = overlay.nameOf(key);
  const raw = diskStat(key, false);
  if (entry.kind === "gone") {
    return raw === null ? [] : [change(name, "delete", raw.isDirectory())];
  }
  if (entry.kind === "link") {
    return [change(name, linkVerdict(key, entry.target, raw), false)];
  }
  const link = raw?.isSymbolicLink() ?? false;
  const onDisk = link ? diskStat(key, true) : raw;
  const own = entryChange({
    key,
    name,
    entry,
    onDisk,
    replacesLink: link,
    secretKeys: overlay.secretKeysOf(key),
    shownKeys: overlay.shownKeysOf(key),
    secretFile: overlay.isSecretFile(key),
  });
  if (entry.kind === "dir" && entry.fresh && onDisk?.isDirectory()) {
    return [own, ...droppedChildren(overlay, key, name)];
  }
  return [own];
}

/** The children a fresh directory no longer lists went with the tree. */
function droppedChildren(overlay: Overlay, key: string, name: string): FileChange[] {
  const dropped: FileChange[] = [];
  for (const child of disk.readdir(key).sort()) {
    if (overlay.touched(join(key, child))) continue;
    const gone = diskStat(join(key, child), false);
    dropped.push(change(join(name, child), "delete", gone?.isDirectory() ?? false));
  }
  return dropped;
}

/** A link is the same only as a disk link with the same target text; anything else there is
 *  replaced. */
function linkVerdict(key: string, target: string, onDisk: Stats | null): FileVerdict {
  if (onDisk === null) return "create";
  if (!onDisk.isSymbolicLink()) return "rewrite";
  try {
    return disk.readlink(key) === target ? "same" : "rewrite";
  } catch {
    return "rewrite";
  }
}

function change(path: string, verdict: FileVerdict, directory: boolean): FileChange {
  return { path, verdict, directory, attributes: [] };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/** A disk entry of the other kind (a file where a directory is planned, or the reverse) is a
 *  rewrite whose rows read as a create's: nothing of the old inode carries over. A mode-only
 *  change is a rewrite with no row, as a helper's executable-bit repair prints. A file declared
 *  secret as a whole has no rows and no text: nothing of it may print. */
function entryChange(planned: PlannedEntry): FileChange {
  const { key, name, entry, onDisk, secretKeys, shownKeys, secretFile } = planned;
  const directory = entry.kind === "dir";
  const sameKind = onDisk !== null && onDisk.isDirectory() === directory;
  const text = entry.kind === "file" ? entry.text : null;
  const before = sameKind && text !== null ? disk.readText(key) : null;
  const rows = text === null || secretFile ? [] : docRows(key, before, text, secretKeys, shownKeys);
  const verdict = entryVerdict(planned, sameKind, before);
  const result: FileChange = { path: name, verdict, directory, attributes: rows };
  // A line diff cannot redact a value inside a line, so a file with a declared secret or shown
  // leaf (a path a doc parser does not take: a link to an extensionless target) prints its
  // verdict alone when it has no leaf rows.
  const undeclared = secretKeys.size === 0 && shownKeys.size === 0 && !secretFile;
  if (text !== null && rows.length === 0 && undeclared) {
    result.text = { before, after: text };
  }
  return result;
}

function entryVerdict(
  planned: PlannedEntry,
  sameKind: boolean,
  before: string | null,
): FileVerdict {
  const { key, entry, onDisk, replacesLink } = planned;
  if (onDisk === null && !replacesLink) return "create";
  if (!sameKind || replacesLink) return "rewrite";
  if (entry.kind === "file" && bytesDiffer(key, entry, before)) return "rewrite";
  if (onDisk !== null && (onDisk.mode & 0o777) !== entry.mode) return "rewrite";
  return "same";
}

/** `before` is the disk's text the caller already read; a byte write compares the disk's bytes. */
function bytesDiffer(
  key: string,
  entry: Extract<OverlayEntry, { kind: "file" }>,
  before: string | null,
): boolean {
  if (entry.text === null) return !sameBytes(disk.readBytes(key), entry.bytes());
  return before !== entry.text;
}

/** A blank file is the empty document, as the store and settings readers read it. */
function parseDoc(path: string, text: string | null): Doc | null {
  if (text === null || text.trim() === "") return {};
  const ext = extname(path).toLowerCase();
  if (ext === ".json") return parseJsonRecord(text);
  if (ext !== ".toml") return null;
  try {
    return parseToml(text);
  } catch {
    return null;
  }
}

/** An empty table is no leaf of its own (a map emptied slot by slot prints only its slots);
 *  `empties` collects them for the one case they print (emptyLeaves). */
function leaves(
  value: unknown,
  prefix: readonly string[],
  out: Map<string, unknown>,
  empties: Set<string>,
): void {
  if (!isTomlTable(value)) {
    if (prefix.length > 0) out.set(dottedKey(prefix), value);
    return;
  }
  if (prefix.length > 0 && Object.keys(value).length === 0) empties.add(dottedKey(prefix));
  for (const [k, v] of Object.entries(value)) leaves(v, [...prefix, k], out, empties);
}

/** An empty table the run DROPS stands as a leaf (`{} -> (absent)`) when the other side has nothing
 *  at or under its key; one gained or kept is no row, and a map emptied slot by slot prints only
 *  its slots. */
function emptyLeaves(
  empties: ReadonlySet<string>,
  own: Map<string, unknown>,
  other: ReadonlyMap<string, unknown>,
  otherEmpties: ReadonlySet<string>,
): void {
  for (const key of empties) {
    if (other.has(key) || otherEmpties.has(key)) continue;
    // A table whose subtree still stands (a leaf, or an empty table, below it) is not absent.
    const under = (k: string): boolean => k.startsWith(`${key}.`);
    if ([...other.keys()].some(under) || [...otherEmpties].some(under)) continue;
    own.set(key, {});
  }
}

/** A TOML datetime and its ISO string serialize alike, yet the file changes shape. */
function sameValue(a: unknown, b: unknown): boolean {
  return a instanceof Date === b instanceof Date && JSON.stringify(a) === JSON.stringify(b);
}

function rowStatus(
  before: ReadonlyMap<string, unknown>,
  after: ReadonlyMap<string, unknown>,
  key: string,
): AttributeStatus {
  if (!before.has(key)) return "set";
  if (!after.has(key)) return "remove";
  return sameValue(before.get(key), after.get(key)) ? "same" : "change";
}

/** The leaf rows of a JSON or TOML file, every leaf of either side; no rows when either side does
 *  not parse (the verdict alone is what can be said) or the file is neither format. */
function docRows(
  path: string,
  beforeText: string | null,
  afterText: string,
  secretKeys: ReadonlySet<string>,
  shownKeys: ReadonlyMap<string, ShownValue>,
): AttributeRow[] {
  const beforeDoc = parseDoc(path, beforeText);
  const afterDoc = parseDoc(path, afterText);
  if (beforeDoc === null || afterDoc === null) return [];
  const before = new Map<string, unknown>();
  const after = new Map<string, unknown>();
  const beforeEmpties = new Set<string>();
  const afterEmpties = new Set<string>();
  leaves(beforeDoc, [], before, beforeEmpties);
  leaves(afterDoc, [], after, afterEmpties);
  // A dropped empty table is a row for TOML, where the writers' rows printed one; the JSON store
  // never printed a container; one kept on both sides is neither.
  for (const key of afterEmpties) beforeEmpties.delete(key);
  if (extname(path).toLowerCase() === ".toml") {
    emptyLeaves(beforeEmpties, before, after, afterEmpties);
  }
  const rows: AttributeRow[] = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    rows.push({
      key,
      status: rowStatus(before, after, key),
      current: before.get(key),
      next: after.get(key),
      secret: secretKeys.has(key),
      shown: shownKeys.get(key) ?? null,
    });
  }
  return rows;
}

// --- the print ------------------------------------------------------------------------------

/** JSON, so a string is told from a number or a boolean; an absent leaf reads `(absent)`, a
 *  secret never prints, and a shown leaf prints what its function makes of the value. */
function renderValue(row: AttributeRow, value: unknown): string {
  if (value === undefined) return "(absent)";
  if (row.secret) return "<redacted>";
  if (row.shown !== null) return row.shown(value);
  return JSON.stringify(value) ?? String(value);
}

/** The printed word per verdict; only `same` differs from its name, printing as "unchanged". */
const VERDICT_LABEL: Record<FileVerdict, string> = {
  create: "create",
  rewrite: "rewrite",
  same: "unchanged",
  delete: "delete",
};

/** Past this many changed lines a text diff says how many changed instead of listing them. */
const TEXT_DIFF_MAX_LINES = 40;

/** The changed lines of a whole-text file (an rc block, a launcher script) as `- old` and `+ new`
 *  rows; an unchanged line never prints, wherever it sits. */
export function textDiffLines(before: string | null, after: string): string[] {
  // The "" a trailing newline splits into is the terminator, not a line of the file.
  const lines = (text: string): string[] => {
    const parts = text.split("\n");
    if (parts.at(-1) === "") parts.pop();
    return parts;
  };
  const rows = diffArrays(before === null ? [] : lines(before), lines(after))
    .filter((part) => part.added || part.removed)
    .flatMap((part) => part.value.map((line) => `${part.added ? "+" : "-"} ${line}`));
  if (rows.length > TEXT_DIFF_MAX_LINES) {
    const removed = rows.filter((row) => row.startsWith("-")).length;
    return [`(${removed} lines removed, ${rows.length - removed} lines added)`];
  }
  return rows;
}

/** The verdict line, then under a created or rewritten file what changes in it. */
function fileLines(file: FileChange): string[] {
  const lines = [`${VERDICT_LABEL[file.verdict]} ${file.path}${file.directory ? sep : ""}`];
  if (file.verdict === "same" || file.verdict === "delete") return lines;
  const changed = file.attributes.filter((row) => row.status !== "same");
  if (changed.length === 0 && file.attributes.length > 0) {
    lines.push("  (every managed attribute already holds its value)");
  }
  if (file.attributes.length === 0 && file.text !== undefined) {
    for (const line of textDiffLines(file.text.before, file.text.after)) lines.push(`  ${line}`);
  }
  for (const row of changed) {
    lines.push(`  ${row.key}  ${renderValue(row, row.current)} -> ${renderValue(row, row.next)}`);
  }
  return lines;
}

/** The disclosed writes first, each as the ledger line the real run prints before the process
 *  that makes it runs; then per file its verdict and path (a directory with a trailing separator),
 *  then every attribute that changes as `key  old -> new`, or for a file with no attribute rows its
 *  changed lines. */
export function renderDryRun(
  changes: readonly FileChange[],
  disclosed: readonly DisclosedWrite[] = [],
): string[] {
  if (changes.length === 0 && disclosed.length === 0) return ["Nothing would be written."];
  return [
    ...disclosed.map((write) => writeReportLine(write.kind, write.path, write.detail)),
    ...changes.flatMap(fileLines),
  ];
}
