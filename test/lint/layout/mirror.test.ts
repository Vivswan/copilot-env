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

/** A tree of `files` where every test reaches nothing and nothing is shared. */
function unshared(files: string[]): MirrorTree {
  return { files, reaches: new Map() };
}

// Each row is one arm of the rule, accepted by the shape it names; a stem that names nothing
// fails whatever its folder.
test("each arm of the subject rule accepts its shape and refuses a name that mirrors nothing", () => {
  const sources = [
    "src/cli.ts",
    "src/proxy/launch.ts",
    "src/proxy/daemon.ts",
    "src/proxy/daemon/daemon_lock.ts",
    "src/usage/index.ts",
    "src/mcp/server.ts",
    "scripts/dev/lint_shell.ts",
    "scripts/usage/corpus/main.ts",
    ".github/scripts/cost-metrics.ts",
    ".github/workflows/release-gate.yml",
    "Dockerfile",
    ".claude-plugin/plugin.json",
    "docs/README.md",
  ];
  const accepted = [
    // The mirror: a file, a folder, and a qualifier after the subject's name.
    "test/proxy/launch.test.ts",
    "test/proxy/launch_start_port.e2e.test.ts",
    "test/proxy/daemon.e2e.test.ts",
    // A split file: every test in the folder named after it tests it.
    "test/cli/smoke.e2e.test.ts",
    "test/proxy/daemon/lock_contention.e2e.test.ts",
    // A package test, named for the package, with or without a qualifier.
    "test/mcp/mcp.e2e.test.ts",
    "test/mcp/mcp_fuzz.e2e.test.ts",
    // The folder's own prefix dropped.
    "test/usage/usage_index.test.ts",
    // A helper's own test beside the helper.
    "test/usage/generator/generator.ts",
    "test/usage/generator/generator.test.ts",
    // The trees that sit at the root, and the ones whose names are kebab-case.
    "test/scripts/dev/lint_shell.test.ts",
    "test/scripts/usage/corpus.e2e.test.ts",
    "test/github/cost_metrics.e2e.test.ts",
    "test/github/release_gate.test.ts",
    "test/repo/dockerfile.test.ts",
    "test/repo/claude_plugin.test.ts",
    // A page test and a lint read the whole tree.
    "test/docs/tree.test.ts",
    "test/lint/anything.test.ts",
  ];
  expect(lintMirror(unshared([...sources, ...accepted]))).toEqual([]);
  const refused = [
    "test/proxy/start_port.e2e.test.ts",
    "test/health/agents/checks.test.ts",
    "test/github/smoke_scripts.e2e.test.ts",
    "test/repo/release_config.test.ts",
    "test/commands/cli.smoke.e2e.test.ts",
  ];
  expect(lintMirror(unshared([...sources, ...refused]))).toEqual([
    "test/commands/cli.smoke.e2e.test.ts: a test is named <words_joined_by_underscores>[.e2e].test.ts",
    "test/github/smoke_scripts.e2e.test.ts mirrors nothing: no smoke_scripts, smoke under .github/scripts/ or .github/workflows/, no split file src/github.ts, no sibling",
    "test/health/agents/checks.test.ts mirrors nothing: no checks under src/health/agents/, no split file src/health/agents.ts, no sibling",
    "test/proxy/start_port.e2e.test.ts mirrors nothing: no start_port, start under src/proxy/, no split file src/proxy.ts, no sibling",
    "test/repo/release_config.test.ts mirrors nothing: no release_config, release under the root, no split file src/repo.ts, no sibling",
  ]);
});

// What would drift silently: a helper copied into test/helpers for one folder's tests reads as
// shared forever, and a fixture folder left behind by a moved test reads as data in use.
test("a helper one folder reaches, a data file outside fixtures/, and an orphaned fixtures/ folder are each named", () => {
  const files = [
    "src/harness/codex/config.ts",
    "test/harness/codex/config.e2e.test.ts",
    "test/proxy/launch.test.ts",
    "src/proxy/launch.ts",
    "test/helpers/shared.ts",
    "test/helpers/fake_codex.ts",
    "test/helpers/fake_codex_cli.mjs",
    "test/helpers/unused.ts",
    "test/helpers/preload/home_guard.ts",
    "test/helpers/preload/unloaded_preload.ts",
    "test/codex/fixtures/copilot-models.json",
    "test/harness/codex/catalog.json",
  ];
  const reaches = new Map<string, string[]>([
    [
      "test/harness/codex/config.e2e.test.ts",
      ["test/helpers/shared.ts", "test/helpers/fake_codex.ts"],
    ],
    ["test/proxy/launch.test.ts", ["test/helpers/shared.ts"]],
    ["test/helpers/fake_codex.ts", ["test/helpers/fake_codex_cli.mjs"]],
    ["bunfig.toml", ["test/helpers/preload/home_guard.ts"]],
  ]);
  expect(lintMirror({ files, reaches })).toEqual([
    "test/codex/fixtures/copilot-models.json: its fixtures/ folder sits under test/codex/, which holds no test or helper",
    "test/harness/codex/catalog.json is data outside a fixtures/ folder",
    "test/helpers/fake_codex.ts is reached from test/harness alone; a helper one folder uses sits beside it",
    "test/helpers/fake_codex_cli.mjs is reached from test/harness alone; a helper one folder uses sits beside it",
    "test/helpers/preload/unloaded_preload.ts is reached by no test; delete it or import it",
    "test/helpers/unused.ts is reached by no test; delete it or import it",
  ]);
  // Control: the same helper beside its one folder, and the fixture under a folder with a test.
  const moved = files.map((file) =>
    file
      .replace("test/helpers/fake_codex", "test/harness/codex/fake_codex")
      .replace("test/codex/fixtures/", "test/harness/codex/fixtures/"),
  );
  const kept = moved.filter(
    (file) =>
      !file.endsWith("unused.ts") &&
      !file.endsWith("unloaded_preload.ts") &&
      !file.endsWith("catalog.json"),
  );
  expect(lintMirror({ files: kept, reaches })).toEqual([]);
});
