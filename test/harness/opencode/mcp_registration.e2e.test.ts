// The copilot-env MCP server in opencode.json. What would drift silently: the entry landing in the
// V1 place (`mcp.<name>`) or as a command string, the `{env:PATH}` spelling lost, or the take-back
// rewriting a user's other servers or a JSONC file it could not parse.
import { join } from "node:path";
import { loadOpencodeConfig, saveOpencodeConfig } from "../../../src/harness/opencode/config.ts";
import {
  OPENCODE_MCP_CLIENT,
  opencodeMcpOwned,
  opencodeMcpRegistrar,
  settleOpencodeMcpServers,
} from "../../../src/harness/opencode/mcp_registration.ts";
import { managedMcpEntry, resolveExecutablePath } from "../../../src/harness/wiring/mcp_entry.ts";
import { envSnapshot, isolateAgentHomes } from "../../helpers/env.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";
import {
  expectRedactedRemovalPreview,
  expectRemovalRows,
  SECRET_ENV_VALUE,
} from "../mcp_registrar.ts";

const restoreEnv = envSnapshot();
let dir = "";

function fresh(): void {
  restoreEnv();
  dir = removeDir(dir);
  dir = isolateAgentHomes("copilot-opencode-mcp-").dir;
}

/** The entry this checkout writes for OpenCode: one command array under `type: "local"`. */
function ours(): Record<string, unknown> {
  return OPENCODE_MCP_CLIENT.render(managedMcpEntry(resolveExecutablePath("gh"), "{env:PATH}"));
}

const OTHER = { type: "local", command: ["npx", "-y", "other-server"] };

test("settle lands the V2 entry, one command array with the executable first and `{env:PATH}` where gh is seen, under mcp.servers, each level gone when emptied, and leaves a servers value that is not an object", () => {
  fresh();
  const gh = resolveExecutablePath("gh");
  const doc: Record<string, unknown> = { theme: "example", mcp: { servers: { other: OTHER } } };
  expect(settleOpencodeMcpServers(doc, true)).toEqual({ status: "absent", changed: true });
  expect(doc).toEqual({
    theme: "example",
    mcp: { servers: { other: OTHER, "copilot-env": ours() } },
  });
  expect(opencodeMcpOwned(doc)).toBe(true);
  const entry = ours();
  expect(entry.type).toBe("local");
  expect(Array.isArray(entry.command)).toBe(true);
  if (gh !== null) {
    expect(String((entry.environment as { PATH: string }).PATH).endsWith("{env:PATH}")).toBe(true);
  }
  expect(settleOpencodeMcpServers(doc, true)).toEqual({ status: "ours-current", changed: false });
  expect(settleOpencodeMcpServers(doc, false)).toEqual({ status: "ours-current", changed: true });
  expect(doc).toEqual({ theme: "example", mcp: { servers: { other: OTHER } } });
  expect(opencodeMcpOwned(doc)).toBe(false);

  const alone: Record<string, unknown> = { mcp: { servers: { "copilot-env": ours() } } };
  expect(settleOpencodeMcpServers(alone, false).changed).toBe(true);
  expect(alone).toEqual({});

  // A hand-edit that made `servers` an array keeps every entry it holds: nothing is written over it.
  const arrayed: Record<string, unknown> = { mcp: { servers: [{ command: ["other"] }] } };
  expect(settleOpencodeMcpServers(arrayed, true)).toEqual({ status: "unreadable", changed: false });
  expect(arrayed).toEqual({ mcp: { servers: [{ command: ["other"] }] } });
});

/** The rows every registrar passes alike, in OpenCode's spelling. */
function fixture() {
  return {
    fresh,
    registrar: () => {
      const registrar = opencodeMcpRegistrar({
        load: loadOpencodeConfig,
        save: saveOpencodeConfig,
      });
      expect(registrar.path()).toBe(join(dir, ".config", "opencode", "opencode.json"));
      return registrar;
    },
    oursBesideTheirs: { theme: "x", mcp: { servers: { other: OTHER, "copilot-env": ours() } } },
    theirsAlone: { theme: "x", mcp: { servers: { other: OTHER } } },
    foreign: { mcp: { servers: { "copilot-env": { type: "local", command: ["npx", "x"] } } } },
    containerNotTable: { mcp: { servers: [{ command: ["other"] }] } },
    broken: '{\n  // mine\n  "theme": "example",\n}\n',
    oursWithSecretEnv: {
      mcp: {
        servers: {
          other: OTHER,
          "copilot-env": {
            ...ours(),
            environment: {
              ...(ours().environment as Record<string, string> | undefined),
              HTTPS_PROXY: SECRET_ENV_VALUE,
            },
          },
        },
      },
    },
    secretLeaf: "mcp.servers.copilot-env.environment.HTTPS_PROXY",
    serialize: (doc: Record<string, unknown>) => `${JSON.stringify(doc, null, 2)}\n`,
    parse: (text: string) => JSON.parse(text) as Record<string, unknown>,
  };
}

test("the registrar over opencode.json in the isolated config dir: inspect and remove take only ours and leave a user's servers, a foreign entry, and a JSONC file", () => {
  expectRemovalRows(fixture());
});

// What would drift silently: opencodeSecretLeaves dropping the MCP env leaves, so a dry run
// prints a user's proxy credential.
test("a previewed take-back prints a user's env key on our OpenCode entry redacted", async () => {
  await expectRedactedRemovalPreview(fixture());
});
