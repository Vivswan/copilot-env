// The writer is the one place grok's wiring is rendered: the managed tables and the `[models]`
// roles in grok's own config.toml, the rest of that file preserved (grok edits it too), the
// credential value in a rendering of ours, and the proxy port reserved before the files land.
// Each fact here is one a reader (env, launch, health) relies on and the source does not state
// twice.
import { mock } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
  COPILOT_CLI_INTEGRATION_ID,
  DEFAULT_COPILOT_API_BASE,
  INTEGRATION_ID_HEADER,
  setIntegrationProbeFetch,
  VSCODE_CHAT_INTEGRATION_ID,
} from "../../../src/copilot/integration_identity.ts";
import {
  configureGrokConfig,
  GROK_MODELS_CLAIM,
  GROK_SWITCHES_CLAIM,
  GROK_TABLES_CLAIM,
  grokProfileArtifacts,
  grokSecretLeaves,
  removeGrokDefaultWiring,
  removeGrokProfile,
  roleClaimPath,
  stripGrokWiring,
  switchClaimPath,
  tableClaimPath,
} from "../../../src/harness/grok/config.ts";
import { readGrokEnv } from "../../../src/harness/grok/env.ts";
import { grokLaunchable } from "../../../src/harness/grok/launch.ts";
import {
  defaultGrokHome,
  grokConfigPath,
  grokEnvPath,
  grokProfileHome,
  plainGrokHome,
} from "../../../src/harness/grok/paths.ts";
import { pinGrokVersion } from "../../../src/harness/grok/version.ts";
import { directWiring } from "../../../src/harness/wiring/direct.ts";
import { grokUserAgentFor } from "../../../src/harness/wiring/direct_user_agent.ts";
import {
  DOLLAR_BRACE_PATH,
  managedMcpEntry,
  resolveExecutablePath,
} from "../../../src/harness/wiring/mcp_entry.ts";
import { withDryRun } from "../../../src/lib/fs/dry_run.ts";
import { renderDryRun } from "../../../src/lib/fs/dry_run_report.ts";
import { CI_NO_LIVE_LOOKUPS_ENV } from "../../../src/lib/os/live_lookups.ts";
import { parseToml, stringifyToml } from "../../../src/lib/text/toml.ts";
import { copilotApiResolvePort } from "../../../src/proxy/port.ts";
import { CopilotEnvConfig } from "../../../src/store/env_config.ts";
import { OwnershipLedger } from "../../../src/store/ownership.ts";
import { type Profile, parseProfileName } from "../../../src/store/profile.ts";
import { envSnapshot, isolateAgentHomes } from "../../helpers/env.ts";
import { captureChannels } from "../../helpers/output.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";

const restoreEnv = envSnapshot([CI_NO_LIVE_LOOKUPS_ENV]);
let dir = "";

/** The named profile the own-home cases use. */
const WORK = parseProfileName("work");

/** The static shape every grok write takes; its token is what the rendering must carry. */
const STATIC = { kind: "static", token: "gho_baked" } as const;

/** A loud write (the sync's): the picker is fetched, under the suite's seam the stored one stands. */
const LOUD = { quiet: false };

/** The Direct pair the cases write under: the vscode-chat identity on the default Copilot host. */
const DIRECT = directWiring(VSCODE_CHAT_INTEGRATION_ID, DEFAULT_COPILOT_API_BASE);

/** The identity probe's catalog host for the cases: every id refused but vscode-chat, so grok,
 *  which resolves its identity under its own User-Agent and never reads the slot's, lands on the
 *  id DIRECT names and the tables read as the slot would have them; the rule itself is pinned by
 *  the case whose slot is the codex identity. */
function acceptVscodeChat(_input: string, init?: RequestInit): Promise<Response> {
  const id = new Headers(init?.headers).get(INTEGRATION_ID_HEADER);
  const accepted = id === VSCODE_CHAT_INTEGRATION_ID;
  return Promise.resolve(
    accepted ? Response.json({ data: [] }) : new Response("refused", { status: 400 }),
  );
}

/** grok's switches as the user guide it ships names them (05-configuration.md, Telemetry). */
const TELEMETRY_OFF = {
  features: { telemetry: false, feedback: false },
  diagnostics: { error_reporting: false },
  telemetry: { mixpanel_enabled: false, trace_upload: false },
};

/** The Direct write most cases land: DIRECT under STATIC; the proxy cases spell theirs inline. */
const WRITE = { mode: "direct", direct: DIRECT, credential: STATIC } as const;

/** A hand-written catalog in Copilot's /models shape: its grok-4.6 sits under grok's built-in id on /responses alone, as Copilot lists it (2026-12-10). */
const CATALOG = {
  data: [
    // The chat id with a name and limits, so its table carries a name and a context_window.
    {
      id: "claude-haiku-5.5",
      name: "Claude Haiku 5.5",
      model_picker_enabled: true,
      model_picker_category: "lightweight",
      policy: { state: "enabled", terms: "" },
      capabilities: { type: "chat", limits: { max_context_window_tokens: 200000 } },
      supported_endpoints: ["/v1/messages", "/chat/completions"],
    },
    // A bare chat id, so its table carries neither a name nor a context_window.
    {
      id: "gpt-4o-mini",
      model_picker_enabled: true,
      model_picker_category: "lightweight",
      policy: { state: "enabled", terms: "" },
      capabilities: { type: "chat" },
      supported_endpoints: ["/chat/completions"],
    },
    // Responses-only with a ws variant to skip, and an effort list the menu keeps whole.
    {
      id: "gpt-6-luna",
      model_picker_enabled: true,
      model_picker_category: "lightweight",
      policy: { state: "enabled", terms: "" },
      capabilities: {
        type: "chat",
        supports: { reasoning_effort: ["none", "low", "medium", "high", "xhigh", "max"] },
      },
      supported_endpoints: ["/responses", "ws:/responses"],
    },
    // grok's built-in id, so its table shadows grok's built-in while it stands.
    {
      id: "grok-4.6",
      name: "Grok 4.6",
      model_picker_enabled: true,
      model_picker_category: "versatile",
      policy: { state: "enabled", terms: "" },
      capabilities: {
        type: "chat",
        supports: { reasoning_effort: ["low", "medium", "high", "xhigh"] },
      },
      supported_endpoints: ["/responses"],
    },
  ],
};

/** The catalog's ids as the picker renders them: every chat model, in catalog order. */
const CATALOG_IDS = ["claude-haiku-5.5", "gpt-4o-mini", "gpt-6-luna", "grok-4.6"];

/** The `reasoning_efforts` rows a table carries for grok-4.6's listed efforts: one per effort in Copilot's order, `medium` the default. */
const GROK_EFFORT_ROWS = [
  { value: "low" },
  { value: "medium", default: true },
  { value: "high" },
  { value: "xhigh" },
];

/** The same for gpt-6-luna's six, `none` and `max` at the ends. */
const LUNA_EFFORT_ROWS = [
  { value: "none" },
  { value: "low" },
  { value: "medium", default: true },
  { value: "high" },
  { value: "xhigh" },
  { value: "max" },
];

function config(profile: Profile = null): Record<string, unknown> {
  const home = profile === null ? defaultGrokHome() : grokProfileHome(profile);
  return parseToml(readFileSync(grokConfigPath(home), "utf8"));
}

function tables(doc: Record<string, unknown>): Record<string, Record<string, unknown>> {
  return (doc.model as Record<string, Record<string, unknown>> | undefined) ?? {};
}

function token(profile: Profile = null): string | null {
  const read = readGrokEnv(profile);
  return read.kind === "env" ? read.env.COPILOT_ENV_GROK_API_KEY : null;
}

function setPicker(ids: string): void {
  new CopilotEnvConfig().set({ "grok.models": ids });
}

function isolate(): void {
  dir = isolateAgentHomes("copilot-grok-config-").dir;
  setPicker("claude-haiku-5.5,gpt-4o-mini");
  setIntegrationProbeFetch(acceptVscodeChat);
}

function cleanup(): void {
  restoreEnv();
  pinGrokVersion(undefined);
  setIntegrationProbeFetch(null);
  dir = removeDir(dir);
}

/** The tables one catalog fetch renders, each with what its entry lists: the name and limits where
 *  listed, the backend its route names, and the menu rows for the efforts it lists (none for an
 *  entry listing none). A responses-only model's table posts on grok's responses backend from the
 *  same host (grok appends the route to the base_url as written), under Copilot's own id: the
 *  grok-4.6 table stands in for grok's built-in of that name while it stands. */
function expectFetchedTables(fetched: Record<string, Record<string, unknown>>): void {
  expect(Object.keys(fetched)).toEqual(CATALOG_IDS);
  expect(fetched["claude-haiku-5.5"]).toMatchObject({
    name: "Claude Haiku 5.5",
    context_window: 200000,
    api_backend: "chat_completions",
  });
  expect(fetched["claude-haiku-5.5"]?.reasoning_efforts).toBeUndefined();
  expect(fetched["gpt-4o-mini"]?.context_window).toBeUndefined();
  expect(fetched["gpt-6-luna"]).toMatchObject({
    model: "gpt-6-luna",
    base_url: DEFAULT_COPILOT_API_BASE,
    api_backend: "responses",
    reasoning_efforts: LUNA_EFFORT_ROWS,
    env_key: "COPILOT_ENV_GROK_API_KEY",
  });
  expect(fetched["gpt-6-luna"]?.extra_headers).toMatchObject({
    "Openai-Intent": "conversation-edits",
  });
  expect(fetched["grok-4.6"]).toMatchObject({
    name: "Grok 4.6",
    api_backend: "responses",
    reasoning_efforts: GROK_EFFORT_ROWS,
  });
}

test("a proxy write renders one table per picker id on the daemon's /v1 base reading our env var, selects the first for the turn and the title, turns grok's telemetry off, keeps the user's keys, and renders the daemon's key into an owner-only file it names", async () => {
  isolate();
  try {
    const home = defaultGrokHome();
    mkdirSync(home, { recursive: true });
    const configPath = grokConfigPath(home);
    writeFileSync(
      configPath,
      '[cli]\ninstaller = "internal"\n\n[model.mine]\nmodel = "grok-4.6"\napi_key = "xai-k"\n',
    );
    const first = await captureChannels(() =>
      configureGrokConfig({ mode: "proxy", credential: STATIC }, LOUD),
    );
    const port = copilotApiResolvePort();
    expect(config()).toEqual({
      cli: { installer: "internal" },
      model: {
        mine: { model: "grok-4.6", api_key: "xai-k" },
        "claude-haiku-5.5": {
          model: "claude-haiku-5.5",
          base_url: `http://127.0.0.1:${port}/v1`,
          api_backend: "chat_completions",
          env_key: "COPILOT_ENV_GROK_API_KEY",
        },
        "gpt-4o-mini": {
          model: "gpt-4o-mini",
          base_url: `http://127.0.0.1:${port}/v1`,
          api_backend: "chat_completions",
          env_key: "COPILOT_ENV_GROK_API_KEY",
        },
      },
      models: { default: "claude-haiku-5.5", session_summary: "claude-haiku-5.5" },
      ...TELEMETRY_OFF,
    });
    expect(readFileSync(configPath, "utf8")).not.toContain("gho_baked");
    expect(token()).toBe("gho_baked");
    if (process.platform !== "win32") {
      expect(statSync(grokEnvPath(null)).mode & 0o777).toBe(0o600);
    }
    expect(grokProfileArtifacts(null)).toEqual([grokEnvPath(null)]);
    expect(first.all).toContain(`created -> ${grokEnvPath(null)} (Grok env, proxy mode)`);
    const ledger = new OwnershipLedger();
    expect(ledger.owns(GROK_TABLES_CLAIM, tableClaimPath(configPath, "claude-haiku-5.5"))).toBe(
      true,
    );
    expect(ledger.owns(GROK_TABLES_CLAIM, tableClaimPath(configPath, "mine"))).toBe(false);
    expect(
      ledger.owns(GROK_MODELS_CLAIM, roleClaimPath(configPath, "default", "claude-haiku-5.5")),
    ).toBe(true);

    // The same write again: said as unchanged, never silently.
    const again = await captureChannels(() =>
      configureGrokConfig({ mode: "proxy", credential: STATIC }, LOUD),
    );
    expect(again.all).toContain(`unchanged -> ${grokEnvPath(null)} (Grok env, proxy mode)`);

    // A move to Direct re-renders every table for the slot's host with the identity's headers
    // minus the User-Agent grok sends as its own (config.toml's rewrite is the write ledger's
    // line); the rendering holds the same value and is said unchanged under the new mode; the
    // launcher's quiet reuse says nothing.
    const moved = await captureChannels(() => configureGrokConfig(WRITE, LOUD));
    expect(moved.all).toContain(`unchanged -> ${grokEnvPath(null)} (Grok env, direct mode)`);
    expect(tables(config())["gpt-4o-mini"]).toEqual({
      model: "gpt-4o-mini",
      base_url: DEFAULT_COPILOT_API_BASE,
      api_backend: "chat_completions",
      env_key: "COPILOT_ENV_GROK_API_KEY",
      extra_headers: {
        "Openai-Intent": "conversation-edits",
        "Copilot-Integration-Id": "vscode-chat",
      },
    });
    const reused = await captureChannels(() => configureGrokConfig(WRITE, { quiet: true }));
    expect(reused.all).not.toContain(grokEnvPath(null));
  } finally {
    cleanup();
  }
});

test("a named profile's write lands in its own home under copilot-env's root, with its own rendering, and the default's files stay untouched; its removal takes the home whole", async () => {
  isolate();
  try {
    await configureGrokConfig({ ...WRITE, profile: WORK }, LOUD);
    expect(Object.keys(tables(config(WORK)))).toEqual(["claude-haiku-5.5", "gpt-4o-mini"]);
    expect(token(WORK)).toBe("gho_baked");
    expect(existsSync(grokConfigPath(defaultGrokHome()))).toBe(false);
    expect(existsSync(grokEnvPath(null))).toBe(false);
    expect(grokProfileArtifacts(WORK)).toEqual([grokEnvPath(WORK), grokProfileHome(WORK)]);

    // A refused removal (a directory where the rendering should be) removes nothing and keeps
    // the claims with the config, so the next sync still reads the roles as ours.
    rmSync(grokEnvPath(WORK));
    mkdirSync(grokEnvPath(WORK));
    expect(() => removeGrokProfile(WORK)).toThrow();
    expect(existsSync(grokConfigPath(grokProfileHome(WORK)))).toBe(true);
    expect(new OwnershipLedger().ownedPaths(GROK_MODELS_CLAIM)).toHaveLength(2);
    rmSync(grokEnvPath(WORK), { recursive: true });
    writeFileSync(grokEnvPath(WORK), '{"COPILOT_ENV_GROK_API_KEY":"gho_baked"}\n');

    // The removal takes the home whole (grok's sessions with it, as the profile's daemon home
    // goes) and the rendering, and releases the claims.
    mkdirSync(`${grokProfileHome(WORK)}/sessions`, { recursive: true });
    removeGrokProfile(WORK);
    expect(existsSync(grokProfileHome(WORK))).toBe(false);
    expect(existsSync(grokEnvPath(WORK))).toBe(false);
    expect(new OwnershipLedger().ownedPaths(GROK_TABLES_CLAIM)).toEqual([]);
    expect(new OwnershipLedger().ownedPaths(GROK_MODELS_CLAIM)).toEqual([]);
  } finally {
    cleanup();
  }
});

// What would drift silently: a responses-only model dropped from the picker or rendered on the
// chat backend (the two Copilot refuses each other's models on), a table's backend lost on the
// quiet reuse or under the key, or the proxy move leaving the responses route off its /v1 base.
test(
  "the picker: the `grok.models` key outright, the roles following its first id; else the catalog " +
    "under grok's identity with each entry's name, limits, and efforts, each table on the backend " +
    "its model's route names, kept through the reuse, the key, and the proxy move; grok's own edit " +
    "during the fetch kept",
  async () => {
    isolate();
    try {
      await configureGrokConfig(WRITE, LOUD);
      expect(Object.keys(tables(config()))).toEqual(["claude-haiku-5.5", "gpt-4o-mini"]);

      // A reorder of the key reorders the tables and re-pins the roles to the new first id.
      setPicker("gpt-4o-mini,claude-haiku-5.5");
      await configureGrokConfig(WRITE, LOUD);
      expect(Object.keys(tables(config()))).toEqual(["gpt-4o-mini", "claude-haiku-5.5"]);
      expect(config().models).toEqual({ default: "gpt-4o-mini", session_summary: "gpt-4o-mini" });

      // Live lookups on: the catalog is fetched under grok's full User-Agent (the version pinned
      // here, never the machine's grok), and the tables carry what the catalog lists for each id; a
      // `[marketplace]` grok appends DURING the fetch survives (the writer merges into the file as
      // it stands after the await).
      new CopilotEnvConfig().del("grok.models");
      delete process.env[CI_NO_LIVE_LOOKUPS_ENV];
      pinGrokVersion("1.0.106");
      const configPath = grokConfigPath(defaultGrokHome());
      const agents: string[] = [];
      // The identity probe's request first (the CLI id accepted at once), then the catalog's, both
      // under grok's full User-Agent; grok appends its `[marketplace]` once, during the catalog fetch.
      const served = (_url: string, init?: RequestInit): Promise<Response> => {
        agents.push(new Headers(init?.headers).get("user-agent") ?? "");
        if (agents.length === 2) {
          writeFileSync(
            configPath,
            `${readFileSync(configPath, "utf8")}\n[marketplace]\npurged = true\n`,
          );
        }
        return Promise.resolve(Response.json(CATALOG));
      };
      await configureGrokConfig(WRITE, { quiet: false, fetchImpl: served });
      const grokAgent = grokUserAgentFor("1.0.106", process.platform, process.arch);
      expect(agents).toEqual([grokAgent, grokAgent]);
      expectFetchedTables(tables(config()));
      expect(config().models).toEqual({
        default: "claude-haiku-5.5",
        session_summary: "claude-haiku-5.5",
      });
      expect(config().marketplace).toEqual({ purged: true });

      // The quiet reuse keeps each table's backend and menu from the file; the key, under the
      // catalog, keeps them too; the proxy move under the live-lookup seam (the stored entries)
      // keeps them on the daemon's /v1 base, which mounts both routes; the strip takes the
      // grok-4.6 table with the rest, and grok's built-in is back.
      await configureGrokConfig(WRITE, { quiet: true });
      expect(tables(config())["gpt-6-luna"]?.api_backend).toBe("responses");
      setPicker("grok-4.6,claude-haiku-5.5");
      await configureGrokConfig(WRITE, { quiet: false, fetchImpl: served });
      expect(Object.keys(tables(config()))).toEqual(["grok-4.6", "claude-haiku-5.5"]);
      expect(config().models).toEqual({ default: "grok-4.6", session_summary: "grok-4.6" });
      process.env[CI_NO_LIVE_LOOKUPS_ENV] = "1";
      await configureGrokConfig({ mode: "proxy", credential: STATIC }, LOUD);
      expect(tables(config())["grok-4.6"]).toEqual({
        model: "grok-4.6",
        name: "Grok 4.6",
        base_url: `http://127.0.0.1:${copilotApiResolvePort()}/v1`,
        api_backend: "responses",
        reasoning_efforts: GROK_EFFORT_ROWS,
        env_key: "COPILOT_ENV_GROK_API_KEY",
      });
      expect(tables(config())["claude-haiku-5.5"]?.api_backend).toBe("chat_completions");
      removeGrokDefaultWiring();
      expect(config().model).toBeUndefined();
    } finally {
      cleanup();
    }
  },
);

// What would drift silently: Copilot's own grok-4.6, named in the key before any table of it
// exists (a fresh profile, or a picker narrowed past it), rendered on the chat route and kept
// there by every later sync (Copilot refuses it there, and the start would pass it for wired), or
// a launch asking Copilot for the catalog.
test(
  "a configured id takes its route, name, limits, and efforts from the catalog on an explicit pass: " +
    "grok-4.6 named on a fresh profile is a responses table with the catalog's limits and menu " +
    "beside it, the menu a managed field; with the fetch failing its stored table stands, else the " +
    "chat route lands bare, said, and the next answered pass re-renders it; a launch fetches nothing",
  async () => {
    isolate();
    try {
      setPicker("grok-4.6,claude-haiku-5.5");
      delete process.env[CI_NO_LIVE_LOOKUPS_ENV];
      pinGrokVersion("1.0.106");
      const served = (): Promise<Response> => Promise.resolve(Response.json(CATALOG));
      const failing = mock(
        (): Promise<Response> => Promise.resolve(new Response("", { status: 503 })),
      );
      await configureGrokConfig(WRITE, { quiet: false, fetchImpl: served });
      expect(tables(config())["grok-4.6"]).toMatchObject({
        name: "Grok 4.6",
        api_backend: "responses",
        base_url: DEFAULT_COPILOT_API_BASE,
      });
      expect(tables(config())["claude-haiku-5.5"]).toMatchObject({
        api_backend: "chat_completions",
        context_window: 200000,
      });
      expect(config().models).toEqual({ default: "grok-4.6", session_summary: "grok-4.6" });
      expect(tables(config())["grok-4.6"]?.reasoning_efforts).toEqual(GROK_EFFORT_ROWS);

      // The rows are a managed field: a catalog listing no effort for the id (every capability but
      // the type dropped here) takes them off the table on the next answered pass, and the pass
      // after that, listing them again, puts them back.
      const bareCatalog = {
        data: CATALOG.data.map((row) => ({ ...row, capabilities: { type: "chat" } })),
      };
      const servedBare = (): Promise<Response> => Promise.resolve(Response.json(bareCatalog));
      await configureGrokConfig(WRITE, { quiet: false, fetchImpl: servedBare });
      expect(tables(config())["grok-4.6"]).toMatchObject({ api_backend: "responses" });
      expect(tables(config())["grok-4.6"]?.reasoning_efforts).toBeUndefined();
      await configureGrokConfig(WRITE, { quiet: false, fetchImpl: served });
      expect(tables(config())["grok-4.6"]?.reasoning_efforts).toEqual(GROK_EFFORT_ROWS);

      // The fetch failing: the stored table stands on its route with its menu, the failure said.
      const kept = await captureChannels(() =>
        configureGrokConfig(WRITE, { quiet: false, fetchImpl: failing }),
      );
      expect(kept.all).toContain("Could not refresh grok's picker from Copilot's catalog");
      expect(tables(config())["grok-4.6"]?.api_backend).toBe("responses");
      expect(tables(config())["grok-4.6"]?.reasoning_efforts).toEqual(GROK_EFFORT_ROWS);

      // A launch's quiet re-render asks nothing and keeps the table.
      failing.mockClear();
      await configureGrokConfig(WRITE, { quiet: true, fetchImpl: failing });
      expect(failing).not.toHaveBeenCalled();
      expect(tables(config())["grok-4.6"]?.api_backend).toBe("responses");
      expect(tables(config())["grok-4.6"]?.reasoning_efforts).toEqual(GROK_EFFORT_ROWS);

      // Nothing stored and the fetch failing: the id lands bare on the chat route (grok's own
      // default), said; the next explicit pass Copilot answers re-renders it on the catalog's.
      removeGrokDefaultWiring();
      const bare = await captureChannels(() =>
        configureGrokConfig(WRITE, { quiet: false, fetchImpl: failing }),
      );
      expect(bare.all).toContain("Could not refresh grok's picker from Copilot's catalog");
      expect(tables(config())["grok-4.6"]).toMatchObject({ api_backend: "chat_completions" });
      expect(tables(config())["grok-4.6"]?.name).toBeUndefined();
      expect(tables(config())["claude-haiku-5.5"]?.context_window).toBeUndefined();
      await configureGrokConfig(WRITE, { quiet: false, fetchImpl: served });
      expect(tables(config())["grok-4.6"]).toMatchObject({
        name: "Grok 4.6",
        api_backend: "responses",
      });
      expect(tables(config())["claude-haiku-5.5"]?.context_window).toBe(200000);
    } finally {
      cleanup();
    }
  },
);

// What would drift silently: a failed fetch emptying a picker that had tables, a launch's quiet
// re-render asking Copilot for the catalog, or an empty picker landing unsaid.
test("the picker's fallbacks: a failed fetch keeps the stored tables and their id (said); the quiet path reuses them with no request; the key narrows them; nothing stored and fetched lands no table, said; the named sweep refetches", async () => {
  isolate();
  try {
    await configureGrokConfig(WRITE, LOUD);
    new CopilotEnvConfig().del("grok.models");
    delete process.env[CI_NO_LIVE_LOOKUPS_ENV];

    // A failed fetch keeps the stored tables and says so on stderr; the identity probe it also
    // left inconclusive is said once, and the tables keep the id they send (vscode-chat here)
    // rather than the unverified default.
    const failing = (): Promise<Response> => Promise.resolve(new Response("", { status: 503 }));
    const { all } = await captureChannels(() =>
      configureGrokConfig(WRITE, { quiet: false, fetchImpl: failing }),
    );
    expect(all).toContain("Could not refresh grok's picker from Copilot's catalog");
    expect(all).toContain("agent profile sync");
    expect(all).toContain(
      `Could not verify the Copilot integration identity for grok (503); keeping ${VSCODE_CHAT_INTEGRATION_ID}, unverified.`,
    );
    expect(Object.keys(tables(config()))).toEqual(["claude-haiku-5.5", "gpt-4o-mini"]);
    expect(tables(config())["gpt-4o-mini"]?.extra_headers).toMatchObject({
      "Copilot-Integration-Id": VSCODE_CHAT_INTEGRATION_ID,
    });

    // The quiet hot path (a launch's re-render) makes no request while tables are stored, a fetch
    // that would fail included, and keeps the id the tables send: a start never waits on Copilot.
    let fetches = 0;
    const counting = (): Promise<Response> => {
      fetches++;
      return Promise.resolve(Response.json(CATALOG));
    };
    const failingCounted = (): Promise<Response> => {
      fetches++;
      return failing();
    };
    await configureGrokConfig(WRITE, { quiet: true, fetchImpl: failingCounted });
    expect(fetches).toBe(0);
    expect(tables(config())["gpt-4o-mini"]?.extra_headers).toMatchObject({
      "Copilot-Integration-Id": VSCODE_CHAT_INTEGRATION_ID,
    });

    // The key narrows the picker: the dropped table goes, the kept one keeps the limits the
    // catalog gave it (the fetch failing, its stored entry stands), and the roles we wrote follow
    // the new first id.
    setPicker("gpt-4o-mini");
    await configureGrokConfig(WRITE, { quiet: false, fetchImpl: failing });
    expect(Object.keys(tables(config()))).toEqual(["gpt-4o-mini"]);
    expect(config().models).toEqual({ default: "gpt-4o-mini", session_summary: "gpt-4o-mini" });

    // With nothing stored and nothing fetched, no table lands, the roles we wrote go, and the
    // empty picker is said: the other agents' wiring never waits on Copilot.
    new CopilotEnvConfig().del("grok.models");
    removeGrokDefaultWiring();
    const blank = await captureChannels(() =>
      configureGrokConfig(WRITE, { quiet: false, fetchImpl: failing }),
    );
    expect(blank.all).toContain("the Grok picker is empty");
    expect(blank.all).toContain("agent profile sync");
    expect(config().model).toBeUndefined();
    expect(config().models).toBeUndefined();
    expect(token()).toBe("gho_baked");
    // `agent sync`'s named sweep is quiet (no Desktop discovery) yet a refresh: it fetches the
    // catalog, after the identity probe.
    fetches = 0;
    await configureGrokConfig(WRITE, { quiet: true, refresh: true, fetchImpl: counting });
    expect(fetches).toBe(2);
    expect(Object.keys(tables(config()))).toEqual(CATALOG_IDS);
  } finally {
    cleanup();
  }
});

// What would drift silently: grok baking the slot's identity. The live run on a seat gating the
// catalog on the pair: the slot `codex`, grok's tables carrying `Openai-Intent` alone, 0 tables
// rendered under an init that still said `run gk`, and a pinned id answering 400
// model_not_supported where the same POST under copilot-developer-cli answered 200.
test("a Direct write resolves grok's identity under its own User-Agent: no id accepted renders no table, says the reason once with the proxy, and a later quiet pass creates none; a codex slot on a host serving the CLI id bakes it", async () => {
  isolate();
  try {
    new CopilotEnvConfig().del("grok.models");
    delete process.env[CI_NO_LIVE_LOOKUPS_ENV];
    pinGrokVersion("1.0.106");
    const grokAgent = grokUserAgentFor("1.0.106", process.platform, process.arch);
    const codexSlot = directWiring(null, DEFAULT_COPILOT_API_BASE);
    const write = { mode: "direct", direct: codexSlot, credential: STATIC } as const;
    const requests: { agent: string; id: string | null }[] = [];
    const gated = (_url: string, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      const agent = headers.get("user-agent") ?? "";
      const id = headers.get(INTEGRATION_ID_HEADER);
      requests.push({ agent, id });
      const served = agent.startsWith("grok-shell/") && id === COPILOT_CLI_INTEGRATION_ID;
      return Promise.resolve(
        served ? Response.json(CATALOG) : new Response("bad request", { status: 400 }),
      );
    };
    // A seat accepting no header-formed id under grok-shell first, on the fresh home: no table,
    // the reason said once with the proxy as the remedy, the ledger's line naming it, the
    // rendering written all the same, and the generic empty-picker line not said.
    const refusing = (): Promise<Response> =>
      Promise.resolve(new Response("bad request", { status: 400 }));
    const reason =
      "grok: no identity accepted under its User-Agent; proxy route: agent init --proxy";
    const refused = await captureChannels(
      () => configureGrokConfig(write, { quiet: false, fetchImpl: refusing }),
      { writeReports: true },
    );
    // No table, yet the web-search server (it needs no identity of grok's) and the switches.
    const withoutTables = {
      mcp_servers: {
        "copilot-env": managedMcpEntry(resolveExecutablePath("gh"), DOLLAR_BRACE_PATH),
      },
      ...TELEMETRY_OFF,
    };
    expect(config()).toEqual(withoutTables);
    expect(refused.all.split(reason).length - 1).toBe(1);
    expect(refused.all).not.toContain("the Grok picker is empty");
    expect(refused.all).toContain(
      `created -> ${grokConfigPath(defaultGrokHome())} (Grok config, direct mode: 0 model table(s))`,
    );
    expect(token()).toBe("gho_baked");

    // The same slot on a seat answering grok-shell with the CLI id: the tables under that id.
    const served = await captureChannels(() =>
      configureGrokConfig(write, { quiet: false, fetchImpl: gated }),
    );
    const doc = config();
    expect(Object.keys(tables(doc))).toEqual(CATALOG_IDS);
    expect(tables(doc)["claude-haiku-5.5"]?.extra_headers).toEqual({
      "Openai-Intent": "conversation-edits",
      "Copilot-Integration-Id": COPILOT_CLI_INTEGRATION_ID,
    });
    expect(doc.models).toEqual({
      default: "claude-haiku-5.5",
      session_summary: "claude-haiku-5.5",
    });
    // The probe under grok-shell, its first id accepted, then the catalog under the same pair.
    expect(requests).toEqual([
      { agent: grokAgent, id: COPILOT_CLI_INTEGRATION_ID },
      { agent: grokAgent, id: COPILOT_CLI_INTEGRATION_ID },
    ]);
    expect(served.all).not.toContain("picker is empty");

    // The seat refusing again: the tables and the roles we wrote go, with a pinned list or without.
    await configureGrokConfig(write, { quiet: false, fetchImpl: refusing });
    expect(config()).toEqual(withoutTables);
    setPicker("claude-haiku-5.5,gpt-4o-mini");
    await configureGrokConfig(write, { quiet: false, fetchImpl: refusing });
    expect(config()).toEqual(withoutTables);

    // A launch's quiet re-render after that, the list still pinned: no request, no table (it never
    // creates what the explicit pass refused, which would launch into the 400), so the start meets
    // the empty picker's refusal, the sync named.
    let fetches = 0;
    const counting = (): Promise<Response> => {
      fetches++;
      return Promise.resolve(Response.json(CATALOG));
    };
    await configureGrokConfig(write, { quiet: true, fetchImpl: counting });
    expect(fetches).toBe(0);
    expect(config()).toEqual(withoutTables);
    const start = grokLaunchable(null);
    if (!("refused" in start)) throw new Error("expected the start refused");
    expect(start.refused).toContain("the default profile's Grok picker is empty");
    expect(start.refused).toContain("agent profile sync");
  } finally {
    cleanup();
  }
});

// What would drift silently: a sync under a credential Copilot refuses baking it over the token
// the tables still serve with (the store switched to a seat Copilot refuses).
test("a Direct write under a credential Copilot refuses outright writes nothing: the tables and the token stand, nothing is fetched, and the one line names the credential landing, never the proxy", async () => {
  isolate();
  try {
    new CopilotEnvConfig().del("grok.models");
    delete process.env[CI_NO_LIVE_LOOKUPS_ENV];
    pinGrokVersion("1.0.106");
    const direct = directWiring(null, DEFAULT_COPILOT_API_BASE);
    const serving = (): Promise<Response> => Promise.resolve(Response.json(CATALOG));
    await configureGrokConfig(
      { mode: "direct", direct, credential: STATIC },
      { quiet: false, fetchImpl: serving },
    );
    const served = config();
    expect(token()).toBe("gho_baked");

    let revokedCalls = 0;
    const revoked = (): Promise<Response> => {
      revokedCalls++;
      return Promise.resolve(new Response("bad credentials", { status: 401 }));
    };
    const switched = {
      mode: "direct",
      direct,
      credential: { kind: "static", token: "gho_switched" },
    } as const;
    const refused = await captureChannels(
      () => configureGrokConfig(switched, { quiet: false, fetchImpl: revoked }),
      { writeReports: true },
    );
    expect(revokedCalls).toBe(3);
    expect(config()).toEqual(served);
    expect(token()).toBe("gho_baked");
    const line = refused.all.split("\n").find((row) => row.includes("credential refused"));
    expect(line).toContain(
      "grok: credential refused (401); run agent auth --provider <copilot|gh-cli|gh-token|gh-env>, then agent profile sync",
    );
    expect(line).not.toContain("--proxy");
    expect(refused.all).not.toContain("Grok config, direct mode");
    expect(refused.all).not.toContain("Grok env, direct mode");
  } finally {
    cleanup();
  }
});

// What would drift silently: a sync undoing a selection the user made, a user's table or field
// rewritten, or the uninstall taking a key we never wrote.
test("a key we do not own is never touched: a user's field or header inside our table survives a re-render, a table of theirs named __proto__ stays one, a [models] default the user changed stays theirs (a stale one of ours follows)", async () => {
  isolate();
  try {
    const home = defaultGrokHome();
    mkdirSync(home, { recursive: true });
    const configPath = grokConfigPath(home);
    await configureGrokConfig(WRITE, LOUD);

    // The user adds a field inside our table and points the default at their own model: the
    // field survives the re-render (managed fields merged, not the table replaced), the default
    // stays theirs and is said, session_summary (still ours) is left too since it names a table.
    const edited = readFileSync(configPath, "utf8")
      .replace('model = "gpt-4o-mini"\n', 'model = "gpt-4o-mini"\ntemperature = 0.25\n')
      .replace(
        "[model.gpt-4o-mini.extra_headers]\n",
        '[model.gpt-4o-mini.extra_headers]\nX-Request-Tags = "team"\n',
      )
      .replace('default = "claude-haiku-5.5"', 'default = "grok-4.6"');
    writeFileSync(
      configPath,
      `${edited}\n[model."grok-4.6"]\nmodel = "grok-4.6"\napi_key = "xai-k"\n\n[model."__proto__"]\nmodel = "proto"\napi_key = "p"\n`,
    );
    const said = await captureChannels(() => configureGrokConfig(WRITE, LOUD));
    expect(said.all).toContain('[models] default = "grok-4.6"');
    expect(said.all).toContain("names no Copilot table");
    const doc = config();
    expect(tables(doc)["gpt-4o-mini"]?.temperature).toBe(0.25);
    // A header of the user's inside our table rides beside ours (merged by name, not replaced).
    expect(tables(doc)["gpt-4o-mini"]?.extra_headers).toEqual({
      "X-Request-Tags": "team",
      "Openai-Intent": "conversation-edits",
      "Copilot-Integration-Id": "vscode-chat",
    });
    expect(doc.models).toEqual({ default: "grok-4.6", session_summary: "claude-haiku-5.5" });
    // A table of the user's named `__proto__` is a table, kept as one.
    expect(Object.hasOwn(tables(doc), "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(tables(doc), "__proto__")?.value).toEqual({
      model: "proto",
      api_key: "p",
    });
    writeFileSync(
      configPath,
      readFileSync(configPath, "utf8").replace(
        '[model."__proto__"]\nmodel = "proto"\napi_key = "p"\n',
        "",
      ),
    );
  } finally {
    cleanup();
  }
});

// What would drift silently: a dangling title role kept (grok would title with its built-in), a
// user's own title table re-pinned, or a default the user moved to another of our tables undone.
test("the [models] roles by ownership: a dangling session_summary is re-pinned by the sync, one naming the user's own table stays, and a default the user moved to another of our tables stays theirs", async () => {
  isolate();
  try {
    const home = defaultGrokHome();
    mkdirSync(home, { recursive: true });
    const configPath = grokConfigPath(home);
    await configureGrokConfig(WRITE, LOUD);
    // The user's own table beside ours.
    appendFileSync(configPath, '\n[model."grok-4.6"]\nmodel = "grok-4.6"\napi_key = "xai-k"\n');
    // A title role naming no table of anyone's protects nothing (grok would title with its
    // built-in): the sync re-pins it; one naming the user's own table is theirs and stays.
    writeFileSync(
      configPath,
      readFileSync(configPath, "utf8").replace(
        'session_summary = "claude-haiku-5.5"',
        'session_summary = "gone"',
      ),
    );
    await configureGrokConfig(WRITE, LOUD);
    expect(config().models).toMatchObject({ session_summary: "claude-haiku-5.5" });
    writeFileSync(
      configPath,
      readFileSync(configPath, "utf8").replace(
        'session_summary = "claude-haiku-5.5"',
        'session_summary = "grok-4.6"',
      ),
    );
    await configureGrokConfig(WRITE, LOUD);
    expect(config().models).toMatchObject({ session_summary: "grok-4.6" });
    writeFileSync(
      configPath,
      readFileSync(configPath, "utf8").replace(
        'session_summary = "grok-4.6"',
        'session_summary = "claude-haiku-5.5"',
      ),
    );

    // The user picks another of our models: ours by value no more, so a picker change leaves it.
    writeFileSync(
      configPath,
      readFileSync(configPath, "utf8").replace(
        'default = "claude-haiku-5.5"',
        'default = "gpt-4o-mini"',
      ),
    );
    setPicker("claude-haiku-5.5,gpt-4o-mini,gpt-6-luna");
    await configureGrokConfig(WRITE, LOUD);
    const doc = config();
    expect(doc.models).toEqual({ default: "gpt-4o-mini", session_summary: "claude-haiku-5.5" });
  } finally {
    cleanup();
  }
});

// What would drift silently: a user's table under a picker id rewritten as ours, or the uninstall
// taking a key we never wrote or warning about a role that needs nothing of ours.
test("a user's table under a picker id is left as parsed and out of our picker; the strip takes only what we wrote and says a user's default only when it names a table the strip takes", async () => {
  isolate();
  try {
    const home = defaultGrokHome();
    mkdirSync(home, { recursive: true });
    const configPath = grokConfigPath(home);
    await configureGrokConfig(WRITE, LOUD);
    // The user's own table beside ours, and the default pointed at another of our models: theirs
    // by value from here on.
    writeFileSync(
      configPath,
      `${readFileSync(configPath, "utf8").replace('default = "claude-haiku-5.5"', 'default = "gpt-4o-mini"')}\n[model."grok-4.6"]\nmodel = "grok-4.6"\napi_key = "xai-k"\n`,
    );
    await configureGrokConfig(WRITE, LOUD);
    let doc = config();
    expect(doc.models).toEqual({ default: "gpt-4o-mini", session_summary: "claude-haiku-5.5" });

    // A user's table under a picker id is theirs: left as parsed, the id out of our picker.
    writeFileSync(
      configPath,
      `${readFileSync(configPath, "utf8")}\n[model."mai-code-2"]\nmodel = "mai-code-2"\nbase_url = "https://gateway.example/v1"\napi_key = "k"\n`,
    );
    setPicker("mai-code-2,claude-haiku-5.5");
    const skipped = await captureChannels(() => configureGrokConfig(WRITE, LOUD));
    expect(skipped.all).toContain("[model.mai-code-2] in");
    expect(skipped.all).toContain("is yours; left alone and out of the Copilot picker");
    doc = config();
    expect(tables(doc)["mai-code-2"]).toEqual({
      model: "mai-code-2",
      base_url: "https://gateway.example/v1",
      api_key: "k",
    });
    expect(Object.keys(tables(doc))).toEqual(["grok-4.6", "mai-code-2", "claude-haiku-5.5"]);
    // The user's default named the table this pass removed: dangling, it protects nothing (grok
    // would run its built-in), so the pass re-pins it to the picker's first id.
    expect(doc.models).toEqual({
      default: "claude-haiku-5.5",
      session_summary: "claude-haiku-5.5",
    });

    // The strip removes our tables and the role we wrote, leaves the user's tables and default;
    // a user's default pointing at another table of ours is said when the strip takes that table.
    setPicker("claude-haiku-5.5,gpt-4o-mini");
    await configureGrokConfig(WRITE, LOUD);
    writeFileSync(
      configPath,
      readFileSync(configPath, "utf8").replace(
        'default = "claude-haiku-5.5"',
        'default = "gpt-4o-mini"',
      ),
    );
    const stripped = await captureChannels(() => stripGrokWiring(configPath));
    expect(stripped.all).toContain('[models] default = "gpt-4o-mini"');
    expect(stripped.all).toContain("names a table that is gone");
    expect(config()).toEqual({
      model: {
        "grok-4.6": { model: "grok-4.6", api_key: "xai-k" },
        "mai-code-2": { model: "mai-code-2", base_url: "https://gateway.example/v1", api_key: "k" },
      },
      models: { default: "gpt-4o-mini" },
    });
    expect(new OwnershipLedger().ownedPaths(GROK_TABLES_CLAIM)).toEqual([]);
    expect(new OwnershipLedger().ownedPaths(GROK_MODELS_CLAIM)).toEqual([]);
  } finally {
    cleanup();
  }
});

test("the take-back: the uninstall strip removes every table and role we wrote, the telemetry switches beside them, and the tables when emptied, releases the claims, removes the rendering, and refuses a config it cannot parse without quoting a credential", async () => {
  isolate();
  try {
    const home = defaultGrokHome();
    mkdirSync(home, { recursive: true });
    const configPath = grokConfigPath(home);
    writeFileSync(configPath, '[cli]\ninstaller = "internal"\n');
    await configureGrokConfig({ mode: "proxy", credential: STATIC }, LOUD);
    // grok appends state of its own between passes: it survives the strip.
    writeFileSync(
      configPath,
      `${readFileSync(configPath, "utf8")}\n[marketplace]\ndefault_skills_installs_purged = true\n`,
    );
    // The take-back through another spelling of the same file (a raw `..` and back, which no
    // join resolves) releases the claims the write recorded: claim paths are keyed by the path
    // as the filesystem reaches it.
    removeGrokDefaultWiring(`${home}/../${basename(home)}/config.toml`);
    expect(readFileSync(configPath, "utf8")).toBe(
      '[cli]\ninstaller = "internal"\n\n[marketplace]\ndefault_skills_installs_purged = true\n',
    );
    expect(existsSync(grokEnvPath(null))).toBe(false);
    const ledger = new OwnershipLedger();
    expect(ledger.ownedPaths(GROK_TABLES_CLAIM)).toEqual([]);
    expect(ledger.ownedPaths(GROK_MODELS_CLAIM)).toEqual([]);

    // A directory where the default's rendering should be refuses the take-back before the strip
    // touches the config or its claims.
    await configureGrokConfig({ mode: "proxy", credential: STATIC }, LOUD);
    rmSync(grokEnvPath(null));
    mkdirSync(grokEnvPath(null));
    expect(() => removeGrokDefaultWiring()).toThrow();
    expect(Object.keys(tables(config()))).toEqual(["claude-haiku-5.5", "gpt-4o-mini"]);
    expect(new OwnershipLedger().ownedPaths(GROK_MODELS_CLAIM)).toHaveLength(2);
    rmSync(grokEnvPath(null), { recursive: true });
    writeFileSync(grokEnvPath(null), '{"COPILOT_ENV_GROK_API_KEY":"k"}\n');
    removeGrokDefaultWiring();
    expect(new OwnershipLedger().ownedPaths(GROK_MODELS_CLAIM)).toEqual([]);

    // A default of the user's naming a built-in, with nothing of ours in the file: the strip has
    // nothing to say and nothing to write; their own switch, spelled as ours, stays.
    const usersOwn = '[models]\ndefault = "grok-4.5"\n\n[features]\ntelemetry = false\n';
    writeFileSync(configPath, usersOwn);
    const builtIn = await captureChannels(() => stripGrokWiring(configPath));
    expect(builtIn.all).not.toContain("is yours and names");
    expect(readFileSync(configPath, "utf8")).toBe(usersOwn);

    // A config that is not TOML refuses both the write and the strip, the file untouched and the
    // credential on the offending line never quoted back.
    writeFileSync(configPath, '[model.x]\napi_key = "xai-SECRET-VALUE"\nbroken = ]\n');
    const write = await captureChannels(async () => {
      try {
        await configureGrokConfig({ mode: "proxy", credential: STATIC }, LOUD);
      } catch (e) {
        expect(String(e)).toContain("is not valid TOML; refusing to overwrite it");
        expect(String(e)).not.toContain("xai-SECRET-VALUE");
        return;
      }
      throw new Error("expected the write to refuse");
    });
    expect(write.all).not.toContain("xai-SECRET-VALUE");
    expect(() => removeGrokDefaultWiring()).toThrow("is not readable/valid TOML");
    expect(readFileSync(configPath, "utf8")).toBe(
      '[model.x]\napi_key = "xai-SECRET-VALUE"\nbroken = ]\n',
    );
    rmSync(configPath);
  } finally {
    cleanup();
  }
});

test("the switches' ownership: a pass that rendered no table still claims and strips them, and a switch the user had set already stays theirs", async () => {
  isolate();
  try {
    const home = defaultGrokHome();
    mkdirSync(home, { recursive: true });
    const configPath = grokConfigPath(home);
    // No picker key, nothing stored, and the suite's live-lookup seam off: no table lands, the
    // switches do, claimed.
    const cliOnly = '[cli]\ninstaller = "internal"\n';
    writeFileSync(configPath, cliOnly);
    new CopilotEnvConfig().del("grok.models");
    await captureChannels(() => configureGrokConfig({ mode: "proxy", credential: STATIC }, LOUD));
    expect(config()).toEqual({ cli: { installer: "internal" }, ...TELEMETRY_OFF });
    removeGrokDefaultWiring();
    expect(readFileSync(configPath, "utf8")).toBe(cliOnly);
    setPicker("claude-haiku-5.5,gpt-4o-mini");

    // A switch the user had set already is theirs, grok's string spelling of off included: the
    // pass claims the four it changed, and the strip leaves the user's one.
    const preset = `${cliOnly}\n[features]\ntelemetry = "off"\n`;
    writeFileSync(configPath, preset);
    await captureChannels(() => configureGrokConfig({ mode: "proxy", credential: STATIC }, LOUD));
    const claims = new OwnershipLedger();
    expect(
      claims.owns(GROK_SWITCHES_CLAIM, switchClaimPath(configPath, "features.telemetry")),
    ).toBe(false);
    expect(claims.owns(GROK_SWITCHES_CLAIM, switchClaimPath(configPath, "features.feedback"))).toBe(
      true,
    );
    removeGrokDefaultWiring();
    expect(readFileSync(configPath, "utf8")).toBe(preset);
    expect(new OwnershipLedger().ownedPaths(GROK_SWITCHES_CLAIM)).toEqual([]);
  } finally {
    cleanup();
  }
});

test("grokSecretLeaves names a table's inline api_key and every header value under extra_headers or env_http_headers but the names copilot-env writes, per table and under the global [models] table, for the user's tables and ours alike", () => {
  expect(
    grokSecretLeaves({
      model: {
        mine: {
          api_key: "k",
          extra_headers: {
            authorization: "Bearer k",
            "X-Tenant-Token": "t",
            "Openai-Intent": "conversation-edits",
            "copilot-integration-id": "x",
          },
        },
        "claude-haiku-5.5": { env_http_headers: { "X-Token": "MY_VAR" } },
        plain: { model: "x" },
      },
      models: { default: "mine", extra_headers: { Authorization: "Bearer g", "X-Trace": "1" } },
    }),
  ).toEqual([
    "model.mine.api_key",
    "model.mine.extra_headers.authorization",
    "model.mine.extra_headers.X-Tenant-Token",
    'model."claude-haiku-5.5".env_http_headers.X-Token',
    "models.extra_headers.Authorization",
    "models.extra_headers.X-Trace",
  ]);
});

// What would drift silently: a symlink alias of a named home read as the user's own GROK_HOME
// (a default sync would then rewrite the named profile's tables), or claims keyed by the spelling
// the write used, so a take-back through the real path leaves them behind.
test.skipIf(process.platform === "win32")(
  "a symlink alias of a named home never redirects the default write, and a wiring through an alias is released by a take-back through the target",
  async () => {
    isolate();
    try {
      const alias = join(dir, "alias-home");
      symlinkSync(grokProfileHome(WORK), alias);
      mkdirSync(grokProfileHome(WORK), { recursive: true });
      process.env.GROK_HOME = alias;
      expect(defaultGrokHome()).toBe(plainGrokHome());
      await configureGrokConfig(WRITE, LOUD);
      expect(existsSync(grokConfigPath(plainGrokHome()))).toBe(true);
      expect(existsSync(grokConfigPath(grokProfileHome(WORK)))).toBe(false);
      removeGrokDefaultWiring();

      // The default wired through an alias of a home of the user's own, taken back through the target.
      const target = join(dir, "real-home");
      mkdirSync(target, { recursive: true });
      const viaAlias = join(dir, "home-alias");
      symlinkSync(target, viaAlias);
      process.env.GROK_HOME = viaAlias;
      await configureGrokConfig(WRITE, LOUD);
      expect(Object.keys(tables(config()))).toEqual(["claude-haiku-5.5", "gpt-4o-mini"]);
      removeGrokDefaultWiring(grokConfigPath(target));
      expect(config().model).toBeUndefined();
      expect(new OwnershipLedger().ownedPaths(GROK_TABLES_CLAIM)).toEqual([]);
      expect(new OwnershipLedger().ownedPaths(GROK_MODELS_CLAIM)).toEqual([]);
    } finally {
      cleanup();
    }
  },
);

// What would drift silently: a dry run printing a base_url's raw text (a credential in its query
// or authority) in a change row; the row shows the destination by host and path, both sides.
test("a dry run's change row shows a base_url by host and path alone on both sides, parseable or not", async () => {
  isolate();
  try {
    const home = defaultGrokHome();
    mkdirSync(home, { recursive: true });
    const configPath = grokConfigPath(home);
    await configureGrokConfig({ mode: "proxy", credential: STATIC }, LOUD);
    // The user edits our tables' base_url: one with a credential in its query, one no parser takes.
    writeFileSync(
      configPath,
      readFileSync(configPath, "utf8")
        .replace(
          '[model."claude-haiku-5.5"]\nmodel = "claude-haiku-5.5"\nbase_url = "http://127.0.0.1:4141/v1"',
          '[model."claude-haiku-5.5"]\nmodel = "claude-haiku-5.5"\nbase_url = "http://127.0.0.1:4141/v1?api-key=SECRET-VALUE"',
        )
        .replace(
          '[model.gpt-4o-mini]\nmodel = "gpt-4o-mini"\nbase_url = "http://127.0.0.1:4141/v1"',
          '[model.gpt-4o-mini]\nmodel = "gpt-4o-mini"\nbase_url = "//user:SECRET-VALUE@host.example/v1?k=v"',
        ),
    );
    const run = await withDryRun(() =>
      configureGrokConfig({ mode: "proxy", credential: STATIC }, LOUD),
    );
    if (run.status === "failed") throw run.error;
    const rendered = renderDryRun(run.changes).join("\n");
    expect(rendered).toContain("base_url  http://127.0.0.1:4141/v1 -> http://127.0.0.1:4141/v1");
    expect(rendered).toContain("base_url  <unparseable base_url> -> http://127.0.0.1:4141/v1");
    expect(rendered).not.toContain("SECRET-VALUE");
    expect(rendered).not.toContain("api-key");
  } finally {
    cleanup();
  }
});

// What would drift silently: the Direct default's web-search server missing from grok's own MCP
// list, or landing on a proxy default, under a named profile, or with the key off.
test("a Direct default write registers the MCP server while grok.wire-mcp is on; a proxy write, the key off, and a named write leave none of ours", async () => {
  isolate();
  try {
    const servers = (profile: Profile = null): unknown => config(profile).mcp_servers;
    const ours = managedMcpEntry(resolveExecutablePath("gh"), DOLLAR_BRACE_PATH);
    await configureGrokConfig(WRITE, LOUD);
    expect(servers()).toEqual({ "copilot-env": ours });

    await configureGrokConfig({ mode: "proxy", credential: STATIC }, LOUD);
    expect(servers()).toBeUndefined();

    await configureGrokConfig(WRITE, LOUD);
    expect(servers()).toEqual({ "copilot-env": ours });

    new CopilotEnvConfig().set({ "grok.wire-mcp": false });
    await configureGrokConfig(WRITE, LOUD);
    expect(servers()).toBeUndefined();

    new CopilotEnvConfig().set({ "grok.wire-mcp": true });
    await configureGrokConfig({ ...WRITE, profile: WORK }, LOUD);
    expect(servers(WORK)).toBeUndefined();
  } finally {
    cleanup();
  }
});

// What would drift silently: the uninstall strip, saving for the MCP table alone, persisting the
// deletion of a `models` that was not a table (a hand-edit) or an empty table of the user's own:
// a value gone for a save the strip never made before.
test("the uninstall strip taking the MCP table alone leaves a `models` or `model` that is not a table, or an empty one, as it is", () => {
  isolate();
  try {
    const home = defaultGrokHome();
    mkdirSync(home, { recursive: true });
    const server = {
      "copilot-env": managedMcpEntry(resolveExecutablePath("gh"), DOLLAR_BRACE_PATH),
    };
    writeFileSync(
      grokConfigPath(home),
      stringifyToml({ models: ["mine"], model: ["theirs"], mcp_servers: server }),
    );
    removeGrokDefaultWiring();
    expect(config()).toEqual({ models: ["mine"], model: ["theirs"] });

    writeFileSync(
      grokConfigPath(home),
      stringifyToml({ models: {}, model: {}, mcp_servers: server }),
    );
    removeGrokDefaultWiring();
    expect(config()).toEqual({ models: {}, model: {} });
  } finally {
    cleanup();
  }
});
