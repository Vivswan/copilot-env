// The CLI mirror lint over src/commands: the help groups and the command folders are one tree.
// The collector reads the admitted form alone and refuses, with one message, every other reach
// of registration.ts or use of the binding. The real tree must pass, and each verdict the lint
// can give is seen once through the same collector and the same function.

import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { VisitorObject } from "oxc-parser";
import { HELP_GROUPS } from "../../../src/commands/registration.ts";
import { PROJECT_ROOT } from "../../../src/lib/self/root.ts";
import { expect, removeDir, tempDir, test } from "../../helpers/testing.ts";
import {
  moduleSpecifiers,
  type ParsedModule,
  parseModule,
  resolveRelative,
  visit,
} from "../syntax.ts";
import { CODE_EXTENSIONS, repositoryFiles } from "../tree.ts";
import {
  COMMANDS_ROOT,
  type CommandTree,
  HELP_GROUPS_NAME,
  lintCliMirror,
  type Registration,
  type UnreadReach,
} from "./cli_mirror.ts";

/** A node's extent in the source. */
type Span = { start: number; end: number };

/** The collector's state over one file: the binding's local names, what was selected, spelled, or stands erased. */
interface Collection {
  readonly parsed: ParsedModule;
  readonly file: string;
  readonly registration: string;
  readonly aliases: Set<string>;
  readonly erased: Span[];
  readonly memberNames: Span[];
  readonly selections: { start: number; group: string }[];
  readonly spelled: Map<number, number>;
  readonly read: Set<number>;
  readonly unread: UnreadReach[];
}

function lineOf(parsed: ParsedModule, start: number): number {
  return parsed.source.slice(0, start).split("\n").length;
}

function refuse(c: Collection, start: number): void {
  c.unread.push({ file: c.file, line: lineOf(c.parsed, start) });
}

function reachesRegistration(c: Collection, specifier: string): boolean {
  return resolveRelative(c.parsed.path, specifier) === c.registration;
}

/** One static import of registration.ts: a named entry binds (HELP_GROUPS by its local name), anything else is refused. */
function bindImport(
  c: Collection,
  statement: ParsedModule["module"]["staticImports"][number],
): void {
  for (const entry of statement.entries) {
    if (entry.isType) continue;
    if (entry.importName.kind !== "Name") refuse(c, statement.start);
    else if (entry.importName.name === HELP_GROUPS_NAME) c.aliases.add(entry.localName.value);
  }
}

/** The admitted static named imports of registration.ts bind HELP_GROUPS's local names; any other import or value re-export of it is refused. */
function bindImports(c: Collection): void {
  for (const statement of c.parsed.module.staticImports) {
    if (reachesRegistration(c, statement.moduleRequest.value)) bindImport(c, statement);
  }
  for (const statement of c.parsed.module.staticExports) {
    for (const entry of statement.entries) {
      if (entry.moduleRequest === null || entry.isType) continue;
      if (reachesRegistration(c, entry.moduleRequest.value)) refuse(c, statement.start);
    }
  }
}

/** Where no value is read: property keys (a shorthand `{ HELP_GROUPS }` is a value too), `declare` forms, type positions, type-only exports. */
function erasedHandlers(c: Collection): VisitorObject {
  const erase = (node: Span | null | undefined): void => {
    if (node) c.erased.push({ start: node.start, end: node.end });
  };
  return {
    Property(node) {
      if (!node.computed && !node.shorthand) erase(node.key);
    },
    PropertyDefinition(node) {
      if (node.declare) erase(node);
      else if (!node.computed) erase(node.key);
    },
    MethodDefinition(node) {
      if (!node.computed) erase(node.key);
    },
    ClassDeclaration(node) {
      if (node.declare) erase(node);
    },
    VariableDeclaration(node) {
      if (node.declare) erase(node);
    },
    TSModuleDeclaration(node) {
      if (node.declare) erase(node);
    },
    ExportNamedDeclaration(node) {
      if (node.exportKind === "type") erase(node);
    },
    ExportSpecifier(node) {
      if (node.exportKind === "type") erase(node);
    },
    TSDeclareFunction: erase,
    TSTypeAnnotation: erase,
    TSTypeQuery: erase,
    TSTypeAliasDeclaration: erase,
    TSInterfaceDeclaration: erase,
    TSTypeParameterInstantiation: erase,
    TSTypeParameterDeclaration: erase,
    TSAsExpression(node) {
      erase(node.typeAnnotation);
    },
    TSSatisfiesExpression(node) {
      erase(node.typeAnnotation);
    },
  };
}

/** Every value reach: a `<binding>.<identifier>` selection, a spelling of the binding, a dynamic or CommonJS acquisition. */
function reachHandlers(c: Collection): VisitorObject {
  return {
    MemberExpression(node) {
      if (node.computed || !("property" in node) || node.property.type !== "Identifier") return;
      c.memberNames.push({ start: node.property.start, end: node.property.end });
      if (node.object.type !== "Identifier" || !c.aliases.has(node.object.name)) return;
      c.read.add(node.object.start);
      c.selections.push({ start: node.start, group: node.property.name });
    },
    Identifier(node) {
      if (c.aliases.has(node.name)) c.spelled.set(node.start, node.start);
    },
    // An `import()` is admitted only as a plain literal of another module; a `require()` of any
    // kind and a value `import x = require()` are forms the lint does not read.
    ImportExpression(node) {
      const { source } = node;
      const literal = source.type === "Literal" && typeof source.value === "string";
      if (!literal || reachesRegistration(c, source.value)) refuse(c, node.start);
    },
    CallExpression(node) {
      if (node.callee.type === "Identifier" && node.callee.name === "require")
        refuse(c, node.start);
    },
    TSImportEqualsDeclaration(node) {
      if (node.importKind !== "type") refuse(c, node.start);
    },
  };
}

/** After the visit, with every erased span known: the registrations, and the spellings that are no selection. */
function judge(c: Collection): Registration[] {
  const within = (spans: readonly Span[], start: number): boolean =>
    spans.some(({ start: from, end: to }) => start >= from && start < to);
  const erased = (start: number): boolean =>
    within([...c.erased, ...c.parsed.module.staticImports], start);
  const registrations: Registration[] = [];
  for (const { start, group } of c.selections) {
    if (!erased(start)) registrations.push({ file: c.file, group });
  }
  for (const start of [...c.spelled.keys()].sort((a, b) => a - b)) {
    if (c.read.has(start) || within(c.memberNames, start) || erased(start)) continue;
    refuse(c, start);
  }
  return registrations;
}

/**
 * The command tree under `givenRoot` as the lint reads it: every file under src/commands, the
 * registrations each code file makes in the admitted form, every reach the lint does not read,
 * and the imports between the files. The root is resolved first: the resolver answers with real
 * paths, and a macOS temp dir is a symlink under /private.
 */
function commandTree(givenRoot: string, groups: readonly string[]): CommandTree {
  const root = realpathSync(givenRoot);
  const repoPath = (file: string): string => relative(root, file).replaceAll("\\", "/");
  const files = repositoryFiles(root).filter((file) => file.startsWith(COMMANDS_ROOT));
  const registration = join(root, COMMANDS_ROOT, "registration.ts");
  const registrations: Registration[] = [];
  const unread: UnreadReach[] = [];
  const imports = new Map<string, string[]>();
  for (const file of files.filter((file) => CODE_EXTENSIONS.some((ext) => file.endsWith(ext)))) {
    const parsed = parseModule(join(root, file));
    const c: Collection = {
      parsed,
      file,
      registration,
      aliases: new Set(),
      erased: [],
      memberNames: [],
      selections: [],
      spelled: new Map(),
      read: new Set(),
      unread,
    };
    bindImports(c);
    visit(parsed.program, { ...erasedHandlers(c), ...reachHandlers(c) });
    registrations.push(...judge(c));
    const targets = moduleSpecifiers(parsed)
      .map((specifier) => resolveRelative(parsed.path, specifier))
      .filter((target): target is string => target !== null)
      .map(repoPath)
      .filter((target) => target.startsWith(COMMANDS_ROOT));
    imports.set(file, [...new Set(targets)].sort());
  }
  return { groups, files, registrations, imports, unread };
}

test("the real tree: every help group is a folder of src/commands and the reverse, every registration sits in its group's folder, nothing is reached unread", () => {
  const tree = commandTree(PROJECT_ROOT, Object.keys(HELP_GROUPS));
  // The scan must find registrations, or an empty list would pass a tree that registers nothing.
  expect(tree.registrations.length).toBeGreaterThan(20);
  expect(tree.registrations).toContainEqual({ file: "src/commands/look/cost.ts", group: "look" });
  expect(lintCliMirror(tree)).toEqual([]);
});

/** A scratch command tree under `root`, with the admitted registration.ts and one well-placed command per group. */
function plant(root: string, files: Record<string, string>): void {
  const all = {
    ".gitignore": "",
    "src/commands/registration.ts":
      'export const HELP_GROUPS = { wire: "Wire:", look: "Look:" } as const;\n' +
      "export type HelpGroup = (typeof HELP_GROUPS)[keyof typeof HELP_GROUPS];\n",
    "src/commands/wire/add.ts":
      'import { HELP_GROUPS } from "../registration.ts";\nexport const group = HELP_GROUPS.wire;\n',
    "src/commands/look/base.ts":
      'import { HELP_GROUPS } from "../registration.ts";\nexport const group = HELP_GROUPS.look;\n',
    ...files,
  };
  for (const [file, source] of Object.entries(all)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), source);
  }
}

/** `plant` under a scratch root, the verdict read through a symlink to it (a macOS temp dir is one), removed after. */
function verdictOf(
  files: Record<string, string>,
  groups: readonly string[] = ["wire", "look"],
): { tree: CommandTree; problems: string[] } {
  const root = tempDir("copilot-cli-mirror-");
  try {
    plant(root, files);
    const link = join(tempDir("copilot-cli-mirror-link-"), "link");
    symlinkSync(root, link, "junction");
    const tree = commandTree(link, groups);
    return { tree, problems: lintCliMirror(tree) };
  } finally {
    removeDir(root);
  }
}

/** The one refusal, at `file:line`. */
function unread(file: string, line: number): string {
  return `src/commands/${file}:${line}: registration.ts is reached in a form the lint does not read; the one admitted form is \`import { HELP_GROUPS } from "<relative>/registration.ts"\` used as \`HELP_GROUPS.<group>\``;
}

// What would drift silently: a command file moved into another group's folder keeps printing
// under its old group.
test("a command registering under another folder's group is named, through a symlinked root", () => {
  const { problems } = verdictOf({
    "src/commands/look/cost.ts":
      'import { HELP_GROUPS as G } from "../registration.ts";\nexport const group = G.wire;\n',
  });
  expect(problems).toEqual([
    "src/commands/look/cost.ts registers under wire from src/commands/look/: move the file or change the group",
  ]);
});

// What would drift silently: a group folder emptied by a move keeps its name in HELP_GROUPS, and
// a new folder registers under a group the help never prints.
test("a folder with no printed group and a printed group with no folder are each named", () => {
  const { problems } = verdictOf(
    {
      "src/commands/extra/thing.ts":
        'import { HELP_GROUPS } from "../registration.ts";\nexport const group = HELP_GROUPS.look;\n',
    },
    ["wire", "look", "spare"],
  );
  expect(problems).toEqual([
    "help group spare has no folder src/commands/spare/",
    "help group spare registers nothing: no file names HELP_GROUPS.spare",
    "src/commands/extra/ is no help group: add it to HELP_GROUPS or move its files",
    "src/commands/extra/thing.ts registers under look from src/commands/extra/: move the file or change the group",
  ]);
});

// What would drift silently: a registration behind a form the collector does not read would
// print under a group the lint never saw. The bridge is a .cjs with ESM syntax, so the collector
// is seen reading every extension bun loads, as a module whatever the extension says.
test("a reach of registration.ts outside the admitted form is refused with the one message", () => {
  const { problems } = verdictOf({
    "src/commands/look/cost.ts":
      'import { HELP_GROUPS } from "../registration.ts";\nimport "./bridge.cjs";\nexport const group = HELP_GROUPS.look;\n',
    "src/commands/look/bridge.cjs":
      'import * as R from "../registration.ts";\nexport const group = R.HELP_GROUPS.look;\n',
  });
  expect(problems).toEqual([unread("look/bridge.cjs", 1)]);
});

// What would drift silently: a type-only use of the binding read as a registration would name a
// group the command never prints under.
test("a type-only import and a type position of the binding register nothing", () => {
  const { tree, problems } = verdictOf({
    "src/commands/look/types.ts":
      'import type { HELP_GROUPS as T } from "../registration.ts";\n' +
      'import { HELP_GROUPS } from "../registration.ts";\n' +
      "export type Wire = typeof T.wire | typeof HELP_GROUPS.wire;\n" +
      "export const group = HELP_GROUPS.look;\n",
  });
  expect(tree.registrations).toContainEqual({ file: "src/commands/look/types.ts", group: "look" });
  expect(tree.registrations).not.toContainEqual({
    file: "src/commands/look/types.ts",
    group: "wire",
  });
  expect(problems).toEqual([]);
});
