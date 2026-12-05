// The layering lint over architecture.json: the declaration must equal the import graph under
// src/ in BOTH directions, so a forbidden import and a stale allowance both fail, and a file no
// layer owns is never dropped silently. The same lint caps a folder's width under src/ and test/.

import { readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { PROJECT_ROOT } from "../../src/lib/self/root.ts";
import { moduleSpecifiers, parseModule, resolveRelative } from "../helpers/syntax.ts";
import { expect, outcomeOf, removeDir, tempDir, test } from "../helpers/testing.ts";
import { tsFilesUnder } from "../helpers/tree.ts";
import {
  FOLDER_WIDTH_CAP,
  type ImportGraph,
  lintArchitecture,
  lintConfinedPackages,
  lintFolderWidth,
  readArchitecture,
} from "../lint/architecture.ts";

const arch = readArchitecture(PROJECT_ROOT);

/**
 * The import graph under src/ as the parser reads it (test/helpers/syntax.ts): every source file
 * is a module of the graph, imported or not, and an edge is every specifier a file names
 * statically (static, type-only, re-export, side-effect, and string-literal dynamic imports
 * alike) that resolves to another file under src/. A relative specifier naming no file throws
 * in the resolver: a graph that silently dropped it would read a broken import as a missing edge.
 */
interface Graphs {
  /** Repo-relative src file -> the repo-relative src files its specifiers resolve to, sorted. */
  graph: ImportGraph;

  /** Repo-relative src file -> the bare (package and `node:`) specifiers it names. */
  packages: ReadonlyMap<string, readonly string[]>;
}

function importGraphs(): Graphs {
  const files = tsFilesUnder(join(PROJECT_ROOT, "src"));
  const repoPath = (file: string): string => relative(PROJECT_ROOT, file).replaceAll("\\", "/");
  const graph = new Map<string, string[]>();
  const packages = new Map<string, string[]>();
  for (const file of files) {
    const targets = new Set<string>();
    const bare = new Set<string>();
    for (const specifier of moduleSpecifiers(parseModule(file))) {
      const target = resolveRelative(file, specifier);
      if (target === null) {
        bare.add(specifier);
        continue;
      }
      const path = repoPath(target);
      if (path.startsWith("src/")) targets.add(path);
    }
    graph.set(repoPath(file), [...targets].sort());
    packages.set(repoPath(file), [...bare].sort());
  }
  if (graph.size !== files.length) {
    throw new Error(`the graph lists ${graph.size} of ${files.length} source files as modules`);
  }
  return { graph, packages };
}

let graphsMemo: Graphs | undefined;
function graph(): ImportGraph {
  graphsMemo ??= importGraphs();
  return graphsMemo.graph;
}
function packages(): Graphs["packages"] {
  graphsMemo ??= importGraphs();
  return graphsMemo.packages;
}

test("the imports under src/ match architecture.json exactly", () => {
  expect(lintArchitecture(arch, graph())).toEqual([]);
});

// What would drift silently: nothing but this rule stops a second module from importing the
// prompt library around the wrapper, and the first such import drew a question on stdout.
test("a confined package is imported by its one wrapper module and nowhere else under src/", () => {
  expect(lintConfinedPackages(packages())).toEqual([]);
  // Both derivations must find the owner, or the planted rows below would pin an empty graph.
  expect(packages().get("src/lib/terminal/prompt.ts")).toContain("@clack/prompts");
  const planted = new Map([
    ["src/lib/terminal/prompt.ts", ["@clack/prompts"]],
    ["src/commands/auth.ts", ["@clack/prompts", "node:readline"]],
    ["src/commands/profile.ts", ["@clack/prompts/dist/index.mjs"]],
  ]);
  expect(lintConfinedPackages(planted)).toEqual([
    "src/commands/auth.ts imports @clack/prompts, which only src/lib/terminal/prompt.ts may import; call its wrapper instead",
    "src/commands/profile.ts imports @clack/prompts/dist/index.mjs, which only src/lib/terminal/prompt.ts may import; call its wrapper instead",
  ]);
  const ownerless = new Map([["src/commands/auth.ts", ["node:readline"]]]);
  expect(lintConfinedPackages(ownerless)).toEqual([
    "src/lib/terminal/prompt.ts no longer imports @clack/prompts; drop it from CONFINED_PACKAGES",
  ]);
});

// Each row breaks the declaration one way; the lint must name the break and nothing else.
test("a forbidden import, a stale allowance, and a file no layer owns are each named exactly", () => {
  type Architecture = ReturnType<typeof readArchitecture>;
  const cliImports = graph().get("src/cli.ts") ?? [];
  const proxyFloatImporters = [...graph()]
    .filter(([, targets]) => targets.includes("src/proxy_float.ts"))
    .map(([file]) => file);
  // Both derivations must find something, or a row below would pin an empty message.
  expect(cliImports.some((to) => to.startsWith("src/commands/"))).toBe(true);
  expect(proxyFloatImporters).not.toEqual([]);
  const rows: { name: string; edit: (arch: Architecture) => Architecture; problems: string[] }[] = [
    {
      // `cli -> commands` is the edge src/cli.ts draws to every command file.
      name: "an undeclared edge fails as a forbidden import naming both files",
      edit: (arch) => ({
        ...arch,
        edges: { ...arch.edges, cli: (arch.edges.cli ?? []).filter((to) => to !== "commands") },
      }),
      problems: [
        `forbidden import cli -> commands: ${cliImports
          .filter((to) => to.startsWith("src/commands/"))
          .map((to) => `src/cli.ts -> ${to}`)
          .join(", ")}; move it or declare the edge`,
      ],
    },
    {
      // Nothing under src/ imports src/cli.ts.
      name: "a declared edge no file draws fails as a stale allowance",
      edit: (arch) => ({
        ...arch,
        edges: { ...arch.edges, lib: [...(arch.edges.lib ?? []), "cli"] },
      }),
      problems: ["stale allowance lib -> cli: no file draws it; remove it from architecture.json"],
    },
    {
      name: "a src file outside every layer is reported, as a source and as a target",
      edit: (arch) => {
        const { proxy_float: _dropped, ...layers } = arch.layers;
        const edges = Object.fromEntries(
          Object.entries(arch.edges)
            .filter(([from]) => from !== "proxy_float")
            .map(([from, targets]) => [from, targets.filter((to) => to !== "proxy_float")]),
        );
        return { ...arch, layers, edges };
      },
      problems: [
        "src/proxy_float.ts belongs to no layer in architecture.json",
        ...proxyFloatImporters.map(
          (file) =>
            `src/proxy_float.ts (imported by ${file}) belongs to no layer in architecture.json`,
        ),
      ],
    },
  ];
  for (const row of rows) {
    const problems = lintArchitecture(row.edit(arch), graph()).sort();
    expect({ name: row.name, problems }).toEqual({ name: row.name, problems: row.problems.sort() });
  }
});

// What would drift silently: with first-match ownership a nested layer's files would count as
// the outer layer's, and the edges they draw would vanish as imports inside one layer.
test("a file belongs to the layer with the longest owning path, so a layer nests inside another", () => {
  const nested = {
    layers: { outer: ["src/a/"], inner: ["src/a/b/"], leaf: ["src/a/b/leaf.ts"] },
    exclude: [],
    edges: { inner: ["outer"], leaf: ["inner"] },
  };
  const graph: ImportGraph = new Map([
    ["src/a/x.ts", []],
    ["src/a/b/y.ts", ["src/a/x.ts"]],
    ["src/a/b/leaf.ts", ["src/a/b/y.ts"]],
  ]);
  expect(lintArchitecture(nested, graph)).toEqual([]);
  // Control: with the edges undeclared, the lint names them from the inner layers, not the outer.
  expect(lintArchitecture({ ...nested, edges: {} }, graph)).toEqual([
    "forbidden import inner -> outer: src/a/b/y.ts -> src/a/x.ts; move it or declare the edge",
    "forbidden import leaf -> inner: src/a/b/leaf.ts -> src/a/b/y.ts; move it or declare the edge",
  ]);
  // An outer layer whose every file resolves inward names a path that owns nothing.
  const inward: ImportGraph = new Map([
    ["src/a/b/y.ts", []],
    ["src/a/b/leaf.ts", ["src/a/b/y.ts"]],
  ]);
  expect(lintArchitecture({ ...nested, edges: { leaf: ["inner"] } }, inward)).toEqual([
    "layer outer names src/a/, which owns no file of the graph",
  ]);
});

// What would drift silently: two layers naming one path would resolve by declaration order, so a
// file's layer, and every edge it draws, would change with a reordering of architecture.json.
test("readArchitecture takes a nested layer and refuses one path owned twice", () => {
  const root = tempDir("copilot-architecture-");
  try {
    const write = (layers: Record<string, string[]>): void => {
      writeFileSync(join(root, "architecture.json"), JSON.stringify({ layers, edges: {} }));
    };
    write({ outer: ["src/a/"], inner: ["src/a/b/"] });
    expect(readArchitecture(root).layers).toEqual({ outer: ["src/a/"], inner: ["src/a/b/"] });
    write({ outer: ["src/a/"], twin: ["src/a/"] });
    const refused = outcomeOf(() => readArchitecture(root));
    expect("error" in refused && String(refused.error)).toContain(
      "layers outer and twin both own src/a/; a path has one owner",
    );
  } finally {
    removeDir(root);
  }
});

/** Every file under `dir`, repo-relative posix, subfolders included. */
function filesUnder(dir: string): string[] {
  return readdirSync(join(PROJECT_ROOT, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      relative(PROJECT_ROOT, join(entry.parentPath, entry.name)).replaceAll("\\", "/"),
    )
    .sort();
}

// What would drift silently: a folder grows one file at a time, and nothing else says when it
// stopped being one concept; the allow-list shrinks with the tree, or its stale entry fails.
test("no folder under src/ or test/ is wider than the cap unless allowed, and no allowance is stale", () => {
  expect(lintFolderWidth([...filesUnder("src"), ...filesUnder("test")])).toEqual([]);
  const files = (folder: string, count: number): string[] =>
    Array.from({ length: count }, (_, i) => `${folder}/f${i}.ts`);
  const planted = [
    ...files("src/wide", FOLDER_WIDTH_CAP + 1),
    ...files("src/wide/sub", FOLDER_WIDTH_CAP),
    ...files("test/narrow", FOLDER_WIDTH_CAP),
  ];
  expect(lintFolderWidth(planted, [])).toEqual([
    `too wide src/wide: ${FOLDER_WIDTH_CAP + 1} files, cap ${FOLDER_WIDTH_CAP}`,
  ]);
  expect(lintFolderWidth(planted, ["src/wide", "test/narrow"])).toEqual([
    `stale width allowance test/narrow: ${FOLDER_WIDTH_CAP} files, cap ${FOLDER_WIDTH_CAP}; remove it from WIDE_FOLDERS`,
  ]);
});
