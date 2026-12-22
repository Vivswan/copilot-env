import { afterEach, mock, spyOn } from "bun:test";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { printHarnessModels, printProxyModels } from "../../../src/commands/auth/identity.ts";
import { modelTableLines } from "../../../src/commands/auth/model_table.ts";
import {
  COPILOT_CLI_INTEGRATION_ID,
  COPILOT_SANDBOX_INTEGRATION_ID,
  DEFAULT_COPILOT_API_BASE,
  INTEGRATION_ID_HEADER,
  resetIntegrationIdentityCache,
} from "../../../src/copilot/integration_identity.ts";
import { type ModelListEntry, parseModelList } from "../../../src/copilot/models/model_list.ts";
import { HARNESS_IDS, type HarnessId } from "../../../src/harness/harness.ts";
import { harnessFor } from "../../../src/harness/registry.ts";
import { releaseFileLock } from "../../../src/lib/fs/file_lock.ts";
import { ScannableError } from "../../../src/lib/terminal/message.ts";
import { acquireDaemonLockForLife, daemonLockPath } from "../../../src/proxy/daemon/daemon_lock.ts";
import { CopilotEnvState, PROFILE_MODES } from "../../../src/store/env_state.ts";
import { writeRunState } from "../../helpers/agent_files.ts";
import { withColumns } from "../../helpers/columns.ts";
import {
  defaultHomeDir,
  envSnapshot,
  isolateAgentHomes,
  isolateProxyHome,
} from "../../helpers/env.ts";
import { fetchStub } from "../../helpers/fetch_input.ts";
import { closeServer, listenEphemeral } from "../../helpers/net.ts";
import { captureChannels } from "../../helpers/output.ts";
import { runCli } from "../../helpers/run.ts";
import { expect, removeDir, tempDir, test } from "../../helpers/testing.ts";

// --- parseModelList (pure) ----------------------------------------------------

const MODEL_LIST_ROWS: (
  | { name: string; body: unknown; entries: ModelListEntry[] }
  | { name: string; body: unknown; throws: string }
)[] = [
  {
    name: "id/name/vendor/type/limits/efforts are extracted and the list is sorted by id",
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
            supports: { reasoning_effort: ["low", "medium", "high"] },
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
            supports: { reasoning_effort: [] },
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
        reasoningEfforts: null,
      },
      {
        id: "gpt-5.5",
        name: "GPT-5.5",
        vendor: "OpenAI",
        type: "chat",
        contextWindow: 128000,
        maxOutput: 16384,
        preview: false,
        reasoningEfforts: ["low", "medium", "high"],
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
        {
          id: "claude-opus-4.8[1m]",
          name: "Claude Opus 4.8 (1M)",
          vendor: "Anthropic",
          capabilities: { supports: { reasoning_effort: ["low", "high"] } },
        },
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
        reasoningEfforts: ["low", "high"],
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
        reasoningEfforts: null,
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
        reasoningEfforts: null,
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
    reasoningEfforts: null,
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
      reasoningEfforts: null,
    }),
    entry({ id: "claude-opus-4.8", vendor: "Anthropic", maxOutput: 32000, unlisted: true }),
  ];
  const unrunnable = (model: ModelListEntry): boolean => model.id === "gpt-4.1";
  const groups = (model: ModelListEntry): string[] => [
    model.id === "gpt-4.1" ? "..v" : "c.v",
    model.id === "gpt-5.5" ? "cdv" : "",
  ];

  expect(modelTableLines(models, { width: null, color: false })).toEqual([
    "Anthropic",
    "  claude-opus-4.8                  32K out, unlisted",
    "OpenAI",
    "  gpt-4.1                 GPT-4.1",
    "  gpt-5.5                 GPT-5.5  128K context, preview",
    "  text-embedding-3-small           embeddings",
    "Other",
    "  mystery-model",
  ]);
  expect(
    modelTableLines(models, {
      slots: { header: ["1"], cells: (model) => groups(model).slice(0, 1) },
      unrunnable,
      width: null,
      color: false,
    }),
  ).toEqual([
    "Anthropic",
    "  claude-opus-4.8                  c.v  32K out, unlisted",
    "OpenAI",
    "  gpt-5.5                 GPT-5.5  c.v  128K context, preview",
    "  text-embedding-3-small           c.v  embeddings",
    "  gpt-4.1                 GPT-4.1  ..v",
    "Other",
    "  mystery-model                    c.v",
  ]);
  expect(
    modelTableLines(models, {
      slots: { header: ["1", "2"], cells: groups },
      unrunnable,
      width: null,
      color: false,
    }),
  ).toEqual([
    "  model                   name     1    2    details",
    "  ----------------------  -------  ---  ---  ---------------------",
    "Anthropic",
    "  claude-opus-4.8                  c.v       32K out, unlisted",
    "OpenAI",
    "  gpt-5.5                 GPT-5.5  c.v  cdv  128K context, preview",
    "  text-embedding-3-small           c.v       embeddings",
    "  gpt-4.1                 GPT-4.1  ..v",
    "Other",
    "  mystery-model                    c.v",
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
  mock.restore();
  if (dir !== "") dir = removeDir(dir);
});

// The specimen: with the proxy up, a default config.json that is not JSON reaches the store's
// refusal through proxyAdmin() and ensureApiKey(), and the command's rethrow had made it one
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

// --- one agent's list (in process: scratch homes, a stubbed Copilot) --------------------------

/** One /models row in Copilot's own fields: a chat model in a picker, answering `endpoints`. */
function catalogRow(
  id: string,
  vendor: string,
  endpoints: string[],
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    vendor,
    model_picker_enabled: true,
    policy: { state: "enabled", terms: "" },
    capabilities: { type: "chat" },
    supported_endpoints: endpoints,
    ...over,
  };
}

/** The token limits Codex's catalog parse needs of an entry, at a window of `window` tokens, and
 *  the efforts the entry lists under `supports.reasoning_effort`, where given. */
function withLimits(window: number, efforts?: string[]): Record<string, unknown> {
  const capabilities: Record<string, unknown> = {
    type: "chat",
    limits: { max_context_window_tokens: window, max_prompt_tokens: window / 2 },
  };
  if (efforts !== undefined) capabilities.supports = { reasoning_effort: efforts };
  return { capabilities };
}

/** The hand-written catalog every agent's own header set is served. */
const AGENT_CATALOG = {
  data: [
    catalogRow("claude-alpha-5", "Anthropic", ["/v1/messages", "/chat/completions"]),
    catalogRow("claude-beta-5", "Anthropic", ["/v1/messages"]),
    catalogRow("gpt-gamma-6", "OpenAI", ["/responses"], withLimits(400_000)),
    catalogRow(
      "gpt-delta-6",
      "OpenAI",
      ["/responses", "/chat/completions"],
      withLimits(400_000, ["low", "medium", "high"]),
    ),
    // Listed twice, metadata alone and then complete: the wiring's parsers read every entry.
    { id: "gpt-theta-6" },
    catalogRow("gpt-theta-6", "OpenAI", ["/responses", "/chat/completions"], withLimits(400_000)),
    // On Codex's route with no token limits: its catalog parse drops the entry.
    catalogRow("gpt-iota-6", "OpenAI", ["/responses"]),
    // Codex's route on the `[1m]` twin alone: its catalog parse merges the two under the bare id.
    catalogRow("gpt-kappa-6", "OpenAI", ["/chat/completions"], withLimits(400_000)),
    catalogRow("gpt-kappa-6[1m]", "OpenAI", ["/responses"], withLimits(1_000_000)),
    // Listed for no picker, and a model that answers no chat request.
    catalogRow("gpt-legacy-4", "OpenAI", ["/responses", "/chat/completions"], {
      ...withLimits(400_000),
      model_picker_enabled: false,
    }),
    catalogRow("embedding-epsilon-3", "OpenAI", ["/responses", "/chat/completions"], {
      capabilities: { type: "embeddings" },
    }),
    // A policy flag turned it off; no rule reads that flag, so it stays callable.
    catalogRow("gemini-zeta-4", "Google", ["/chat/completions"], {
      policy: { state: "disabled" },
    }),
  ],
};

/** A model another identity's catalog lists and the agents' own does not; discovery verifies it. */
const VERIFIED_MODEL = "claude-eta-5";

/** That other identity's catalog: the verified model, and a 1M twin of ours that it alone lists. */
const SIBLING_CATALOG = {
  data: [
    catalogRow(
      VERIFIED_MODEL,
      "Anthropic",
      ["/v1/messages", "/responses", "/chat/completions"],
      withLimits(400_000),
    ),
    catalogRow("gpt-delta-6[1m]", "OpenAI", ["/responses"], withLimits(1_000_000)),
  ],
};

/** Ten chat rows on the chat-completions route: a two-digit count for the heading's width pin. */
const TEN_ROW_CATALOG = {
  data: Array.from({ length: 10 }, (_, i) =>
    catalogRow(`gpt-row-${i}`, "OpenAI", ["/chat/completions"]),
  ),
};

/** The default profile wired to the proxy, its Direct pair under `own`, and a Copilot that serves
 *  `catalog` to it and refuses every other identity, except SIBLING_CATALOG to the sandbox id
 *  while the CLI id is ours (the CLI id is the probe's first candidate, so a listing under the
 *  sandbox id is the probe's own verdict). The oracle names VERIFIED_MODEL in its allowlist and
 *  the small ping answers 200, so discovery verifies it servable; the oversized 1M probe is
 *  refused. */
function stubDirectCopilot(
  own = COPILOT_CLI_INTEGRATION_ID,
  catalog: unknown = AGENT_CATALOG,
): void {
  dir = isolateAgentHomes("copilot-models-list-").dir;
  // A harness's own-identity probe is held once per (harness, token, host) in a process: the
  // Copilot this stub stands up answers afresh.
  resetIntegrationIdentityCache();
  const state = new CopilotEnvState();
  state.setCredential(null, { kind: "stored", provider: "gh-token", token: "github_pat_x" });
  state.recordDefaultMode("proxy");
  state.setProfileDirectPair(null, { integrationId: own, host: DEFAULT_COPILOT_API_BASE });
  const sibling = own === COPILOT_CLI_INTEGRATION_ID ? COPILOT_SANDBOX_INTEGRATION_ID : null;
  const stub = fetchStub((url, init) => {
    if (init?.method === "POST") {
      if (url.endsWith("/responses")) {
        const allowlist = `Available models: [${VERIFIED_MODEL}]`;
        return new Response(`model not supported. ${allowlist}`, { status: 400 });
      }
      const small = String(init.body).length < 1000;
      return new Response("{}", { status: small ? 200 : 400 });
    }
    const identity = new Headers(init?.headers).get(INTEGRATION_ID_HEADER);
    if (identity === own) return Response.json(catalog);
    if (identity === sibling) return Response.json(SIBLING_CATALOG);
    return new Response("unknown identity", { status: 400 });
  });
  spyOn(globalThis, "fetch").mockImplementation(stub.fetch);
}

/** What `agent models --<harness>` prints at `columns` wide, as its lines or as its JSON document. */
async function harnessList(harness: HarnessId, json: boolean, columns = 200): Promise<string> {
  const captured = await withColumns(columns, () =>
    captureChannels(() => printHarnessModels(null, harness, json)),
  );
  return captured.stdout;
}

/** The two heading lines of a harness's list: the count, the harness, and the identity read as,
 *  then the read's source and the mode the profile records. */
function heading(count: number, harness: HarnessId, identity: string, mode: string): string[] {
  return [
    `${count} models for ${harnessFor(harness).label} as ${identity}`,
    `read from GitHub Copilot Direct; profile mode: ${mode}:`,
  ];
}

// The family aliases (`alpha`, `beta`) and `claude-small` sit in a column beside their rows. The verified unlisted
// row sits in the own catalog nowhere and names none, and the GPT ids here carry no version the
// grammar reads, so Codex's list has no column.

/** The rows of AGENT_CATALOG each agent can call, and VERIFIED_MODEL for the one whose rule reads the id alone. */
const CALLABLE_LISTS: Record<HarnessId, string[]> = {
  claude: [
    "Anthropic",
    "  claude-alpha-5    alpha, claude-small",
    "  claude-beta-5     beta",
    `  ${VERIFIED_MODEL}                           400K context, unlisted`,
  ],
  codex: [
    "OpenAI",
    "  gpt-delta-6        400K context",
    "  gpt-gamma-6        400K context",
    "  gpt-kappa-6        400K context",
    "  gpt-kappa-6[1m]    1M context",
    "  gpt-theta-6        400K context",
  ],
  antigravity: [
    "Anthropic",
    "  claude-alpha-5    alpha, claude-small",
    "Google",
    "  gemini-zeta-4",
    "OpenAI",
    "  gpt-delta-6                            400K context",
    "  gpt-kappa-6                            400K context",
    "  gpt-theta-6                            400K context",
  ],
  // grok posts on the chat-completions route and the responses route, so its callable rows are
  // agy's plus the responses-only ids, limits or not (its picker reads none).
  grok: [
    "Anthropic",
    "  claude-alpha-5     alpha, claude-small",
    "Google",
    "  gemini-zeta-4",
    "OpenAI",
    "  gpt-delta-6                             400K context",
    "  gpt-gamma-6                             400K context",
    "  gpt-iota-6",
    "  gpt-kappa-6                             400K context",
    "  gpt-kappa-6[1m]                         1M context",
    "  gpt-theta-6                             400K context",
  ],
  // OpenCode posts on the messages route too, so its rows are grok's plus the messages-only id.
  opencode: [
    "Anthropic",
    "  claude-alpha-5     alpha, claude-small",
    "  claude-beta-5      beta",
    "Google",
    "  gemini-zeta-4",
    "OpenAI",
    "  gpt-delta-6                             400K context",
    "  gpt-gamma-6                             400K context",
    "  gpt-iota-6",
    "  gpt-kappa-6                             400K context",
    "  gpt-kappa-6[1m]                         1M context",
    "  gpt-theta-6                             400K context",
  ],
};

// What would drift silently: the proxy document dropping `aliases`, carrying a map recomputed
// from the catalog in place of the daemon's live one (a failed mapping sync leaves the daemon on
// its previous map, so the two can differ), or the column missing from the proxy's table.
test("models --proxy lists the daemon's catalog with the picks of its LIVE map beside their rows, and --json carries that map under `aliases`", async () => {
  dir = isolateProxyHome("copilot-models-proxy-");
  const home = defaultHomeDir();
  // The live map says luna, where a recomputation over this catalog would say sol; the daemon's
  // own default rides along, its target listed as the Codex provider lists it, and must not show.
  const daemon = createServer((req, res) => {
    const body =
      (req.url ?? "").split("?")[0] === "/models"
        ? {
            data: [
              catalogRow("gpt-6-sol", "OpenAI", ["/responses"]),
              catalogRow("gpt-6-luna", "OpenAI", ["/responses"]),
              catalogRow("codex/codex-auto-review", "OpenAI", ["/responses"]),
            ],
          }
        : {
            modelMappings: {
              "gpt-latest": "gpt-6-luna",
              "codex-auto-review": "codex/codex-auto-review",
            },
          };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", () => resolve()));
  const port = (daemon.address() as AddressInfo).port;
  try {
    expect(acquireDaemonLockForLife(home, { waitMs: 0 })).toBe(true);
    try {
      writeRunState({ pid: process.pid, port });
      const json = JSON.parse(
        (await captureChannels(() => printProxyModels(null, true))).stdout,
      ) as { source: string; aliases: unknown; models: { id: string }[] };
      expect({ ...json, models: json.models.map((model) => model.id) }).toEqual({
        source: "proxy",
        aliases: { "gpt-latest": "gpt-6-luna" },
        models: ["codex/codex-auto-review", "gpt-6-luna", "gpt-6-sol"],
      });
      const text = await withColumns(120, () =>
        captureChannels(() => printProxyModels(null, false)),
      );
      expect(text.stdout.trimEnd().split("\n")).toEqual([
        `3 models via the local proxy (port ${port}):`,
        "OpenAI",
        "  codex/codex-auto-review",
        "  gpt-6-luna                 gpt-latest",
        "  gpt-6-sol",
      ]);
    } finally {
      releaseFileLock(daemonLockPath(home));
    }
  } finally {
    daemon.closeAllConnections();
    await closeServer(daemon);
  }
});

// What would drift silently: a list offering a model its agent's requests are refused for (a
// route its wire never posts to, a model in no picker, an embeddings model, a model only another
// identity's catalog lists), dropping the model discovery verified on Claude's own route, or a
// rule trusting the catalog's policy flag over what Copilot serves.
// A model the agent can call does not borrow the 1M row only another identity's catalog lists.
// The heading on a proxy profile once read "via GitHub Copilot Direct", the read's route as the
// profile's: it names the read and the profile's own mode apart.
test("models --<agent> lists only the rows that agent can call, the verified unlisted one among them, each family alias beside its row, and its heading counts those rows under the read and the profile's mode", async () => {
  stubDirectCopilot();
  const listed: Partial<Record<HarnessId, string[]>> = {};
  const expected: Partial<Record<HarnessId, string[]>> = {};
  for (const harness of HARNESS_IDS) {
    const rows = CALLABLE_LISTS[harness];
    const count = rows.filter((line) => line.startsWith("  ")).length;
    expected[harness] = [
      ...heading(count, harness, COPILOT_CLI_INTEGRATION_ID, "proxy (local copilot-api proxy)"),
      ...rows,
    ];
    listed[harness] = (await harnessList(harness, false)).trimEnd().split("\n");
  }
  expect(listed).toEqual(expected);
});

// What would drift silently: the route line following where the catalog was read (every mode
// reads Copilot Direct) instead of the store's slot, claiming a wiring for a slot with none, or a
// heading line wrapping at a terminal's 80 columns: the longest label under the longest identity
// Copilot hands out, at a two-digit count, once put "Direct" on a line of its own.
test("models --<agent>'s heading is two lines whole at 80 columns under the longest label and identity at a two-digit count, the route line the mode the profile records, none included", async () => {
  stubDirectCopilot(COPILOT_SANDBOX_INTEGRATION_ID, TEN_ROW_CATALOG);
  const state = new CopilotEnvState();
  const sandbox = COPILOT_SANDBOX_INTEGRATION_ID;
  const headings: Record<string, string[]> = {};
  for (const mode of [null, ...PROFILE_MODES]) {
    state.recordDefaultMode(mode);
    headings[String(mode)] = (await harnessList("antigravity", false, 80)).split("\n").slice(0, 3);
  }
  expect(headings).toEqual({
    null: [...heading(10, "antigravity", sandbox, "none (not wired)"), "OpenAI"],
    direct: [...heading(10, "antigravity", sandbox, "direct (GitHub Copilot Direct)"), "OpenAI"],
    proxy: [...heading(10, "antigravity", sandbox, "proxy (local copilot-api proxy)"), "OpenAI"],
  });
});

/** The ids CALLABLE_LISTS expects of an agent, id-sorted as the JSON lists them. */
function expectedIds(harness: HarnessId): string[] {
  return CALLABLE_LISTS[harness]
    .filter((line) => line.startsWith("  "))
    .map((line) => line.trim().split(" ")[0] ?? "")
    .sort();
}

// What would drift silently: the JSON listing other rows than the text, a row growing a field,
// the efforts an entry lists failing to reach stdout in the entry's order, or the `aliases` map
// (what a script resolving a model pin reads) naming a model the agent cannot call or the verified
// unlisted row the own catalog lacks.
test("models --<agent> --json names the rows the text lists, the aliases over those rows alone, and a row keeps the fields the listing has always printed", async () => {
  stubDirectCopilot();
  const lists = {} as Record<HarnessId, { aliases: unknown; models: { id: string }[] }>;
  for (const harness of HARNESS_IDS) lists[harness] = JSON.parse(await harnessList(harness, true));
  const ids = (harness: HarnessId): string[] => lists[harness].models.map((model) => model.id);

  expect(lists.claude.aliases).toEqual({
    alpha: "claude-alpha-5",
    "alpha[1m]": "claude-alpha-5",
    beta: "claude-beta-5",
    "beta[1m]": "claude-beta-5",
    "claude-small": "claude-alpha-5",
  });
  // The second identity lists the first row's bare id too, through the 1M twin.
  expect({ ...lists.codex, models: lists.codex.models.slice(0, 1) }).toEqual({
    source: "direct",
    harness: "codex",
    identity: COPILOT_CLI_INTEGRATION_ID,
    aliases: {},
    models: [
      {
        id: "gpt-delta-6",
        name: null,
        vendor: "OpenAI",
        type: "chat",
        contextWindow: 400_000,
        maxOutput: null,
        preview: false,
        reasoningEfforts: ["low", "medium", "high"],
        identities: [COPILOT_CLI_INTEGRATION_ID, COPILOT_SANDBOX_INTEGRATION_ID],
      },
    ],
  });
  for (const harness of HARNESS_IDS) {
    expect({ harness, ids: ids(harness) }).toEqual({ harness, ids: expectedIds(harness) });
  }
});
