// The judge and the settle behind every harness's registration. What would drift silently: a
// client file reading a moved checkout's entry as foreign (never upgraded, never taken back), a
// bare `agent` from someone's PATH as ours (deleted on a take-back), one client's shape judged by
// another's spelling, or a rewrite dropping a user's own settings on our entry.
import { delimiter, dirname, join } from "node:path";
import { CLAUDE_MCP_CLIENT } from "../../../src/harness/claude/mcp_registration.ts";
import { agentLauncherCommand } from "../../../src/harness/launcher.ts";
import { OPENCODE_MCP_CLIENT } from "../../../src/harness/opencode/mcp_registration.ts";
import {
  classifyMcpEntry,
  DOLLAR_BRACE_PATH,
  MCP_SERVE_SUBARGS,
  type McpClient,
  managedMcpEntry,
  mcpEnvSecretLeaves,
  recordClient,
  serverPathEnv,
  settleMcpServers,
} from "../../../src/harness/wiring/mcp_entry.ts";
import { expect, test } from "../../helpers/testing.ts";

/** Windows spells the launcher and gh differently, so the fixtures follow the platform. */
const WIN = process.platform === "win32";

/** A gh the judge is told about, so no case depends on the machine's PATH. */
const GH = join(WIN ? "C:\\tools\\gh" : "/opt/homebrew/bin", WIN ? "gh.exe" : "gh");

/** The launcher this checkout writes, under the serve subcommand: the record's two fields. */
const LAUNCHER = (({ command, args }) => ({ command, args }))(
  agentLauncherCommand(MCP_SERVE_SUBARGS),
);

/** A client whose entry is the record alone and expands no PATH. */
const PLAIN = recordClient(null);

/** A client whose entry is the record alone with the brace PATH expansion. */
const BRACE = recordClient(DOLLAR_BRACE_PATH);

/** A user's own env key beside ours. */
const USER_ENV = { HTTPS_PROXY: "http://proxy.example" };

function movedCheckout(record: Record<string, unknown>): Record<string, unknown> {
  return WIN
    ? {
        ...record,
        args: (record.args as string[]).map((a) =>
          /[\\/]bin[\\/]agent\.ps1$/i.test(a) ? "C:\\somewhere\\else\\bin\\agent.ps1" : a,
        ),
      }
    : { ...record, command: "/somewhere/else/bin/agent" };
}

/** `entry` with the client's own toggle and a user's env key, in the client's env spelling. */
function withUserSettings(
  entry: Record<string, unknown>,
  client: McpClient,
): Record<string, unknown> {
  const envKey = client === OPENCODE_MCP_CLIENT ? "environment" : "env";
  const env = { ...(entry[envKey] as Record<string, string> | undefined), ...USER_ENV };
  return { ...entry, disabled: true, [envKey]: env };
}

test("serverPathEnv spells gh's directory in front of the client's own PATH expansion, or nothing", () => {
  expect(serverPathEnv(GH, DOLLAR_BRACE_PATH)).toEqual({
    PATH: `${dirname(GH)}${delimiter}\${PATH}`,
  });
  expect(serverPathEnv(GH, "{env:PATH}")).toEqual({ PATH: `${dirname(GH)}${delimiter}{env:PATH}` });
  expect(serverPathEnv(null, DOLLAR_BRACE_PATH)).toBeUndefined();
  expect(serverPathEnv(GH, null)).toBeUndefined();
});

// What would drift silently: a rewrite dropping a user's own env key beside our PATH, or writing a
// PATH for a client that would take it literally.
test("a rewrite owns env.PATH alone: a recorded PATH stays while gh is unseen, a user's other keys stay always, and a client that expands nothing gets no PATH of ours", () => {
  const recorded = { PATH: `/somewhere/bin${delimiter}\${PATH}`, ...USER_ENV };
  expect(managedMcpEntry(null, DOLLAR_BRACE_PATH, recorded)).toEqual({
    ...LAUNCHER,
    env: recorded,
  });
  expect(managedMcpEntry(GH, DOLLAR_BRACE_PATH, recorded)).toEqual({
    ...LAUNCHER,
    env: { ...USER_ENV, ...serverPathEnv(GH, DOLLAR_BRACE_PATH) },
  });
  expect(managedMcpEntry(GH, null, { FOO: "1" })).toEqual({ ...LAUNCHER, env: { FOO: "1" } });
  expect(managedMcpEntry(GH, null)).toEqual(LAUNCHER);
  // An env that is not a map of strings is not one we wrote.
  expect(managedMcpEntry(null, DOLLAR_BRACE_PATH, { PATH: 5 })).toEqual(LAUNCHER);
});

test("classifyMcpEntry: ours-current, ours-stale, foreign, and absent, from the whole entry shape, under each client's spelling", () => {
  const managed = { ...LAUNCHER, env: serverPathEnv(GH, DOLLAR_BRACE_PATH) };
  const args = LAUNCHER.args;
  const rows: { client: McpClient; entry: unknown; status: string; posix?: true }[] = [
    { client: CLAUDE_MCP_CLIENT, entry: undefined, status: "absent" },
    { client: CLAUDE_MCP_CLIENT, entry: { type: "stdio", ...managed }, status: "ours-current" },
    // Missing type counts as stdio (Claude's own default).
    { client: CLAUDE_MCP_CLIENT, entry: managed, status: "ours-current" },
    { client: CLAUDE_MCP_CLIENT, entry: { type: "http", ...managed }, status: "foreign" },
    { client: CLAUDE_MCP_CLIENT, entry: { command: 5 }, status: "foreign" },
    { client: CLAUDE_MCP_CLIENT, entry: "nope", status: "foreign" },
    // A bare `agent` from someone's PATH is foreign, not ours-stale; only a launcher path shaped
    // like ours, running our subcommand, is a moved checkout.
    {
      client: CLAUDE_MCP_CLIENT,
      entry: { command: "agent", args: ["mcp"] },
      status: "foreign",
      posix: true,
    },
    {
      client: CLAUDE_MCP_CLIENT,
      entry: { command: "agent", args: [...MCP_SERVE_SUBARGS] },
      status: "foreign",
      posix: true,
    },
    {
      client: CLAUDE_MCP_CLIENT,
      entry: { command: "/usr/local/agent", args: ["mcp"] },
      status: "foreign",
      posix: true,
    },
    {
      client: CLAUDE_MCP_CLIENT,
      entry: { command: "/elsewhere/bin/agent", args: [...MCP_SERVE_SUBARGS] },
      status: "ours-stale",
      posix: true,
    },
    // Malformed launcher argvs are never reclaimed; our launcher shape running some OTHER
    // subcommand is not a registration of ours either.
    {
      client: CLAUDE_MCP_CLIENT,
      entry: { ...managed, args: [...args, "extra"] },
      status: "foreign",
    },
    {
      client: CLAUDE_MCP_CLIENT,
      entry: { ...managed, args: args.slice(0, -2) },
      status: "foreign",
    },
    {
      client: CLAUDE_MCP_CLIENT,
      entry: { ...managed, args: args.map((a) => (a === "--serve" ? "--verbose" : a)) },
      status: "foreign",
    },
    // The env decides between current and stale only where the client expands a PATH, and only
    // through its PATH key: a user's other env keys, and a client's own toggle, are theirs.
    { client: BRACE, entry: LAUNCHER, status: "ours-stale" },
    {
      client: BRACE,
      entry: { ...managed, env: { ...managed.env, ...USER_ENV } },
      status: "ours-current",
    },
    { client: CLAUDE_MCP_CLIENT, entry: { ...managed, disabled: true }, status: "ours-current" },
    { client: PLAIN, entry: LAUNCHER, status: "ours-current" },
    { client: PLAIN, entry: { ...LAUNCHER, env: { PATH: "whatever" } }, status: "ours-current" },
    { client: PLAIN, entry: movedCheckout(LAUNCHER), status: "ours-stale" },
    // OpenCode: one array, the executable first, under `type: "local"`; the env under `environment`.
    {
      client: OPENCODE_MCP_CLIENT,
      entry: {
        type: "local",
        command: [LAUNCHER.command, ...args],
        environment: serverPathEnv(GH, "{env:PATH}"),
      },
      status: "ours-current",
    },
    {
      client: OPENCODE_MCP_CLIENT,
      entry: { type: "local", command: [LAUNCHER.command, ...args] },
      status: "ours-stale",
    },
    {
      client: OPENCODE_MCP_CLIENT,
      entry: { type: "remote", url: "https://example.com/mcp" },
      status: "foreign",
    },
    { client: OPENCODE_MCP_CLIENT, entry: { type: "local", command: [] }, status: "foreign" },
    {
      client: OPENCODE_MCP_CLIENT,
      entry: { type: "local", command: LAUNCHER.command },
      status: "foreign",
    },
  ];
  if (WIN) {
    const fileIdx = args.indexOf("-File");
    rows.push(
      // Missing script path: -File runs straight into the subargs.
      {
        client: CLAUDE_MCP_CLIENT,
        entry: { ...managed, args: [...args.slice(0, fileIdx + 1), ...args.slice(fileIdx + 2)] },
        status: "foreign",
      },
      {
        client: CLAUDE_MCP_CLIENT,
        entry: { ...managed, args: args.map((a) => (a === "-NoProfile" ? "-Profile" : a)) },
        status: "foreign",
      },
    );
  }
  // The POSIX rows spell POSIX launcher paths; they run on every platform but Windows.
  for (const { client, entry, status, posix } of rows) {
    if (posix && WIN) continue;
    expect({ entry, status: classifyMcpEntry(entry, client, GH) }).toEqual({ entry, status });
  }
});

test("settleMcpServers lands ours over an absent or stale slot, keeps a current one, leaves a foreign one, takes only ours out, and keeps a user's settings on our entry through a rewrite, in each client's spelling", () => {
  const clients: { name: string; client: McpClient }[] = [
    { name: "claude", client: CLAUDE_MCP_CLIENT },
    { name: "record", client: PLAIN },
    { name: "opencode", client: OPENCODE_MCP_CLIENT },
  ];
  for (const { name, client } of clients) {
    const ours = client.render(managedMcpEntry(GH, client.pathExpansion));
    // Stale under a client that expands a PATH: the env missing; under one that expands nothing
    // (the env never decides), a moved checkout.
    const stale =
      client.pathExpansion === null
        ? movedCheckout(client.render(managedMcpEntry(GH, null)))
        : client.render(managedMcpEntry(null, client.pathExpansion));
    const foreign = { type: "stdio", command: "npx", args: ["other"] };
    const rows: {
      state: string;
      before: Record<string, unknown>;
      wire: boolean;
      status: string;
      changed: boolean;
      after: Record<string, unknown>;
    }[] = [
      {
        state: "absent, on",
        before: { other: foreign },
        wire: true,
        status: "absent",
        changed: true,
        after: { other: foreign, "copilot-env": ours },
      },
      {
        state: "current, on",
        before: { "copilot-env": ours },
        wire: true,
        status: "ours-current",
        changed: false,
        after: { "copilot-env": ours },
      },
      {
        state: "stale, on",
        before: { "copilot-env": stale },
        wire: true,
        status: "ours-stale",
        changed: true,
        after: { "copilot-env": ours },
      },
      {
        state: "foreign, on",
        before: { "copilot-env": foreign },
        wire: true,
        status: "foreign",
        changed: false,
        after: { "copilot-env": foreign },
      },
      {
        state: "current, off",
        before: { other: foreign, "copilot-env": ours },
        wire: false,
        status: "ours-current",
        changed: true,
        after: { other: foreign },
      },
      {
        state: "stale, off",
        before: { "copilot-env": stale },
        wire: false,
        status: "ours-stale",
        changed: true,
        after: {},
      },
      {
        state: "foreign, off",
        before: { "copilot-env": foreign },
        wire: false,
        status: "foreign",
        changed: false,
        after: { "copilot-env": foreign },
      },
      {
        state: "absent, off",
        before: {},
        wire: false,
        status: "absent",
        changed: false,
        after: {},
      },
      // A moved checkout's entry carrying the client's own toggle and a user's env key keeps both.
      {
        state: "stale with settings, on",
        before: { "copilot-env": withUserSettings(stale, client) },
        wire: true,
        status: "ours-stale",
        changed: true,
        after: { "copilot-env": withUserSettings(ours, client) },
      },
    ];
    for (const row of rows) {
      const servers = structuredClone(row.before);
      const settlement = settleMcpServers(servers, row.wire, client, GH);
      expect({ name, state: row.state, ...settlement, servers }).toEqual({
        name,
        state: row.state,
        status: row.status,
        changed: row.changed,
        servers: row.after,
      });
    }
  }
});

// What would drift silently: a dry run printing a user's credential-bearing env value, on our entry
// or on a sibling server the same changed line carries.
test("mcpEnvSecretLeaves names every server's env keys but PATH, in each client's table and env spelling", () => {
  const env = { PATH: "/x", HTTPS_PROXY: "http://user:secret@proxy.example" };
  expect(
    mcpEnvSecretLeaves({ mcpServers: { "copilot-env": { env } } }, ["mcpServers"], "env"),
  ).toEqual(["mcpServers.copilot-env.env.HTTPS_PROXY"]);
  expect(
    mcpEnvSecretLeaves({ mcp_servers: { "copilot-env": { env } } }, ["mcp_servers"], "env"),
  ).toEqual(["mcp_servers.copilot-env.env.HTTPS_PROXY"]);
  expect(
    mcpEnvSecretLeaves(
      { mcp: { servers: { "copilot-env": { environment: env } } } },
      ["mcp", "servers"],
      "environment",
    ),
  ).toEqual(["mcp.servers.copilot-env.environment.HTTPS_PROXY"]);
  expect(
    mcpEnvSecretLeaves(
      { mcpServers: { other: { env }, "copilot-env": { env: { PATH: "/x" } } } },
      ["mcpServers"],
      "env",
    ),
  ).toEqual(["mcpServers.other.env.HTTPS_PROXY"]);
  expect(mcpEnvSecretLeaves({}, ["mcpServers"], "env")).toEqual([]);
});
