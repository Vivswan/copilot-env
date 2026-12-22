// The copilot-env MCP server in Antigravity's `mcp_config.json` (what `agy mcp add` writes, and the
// file the Antigravity IDE reads too): the shared JSON registrar (../wiring/mcp_json_file.ts) under
// agy's spellings. The entry is the record alone, no transport key; no PATH env, since agy documents
// no expansion inside a server's env.
import { join } from "node:path";
import { userHomeDir } from "../../lib/os/home.ts";
import { type McpRegistrar, recordClient } from "../wiring/mcp_entry.ts";
import {
  inspectMcpJsonRegistration,
  type McpJsonFile,
  removeMcpJsonRegistration,
} from "../wiring/mcp_json_file.ts";

/** A file copilot-env may have made for agy: deleted again once nothing else is in it. */
export const ANTIGRAVITY_MCP_FILE: McpJsonFile = {
  path: antigravityMcpConfigPath,
  client: recordClient(null),
  removeWhenEmpty: true,
  tag: "antigravity.mcp",
};

/** agy's global MCP config: `.gemini/config/mcp_config.json` under the user home, apart from the
 *  CLI's own settings directory (paths.ts). */
export function antigravityMcpConfigPath(userHome: string = userHomeDir()): string {
  return join(userHome, ".gemini", "config", "mcp_config.json");
}

export function antigravityMcpRegistrar(): McpRegistrar {
  return {
    path: antigravityMcpConfigPath,
    inspect: () => inspectMcpJsonRegistration(ANTIGRAVITY_MCP_FILE),
    remove: () => ({
      outcome: removeMcpJsonRegistration(ANTIGRAVITY_MCP_FILE),
      path: antigravityMcpConfigPath(),
    }),
  };
}
