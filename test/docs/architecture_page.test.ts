// The architecture page names real code: every mermaid box that starts a segment with a path
// names a file that exists and, after it, only symbols that file exports (as the parser reads
// them, test/lint/syntax.ts); every concept diagram has a `Demonstrated by:` line whose links resolve to a test or a
// smoke scenario; the concept count is pinned; and the GENERATED module map equals a fresh render
// of architecture.json. Existence only: a caption box is not checked, and a demonstration link is
// checked to resolve, not to test its claim.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { PROJECT_ROOT } from "../../src/lib/self/root.ts";
import { expect, test } from "../helpers/testing.ts";
import {
  GENERATED_BEGIN,
  GENERATED_END,
  readArchitecture,
  renderArchitectureMap,
  spliceGeneratedRegion,
} from "../lint/layout/architecture.ts";
import { exportedNames } from "../lint/syntax.ts";

/** The architecture page, checkout-relative: a problem names it this way. */
const PAGE = join("docs", "internals", "architecture.md");

/** Bumped only on purpose: a fence a stray edit swallowed would otherwise vanish from every other check here. */
const CONCEPT_DIAGRAMS = 8;

/** The page's lines, CRLF folded so a Windows checkout reads the same. */
const page = readFileSync(join(PROJECT_ROOT, PAGE), "utf8").replaceAll("\r\n", "\n").split("\n");

interface Fence {
  /** Zero-based line of the opening fence. */
  line: number;

  /** The opening fence named `mermaid`, the only kind the diagram checks walk. */
  mermaid: boolean;

  /** The lines between the fences, joined with LF. */
  body: string;

  /** Inside the GENERATED region: the declaration's diagram, not the author's. */
  generated: boolean;
}

/** The page's fences, and which lines are page text (headings and demonstration lines are read
 *  from those only, so a quoted example never steers the walk). */
function readPage(lines: readonly string[]): { fences: Fence[]; text: (string | undefined)[] } {
  const fences: Fence[] = [];
  const text: (string | undefined)[] = [];
  let open: { line: number; mermaid: boolean; body: string[] } | null = null;
  let generated = false;
  for (const [index, line] of lines.entries()) {
    if (open === null) {
      if (line === GENERATED_BEGIN) generated = true;
      if (line === GENERATED_END) generated = false;
      const fence = /^```(\w*)\s*$/.exec(line);
      if (fence === null) {
        text.push(line);
      } else {
        open = { line: index, mermaid: fence[1] === "mermaid", body: [] };
        text.push(undefined);
      }
      continue;
    }
    text.push(undefined);
    if (/^```\s*$/.test(line)) {
      fences.push({ ...open, body: open.body.join("\n"), generated });
      open = null;
    } else {
      open.body.push(line);
    }
  }
  expect(open).toBeNull();
  return { fences, text };
}

/** One walk over the page; `text` holds undefined where a fence line was. */
const { fences, text } = readPage(page);

/** The author's diagrams: every mermaid fence outside the GENERATED region. */
const concepts = fences.filter((fence) => fence.mermaid && !fence.generated);

/** The checkout's top-level directories (dot-dirs aside): the only first segments a label's path may open with. */
const PATH_ROOTS = readdirSync(PROJECT_ROOT, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
  .map((entry) => entry.name);

/** A path token: one of PATH_ROOTS, a slash, then word, dot, slash, or dash characters. */
const PATH_TOKEN = new RegExp(`^(?:${PATH_ROOTS.join("|")})/[\\w./-]+$`);

/** A symbol token: an identifier, with an optional `()` marking a function. */
const SYMBOL_TOKEN = /^[A-Za-z_$][\w$]*(?:\(\))?$/;

/** A token shaped like a repository path: a bare first segment, then a slash. */
const REPO_PATH_SHAPE = /^[A-Za-z_][\w.-]*\//;

interface Claim {
  /** The whole label the claim was read from, quoted in a problem. */
  label: string;

  /** The segment's opening path token, bound for the segments after it. */
  path: string;

  /** The names after the path, `()` stripped. */
  symbols: string[];
}

/** The path a segment binds and the names after it: its head when that is a path, else the path
 *  already bound; null for a caption (nothing bound yet). */
function segmentPath(
  tokens: string[],
  bound: string | undefined,
): { path: string; names: string[] } | null {
  const [head] = tokens;
  if (head !== undefined && PATH_TOKEN.test(head)) return { path: head, names: tokens.slice(1) };
  if (bound === undefined) return null;
  return { path: bound, names: tokens };
}

/** The (path, symbols) claims one label makes, per `<br>` segment: a segment opening with a path
 *  binds it and the rest are its exported symbols; a segment with no path continues the bound
 *  path's symbols, or is a caption when nothing is bound yet. Malformed segments are problems. */
function readLabel(label: string): { claims: Claim[]; problems: string[] } {
  const claims: Claim[] = [];
  const problems: string[] = [];
  let bound: string | undefined;
  for (const segment of label.split("<br>")) {
    const tokens = segment
      .trim()
      .split(/[\s,]+/)
      .filter((token) => token !== "");
    const claim = segmentPath(tokens, bound);
    if (claim === null) {
      // A caption; a call shape or a repo-relative path shape (`srcc/engine/x.ts`) in one is a
      // mistyped path, not a caption. A user-facing path (`~/.codex/config.toml`, `<home>/x`,
      // `https://...`, `.run/<host>/`) is a boundary the diagram names and stays a caption.
      if (segment.includes("()") || tokens.some((token) => REPO_PATH_SHAPE.test(token))) {
        problems.push(`"${label}": "${segment.trim()}" looks like code but reads as a caption`);
      }
      continue;
    }
    bound = claim.path;
    const symbols: string[] = [];
    for (const name of claim.names) {
      if (SYMBOL_TOKEN.test(name)) symbols.push(name.replace(/\(\)$/, ""));
      else problems.push(`"${label}": "${name}" is neither a symbol nor a path`);
    }
    claims.push({ label, path: claim.path, symbols });
  }
  return { claims, problems };
}

/** The exported names of each TypeScript file: `export { a as b }` is b, `export * from` carries
 *  the target's names, a re-export keeps the exported name. */
function exportsByFile(files: readonly string[]): Map<string, Set<string>> {
  return new Map(files.map((file) => [file, exportedNames(join(PROJECT_ROOT, file))]));
}

/** The problems of one `Demonstrated by:` line: nothing linked, a link that names no file, or one
 *  that is not a test file or a smoke scenario. */
function demonstrationProblems(at: string, line: string): string[] {
  const problems: string[] = [];
  const links = [...line.matchAll(/\]\(([^)]+)\)/g)].map((match) => match[1] ?? "");
  if (links.length === 0) problems.push(`${at}: the "Demonstrated by:" line links nothing`);
  for (const link of links) {
    const file = resolve(PROJECT_ROOT, dirname(PAGE), link.split("#")[0] ?? "");
    const rel = relative(PROJECT_ROOT, file).replaceAll("\\", "/");
    if (!existsSync(file) || statSync(file).isDirectory()) {
      problems.push(`${at}: "${link}" names no file`);
      continue;
    }
    if (!/^(?:test\/[\w./-]+\.test\.ts|\.github\/scripts\/[\w.-]+-smoke\.ts)$/.test(rel)) {
      problems.push(`${at}: "${link}" is not a test file or a smoke scenario`);
    }
  }
  return problems;
}

// --- the tests -------------------------------------------------------------------

test("a caption reads as code only when a token is shaped like a repository path", () => {
  expect(
    readLabel("~/.codex/config.toml<br>GET https://api.github.com/copilot_internal/user").problems,
  ).toEqual([]);
  expect(readLabel("srcc/engine/x.ts").problems).toEqual([
    '"srcc/engine/x.ts": "srcc/engine/x.ts" looks like code but reads as a caption',
  ]);
});

test("every mermaid box names a file that exists and symbols it exports", () => {
  const problems: string[] = [];
  const claims: (Claim & { at: string })[] = [];
  for (const fence of fences.filter((fence) => fence.mermaid)) {
    const at = `${PAGE}:${fence.line + 1}`;
    // A node is an id followed by an opening shape run (`[`, `(`, `{`, `[[`, `([`, ...); the label
    // check needs it quoted. Quoted text is blanked first, so a `()` inside a label is not a node,
    // and the run must end before the lookahead, so `[[` cannot pass as `[` plus an unquoted `[`.
    const blanked = fence.body.replaceAll(/"[^"]*"/g, '""');
    for (const unquoted of blanked.matchAll(/\b[A-Za-z_]\w*[[({]+(?![[({"])/g)) {
      problems.push(`${at}: node "${unquoted[0]}" has an unquoted label; quote it`);
    }
    for (const node of fence.body.matchAll(/\b[A-Za-z_]\w*[[({]+"([^"]*)"/g)) {
      const read = readLabel(node[1] ?? "");
      problems.push(...read.problems.map((problem) => `${at}: ${problem}`));
      claims.push(...read.claims.map((claim) => ({ ...claim, at })));
    }
  }
  const present = claims.filter((claim) => {
    if (existsSync(join(PROJECT_ROOT, claim.path))) return true;
    problems.push(`${claim.at}: "${claim.label}": ${claim.path} does not exist`);
    return false;
  });
  const modules = [
    ...new Set(
      present
        .filter((claim) => claim.symbols.length > 0 && claim.path.endsWith(".ts"))
        .map((claim) => claim.path),
    ),
  ];
  const exports = exportsByFile(modules);
  for (const claim of present) {
    for (const symbol of claim.symbols) {
      if (!claim.path.endsWith(".ts")) {
        problems.push(
          `${claim.at}: "${claim.label}": ${claim.path} is not a TypeScript module, so it exports no ${symbol}`,
        );
      } else if (!exports.get(claim.path)?.has(symbol)) {
        problems.push(`${claim.at}: "${claim.label}": ${claim.path} exports no ${symbol}`);
      }
    }
  }
  expect(problems).toEqual([]);
});

test("every concept diagram has a Demonstrated by line whose links resolve to tests", () => {
  const problems: string[] = [];
  const headings = text.flatMap((line, index) =>
    line !== undefined && /^#/.test(line) ? [index] : [],
  );
  const demonstrations = text.flatMap((line, index) =>
    line?.startsWith("Demonstrated by:") ? [index] : [],
  );
  const claimed = new Set<number>();
  for (const fence of concepts) {
    const at = `${PAGE}:${fence.line + 1}`;
    const sectionEnd = headings.find((line) => line > fence.line) ?? page.length;
    const demo = demonstrations.find(
      (line) => line > fence.line && line < sectionEnd && !claimed.has(line),
    );
    if (demo === undefined) {
      problems.push(`${at}: the diagram has no "Demonstrated by:" line before the next heading`);
      continue;
    }
    claimed.add(demo);
    problems.push(...demonstrationProblems(at, page[demo] ?? ""));
  }
  expect(problems).toEqual([]);
  expect(demonstrations).toHaveLength(concepts.length);
});

test(`the page carries exactly ${CONCEPT_DIAGRAMS} concept diagrams`, () => {
  expect(concepts).toHaveLength(CONCEPT_DIAGRAMS);
});

test("the generated module map equals a fresh render of architecture.json", () => {
  const current = page.join("\n");
  const map = renderArchitectureMap(readArchitecture(PROJECT_ROOT));
  expect(spliceGeneratedRegion(current, map)).toBe(current);
  // A CRLF checkout renders back in CRLF, so `docs:arch --check` reports no drift there.
  const crlf = current.replaceAll("\n", "\r\n");
  expect(spliceGeneratedRegion(crlf, map)).toBe(crlf);
});
