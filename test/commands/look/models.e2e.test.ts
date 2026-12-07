import { afterEach } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  formatTokens,
  identityLegend,
  renderModelTable,
  runModels,
} from "../../../src/commands/look/models.ts";
import {
  type DirectModelRow,
  type ModelListEntry,
  parseModelList,
} from "../../../src/copilot/models/model_list.ts";
import type { IdentityColumn } from "../../../src/harness/direct_models.ts";
import { releaseFileLock } from "../../../src/lib/fs/file_lock.ts";
import { ScannableError } from "../../../src/lib/terminal/message.ts";
import { acquireDaemonLockForLife, daemonLockPath } from "../../../src/proxy/daemon/daemon_lock.ts";
import { writeRunState } from "../../helpers/agent_files.ts";
import { defaultHomeDir, envSnapshot, isolateProxyHome } from "../../helpers/env.ts";
import { closeServer, listenEphemeral } from "../../helpers/net.ts";
import { runCli } from "../../helpers/run.ts";
import { expect, removeDir, tempDir, test } from "../../helpers/testing.ts";

// --- parseModelList (pure) ----------------------------------------------------

const MODEL_LIST_ROWS: (
  | { name: string; body: unknown; entries: ModelListEntry[] }
  | { name: string; body: unknown; throws: string }
)[] = [
  {
    name: "id/name/vendor/type/limits are extracted and the list is sorted by id",
    body: {
      data: [
        {
          id: "gpt-5.5",
          name: "GPT-5.5",
          vendor: "OpenAI",
          preview: false,
          capabilities: {
            type: "chat",
            limits: { max_context_window_tokens: 128000, max_output_tokens: 16384 },
          },
        },
        {
          id: "claude-opus-4.8",
          name: "Claude Opus 4.8",
          vendor: "Anthropic",
          preview: true,
          capabilities: {
            type: "chat",
            limits: { max_context_window_tokens: 200000, max_output_tokens: 32000 },
          },
        },
      ],
    },
    entries: [
      {
        id: "claude-opus-4.8",
        name: "Claude Opus 4.8",
        vendor: "Anthropic",
        type: "chat",
        contextWindow: 200000,
        maxOutput: 32000,
        preview: true,
      },
      {
        id: "gpt-5.5",
        name: "GPT-5.5",
        vendor: "OpenAI",
        type: "chat",
        contextWindow: 128000,
        maxOutput: 16384,
        preview: false,
      },
    ],
  },
  {
    name: "ids stay verbatim ([1m] suffix) and duplicates merge field-wise",
    body: {
      data: [
        {
          id: "claude-opus-4.8[1m]",
          capabilities: { limits: { max_context_window_tokens: 1048576 } },
        },
        { id: "claude-opus-4.8[1m]", name: "Claude Opus 4.8 (1M)", vendor: "Anthropic" },
      ],
    },
    entries: [
      {
        id: "claude-opus-4.8[1m]",
        name: "Claude Opus 4.8 (1M)",
        vendor: "Anthropic",
        type: null,
        contextWindow: 1048576,
        maxOutput: null,
        preview: false,
      },
    ],
  },
  {
    name: "preview merges any-true and an empty-string id is skipped",
    body: {
      data: [
        { id: "gpt-6-preview" },
        { id: "gpt-6-preview", preview: true },
        { id: "", name: "unaddressable" },
      ],
    },
    entries: [
      {
        id: "gpt-6-preview",
        name: null,
        vendor: null,
        type: null,
        contextWindow: null,
        maxOutput: null,
        preview: true,
      },
    ],
  },
  {
    name: "junk entries are tolerated",
    body: { data: [{ id: "gpt-5.5" }, "junk", 42, { name: "no id" }, { id: 7 }] },
    entries: [
      {
        id: "gpt-5.5",
        name: null,
        vendor: null,
        type: null,
        contextWindow: null,
        maxOutput: null,
        preview: false,
      },
    ],
  },
  { name: "an empty data array is an empty catalog", body: { data: [] }, entries: [] },
  // No data array is schema drift, not an empty catalog.
  { name: "a null body", body: null, throws: "unexpected /models response shape" },
  { name: "an empty object", body: {}, throws: "unexpected /models response shape" },
  {
    name: "a data field that is not an array",
    body: { data: "nope" },
    throws: "unexpected /models response shape",
  },
  { name: "a bare array", body: [], throws: "unexpected /models response shape" },
];

test("parseModelList: every /models body shape maps to its entries or the schema-drift error", () => {
  for (const row of MODEL_LIST_ROWS) {
    if ("throws" in row) {
      expect(() => parseModelList(row.body), row.name).toThrow(row.throws);
      continue;
    }
    expect({ name: row.name, entries: parseModelList(row.body) }).toEqual({
      name: row.name,
      entries: row.entries,
    });
  }
});

// --- formatting (pure) ---------------------------------------------------------

test("formatTokens humanizes limits", () => {
  expect(formatTokens(500)).toBe("500");
  expect(formatTokens(16384)).toBe("16k");
  expect(formatTokens(128000)).toBe("128k");
  expect(formatTokens(200000)).toBe("200k");
  // Values that would round to 1000k promote to the M tier instead.
  expect(formatTokens(999500)).toBe("1M");
  expect(formatTokens(1048576)).toBe("1M");
  expect(formatTokens(1500000)).toBe("1.5M");
});

test("renderModelTable groups by vendor; within one the identity in force's rows first (chat before the rest), refused rows last; unknown vendor last; one slot per identity", () => {
  const entry = (over: Partial<DirectModelRow>): DirectModelRow => ({
    id: "x",
    name: null,
    vendor: null,
    type: "chat",
    contextWindow: null,
    maxOutput: null,
    preview: false,
    identities: [],
    ...over,
  });
  const column: IdentityColumn = {
    slots: [
      { identity: "codex", answered: true },
      { identity: "copilot-developer-cli", answered: false },
      { identity: "vscode-chat", answered: true },
    ],
    inForce: "codex",
    viewpoint: null,
    harnesses: { claude: "codex", codex: "codex", antigravity: "copilot-developer-cli" },
  };
  const models: DirectModelRow[] = [
    entry({ id: "mystery-model", identities: [] }),
    entry({
      id: "text-embedding-3-small",
      vendor: "OpenAI",
      type: "embeddings",
      identities: ["codex"],
    }),
    // Sorts before gpt-5.5 by id, yet a row the identity in force refuses lands after every row
    // it serves, the embeddings one included.
    entry({ id: "gpt-4.1", name: "GPT-4.1", vendor: "OpenAI", identities: ["vscode-chat"] }),
    entry({
      id: "gpt-5.5",
      name: "GPT-5.5",
      vendor: "OpenAI",
      contextWindow: 128000,
      preview: true,
      identities: ["codex", "vscode-chat"],
    }),
    entry({ id: "claude-opus-4.8", vendor: "Anthropic", maxOutput: 32000, identities: ["codex"] }),
  ];
  const table = renderModelTable({ kind: "direct", models, column }, null, false);
  const lines = table.split("\n");
  expect(lines[0]).toBe("   Anthropic");
  expect(lines[1]).toMatch(/claude-opus-4\.8\s+c\?\.\s+32k out$/); // the cli slot is unknown, not absent
  expect(lines[2]).toBe("   OpenAI");
  expect(lines[3]).toMatch(/gpt-5\.5\s+GPT-5\.5\s+c\?v\s+128k context, preview$/);
  expect(lines[4]).toMatch(/text-embedding-3-small\s+c\?\.\s+embeddings$/);
  expect(lines[5]).toMatch(/gpt-4\.1\s+GPT-4\.1\s+\.\?v$/);
  expect(lines[6]).toBe("   Other");
  expect(lines[7]).toMatch(/mystery-model\s+\.\?\.$/);
  expect(identityLegend(column)).toBe(
    "identities: c codex*  d copilot-developer-cli (? no catalog answer)  v vscode-chat  (* in force)",
  );

  // A proxy listing sees one catalog: no slot column, chat first, id order.
  const proxied = renderModelTable({ kind: "proxy", models }, null, false).split("\n");
  expect(proxied[3]).toMatch(/gpt-4\.1\s+GPT-4\.1$/);
  expect(proxied[4]).toMatch(/gpt-5\.5\s+GPT-5\.5\s+128k context, preview$/);
});

// --- CLI wiring (offline: isolated home, no credential) -------------------------

// An empty COPILOT_API_HOME keeps every case offline: the proxy reads as down without a port
// probe, and Direct fails on the missing credential before any fetch.
/** `agent profile [<name>] models <args>` in a scratch data home. */
function runModelsCli(
  args: string[],
  seed?: (home: string) => void,
  profile?: string,
): { exitCode: number | null; out: string } {
  return runProfileVerb("models", seed, profile, args);
}

function runProfileVerb(
  verb: string,
  seed?: (home: string) => void,
  profile?: string,
  args: string[] = [],
): { exitCode: number | null; out: string } {
  const home = tempDir("copilot-models-");
  try {
    seed?.(home);
    const proc = runCli(["profile", ...(profile === undefined ? [] : [profile]), verb, ...args], {
      env: { ...process.env, CONSOLA_LEVEL: "5", COPILOT_API_HOME: home },
    });
    return { exitCode: proc.exitCode, out: proc.stdout + proc.stderr };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const restoreEnv = envSnapshot();
let dir = "";

afterEach(() => {
  restoreEnv();
  if (dir !== "") dir = removeDir(dir);
});

// The specimen: with the proxy up, a default config.json that is not JSON reaches the store's
// refusal through fetchRawModels() and ensureApiKey(), and the command's rethrow had made it one
// string, so at a 12-column stderr the recovery row printed as "  fix the" over "    file".
test("models --proxy on a config.json that is not JSON rethrows the store's refusal with its parts: at 12 columns its recovery rows are the only lines wider, each one line", async () => {
  dir = isolateProxyHome("copilot-models-refusal-");
  const home = defaultHomeDir();
  writeFileSync(join(home, "config.json"), "{ not json");
  // The proxy reads as up: this process holds the daemon.lock as the tracked pid, and a listener
  // answers the port probe.
  const { server, port } = await listenEphemeral();
  try {
    expect(acquireDaemonLockForLife(home, { waitMs: 0 })).toBe(true);
    try {
      writeRunState({ pid: process.pid, port });
      let refused: unknown;
      try {
        await runModels({ mode: "proxy", harness: null });
      } catch (e) {
        refused = e;
      }
      if (!(refused instanceof ScannableError)) {
        throw new Error("the listing did not refuse as parts");
      }
      expect(refused.message.split("\n")[0]).toMatch(
        /^could not list models via the local proxy \(port \d+\): .* is not valid JSON\.; check `agent health` \(or use --direct\)$/,
      );
      expect(
        refused.scannable
          .fit(12)
          .split("\n")
          .filter((line) => line.length > 12),
      ).toEqual(["  fix the file", "  delete the file"]);
    } finally {
      releaseFileLock(daemonLockPath(home));
    }
  } finally {
    await closeServer(server);
  }
});

/** profiles.<name> carries no credential, so `agent profile <name> models` must hard-fail. The root-level pair
 *  is the pre-3.5.6 legacy shape: CopilotEnvState reads the default slot only from profiles.default
 *  (src/store/env_state.ts), so no resolvable default credential exists here for a fallback
 *  regression to reach. */
function seedDirectProfile(home: string, name: string): void {
  writeFileSync(
    join(home, "state.json"),
    JSON.stringify({
      profiles: {
        default: {
          githubToken: "gho_default-credential-must-never-be-used",
          authProvider: "gh-token",
        },
        [name]: { mode: "direct" },
      },
    }),
  );
}

test("models fails actionably offline: --proxy names the down proxy and `agent start`, auto falls back to Direct and names the missing credential and `agent auth`", () => {
  const cases: { args: string[]; needles: string[] }[] = [
    { args: ["--proxy"], needles: ["proxy is not running", "agent start"] },
    { args: [], needles: ["GitHub Copilot Direct", "no GitHub credential", "agent auth"] },
    // A harness flag is a Direct identity: it never reads the proxy, and Commander refuses the pair.
    { args: ["--antigravity"], needles: ["GitHub Copilot Direct", "no GitHub credential"] },
    {
      args: ["--proxy", "--antigravity"],
      needles: ["option '--antigravity' cannot be used with option '--proxy'"],
    },
  ];
  for (const { args, needles } of cases) {
    const label = args.join(" ") || "(auto)";
    const { exitCode, out } = runModelsCli(args);
    expect(exitCode, label).toBe(1);
    for (const needle of needles) expect(out, `${label}: ${needle}`).toContain(needle);
  }
});

// --- a named profile ---------------------------------------------------------------

test("profile models and profile health with an unknown name hard-fail naming the known profiles", () => {
  // Two verbs with their own profile lookups (health resolves the target itself); one refusal.
  for (const verb of ["models", "health"]) {
    const none = runProfileVerb(verb, undefined, "nope");
    expect(none.exitCode, verb).toBe(1);
    expect(none.out, verb).toContain("no such profile 'nope'.\n  no profiles exist");

    const known = runProfileVerb(verb, (home) => seedDirectProfile(home, "p1"), "nope");
    expect(known.exitCode, verb).toBe(1);
    expect(known.out, verb).toContain("no such profile 'nope'.\n  known profiles: p1");
  }
});

test("profile models never falls back: a credential-less direct profile hard-fails", () => {
  const { exitCode, out } = runModelsCli(
    ["--direct"],
    (home) => seedDirectProfile(home, "p1"),
    "p1",
  );
  expect(exitCode).toBe(1);
  expect(out).toContain("no GitHub credential configured for profile 'p1'");
  expect(out).toContain("agent profile p1 auth");
  expect(out).toContain("never falls back");
});
