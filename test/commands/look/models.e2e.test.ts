import { afterEach } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { printProxyModels } from "../../../src/commands/auth/identity.ts";
import { modelTableLines } from "../../../src/commands/auth/model_table.ts";
import { type ModelListEntry, parseModelList } from "../../../src/copilot/models/model_list.ts";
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

// What would drift silently: a row no harness can run sitting among the ones it can, a slot group
// landing in the wrong column, or the header showing for a single group, where it labels nothing.
test("modelTableLines groups by vendor, a vendor's runnable rows first (chat before the rest) and its unrunnable ones last, Other last; the slot groups sit between name and details, headed once there are two", () => {
  const entry = (over: Partial<ModelListEntry>): ModelListEntry => ({
    id: "x",
    name: null,
    vendor: null,
    type: "chat",
    contextWindow: null,
    maxOutput: null,
    preview: false,
    ...over,
  });
  const models: ModelListEntry[] = [
    entry({ id: "mystery-model" }),
    entry({ id: "text-embedding-3-small", vendor: "OpenAI", type: "embeddings" }),
    // Sorts before gpt-5.5 by id, yet an unrunnable row lands after every runnable one, the
    // embeddings row included.
    entry({ id: "gpt-4.1", name: "GPT-4.1", vendor: "OpenAI" }),
    entry({
      id: "gpt-5.5",
      name: "GPT-5.5",
      vendor: "OpenAI",
      contextWindow: 128000,
      preview: true,
    }),
    entry({ id: "claude-opus-4.8", vendor: "Anthropic", maxOutput: 32000, unlisted: true }),
  ];
  const unrunnable = (model: ModelListEntry): boolean => model.id === "gpt-4.1";
  const groups = (model: ModelListEntry): string[] => [
    model.id === "gpt-4.1" ? "..v" : "c.v",
    model.id === "gpt-5.5" ? "cdv" : "",
  ];

  expect(modelTableLines(models, { width: null, color: false })).toEqual([
    "   Anthropic",
    "     claude-opus-4.8                  32K out, unlisted",
    "   OpenAI",
    "     gpt-4.1                 GPT-4.1",
    "     gpt-5.5                 GPT-5.5  128K context, preview",
    "     text-embedding-3-small           embeddings",
    "   Other",
    "     mystery-model",
  ]);
  expect(
    modelTableLines(models, {
      slots: { header: ["1"], cells: (model) => groups(model).slice(0, 1) },
      unrunnable,
      width: null,
      color: false,
    }),
  ).toEqual([
    "   Anthropic",
    "     claude-opus-4.8                  c.v  32K out, unlisted",
    "   OpenAI",
    "     gpt-5.5                 GPT-5.5  c.v  128K context, preview",
    "     text-embedding-3-small           c.v  embeddings",
    "     gpt-4.1                 GPT-4.1  ..v",
    "   Other",
    "     mystery-model                    c.v",
  ]);
  expect(
    modelTableLines(models, {
      slots: { header: ["1", "2"], cells: groups },
      unrunnable,
      width: null,
      color: false,
    }),
  ).toEqual([
    "     model                   name     1    2    details",
    "     ----------------------  -------  ---  ---  ---------------------",
    "   Anthropic",
    "     claude-opus-4.8                  c.v       32K out, unlisted",
    "   OpenAI",
    "     gpt-5.5                 GPT-5.5  c.v  cdv  128K context, preview",
    "     text-embedding-3-small           c.v       embeddings",
    "     gpt-4.1                 GPT-4.1  ..v",
    "   Other",
    "     mystery-model                    c.v",
  ]);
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
    removeDir(home);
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
        await printProxyModels(null, false);
      } catch (e) {
        refused = e;
      }
      if (!(refused instanceof ScannableError)) {
        throw new Error("the listing did not refuse as parts");
      }
      expect(refused.message.split("\n")[0]).toMatch(
        /^could not list models via the local proxy \(port \d+\): .* is not valid JSON\.; check `agent health`$/,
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

// What would drift silently: the view answering from a proxy that is down, or a harness flag
// reading the proxy, which sends one identity for every harness.
test("models fails actionably offline: --proxy names the down proxy and `agent start`, and the view and a harness's list name the missing credential and `agent auth`", () => {
  const cases: { args: string[]; needles: string[] }[] = [
    { args: ["--proxy"], needles: ["proxy is not running", "agent start"] },
    { args: [], needles: ["no GitHub credential", "agent auth"] },
    { args: ["--antigravity"], needles: ["GitHub Copilot Direct", "no GitHub credential"] },
    {
      args: ["--proxy", "--antigravity"],
      needles: ["option '--antigravity' cannot be used with option '--proxy'"],
    },
  ];
  for (const { args, needles } of cases) {
    const label = args.join(" ") || "(the view)";
    const { exitCode, out } = runModelsCli(args);
    expect(exitCode, label).toBe(1);
    for (const needle of needles) expect(out, `${label}: ${needle}`).toContain(needle);
  }
});

// What would drift silently: the read alias growing a flag that writes the pin or reads it back,
// on either of its two registrations.
test("models takes none of the pin's flags, as `agent models` or as `agent profile models`", () => {
  const home = tempDir("copilot-models-");
  try {
    for (const command of [["models"], ["profile", "models"]]) {
      for (const flag of [["--set", "auto"], ["--get"], ["--del"]]) {
        const label = [...command, ...flag].join(" ");
        const proc = runCli([...command, ...flag], {
          env: { ...process.env, COPILOT_API_HOME: home },
        });
        expect(proc.exitCode, label).toBe(1);
        expect(proc.stderr, label).toContain(`unknown option '${flag[0]}'`);
      }
    }
  } finally {
    removeDir(home);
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
  const { exitCode, out } = runModelsCli([], (home) => seedDirectProfile(home, "p1"), "p1");
  expect(exitCode).toBe(1);
  expect(out).toContain("no GitHub credential configured for profile 'p1'");
  expect(out).toContain("agent profile p1 auth");
  expect(out).toContain("never falls back");
});
