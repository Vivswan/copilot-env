// Registers the copilot-env MCP server in Claude Code's USER-SCOPE list, `~/.claude.json` (what
// `claude mcp add --scope user` writes), NOT settings.json: hence beside but apart from config.ts.
// Claude Code rewrites this file constantly and owns its schema, so a surprising document is warned
// about and left alone, never clobbered.
//   machine-global file, `agent profile mcp --serve` -> the default profile's credential only; a
//                                                      named profile registers by hand
import { delimiter, dirname, isAbsolute, join } from "node:path";
import * as fs from "../../lib/fs/facade.ts";
import { resolveCommand } from "../../lib/os/command.ts";
import { userHomeDir } from "../../lib/os/home.ts";
import { taggedLogger } from "../../lib/terminal/logger.ts";
import { caught } from "../../lib/terminal/message.ts";
import { isRecord, sameStrings } from "../../lib/text/json.ts";
import { MCP_SERVER_NAME } from "../../mcp/server.ts";
import { CopilotEnvConfig } from "../../store/env_config.ts";
import { agentLauncherCommand } from "../launcher.ts";
import { syncDefaultWebSearch } from "./config.ts";
import { claudeConfigDirOverride, resolveClaudeHome } from "./paths.ts";

const logger = taggedLogger("claude.mcp");

/** Only an absolute answer is a stable binary for another process to spawn: a relative PATH entry
 *  answers relative on Windows. Null never renders a verdict. */
export function resolveExecutablePath(command: string): string | null {
  const path = resolveCommand(command);
  return path !== null && isAbsolute(path) ? path : null;
}

/** Whose entry sits under our name in `mcpServers`.
 *    absent        -> no entry
 *    ours-current  -> exactly the launcher invocation this checkout would write
 *    ours-stale    -> our shape, different path (the checkout moved); safe to rewrite or remove
 *    foreign       -> someone else's `copilot-env` entry; never touched */
export type McpRegistrationStatus = "absent" | "ours-current" | "ours-stale" | "foreign";

/** CLAUDE_CONFIG_DIR relocates it alongside settings.json (true of current Claude Code releases).
 *  The fallback is the home ITSELF, not `~/.claude`: userHomeDir's, so Windows resolves
 *  %USERPROFILE%, where Claude Code reads. */
export function claudeJsonPath(): string {
  return join(claudeConfigDirOverride() ?? userHomeDir(), ".claude.json");
}

const CURRENT_MCP_SUBARGS: readonly string[] = ["profile", "mcp", "--serve"];

/** MCP clients start servers with a minimal environment and the gh-cli credential needs `gh`, so
 *  gh's directory goes in front of Claude Code's `${PATH}` expansion (nothing the client had is
 *  lost). Undefined when gh is not on PATH at wiring time. */
export function serverPathEnv(ghPath: string | null): { PATH: string } | undefined {
  return ghPath === null ? undefined : { PATH: `${dirname(ghPath)}${delimiter}\${PATH}` };
}

/** When gh does not resolve from THIS process (a wiring pass started with a minimal PATH), the env
 *  already recorded in `previous` is kept: a rewrite never downgrades a working registration. */
function managedEntry(ghPath: string | null, previous?: unknown): Record<string, unknown> {
  const { command, args } = agentLauncherCommand(CURRENT_MCP_SUBARGS);
  const recorded = isRecord(previous) && isRecord(previous.env) ? previous.env : undefined;
  const env = serverPathEnv(ghPath) ?? recorded;
  return { type: "stdio", command: command, args: args, ...(env ? { env } : {}) };
}

/** A moved checkout's launcher on Windows, split at -File: the flag prefix must match verbatim, the
 *  path must still end in bin/agent.ps1 (a moved checkout, not a foreign tool), and the trailing
 *  subargs must be the judged shape. */
function movedWindowsLauncher(
  command: string,
  args: readonly unknown[],
  managedArgs: readonly string[],
  subArgs: readonly string[],
): boolean {
  const fileIdx = managedArgs.indexOf("-File");
  return (
    command
      .toLowerCase()
      .replace(/\.exe$/, "")
      .endsWith("powershell") &&
    fileIdx >= 0 &&
    managedArgs.slice(0, fileIdx + 1).every((a, i) => args[i] === a) &&
    typeof args[fileIdx + 1] === "string" &&
    /[\\/]bin[\\/]agent\.ps1$/i.test(String(args[fileIdx + 1])) &&
    sameStrings(args.slice(fileIdx + 2), subArgs)
  );
}

/** A moved checkout's launcher on POSIX: a command ending in bin/agent (the checkout layout); a
 *  bare `agent` from someone's PATH is NOT claimed. */
function movedPosixLauncher(
  command: string,
  args: readonly unknown[],
  subArgs: readonly string[],
): boolean {
  return /[\\/]bin[\\/]agent$/.test(command) && sameStrings(args, subArgs);
}

/** `ghPath` null means gh is unknown HERE, so a recorded env is taken as current rather than stale.
 *  `subArgs` is the subcommand the shape is judged against: the current one, or an old one the
 *  4.0.9 migration rewrites (retargetMcpRegistration). */
export function classifyMcpEntry(
  entry: unknown,
  ghPath: string | null = resolveExecutablePath("gh"),
  subArgs: readonly string[] = CURRENT_MCP_SUBARGS,
): McpRegistrationStatus {
  if (entry === undefined) return "absent";
  if (!isRecord(entry)) return "foreign";
  // Claude treats a missing type as stdio; anything else is not our shape.
  if (entry.type !== undefined && entry.type !== "stdio") return "foreign";
  const { command, args } = entry;
  if (typeof command !== "string" || !Array.isArray(args)) return "foreign";
  const managed = agentLauncherCommand(subArgs);
  const wanted = serverPathEnv(ghPath);
  const sameEnv =
    wanted === undefined || JSON.stringify(entry.env ?? null) === JSON.stringify(wanted);
  if (command === managed.command && sameStrings(args, managed.args) && sameEnv) {
    return "ours-current";
  }
  const moved =
    process.platform === "win32"
      ? movedWindowsLauncher(command, args, managed.args, subArgs)
      : movedPosixLauncher(command, args, subArgs);
  return moved ? "ours-stale" : "foreign";
}

/** The 4.0.9 migration's rewrite of a registration in an old argv shape (`legacySubArgs` behind
 *  our launcher, the checkout moved or not) to the current one, env kept. False when no such
 *  entry is there or the file could not be written. */
export function retargetMcpRegistration(legacySubArgs: readonly string[]): boolean {
  const loaded = loadClaudeJson();
  if (loaded === null) return false;
  const servers = loaded.doc.mcpServers;
  if (!isRecord(servers)) return false;
  const ghPath = resolveExecutablePath("gh");
  const entry = servers[MCP_SERVER_NAME];
  const status = classifyMcpEntry(entry, ghPath, legacySubArgs);
  if (status !== "ours-current" && status !== "ours-stale") return false;
  const doc = structuredClone(loaded.doc);
  const table = isRecord(doc.mcpServers) ? doc.mcpServers : {};
  doc.mcpServers = table;
  table[MCP_SERVER_NAME] = managedEntry(ghPath, entry);
  return writeClaudeJson(loaded, doc);
}

/** `~/.claude.json` as read; `exists` is false when no file exists (raw is then ""), true for a
 *  present-but-blank file. */
interface ClaudeJsonDoc {
  path: string;
  doc: Record<string, unknown>;
  raw: string;
  exists: boolean;
}

/** Null (unreadable or malformed) means leave it alone. Absence is lstat's verdict, so a
 *  dangling symlink reads unreadable, never absent: the entry at the path exists, and writing
 *  "back" through {} would replace the user's link with a plain file. */
function loadClaudeJson(): ClaudeJsonDoc | null {
  const path = claudeJsonPath();
  const read = fs.readTextResult(path);
  if (read.kind === "unreadable") {
    logger.warn(`could not read ${path}: ${read.error}`);
    return null;
  }
  const exists = read.kind === "text";
  const raw = read.kind === "text" ? read.text : "";
  if (raw.trim() === "") return { path, doc: {}, raw, exists };
  try {
    const doc: unknown = JSON.parse(raw);
    if (!isRecord(doc)) throw new Error("not a JSON object");
    return { path, doc, raw, exists };
  } catch {
    logger.warn(`${path} is not valid JSON; leaving it alone (Claude Code owns this file)`);
    return null;
  }
}

/** Claude Code writes this file WITHOUT a trailing newline, so the serialization mirrors the source
 *  text's convention; otherwise the unchanged-skip could never match a file Claude wrote. */
function claudeJsonText(loaded: ClaudeJsonDoc, doc: Record<string, unknown>): string {
  const newline = loaded.raw === "" || loaded.raw.endsWith("\n");
  return `${JSON.stringify(doc, null, 2)}${newline ? "\n" : ""}`;
}

/** A byte-identical result is not rewritten (Claude Code rewrites this file constantly, and a
 *  needless rename would race it). False (after warning) when the write failed. */
function writeClaudeJson(loaded: ClaudeJsonDoc, doc: Record<string, unknown>): boolean {
  const text = claudeJsonText(loaded, doc);
  if (text === loaded.raw) return true;
  try {
    fs.writeText(loaded.path, text, { secretKeys: [] });
  } catch (e) {
    logger.warn(caught(e, (message) => `could not write ${loaded.path}: ${message}`));
    return false;
  }
  return true;
}

/** What `agent claude mcp` (the status) reports about the registration; "unreadable" is a file that
 *  could not be read or parsed. */
interface McpRegistrationInspection {
  path: string;
  status: McpRegistrationStatus | "unreadable";
}

/** Never creates the file. */
export function inspectMcpRegistration(): McpRegistrationInspection {
  const path = claudeJsonPath();
  const loaded = loadClaudeJson(); // already warns on unreadable/malformed
  if (loaded === null) return { path, status: "unreadable" };
  const servers = loaded.doc.mcpServers;
  const entry = isRecord(servers) ? servers[MCP_SERVER_NAME] : undefined;
  return { path, status: classifyMcpEntry(entry) };
}

/** True when the entry is in place (freshly written, or already current); the caller gates the
 *  WebSearch deny on that, so a machine is never left denied without a server. */
export function registerClaudeMcpServer(
  ghPath: string | null = resolveExecutablePath("gh"),
): boolean {
  const loaded = loadClaudeJson();
  if (loaded === null) return false;
  const servers = loaded.doc.mcpServers ?? {};
  if (!isRecord(servers)) {
    logger.warn(`${loaded.path} has a non-object mcpServers; leaving it alone`);
    return false;
  }
  switch (classifyMcpEntry(servers[MCP_SERVER_NAME], ghPath)) {
    case "ours-current":
      return true;
    case "foreign":
      logger.warn(
        `${loaded.path} already has a '${MCP_SERVER_NAME}' MCP server that is not ours; leaving it alone`,
      );
      return false;
    case "absent":
    case "ours-stale":
      break;
  }
  const doc = structuredClone(loaded.doc);
  const table = isRecord(doc.mcpServers) ? doc.mcpServers : {};
  doc.mcpServers = table;
  table[MCP_SERVER_NAME] = managedEntry(ghPath, servers[MCP_SERVER_NAME]);
  return writeClaudeJson(loaded, doc);
}

/** The `.claude.json` removeClaudeMcpRegistration would rewrite right now, or null (no entry, a
 *  foreign one, or a file that cannot be judged). Read-only; the uninstall plan resolves this once
 *  and renders it both ways. */
export function plannedClaudeMcpRemoval(): string | null {
  const loaded = loadClaudeJson();
  if (loaded === null) return null;
  const servers = loaded.doc.mcpServers;
  if (!isRecord(servers)) return null;
  const status = classifyMcpEntry(servers[MCP_SERVER_NAME]);
  return status === "ours-current" || status === "ours-stale" ? loaded.path : null;
}

/** The file is read and judged now; the returned step writes, so a caller can save another file
 *  in between. Foreign survives. The step is true when NO managed entry remains (removed, or none
 *  was there); false when a foreign entry was left in place or the write failed. */
export function prepareClaudeMcpRemoval(): () => boolean {
  const loaded = loadClaudeJson();
  if (loaded === null) return () => false;
  const servers = loaded.doc.mcpServers;
  if (!isRecord(servers)) return () => true;
  const status = classifyMcpEntry(servers[MCP_SERVER_NAME]);
  if (status === "absent") return () => true;
  if (status === "foreign") return () => false;
  const doc = structuredClone(loaded.doc);
  if (Object.keys(servers).length === 1) delete doc.mcpServers;
  else if (isRecord(doc.mcpServers)) delete doc.mcpServers[MCP_SERVER_NAME];
  return () => writeClaudeJson(loaded, doc);
}

export function removeClaudeMcpRegistration(): boolean {
  return prepareClaudeMcpRemoval()();
}

/** `claude.wire-mcp false` is stored first so a later direct write respects it; the deny and the
 *  registration then go together, since lifting the deny alone would leave a direct-wired machine
 *  with no search path. The registration is machine-global, so it goes even when settings.json is
 *  foreign and the sync leaves that file's deny alone. Returns whether no managed entry remains. */
export function landClaudeMcpRemoval(): boolean {
  new CopilotEnvConfig().set({ "claude.wire-mcp": false });
  syncDefaultWebSearch(resolveClaudeHome());
  return removeClaudeMcpRegistration();
}
