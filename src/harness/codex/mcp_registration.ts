// The copilot-env MCP server in Codex's config.toml, `[mcp_servers.copilot-env]`: the shared TOML
// registrar (../wiring/mcp_toml_file.ts) under Codex's spellings. No PATH env: Codex expands
// nothing inside a server's `env` and forwards its own PATH to the server, so a gh-cli credential
// needs `gh` on the PATH Codex itself runs with.
import { taggedLogger } from "../../lib/terminal/logger.ts";
import { type McpRegistrar, type McpRemoval, recordClient } from "../wiring/mcp_entry.ts";
import {
  type McpTomlFile,
  removeTomlMcpRegistration,
  tomlMcpRegistrar,
} from "../wiring/mcp_toml_file.ts";
import { effectiveCodexHome, knownCodexHomes } from "./home.ts";
import { codexConfigPath } from "./paths.ts";
import { saveCodexToml } from "./toml_io.ts";

/** The sweep's warnings, tagged like the file's. */
const logger = taggedLogger("codex.mcp");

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

/** The take-back over every known Codex home, as `agent uninstall` sweeps them: the plain home and
 *  a host-farm copy can both hold the table. The decisive file is the worst outcome's (a failure
 *  over a removal, a removal over a foreign entry), and a sweep that could not list every home
 *  fails, since the table may stand in a home it did not see. */
function sweepCodexHomes(): McpRemoval {
  const { homes, complete } = knownCodexHomes();
  const removals: McpRemoval[] = homes.map((home) => {
    const file = codexMcpFileIn(home);
    return { outcome: removeTomlMcpRegistration(file, saveCodexToml), path: file.path() };
  });
  if (!complete) {
    logger.warn(
      "not every Codex home could be listed (a hosts directory under a Codex home could not be read), so " +
        "the copilot-env MCP table may stand in one: fix the directory, then run `agent mcp --remove` again.",
    );
    return { outcome: "failed", path: CODEX_MCP_FILE.path() };
  }

  for (const outcome of ["failed", "removed", "foreign"] as const) {
    const decisive = removals.find((removal) => removal.outcome === outcome);
    if (decisive !== undefined) return decisive;
  }
  return { outcome: "absent", path: CODEX_MCP_FILE.path() };
}

/** Status reads the home the wiring lands in; the take-back is the sweep. */
export function codexMcpRegistrar(): McpRegistrar {
  const effective = tomlMcpRegistrar(CODEX_MCP_FILE, saveCodexToml);
  return { path: effective.path, inspect: effective.inspect, remove: sweepCodexHomes };
}
