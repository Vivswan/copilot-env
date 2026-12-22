// The copilot-env MCP server in Codex's config.toml, `[mcp_servers.copilot-env]`: the shared TOML
// registrar (../wiring/mcp_toml_file.ts) under Codex's spellings. No PATH env: Codex expands
// nothing inside a server's `env` and forwards its own PATH to the server, so a gh-cli credential
// needs `gh` on the PATH Codex itself runs with.
import { type McpRegistrar, type McpRemovalOutcome, recordClient } from "../wiring/mcp_entry.ts";
import {
  type McpTomlFile,
  removeTomlMcpRegistration,
  tomlMcpRegistrar,
} from "../wiring/mcp_toml_file.ts";
import { effectiveCodexHome, knownCodexHomes } from "./home.ts";
import { codexConfigPath } from "./paths.ts";
import { saveCodexToml } from "./toml_io.ts";

/** The default's config.toml, in the home its wiring lands in. */
export const CODEX_MCP_FILE: McpTomlFile = {
  path: () => codexConfigPath(effectiveCodexHome()),
  client: recordClient(null),
  tag: "codex.mcp",
};

/** The same table in another known Codex home. */
function codexMcpFileIn(home: string): McpTomlFile {
  return { ...CODEX_MCP_FILE, path: () => codexConfigPath(home) };
}

/** One outcome for the sweep: a failure stands over a removal, a removal over a foreign entry, and
 *  absent means no home held ours. */
function sweepOutcome(outcomes: readonly McpRemovalOutcome[]): McpRemovalOutcome {
  for (const outcome of ["failed", "removed", "foreign"] as const) {
    if (outcomes.includes(outcome)) return outcome;
  }
  return "absent";
}

/** Status reads the home the wiring lands in; the take-back sweeps every known Codex home, as
 *  `agent uninstall` does, since the plain home and a host-farm copy can both hold the table. */
export function codexMcpRegistrar(): McpRegistrar {
  const effective = tomlMcpRegistrar(CODEX_MCP_FILE, saveCodexToml);
  return {
    path: effective.path,
    inspect: effective.inspect,
    remove: () =>
      sweepOutcome(
        knownCodexHomes().homes.map((home) =>
          removeTomlMcpRegistration(codexMcpFileIn(home), saveCodexToml),
        ),
      ),
  };
}
