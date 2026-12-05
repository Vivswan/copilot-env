// Every test file names its subject, so a test outlives a rename of what it tests only as a
// lint failure, never as a file whose name points at nothing. The subject of
// `test/<p>/<name>[.e2e].test.ts` is read from the tree, not from a list:
//   src/<p>/<stem>.ts or src/<p>/<stem>/   -> the mirror of its folder (the default)
//   src/<p>.ts                             -> a split file: every test in test/<p>/ tests it
//   src/<p>/ when <stem> is <p>'s own name -> a package test, named for the package
//   test/<p>/<stem>.ts, not itself a test  -> a helper's own test sits beside the helper
//   <p>/<stem>.ts or <p>/<stem>/           -> under scripts/: that tree sits at the root
//   the folder itself                      -> under docs/ and lint/: a page test or a lint reads the whole tree
//   .github/scripts|workflows/<stem>.*     -> under github/, `_` read as `-`
//   a root entry named <stem>              -> under repo/, `_` read as `-`, case and a leading dot ignored
// <stem> is every leading `_`-joined prefix of the name, with or without the prefix the folder
// already gives, so `start_port.e2e` mirrors start.ts and `usage_index` mirrors index.ts under
// test/usage/. The helpers folder holds only what two or more top-level test folders reach, so
// a helper with one user sits beside that user, and a data file sits in a fixtures/ folder under
// a folder that holds a test or a helper.
import { posix } from "node:path";
import { foldersOf } from "../tree.ts";

/** The one shape of a test file's name: lowercase words joined by `_`, `.e2e` before the suffix. */
const TEST_NAME = /^([a-z0-9]+(?:_[a-z0-9]+)*)(\.e2e)?\.test\.ts$/;

/** Files under test/ that are code, so anything else there is data and sits in fixtures/. */
const CODE_EXTENSIONS = [".ts", ".mjs"];

/** The folder whose files every test may import, hence the only one held to the sharing rule. */
const HELPERS = "test/helpers/";

/** What a loader outside test/ (bunfig.toml's preload list) stands for: every folder at once. */
const SUITE = "the suite";

/** Where a test's subject may sit, by the first segment of its folder under test/. */
interface SubjectHome {
  /** The folders to look in; a subject is `<folder><stem>.ts`, `<folder><stem>/`, or a match of `names`. */
  readonly folders: readonly string[];

  /** A looser match for trees whose names are not `_`-joined: the stem, `_` read as `-`, against a basename. */
  readonly names: "exact" | "kebab";
}

export interface MirrorTree {
  /** Every tracked file of the repository, repo-relative posix. */
  readonly files: readonly string[];

  /** A file -> the files under test/ it reaches; a key outside test/ (bunfig.toml) stands for the whole suite. */
  readonly reaches: ReadonlyMap<string, readonly string[]>;
}

/** `a_b_c` -> [`a_b_c`, `a_b`, `a`]: the subject is the longest that names a file, the rest a qualifier. */
function leadingPrefixes(name: string): string[] {
  const segments = name.split("_");
  return segments.map((_, i) => segments.slice(0, segments.length - i).join("_"));
}

/** The stems a test name may name a subject by: its prefixes, with and without the folder's own prefix. */
function stems(name: string, folder: string): string[] {
  const own = `${posix.basename(folder)}_`;
  const bare = name.startsWith(own) ? leadingPrefixes(name.slice(own.length)) : [];
  return [...new Set([...leadingPrefixes(name), ...bare])];
}

/** `_` read as `-`, case and a leading dot dropped, the extension off: how a stem meets a basename. */
function kebab(name: string): string {
  const stripped = name.startsWith(".") ? name.slice(1) : name;
  return stripped
    .replace(/\.[^.]+$/, "")
    .replaceAll("_", "-")
    .toLowerCase();
}

/** The entries (files and folders) directly in `folder`, by basename; the folder is no entry of itself. */
function entriesIn(
  folder: string,
  files: ReadonlySet<string>,
  folders: ReadonlySet<string>,
): string[] {
  const direct = (path: string): boolean =>
    path !== folder && path.startsWith(folder) && !path.slice(folder.length, -1).includes("/");
  return [...files, ...folders].filter(direct).map((path) => posix.basename(path));
}

/** Where `test/<p>/` looks for its subjects, by the rule the header lists. */
function subjectHome(p: string): SubjectHome {
  const [head] = p.split("/");
  if (head === "scripts") return { folders: [`${p}/`], names: "exact" };
  if (head === "github") {
    return { folders: [".github/scripts/", ".github/workflows/"], names: "kebab" };
  }
  if (head === "repo") return { folders: [""], names: "kebab" };
  return { folders: [`src/${p}/`], names: "exact" };
}

/** The entries of `folder` a stem names under the `kebab` rule: `_` read as `-`, case and extension aside. */
function kebabMatches(
  folder: string,
  stem: string,
  files: ReadonlySet<string>,
  folders: ReadonlySet<string>,
): string[] {
  return entriesIn(folder, files, folders)
    .filter((entry) => kebab(entry) === kebab(stem))
    .map((entry) => `${folder}${entry}`);
}

/** What one stem names in one home folder: a file, a folder, or the kebab matches. */
function stemSubjects(
  folder: string,
  stem: string,
  home: SubjectHome,
  files: ReadonlySet<string>,
  folders: ReadonlySet<string>,
): string[] {
  if (home.names === "kebab") return kebabMatches(folder, stem, files, folders);
  const out: string[] = [];
  if (files.has(`${folder}${stem}.ts`)) out.push(`${folder}${stem}.ts`);
  if (folders.has(`${folder}${stem}/`)) out.push(`${folder}${stem}/`);
  return out;
}

/** The subjects `name` under `test/<p>/` may name, in the order the header lists them. */
function candidates(
  p: string,
  name: string,
  files: ReadonlySet<string>,
  folders: ReadonlySet<string>,
): string[] {
  const home = subjectHome(p);
  const out: string[] = [];
  for (const stem of stems(name, p)) {
    for (const folder of home.folders)
      out.push(...stemSubjects(folder, stem, home, files, folders));
    if (files.has(`test/${p}/${stem}.ts`)) out.push(`test/${p}/${stem}.ts`);
  }
  if (files.has(`src/${p}.ts`)) out.push(`src/${p}.ts`);
  if (stems(name, p).includes(posix.basename(p)) && folders.has(`src/${p}/`)) out.push(`src/${p}/`);
  return out;
}

/** The folders whose tests reach `target`, through other helpers too; a loader outside test/ is the suite. */
function reachingFolders(
  target: string,
  reaches: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const folders = new Set<string>();
  const seen = new Set<string>([target]);
  const queue = [target];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const [source, targets] of reaches) {
      if (!targets.includes(next) || seen.has(source)) continue;
      seen.add(source);
      if (!source.startsWith("test/")) {
        folders.add(SUITE);
        continue;
      }
      if (TEST_NAME.test(posix.basename(source)))
        folders.add(source.split("/").slice(0, 2).join("/"));
      queue.push(source);
    }
  }
  return folders;
}

/** Rule 1, over one test file: its name has the one shape, and one of its candidates exists. */
function lintTestFile(
  file: string,
  files: ReadonlySet<string>,
  folders: ReadonlySet<string>,
): string | null {
  const p = posix.dirname(file).slice("test/".length);
  const match = TEST_NAME.exec(posix.basename(file));
  if (match === null) {
    return `${file}: a test is named <words_joined_by_underscores>[.e2e].test.ts`;
  }
  const [, name] = match;
  if (name === undefined) throw new Error(`${file}: the name pattern matched without a name`);
  const [head] = p.split("/");
  if (head === "docs" || head === "lint") return null;
  if (candidates(p, name, files, folders).length > 0) return null;
  const home = subjectHome(p);
  const where = home.folders.map((folder) => (folder === "" ? "the root" : folder)).join(" or ");
  return `${file} mirrors nothing: no ${stems(name, p).join(", ")} under ${where}, no split file src/${p}.ts, no sibling`;
}

/** Rule 2, over the non-test files under test/: helpers/ holds the shared ones, data sits in fixtures/. */
function lintSupportFile(
  file: string,
  files: readonly string[],
  reaches: ReadonlyMap<string, readonly string[]>,
): string | null {
  if (!CODE_EXTENSIONS.some((ext) => file.endsWith(ext))) {
    const under = posix.dirname(file).split("/");
    const at = under.indexOf("fixtures");
    if (at < 0) return `${file} is data outside a fixtures/ folder`;
    const parent = `${under.slice(0, at).join("/")}/`;
    // Directly in the parent: a loader inside fixtures/ itself keeps no orphaned folder in use.
    const held = files.some(
      (other) =>
        posix.dirname(other) === parent.slice(0, -1) &&
        CODE_EXTENSIONS.some((ext) => other.endsWith(ext)),
    );
    return held
      ? null
      : `${file}: its fixtures/ folder sits under ${parent}, which holds no test or helper`;
  }
  if (!file.startsWith(HELPERS)) return null;
  const folders = reachingFolders(file, reaches);
  if (folders.size >= 2 || folders.has(SUITE)) return null;
  const [only] = folders;
  return only === undefined
    ? `${file} is reached by no test; delete it or import it`
    : `${file} is reached from ${only} alone; a helper one folder uses sits beside it`;
}

/**
 * The lint verdict over `tree`: empty when every test under test/ names a subject that exists,
 * every helper under test/helpers/ is reached from two or more top-level test folders, and
 * every data file sits in a fixtures/ folder under one that holds a test or a helper.
 */
export function lintMirror(tree: MirrorTree): string[] {
  const files = new Set(tree.files);
  const folders = foldersOf(tree.files);
  const problems: string[] = [];
  for (const file of [...tree.files].sort()) {
    if (!file.startsWith("test/")) continue;
    const problem = file.endsWith(".test.ts")
      ? lintTestFile(file, files, folders)
      : lintSupportFile(file, tree.files, tree.reaches);
    if (problem !== null) problems.push(problem);
  }
  return problems;
}
