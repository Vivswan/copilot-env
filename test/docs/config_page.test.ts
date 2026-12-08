// The configuration page's key tables are hand-written, so a new registry key needs its row
// added by hand, a changed default needs its Default cell moved, and a reworded describe needs
// its Effect cell retyped; this is where any omission fails. A key with no built-in default has
// nothing to render in its Default cell, so the page says what unset means there; a key that gains
// a default leaves PROSE_DEFAULT_KEYS and gets the value in its cell. A default too long for a
// table row sits in a bullet under the table instead, and its cell says DEFAULT_BELOW.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_ROOT } from "../../src/lib/self/root.ts";
import {
  CONFIG_REGISTRY,
  type ConfigValue,
  configDefaultValue,
} from "../../src/store/config_registry.ts";
import { formatConfigValue } from "../../src/store/env_config.ts";
import { expect, test } from "../helpers/testing.ts";

/** Keys whose Default cell is prose instead of a value: allowed ONLY for a key with no built-in default. */
const PROSE_DEFAULT_KEYS: readonly string[] = [
  "cost.credits-target",
  "daemon.version",
  "probe.claude-model",
  "probe.codex-model",
  "proxy.claude-auto-model",
  "update.cooldown",
];

/** What a Default cell says when the value sits in the key's `- **\`<key>\` default:** ` bullet instead. */
const DEFAULT_BELOW = "below";

interface DocsRow {
  key: string;
  defaultCell: string;
  effectCell: string;
}

function cells(line: string): string[] {
  return line
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim());
}

/** Every row of every `| Key | ... | Default | Effect |` table on the page, one key per row. Only
 *  a row's FIRST cell names the key (a key echoed in a description cell is not a row). */
function configTableRows(page: string): DocsRow[] {
  const rows: DocsRow[] = [];
  const lines = page.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const header = cells(lines[i] ?? "");
    if (header[0] !== "Key") continue;
    const defaultColumn = header.indexOf("Default");
    const effectColumn = header.indexOf("Effect");
    expect(defaultColumn, `table at line ${i + 1} has no Default column`).toBeGreaterThan(0);
    expect(effectColumn, `table at line ${i + 1} has no Effect column`).toBeGreaterThan(0);
    for (let j = i + 2; j < lines.length && lines[j]?.startsWith("|"); j++) {
      const row = cells(lines[j] ?? "");
      const key = /^`([^`]+)`$/.exec(row[0] ?? "")?.[1];
      expect(key, `row at line ${j + 1} names no single key`).toBeDefined();
      rows.push({
        key: key ?? "",
        defaultCell: row[defaultColumn] ?? "",
        effectCell: row[effectColumn] ?? "",
      });
    }
  }
  return rows;
}

const page = readFileSync(join(PROJECT_ROOT, "docs", "reference", "configuration.md"), "utf8");
const docsRows = configTableRows(page);

/** The default the page shows for a key: its Default cell, or for a DEFAULT_BELOW cell the text of
 *  the key's one default bullet. Undefined when that bullet is missing or written twice. */
function shownDefault(key: string, defaultCell: string): string | undefined {
  if (defaultCell !== DEFAULT_BELOW) return defaultCell;
  const lead = `- **\`${key}\` default:** `;
  const bullets = page.split("\n").filter((line) => line.startsWith(lead));
  return bullets.length === 1 ? bullets[0]?.slice(lead.length) : undefined;
}

test("the docs/reference/configuration.md key rows are exactly the CONFIG_REGISTRY keys", () => {
  const rowKeys = docsRows.map((row) => row.key).sort();
  const registryKeys = CONFIG_REGISTRY.map((def) => def.key).sort();
  expect(rowKeys).toEqual(registryKeys);
});

test("every Default cell, or the bullet it points at, is the registry's default as `agent config` renders it", () => {
  const defaults = new Map<string, ConfigValue | undefined>(
    CONFIG_REGISTRY.map((def) => [def.key, configDefaultValue(def)]),
  );
  const unsetKeys = [...defaults].filter(([, value]) => value === undefined).map(([key]) => key);
  // Prose is allowed exactly where the registry has no value to render.
  expect([...PROSE_DEFAULT_KEYS].sort()).toEqual(unsetKeys.sort());

  const drift: string[] = [];
  for (const { key, defaultCell } of docsRows) {
    const value = defaults.get(key);
    if (value === undefined) continue;

    const expected = `\`${formatConfigValue(value)}\``;
    const shown = shownDefault(key, defaultCell);

    // The cell or bullet is the rendered value in backticks, optionally followed by ONE parenthetical
    // gloss that names no value: `604800` (7 days). A second backticked value anywhere is drift.
    if (shown?.replace(/ \([^`()]*\)$/, "") !== expected) {
      drift.push(
        `${key}: docs cell ${defaultCell} shows ${shown ?? "no single default bullet"}, registry default ${expected}`,
      );
    }
  }
  expect(drift).toEqual([]);
});

test("every Effect cell is the key's describe text verbatim, as `agent config` prints it", () => {
  const drift: string[] = [];
  for (const { key, effectCell } of docsRows) {
    const describe = CONFIG_REGISTRY.find((def) => def.key === key)?.describe;
    if (effectCell !== describe) {
      drift.push(`${key}: docs cell "${effectCell}", registry "${describe}"`);
    }
  }
  expect(drift).toEqual([]);
});
