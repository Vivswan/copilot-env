// The copilot-env MCP server in grok's config.toml, `[mcp_servers.copilot-env]`: the shared TOML
// registrar (../wiring/mcp_toml_file.ts) under grok's spellings. grok expands `${PATH}` inside a
// server's env, so gh's directory rides in front of it as in Claude's entry. grok also reads
// `~/.claude.json` as a compatibility source; its native table wins over that copy. The registrar
// itself is built in harness.ts, where the writer's saver (config.ts) is at hand.
import { DOLLAR_BRACE_PATH, recordClient } from "../wiring/mcp_entry.ts";
import type { McpTomlFile } from "../wiring/mcp_toml_file.ts";
import { defaultGrokHome, grokConfigPath } from "./paths.ts";

/** The default's config.toml, in the home its wiring lands in. */
export const GROK_MCP_FILE: McpTomlFile = {
  path: () => grokConfigPath(defaultGrokHome()),
  client: recordClient(DOLLAR_BRACE_PATH),
  tag: "grok.mcp",
};
