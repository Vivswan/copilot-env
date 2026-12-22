// `agent mcp` at the command boundary, over every managed agent's own file. What would drift
// silently: one agent's unreadable file ending the take-back for the agents after it (the keys
// already stored, their registrations left), or the report claiming a removal that never happened.
import { afterEach } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runMcp } from "../../../src/commands/agents/mcp.ts";
import {
  ANTIGRAVITY_MCP_FILE,
  antigravityMcpConfigPath,
} from "../../../src/harness/antigravity/mcp_registration.ts";
import { HARNESS_IDS, wireMcpKey } from "../../../src/harness/harness.ts";
import { registerMcpJsonServer } from "../../../src/harness/wiring/mcp_json_file.ts";
import { CopilotEnvConfig } from "../../../src/store/env_config.ts";
import { envSnapshot, isolateAgentHomes } from "../../helpers/env.ts";
import { captureChannels } from "../../helpers/output.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";

const restoreEnv = envSnapshot();
let dir = "";

afterEach(() => {
  restoreEnv();
  dir = removeDir(dir);
});

test("--remove stores every key, then takes each agent in turn: a directory at Codex's config.toml is that agent's row, Antigravity's entry after it still goes, and the report names what happened where", async () => {
  const homes = isolateAgentHomes("copilot-mcp-cmd-");
  dir = homes.dir;
  mkdirSync(join(homes.codexHome, "config.toml"), { recursive: true });
  expect(registerMcpJsonServer(ANTIGRAVITY_MCP_FILE)).toBe(true);

  const status = await captureChannels(() => runMcp({}));
  expect(status.all).toContain(
    `Codex registration: could not read ${join(homes.codexHome, "config.toml")}`,
  );
  expect(status.all).toContain("Antigravity registration: registered (current)");

  const removed = await captureChannels(() => runMcp({ remove: true }));
  expect(existsSync(antigravityMcpConfigPath())).toBe(false);
  const global = new CopilotEnvConfig().read().global;
  expect(HARNESS_IDS.map((id) => global[wireMcpKey(id)])).toEqual(HARNESS_IDS.map(() => false));
  expect(removed.all).toContain(
    [
      "Removed the copilot-env MCP registration.",
      "  from Antigravity",
      "  nothing of ours in Claude, Grok, OpenCode",
    ].join("\n"),
  );
  expect(removed.all).toContain(`could not read ${join(homes.codexHome, "config.toml")}`);
  expect(removed.all).toContain("Codex: the copilot-env MCP registration was not taken back.");
  expect(removed.all).not.toContain("from Claude");
});

test("--remove with every agent off stores the keys and touches no file: an entry of ours in an agent that is off keeps its bytes", async () => {
  dir = isolateAgentHomes("copilot-mcp-cmd-off-").dir;
  expect(registerMcpJsonServer(ANTIGRAVITY_MCP_FILE)).toBe(true);
  const before = readFileSync(antigravityMcpConfigPath(), "utf8");
  const config = new CopilotEnvConfig();
  for (const id of HARNESS_IDS) config.set({ [`${id}.enabled`]: false });
  const out = await captureChannels(() => runMcp({ remove: true }));
  expect(out.all).toContain("Every agent is off.");
  const global = config.read().global;
  expect(HARNESS_IDS.map((id) => global[wireMcpKey(id)])).toEqual(HARNESS_IDS.map(() => false));
  expect(readFileSync(antigravityMcpConfigPath(), "utf8")).toBe(before);
});
