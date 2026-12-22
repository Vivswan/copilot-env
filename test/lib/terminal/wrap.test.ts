import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_ROOT } from "../../../src/lib/self/root.ts";
import { statusPaint } from "../../../src/lib/terminal/ansi.ts";
import { keyValueLine, terminalWidth, wrapLine } from "../../../src/lib/terminal/wrap.ts";
import { withColumns } from "../../helpers/columns.ts";
import { expect, test } from "../../helpers/testing.ts";

test("terminalWidth takes a TTY's own size over COLUMNS, and COLUMNS only for a pipe", async () => {
  const stub = (key: "isTTY" | "columns", value: boolean | number): void => {
    Object.defineProperty(process.stdout, key, { value, configurable: true });
  };
  const isTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const columns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
  try {
    stub("isTTY", true);
    stub("columns", 100);
    expect(await withColumns(200, () => terminalWidth())).toBe(100);
    stub("isTTY", false);
    expect(await withColumns(100, () => terminalWidth())).toBe(100);
    // The unset case is the test process's own state: node_env.ts removes COLUMNS, and withColumns
    // put it back to unset.
    expect(process.env.COLUMNS).toBeUndefined();
    expect(terminalWidth()).toBeNull();
  } finally {
    for (const [key, desc] of [
      ["isTTY", isTTY],
      ["columns", columns],
    ] as const) {
      if (desc === undefined) delete (process.stdout as unknown as Record<string, unknown>)[key];
      else Object.defineProperty(process.stdout, key, desc);
    }
  }
});

test("wrapLine breaks at word boundaries under the indent with a hanging continuation, and never off a TTY", () => {
  const text =
    "copilot-developer-sandbox on Proxy: 400 Personal Access Tokens are not supported for this endpoint";
  // 2 + 98 columns: a line that fills the width exactly stays whole.
  expect(wrapLine(text, 100, "  ", "    ")).toEqual([`  ${text}`]);
  expect(wrapLine(text, 99, "  ", "    ")).toEqual([
    "  copilot-developer-sandbox on Proxy: 400 Personal Access Tokens are not supported for this",
    "    endpoint",
  ]);
  // The first line is measured under its own indent, not the hang: the identity fills it whole.
  expect(wrapLine(text, 27, "  ", "    ")).toEqual([
    "  copilot-developer-sandbox",
    "    on Proxy: 400 Personal",
    "    Access Tokens are not",
    "    supported for this",
    "    endpoint",
  ]);
  expect(wrapLine(text, null, "  ", "    ")).toEqual([`  ${text}`]);
});

test("keyValueLine paints the key cyan and the status word in its tone, case-insensitively, and nothing without color", () => {
  const esc = String.fromCharCode(27);
  expect(keyValueLine("Claude registration", "not registered", true)).toBe(
    `${esc}[36mClaude registration${esc}[39m: ${esc}[33mnot registered${esc}[39m`,
  );
  expect(keyValueLine("claude.wire-mcp", "true (default)", true)).toBe(
    `${esc}[36mclaude.wire-mcp${esc}[39m: true (default)`,
  );
  expect(statusPaint("Stopped", true)).toBe(`${esc}[2mStopped${esc}[22m`);
  expect(statusPaint("registered (current)", true)).toBe(
    `${esc}[32mregistered (current)${esc}[39m`,
  );
  expect(keyValueLine("Claude registration", "not registered", false)).toBe(
    "Claude registration: not registered",
  );
});

// Every column measurement in the process shares one string-width: the repository measures with
// it, and wrap-ansi wraps and cli-truncate cuts and elides with the copy they resolve, the 9.0.0
// line that package.json's override hands them. Two copies disagree on a grapheme here and there (a
// Devanagari cluster measured 23 columns in 9.0.0 and 22 in 8.3.0), so a cut lands a column past
// its budget. A dropped override or a bump of the direct dependency alone re-splits them silently;
// the lockfile says whether it did.
test("bun.lock resolves string-width once, so the width the repository measures is the width wrap-ansi wraps and cli-truncate cuts at", () => {
  const lock = Bun.JSONC.parse(readFileSync(join(PROJECT_ROOT, "bun.lock"), "utf8")) as {
    packages: Record<string, unknown>;
  };
  const names = Object.keys(lock.packages);
  // The control: the direct dependency's own entry is among the packages read.
  expect(names).toContain("string-width");
  // A nested entry (`wrap-ansi/string-width`) is a second copy.
  expect(names.filter((name) => name.endsWith("/string-width"))).toEqual([]);
});
