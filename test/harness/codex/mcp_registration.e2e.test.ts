// The copilot-env MCP server in Codex's config.toml. What would drift silently: the table landing
// with a PATH env Codex would take literally, the take-back rewriting a user's other
// `[mcp_servers.*]` tables or an unparseable file, or an emptied table left behind.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getHostLocalCodexHome } from "../../../src/harness/codex/host_farm.ts";
import { CODEX_MCP_FILE, codexMcpRegistrar } from "../../../src/harness/codex/mcp_registration.ts";
import {
  type McpRemoval,
  managedMcpEntry,
  resolveExecutablePath,
} from "../../../src/harness/wiring/mcp_entry.ts";
import { settleTomlMcpServers } from "../../../src/harness/wiring/mcp_toml_file.ts";
import { parseToml, stringifyToml } from "../../../src/lib/text/toml.ts";
import { CopilotEnvConfig } from "../../../src/store/env_config.ts";
import { envSnapshot, isolateAgentHomes } from "../../helpers/env.ts";
import { captureChannelsSync } from "../../helpers/output.ts";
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
  dir = isolateAgentHomes("copilot-codex-mcp-").dir;
}

/** The table this checkout writes for Codex: the record alone, no PATH env. */
function ours(): Record<string, unknown> {
  return { ...managedMcpEntry(resolveExecutablePath("gh"), null) };
}

const OTHER = { command: "npx", args: ["-y", "other-server"] };

test("settle lands the table without a PATH env over an absent slot, keeps a current one, takes only ours out with the table gone when emptied, and leaves a table that is not a table", () => {
  fresh();
  const doc: Record<string, unknown> = { model: "gpt-6", mcp_servers: { other: OTHER } };
  expect(settleTomlMcpServers(doc, true, CODEX_MCP_FILE)).toEqual({
    status: "absent",
    changed: true,
  });
  expect(doc).toEqual({ model: "gpt-6", mcp_servers: { other: OTHER, "copilot-env": ours() } });
  const table = (doc.mcp_servers as Record<string, Record<string, unknown>>)["copilot-env"] ?? {};
  expect(table.env).toBeUndefined();
  expect(settleTomlMcpServers(doc, true, CODEX_MCP_FILE)).toEqual({
    status: "ours-current",
    changed: false,
  });
  expect(settleTomlMcpServers(doc, false, CODEX_MCP_FILE)).toEqual({
    status: "ours-current",
    changed: true,
  });
  expect(doc).toEqual({ model: "gpt-6", mcp_servers: { other: OTHER } });

  const alone: Record<string, unknown> = { mcp_servers: { "copilot-env": ours() } };
  expect(settleTomlMcpServers(alone, false, CODEX_MCP_FILE).changed).toBe(true);
  expect(alone).toEqual({});

  // A hand-edit that made the table an array keeps every entry it holds: nothing is written over it.
  const arrayed: Record<string, unknown> = { mcp_servers: [{ command: "other" }] };
  expect(settleTomlMcpServers(arrayed, true, CODEX_MCP_FILE)).toEqual({
    status: "unreadable",
    changed: false,
  });
  expect(arrayed).toEqual({ mcp_servers: [{ command: "other" }] });
});

// What would drift silently: `agent mcp --remove` cleaning the host-farm copy and leaving the plain
// home's table behind, which a plain `codex` outside the launcher still spawns.
test("remove sweeps every known Codex home: the plain home and a host-farm copy both lose the table", () => {
  fresh();
  new CopilotEnvConfig().set({ "codex.host": true });
  const homes = [join(dir, ".codex"), getHostLocalCodexHome()];
  const before = { model: "gpt-6", mcp_servers: { other: OTHER, "copilot-env": ours() } };
  for (const home of homes) {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.toml"), stringifyToml(before));
  }

  expect(codexMcpRegistrar().remove().outcome).toBe("removed");

  for (const home of homes) {
    expect(parseToml(readFileSync(join(home, "config.toml"), "utf8"))).toEqual({
      model: "gpt-6",
      mcp_servers: { other: OTHER },
    });
  }
  // Absent is judged at the effective file: the farm's here, the plain home's on Windows, where
  // `codex.host` is forced off.
  expect(codexMcpRegistrar().remove()).toEqual({ outcome: "absent", path: CODEX_MCP_FILE.path() });

  // A foreign entry in the plain home alone: the outcome names THAT file, not the effective home's.
  const plain = join(dir, ".codex", "config.toml");
  writeFileSync(
    plain,
    stringifyToml({ mcp_servers: { "copilot-env": { command: "someone-else", args: [] } } }),
  );
  expect(codexMcpRegistrar().remove()).toEqual({ outcome: "foreign", path: plain });
});

// What would drift silently: a hosts directory the sweep cannot list reported as "nothing of ours
// in Codex" while the table stands in a home behind it. uninstall warns in that state too.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a sweep that cannot list the hosts directory fails and says so",
  () => {
    fresh();
    new CopilotEnvConfig().set({ "codex.host": true });
    const hostsDir = dirname(getHostLocalCodexHome());
    const hidden = join(hostsDir, "old-host");
    mkdirSync(hidden, { recursive: true });
    const raw = stringifyToml({ mcp_servers: { "copilot-env": ours() } });
    writeFileSync(join(hidden, "config.toml"), raw);
    chmodSync(hostsDir, 0o000);
    try {
      const seen: McpRemoval[] = [];
      const { stderr } = captureChannelsSync(() => {
        seen.push(codexMcpRegistrar().remove());
      });
      expect(seen[0]?.outcome).toBe("failed");
      expect(stderr).toContain("not every Codex home could be listed");
    } finally {
      chmodSync(hostsDir, 0o755);
    }
    expect(readFileSync(join(hidden, "config.toml"), "utf8")).toBe(raw);
  },
);

/** The rows every registrar passes alike, in Codex's spelling. */
function fixture() {
  return {
    fresh,
    registrar: () => {
      const registrar = codexMcpRegistrar();
      expect(registrar.path()).toBe(join(dir, ".codex", "config.toml"));
      return registrar;
    },
    oursBesideTheirs: { model: "gpt-6", mcp_servers: { other: OTHER, "copilot-env": ours() } },
    theirsAlone: { model: "gpt-6", mcp_servers: { other: OTHER } },
    foreign: { mcp_servers: { "copilot-env": { command: "npx", args: ["someone-elses-server"] } } },
    containerNotTable: { mcp_servers: [{ command: "other" }] },
    broken: "[mcp_servers\nbroken",
    oursWithSecretEnv: {
      mcp_servers: {
        other: OTHER,
        "copilot-env": { ...ours(), env: { HTTPS_PROXY: SECRET_ENV_VALUE } },
      },
    },
    secretLeaf: "mcp_servers.copilot-env.env.HTTPS_PROXY",
    serialize: stringifyToml,
    parse: parseToml,
  };
}

test("the registrar over config.toml in the isolated Codex home: inspect and remove take only ours and leave a user's table, a foreign entry, and an unparseable file", () => {
  expectRemovalRows(fixture());
});

// What would drift silently: the Codex saver dropping the MCP env leaves from its secrets, so a
// dry run prints a user's proxy credential.
test("a previewed take-back prints a user's env key on our Codex table redacted", async () => {
  await expectRedactedRemovalPreview(fixture());
});
