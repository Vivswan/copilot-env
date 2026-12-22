// The writer is the one place OpenCode's wiring is rendered: the managed provider entry and the
// `model` key in OpenCode's own opencode.json, the rest of that file preserved (OpenCode edits it
// too), the credential value in a key file of ours, and the proxy port reserved before the files
// land. Each fact here is one a reader (launch, health) relies on and the source does not state
// twice.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import {
  COPILOT_CLI_INTEGRATION_ID,
  DEFAULT_COPILOT_API_BASE,
  INTEGRATION_ID_HEADER,
  setIntegrationProbeFetch,
  VSCODE_CHAT_INTEGRATION_ID,
} from "../../../src/copilot/integration_identity.ts";
import {
  configureOpencodeConfig,
  entryClaimPath,
  modelClaimPath,
  OPENCODE_ENTRY_CLAIM,
  OPENCODE_MODEL_CLAIM,
  opencodeProfileArtifacts,
  removeOpencodeDefaultWiring,
  removeOpencodeProfile,
} from "../../../src/harness/opencode/config.ts";
import { readOpencodeKey } from "../../../src/harness/opencode/key.ts";
import { opencodeLaunchable } from "../../../src/harness/opencode/launch.ts";
import { OPENCODE_MCP_CLIENT } from "../../../src/harness/opencode/mcp_registration.ts";
import {
  opencodeConfigDir,
  opencodeConfigPath,
  opencodeKeyPath,
  opencodeProfileHome,
} from "../../../src/harness/opencode/paths.ts";
import { directWiring } from "../../../src/harness/wiring/direct.ts";
import { managedMcpEntry, resolveExecutablePath } from "../../../src/harness/wiring/mcp_entry.ts";
import { withDryRun } from "../../../src/lib/fs/dry_run.ts";
import { renderDryRun } from "../../../src/lib/fs/dry_run_report.ts";
import { CI_NO_LIVE_LOOKUPS_ENV } from "../../../src/lib/os/live_lookups.ts";
import { copilotApiResolvePort } from "../../../src/proxy/port.ts";
import { CopilotEnvConfig } from "../../../src/store/env_config.ts";
import { OwnershipLedger } from "../../../src/store/ownership.ts";
import { type Profile, parseProfileName } from "../../../src/store/profile.ts";
import { OPENCODE_PACKAGE_SPECIFIERS } from "../../helpers/agent_files.ts";
import { envSnapshot, isolateAgentHomes } from "../../helpers/env.ts";
import { captureChannels } from "../../helpers/output.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";

const restoreEnv = envSnapshot([CI_NO_LIVE_LOOKUPS_ENV]);
let dir = "";

/** The named profile the own-home cases use. */
const WORK = parseProfileName("work");

/** The static shape every OpenCode write takes; its token is what the key file must carry. */
const STATIC = { kind: "static", token: "gho_baked" } as const;

/** A loud write (the sync's): the picker is fetched, under the suite's seam the stored one stands. */
const LOUD = { quiet: false };

/** The Direct pair the cases write under: the vscode-chat identity on the default Copilot host. */
const DIRECT = directWiring(VSCODE_CHAT_INTEGRATION_ID, DEFAULT_COPILOT_API_BASE);

/** The identity probe's catalog host for the cases: every id refused but vscode-chat, so
 *  OpenCode, which resolves its identity under its own User-Agent, lands on the id DIRECT names. */
function acceptVscodeChat(_input: string, init?: RequestInit): Promise<Response> {
  const id = new Headers(init?.headers).get(INTEGRATION_ID_HEADER);
  const accepted = id === VSCODE_CHAT_INTEGRATION_ID;
  return Promise.resolve(
    accepted ? Response.json({ data: [] }) : new Response("refused", { status: 400 }),
  );
}

/** The Direct write most cases land: DIRECT under STATIC; the proxy cases spell theirs inline. */
const WRITE = { mode: "direct", direct: DIRECT, credential: STATIC } as const;

/** A hand-written catalog: a messages model with a name and limits (listing the chat route too, which OpenCode's precedence puts second), a chat-only id, a responses-only id with the ws transport beside the route, and a responses-only id with a name. */
const CATALOG = {
  data: [
    {
      id: "claude-haiku-5.5",
      name: "Claude Haiku 5.5",
      model_picker_enabled: true,
      model_picker_category: "lightweight",
      policy: { state: "enabled", terms: "" },
      capabilities: {
        type: "chat",
        limits: { max_context_window_tokens: 200000, max_output_tokens: 32000 },
      },
      supported_endpoints: ["/v1/messages", "/chat/completions"],
    },
    {
      id: "gpt-4o-mini",
      model_picker_enabled: true,
      model_picker_category: "lightweight",
      policy: { state: "enabled", terms: "" },
      capabilities: { type: "chat" },
      supported_endpoints: ["/chat/completions"],
    },
    {
      id: "gpt-6-luna",
      model_picker_enabled: true,
      model_picker_category: "lightweight",
      policy: { state: "enabled", terms: "" },
      capabilities: { type: "chat" },
      supported_endpoints: ["/responses", "ws:/responses"],
    },
    {
      id: "grok-4.6",
      name: "Grok 4.6",
      model_picker_enabled: true,
      model_picker_category: "versatile",
      policy: { state: "enabled", terms: "" },
      capabilities: { type: "chat" },
      supported_endpoints: ["/responses"],
    },
  ],
};

/** The catalog's ids as the picker renders them: every chat model, in catalog order. */
const CATALOG_IDS = ["claude-haiku-5.5", "gpt-4o-mini", "gpt-6-luna", "grok-4.6"];

function configPathOf(profile: Profile = null): string {
  return opencodeConfigPath(opencodeConfigDir(profile));
}

function config(profile: Profile = null): Record<string, unknown> {
  return JSON.parse(readFileSync(configPathOf(profile), "utf8")) as Record<string, unknown>;
}

function entry(profile: Profile = null): Record<string, unknown> | undefined {
  const providers = config(profile).providers as Record<string, unknown> | undefined;
  return providers?.["copilot-env"] as Record<string, unknown> | undefined;
}

function models(profile: Profile = null): Record<string, Record<string, unknown>> {
  return (entry(profile)?.models as Record<string, Record<string, unknown>> | undefined) ?? {};
}

function token(profile: Profile = null): string | null {
  const read = readOpencodeKey(profile);
  return read.kind === "key" ? read.token : null;
}

/** The reference the entry names the key file by: absolute, forward slashes on every platform. */
function keyRef(profile: Profile = null): string {
  return `{file:${resolve(opencodeKeyPath(profile)).split(sep).join("/")}}`;
}

function setPicker(ids: string): void {
  new CopilotEnvConfig().set({ "opencode.models": ids });
}

function writeConfig(doc: Record<string, unknown>, profile: Profile = null): void {
  mkdirSync(opencodeConfigDir(profile), { recursive: true });
  writeFileSync(configPathOf(profile), `${JSON.stringify(doc, null, 2)}\n`);
}

function isolate(): void {
  dir = isolateAgentHomes("copilot-opencode-config-").dir;
  setPicker("claude-haiku-5.5,gpt-4o-mini");
  setIntegrationProbeFetch(acceptVscodeChat);
}

function cleanup(): void {
  restoreEnv();
  setIntegrationProbeFetch(null);
  dir = removeDir(dir);
}

test("a proxy write renders the entry on the daemon's /v1 base reading the key file, one model per picker id, pins `model` to the first, keeps the user's keys, renders the daemon's key owner-only; the same write again says unchanged", async () => {
  isolate();
  try {
    writeConfig({
      $schema: "https://opencode.ai/config.json",
      theme: "example",
      providers: {
        anthropic: { settings: { apiKey: "sk-ant-example" }, models: { "claude-x": {} } },
      },
    });
    const first = await captureChannels(
      () => configureOpencodeConfig({ mode: "proxy", credential: STATIC }, LOUD),
      { writeReports: true },
    );
    const port = copilotApiResolvePort();
    expect(config()).toEqual({
      $schema: "https://opencode.ai/config.json",
      theme: "example",
      providers: {
        anthropic: { settings: { apiKey: "sk-ant-example" }, models: { "claude-x": {} } },
        "copilot-env": {
          name: "GitHub Copilot (copilot-env)",
          package: OPENCODE_PACKAGE_SPECIFIERS.chat,
          settings: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: keyRef() },
          models: { "claude-haiku-5.5": {}, "gpt-4o-mini": {} },
        },
      },
      model: "copilot-env/claude-haiku-5.5",
    });
    expect(readFileSync(configPathOf(), "utf8")).not.toContain("gho_baked");
    expect(token()).toBe("gho_baked");
    if (process.platform !== "win32") {
      expect(statSync(opencodeKeyPath(null)).mode & 0o777).toBe(0o600);
    }
    expect(opencodeProfileArtifacts(null)).toEqual([opencodeKeyPath(null)]);
    expect(first.all).toContain(`created -> ${opencodeKeyPath(null)} (OpenCode key, proxy mode)`);
    expect(first.all).toContain(
      `rewritten -> ${configPathOf()} (OpenCode config, proxy mode: 2 model(s) under copilot-env; model = "copilot-env/claude-haiku-5.5")`,
    );
    const ledger = new OwnershipLedger();
    expect(ledger.owns(OPENCODE_ENTRY_CLAIM, entryClaimPath(configPathOf()))).toBe(true);
    expect(
      ledger.owns(
        OPENCODE_MODEL_CLAIM,
        modelClaimPath(configPathOf(), "copilot-env/claude-haiku-5.5"),
      ),
    ).toBe(true);

    // The same write again: said as unchanged, never silently, the config too.
    const again = await captureChannels(
      () => configureOpencodeConfig({ mode: "proxy", credential: STATIC }, LOUD),
      { writeReports: true },
    );
    expect(again.all).toContain(`unchanged -> ${opencodeKeyPath(null)} (OpenCode key, proxy mode)`);

    // A move to Direct re-renders the entry for the slot's host with the identity's headers minus
    // the User-Agent OpenCode sends as its own; the key file holds the same value and is said
    // unchanged under the new mode; the launcher's quiet reuse says nothing.
    const moved = await captureChannels(() => configureOpencodeConfig(WRITE, LOUD));
    expect(moved.all).toContain(
      `unchanged -> ${opencodeKeyPath(null)} (OpenCode key, direct mode)`,
    );
    expect(entry()).toEqual({
      name: "GitHub Copilot (copilot-env)",
      package: OPENCODE_PACKAGE_SPECIFIERS.chat,
      settings: { baseURL: DEFAULT_COPILOT_API_BASE, apiKey: keyRef() },
      headers: { "Openai-Intent": "conversation-edits", "Copilot-Integration-Id": "vscode-chat" },
      models: { "claude-haiku-5.5": {}, "gpt-4o-mini": {} },
    });
    const reused = await captureChannels(() => configureOpencodeConfig(WRITE, { quiet: true }));
    expect(reused.all).not.toContain(opencodeKeyPath(null));
  } finally {
    cleanup();
  }
});

test("a named profile's write lands in its own home under copilot-env's root, with its own key file, and the default's files stay untouched; its removal takes the home whole", async () => {
  isolate();
  try {
    await configureOpencodeConfig({ ...WRITE, profile: WORK }, LOUD);
    expect(Object.keys(models(WORK))).toEqual(["claude-haiku-5.5", "gpt-4o-mini"]);
    expect(token(WORK)).toBe("gho_baked");
    expect(existsSync(configPathOf())).toBe(false);
    expect(existsSync(opencodeKeyPath(null))).toBe(false);
    expect(opencodeProfileArtifacts(WORK)).toEqual([
      opencodeKeyPath(WORK),
      opencodeProfileHome(WORK),
    ]);

    // A refused removal (a directory where the key file should be) removes nothing and keeps the
    // claims with the config, so the next sync still reads `model` as ours.
    rmSync(opencodeKeyPath(WORK));
    mkdirSync(opencodeKeyPath(WORK));
    expect(() => removeOpencodeProfile(WORK)).toThrow();
    expect(existsSync(configPathOf(WORK))).toBe(true);
    expect(new OwnershipLedger().ownedPaths(OPENCODE_MODEL_CLAIM)).toHaveLength(1);
    rmSync(opencodeKeyPath(WORK), { recursive: true });
    writeFileSync(opencodeKeyPath(WORK), "gho_baked\n");

    // The removal takes the home whole (OpenCode's database with it, as the profile's daemon home
    // goes) and the key file, and releases the claims.
    writeFileSync(`${opencodeProfileHome(WORK)}/opencode.db`, "");
    removeOpencodeProfile(WORK);
    expect(existsSync(opencodeProfileHome(WORK))).toBe(false);
    expect(existsSync(opencodeKeyPath(WORK))).toBe(false);
    expect(new OwnershipLedger().ownedPaths(OPENCODE_ENTRY_CLAIM)).toEqual([]);
    expect(new OwnershipLedger().ownedPaths(OPENCODE_MODEL_CLAIM)).toEqual([]);
  } finally {
    cleanup();
  }
});

// What would drift silently: a messages model rendered without the /v1 base or the bearer Copilot's
// Messages route takes (seen live: x-api-key alone answered 400), a responses model rendered on the
// chat package, a model's package lost on the quiet reuse or under the key, or the proxy move
// leaving Direct's per-model base and header behind.
test(
  "the picker: the `opencode.models` key outright, `model` following its first id; else the catalog " +
    "under OpenCode's identity with each entry's name and limits, each model on the package its route " +
    "names in OpenCode's precedence (messages, then responses, then chat), the messages model with the " +
    "/v1 base and the bearer on Direct and neither on the proxy; OpenCode's own edit during the fetch kept",
  async () => {
    isolate();
    try {
      await configureOpencodeConfig(WRITE, LOUD);
      expect(Object.keys(models())).toEqual(["claude-haiku-5.5", "gpt-4o-mini"]);

      // A reorder of the key reorders the models and re-pins `model` to the new first id.
      setPicker("gpt-4o-mini,claude-haiku-5.5");
      await configureOpencodeConfig(WRITE, LOUD);
      expect(Object.keys(models())).toEqual(["gpt-4o-mini", "claude-haiku-5.5"]);
      expect(config().model).toBe("copilot-env/gpt-4o-mini");

      // Live lookups on: the identity probe (the CLI id accepted first) then the catalog, both
      // under OpenCode's own User-Agent; a key OpenCode writes DURING the fetch survives (the
      // writer merges into the file as it stands after the await).
      new CopilotEnvConfig().del("opencode.models");
      delete process.env[CI_NO_LIVE_LOOKUPS_ENV];
      const agents: string[] = [];
      const served = (_url: string, init?: RequestInit): Promise<Response> => {
        agents.push(new Headers(init?.headers).get("user-agent") ?? "");
        if (agents.length === 2) writeConfig({ ...config(), theme: "written-by-opencode" });
        return Promise.resolve(Response.json(CATALOG));
      };
      await configureOpencodeConfig(WRITE, { quiet: false, fetchImpl: served });
      expect(agents).toHaveLength(2);
      for (const agent of agents) expect(agent).toMatch(/^opencode\/latest\/\d+\.\d+\.\d+\/cli$/);
      const fetched = models();
      expect(Object.keys(fetched)).toEqual(CATALOG_IDS);
      expect(fetched["claude-haiku-5.5"]).toEqual({
        name: "Claude Haiku 5.5",
        package: OPENCODE_PACKAGE_SPECIFIERS.messages,
        settings: { baseURL: `${DEFAULT_COPILOT_API_BASE}/v1` },
        headers: { Authorization: `Bearer ${keyRef()}` },
        limit: { context: 200000, output: 32000 },
      });
      expect(fetched["gpt-4o-mini"]).toEqual({});
      expect(fetched["gpt-6-luna"]).toEqual({ package: OPENCODE_PACKAGE_SPECIFIERS.responses });
      expect(fetched["grok-4.6"]).toEqual({
        name: "Grok 4.6",
        package: OPENCODE_PACKAGE_SPECIFIERS.responses,
      });
      expect(entry()?.headers).toEqual({
        "Openai-Intent": "conversation-edits",
        "Copilot-Integration-Id": COPILOT_CLI_INTEGRATION_ID,
      });
      expect(config().model).toBe("copilot-env/claude-haiku-5.5");
      expect(config().theme).toBe("written-by-opencode");

      // The quiet reuse keeps each model's package from the file; the key, under the catalog,
      // keeps it too; the proxy move under the live-lookup seam (the stored entries) keeps the
      // packages on the daemon's /v1 base, which serves all three wires, and drops Direct's
      // per-model base and bearer; the strip takes the entry and the `model` we wrote.
      await configureOpencodeConfig(WRITE, { quiet: true });
      expect(models()["gpt-6-luna"]?.package).toBe(OPENCODE_PACKAGE_SPECIFIERS.responses);
      setPicker("grok-4.6,claude-haiku-5.5");
      await configureOpencodeConfig(WRITE, { quiet: false, fetchImpl: served });
      expect(Object.keys(models())).toEqual(["grok-4.6", "claude-haiku-5.5"]);
      expect(config().model).toBe("copilot-env/grok-4.6");
      process.env[CI_NO_LIVE_LOOKUPS_ENV] = "1";
      await configureOpencodeConfig({ mode: "proxy", credential: STATIC }, LOUD);
      expect(entry()?.settings).toEqual({
        baseURL: `http://127.0.0.1:${copilotApiResolvePort()}/v1`,
        apiKey: keyRef(),
      });
      expect(entry()?.headers).toBeUndefined();
      expect(models()["claude-haiku-5.5"]).toEqual({
        name: "Claude Haiku 5.5",
        package: OPENCODE_PACKAGE_SPECIFIERS.messages,
        limit: { context: 200000, output: 32000 },
      });
      expect(models()["grok-4.6"]).toEqual({
        name: "Grok 4.6",
        package: OPENCODE_PACKAGE_SPECIFIERS.responses,
      });
      removeOpencodeDefaultWiring();
      expect(config().model).toBeUndefined();
      expect(config().providers).toBeUndefined();
      expect(existsSync(opencodeKeyPath(null))).toBe(false);
    } finally {
      cleanup();
    }
  },
);

// What would drift silently: the first write and a re-render of the same picker laying the entry's
// keys out in two orders. Right after `agent init --direct` on 2026-12-11, the first `agent profile
// sync` said `rewritten` with the same ids and selection and the second `unchanged`: the
// sync's `unchanged` is a byte compare, so the explicit re-render and the launcher's quiet reuse
// must land the first write's text.
test("a re-render of an unchanged picker lands the first write's bytes: the explicit sync and the quiet reuse alike", async () => {
  isolate();
  try {
    new CopilotEnvConfig().del("opencode.models");
    delete process.env[CI_NO_LIVE_LOOKUPS_ENV];
    const serving = (): Promise<Response> => Promise.resolve(Response.json(CATALOG));
    const routed = { quiet: false, fetchImpl: serving };
    await configureOpencodeConfig(WRITE, routed);
    const initText = readFileSync(configPathOf(), "utf8");
    await configureOpencodeConfig(WRITE, routed);
    expect(readFileSync(configPathOf(), "utf8")).toBe(initText);
    await configureOpencodeConfig(WRITE, { quiet: true });
    expect(readFileSync(configPathOf(), "utf8")).toBe(initText);
  } finally {
    cleanup();
  }
});

// What would drift silently: a sync undoing a selection the user made, a user's key inside our
// entry rewritten, or an empty picker taking the user's keys with the managed ones.
test("a key we do not own is never touched: the user's keys inside the entry and beside it survive a re-render; a `model` the user changed stays theirs (a stale one of ours follows the picker); an empty picker strips the managed fields", async () => {
  isolate();
  try {
    await configureOpencodeConfig(WRITE, LOUD);
    const theirs = entry() as Record<string, unknown>;
    writeConfig({
      ...config(),
      providers: {
        ...(config().providers as Record<string, unknown>),
        "copilot-env": {
          ...theirs,
          settings: { ...(theirs.settings as Record<string, unknown>), timeout: 30000 },
          headers: { ...(theirs.headers as Record<string, unknown>), "X-Request-Tags": "team" },
          compatibility: { requireFinishReason: true },
        },
      },
      model: "copilot-env/gpt-4o-mini",
    });
    // A reorder re-pins nothing: the user chose among our models.
    setPicker("gpt-4o-mini,claude-haiku-5.5");
    await captureChannels(() => configureOpencodeConfig(WRITE, LOUD));
    expect(config().model).toBe("copilot-env/gpt-4o-mini");
    expect(entry()?.settings).toEqual({
      baseURL: DEFAULT_COPILOT_API_BASE,
      apiKey: keyRef(),
      timeout: 30000,
    });
    expect(entry()?.headers).toEqual({
      "X-Request-Tags": "team",
      "Openai-Intent": "conversation-edits",
      "Copilot-Integration-Id": "vscode-chat",
    });
    expect(entry()?.compatibility).toEqual({ requireFinishReason: true });

    // Another provider's model: theirs, kept, and said; the object form: theirs, kept quietly.
    writeConfig({ ...config(), model: "anthropic/claude-x" });
    const said = await captureChannels(() => configureOpencodeConfig(WRITE, LOUD));
    expect(said.all).toContain('model = "anthropic/claude-x"');
    expect(said.all).toContain("names no Copilot model");
    expect(config().model).toBe("anthropic/claude-x");
    writeConfig({ ...config(), model: { providerID: "anthropic", model: "claude-x" } });
    const quiet = await captureChannels(() => configureOpencodeConfig(WRITE, LOUD));
    expect(quiet.all).not.toContain("names no Copilot model");
    expect(config().model).toEqual({ providerID: "anthropic", model: "claude-x" });
    // Unset: re-pinned by the next pass.
    writeConfig({ ...config(), model: undefined });
    await configureOpencodeConfig(WRITE, LOUD);
    expect(config().model).toBe("copilot-env/gpt-4o-mini");

    // No identity accepted on Direct renders no model: the managed fields go, the user's keys
    // inside the entry stay, the claim is released, and the `model` we wrote goes with it.
    delete process.env[CI_NO_LIVE_LOOKUPS_ENV];
    const refusing = (): Promise<Response> =>
      Promise.resolve(new Response("bad request", { status: 400 }));
    await captureChannels(() =>
      configureOpencodeConfig(WRITE, { quiet: false, fetchImpl: refusing }),
    );
    expect(entry()).toEqual({
      settings: { timeout: 30000 },
      headers: { "X-Request-Tags": "team" },
      compatibility: { requireFinishReason: true },
    });
    expect(config().model).toBeUndefined();
    expect(new OwnershipLedger().ownedPaths(OPENCODE_ENTRY_CLAIM)).toEqual([]);
    const start = opencodeLaunchable(null);
    if (!("refused" in start)) throw new Error("expected the start refused");
    expect(start.refused).toContain("the default profile's OpenCode picker is empty");
  } finally {
    cleanup();
  }
});

// What would drift silently: a sync or the launcher's quiet rewire taking the user's own leaves out
// of a retained model (a variant, a header, a setting), or re-appending the managed bearer after a
// header the user placed behind it, which would change which value OpenCode's merge sends.
test("a retained model keeps the user's leaves through the sync and the quiet rewire, and the managed bearer is replaced where it stands", async () => {
  isolate();
  try {
    // The routed catalog, so claude-haiku-5.5 renders on the messages wire with the managed bearer.
    new CopilotEnvConfig().del("opencode.models");
    delete process.env[CI_NO_LIVE_LOOKUPS_ENV];
    const serving = (): Promise<Response> => Promise.resolve(Response.json(CATALOG));
    const routed = { quiet: false, fetchImpl: serving };
    await configureOpencodeConfig(WRITE, routed);
    const withVariant = config();
    (
      (withVariant.providers as Record<string, Record<string, unknown>>)["copilot-env"]
        ?.models as Record<string, Record<string, unknown>>
    )["gpt-4o-mini"] = {
      ...models()["gpt-4o-mini"],
      variants: [{ id: "fast", settings: { temperature: 0.2 } }],
      headers: { "X-Request-Tags": "team" },
      settings: { timeout: 30000 },
    };
    // A header the user placed after the managed bearer keeps its place (and so its precedence
    // in OpenCode's merge) through the re-render: a stale managed value is replaced where it stands
    // with the fresh key-file reference, the user's spelling after it untouched.
    const haiku = (withVariant.providers as Record<string, Record<string, unknown>>)["copilot-env"]
      ?.models as Record<string, Record<string, unknown>>;
    haiku["claude-haiku-5.5"] = {
      ...haiku["claude-haiku-5.5"],
      headers: {
        Authorization: "Bearer {file:/stale/opencode.key}",
        authorization: "Bearer theirs",
      },
    };
    writeConfig(withVariant);
    await captureChannels(() => configureOpencodeConfig(WRITE, routed));
    await captureChannels(() => configureOpencodeConfig(WRITE, { quiet: true }));
    expect(models()["gpt-4o-mini"]).toMatchObject({
      variants: [{ id: "fast", settings: { temperature: 0.2 } }],
      headers: { "X-Request-Tags": "team" },
      settings: { timeout: 30000 },
    });
    const headers = models()["claude-haiku-5.5"]?.headers as Record<string, unknown>;
    expect(Object.keys(headers)).toEqual(["Authorization", "authorization"]);
    expect(headers).toEqual({
      Authorization: `Bearer ${keyRef()}`,
      authorization: "Bearer theirs",
    });
  } finally {
    cleanup();
  }
});

// What would drift silently: an empty picker (a seat accepting no identity) taking the user's own
// `providers.copilot-env` apart, when the uninstall strip would leave it whole.
test("an empty picker strips the managed fields through the uninstall strip's own ownership rule: a providers.copilot-env never ours is left whole", async () => {
  isolate();
  try {
    const theirs = {
      providers: {
        "copilot-env": { settings: { baseURL: "https://x.example", apiKey: "theirs" } },
      },
      model: "copilot-env/x",
    };
    writeConfig(theirs);
    delete process.env[CI_NO_LIVE_LOOKUPS_ENV];
    const refusing = (): Promise<Response> =>
      Promise.resolve(new Response("bad request", { status: 400 }));
    await captureChannels(() =>
      configureOpencodeConfig(WRITE, { quiet: false, fetchImpl: refusing }),
    );
    // Theirs stands; the web-search server lands all the same, serving with the credential alone.
    expect(config()).toEqual({
      ...theirs,
      mcp: {
        servers: {
          "copilot-env": OPENCODE_MCP_CLIENT.render(
            managedMcpEntry(resolveExecutablePath("gh"), "{env:PATH}"),
          ),
        },
      },
    });
  } finally {
    cleanup();
  }
});

// What would drift silently: a sync under a credential Copilot refuses baking it over the token the
// entry still serves with, or the entry rewritten on that pass.
test("a Direct write under a credential Copilot refuses outright writes nothing: the entry and the token stand, and the one line names the credential landing, never the proxy", async () => {
  isolate();
  try {
    new CopilotEnvConfig().del("opencode.models");
    delete process.env[CI_NO_LIVE_LOOKUPS_ENV];
    const direct = directWiring(null, DEFAULT_COPILOT_API_BASE);
    const serving = (): Promise<Response> => Promise.resolve(Response.json(CATALOG));
    await configureOpencodeConfig(
      { mode: "direct", direct, credential: STATIC },
      { quiet: false, fetchImpl: serving },
    );
    const served = config();
    const revoked = (): Promise<Response> =>
      Promise.resolve(new Response("bad credentials", { status: 401 }));
    const switched = {
      mode: "direct",
      direct,
      credential: { kind: "static", token: "gho_switched" },
    } as const;
    const refused = await captureChannels(
      () => configureOpencodeConfig(switched, { quiet: false, fetchImpl: revoked }),
      { writeReports: true },
    );
    expect(config()).toEqual(served);
    expect(token()).toBe("gho_baked");
    const line = refused.all.split("\n").find((row) => row.includes("credential refused"));
    expect(line).toContain(
      "opencode: credential refused (401); run agent auth --provider <copilot|gh-cli|gh-token|gh-env>, then agent profile sync",
    );
    expect(line).not.toContain("--proxy");
    expect(refused.all).not.toContain("OpenCode key, direct mode");
  } finally {
    cleanup();
  }
});

// What would drift silently: the writer clobbering a file OpenCode reads (a JSONC comment) that it
// could not parse, or the uninstall aborting on a user's own such file with nothing of ours in it.
test("a JSONC-commented opencode.json refuses the write and names the file; the uninstall strip leaves such a file and an unclaimed entry (strict or JSONC) alone, else takes the entry and the `model` we wrote while a re-pointed one stays", async () => {
  isolate();
  try {
    mkdirSync(opencodeConfigDir(null), { recursive: true });
    writeFileSync(configPathOf(), '{\n  // mine\n  "theme": "example",\n}\n');
    await expect(configureOpencodeConfig(WRITE, LOUD)).rejects.toThrow("refusing to overwrite");
    expect(existsSync(opencodeKeyPath(null))).toBe(false);
    removeOpencodeDefaultWiring();
    expect(readFileSync(configPathOf(), "utf8")).toBe('{\n  // mine\n  "theme": "example",\n}\n');

    // An entry of the user's own making under our id (no claim, a key of theirs): not ours to strip,
    // in a strict file and in a JSONC one alike (the take-back goes on past either).
    const theirs = {
      theme: "example",
      providers: {
        "copilot-env": { settings: { baseURL: "https://x.example", apiKey: "theirs" } },
      },
      model: "copilot-env/x",
    };
    writeConfig(theirs);
    removeOpencodeDefaultWiring();
    expect(config()).toEqual(theirs);
    const commented = `// mine\n${JSON.stringify(theirs, null, 2)}\n`;
    writeFileSync(configPathOf(), commented);
    removeOpencodeDefaultWiring();
    expect(readFileSync(configPathOf(), "utf8")).toBe(commented);

    // The `model` we wrote alone, in a JSONC file: ours by the ledger's exact value, so the strip
    // cannot leave it and cannot rewrite the file; it stops with the file named, the claims kept.
    writeConfig({ theme: "example" });
    await configureOpencodeConfig(WRITE, LOUD);
    const written = config().model as string;
    writeFileSync(configPathOf(), `// mine\n{ "model": ${JSON.stringify(written)} }\n`);
    expect(() => removeOpencodeDefaultWiring()).toThrow(configPathOf());
    expect(new OwnershipLedger().ownedPaths(OPENCODE_MODEL_CLAIM)).toHaveLength(1);
    writeConfig({ theme: "example", model: written });
    removeOpencodeDefaultWiring();
    expect(config()).toEqual({ theme: "example" });
    expect(new OwnershipLedger().ownedPaths(OPENCODE_MODEL_CLAIM)).toEqual([]);

    // An empty file is an empty document: nothing to strip, the take-back goes on. A file no reader
    // parses stops it with the file named, the claims kept.
    await configureOpencodeConfig(WRITE, LOUD);
    writeFileSync(configPathOf(), "\n");
    removeOpencodeDefaultWiring();
    expect(readFileSync(configPathOf(), "utf8")).toBe("\n");
    expect(new OwnershipLedger().ownedPaths(OPENCODE_ENTRY_CLAIM)).toEqual([]);
    await configureOpencodeConfig(WRITE, LOUD);
    writeFileSync(configPathOf(), "{ not json\n");
    expect(() => removeOpencodeDefaultWiring()).toThrow(configPathOf());
    expect(new OwnershipLedger().ownedPaths(OPENCODE_ENTRY_CLAIM)).toHaveLength(1);

    writeConfig({ theme: "example" });
    await configureOpencodeConfig(WRITE, LOUD);
    writeConfig({ ...config(), model: "anthropic/claude-x" });
    removeOpencodeDefaultWiring();
    expect(config()).toEqual({ theme: "example", model: "anthropic/claude-x" });
    expect(existsSync(opencodeKeyPath(null))).toBe(false);

    // The sync's own rule for `model`: a value of ours the user re-pointed (a variant on one of our
    // ids) is theirs and stays, and the user's key inside the entry stays with it.
    writeConfig({ theme: "example" });
    await configureOpencodeConfig(WRITE, LOUD);
    const pinned = config().model as string;
    const ours = entry() ?? {};
    writeConfig({
      ...config(),
      providers: {
        "copilot-env": { ...ours, settings: { ...(ours.settings as object), timeout: 30000 } },
      },
      model: `${pinned}#high`,
    });
    await configureOpencodeConfig(WRITE, LOUD);
    expect(config().model).toBe(`${pinned}#high`);
    removeOpencodeDefaultWiring();
    expect(config()).toEqual({
      theme: "example",
      providers: { "copilot-env": { settings: { timeout: 30000 } } },
      model: `${pinned}#high`,
    });
  } finally {
    cleanup();
  }
});

// What would drift silently: a dry run printing a credential the user left under one of our
// models (a leaf the re-render removes, so the plan shows it going), or the key file's value.
test("a dry run prints the key file's verdict alone and shows every removed credential leaf redacted: a literal apiKey and authToken the user put under a managed model, and a variant's", async () => {
  isolate();
  try {
    setPicker("claude-haiku-5.5,gpt-4o-mini,gpt-6-luna,gpt-6-sol");
    await configureOpencodeConfig(WRITE, LOUD);
    const doc = config();
    const providers = doc.providers as Record<string, Record<string, unknown>>;
    const ours = providers["copilot-env"] as Record<string, unknown>;
    ours.models = {
      ...(ours.models as Record<string, unknown>),
      "gpt-6-luna": {
        ...(ours.models as Record<string, Record<string, unknown>>)["gpt-6-luna"],
        variants: [{ id: "slow", settings: { baseURL: "https://y.example/v1?key=SECRET-Y" } }],
      },
      "gpt-4o-mini": {
        settings: { apiKey: "SECRET-KEY", authToken: "SECRET-TOKEN" },
        variants: {
          fast: {
            settings: { apiKey: "SECRET-VARIANT", baseURL: "https://x.example/v1?key=SECRET-Q" },
            headers: { "X-Key": "SECRET-HDR" },
          },
        },
      },
      "gpt-6-sol": {
        ...(ours.models as Record<string, Record<string, unknown>>)["gpt-6-sol"],
        variants: [{ id: "fast", headers: { Authorization: "Bearer SECRET-ARR" } }],
      },
    };
    writeConfig(doc);
    // The two models carrying the leaves leave the picker for the dry run: a model that stays keeps
    // its variants, so only a dropped one shows them going.
    setPicker("claude-haiku-5.5");
    const run = await withDryRun(() => configureOpencodeConfig(WRITE, LOUD));
    if (run.status === "failed") throw run.error;
    const rendered = renderDryRun(run.changes).join("\n");
    expect(rendered).toContain(configPathOf());
    expect(rendered).toContain("models.gpt-4o-mini.settings.apiKey");
    expect(rendered).toContain("models.gpt-4o-mini.settings.authToken");
    expect(rendered).toContain("models.gpt-4o-mini.variants.fast.settings.apiKey");
    expect(rendered).toContain("models.gpt-4o-mini.variants.fast.headers.X-Key");
    expect(rendered).toContain("models.gpt-6-sol.variants");
    expect(rendered).not.toContain("SECRET-ARR");
    // The destinations show (host and path), never their queries: the named row and the URL-only array row.
    expect(rendered).toMatch(
      /models\.gpt-4o-mini\.variants\.fast\.settings\.baseURL\s+.*x\.example\/v1/,
    );
    expect(rendered).not.toContain("SECRET-Q");
    expect(rendered).toMatch(/models\.gpt-6-luna\.variants\s+.*y\.example\/v1/);
    expect(rendered).not.toContain("SECRET-Y");
    expect(rendered).not.toContain("SECRET-KEY");
    expect(rendered).not.toContain("SECRET-TOKEN");
    expect(rendered).not.toContain("SECRET-VARIANT");
    expect(rendered).not.toContain("SECRET-HDR");
    expect(rendered).not.toContain("gho_baked");
    // The real write took the leaves out with the model's re-render; the dry run wrote nothing.
    expect(models()["gpt-4o-mini"]).toEqual({
      settings: { apiKey: "SECRET-KEY", authToken: "SECRET-TOKEN" },
      variants: {
        fast: {
          settings: { apiKey: "SECRET-VARIANT", baseURL: "https://x.example/v1?key=SECRET-Q" },
          headers: { "X-Key": "SECRET-HDR" },
        },
      },
    });
  } finally {
    cleanup();
  }
});

// What would drift silently: the Direct default's web-search server missing from OpenCode's own
// MCP list, or landing on a proxy default, under a named profile, or with the key off.
test("a Direct default write registers the MCP server while opencode.wire-mcp is on; a proxy write, the key off, and a named write leave none of ours", async () => {
  isolate();
  try {
    const servers = (profile: Profile = null): unknown =>
      (config(profile).mcp as Record<string, unknown> | undefined)?.servers;
    const ours = OPENCODE_MCP_CLIENT.render(
      managedMcpEntry(resolveExecutablePath("gh"), "{env:PATH}"),
    );
    await configureOpencodeConfig(WRITE, LOUD);
    expect(servers()).toEqual({ "copilot-env": ours });

    await configureOpencodeConfig({ mode: "proxy", credential: STATIC }, LOUD);
    expect(servers()).toBeUndefined();

    await configureOpencodeConfig(WRITE, LOUD);
    expect(servers()).toEqual({ "copilot-env": ours });

    new CopilotEnvConfig().set({ "opencode.wire-mcp": false });
    await configureOpencodeConfig(WRITE, LOUD);
    expect(servers()).toBeUndefined();

    new CopilotEnvConfig().set({ "opencode.wire-mcp": true });
    await configureOpencodeConfig({ ...WRITE, profile: WORK }, LOUD);
    expect(servers(WORK)).toBeUndefined();
  } finally {
    cleanup();
  }
});

// What would drift silently: the uninstall strip, saving for the MCP server alone, persisting the
// deletion of a `providers` that was not an object (a hand-edit) or an empty one of the user's own.
test("the uninstall strip taking the MCP server alone leaves a `providers` that is not an object, or an empty one, as it is", () => {
  isolate();
  try {
    const server = {
      "copilot-env": OPENCODE_MCP_CLIENT.render(
        managedMcpEntry(resolveExecutablePath("gh"), "{env:PATH}"),
      ),
    };
    writeConfig({ providers: [{ id: "mine" }], mcp: { servers: server } });
    removeOpencodeDefaultWiring();
    expect(config()).toEqual({ providers: [{ id: "mine" }] });

    writeConfig({ providers: {}, mcp: { servers: server } });
    removeOpencodeDefaultWiring();
    expect(config()).toEqual({ providers: {} });
  } finally {
    cleanup();
  }
});
