// One layering declaration (architecture.json at the repo root), two readers: the lint
// (test/lint/architecture.test.ts) and the module map (scripts/dev/docs_arch.ts, spliced into
// docs/internals/architecture.md). The lint fails in both directions so the declaration cannot rot:
//   an import between layers with no declared edge  -> "forbidden import"
//   a declared edge no file draws                   -> "stale allowance"
//   a graph file no layer owns                      -> "belongs to no layer"
//   a package confined to one module imported elsewhere -> "only ... may import"
//   a folder past the width cap, or an allowance under it -> "too wide" / "stale width allowance"
// The import graph itself is read from syntax (test/lint/syntax.ts, by test/lint/architecture.test.ts),
// so an edge is every specifier a file names: static, type-only, re-export, side-effect, and
// string-literal dynamic imports alike. Imports inside one layer are not edges. Layers nest: a file
// belongs to the layer with the longest owning path, so `src/a/b/` is a layer inside `src/a/`.
// A folder under src/ or test/ holding more files than the cap directly (subfolders not counted)
// is read as a layer that wants splitting: an allow-list entry goes when its folder is split by
// concept, the lint fails if the folder grows back, and fails now if an entry names one under the cap.
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";

/** The declaration, read from the `root` readArchitecture is given. */
const ARCHITECTURE_FILE = "architecture.json";

/** Files directly in one folder under src/ or test/, subfolders not counted. */
export const FOLDER_WIDTH_CAP = 12;

/** Today's folders over the cap, each until it is split by concept. */
const WIDE_FOLDERS: readonly string[] = [
  // 13 files: the agent adapters and the wiring, launch, and credential detail they share.
  "src/agents",
  "src/commands",
  "src/usage",
  "test/commands",
  // 15 while fake_codex.ts, fake_codex_cli.mjs, and scratch_home.ts wait to sit beside their tests.
  "test/helpers",
  // 13 until the session, pricing, and index tests join the helpers already in those subfolders.
  "test/usage",
];

/** A package one module wraps for the rest of src/: package -> the one file that may import it. */
const CONFINED_PACKAGES: Readonly<Record<string, string>> = {
  // Every question draws through prompt.ts: it owns the output stream, the cancel mapping, and the closed-stdin answer.
  "@clack/prompts": "src/lib/terminal/prompt.ts",
};

interface Architecture {
  /** layer -> the repo-relative paths it owns; a trailing slash means a directory. */
  readonly layers: Readonly<Record<string, readonly string[]>>;

  /** Paths (a layer's grammar) that are not SOURCES of the graph; an import into one is still an edge. */
  readonly exclude: readonly string[];

  /** from -> the layers it may import; a layer absent here imports nothing outside itself. */
  readonly edges: Readonly<Record<string, readonly string[]>>;
}

/** Repo-relative posix source file -> the src/ files it imports. A target outside src/ (package.json,
 *  a bare or npm specifier) belongs to no layer and is not an edge. */
export type ImportGraph = ReadonlyMap<string, readonly string[]>;

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isStringListRecord(value: unknown): value is Record<string, string[]> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every(isStringList)
  );
}

/** Every name under `edges`, a source or a target, is a layer. */
function assertEdgesNameLayers(
  layers: Record<string, string[]>,
  edges: Record<string, string[]>,
): void {
  for (const [from, targets] of Object.entries(edges)) {
    for (const name of [from, ...targets]) {
      if (!Object.hasOwn(layers, name)) {
        throw new Error(`${ARCHITECTURE_FILE}: edges name "${name}", which is not a layer`);
      }
    }
  }
}

/** No path is owned twice: nesting resolves by the longer path, and two equal paths have no longer one. */
function assertLayerPathsDistinct(layers: Record<string, string[]>): void {
  const owners = new Map<string, string>();
  for (const [layer, paths] of Object.entries(layers)) {
    for (const path of paths) {
      const other = owners.get(path);
      if (other !== undefined) {
        throw new Error(
          `${ARCHITECTURE_FILE}: layers ${other} and ${layer} both own ${path}; a path has one owner`,
        );
      }
      owners.set(path, layer);
    }
  }
}

/** The declaration under `root`, shape-checked: a typo in a layer name under `edges`, or two layers
 *  claiming one path, is an error here rather than a silent pass. */
export function readArchitecture(root: string): Architecture {
  const parsed: unknown = JSON.parse(readFileSync(join(root, ARCHITECTURE_FILE), "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${ARCHITECTURE_FILE}: must be an object with layers, exclude, and edges`);
  }
  const { layers, exclude = [], edges = {} } = parsed as Record<string, unknown>;
  if (!isStringListRecord(layers) || Object.keys(layers).length === 0) {
    throw new Error(`${ARCHITECTURE_FILE}: layers must map each layer name to a list of paths`);
  }
  if (!isStringList(exclude)) {
    throw new Error(`${ARCHITECTURE_FILE}: exclude must be a list of paths`);
  }
  if (!isStringListRecord(edges)) {
    throw new Error(`${ARCHITECTURE_FILE}: edges must map each layer name to a list of layers`);
  }
  assertEdgesNameLayers(layers, edges);
  assertLayerPathsDistinct(layers);
  return { layers, exclude, edges };
}

function owns(paths: readonly string[], file: string): boolean {
  return paths.some((owned) => (owned.endsWith("/") ? file.startsWith(owned) : file === owned));
}

/** A layer and the one of its paths that holds a file. */
interface Owner {
  readonly layer: string;
  readonly path: string;
}

/** `file` is repo-relative, as the graph's keys are. Of the layers holding it, the one with the
 *  longest path wins, so a layer inside another's directory owns its own files. */
function ownerOf(arch: Architecture, file: string): Owner | undefined {
  let owner: Owner | undefined;
  for (const [layer, paths] of Object.entries(arch.layers)) {
    for (const path of paths) {
      if (!owns([path], file)) continue;
      if (owner === undefined || path.length > owner.path.length) owner = { layer, path };
    }
  }
  return owner;
}

function layerOf(arch: Architecture, file: string): string | undefined {
  return ownerOf(arch, file)?.layer;
}

/** The layer edges one file draws (`from -> to`, each with its site `file -> target`); an import
 *  target no layer owns is a problem instead. */
function edgesFrom(
  arch: Architecture,
  file: string,
  from: string,
  targets: readonly string[],
  problems: string[],
): [string, string][] {
  const edges: [string, string][] = [];
  for (const target of targets) {
    const to = layerOf(arch, target);
    if (to === undefined) {
      problems.push(`${target} (imported by ${file}) belongs to no layer in ${ARCHITECTURE_FILE}`);
      continue;
    }
    if (to !== from) edges.push([`${from} -> ${to}`, `${file} -> ${target}`]);
  }
  return edges;
}

/** The cross-layer edges `graph` draws, `from -> to` -> the import sites drawing it; a file no
 *  layer owns is a problem instead. */
function drawnEdges(
  arch: Architecture,
  graph: ImportGraph,
  files: readonly string[],
  problems: string[],
): Map<string, string[]> {
  const drawn = new Map<string, string[]>();
  for (const file of files) {
    if (owns(arch.exclude, file)) continue;
    const from = layerOf(arch, file);
    if (from === undefined) {
      problems.push(`${file} belongs to no layer in ${ARCHITECTURE_FILE}`);
      continue;
    }
    for (const [key, site] of edgesFrom(arch, file, from, graph.get(file) ?? [], problems)) {
      drawn.set(key, [...(drawn.get(key) ?? []), site]);
    }
  }
  return drawn;
}

/**
 * The lint verdict for `graph` against `arch`: empty means the declaration is exactly the import
 * graph. Every message names what to change and where.
 */
export function lintArchitecture(arch: Architecture, graph: ImportGraph): string[] {
  const problems: string[] = [];
  const files = [...graph.keys()].sort();
  const ownedPaths = new Set(files.map((file) => ownerOf(arch, file)?.path));
  for (const [layer, paths] of Object.entries(arch.layers)) {
    for (const path of paths) {
      if (!ownedPaths.has(path)) {
        problems.push(`layer ${layer} names ${path}, which owns no file of the graph`);
      }
    }
  }
  const drawn = drawnEdges(arch, graph, files, problems);
  const declared = new Set(
    Object.entries(arch.edges).flatMap(([from, targets]) =>
      targets.map((to) => `${from} -> ${to}`),
    ),
  );
  for (const [key, sites] of [...drawn].sort()) {
    if (!declared.has(key)) {
      problems.push(`forbidden import ${key}: ${sites.join(", ")}; move it or declare the edge`);
    }
  }
  for (const key of [...declared].sort()) {
    if (!drawn.has(key)) {
      problems.push(
        `stale allowance ${key}: no file draws it; remove it from ${ARCHITECTURE_FILE}`,
      );
    }
  }
  return problems;
}

/** `packages` is repo-relative src file -> the bare specifiers it names. The verdict is empty when
 *  each confined package is imported by its one owner and nowhere else; it fails in both directions,
 *  so a stray import and an owner that stopped importing the package are both named. */
export function lintConfinedPackages(
  packages: ReadonlyMap<string, readonly string[]>,
  confined: Readonly<Record<string, string>> = CONFINED_PACKAGES,
): string[] {
  const problems: string[] = [];
  const owners = new Set<string>();
  for (const [file, specifiers] of [...packages].sort()) {
    for (const specifier of specifiers) {
      const name = Object.keys(confined).find(
        (pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`),
      );
      if (name === undefined) continue;
      if (confined[name] === file) {
        owners.add(name);
      } else {
        problems.push(
          `${file} imports ${specifier}, which only ${confined[name]} may import; call its wrapper instead`,
        );
      }
    }
  }
  for (const [name, owner] of Object.entries(confined)) {
    if (!owners.has(name)) {
      problems.push(`${owner} no longer imports ${name}; drop it from CONFINED_PACKAGES`);
    }
  }
  return problems;
}

/** `files` are repo-relative posix paths under src/ and test/. The verdict is empty when every folder
 *  over FOLDER_WIDTH_CAP is allowed and every allowance names a folder still over it; it fails in both
 *  directions, so a folder that grew wide and an allowance a split made stale are both named. */
export function lintFolderWidth(
  files: readonly string[],
  allowed: readonly string[] = WIDE_FOLDERS,
): string[] {
  const widths = new Map<string, number>();
  for (const file of files) {
    const folder = posix.dirname(file);
    widths.set(folder, (widths.get(folder) ?? 0) + 1);
  }
  const problems: string[] = [];
  for (const [folder, width] of [...widths].sort()) {
    if (width > FOLDER_WIDTH_CAP && !allowed.includes(folder)) {
      problems.push(`too wide ${folder}: ${width} files, cap ${FOLDER_WIDTH_CAP}`);
    }
  }
  for (const folder of allowed) {
    const width = widths.get(folder) ?? 0;
    if (width <= FOLDER_WIDTH_CAP) {
      problems.push(
        `stale width allowance ${folder}: ${width} files, cap ${FOLDER_WIDTH_CAP}; remove it from WIDE_FOLDERS`,
      );
    }
  }
  return problems;
}

// --- the module map ------------------------------------------------------------

export const GENERATED_BEGIN =
  "<!-- BEGIN GENERATED: architecture-map (bun run docs:arch; derived from architecture.json) -->";
export const GENERATED_END = "<!-- END GENERATED: architecture-map -->";

/** Over the DECLARED edges, never the import graph. */
export function renderArchitectureMap(arch: Architecture): string {
  for (const layer of Object.keys(arch.layers)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(layer)) {
      throw new Error(`layer "${layer}" is not a mermaid node id; use letters, digits, and _`);
    }
  }
  return [
    "graph TD",
    ...Object.entries(arch.layers).map(([name, paths]) => `  ${name}["${paths.join("<br>")}"]`),
    ...Object.entries(arch.edges).flatMap(([from, targets]) =>
      targets.map((to) => `  ${from} --> ${to}`),
    ),
  ].join("\n");
}

/** `page` with the body between the two markers replaced by a mermaid fence of `map` (blank
 *  lines around it, as the formatter lays out a fence), in the page's own line ending, so a CRLF
 *  checkout compares equal to itself; exactly one marker pair, or a throw naming the counts,
 *  since a second pair would be spliced blind. */
export function spliceGeneratedRegion(page: string, map: string): string {
  const crlf = page.includes("\r\n");
  const text = crlf ? page.replaceAll("\r\n", "\n") : page;
  const begins = text.split(GENERATED_BEGIN).length - 1;
  const ends = text.split(GENERATED_END).length - 1;
  if (begins !== 1 || ends !== 1) {
    throw new Error(
      `the page needs exactly one BEGIN and one END architecture-map marker, found ${begins} and ${ends}`,
    );
  }
  const start = text.indexOf(GENERATED_BEGIN) + GENERATED_BEGIN.length;
  const end = text.indexOf(GENERATED_END);
  if (end < start) throw new Error("the END architecture-map marker sits before the BEGIN marker");
  const next = `${text.slice(0, start)}\n\n\`\`\`mermaid\n${map}\n\`\`\`\n\n${text.slice(end)}`;
  return crlf ? next.replaceAll("\n", "\r\n") : next;
}
