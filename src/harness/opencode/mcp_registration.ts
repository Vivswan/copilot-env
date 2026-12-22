// The copilot-env MCP server in OpenCode's opencode.json, `mcp.servers.copilot-env` (OpenCode 2.5.1's
// V2 shape): a `local` entry whose `command` is ONE array, the executable first, and whose env is
// `environment`, with `{env:PATH}` as the inherited-PATH spelling. The default write settles it in
// the document it already holds (config.ts); the take-backs here load, settle, and save on their own.
import { taggedLogger } from "../../lib/terminal/logger.ts";
import { caught } from "../../lib/terminal/message.ts";
import { isRecord } from "../../lib/text/json.ts";
import {
  classifyMcpEntry,
  type McpClient,
  type McpRegistrar,
  type McpRegistrationInspection,
  type McpRemovalOutcome,
  type McpSettlement,
  mcpEnvSecretLeaves,
  mcpServerLabel,
  ownMcpEntry,
  settleMcpServers,
} from "../wiring/mcp_entry.ts";
import { opencodeConfigDir, opencodeConfigPath } from "./paths.ts";

/** The warnings' logger, tagged for the OpenCode file. */
const logger = taggedLogger("opencode.mcp");

/** The top-level key OpenCode's servers sit under (the V2 spelling). */
const MCP_KEY = "mcp";

/** The key under `mcp` that holds the server table. */
const SERVERS_KEY = "servers";

/** Our entry's dotted place, for a write ledger's line. */
export const OPENCODE_MCP_SERVER_LABEL = mcpServerLabel([MCP_KEY, SERVERS_KEY]);

/** The leaves of every server's env keys but PATH, for the saver to print redacted. */
export function opencodeMcpEnvSecretLeaves(doc: Record<string, unknown>): string[] {
  return mcpEnvSecretLeaves(doc, [MCP_KEY, SERVERS_KEY], "environment");
}

/** OpenCode's entry: `type: "local"`, command and args in one array, the env under `environment`. */
export const OPENCODE_MCP_CLIENT: McpClient = {
  pathExpansion: "{env:PATH}",
  fields(entry) {
    if (entry === undefined) return undefined;
    if (!isRecord(entry) || entry.type !== "local") return "foreign";
    if (!Array.isArray(entry.command) || entry.command.length === 0) return "foreign";
    const [command, ...args] = entry.command;
    return { command, args, env: entry.environment };
  },
  render: (record) => ({
    type: "local",
    command: [record.command, ...record.args],
    ...(record.env ? { environment: record.env } : {}),
  }),
};

/** The default's opencode.json. */
function opencodeMcpConfigPath(): string {
  return opencodeConfigPath(opencodeConfigDir(null));
}

/** The server table as the document holds it: empty when absent, null when `mcp` or `servers` is
 *  there and not an object. */
function serversTable(doc: Record<string, unknown>): Record<string, unknown> | null {
  const mcp = doc[MCP_KEY];
  if (mcp === undefined) return {};
  if (!isRecord(mcp)) return null;
  const servers = mcp[SERVERS_KEY];
  if (servers === undefined) return {};
  return isRecord(servers) ? servers : null;
}

/** Whether the document holds an entry of ours (current or from a moved checkout): what the
 *  uninstall strip asks of a JSONC file it will not rewrite. */
export function opencodeMcpOwned(doc: Record<string, unknown>): boolean {
  const table = serversTable(doc);
  if (table === null) return false;
  const status = classifyMcpEntry(ownMcpEntry(table), OPENCODE_MCP_CLIENT);
  return status === "ours-current" || status === "ours-stale";
}

/** One pass over a loaded document, in place: ours lands or goes under `mcp.servers`, each level
 *  gone when emptied, and the document untouched when nothing changed. A foreign entry under our
 *  name is named when a pass meant to register. */
export function settleOpencodeMcpServers(
  doc: Record<string, unknown>,
  wire: boolean,
): McpSettlement {
  const table = serversTable(doc);
  // A hand-edit that is not an object at either level (an array of servers, say) is left as a
  // foreign entry is: a pass that could not read the other servers never writes over them.
  if (table === null) {
    logger.warn(
      `${opencodeMcpConfigPath()} has an ${MCP_KEY}.${SERVERS_KEY} that is not an object; leaving it alone`,
    );
    return { status: "unreadable", changed: false };
  }
  const mcp = isRecord(doc[MCP_KEY]) ? { ...doc[MCP_KEY] } : {};
  const servers = { ...table };
  const settlement = settleMcpServers(servers, wire, OPENCODE_MCP_CLIENT);
  if (wire && settlement.status === "foreign") {
    logger.warn(
      `${opencodeMcpConfigPath()} already has a ${OPENCODE_MCP_SERVER_LABEL} that is not ours; leaving it alone`,
    );
  }
  if (!settlement.changed) return settlement;
  if (Object.keys(servers).length === 0) delete mcp[SERVERS_KEY];
  else mcp[SERVERS_KEY] = servers;
  if (Object.keys(mcp).length === 0) delete doc[MCP_KEY];
  else doc[MCP_KEY] = mcp;
  return settlement;
}

/** The writer's own reader and saver (config.ts), handed in by harness.ts: the reader refuses a
 *  file that is not strict JSON, the saver redacts the file's secret leaves. */
export interface OpencodeConfigIo {
  load(path: string): Record<string, unknown>;
  save(path: string, doc: Record<string, unknown>, detail: string): void;
}

/** The entry's verdict in the file as it stands; a file that is not strict JSON is `unreadable`. */
function inspectOpencodeMcpRegistration(io: OpencodeConfigIo): McpRegistrationInspection {
  const path = opencodeMcpConfigPath();
  let doc: Record<string, unknown>;
  try {
    doc = io.load(path);
  } catch {
    return { path, status: "unreadable" };
  }
  const table = serversTable(doc);
  if (table === null) return { path, status: "unreadable" };
  return { path, status: classifyMcpEntry(ownMcpEntry(table), OPENCODE_MCP_CLIENT) };
}

/** The take-back: ours out of the file. A file that refuses the read or the write is named and left. */
function removeOpencodeMcpRegistration(io: OpencodeConfigIo): McpRemovalOutcome {
  const path = opencodeMcpConfigPath();
  let doc: Record<string, unknown>;
  try {
    doc = io.load(path);
  } catch (e) {
    logger.warn(caught(e, (message) => `${path}: ${message}; leaving it alone`));
    return "failed";
  }
  const { status, changed } = settleOpencodeMcpServers(doc, false);
  if (status === "unreadable") return "failed";
  if (status === "foreign") return "foreign";
  if (!changed) return "absent";
  try {
    io.save(path, doc, `OpenCode config: removed ${OPENCODE_MCP_SERVER_LABEL}`);
  } catch (e) {
    logger.warn(caught(e, (message) => `could not write ${path}: ${message}`));
    return "failed";
  }
  return "removed";
}

export function opencodeMcpRegistrar(io: OpencodeConfigIo): McpRegistrar {
  return {
    path: opencodeMcpConfigPath,
    inspect: () => inspectOpencodeMcpRegistration(io),
    remove: () => ({ outcome: removeOpencodeMcpRegistration(io), path: opencodeMcpConfigPath() }),
  };
}
