// The writer is the one place agy's wiring is rendered: the rendering stored with the credential
// value and the picker, the proxy port reserved before the rendering lands, and the file named on
// every asked-for write (it sits inside copilot-env's home, where the write ledger is quiet: the
// incident was an init whose Antigravity section named no file). Each fact here is one a reader
// (env, launch, health) relies on and the source does not state twice.
import { spyOn } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  COPILOT_CLI_INTEGRATION_ID,
  DEFAULT_COPILOT_API_BASE,
  INTEGRATION_ID_HEADER,
  setIntegrationProbeFetch,
  VSCODE_CHAT_INTEGRATION_ID,
} from "../../../src/copilot/integration_identity.ts";
import {
  ANTIGRAVITY_SETTINGS_CLAIM,
  antigravityProfileArtifacts,
  antigravitySettingsClaim,
  configureAntigravityConfig,
  readAntigravitySettings,
  reconcileAntigravitySettings,
  removeAntigravityDefaultWiring,
  removeAntigravityProfile,
} from "../../../src/harness/antigravity/config.ts";
import {
  GATEWAY_API_KEY_ENV,
  GATEWAY_HEADERS_ENV,
  GATEWAY_MODELS_ENV,
  GATEWAY_URL_ENV,
  readGatewayEnv,
} from "../../../src/harness/antigravity/env.ts";
import { antigravityHarness } from "../../../src/harness/antigravity/harness.ts";
import { launchGatewayEnv } from "../../../src/harness/antigravity/launch.ts";
import { antigravityMcpConfigPath } from "../../../src/harness/antigravity/mcp_registration.ts";
import {
  antigravityEnvPath,
  antigravityHome,
  antigravitySettingsPath,
} from "../../../src/harness/antigravity/paths.ts";
import { directWiring } from "../../../src/harness/wiring/direct.ts";
import { ANTIGRAVITY_USER_AGENT } from "../../../src/harness/wiring/direct_user_agent.ts";
import { managedMcpEntry, resolveExecutablePath } from "../../../src/harness/wiring/mcp_entry.ts";
import * as fsFacade from "../../../src/lib/fs/facade.ts";
import { CI_NO_LIVE_LOOKUPS_ENV } from "../../../src/lib/os/live_lookups.ts";
import { copilotApiResolvePort } from "../../../src/proxy/port.ts";
import { CopilotEnvConfig } from "../../../src/store/env_config.ts";
import { OwnershipLedger } from "../../../src/store/ownership.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import { envSnapshot, isolateAgentHomes } from "../../helpers/env.ts";
import { captureChannels } from "../../helpers/output.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";

const restoreEnv = envSnapshot([CI_NO_LIVE_LOOKUPS_ENV]);
let dir = "";

/** The named profile the twin-rendering cases use. */
const WORK = parseProfileName("work");

/** The static shape every agy write takes; its token is what the rendering must carry. */
const STATIC = { kind: "static", token: "gho_baked" } as const;

/** A loud write (the sync's): the picker is fetched, under the suite's seam the stored one stands. */
const QUIET = { quiet: false };

/** The identity probe's catalog host for the cases: every id refused but vscode-chat, so agy,
 *  which resolves its identity under its own User-Agent and never reads the slot's, lands on the
 *  id the slot names and the headers read as the slot would have them; the rule itself is pinned
 *  by the case whose slot is the codex identity. */
function acceptVscodeChat(_input: string, init?: RequestInit): Promise<Response> {
  const id = new Headers(init?.headers).get(INTEGRATION_ID_HEADER);
  const accepted = id === VSCODE_CHAT_INTEGRATION_ID;
  return Promise.resolve(
    accepted ? Response.json({ data: [] }) : new Response("refused", { status: 400 }),
  );
}

function rendering(profile: ReturnType<typeof parseProfileName> | null): Record<string, string> {
  const read = readGatewayEnv(profile);
  if (read.kind !== "env") throw new Error(`no rendering: ${read.kind}`);
  return read.env;
}

/** A hand-written catalog: one chat-completions id beside a responses-only one. */
const CATALOG = {
  data: [
    {
      id: "gpt-6-luna",
      model_picker_enabled: true,
      model_picker_category: "lightweight",
      policy: { state: "enabled", terms: "" },
      capabilities: { type: "chat" },
      supported_endpoints: ["/responses"],
    },
    {
      id: "claude-haiku-5.5",
      model_picker_enabled: true,
      model_picker_category: "lightweight",
      policy: { state: "enabled", terms: "" },
      capabilities: { type: "chat" },
      supported_endpoints: ["/v1/messages", "/chat/completions"],
    },
  ],
};

function isolate(): void {
  dir = isolateAgentHomes("copilot-agy-config-").dir;
  setIntegrationProbeFetch(acceptVscodeChat);
}

function cleanup(): void {
  restoreEnv();
  setIntegrationProbeFetch(null);
  dir = removeDir(dir);
}

test("a proxy write renders the daemon's key on the resolved port into an owner-only rendering and names the file it rendered", async () => {
  isolate();
  try {
    const first = await captureChannels(() =>
      configureAntigravityConfig({ mode: "proxy", credential: STATIC }, QUIET),
    );
    const env = rendering(null);
    expect(env[GATEWAY_URL_ENV]).toBe(`http://127.0.0.1:${copilotApiResolvePort()}`);
    expect(env[GATEWAY_API_KEY_ENV]).toBe("gho_baked");
    expect(env[GATEWAY_HEADERS_ENV]).toBeUndefined();
    // The suite's live-lookup seam keeps the catalog off the network: an empty picker here.
    expect(env[GATEWAY_MODELS_ENV]).toBe("");
    if (process.platform !== "win32") {
      expect(statSync(antigravityEnvPath(null)).mode & 0o777).toBe(0o600);
    }
    expect(antigravityProfileArtifacts(null)).toEqual([antigravityEnvPath(null)]);
    expect(first.all).toContain(
      `created -> ${antigravityEnvPath(null)} (Antigravity env, proxy mode)`,
    );

    // The same write again: said as unchanged, never silently.
    const again = await captureChannels(() =>
      configureAntigravityConfig({ mode: "proxy", credential: STATIC }, QUIET),
    );
    expect(again.all).toContain(
      `unchanged -> ${antigravityEnvPath(null)} (Antigravity env, proxy mode)`,
    );

    // A move to Direct rewrites it, and says so; the launcher's quiet reuse says nothing.
    const direct = directWiring(null, DEFAULT_COPILOT_API_BASE);
    const moved = await captureChannels(() =>
      configureAntigravityConfig({ mode: "direct", direct, credential: STATIC }, QUIET),
    );
    expect(moved.all).toContain(
      `rewritten -> ${antigravityEnvPath(null)} (Antigravity env, direct mode)`,
    );
    const reused = await captureChannels(() =>
      configureAntigravityConfig({ mode: "direct", direct, credential: STATIC }, { quiet: true }),
    );
    expect(reused.all).not.toContain(antigravityEnvPath(null));
  } finally {
    cleanup();
  }
});

test("a Direct write renders the slot's host under the `#` form with the headers of the identity accepted under agy's User-Agent, into the named profile's rendering alone", async () => {
  isolate();
  try {
    await configureAntigravityConfig(
      {
        mode: "direct",
        direct: directWiring("vscode-chat", DEFAULT_COPILOT_API_BASE),
        credential: STATIC,
        profile: WORK,
      },
      QUIET,
    );
    const env = rendering(WORK);
    expect(env[GATEWAY_URL_ENV]).toBe(`${DEFAULT_COPILOT_API_BASE}/chat/completions#`);
    expect(JSON.parse(env[GATEWAY_HEADERS_ENV] ?? "{}")).toEqual({
      "Openai-Intent": "conversation-edits",
      "Copilot-Integration-Id": "vscode-chat",
    });
    expect(existsSync(antigravityEnvPath(null))).toBe(false);
  } finally {
    cleanup();
  }
});

test("the picker: the `antigravity.models` key outright; else the catalog under agy's identity, the previous list and its id standing in (said) when the fetch fails, and reused on the quiet hot path", async () => {
  isolate();
  try {
    const direct = directWiring(null, DEFAULT_COPILOT_API_BASE);
    const write = { mode: "direct", direct, credential: STATIC } as const;
    new CopilotEnvConfig().set({ "antigravity.models": "gpt-6-luna, claude-haiku-5.5" });
    await configureAntigravityConfig(write, QUIET);
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("gpt-6-luna,claude-haiku-5.5");

    // Live lookups on: the identity probe's request first (the CLI id accepted at once), then the
    // catalog's, both under agy's own User-Agent; the headers carry the id the probe accepted.
    new CopilotEnvConfig().del("antigravity.models");
    delete process.env[CI_NO_LIVE_LOOKUPS_ENV];
    const agents: string[] = [];
    const served = (_url: string, init?: RequestInit): Promise<Response> => {
      agents.push(new Headers(init?.headers).get("user-agent") ?? "");
      return Promise.resolve(Response.json(CATALOG));
    };
    await configureAntigravityConfig(write, { quiet: false, fetchImpl: served });
    expect(agents).toEqual([ANTIGRAVITY_USER_AGENT, ANTIGRAVITY_USER_AGENT]);
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("claude-haiku-5.5");
    expect(JSON.parse(rendering(null)[GATEWAY_HEADERS_ENV] ?? "{}")).toMatchObject({
      "Copilot-Integration-Id": COPILOT_CLI_INTEGRATION_ID,
    });

    // A catalog answer with no chat-completions id is no picker: the stored list stands, said
    // with the pair the fetch ran as and the count it saw.
    const bare = (): Promise<Response> => Promise.resolve(Response.json({ data: [] }));
    const emptied = await captureChannels(() =>
      configureAntigravityConfig(write, { quiet: false, fetchImpl: bare }),
    );
    expect(emptied.all).toContain(
      `lists 0 chat-completions models under antigravity/cli with ${COPILOT_CLI_INTEGRATION_ID} (0 listed)`,
    );
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("claude-haiku-5.5");

    // A failed fetch keeps the stored list and says so on stderr; the identity probe it also left
    // inconclusive is said once, and the headers keep the id they send rather than the unverified
    // default.
    const failing = (): Promise<Response> => Promise.resolve(new Response("", { status: 503 }));
    const { all } = await captureChannels(() =>
      configureAntigravityConfig(write, { quiet: false, fetchImpl: failing }),
    );
    expect(all).toContain("Could not refresh agy's picker from Copilot's catalog");
    expect(all).toContain("agent profile sync");
    expect(all).toContain(
      `Could not verify the Copilot integration identity for antigravity (503); keeping ${COPILOT_CLI_INTEGRATION_ID}, unverified.`,
    );
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("claude-haiku-5.5");
    expect(JSON.parse(rendering(null)[GATEWAY_HEADERS_ENV] ?? "{}")).toMatchObject({
      "Copilot-Integration-Id": COPILOT_CLI_INTEGRATION_ID,
    });

    // The quiet hot path (a launch's re-render) makes no request while a list is stored, a fetch
    // that would fail included, and keeps the id the headers send: a start never waits on Copilot.
    let fetches = 0;
    const failingCounted = (): Promise<Response> => {
      fetches++;
      return failing();
    };
    await configureAntigravityConfig(write, { quiet: true, fetchImpl: failingCounted });
    expect(fetches).toBe(0);
    expect(JSON.parse(rendering(null)[GATEWAY_HEADERS_ENV] ?? "{}")).toMatchObject({
      "Copilot-Integration-Id": COPILOT_CLI_INTEGRATION_ID,
    });
  } finally {
    cleanup();
  }
});

// What would drift silently: a fresh rendering's empty picker landing unsaid, a launch's quiet
// re-render asking Copilot for it, or the named sweep (quiet, yet a refresh) not fetching.
test("a fresh rendering with nothing fetched is the empty picker, said, the first candidate standing in unverified; the quiet pass keeps it with no request; the named sweep refetches after the identity probe", async () => {
  isolate();
  try {
    new CopilotEnvConfig().del("antigravity.models");
    delete process.env[CI_NO_LIVE_LOOKUPS_ENV];
    const direct = directWiring(null, DEFAULT_COPILOT_API_BASE);
    const write = { mode: "direct", direct, credential: STATIC } as const;
    // Nothing stored and nothing fetched: the picker is rendered empty and said so by the one
    // classifier (pickerReadiness): the other agents' wiring never waits on Copilot (the lifecycle
    // smoke wires against an unreachable host). With no id to keep, the first candidate stands in.
    const failing = (): Promise<Response> => Promise.resolve(new Response("", { status: 503 }));
    const blank = await captureChannels(() =>
      configureAntigravityConfig(write, { quiet: false, fetchImpl: failing }),
    );
    expect(blank.all).toContain("Could not refresh agy's picker from Copilot's catalog");
    expect(blank.all).toContain("the Antigravity picker is empty");
    expect(blank.all).toContain("agent profile sync");
    expect(blank.all).toContain(`using ${COPILOT_CLI_INTEGRATION_ID}, unverified`);
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("");
    // A start reuses even the empty picker: the quiet path is never a refresh.
    let fetches = 0;
    const counting = (): Promise<Response> => {
      fetches++;
      return Promise.resolve(Response.json(CATALOG));
    };
    await configureAntigravityConfig(write, { quiet: true, fetchImpl: counting });
    expect(fetches).toBe(0);
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("");
    // `agent sync`'s named sweep is quiet (no Desktop discovery) yet a refresh: it fetches the
    // catalog, after the identity probe.
    await configureAntigravityConfig(write, { quiet: true, refresh: true, fetchImpl: counting });
    expect(fetches).toBe(2);
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("claude-haiku-5.5");
  } finally {
    cleanup();
  }
});

// The live-lookup seam (CI, the suite) fetches no catalog (the identity probe, which every landing
// runs through the suite's stubs, is not its business); a refresh with nothing stored renders an
// empty picker and says so through the one classifier, like every other writer path: never silently.
test("under the live-lookup seam a refreshing write with nothing stored says the empty picker", async () => {
  isolate();
  try {
    process.env[CI_NO_LIVE_LOOKUPS_ENV] = "1";
    const write = {
      mode: "direct",
      direct: directWiring(null, DEFAULT_COPILOT_API_BASE),
      credential: STATIC,
    } as const;
    let fetches = 0;
    const counting = (): Promise<Response> => {
      fetches++;
      return Promise.resolve(Response.json(CATALOG));
    };
    const seamed = await captureChannels(() =>
      configureAntigravityConfig(write, { quiet: false, fetchImpl: counting }),
    );
    // The identity probe's one request; the catalog is never asked.
    expect(fetches).toBe(1);
    expect(seamed.all).toContain("the Antigravity picker is empty");
    expect(seamed.all).toContain("agent profile sync");
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("");
  } finally {
    cleanup();
  }
});

// What would drift silently: agy baking the slot's identity. The live run on a seat gating the
// catalog on the pair: the slot `codex`, agy's headers carrying `Openai-Intent` alone, and the
// catalog under antigravity/cli with no id listing 0 chat-completions models (13 under the
// codex_exec User-Agent, 12 under copilot-developer-cli), so `agent profile models --antigravity`
// said "No models for Antigravity".
test("a Direct write resolves agy's identity under its own User-Agent: no id accepted renders no model, says the reason once with the proxy, and a later quiet pass keeps none; a codex slot on a host serving the CLI id bakes it", async () => {
  isolate();
  try {
    new CopilotEnvConfig().del("antigravity.models");
    delete process.env[CI_NO_LIVE_LOOKUPS_ENV];
    const codexSlot = directWiring(null, DEFAULT_COPILOT_API_BASE);
    const write = { mode: "direct", direct: codexSlot, credential: STATIC } as const;
    const requests: { agent: string; id: string | null }[] = [];
    const gated = (_url: string, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      const agent = headers.get("user-agent") ?? "";
      const id = headers.get(INTEGRATION_ID_HEADER);
      requests.push({ agent, id });
      const served = agent === ANTIGRAVITY_USER_AGENT && id === COPILOT_CLI_INTEGRATION_ID;
      return Promise.resolve(
        served ? Response.json(CATALOG) : new Response("bad request", { status: 400 }),
      );
    };
    // A seat accepting no header-formed id under antigravity/cli first: no model, no id in the
    // headers, the reason said once with the proxy as the remedy, the rendering written all the
    // same (the host and the credential stand), and the generic empty-picker line not said.
    const refusing = (): Promise<Response> =>
      Promise.resolve(new Response("bad request", { status: 400 }));
    const reason =
      "antigravity: no identity accepted under its User-Agent; proxy route: agent init --proxy";
    const refused = await captureChannels(() =>
      configureAntigravityConfig(write, { quiet: false, fetchImpl: refusing }),
    );
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("");
    expect(JSON.parse(rendering(null)[GATEWAY_HEADERS_ENV] ?? "{}")).toEqual({
      "Openai-Intent": "conversation-edits",
    });
    expect(rendering(null)[GATEWAY_API_KEY_ENV]).toBe("gho_baked");
    expect(refused.all.split(reason).length - 1).toBe(1);
    expect(refused.all).not.toContain("the Antigravity picker is empty");
    expect(refused.all).toContain(
      `created -> ${antigravityEnvPath(null)} (Antigravity env, direct mode)`,
    );

    // The same slot on a seat answering antigravity/cli with the CLI id: the picker under that
    // id, the headers carrying it.
    const served = await captureChannels(() =>
      configureAntigravityConfig(write, { quiet: false, fetchImpl: gated }),
    );
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("claude-haiku-5.5");
    expect(JSON.parse(rendering(null)[GATEWAY_HEADERS_ENV] ?? "{}")).toEqual({
      "Openai-Intent": "conversation-edits",
      "Copilot-Integration-Id": COPILOT_CLI_INTEGRATION_ID,
    });
    // The probe under antigravity/cli, its first id accepted, then the catalog under the same pair.
    expect(requests).toEqual([
      { agent: ANTIGRAVITY_USER_AGENT, id: COPILOT_CLI_INTEGRATION_ID },
      { agent: ANTIGRAVITY_USER_AGENT, id: COPILOT_CLI_INTEGRATION_ID },
    ]);
    expect(served.all).not.toContain("picker is empty");

    // The seat refusing again: the picker goes, with the key set or without.
    await configureAntigravityConfig(write, { quiet: false, fetchImpl: refusing });
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("");
    new CopilotEnvConfig().set({ "antigravity.models": "claude-haiku-5.5" });
    await configureAntigravityConfig(write, { quiet: false, fetchImpl: refusing });
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("");

    // A launch's quiet re-render after that, the key still set: no request, no model (it never
    // renders what the explicit pass refused, which would launch into the 400), so the start meets
    // the empty picker's refusal, the sync named.
    let fetches = 0;
    const counting = (): Promise<Response> => {
      fetches++;
      return Promise.resolve(Response.json(CATALOG));
    };
    await configureAntigravityConfig(write, { quiet: true, fetchImpl: counting });
    expect(fetches).toBe(0);
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("");
    expect(() => launchGatewayEnv(null)).toThrow(
      "the default profile's Antigravity picker is empty",
    );
    expect(() => launchGatewayEnv(null)).toThrow("agent profile sync");
  } finally {
    cleanup();
  }
});

// What would drift silently: a revoked token read as "no identity accepts agy's User-Agent", the
// rendering emptied and the proxy prescribed for a credential problem.
test("a Direct write under a credential Copilot refuses outright keeps the rendering as it is, fetches nothing, and names the credential landing, never the proxy", async () => {
  isolate();
  try {
    new CopilotEnvConfig().del("antigravity.models");
    delete process.env[CI_NO_LIVE_LOOKUPS_ENV];
    const direct = directWiring(null, DEFAULT_COPILOT_API_BASE);
    const write = { mode: "direct", direct, credential: STATIC } as const;
    // The rendering a seat serving every request left: the CLI id (accepted first) and the picker.
    const serving = (): Promise<Response> => Promise.resolve(Response.json(CATALOG));
    await configureAntigravityConfig(write, { quiet: false, fetchImpl: serving });
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("claude-haiku-5.5");

    // The store switched to a token Copilot refuses (a 401 on the first candidate): the three
    // candidates asked and the catalog never, nothing written (the token that serves and a changed
    // `antigravity.models` preference both stand; the preference lands on the next pass Copilot
    // answers), and the one line naming the credential's landing.
    new CopilotEnvConfig().set({ "antigravity.models": "gpt-4o-mini" });
    let revokedCalls = 0;
    const revoked = (): Promise<Response> => {
      revokedCalls++;
      return Promise.resolve(new Response("bad credentials", { status: 401 }));
    };
    const switched = { ...write, credential: { kind: "static", token: "gho_switched" } } as const;
    const refusedToken = await captureChannels(
      () => configureAntigravityConfig(switched, { quiet: false, fetchImpl: revoked }),
      { writeReports: true },
    );
    expect(revokedCalls).toBe(3);
    expect(rendering(null)[GATEWAY_API_KEY_ENV]).toBe("gho_baked");
    expect(refusedToken.all).not.toContain("Antigravity env, direct mode");
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("claude-haiku-5.5");
    expect(JSON.parse(rendering(null)[GATEWAY_HEADERS_ENV] ?? "{}")).toMatchObject({
      "Copilot-Integration-Id": COPILOT_CLI_INTEGRATION_ID,
    });
    // Judged on its own line: an earlier test's identity line (it names the proxy landing) can
    // land in this capture through the logger's repeat throttle.
    const line = refusedToken.all.split("\n").find((row) => row.includes("credential refused"));
    expect(line).toContain(
      "antigravity: credential refused (401); run agent auth --provider <copilot|gh-cli|gh-token|gh-env>, then agent profile sync",
    );
    expect(line).not.toContain("--proxy");
    expect(refusedToken.all).not.toContain("Could not refresh");

    // The next pass Copilot answers lands the preference.
    await configureAntigravityConfig(write, { quiet: false, fetchImpl: serving });
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("gpt-4o-mini");
  } finally {
    cleanup();
  }
});

test("a profile's removal takes its rendering alone: the default's for the uninstall strip, a named one's for its delete", async () => {
  isolate();
  try {
    await configureAntigravityConfig({ mode: "proxy", credential: STATIC }, QUIET);
    await configureAntigravityConfig({ mode: "proxy", credential: STATIC, profile: WORK }, QUIET);
    expect(antigravityProfileArtifacts(WORK)).toEqual([antigravityEnvPath(WORK)]);

    removeAntigravityProfile(WORK);
    expect(existsSync(antigravityEnvPath(WORK))).toBe(false);
    expect(existsSync(antigravityEnvPath(null))).toBe(true);

    removeAntigravityProfile(null);
    expect(existsSync(antigravityEnvPath(null))).toBe(false);
  } finally {
    cleanup();
  }
});

/** A test-only managed key: the shipped table is empty, and the seam takes this one instead. */
const PROBE_TABLE = { probeKey: { on: true } };

// The settings file is written from ONE table (empty today). What would drift silently: a write
// landing a file agy refuses to start over, a user's key taken as ours, or a key we set staying
// behind once the table drops it (the retired gateway key is this change's own incident).
test("the settings reconcile: an empty table with no claim never opens the file, a key the table names is merged in and claimed, a foreign key stays byte for byte, and a key we set that the table dropped goes (the file with it when emptied)", async () => {
  isolate();
  try {
    const settingsPath = antigravitySettingsPath();
    const ledger = new OwnershipLedger();

    // Empty table, no file: the wiring pass leaves agy's home alone.
    await configureAntigravityConfig({ mode: "proxy", credential: STATIC }, QUIET);
    expect(existsSync(antigravityHome())).toBe(false);

    // Empty table and no claim: the user's file is not even opened, whatever it holds (absent, a
    // key agy would refuse, not JSON, unreadable); the inspectors get null, not a read.
    const reads = spyOn(fsFacade, "readTextResult");
    try {
      mkdirSync(antigravityHome(), { recursive: true });
      reconcileAntigravitySettings(settingsPath);
      expect(readAntigravitySettings(settingsPath)).toBeNull();
      writeFileSync(settingsPath, '{"modelProvider": "custom",\n "theme": "dark"}');
      const before = statSync(settingsPath).mtimeMs;
      reconcileAntigravitySettings(settingsPath);
      expect(readAntigravitySettings(settingsPath)).toBeNull();
      expect(readFileSync(settingsPath, "utf8")).toBe(
        '{"modelProvider": "custom",\n "theme": "dark"}',
      );
      expect(statSync(settingsPath).mtimeMs).toBe(before);
      writeFileSync(settingsPath, "{broken");
      reconcileAntigravitySettings(settingsPath);
      if (process.platform !== "win32") {
        chmodSync(settingsPath, 0o000);
        reconcileAntigravitySettings(settingsPath);
        expect(readAntigravitySettings(settingsPath)).toBeNull();
        chmodSync(settingsPath, 0o644);
      }
      expect(reads).toHaveBeenCalledTimes(0);
    } finally {
      reads.mockRestore();
    }
    writeFileSync(settingsPath, '{"modelProvider": "custom",\n "theme": "dark"}');

    // A managed key: merged beside the user's keys and claimed after the write, the file claimed
    // with it; a second pass writes nothing (unchanged content, no new claim).
    const stamped = await captureChannels(
      () => reconcileAntigravitySettings(settingsPath, PROBE_TABLE),
      { writeReports: true },
    );
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      modelProvider: "custom",
      theme: "dark",
      probeKey: { on: true },
    });
    expect(ledger.owns(antigravitySettingsClaim("probeKey"), settingsPath)).toBe(true);
    expect(ledger.owns(ANTIGRAVITY_SETTINGS_CLAIM, settingsPath)).toBe(true);
    expect(stamped.stderr).toContain("set probeKey");
    const written = statSync(settingsPath).mtimeMs;
    reconcileAntigravitySettings(settingsPath, PROBE_TABLE);
    expect(statSync(settingsPath).mtimeMs).toBe(written);

    // The table drops the key (the shipped empty table): the file claim is what lets the pass
    // open the file, once; the key we set goes, the user's stay, both claims are released, and
    // the removal is named.
    const takeback = spyOn(fsFacade, "readTextResult");
    let dropped: Awaited<ReturnType<typeof captureChannels>>;
    try {
      dropped = await captureChannels(() => reconcileAntigravitySettings(settingsPath), {
        writeReports: true,
      });
      expect(takeback).toHaveBeenCalledTimes(1);
    } finally {
      takeback.mockRestore();
    }
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      modelProvider: "custom",
      theme: "dark",
    });
    expect(ledger.owns(antigravitySettingsClaim("probeKey"), settingsPath)).toBe(false);
    expect(ledger.owns(ANTIGRAVITY_SETTINGS_CLAIM, settingsPath)).toBe(false);
    expect(dropped.all).toContain("removed probeKey from");

    // The user took our key out themselves, or the file itself: the file claim goes with the
    // take-back pass that finds nothing of ours, so the file is not opened again after it.
    reconcileAntigravitySettings(settingsPath, PROBE_TABLE);
    writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));
    reconcileAntigravitySettings(settingsPath);
    expect(ledger.owns(ANTIGRAVITY_SETTINGS_CLAIM, settingsPath)).toBe(false);
    expect(readAntigravitySettings(settingsPath)).toBeNull();
    reconcileAntigravitySettings(settingsPath, PROBE_TABLE);
    rmSync(settingsPath);
    reconcileAntigravitySettings(settingsPath);
    expect(ledger.owns(ANTIGRAVITY_SETTINGS_CLAIM, settingsPath)).toBe(false);
    // A claimed file that stopped being JSON keeps the claim for the next pass, and says so.
    reconcileAntigravitySettings(settingsPath, PROBE_TABLE);
    writeFileSync(settingsPath, "{broken");
    const kept = await captureChannels(() => reconcileAntigravitySettings(settingsPath));
    expect(kept.all).toContain("stays until the file is repaired");
    expect(ledger.owns(ANTIGRAVITY_SETTINGS_CLAIM, settingsPath)).toBe(true);
    writeFileSync(settingsPath, '{"modelProvider": "custom",\n "theme": "dark"}');
    reconcileAntigravitySettings(settingsPath);
    expect(ledger.owns(ANTIGRAVITY_SETTINGS_CLAIM, settingsPath)).toBe(false);

    // A file holding only the key we set goes with the key; the uninstall strip is the same pass.
    writeFileSync(settingsPath, "{}");
    reconcileAntigravitySettings(settingsPath, PROBE_TABLE);
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ probeKey: { on: true } });
    removeAntigravityDefaultWiring(settingsPath);
    expect(existsSync(settingsPath)).toBe(false);
    expect(ledger.owns(antigravitySettingsClaim("probeKey"), settingsPath)).toBe(false);

    // A file already holding our value is the user's: neither written nor claimed, so the strip
    // leaves it.
    writeFileSync(settingsPath, JSON.stringify({ probeKey: { on: true } }));
    reconcileAntigravitySettings(settingsPath, PROBE_TABLE);
    expect(ledger.owns(antigravitySettingsClaim("probeKey"), settingsPath)).toBe(false);
    removeAntigravityDefaultWiring(settingsPath);
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ probeKey: { on: true } });

    // A managed key over a file that is not JSON refuses the write; an empty table leaves it be.
    writeFileSync(settingsPath, "{broken");
    expect(() => reconcileAntigravitySettings(settingsPath, PROBE_TABLE)).toThrow(
      "is not valid JSON",
    );
    reconcileAntigravitySettings(settingsPath);
    expect(readFileSync(settingsPath, "utf8")).toBe("{broken");
  } finally {
    cleanup();
  }
});

// What would drift silently: the Direct default's web-search server missing from agy's own MCP
// config, or landing on a proxy default, under a named profile, or with the key off, or the file
// left behind as a lone `{}` once ours went.
test("a Direct default write registers the MCP server in mcp_config.json while antigravity.wire-mcp is on; a proxy write, the key off, and a named write leave none of ours, the file gone with it", async () => {
  isolate();
  try {
    const direct = directWiring(null, DEFAULT_COPILOT_API_BASE);
    const write = { mode: "direct", direct, credential: STATIC } as const;
    new CopilotEnvConfig().set({ "antigravity.models": "claude-haiku-5.5" });
    const servers = (): unknown =>
      existsSync(antigravityMcpConfigPath())
        ? (JSON.parse(readFileSync(antigravityMcpConfigPath(), "utf8")) as Record<string, unknown>)
            .mcpServers
        : "no file";
    const ours = managedMcpEntry(resolveExecutablePath("gh"), null);

    await configureAntigravityConfig(write, QUIET);
    expect(servers()).toEqual({ "copilot-env": ours });

    await configureAntigravityConfig({ mode: "proxy", credential: STATIC }, QUIET);
    expect(servers()).toBe("no file");

    await configureAntigravityConfig(write, QUIET);
    expect(servers()).toEqual({ "copilot-env": ours });

    new CopilotEnvConfig().set({ "antigravity.wire-mcp": false });
    await configureAntigravityConfig(write, QUIET);
    expect(servers()).toBe("no file");

    new CopilotEnvConfig().set({ "antigravity.wire-mcp": true });
    await configureAntigravityConfig({ ...write, profile: WORK }, QUIET);
    expect(servers()).toBe("no file");
  } finally {
    cleanup();
  }
});

// What would drift silently: the uninstall announcing a clean Antigravity sweep while our server,
// in a file it could not rewrite, still points agy at a launcher that is gone.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "the uninstall strip reports an MCP registration it could not take out of a read-only mcp_config.json, and takes it once the file can be written",
  () => {
    isolate();
    try {
      const path = antigravityMcpConfigPath();
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(
        path,
        JSON.stringify({
          mcpServers: {
            other: { command: "x", args: [] },
            "copilot-env": managedMcpEntry(resolveExecutablePath("gh"), null),
          },
        }),
      );
      chmodSync(path, 0o444);
      try {
        expect(removeAntigravityDefaultWiring().mcpRegistrationRemains).toBe(true);
      } finally {
        chmodSync(path, 0o644);
      }
      expect(removeAntigravityDefaultWiring().mcpRegistrationRemains).toBe(false);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        mcpServers: { other: { command: "x", args: [] } },
      });
    } finally {
      cleanup();
    }
  },
);

// What would drift silently: the uninstall telling a user to remove an entry from a file it could
// not read, when nothing of ours is known to be there; or, the other way, a file that refused the
// rewrite with our entry in it reported as merely unchecked.
test("the uninstall plan warns about a mcp_config.json it could not parse as a file to check, and about one it could not rewrite as a leftover, each left byte for byte", async () => {
  isolate();
  try {
    const path = antigravityMcpConfigPath();
    mkdirSync(dirname(path), { recursive: true });
    const commented = '{\n  // mine\n  "mcpServers": { "other": { "command": "x" } }\n}\n';
    writeFileSync(path, commented);
    const unchecked = await captureChannels(() => {
      antigravityHarness().uninstall([]).apply()();
    });
    expect(unchecked.all).toContain(
      "agy's MCP config could not be checked for the copilot-env MCP server.",
    );
    expect(unchecked.all).toContain(`if it holds a copilot-env entry, remove it from ${path}`);
    expect(unchecked.all).not.toContain("could not be removed from agy's MCP config");
    expect(readFileSync(path, "utf8")).toBe(commented);

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const sealed = `${JSON.stringify({
        mcpServers: {
          other: { command: "x", args: [] },
          "copilot-env": managedMcpEntry(resolveExecutablePath("gh"), null),
        },
      })}\n`;
      writeFileSync(path, sealed);
      chmodSync(path, 0o444);
      try {
        const leftover = await captureChannels(() => {
          antigravityHarness().uninstall([]).apply()();
        });
        expect(leftover.all).toContain(
          "the copilot-env MCP server could not be removed from agy's MCP config.",
        );
        expect(leftover.all).toContain(`remove the copilot-env entry from ${path}`);
        expect(leftover.all).not.toContain("could not be checked");
        expect(readFileSync(path, "utf8")).toBe(sealed);
      } finally {
        chmodSync(path, 0o644);
      }
    }
  } finally {
    cleanup();
  }
});
