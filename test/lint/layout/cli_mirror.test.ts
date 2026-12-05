// The CLI mirror lint over src/commands: the help groups and the command folders are one tree.
// The real tree must pass, and the lint is seen refusing a planted mismatch of each kind
// through the same function.

import { join, relative } from "node:path";
import { HELP_GROUPS } from "../../../src/commands/registration.ts";
import { PROJECT_ROOT } from "../../../src/lib/self/root.ts";
import { expect, test } from "../../helpers/testing.ts";
import { moduleSpecifiers, parseModule, resolveRelative, visit } from "../syntax.ts";
import { repositoryFiles } from "../tree.ts";
import {
  COMMANDS_ROOT,
  type CommandTree,
  HELP_GROUPS_NAME,
  lintCliMirror,
  type Registration,
} from "./cli_mirror.ts";

/** The command tree as the lint reads it: every file under src/commands, each HELP_GROUPS member reference, and the imports between the files. */
function commandTree(): CommandTree {
  const repoPath = (file: string): string => relative(PROJECT_ROOT, file).replaceAll("\\", "/");
  const files = repositoryFiles(PROJECT_ROOT).filter((file) => file.startsWith(COMMANDS_ROOT));
  const registrations: Registration[] = [];
  const imports = new Map<string, string[]>();
  for (const file of files.filter((file) => file.endsWith(".ts"))) {
    const absolute = join(PROJECT_ROOT, file);
    const parsed = parseModule(absolute);
    // Every reference, in any position (`.helpGroup(HELP_GROUPS.look)`, `verb(HELP_GROUPS.run, ...)`,
    // a cast, a local): the constant exists for registering, so a reference anywhere is one.
    visit(parsed.program, {
      MemberExpression(node) {
        if (!("property" in node)) return;
        if (node.object.type !== "Identifier" || node.object.name !== HELP_GROUPS_NAME) return;
        if (!node.computed) registrations.push({ file, group: node.property.name });
        else if (node.property.type === "Literal" && typeof node.property.value === "string") {
          registrations.push({ file, group: node.property.value });
        }
      },
    });
    const targets = moduleSpecifiers(parsed)
      .map((specifier) => resolveRelative(absolute, specifier))
      .filter((target): target is string => target !== null)
      .map(repoPath)
      .filter((target) => target.startsWith(COMMANDS_ROOT));
    imports.set(file, [...new Set(targets)].sort());
  }
  return { groups: Object.keys(HELP_GROUPS), files, registrations, imports };
}

test("every help group is a folder of src/commands, every folder a group, and each file registers under its own folder's group", () => {
  const tree = commandTree();
  // The scan must find registrations, or an empty list would pass a tree that registers nothing.
  expect(tree.registrations.length).toBeGreaterThan(20);
  expect(tree.registrations).toContainEqual({ file: "src/commands/look/cost.ts", group: "look" });
  expect(tree.imports.get("src/commands/settings/config.ts")).toContain(
    "src/commands/settings/config_table.ts",
  );
  expect(lintCliMirror(tree)).toEqual([]);
});

// What would drift silently: a command file moved into another group's folder keeps printing
// under its old group, and a group folder emptied by a move keeps its name in HELP_GROUPS.
test("a group with no folder, a folder with no group, a file registering under another folder's group, and a stray are each named", () => {
  const planted: CommandTree = {
    groups: ["wire", "look", "spare"],
    files: [
      "src/commands/registration.ts",
      "src/commands/days.ts",
      "src/commands/wire/add.ts",
      "src/commands/look/cost.ts",
      "src/commands/look/table.ts",
      "src/commands/look/orphan.ts",
      "src/commands/extra/thing.ts",
    ],
    registrations: [
      { file: "src/commands/wire/add.ts", group: "wire" },
      { file: "src/commands/look/cost.ts", group: "wire" },
      { file: "src/commands/days.ts", group: "look" },
    ],
    imports: new Map([
      ["src/commands/look/cost.ts", ["src/commands/look/table.ts"]],
      ["src/commands/look/orphan.ts", ["src/commands/look/orphan.ts"]],
    ]),
  };
  expect(lintCliMirror(planted)).toEqual([
    "help group spare has no folder src/commands/spare/",
    "help group spare registers nothing: no file names HELP_GROUPS.spare",
    "src/commands/extra/ is no help group: add it to HELP_GROUPS or move its files",
    "src/commands/look/cost.ts registers under wire from src/commands/look/: move the file or change the group",
    "src/commands/days.ts registers under look; a file at the root of src/commands/ is shared and registers nothing",
    "src/commands/extra/thing.ts registers nothing and no file in src/commands/extra/ imports it: a stray",
    "src/commands/look/orphan.ts registers nothing and no file in src/commands/look/ imports it: a stray",
  ]);
  // Control: the same tree with each fault repaired passes.
  const repaired: CommandTree = {
    groups: ["wire", "look"],
    files: planted.files.filter((file) => !file.includes("/extra/") && !file.endsWith("orphan.ts")),
    registrations: [
      { file: "src/commands/wire/add.ts", group: "wire" },
      { file: "src/commands/look/cost.ts", group: "look" },
    ],
    imports: planted.imports,
  };
  expect(lintCliMirror(repaired)).toEqual([]);
});
