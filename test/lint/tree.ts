// The files a lint-shaped test scans: every `.ts` under a directory, or every file of the
// checkout, repo-relative. The checkout scan skips what .gitignore names outright (an exact
// entry, no wildcard: the object store, dependencies, build output, agent worktrees, release
// staging) and nothing else, so a scratch file left elsewhere is read as if tracked and a stale
// path in it fails before the commit that would add it. An ignored root entry is pruned before it
// is entered: the root is listed once and only its kept entries are scanned; an ignored entry
// nested deeper is filtered out of its scan afterwards.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";

/** Never a tracked file, and never named in .gitignore. */
const OBJECT_STORE = ".git";

/** Every file at any depth; symlinks followed, so the documents linked at the root (CLAUDE.md) count as files. */
const EVERY_FILE = new Bun.Glob("**/*");

/** Every extension bun loads as code; a file under one is read as syntax, anything else as text or data. */
export const CODE_EXTENSIONS = [".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"];

export function tsFilesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((entry) => entry.endsWith(".ts"))
    .map((entry) => join(dir, entry))
    .sort();
}

/** The folders holding `files`, each with a trailing slash, every ancestor included. */
export function foldersOf(files: readonly string[]): Set<string> {
  const folders = new Set<string>();
  for (const file of files) {
    for (let dir = posix.dirname(file); dir !== "."; dir = posix.dirname(dir)) {
      folders.add(`${dir}/`);
    }
  }
  return folders;
}

/** One exact .gitignore entry: `name/` prunes directories alone, a bare `name` drops files and directories alike, a slash elsewhere anchors it at the root. */
interface IgnoreEntry {
  readonly name: string;
  readonly directoriesOnly: boolean;
  readonly anchored: boolean;
}

/** The exact entries of .gitignore (no wildcard, no negation), the trailing slash read as "directories only". */
function ignoredExactly(root: string): IgnoreEntry[] {
  return readFileSync(join(root, ".gitignore"), "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#") && !/[*?[!]/.test(line))
    .map((entry) => ({
      name: entry.replace(/\/$/, "").replace(/^\//, ""),
      directoriesOnly: entry.endsWith("/"),
      anchored: entry.replace(/\/$/, "").includes("/"),
    }));
}

/** Whether one entry names `path` (a directory when `directory`): a bare name matches any segment, an anchored one the root path alone. */
function ignoredBy(path: string, directory: boolean, entry: IgnoreEntry): boolean {
  if (entry.directoriesOnly && !directory) return false;
  if (entry.anchored) return path === entry.name || path.startsWith(`${entry.name}/`);
  return path.split("/").includes(entry.name);
}

/** Whether git ignores `path` by an exact entry; for a file, a directories-only entry still prunes the directories above it. */
function ignored(path: string, directory: boolean, entries: readonly IgnoreEntry[]): boolean {
  if (entries.some((entry) => ignoredBy(path, directory, entry))) return true;
  const parents = path.split("/").slice(0, -1);
  return parents.some((_, depth) =>
    entries.some((entry) => ignoredBy(parents.slice(0, depth + 1).join("/"), true, entry)),
  );
}

/** The files under one kept root entry, repo-relative, nested ignored entries filtered after the scan; a file entry (a symlink to one included) is itself. */
function filesUnderEntry(root: string, entry: string, entries: readonly IgnoreEntry[]): string[] {
  if (!statSync(join(root, entry)).isDirectory()) return [entry];
  const scan = EVERY_FILE.scanSync({
    cwd: join(root, entry),
    dot: true,
    onlyFiles: true,
    followSymlinks: true,
  });
  return [...scan]
    .map((path) => `${entry}/${path.replaceAll("\\", "/")}`)
    .filter((path) => !ignored(path, false, entries));
}

/** What a root entry is, following a symlink: a dangling one points at nothing and is no file to read. */
function kindOf(root: string, entry: string): "directory" | "file" | "dangling" {
  const target = statSync(join(root, entry), { throwIfNoEntry: false });
  if (target === undefined) return "dangling";
  return target.isDirectory() ? "directory" : "file";
}

/** Whether a root entry is kept: a bare ignore drops it before its kind is read, a `name/` ignore needs the kind, a dangling link reads as nothing. */
function kept(root: string, entry: string, entries: readonly IgnoreEntry[]): boolean {
  if (entry === OBJECT_STORE || ignored(entry, false, entries)) return false;
  const kind = kindOf(root, entry);
  if (kind === "dangling") return false;
  return !ignored(entry, kind === "directory", entries);
}

/** Every file of the checkout at `root`, repo-relative posix, sorted; the object store and what .gitignore names exactly left out, an ignored root entry unentered. */
export function repositoryFiles(root: string): string[] {
  const entries = ignoredExactly(root);
  return readdirSync(root)
    .filter((entry) => kept(root, entry, entries))
    .flatMap((entry) => filesUnderEntry(root, entry, entries))
    .sort();
}
