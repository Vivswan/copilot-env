// The take-back rows every registrar over a client's own config file must pass alike. What would
// drift silently: one client's take-back rewriting a user's own server or a file it could not
// parse, or creating the file it meant to clean.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { McpRegistrar } from "../../src/harness/wiring/mcp_entry.ts";
import { withDryRun } from "../../src/lib/fs/dry_run.ts";
import { renderDryRun } from "../../src/lib/fs/dry_run_report.ts";
import { expect } from "../helpers/testing.ts";

/** A user's env value on our entry, a credential inside: what a preview must never print. */
export const SECRET_ENV_VALUE = "http://user:s3cretpw@proxy.example";

/** One client's file and documents, in the client's own serialization. */
export interface RemovalFixture {
  /** A fresh home, so each row starts from nothing; the registrar's `path()` names the file in it. */
  fresh(): void;

  /** The registrar under test, over the fresh home. */
  registrar(): McpRegistrar;

  /** Ours beside a user's own server. */
  oursBesideTheirs: Record<string, unknown>;

  /** The same document without ours. */
  theirsAlone: Record<string, unknown>;

  /** A foreign entry under our name, as a whole document. */
  foreign: Record<string, unknown>;

  /** A text the registrar's reader refuses: a TOML syntax error, or JSONC for OpenCode, which copilot-env never rewrites. */
  broken: string;

  /** A document whose server container is not a table (a hand-edit): read as unreadable, left as it is. */
  containerNotTable: Record<string, unknown>;

  /** Ours with `HTTPS_PROXY: SECRET_ENV_VALUE` in the client's env spelling, beside a user's server. */
  oursWithSecretEnv: Record<string, unknown>;

  /** The dotted leaf the preview prints for that key. */
  secretLeaf: string;

  /** The document as the fixture writes the file. */
  serialize(doc: Record<string, unknown>): string;

  /** The fixture's own parse of the file text, to compare documents. */
  parse(text: string): Record<string, unknown>;
}

type Row = {
  state: string;
  raw: string | null;
  status: string;
  outcome: string;
  after: Record<string, unknown> | string | null;
};

/** The file as a row reads it: null when absent, its text where the row expects text, else its document. */
function observed(fx: RemovalFixture, path: string, asText: boolean): Row["after"] {
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  return asText ? text : fx.parse(text);
}

/** inspect and remove over the file in four states; then a take-back over no file and over a file
 *  with nothing of ours, which creates and changes nothing. */
export function expectRemovalRows(fx: RemovalFixture): void {
  const rows: Row[] = [
    { state: "no file", raw: null, status: "absent", outcome: "absent", after: null },
    {
      state: "ours beside theirs",
      raw: fx.serialize(fx.oursBesideTheirs),
      status: "ours-current",
      outcome: "removed",
      after: fx.theirsAlone,
    },
    {
      state: "foreign",
      raw: fx.serialize(fx.foreign),
      status: "foreign",
      outcome: "foreign",
      after: fx.foreign,
    },
    { state: "broken", raw: fx.broken, status: "unreadable", outcome: "failed", after: fx.broken },
    {
      state: "container not a table",
      raw: fx.serialize(fx.containerNotTable),
      status: "unreadable",
      outcome: "failed",
      after: fx.containerNotTable,
    },
  ];
  for (const row of rows) {
    fx.fresh();
    const registrar = fx.registrar();
    const path = registrar.path();
    if (row.raw !== null) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, row.raw);
    }
    expect({ state: row.state, status: registrar.inspect().status }).toEqual({
      state: row.state,
      status: row.status,
    });
    expect({ state: row.state, outcome: registrar.remove().outcome }).toEqual({
      state: row.state,
      outcome: row.outcome,
    });
    const after = observed(fx, path, typeof row.after === "string");
    expect({ state: row.state, after }).toEqual({ state: row.state, after: row.after });
  }

  fx.fresh();
  const registrar = fx.registrar();
  expect(registrar.remove()).toEqual({ outcome: "absent", path: registrar.path() });
  expect(existsSync(registrar.path())).toBe(false);
  mkdirSync(dirname(registrar.path()), { recursive: true });
  writeFileSync(registrar.path(), fx.serialize(fx.theirsAlone));
  expect(registrar.remove().outcome).toBe("absent");
  expect(fx.parse(readFileSync(registrar.path(), "utf8"))).toEqual(fx.theirsAlone);
}

/** A take-back previewed under a dry run prints a user's env key on our entry redacted, never its
 *  value, and writes nothing. */
export async function expectRedactedRemovalPreview(fx: RemovalFixture): Promise<void> {
  fx.fresh();
  const registrar = fx.registrar();
  const path = registrar.path();
  mkdirSync(dirname(path), { recursive: true });
  const raw = fx.serialize(fx.oursWithSecretEnv);
  writeFileSync(path, raw);
  const run = await withDryRun(() => Promise.resolve(registrar.remove()));
  if (run.status === "failed") throw run.error;
  const rendered = renderDryRun(run.changes).join("\n");
  expect(rendered).toContain(fx.secretLeaf);
  expect(rendered).toContain("<redacted>");
  expect(rendered).not.toContain("s3cretpw");
  expect(readFileSync(path, "utf8")).toBe(raw);
}
