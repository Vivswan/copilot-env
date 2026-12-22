// The copilot-env MCP server in agy's own mcp_config.json. What would drift silently: the file
// landing beside agy's CLI settings instead of under `.gemini/config`, a user's own servers or an
// unparseable file rewritten, or a file of ours left as a lone `{}` after the take-back.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  ANTIGRAVITY_MCP_FILE,
  antigravityMcpRegistrar,
} from "../../../src/harness/antigravity/mcp_registration.ts";
import { managedMcpEntry, resolveExecutablePath } from "../../../src/harness/wiring/mcp_entry.ts";
import { registerMcpJsonServer } from "../../../src/harness/wiring/mcp_json_file.ts";
import { envSnapshot, isolateAgentHomes } from "../../helpers/env.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";

const restoreEnv = envSnapshot();
let dir = "";

/** A fresh user home; a case that runs several rows calls it once per row. */
function fresh(): void {
  restoreEnv();
  dir = removeDir(dir);
  dir = isolateAgentHomes("copilot-agy-mcp-").dir;
}

/** agy's documented global MCP config under the user home (https://antigravity.google/docs/mcp/),
 *  spelled here as the external contract, apart from the CLI's own settings directory. */
function documentedPath(): string {
  return join(dir, ".gemini", "config", "mcp_config.json");
}

function readDoc(): Record<string, unknown> {
  return JSON.parse(readFileSync(documentedPath(), "utf8")) as Record<string, unknown>;
}

function writeDoc(doc: Record<string, unknown>): void {
  mkdirSync(dirname(documentedPath()), { recursive: true });
  writeFileSync(documentedPath(), `${JSON.stringify(doc)}\n`);
}

/** The entry this checkout writes for agy: the record alone, no PATH env. */
function ours(): Record<string, unknown> {
  return { ...managedMcpEntry(resolveExecutablePath("gh"), null) };
}

const OTHER_SERVER = { command: "x", args: [] };

test("register creates the file at agy's documented path with its directory, or lands beside a user's servers; a second run rewrites nothing", () => {
  const rows: { existing: Record<string, unknown> | null; doc: Record<string, unknown> }[] = [
    { existing: null, doc: { mcpServers: { "copilot-env": ours() } } },
    {
      existing: { mcpServers: { other: OTHER_SERVER }, theirs: 1 },
      doc: { mcpServers: { other: OTHER_SERVER, "copilot-env": ours() }, theirs: 1 },
    },
  ];
  for (const { existing, doc } of rows) {
    fresh();
    if (existing !== null) writeDoc(existing);
    expect({ existing, registered: registerMcpJsonServer(ANTIGRAVITY_MCP_FILE) }).toEqual({
      existing,
      registered: true,
    });
    expect({ existing, doc: readDoc() }).toEqual({ existing, doc });
    expect(antigravityMcpRegistrar().path()).toBe(documentedPath());
    const before = statSync(documentedPath()).mtimeMs;
    expect(registerMcpJsonServer(ANTIGRAVITY_MCP_FILE)).toBe(true);
    expect(statSync(documentedPath()).mtimeMs).toBe(before);
  }
});

test("register and remove act only on an entry that is ours: foreign and malformed stay byte for byte, and the registrar says which", () => {
  const foreign = { command: "npx", args: ["someone-elses-server"] };
  const rows: { state: string; raw: string; status: string; outcome: string }[] = [
    {
      state: "foreign entry",
      raw: `${JSON.stringify({ mcpServers: { "copilot-env": foreign } })}\n`,
      status: "foreign",
      outcome: "foreign",
    },
    { state: "malformed file", raw: "{ not json", status: "unreadable", outcome: "failed" },
  ];
  for (const { state, raw, status, outcome } of rows) {
    fresh();
    mkdirSync(dirname(documentedPath()), { recursive: true });
    writeFileSync(documentedPath(), raw);
    const registrar = antigravityMcpRegistrar();
    expect({ state, registered: registerMcpJsonServer(ANTIGRAVITY_MCP_FILE) }).toEqual({
      state,
      registered: false,
    });
    expect({ state, status: registrar.inspect().status }).toEqual({ state, status });
    expect({ state, outcome: registrar.remove().outcome }).toEqual({ state, outcome });
    expect({ state, raw: readFileSync(documentedPath(), "utf8") }).toEqual({ state, raw });
  }
});

test("remove takes only ours out: the file goes when nothing else was in it, stays with a user's servers or keys, and is never created", () => {
  const rows: { setup: () => void; outcome: string; after: Record<string, unknown> | null }[] = [
    {
      setup: () => expect(registerMcpJsonServer(ANTIGRAVITY_MCP_FILE)).toBe(true),
      outcome: "removed",
      after: null,
    },
    {
      setup: () => writeDoc({ mcpServers: { "copilot-env": ours(), other: OTHER_SERVER } }),
      outcome: "removed",
      after: { mcpServers: { other: OTHER_SERVER } },
    },
    {
      setup: () => writeDoc({ mcpServers: { "copilot-env": ours() }, theirs: 1 }),
      outcome: "removed",
      after: { theirs: 1 },
    },
    { setup: () => {}, outcome: "absent", after: null },
  ];
  for (const { setup, outcome, after } of rows) {
    fresh();
    setup();
    const registrar = antigravityMcpRegistrar();
    expect(registrar.remove().outcome).toBe(outcome);
    expect(existsSync(documentedPath()) ? readDoc() : null).toEqual(after);
    expect(registrar.inspect().status).toBe("absent");
  }
});

// What would drift silently: the take-back of the last entry deleting a user's dotfiles link in
// place of the file behind it (POSIX only: a symlink on Windows needs elevation).
test.skipIf(process.platform === "win32")(
  "removing the last entry through a symlinked mcp_config.json keeps the link and empties the file behind it",
  () => {
    fresh();
    const target = join(dir, "dotfiles-mcp_config.json");
    writeFileSync(target, `${JSON.stringify({ mcpServers: { "copilot-env": ours() } })}\n`);
    mkdirSync(dirname(documentedPath()), { recursive: true });
    symlinkSync(target, documentedPath());
    expect(antigravityMcpRegistrar().remove().outcome).toBe("removed");
    expect(lstatSync(documentedPath()).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({});
  },
);

test("a mcpServers that is not an object reads as unreadable, is never registered into, and refuses the take-back", () => {
  fresh();
  const raw = `${JSON.stringify({ mcpServers: ["copilot-env"] })}\n`;
  mkdirSync(dirname(documentedPath()), { recursive: true });
  writeFileSync(documentedPath(), raw);
  const registrar = antigravityMcpRegistrar();
  expect(registrar.inspect().status).toBe("unreadable");
  expect(registerMcpJsonServer(ANTIGRAVITY_MCP_FILE)).toBe(false);
  expect(registrar.remove().outcome).toBe("failed");
  expect(readFileSync(documentedPath(), "utf8")).toBe(raw);
});
