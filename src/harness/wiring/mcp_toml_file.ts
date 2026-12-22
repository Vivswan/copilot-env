// The `[mcp_servers.<name>]` table two clients keep their servers in: Codex's config.toml and
// grok's (what `codex mcp add` and `grok mcp add` write). The table is the record itself, no
// transport key around it. The default write settles the table in the document it already holds
// (each client's config.ts); the take-backs here load, settle, and save on their own.
import { taggedLogger } from "../../lib/terminal/logger.ts";
import { caught } from "../../lib/terminal/message.ts";
import { isTomlTable } from "../../lib/text/toml.ts";
import { MCP_SERVER_NAME } from "../../mcp/server.ts";
import { readTomlConfig } from "../toml_config.ts";
import {
  classifyMcpEntry,
  type McpClient,
  type McpRegistrar,
  type McpRegistrationInspection,
  type McpRemovalOutcome,
  type McpSettlement,
  mcpEnvSecretLeaves,
  ownMcpEntry,
  settleMcpServers,
} from "./mcp_entry.ts";

/** The key the servers sit under (both clients' own spelling). */
const MCP_SERVERS_KEY = "mcp_servers";

/** Our table's header, for a write ledger's line. */
export const MCP_SERVER_TABLE = `[${MCP_SERVERS_KEY}.${MCP_SERVER_NAME}]`;

/** The leaves of every server's env keys but PATH in the table, for a client's saver to print redacted. */
export function mcpTomlEnvSecretLeaves(doc: Record<string, unknown>): string[] {
  return mcpEnvSecretLeaves(doc, [MCP_SERVERS_KEY], "env");
}

/** One client's file. */
export interface McpTomlFile {
  /** The file, resolved per call (the home the default's wiring lands in). */
  path(): string;

  /** How the client spells the entry. */
  client: McpClient;

  /** The warnings' logger tag. */
  tag: string;
}

/** The client's own saver: its secret leaves ride with the write ledger's line. */
export type TomlSaver = (path: string, doc: Record<string, unknown>, detail: string) => void;

/** One pass over a loaded document, in place: ours lands or goes under `mcp_servers`, the table
 *  gone when emptied, and the document untouched when nothing changed. A foreign entry under our
 *  name is named when a pass meant to register; `path` is the file the document came from, for
 *  a writer that holds a home other than the registrar's default. */
export function settleTomlMcpServers(
  doc: Record<string, unknown>,
  wire: boolean,
  file: McpTomlFile,
  path: string = file.path(),
): McpSettlement {
  const current = doc[MCP_SERVERS_KEY];
  // A hand-edit that is not a table (an array of servers, say) is left as a foreign entry is:
  // a pass that could not read the other servers never writes over them.
  if (current !== undefined && !isTomlTable(current)) {
    taggedLogger(file.tag).warn(
      `${path} has a ${MCP_SERVERS_KEY} that is not a table; leaving it alone`,
    );
    return { status: "unreadable", changed: false };
  }
  const servers = isTomlTable(current) ? { ...current } : {};
  const settlement = settleMcpServers(servers, wire, file.client);
  if (wire && settlement.status === "foreign") {
    taggedLogger(file.tag).warn(
      `${path} already has a '${MCP_SERVER_NAME}' MCP server that is not ours; leaving it alone`,
    );
  }
  if (!settlement.changed) return settlement;
  if (Object.keys(servers).length === 0) delete doc[MCP_SERVERS_KEY];
  else doc[MCP_SERVERS_KEY] = servers;
  return settlement;
}

/** The entry's verdict in the file as it stands; an unparseable or unreadable file is `unreadable`. */
function inspectTomlMcpRegistration(file: McpTomlFile): McpRegistrationInspection {
  const path = file.path();
  let read: ReturnType<typeof readTomlConfig>;
  try {
    read = readTomlConfig(path);
  } catch {
    return { path, status: "unreadable" };
  }
  if (read.kind === "absent") return { path, status: "absent" };
  if (read.kind === "unparseable") return { path, status: "unreadable" };
  const servers = read.doc[MCP_SERVERS_KEY];
  if (servers !== undefined && !isTomlTable(servers)) return { path, status: "unreadable" };
  const entry = servers === undefined ? undefined : ownMcpEntry(servers);
  return { path, status: classifyMcpEntry(entry, file.client) };
}

/** The take-back: ours out of the file, saved by the client's own saver. A file that refuses the
 *  read, the parse, or the write is named and left. */
export function removeTomlMcpRegistration(file: McpTomlFile, save: TomlSaver): McpRemovalOutcome {
  const path = file.path();
  let read: ReturnType<typeof readTomlConfig>;
  try {
    read = readTomlConfig(path);
  } catch (e) {
    taggedLogger(file.tag).warn(caught(e, (message) => `could not read ${path}: ${message}`));
    return "failed";
  }
  if (read.kind === "absent") return "absent";
  if (read.kind === "unparseable") {
    taggedLogger(file.tag).warn(`${path} is not valid TOML; leaving it alone (${read.error})`);
    return "failed";
  }
  const { status, changed } = settleTomlMcpServers(read.doc, false, file);
  if (status === "unreadable") return "failed";
  if (status === "foreign") return "foreign";
  if (!changed) return "absent";
  try {
    save(path, read.doc, `removed ${MCP_SERVER_TABLE}`);
  } catch (e) {
    taggedLogger(file.tag).warn(caught(e, (message) => `could not write ${path}: ${message}`));
    return "failed";
  }
  return "removed";
}

/** The registrar over one client's file, saving through the client's own saver. */
export function tomlMcpRegistrar(file: McpTomlFile, save: TomlSaver): McpRegistrar {
  return {
    path: file.path,
    inspect: () => inspectTomlMcpRegistration(file),
    remove: () => ({ outcome: removeTomlMcpRegistration(file, save), path: file.path() }),
  };
}
