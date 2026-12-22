// The copilot-env MCP server in Codex's config.toml, `[mcp_servers.copilot-env]`: the shared TOML
// registrar (../wiring/mcp_toml_file.ts) under Codex's spellings. No PATH env: Codex expands
// nothing inside a server's `env` and forwards its own PATH to the server, so a gh-cli credential
// needs `gh` on the PATH Codex itself runs with.
import { type McpRegistrar, recordClient } from "../wiring/mcp_entry.ts";
import { type McpTomlFile, tomlMcpRegistrar } from "../wiring/mcp_toml_file.ts";
import { effectiveCodexHome } from "./home.ts";
import { codexConfigPath } from "./paths.ts";
import { saveCodexToml } from "./toml_io.ts";

/** The default's config.toml, in the home its wiring lands in. */
export const CODEX_MCP_FILE: McpTomlFile = {
  path: () => codexConfigPath(effectiveCodexHome()),
  client: recordClient(null),
  tag: "codex.mcp",
};

export function codexMcpRegistrar(): McpRegistrar {
  return tomlMcpRegistrar(CODEX_MCP_FILE, saveCodexToml);
}
