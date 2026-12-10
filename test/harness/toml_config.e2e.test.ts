// The one TOML config reader every managed TOML site (Codex, Grok) reads through: the file's
// content decides the kind. What would drift silently: a blank-but-rejected file reading as
// absent, which lets a write path clobber a config that exists; the file's text quoted back in
// the parser's diagnostic (a credential's line among it); a filesystem error read as a missing file.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readTomlConfig, saveTomlConfig } from "../../src/harness/toml_config.ts";
import { withDryRun } from "../../src/lib/fs/dry_run.ts";
import { renderDryRun } from "../../src/lib/fs/dry_run_report.ts";
import { captureChannels } from "../helpers/output.ts";
import { expect, removeDir, tempDir, test } from "../helpers/testing.ts";

let dir = "";

test("readTomlConfig: missing and blank read as absent, key-less text as an empty ok document, anything the parser rejects as unparseable", () => {
  // The seed-a-default sites treat an absent read like a missing file, so only content with
  // nothing in it may read absent: a comment-only file is real user text, and an NBSP or lone CR
  // is trim()-blank but rejected by the parser; classifying either "absent" would let a write
  // path clobber a file that exists. One leading BOM is an encoding mark, not content, whatever
  // the parser's release does with it: alone it is blank, before TOML it is dropped.
  dir = tempDir("toml-read-");
  try {
    const path = join(dir, "config.toml");
    const cases: {
      name: string;
      content: string | null;
      kind: "absent" | "ok" | "unparseable";
      doc?: Record<string, unknown>;
    }[] = [
      { name: "missing", content: null, kind: "absent" },
      { name: "empty", content: "", kind: "absent" },
      { name: "whitespace only", content: "  \n\t\r\n", kind: "absent" },
      { name: "comment only", content: "# my notes\n# more notes\n", kind: "ok" },
      { name: "not TOML", content: 'command = "unbalanced\n', kind: "unparseable" },
      { name: "BOM only", content: "\ufeff", kind: "absent" },
      { name: "BOM before TOML", content: "\ufeffkey = 1\n", kind: "ok", doc: { key: 1 } },
      { name: "NBSP", content: "\u00a0", kind: "unparseable" },
      { name: "lone CR", content: "\r", kind: "unparseable" },
      { name: "CR between spaces", content: " \r ", kind: "unparseable" },
    ];
    for (const c of cases) {
      rmSync(path, { force: true });
      if (c.content !== null) writeFileSync(path, c.content);
      const read = readTomlConfig(path);
      if (c.kind === "unparseable") {
        expect([c.name, read.kind]).toEqual([c.name, "unparseable"]);
        if (read.kind === "unparseable") expect(read.error.length, c.name).toBeGreaterThan(0);
      } else {
        expect([c.name, read]).toEqual([
          c.name,
          c.kind === "absent" ? { kind: "absent" } : { kind: "ok", doc: c.doc ?? {} },
        ]);
      }
    }
    // Valid TOML reads as ok with the parsed document.
    writeFileSync(path, ['model_provider = "copilot-env"', "", "[t]", 'k = "v"', ""].join("\n"));
    const read = readTomlConfig(path);
    if (read.kind !== "ok") throw new Error("expected ok");
    expect(read.doc.model_provider).toBe("copilot-env");
    expect(read.doc.t).toEqual({ k: "v" });
  } finally {
    dir = removeDir(dir);
  }
});

// smol-toml's own message excerpts the source lines around the fault; the line before it, the
// faulty line itself, or the line after can be a credential's, under any quoting.
test("readTomlConfig: the parse diagnostic names the line and column and carries none of the file's text", () => {
  dir = tempDir("toml-read-");
  try {
    const path = join(dir, "config.toml");
    const token = "REVIEW_SENTINEL_TOKEN";
    const faults: { name: string; lines: string[]; at: string }[] = [
      {
        name: "a bearer above the fault",
        lines: ["[t]", `Authorization = "Bearer ${token}"`, "broken = ]"],
        at: "line 3",
      },
      {
        name: "a single-quoted key above the fault",
        lines: ["[model.x]", `api_key = '${token}'`, "broken = ]"],
        at: "line 3",
      },
      {
        name: "an unterminated value",
        lines: ["[model.x]", `api_key = "${token}`],
        at: "line 2",
      },
      {
        name: "an escaped quote inside the value",
        lines: ["[model.x]", `api_key = "${token}\\" = ]`],
        at: "line 2",
      },
    ];
    for (const fault of faults) {
      writeFileSync(path, `${fault.lines.join("\n")}\n`);
      const read = readTomlConfig(path);
      expect(read.kind, fault.name).toBe("unparseable");
      if (read.kind !== "unparseable") continue;
      expect(read.error, fault.name).toContain(fault.at);
      expect(read.error, fault.name).toMatch(/^invalid TOML at line \d+, column \d+$/);
      expect(read.error, fault.name).not.toContain(token);
    }
  } finally {
    dir = removeDir(dir);
  }
});

test("readTomlConfig: a non-ENOENT filesystem error throws raw instead of reading as absent", () => {
  dir = tempDir("toml-read-");
  try {
    const asDir = join(dir, "config.toml");
    mkdirSync(asDir); // reading a directory raises EISDIR, never ENOENT
    let thrown: unknown;
    try {
      readTomlConfig(asDir);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    // Raw fs error, not ENOENT and not one of the wrapped call-site messages.
    expect((thrown as NodeJS.ErrnoException).code).toBe("EISDIR");
    expect((thrown as Error).message).not.toMatch(/valid TOML/);
  } finally {
    dir = removeDir(dir);
  }
});

// What would drift silently: a save of the bytes the file already holds reading `rewritten` in
// the real run while the dry run's plan reads `unchanged` of it (seen live on a second
// `agent profile sync --grok`), or the equal save skipped under the plan, which then could not
// name the file.
test("saveTomlConfig: a file already holding the rendered bytes is not written and the ledger says unchanged; other bytes are written and say rewritten; the dry run's plan says unchanged of the equal save", async () => {
  dir = tempDir("toml-save-");
  try {
    const path = join(dir, "config.toml");
    const text = '[t]\nk = "v"\n';
    writeFileSync(path, text);
    const same = await captureChannels(
      () => saveTomlConfig(path, { t: { k: "v" } }, text, () => [], "the detail"),
      { writeReports: true },
    );
    expect(same.stderr).toContain(`unchanged -> ${path} (the detail)`);
    expect(readFileSync(path, "utf8")).toBe(text);
    const changed = '[t]\nk = "w"\n';
    const other = await captureChannels(
      () => saveTomlConfig(path, { t: { k: "w" } }, changed, () => [], "the detail"),
      { writeReports: true },
    );
    expect(other.stderr).toContain(`rewritten -> ${path} (the detail)`);
    expect(readFileSync(path, "utf8")).toBe(changed);
    const run = await withDryRun(async () => {
      saveTomlConfig(path, { t: { k: "w" } }, changed, () => []);
    });
    if (run.status === "failed") throw run.error;
    expect(renderDryRun(run.changes)).toEqual([`unchanged ${path}`]);
  } finally {
    dir = removeDir(dir);
  }
});
