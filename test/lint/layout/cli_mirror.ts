// This lint catches a command registered under a help group whose folder it does not sit in,
// through the admitted static form `import { HELP_GROUPS } ... HELP_GROUPS.<group>`; deliberate
// hiding of a registration behind a dynamic loader is out of scope. The one admitted way for a
// file under src/commands to reach registration.ts is a static named import of it (a type-only
// import reaches no value), and the one admitted use of the HELP_GROUPS binding is
// `<binding>.<identifier group>` in a value position; any other reach of registration.ts, or
// any other value use of the binding, is refused with one message, since the lint does not
// read it.
//
// The help tree and the command tree are one tree: every group `agent --help` prints is a folder
// of src/commands, every folder there is a printed group, and a command registers under the
// group of the folder its file sits in. A registration is any `<binding>.<group>` selection
// (`.helpGroup(HELP_GROUPS.look)`, `verb(HELP_GROUPS.run, ...)`, a local holding one), read from
// syntax: the constant exists for registering, so the lint needs no running program and names
// the file that registers. A file at the root of src/commands is shared by every group and
// registers nothing; a file in a group folder that registers nothing is a helper of a sibling,
// so a sibling imports it, or it is a stray.
import { posix } from "node:path";

/** Where the command files live; a group is a folder directly under it. */
export const COMMANDS_ROOT = "src/commands/";

/** The one constant every registration names a group through. */
export const HELP_GROUPS_NAME = "HELP_GROUPS";

/** One `HELP_GROUPS.<group>` reference, in any position, where it stands. */
export interface Registration {
  /** The file that registers, repo-relative posix. */
  readonly file: string;

  /** The key named on HELP_GROUPS. */
  readonly group: string;
}

/** One reach of registration.ts, or one use of the binding, in a form the lint does not read. */
export interface UnreadReach {
  /** The file, repo-relative posix. */
  readonly file: string;

  /** The 1-based line. */
  readonly line: number;
}

export interface CommandTree {
  /** The keys of HELP_GROUPS, in print order. */
  readonly groups: readonly string[];

  /** Every file under src/commands, code or not, repo-relative posix. */
  readonly files: readonly string[];

  /** Every HELP_GROUPS reference under src/commands. */
  readonly registrations: readonly Registration[];

  /** A file under src/commands -> the files under src/commands it imports. */
  readonly imports: ReadonlyMap<string, readonly string[]>;

  /** Every reach of registration.ts, or use of the binding, in a form the lint does not read. */
  readonly unread: readonly UnreadReach[];
}

/** The group folder `file` sits in, or null for a file at the root of src/commands. */
function groupFolderOf(file: string): string | null {
  const inside = posix.dirname(file).slice(COMMANDS_ROOT.length);
  return inside === "" ? null : (inside.split("/")[0] ?? null);
}

/** The groups and the folders as two sets: each must be in the other, and each group must register. */
function groupProblems(tree: CommandTree, folders: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  for (const group of tree.groups) {
    if (!folders.has(group)) {
      problems.push(`help group ${group} has no folder ${COMMANDS_ROOT}${group}/`);
    }
    if (!tree.registrations.some((registration) => registration.group === group)) {
      problems.push(
        `help group ${group} registers nothing: no file names ${HELP_GROUPS_NAME}.${group}`,
      );
    }
  }
  for (const folder of [...folders].sort()) {
    if (!tree.groups.includes(folder)) {
      problems.push(
        `${COMMANDS_ROOT}${folder}/ is no help group: add it to ${HELP_GROUPS_NAME} or move its files`,
      );
    }
  }
  return problems;
}

/** Each registration names the group of the folder its file sits in; a root file names none. */
function registrationProblems(tree: CommandTree): string[] {
  const problems: string[] = [];
  for (const { file, group } of tree.registrations) {
    const folder = groupFolderOf(file);
    if (folder === null) {
      problems.push(
        `${file} registers under ${group}; a file at the root of ${COMMANDS_ROOT} is shared and registers nothing`,
      );
    } else if (folder !== group) {
      problems.push(
        `${file} registers under ${group} from ${COMMANDS_ROOT}${folder}/: move the file or change the group`,
      );
    }
  }
  return problems;
}

/** A file in a group folder that registers nothing is a helper a sibling imports, or a stray. */
function strayProblems(tree: CommandTree): string[] {
  const registering = new Set(tree.registrations.map((registration) => registration.file));
  const problems: string[] = [];
  for (const file of [...tree.files].sort()) {
    const folder = groupFolderOf(file);
    if (folder === null || registering.has(file)) continue;
    const importedBySibling = [...tree.imports].some(
      ([importer, targets]) =>
        importer !== file && groupFolderOf(importer) === folder && targets.includes(file),
    );
    if (!importedBySibling) {
      problems.push(
        `${file} registers nothing and no file in ${COMMANDS_ROOT}${folder}/ imports it: a stray`,
      );
    }
  }
  return problems;
}

/** The one refusal: a form the lint does not read could register anywhere, so it is named where it stands. */
function unreadProblems(tree: CommandTree): string[] {
  return tree.unread.map(
    ({ file, line }) =>
      `${file}:${line}: registration.ts is reached in a form the lint does not read; the one admitted form is \`import { HELP_GROUPS } from "<relative>/registration.ts"\` used as \`HELP_GROUPS.<group>\``,
  );
}

/**
 * The lint verdict over `tree`: empty when the groups and the folders are the same set, every
 * group registers something, every registration sits in its group's folder, every file in a
 * group folder registers or is imported by a sibling, and registration.ts is reached and used
 * in the admitted form alone.
 */
export function lintCliMirror(tree: CommandTree): string[] {
  const folders = new Set(
    tree.files.map(groupFolderOf).filter((folder): folder is string => folder !== null),
  );
  return [
    ...groupProblems(tree, folders),
    ...registrationProblems(tree),
    ...strayProblems(tree),
    ...unreadProblems(tree),
  ];
}
