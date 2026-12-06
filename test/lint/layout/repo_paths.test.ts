// The repository-path lint over the checkout: every path a comment, a page, a workflow, a
// config, a shell script, or a grit rule names exists. The real tree must pass, and the scan is
// seen refusing a planted stale path through the same function.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_ROOT } from "../../../src/lib/self/root.ts";
import { expect, test } from "../../helpers/testing.ts";
import { parseModule } from "../syntax.ts";
import { CODE_EXTENSIONS, repositoryFiles } from "../tree.ts";
import { lintRepoPaths, outOfScope, treeOf } from "./repo_paths.ts";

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
test("a stale path in a comment is named with its line, and a platform-managed region is skipped", () => {
  const tree = treeOf(["src/store/paths.ts"]);
  const planted = new Map<string, string>([
    [
      "src/store/env_state.ts",
      commentsOnly(
        "env_state.ts",
        '// The truth lives in src/store/paths.ts; the old copy was src/copilot_api/paths.ts.\nconst MARKER = "src/scripts";\n',
      ),
    ],
    [
      "AGENTS.md",
      "<!-- BEGIN REPO-PLATFORM MANAGED -->\nContracts: the platform's docs/new-repo.md.\n<!-- END REPO-PLATFORM MANAGED -->\n",
    ],
  ]);
  expect(lintRepoPaths(planted, tree)).toEqual([
    "src/store/env_state.ts:1: src/copilot_api/paths.ts does not exist",
  ]);
});
