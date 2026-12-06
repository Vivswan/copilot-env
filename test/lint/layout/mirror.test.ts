// The mirror lint over the checkout: every test under test/ names a subject that exists, the
// helpers folder holds only what two or more top-level test folders reach, and data sits in
// fixtures/ beside a test. The real tree must pass with no allow-list, and each arm of the rule
// is seen accepting its shape and refusing its planted violation through the same function.

import { readFileSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { parse } from "smol-toml";
import { PROJECT_ROOT } from "../../../src/lib/self/root.ts";
import { expect, test } from "../../helpers/testing.ts";
import {
  moduleSpecifiers,
  type ParsedModule,
  parseModule,
  resolveRelative,
  visit,
} from "../syntax.ts";
import { repositoryFiles } from "../tree.ts";
import { lintMirror, type MirrorTree } from "./mirror.ts";

/** Names bunfig.toml loads before every test file: the suite as a whole reaches them. */
const BUNFIG = "bunfig.toml";

/** Every string literal of `program`, template quasis included: the paths a spawner can name. */
function stringLiterals(program: ParsedModule["program"]): string[] {
  const out: string[] = [];
  visit(program, {
    Literal(node) {
      if (typeof node.value === "string") out.push(node.value);
    },
    TemplateLiteral(node) {
      for (const quasi of node.quasis) out.push(quasi.value.cooked ?? quasi.value.raw);
    },
  });
  return out;
}

/** Whether one of `literals` names `basename` as a path: bare, or after a slash. */
function namesByPath(literals: readonly string[], basename: string): boolean {
  return literals.some((text) => text === basename || text.endsWith(`/${basename}`));
}

/** A script a child runs or a preload handed to it: reached by the path a spawner names, never imported. */
function reachedByPath(file: string): boolean {
  return file.endsWith(".mjs") || file.endsWith("_preload.ts");
}

/** The files under test/ that `file` imports (every static specifier, resolved) or, a helper naming a script or a preload in a string literal, by path. */
function reachesOf(file: string, under: readonly string[]): string[] {
  const absolute = join(PROJECT_ROOT, file);
  const parsed = parseModule(absolute);
  const literals = stringLiterals(parsed.program);
  const targets = new Set<string>();
  for (const specifier of moduleSpecifiers(parsed)) {
    const target = resolveRelative(absolute, specifier);
    if (target === null) continue;
    const path = relative(PROJECT_ROOT, target).replaceAll("\\", "/");
    if (path.startsWith("test/")) targets.add(path);
  }
  // A test file reaches by import alone: its strings hold lint specimens, not spawns. A helper's
  // string literals are read from the syntax, so a comment naming a script is no reach.
  if (!file.endsWith(".test.ts")) {
    for (const other of under) {
      if (!reachedByPath(other) || other === file) continue;
      if (namesByPath(literals, posix.basename(other))) targets.add(other);
    }
  }
  return [...targets].sort();
}

/** What bunfig.toml loads before every test file, repo-relative. */
function preloads(): string[] {
  const bunfig = parse(readFileSync(join(PROJECT_ROOT, BUNFIG), "utf8")) as {
    test?: { preload?: string[] };
  };
  const entries = bunfig.test?.preload ?? [];
  if (entries.length === 0) throw new Error(`${BUNFIG} names no test preload`);
  return entries.map((entry) => entry.replace(/^\.\//, ""));
}

/**
 * A file under test/ -> the files under test/ it reaches, plus bunfig.toml's preloads under its
 * own key. A module is reached by import alone, and a test file reaches by import alone: a lint
 * specimen quoting an import or a script path is a string, not a reach.
 */
function reachesUnderTest(files: readonly string[]): Map<string, string[]> {
  const under = files.filter((file) => file.startsWith("test/"));
  const code = under.filter((file) => file.endsWith(".ts") || file.endsWith(".mjs"));
  const reaches = new Map(code.map((file) => [file, reachesOf(file, under)]));
  reaches.set(BUNFIG, preloads());
  return reaches;
}

let treeMemo: MirrorTree | undefined;
function tree(): MirrorTree {
  if (treeMemo === undefined) {
    const files = repositoryFiles(PROJECT_ROOT);
    treeMemo = { files, reaches: reachesUnderTest(files) };
  }
  return treeMemo;
}

test("every test under test/ names a subject that exists, and test/helpers holds only what the suite shares", () => {
  // Both derivations must find something, or an empty tree would pass vacuously.
  expect(tree().files.filter((file) => file.endsWith(".test.ts")).length).toBeGreaterThan(100);
  expect(tree().reaches.get("test/lint/layout/mirror.test.ts")).toContain(
    "test/lint/layout/mirror.ts",
  );
  expect(lintMirror(tree())).toEqual([]);
});

// What would drift silently: a test outliving a rename of its subject, a helper copied into
// test/helpers for one folder's tests, and a fixtures folder left behind by a moved test each
// read as fine to every reader who does not open the path.
test("a test with no subject, a helper one folder reaches, and a fixtures folder beside no code are each named", () => {
  const files = [
    ".github/scripts/cost-metrics.ts",
    "src/harness/codex/config.ts",
    "test/harness/codex/config.e2e.test.ts",
    // The home folder is no entry of itself: `.github/scripts/` must not stand for a `scripts` stem.
    "test/github/scripts.test.ts",
    "test/helpers/fake_codex.ts",
    "test/codex/fixtures/copilot-models.json",
    "test/codex/fixtures/loader.ts",
  ];
  const reaches = new Map<string, string[]>([
    ["test/harness/codex/config.e2e.test.ts", ["test/helpers/fake_codex.ts"]],
  ]);
  expect(lintMirror({ files, reaches })).toEqual([
    "test/codex/fixtures/copilot-models.json: its fixtures/ folder sits under test/codex/, which holds no test or helper",
    "test/github/scripts.test.ts mirrors nothing: no scripts under .github/scripts/ or .github/workflows/, no split file src/github.ts, no sibling",
    "test/helpers/fake_codex.ts is reached from test/harness alone; a helper one folder uses sits beside it",
  ]);
});
