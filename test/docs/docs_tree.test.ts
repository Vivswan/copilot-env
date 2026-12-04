// The docs tree is a guard, not a taste: every page is reachable from the index, every relative
// link and anchor resolves, and no table cell grows into a page of its own (the ledger cell that
// made the tree worth rebuilding ran to 1315 characters). The checks are functions over a set of
// pages, so the control at the end feeds them a broken tree and watches each one fail.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { PROJECT_ROOT } from "../../src/utils/root.ts";
import { expect, tempDir, test } from "../helpers/testing.ts";

const DOCS = join(PROJECT_ROOT, "docs");

/** The widest a table cell may be, in characters; longer content is bullets under the table. */
const CELL_CAP = 200;

function pagesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...pagesUnder(full));
    else if (entry.endsWith(".md")) out.push(full);
  }
  return out.sort();
}

/** GitHub's heading slug: lowercase, punctuation dropped, spaces to hyphens. */
function slug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/`/g, "")
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-");
}

interface Link {
  target: string;
  anchor: string | null;
  line: number;
}

interface Page {
  path: string;
  lines: string[];
  anchors: Set<string>;
  links: Link[];
}

/** The page's headings and links, fences skipped. */
function readPage(path: string): Page {
  const lines = readFileSync(path, "utf8").split("\n");
  const anchors = new Set<string>();
  const links: Link[] = [];
  let inFence = false;
  lines.forEach((line, i) => {
    if (/^(```|~~~)/.test(line)) inFence = !inFence;
    if (inFence) return;
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) anchors.add(slug(heading[1] ?? ""));
    for (const match of line.matchAll(/\]\(([^)\s]+)\)/g)) {
      const raw = match[1] ?? "";
      if (/^(https?:|mailto:)/.test(raw)) continue;
      const [target, anchor] = raw.split("#");
      links.push({ target: target ?? "", anchor: anchor ?? null, line: i + 1 });
    }
  });
  return { path, lines, anchors, links };
}

/** One docs tree: its pages by path, the index among them, and the root findings are spelled from. */
interface Tree {
  root: string;
  index: string;
  pages: Map<string, Page>;
}

function readTree(root: string, docs: string, extraPages: string[] = []): Tree {
  const paths = [...pagesUnder(docs), ...extraPages];
  return {
    root,
    index: join(docs, "README.md"),
    pages: new Map(paths.map((path) => [path, readPage(path)])),
  };
}

/** The docs pages the index does not link, repository-relative. */
function unlinkedPages(tree: Tree): string[] {
  const index = tree.pages.get(tree.index);
  if (index === undefined) throw new Error(`${tree.index} is missing`);
  const linked = new Set(index.links.map((link) => resolve(dirname(tree.index), link.target)));
  return [...tree.pages.keys()]
    .filter((page) => page !== tree.index && page.startsWith(dirname(tree.index)))
    .filter((page) => !linked.has(page))
    .map((page) => relative(tree.root, page));
}

function entryExists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Why one link is broken, or null when its file and heading both exist. */
function brokenReason(tree: Tree, page: Page, link: Link): string | null {
  const file = link.target === "" ? page.path : resolve(dirname(page.path), link.target);
  if (!entryExists(file)) return "no such file";
  if (link.anchor === null || !file.endsWith(".md")) return null;
  const target = tree.pages.get(file) ?? readPage(file);
  return target.anchors.has(link.anchor) ? null : "no such heading";
}

/** Every relative link whose file or heading does not exist, one line each. */
function brokenLinks(tree: Tree): string[] {
  const broken: string[] = [];
  for (const page of tree.pages.values()) {
    for (const link of page.links) {
      const reason = brokenReason(tree, page, link);
      if (reason === null) continue;
      const anchor = link.anchor === null ? "" : `#${link.anchor}`;
      broken.push(
        `${relative(tree.root, page.path)}:${link.line} -> ${link.target}${anchor} (${reason})`,
      );
    }
  }
  return broken;
}

/** Every table cell over the cap, separator rows and fences skipped. */
function wideCells(tree: Tree, cap: number): string[] {
  const wide: string[] = [];
  for (const page of tree.pages.values()) {
    let inFence = false;
    page.lines.forEach((line, i) => {
      if (/^(```|~~~)/.test(line)) inFence = !inFence;
      if (inFence || !line.startsWith("|") || /^\|[\s:|-]+\|$/.test(line)) return;
      for (const cell of line.split(/(?<!\\)\|/).slice(1, -1)) {
        if (cell.trim().length > cap) {
          wide.push(`${relative(tree.root, page.path)}:${i + 1}: ${cell.trim().length} characters`);
        }
      }
    });
  }
  return wide;
}

const TREE = readTree(PROJECT_ROOT, DOCS, [join(PROJECT_ROOT, "README.md")]);

test("every docs page is linked from the index", () => {
  expect(unlinkedPages(TREE)).toEqual([]);
});

test("every relative link in the docs and the README resolves, anchor included", () => {
  expect(brokenLinks(TREE)).toEqual([]);
});

test(`no table cell is wider than ${CELL_CAP} characters`, () => {
  expect(wideCells(TREE, CELL_CAP)).toEqual([]);
});

// Negative control: a tree that breaks each rule once, through the same functions the three
// checks above run, so a green run means the checks can see.
test("the three checks each fail on a tree that breaks their rule", () => {
  const root = tempDir("docs-tree-");
  const docs = join(root, "docs");
  mkdirSync(join(docs, "use"), { recursive: true });
  writeFileSync(join(docs, "README.md"), "# Index\n\n[Commands](use/commands.md#commands)\n");
  writeFileSync(
    join(docs, "use", "commands.md"),
    [
      "# Commands",
      "",
      "See [health](health.md) and [color](#colour).",
      "",
      "| Flag | Effect |",
      "| ---- | ------ |",
      `| \`--x\` | ${"x".repeat(CELL_CAP + 1)} |`,
      "",
      "## Color",
    ].join("\n"),
  );
  writeFileSync(join(docs, "use", "health.md"), "# Health\n");
  const tree = readTree(root, docs);
  expect(unlinkedPages(tree)).toEqual(["docs/use/health.md"]);
  expect(brokenLinks(tree)).toEqual(["docs/use/commands.md:3 -> #colour (no such heading)"]);
  expect(wideCells(tree, CELL_CAP)).toEqual([`docs/use/commands.md:7: ${CELL_CAP + 1} characters`]);
});
