// One MCP server entry, judged and rendered the same way in every managed harness: the record
// behind copilot-env's `agent profile mcp --serve` registration, `{ command, args, env }`, whatever
// a client's file spells around it (Claude's `type`, a Codex or grok TOML table, OpenCode's one
// command array). The judge works on the record alone, so a moved checkout reads the same in every
// file and a bare `agent` from someone's PATH is foreign in every file.
import { delimiter, dirname, isAbsolute } from "node:path";
import * as v from "valibot";
import { resolveCommand } from "../../lib/os/command.ts";
import { dottedKey, isRecord, sameStrings } from "../../lib/text/json.ts";
import { MCP_SERVER_NAME } from "../../mcp/server.ts";
import type { Profile } from "../../store/profile.ts";
import { agentLauncherCommand } from "../launcher.ts";

/** What every managed agent's registration spawns: the DEFAULT credential's server. */
export const MCP_SERVE_SUBARGS: readonly string[] = mcpServeArgs(null);

/** The inherited-PATH spelling Claude Code and grok expand inside an env value. */
export const DOLLAR_BRACE_PATH = `\${PATH}`;

/** A recorded env is kept only as a map of strings: anything else is not an env we wrote. */
const STRING_MAP = v.record(v.string(), v.string());

/** Whose entry sits under our name.
 *    absent        -> no entry
 *    ours-current  -> exactly the launcher invocation this checkout would write
 *    ours-stale    -> our shape, different path (the checkout moved); safe to rewrite or remove
 *    foreign       -> someone else's `copilot-env` entry; never touched */
export type McpRegistrationStatus = "absent" | "ours-current" | "ours-stale" | "foreign";

/** What `agent mcp` reports for one harness; "unreadable" is a file that could not be read or parsed. */
export interface McpRegistrationInspection {
  path: string;
  status: McpRegistrationStatus | "unreadable";
}

/** What a take-back found: ours taken out, nothing of ours there, a foreign entry left alone, or a
 *  file that refused the read or the write. */
export type McpRemovalOutcome = "removed" | "absent" | "foreign" | "failed";

/** What a take-back did, and where. */
export interface McpRemoval {
  /** The verdict, an McpRemovalOutcome. */
  outcome: McpRemovalOutcome;

  /** The file the outcome was judged at: a sweep over several files names the decisive one. */
  path: string;
}

/** What every harness answers about its registration (Harness.mcp): the file, its verdict, and the
 *  take-back `agent mcp --remove` runs. */
export interface McpRegistrar {
  /** The file the registration lives in, resolved now. */
  path(): string;

  /** The registration as the file holds it; never creates the file. */
  inspect(): McpRegistrationInspection;

  /** Takes ours out of the file, or the files, and says where it was judged. */
  remove(): McpRemoval;
}

/** The record as copilot-env writes it. */
export interface McpEntryRecord {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/** The record's fields as a client's file holds them (`command`, `args`, `env`), before the judge
 *  types them. */
type McpEntryFields = Record<string, unknown>;

/** How one client spells the record in its file. */
export interface McpClient {
  /** The PATH spelling the client expands in env values. Null writes no PATH: a literal would replace it. */
  pathExpansion: string | null;

  /** The stored entry's fields; undefined for none, "foreign" for a transport that is not a
   *  stdio command of the client's own shape. */
  fields(entry: unknown): McpEntryFields | "foreign" | undefined;

  /** The record as the client's file spells it. */
  render(record: McpEntryRecord): Record<string, unknown>;
}

/** The `agent` subcommand a profile's server is spawned with, `agent profile [<name>] mcp --serve`:
 *  one spelling for every registration writer and reader, Claude Desktop's rows, and the 4.0.9
 *  migration's rewrite of the old shape. */
export function mcpServeArgs(profile: Profile): string[] {
  return ["profile", ...(profile === null ? [] : [profile]), "mcp", "--serve"];
}

/** The entry under our name in a client's server table. */
export function ownMcpEntry(servers: Record<string, unknown>): unknown {
  return servers[MCP_SERVER_NAME];
}

/** Our entry's dotted place in a client's file, for a write ledger's line: `prefix` is the path of
 *  the table it sits in. */
export function mcpServerLabel(prefix: readonly string[]): string {
  return [...prefix, MCP_SERVER_NAME].join(".");
}

/** The dotted env leaves but PATH of EVERY server in the table, for a dry run to print redacted: a
 *  user's value there (a proxy URL with a credential) is theirs to see, never the plan's to print,
 *  and a sibling's rides along in a text diff of a file no doc parser takes (a link to an
 *  extensionless target). `tablePath` is the server table's place in the file, `envKey` the
 *  client's spelling of the env. */
export function mcpEnvSecretLeaves(
  doc: Record<string, unknown>,
  tablePath: readonly string[],
  envKey: string,
): string[] {
  let node: unknown = doc;
  for (const key of tablePath) node = isRecord(node) ? node[key] : undefined;
  if (!isRecord(node)) return [];
  const leaves: string[] = [];
  for (const [name, entry] of Object.entries(node)) {
    const env = isRecord(entry) ? entry[envKey] : undefined;
    if (!isRecord(env)) continue;
    for (const key of Object.keys(env)) {
      if (key !== "PATH") leaves.push(dottedKey([...tablePath, name, envKey, key]));
    }
  }
  return leaves;
}

/** The client whose entry IS the record (Codex, grok, Antigravity): no transport key around it. */
export function recordClient(pathExpansion: string | null): McpClient {
  return {
    pathExpansion,
    fields(entry) {
      if (entry === undefined) return undefined;
      return isRecord(entry) ? entry : "foreign";
    },
    render: (record) => ({ ...record }),
  };
}

/** Only an absolute answer is a stable binary for another process to spawn: a relative PATH entry
 *  answers relative on Windows. Null never renders a verdict. */
export function resolveExecutablePath(command: string): string | null {
  const path = resolveCommand(command);
  return path !== null && isAbsolute(path) ? path : null;
}

/** MCP clients start servers with a minimal environment and the gh-cli credential needs `gh`, so
 *  gh's directory goes in front of the client's PATH expansion (nothing the client had is lost).
 *  Undefined when gh is not on PATH at wiring time, or the client expands nothing. */
export function serverPathEnv(
  ghPath: string | null,
  pathExpansion: string | null,
): { PATH: string } | undefined {
  if (ghPath === null || pathExpansion === null) return undefined;
  return { PATH: `${dirname(ghPath)}${delimiter}${pathExpansion}` };
}

function stringMap(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const parsed = v.safeParse(STRING_MAP, value);
  return parsed.success ? parsed.output : null;
}

/** The one env key copilot-env owns is PATH: a user's other keys on the entry (a proxy, say) stay
 *  through a rewrite. When gh does not resolve from THIS process (a wiring pass started with a
 *  minimal PATH), the PATH already recorded in `previousEnv` stays too: a rewrite never downgrades
 *  a working registration. A client that expands nothing gets no PATH of ours, and keeps its env. */
export function managedMcpEntry(
  ghPath: string | null,
  pathExpansion: string | null,
  previousEnv?: unknown,
): McpEntryRecord {
  const { command, args } = agentLauncherCommand(MCP_SERVE_SUBARGS);
  const env = { ...stringMap(previousEnv), ...serverPathEnv(ghPath, pathExpansion) };
  return { command, args, ...(Object.keys(env).length > 0 ? { env } : {}) };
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
  client: McpClient,
  ghPath: string | null = resolveExecutablePath("gh"),
  subArgs: readonly string[] = MCP_SERVE_SUBARGS,
): McpRegistrationStatus {
  const fields = client.fields(entry);
  if (fields === undefined) return "absent";
  if (fields === "foreign") return "foreign";
  const { command, args } = fields;
  if (typeof command !== "string" || !Array.isArray(args)) return "foreign";
  const managed = agentLauncherCommand(subArgs);
  // PATH is the one env key judged: the rest of the env is the user's, whatever it holds.
  const wanted = serverPathEnv(ghPath, client.pathExpansion);
  const env = isRecord(fields.env) ? fields.env : {};
  const sameEnv = wanted === undefined || env.PATH === wanted.PATH;
  if (command === managed.command && sameStrings(args, managed.args) && sameEnv) {
    return "ours-current";
  }
  const moved =
    process.platform === "win32"
      ? movedWindowsLauncher(command, args, managed.args, subArgs)
      : movedPosixLauncher(command, args, subArgs);
  return moved ? "ours-stale" : "foreign";
}

/** What a pass did to the client's server table. */
export interface McpSettlement {
  /** The entry's verdict before the pass. `unreadable` is a server table that is not a table, left as it is. */
  status: McpRegistrationStatus | "unreadable";

  /** Whether the table changed: ours written over an absent or stale slot, or taken out. */
  changed: boolean;
}

/** One pass over a client's server table, in place: with `wire` on, ours lands over an absent or
 *  stale slot and a current one stands; off, ours goes; a foreign entry is left either way. A
 *  rewrite replaces the fields copilot-env owns and keeps every other key of the entry (a client's
 *  `disabled`, a timeout): the user's and the client's settings on our server survive a moved
 *  checkout. The caller owns the table's place in the file and drops it when emptied. */
export function settleMcpServers(
  servers: Record<string, unknown>,
  wire: boolean,
  client: McpClient,
  ghPath: string | null = resolveExecutablePath("gh"),
): McpSettlement {
  const existing = ownMcpEntry(servers);
  const status = classifyMcpEntry(existing, client, ghPath);
  if (wire) {
    if (status !== "absent" && status !== "ours-stale") return { status, changed: false };
    const previous = client.fields(existing);
    const previousEnv = previous === undefined || previous === "foreign" ? undefined : previous.env;
    const rendered = client.render(managedMcpEntry(ghPath, client.pathExpansion, previousEnv));
    servers[MCP_SERVER_NAME] = isRecord(existing) ? { ...existing, ...rendered } : rendered;
    return { status, changed: true };
  }
  if (status !== "ours-current" && status !== "ours-stale") return { status, changed: false };
  delete servers[MCP_SERVER_NAME];
  return { status, changed: true };
}
