// The files a lint-shaped test scans: every `.ts` under a directory, or every file of the
// checkout, repo-relative. The checkout walk skips what .gitignore names outright (an exact
// entry, no wildcard: the object store, dependencies, build output, agent worktrees, release
// staging) and nothing else, so a scratch file left elsewhere is read as if tracked and a stale
// path in it fails before the commit that would add it.
import { readdirSync, readFileSync } from "node:fs";
import { join, posix, relative } from "node:path";

/** Never a tracked file, and never named in .gitignore. */
const OBJECT_STORE = ".git";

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

/** The exact entries of .gitignore (no wildcard, no negation), a trailing slash dropped. */
function ignoredExactly(root: string): string[] {
  return readFileSync(join(root, ".gitignore"), "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#") && !/[*?[!]/.test(line))
    .map((entry) => entry.replace(/\/$/, ""));
}

/** Whether git ignores `path` by an exact entry: a bare name matches any segment, a slashed one is anchored at the root. */
function ignored(path: string, entries: readonly string[]): boolean {
  return entries.some((entry) =>
    entry.includes("/")
      ? path === entry.replace(/^\//, "") || path.startsWith(`${entry.replace(/^\//, "")}/`)
      : path.split("/").includes(entry),
  );
}

/** Every file of the checkout at `root`, repo-relative posix, sorted; what .gitignore names exactly left out. */
export function repositoryFiles(root: string): string[] {
  const entries = ignoredExactly(root);
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = relative(root, join(dir, entry.name)).replaceAll("\\", "/");
      if (path === OBJECT_STORE || ignored(path, entries)) continue;
      if (entry.isDirectory()) walk(join(dir, entry.name));
      else files.push(path);
    }
  };
  walk(root);
  return files.sort();
}
