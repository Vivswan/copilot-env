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
import { DEFAULT_COPILOT_API_BASE } from "../../../src/copilot/integration_identity.ts";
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
import {
  antigravityEnvPath,
  antigravityHome,
  antigravitySettingsPath,
} from "../../../src/harness/antigravity/paths.ts";
import { directWiring } from "../../../src/harness/wiring/direct.ts";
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
}

function cleanup(): void {
  restoreEnv();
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

test("a Direct write renders the slot's host under the `#` form with the identity's headers, into the named profile's rendering alone", async () => {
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

test("the picker: the `antigravity.models` key outright; else the catalog under agy's identity, the previous list standing in (said) when the fetch fails, and reused on the quiet hot path", async () => {
  isolate();
  try {
    const direct = directWiring(null, DEFAULT_COPILOT_API_BASE);
    const write = { mode: "direct", direct, credential: STATIC } as const;
    new CopilotEnvConfig().set({ "antigravity.models": "gpt-6-luna, claude-haiku-5.5" });
    await configureAntigravityConfig(write, QUIET);
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("gpt-6-luna,claude-haiku-5.5");

    // Live lookups on: the catalog is fetched under agy's own User-Agent family.
    new CopilotEnvConfig().del("antigravity.models");
    delete process.env[CI_NO_LIVE_LOOKUPS_ENV];
    const agents: string[] = [];
    const served = (_url: string, init?: RequestInit): Promise<Response> => {
      agents.push(new Headers(init?.headers).get("user-agent") ?? "");
      return Promise.resolve(Response.json(CATALOG));
    };
    await configureAntigravityConfig(write, { quiet: false, fetchImpl: served });
    expect(agents).toEqual(["antigravity/cli"]);
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("claude-haiku-5.5");

    // A catalog answer with no chat-completions id is no picker: the stored list stands, said.
    const bare = (): Promise<Response> => Promise.resolve(Response.json({ data: [] }));
    const emptied = await captureChannels(() =>
      configureAntigravityConfig(write, { quiet: false, fetchImpl: bare }),
    );
    expect(emptied.all).toContain(
      "lists 0 chat-completions models under antigravity/cli with no integration id (0 listed)",
    );
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("claude-haiku-5.5");

    // A failed fetch keeps the stored list and says so on stderr.
    const failing = (): Promise<Response> => Promise.resolve(new Response("", { status: 503 }));
    const { all } = await captureChannels(() =>
      configureAntigravityConfig(write, { quiet: false, fetchImpl: failing }),
    );
    expect(all).toContain("Could not refresh agy's picker from Copilot's catalog");
    expect(all).toContain("agent profile sync --antigravity");
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("claude-haiku-5.5");

    // The quiet hot path never fetches while a list is stored.
    let fetches = 0;
    const counting = (): Promise<Response> => {
      fetches++;
      return Promise.resolve(Response.json(CATALOG));
    };
    await configureAntigravityConfig(write, { quiet: true, fetchImpl: counting });
    expect(fetches).toBe(0);

    // With nothing stored and nothing fetched, the picker is rendered empty and said so by the one
    // classifier (pickerReadiness): the other agents' wiring never waits on Copilot (the lifecycle
    // smoke wires against an unreachable host).
    removeAntigravityProfile(null);
    const blank = await captureChannels(() =>
      configureAntigravityConfig(write, { quiet: false, fetchImpl: failing }),
    );
    expect(blank.all).toContain("Could not refresh agy's picker from Copilot's catalog");
    expect(blank.all).toContain("the Antigravity picker is empty");
    expect(blank.all).toContain("agent profile sync --antigravity");
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("");
    // A start reuses even the empty picker: the quiet path is never a refresh.
    fetches = 0;
    await configureAntigravityConfig(write, { quiet: true, fetchImpl: counting });
    expect(fetches).toBe(0);
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("");
    // `agent sync`'s named sweep is quiet (no Desktop discovery) yet a refresh: it fetches.
    await configureAntigravityConfig(write, { quiet: true, refresh: true, fetchImpl: counting });
    expect(fetches).toBe(1);
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("claude-haiku-5.5");
  } finally {
    cleanup();
  }
});

// The live-lookup seam (CI, the suite) fetches nothing; a refresh with nothing stored renders an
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
    expect(fetches).toBe(0);
    expect(seamed.all).toContain("the Antigravity picker is empty");
    expect(seamed.all).toContain("agent profile sync --antigravity");
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("");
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
