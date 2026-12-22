// Registers the copilot-env MCP server in Claude Code's USER-SCOPE list, `~/.claude.json` (what
// `claude mcp add --scope user` writes), NOT settings.json: hence beside but apart from config.ts.
// The file I/O and the judge are the shared registrar's (../wiring/mcp_json_file.ts); this module
// owns Claude's spellings: the path, the `type: "stdio"` around the record, and the take-back that
// carries the WebSearch deny with the entry.
//   machine-global file, `agent profile mcp --serve` -> the default profile's credential only; a
//                                                      named profile registers by hand
import { join } from "node:path";
import { userHomeDir } from "../../lib/os/home.ts";
import { isRecord } from "../../lib/text/json.ts";
import { MCP_SERVER_NAME } from "../../mcp/server.ts";
import {
  classifyMcpEntry,
  DOLLAR_BRACE_PATH,
  type McpClient,
  type McpRegistrar,
  type McpRemovalOutcome,
  managedMcpEntry,
  resolveExecutablePath,
} from "../wiring/mcp_entry.ts";
import {
  inspectMcpJsonRegistration,
  loadMcpJson,
  type McpJsonFile,
  writeMcpJson,
} from "../wiring/mcp_json_file.ts";
import { claudeConfigDirOverride } from "./paths.ts";

/** Claude's entry: a stdio record. No `type` means stdio (Claude's default), any other is foreign. */
export const CLAUDE_MCP_CLIENT: McpClient = {
  pathExpansion: DOLLAR_BRACE_PATH,
  fields(entry) {
    if (entry === undefined) return undefined;
    if (!isRecord(entry)) return "foreign";
    if (entry.type !== undefined && entry.type !== "stdio") return "foreign";
    return entry;
  },
  render: (record) => ({ type: "stdio", ...record }),
};

/** Claude Code's own file: rewritten constantly by it, never deleted by us. */
export const CLAUDE_MCP_FILE: McpJsonFile = {
  path: claudeJsonPath,
  client: CLAUDE_MCP_CLIENT,
  removeWhenEmpty: false,
  tag: "claude.mcp",
};

/** CLAUDE_CONFIG_DIR relocates it alongside settings.json (true of current Claude Code releases).
 *  The fallback is the home ITSELF, not `~/.claude`: userHomeDir's, so Windows resolves
 *  %USERPROFILE%, where Claude Code reads. */
export function claudeJsonPath(): string {
  return join(claudeConfigDirOverride() ?? userHomeDir(), ".claude.json");
}

/** The 4.0.9 migration's rewrite of a registration in an old argv shape (`legacySubArgs` behind
 *  our launcher, the checkout moved or not) to the current one, env kept. False when no such
 *  entry is there or the file could not be written. */
export function retargetMcpRegistration(legacySubArgs: readonly string[]): boolean {
  const loaded = loadMcpJson(CLAUDE_MCP_FILE);
  if (loaded === null) return false;
  const servers = loaded.doc.mcpServers;
  if (!isRecord(servers)) return false;
  const ghPath = resolveExecutablePath("gh");
  const entry = servers[MCP_SERVER_NAME];
  const status = classifyMcpEntry(entry, CLAUDE_MCP_CLIENT, ghPath, legacySubArgs);
  if (status !== "ours-current" && status !== "ours-stale") return false;
  const doc = structuredClone(loaded.doc);
  const table = isRecord(doc.mcpServers) ? doc.mcpServers : {};
  doc.mcpServers = table;
  // The user's own keys on the entry (a timeout) survive, as they do a moved checkout's rewrite.
  const previous = isRecord(entry) ? entry : {};
  const rendered = CLAUDE_MCP_CLIENT.render(
    managedMcpEntry(ghPath, DOLLAR_BRACE_PATH, previous.env),
  );
  table[MCP_SERVER_NAME] = { ...previous, ...rendered };
  return writeMcpJson(CLAUDE_MCP_FILE, loaded, doc);
}

/** The take-back is the default's web-search pair (`takeBackPair`, config.ts's sync, handed in by
 *  harness.ts): with `claude.wire-mcp` stored off first, the deny and the registration go together,
 *  since lifting the deny alone would leave a direct-wired machine with no search path. The
 *  registration is machine-global, so it goes even when settings.json is foreign and the sync
 *  leaves that file's deny alone. */
export function claudeMcpRegistrar(takeBackPair: () => McpRemovalOutcome): McpRegistrar {
  return {
    path: claudeJsonPath,
    inspect: () => inspectMcpJsonRegistration(CLAUDE_MCP_FILE),
    remove: () => ({ outcome: takeBackPair(), path: claudeJsonPath() }),
  };
}
