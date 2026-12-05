// The repository-path lint over the checkout: every path a comment, a page, a workflow, a
// config, a shell script, or a grit rule names exists. The real tree must pass, and the scan is
// seen refusing a planted stale path through the same function.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_ROOT } from "../../../src/lib/self/root.ts";
import { expect, test } from "../../helpers/testing.ts";
import { parseModule } from "../syntax.ts";
import { repositoryFiles } from "../tree.ts";
import { lintRepoPaths, NOT_A_PATH, outOfScope, treeOf } from "./repo_paths.ts";

/** Read as syntax, so only their comments are scanned: every extension bun runs as code. */
const CODE_EXTENSIONS = [".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"];

/** `source` with everything but its comments blanked, line structure kept. */
function commentsOnly(path: string, source: string): string {
  const blank = source.replace(/[^\n]/g, " ").split("");
  for (const comment of parseModule(path, source).comments) {
    const text = source.slice(comment.start, comment.end);
    for (let i = 0; i < text.length; i++) blank[comment.start + i] = text[i] ?? " ";
  }
  return blank.join("");
}

/** The text of `file` the lint reads: comments for code, the whole file for any other text, null for binary. */
function scannable(file: string): string | null {
  const path = join(PROJECT_ROOT, file);
  const bytes = readFileSync(path);
  if (bytes.includes(0)) return null;
  const source = bytes.toString("utf8");
  if (outOfScope(file, source)) return null;
  return CODE_EXTENSIONS.some((ext) => file.endsWith(ext)) ? commentsOnly(path, source) : source;
}

let sourcesMemo: { sources: Map<string, string>; files: string[] } | undefined;
function sources(): { sources: Map<string, string>; files: string[] } {
  if (sourcesMemo === undefined) {
    const files = repositoryFiles(PROJECT_ROOT);
    const scanned = new Map<string, string>();
    for (const file of files) {
      const text = scannable(file);
      if (text !== null) scanned.set(file, text);
    }
    sourcesMemo = { sources: scanned, files };
  }
  return sourcesMemo;
}

test("every repository path named in a comment, a page, a workflow, a config, a shell script, or a grit rule exists", () => {
  const { sources: scanned, files } = sources();
  // The scan must reach the kinds it exists for, or a filter typo would pass an empty set.
  for (const kind of [
    "src/cli.ts",
    "docs/README.md",
    ".github/workflows/checks.yml",
    "knip.json",
    "install.sh",
    "biome/no_shim_imports.grit",
  ]) {
    expect(scanned.has(kind), kind).toBe(true);
  }
  // A managed file and the history stay out, whatever they name.
  expect(scanned.has(".github/workflows/ci.yml")).toBe(false);
  expect(scanned.has("CHANGELOG.md")).toBe(false);
  expect(scanned.has("src/migrations/4.0.0.ts")).toBe(false);
  expect(lintRepoPaths(scanned, treeOf(files))).toEqual([]);
});

// What would drift silently: a comment that names a moved file reads as true to every reader
// who does not open the path, and the compiler never reads comments.
test("a stale path in a comment, a page, and a config is named with its line; a glob, a marked line, and a string literal are not", () => {
  const tree = treeOf([
    "src/store/paths.ts",
    "src/proxy/preload/log_mute_preload.ts",
    "docs/README.md",
  ]);
  const planted = new Map<string, string>([
    [
      "src/store/env_state.ts",
      commentsOnly(
        "env_state.ts",
        [
          "// The truth lives in src/store/paths.ts; the old copy was src/copilot_api/paths.ts.",
          'const MARKER = "src/scripts"; // an install marker, a string',
          "/* Loaded by src/proxy/preload/*_preload.ts, never src/proxy/preload/missing_preload.ts. */",
          `// A specimen: test/lint/specimen.ts ${NOT_A_PATH}`,
          "// Named bare, a folder is prose: src/utils and test/utils.",
          "// Another repository's page: repo-platform:docs/nightly.md; folded segments: src/././store/paths.ts.",
        ].join("\n"),
      ),
    ],
    [
      "docs/README.md",
      "See [paths](src/store/paths.ts) and ./docs/internals/missing.md, or docs/. Then ...src/gone.ts, ../src/cli.ts, skills/web-search/.mcp.json.example.",
    ],
    [
      "knip.json",
      '{ "entry": ["src/proxy/preload/*_preload.ts", "test/helpers/**/*_preload.ts"] }',
    ],
  ]);
  expect(lintRepoPaths(planted, tree)).toEqual([
    "docs/README.md:1: docs/internals/missing.md does not exist",
    "docs/README.md:1: src/gone.ts does not exist",
    "docs/README.md:1: skills/web-search/.mcp.json.example does not exist",
    "knip.json:1: test/helpers/ does not exist",
    "src/store/env_state.ts:1: src/copilot_api/paths.ts does not exist",
    "src/store/env_state.ts:3: src/proxy/preload/missing_preload.ts does not exist",
  ]);
});

test("the lines of a platform-managed region are skipped, the rest of the file read", () => {
  const tree = treeOf(["src/cli.ts"]);
  const page = [
    "<!-- BEGIN REPO-PLATFORM MANAGED -->",
    "Contracts: the platform's docs/new-repo.md.",
    "<!-- END REPO-PLATFORM MANAGED -->",
    "Ours: src/cli.ts and src/gone.ts.",
  ].join("\n");
  expect(lintRepoPaths(new Map([["AGENTS.md", page]]), tree)).toEqual([
    "AGENTS.md:4: src/gone.ts does not exist",
  ]);
});
