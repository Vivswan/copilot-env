// The `{ "mcpServers": { <name>: ... } }` file two clients keep their user-scope servers in: Claude
// Code's `~/.claude.json` and Antigravity's `mcp_config.json`. Each client owns its file's schema
// and may rewrite it at any time, so a surprising document is warned about and left alone, never
// clobbered, and a byte-identical result is never written.
import { dirname } from "node:path";
import * as fs from "../../lib/fs/facade.ts";
import { taggedLogger } from "../../lib/terminal/logger.ts";
import { caught } from "../../lib/terminal/message.ts";
import { isRecord, parseJsonRecord } from "../../lib/text/json.ts";
import { MCP_SERVER_NAME } from "../../mcp/server.ts";
import {
  classifyMcpEntry,
  type McpClient,
  type McpRegistrationInspection,
  type McpRemovalOutcome,
  mcpEnvSecretLeaves,
  ownMcpEntry,
  resolveExecutablePath,
  settleMcpServers,
} from "./mcp_entry.ts";

/** The key the servers sit under (both clients' own spelling). */
const SERVERS_KEY = "mcpServers";

/** One client's file. */
export interface McpJsonFile {
  /** The file, resolved per call (CLAUDE_CONFIG_DIR, the user home). */
  path(): string;

  /** How the client spells the entry. */
  client: McpClient;

  /** Whether a document a removal empties is deleted (a file copilot-env made for the client) or
   *  kept (the client's own file, which it rewrites constantly). */
  removeWhenEmpty: boolean;

  /** The warnings' logger tag. */
  tag: string;
}

/** The file as read; `exists` is false when no file exists (raw is then ""), true for a
 *  present-but-blank file. */
export interface McpJsonDoc {
  path: string;
  doc: Record<string, unknown>;
  raw: string;
  exists: boolean;
}

/** Null (unreadable or malformed) means leave it alone. Absence is lstat's verdict, so a dangling
 *  symlink reads unreadable, never absent: the entry at the path exists, and writing "back"
 *  through {} would replace the user's link with a plain file. */
export function loadMcpJson(file: McpJsonFile): McpJsonDoc | null {
  const path = file.path();
  const read = fs.readTextResult(path);
  if (read.kind === "unreadable") {
    taggedLogger(file.tag).warn(`could not read ${path}: ${read.error}`);
    return null;
  }
  const exists = read.kind === "text";
  const raw = read.kind === "text" ? read.text : "";
  if (raw.trim() === "") return { path, doc: {}, raw, exists };
  const doc = parseJsonRecord(raw);
  if (doc === null) {
    taggedLogger(file.tag).warn(
      `${path} is not valid JSON; leaving it alone (the client owns this file)`,
    );
    return null;
  }
  return { path, doc, raw, exists };
}

/** Claude Code writes its file WITHOUT a trailing newline, so the serialization mirrors the source
 *  text's convention; otherwise the unchanged-skip could never match a file the client wrote. */
function mcpJsonText(loaded: McpJsonDoc, doc: Record<string, unknown>): string {
  const newline = loaded.raw === "" || loaded.raw.endsWith("\n");
  return `${JSON.stringify(doc, null, 2)}${newline ? "\n" : ""}`;
}

/** In place, as the clients rewrite their own files: a user's symlinked file stays a link and
 *  keeps its mode. A byte-identical result is not rewritten; a document emptied by a removal goes
 *  with its file where the file is ours to drop, but a link is the user's and gets the emptied
 *  document through it. A user's env keys on our entry print redacted in a dry run. False (after
 *  warning) when the write failed. */
export function writeMcpJson(
  file: McpJsonFile,
  loaded: McpJsonDoc,
  doc: Record<string, unknown>,
): boolean {
  try {
    const emptied = Object.keys(doc).length === 0;
    if (
      file.removeWhenEmpty &&
      emptied &&
      loaded.exists &&
      !fs.lstat(loaded.path).isSymbolicLink()
    ) {
      fs.rm(loaded.path, { force: true, detail: "held only the copilot-env MCP server" });
      return true;
    }
    const text = mcpJsonText(loaded, doc);
    if (text === loaded.raw) return true;
    if (!loaded.exists) fs.mkdir(dirname(loaded.path));
    const secretKeys = [
      ...mcpEnvSecretLeaves(loaded.doc, [SERVERS_KEY], "env"),
      ...mcpEnvSecretLeaves(doc, [SERVERS_KEY], "env"),
    ];
    fs.writeText(loaded.path, text, { atomic: false, secretKeys });
  } catch (e) {
    taggedLogger(file.tag).warn(
      caught(e, (message) => `could not write ${loaded.path}: ${message}`),
    );
    return false;
  }
  return true;
}

/** The server table of a loaded document, copied for a settle, an empty one when the key is
 *  absent; null (after warning) when the key holds something that is not a table (a hand-edit):
 *  every reader then judges the file unreadable and every writer leaves it. */
function serversOf(file: McpJsonFile, loaded: McpJsonDoc): Record<string, unknown> | null {
  const servers = loaded.doc[SERVERS_KEY];
  if (servers === undefined) return {};
  if (!isRecord(servers)) {
    taggedLogger(file.tag).warn(`${loaded.path} has a non-object ${SERVERS_KEY}; leaving it alone`);
    return null;
  }
  return { ...servers };
}

/** Never creates the file. */
export function inspectMcpJsonRegistration(file: McpJsonFile): McpRegistrationInspection {
  const path = file.path();
  const loaded = loadMcpJson(file); // already warns on unreadable/malformed
  if (loaded === null) return { path, status: "unreadable" };
  const servers = serversOf(file, loaded);
  if (servers === null) return { path, status: "unreadable" };
  return { path, status: classifyMcpEntry(ownMcpEntry(servers), file.client) };
}

/** The document with `servers` in place of its table, the key gone when the table is empty. */
function withServers(
  loaded: McpJsonDoc,
  servers: Record<string, unknown>,
): Record<string, unknown> {
  const doc = structuredClone(loaded.doc);
  if (Object.keys(servers).length === 0) delete doc[SERVERS_KEY];
  else doc[SERVERS_KEY] = servers;
  return doc;
}

/** True when the entry is in place (freshly written, or already current). */
export function registerMcpJsonServer(
  file: McpJsonFile,
  ghPath: string | null = resolveExecutablePath("gh"),
): boolean {
  const loaded = loadMcpJson(file);
  if (loaded === null) return false;
  const servers = serversOf(file, loaded);
  if (servers === null) return false;
  const { status, changed } = settleMcpServers(servers, true, file.client, ghPath);
  if (status === "foreign") {
    taggedLogger(file.tag).warn(
      `${loaded.path} already has a '${MCP_SERVER_NAME}' MCP server that is not ours; leaving it alone`,
    );
    return false;
  }
  if (!changed) return true;
  return writeMcpJson(file, loaded, withServers(loaded, servers));
}

/** The file `removeMcpJsonRegistration` would rewrite right now, or null (no entry, a foreign
 *  one, or a file that cannot be judged). Read-only; the uninstall plan resolves this once and
 *  renders it both ways. */
export function plannedMcpJsonRemoval(file: McpJsonFile): string | null {
  const loaded = loadMcpJson(file);
  if (loaded === null) return null;
  const servers = serversOf(file, loaded);
  if (servers === null) return null;
  const status = classifyMcpEntry(ownMcpEntry(servers), file.client);
  return status === "ours-current" || status === "ours-stale" ? loaded.path : null;
}

/** The file is read and judged now; the returned step writes, so a caller can save another file
 *  in between. Foreign survives. */
export function prepareMcpJsonRemoval(file: McpJsonFile): () => McpRemovalOutcome {
  const loaded = loadMcpJson(file);
  if (loaded === null) return () => "failed";
  const table = serversOf(file, loaded);
  if (table === null) return () => "failed";
  const { status, changed } = settleMcpServers(table, false, file.client);
  if (status === "foreign") return () => "foreign";
  if (!changed) return () => "absent";
  const doc = withServers(loaded, table);
  return () => (writeMcpJson(file, loaded, doc) ? "removed" : "failed");
}

export function removeMcpJsonRegistration(file: McpJsonFile): McpRemovalOutcome {
  return prepareMcpJsonRemoval(file)();
}
