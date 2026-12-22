// The copilot-env MCP server in grok's config.toml. What would drift silently: the table landing
// without the `${PATH}` env grok expands (a gh-cli credential then finds no gh), or the take-back
// rewriting a user's other `[mcp_servers.*]` tables or an unparseable file.
import { delimiter, dirname, join } from "node:path";
import { saveGrokToml } from "../../../src/harness/grok/config.ts";
import { GROK_MCP_FILE } from "../../../src/harness/grok/mcp_registration.ts";
import {
  DOLLAR_BRACE_PATH,
  managedMcpEntry,
  resolveExecutablePath,
  serverPathEnv,
} from "../../../src/harness/wiring/mcp_entry.ts";
import {
  settleTomlMcpServers,
  tomlMcpRegistrar,
} from "../../../src/harness/wiring/mcp_toml_file.ts";
import { parseToml, stringifyToml } from "../../../src/lib/text/toml.ts";
import { envSnapshot, isolateAgentHomes } from "../../helpers/env.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";
import {
  expectRedactedRemovalPreview,
  expectRemovalRows,
  SECRET_ENV_VALUE,
} from "../mcp_registrar.ts";

const restoreEnv = envSnapshot();
let dir = "";

function fresh(): void {
  restoreEnv();
  dir = removeDir(dir);
  dir = isolateAgentHomes("copilot-grok-mcp-").dir;
}

/** The table this checkout writes for grok: gh's directory in front of `${PATH}` where gh is seen. */
function ours(): Record<string, unknown> {
  return { ...managedMcpEntry(resolveExecutablePath("gh"), DOLLAR_BRACE_PATH) };
}

const OTHER = { command: "npx", args: ["-y", "other-server"] };

test("grok's table puts gh's directory in front of grok's dollar-brace PATH expansion", () => {
  fresh();
  // The client's own expansion, under a gh the judge is told about, so no machine decides.
  const gh = join(process.platform === "win32" ? "C:\\tools\\gh" : "/opt/homebrew/bin", "gh");
  expect(managedMcpEntry(gh, GROK_MCP_FILE.client.pathExpansion).env).toEqual({
    PATH: `${dirname(gh)}${delimiter}\${PATH}`,
  });
  // The settle over a document lands the same table under the machine's gh.
  const doc: Record<string, unknown> = {};
  expect(settleTomlMcpServers(doc, true, GROK_MCP_FILE)).toEqual({
    status: "absent",
    changed: true,
  });
  const table = (doc.mcp_servers as Record<string, Record<string, unknown>>)["copilot-env"] ?? {};
  expect(table.env).toEqual(serverPathEnv(resolveExecutablePath("gh"), DOLLAR_BRACE_PATH));
});

/** The rows every registrar passes alike, in grok's spelling. */
function fixture() {
  return {
    fresh,
    registrar: () => {
      const registrar = tomlMcpRegistrar(GROK_MCP_FILE, saveGrokToml);
      expect(registrar.path()).toBe(join(dir, ".grok", "config.toml"));
      return registrar;
    },
    oursBesideTheirs: {
      models: { default: "x" },
      mcp_servers: { other: OTHER, "copilot-env": ours() },
    },
    theirsAlone: { models: { default: "x" }, mcp_servers: { other: OTHER } },
    foreign: { mcp_servers: { "copilot-env": { command: "npx", args: ["someone-elses-server"] } } },
    containerNotTable: { mcp_servers: [{ command: "other" }] },
    broken: "[mcp_servers\nbroken",
    oursWithSecretEnv: {
      mcp_servers: {
        other: OTHER,
        "copilot-env": {
          ...ours(),
          env: {
            ...(ours().env as Record<string, string> | undefined),
            HTTPS_PROXY: SECRET_ENV_VALUE,
          },
        },
      },
    },
    secretLeaf: "mcp_servers.copilot-env.env.HTTPS_PROXY",
    serialize: stringifyToml,
    parse: parseToml,
  };
}

test("the registrar over config.toml in the isolated grok home: inspect and remove take only ours and leave a user's table, a foreign entry, and an unparseable file", () => {
  expectRemovalRows(fixture());
});

// What would drift silently: grokSecretLeaves dropping the MCP env leaves, so a dry run prints a
// user's proxy credential.
test("a previewed take-back prints a user's env key on our grok table redacted", async () => {
  await expectRedactedRemovalPreview(fixture());
});
