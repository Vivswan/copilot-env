// The writer is the one place agy's wiring is rendered: the shared settings key merged in and
// claimed only when we set it, the rendering stored with the credential value and the picker, the
// proxy port reserved before the rendering lands. Each fact here is one a reader (env, launch,
// health) relies on and the source does not state twice.
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { DEFAULT_COPILOT_API_BASE } from "../../../src/copilot/integration_identity.ts";
import {
  ANTIGRAVITY_GATEWAY_CLAIM,
  antigravityProfileArtifacts,
  configureAntigravityConfig,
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
import { errMessage } from "../../../src/lib/errors/error.ts";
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

function settings(): Record<string, unknown> {
  return JSON.parse(readFileSync(antigravitySettingsPath(), "utf8")) as Record<string, unknown>;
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
}

function cleanup(): void {
  restoreEnv();
  dir = removeDir(dir);
}

test("a proxy write merges the gateway key into agy's settings (the user's keys kept), claims it, and renders the daemon's key on the resolved port; the rendering is owner-only", async () => {
  isolate();
  try {
    mkdirSync(antigravityHome(), { recursive: true });
    writeFileSync(antigravitySettingsPath(), JSON.stringify({ theme: "dark" }));
    await configureAntigravityConfig(
      antigravitySettingsPath(),
      { mode: "proxy", credential: STATIC },
      QUIET,
    );
    expect(settings()).toEqual({ theme: "dark", modelProvider: "gateway" });
    expect(new OwnershipLedger().owns(ANTIGRAVITY_GATEWAY_CLAIM, antigravitySettingsPath())).toBe(
      true,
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
  } finally {
    cleanup();
  }
});

test("a Direct write renders the slot's host under the `#` form with the identity's headers, into the named profile's rendering alone", async () => {
  isolate();
  try {
    await configureAntigravityConfig(
      antigravitySettingsPath(),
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

test("a settings file already in gateway mode is the user's: nothing is written and no claim is made; a malformed one refuses the write", async () => {
  isolate();
  try {
    mkdirSync(antigravityHome(), { recursive: true });
    writeFileSync(antigravitySettingsPath(), '{"modelProvider": "gateway"}');
    const before = statSync(antigravitySettingsPath()).mtimeMs;
    await configureAntigravityConfig(
      antigravitySettingsPath(),
      { mode: "proxy", credential: STATIC },
      QUIET,
    );
    expect(readFileSync(antigravitySettingsPath(), "utf8")).toBe('{"modelProvider": "gateway"}');
    expect(statSync(antigravitySettingsPath()).mtimeMs).toBe(before);
    expect(new OwnershipLedger().owns(ANTIGRAVITY_GATEWAY_CLAIM, antigravitySettingsPath())).toBe(
      false,
    );

    writeFileSync(antigravitySettingsPath(), "{broken");
    let message = "";
    try {
      await configureAntigravityConfig(
        antigravitySettingsPath(),
        { mode: "proxy", credential: STATIC },
        QUIET,
      );
    } catch (e) {
      message = errMessage(e);
    }
    expect(message).toContain("is not valid JSON.");
    expect(message).toContain("overwrite refused");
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
    await configureAntigravityConfig(antigravitySettingsPath(), write, QUIET);
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("gpt-6-luna,claude-haiku-5.5");

    // Live lookups on: the catalog is fetched under agy's own User-Agent family.
    new CopilotEnvConfig().del("antigravity.models");
    delete process.env[CI_NO_LIVE_LOOKUPS_ENV];
    const agents: string[] = [];
    const served = (_url: string, init?: RequestInit): Promise<Response> => {
      agents.push(new Headers(init?.headers).get("user-agent") ?? "");
      return Promise.resolve(Response.json(CATALOG));
    };
    await configureAntigravityConfig(antigravitySettingsPath(), write, {
      quiet: false,
      fetchImpl: served,
    });
    expect(agents).toEqual(["antigravity/cli"]);
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("claude-haiku-5.5");

    // A catalog answer with no chat-completions id is no picker: the stored list stands, said.
    const bare = (): Promise<Response> => Promise.resolve(Response.json({ data: [] }));
    const emptied = await captureChannels(() =>
      configureAntigravityConfig(antigravitySettingsPath(), write, {
        quiet: false,
        fetchImpl: bare,
      }),
    );
    expect(emptied.all).toContain("lists no chat-completions model");
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("claude-haiku-5.5");

    // A failed fetch keeps the stored list and says so on stderr.
    const failing = (): Promise<Response> => Promise.resolve(new Response("", { status: 503 }));
    const { all } = await captureChannels(() =>
      configureAntigravityConfig(antigravitySettingsPath(), write, {
        quiet: false,
        fetchImpl: failing,
      }),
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
    await configureAntigravityConfig(antigravitySettingsPath(), write, {
      quiet: true,
      fetchImpl: counting,
    });
    expect(fetches).toBe(0);

    // With nothing stored and nothing fetched, the picker is rendered empty and said so by the one
    // classifier (pickerReadiness): the other agents' wiring never waits on Copilot (the lifecycle
    // smoke wires against an unreachable host).
    removeAntigravityProfile(null);
    const blank = await captureChannels(() =>
      configureAntigravityConfig(antigravitySettingsPath(), write, {
        quiet: false,
        fetchImpl: failing,
      }),
    );
    expect(blank.all).toContain("Could not refresh agy's picker from Copilot's catalog");
    expect(blank.all).toContain("the Antigravity picker is empty");
    expect(blank.all).toContain("agent profile sync --antigravity");
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("");
    // A start reuses even the empty picker: the quiet path is never a refresh.
    fetches = 0;
    await configureAntigravityConfig(antigravitySettingsPath(), write, {
      quiet: true,
      fetchImpl: counting,
    });
    expect(fetches).toBe(0);
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("");
    // `agent sync`'s named sweep is quiet (no Desktop discovery) yet a refresh: it fetches.
    await configureAntigravityConfig(antigravitySettingsPath(), write, {
      quiet: true,
      refresh: true,
      fetchImpl: counting,
    });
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
      configureAntigravityConfig(antigravitySettingsPath(), write, {
        quiet: false,
        fetchImpl: counting,
      }),
    );
    expect(fetches).toBe(0);
    expect(seamed.all).toContain("the Antigravity picker is empty");
    expect(seamed.all).toContain("agent profile sync --antigravity");
    expect(rendering(null)[GATEWAY_MODELS_ENV]).toBe("");
  } finally {
    cleanup();
  }
});

test("the uninstall strip takes the gateway key out of a file WE claimed (the file when nothing else is in it), never one we did not, and the default's rendering with it", async () => {
  isolate();
  try {
    mkdirSync(antigravityHome(), { recursive: true });
    writeFileSync(antigravitySettingsPath(), JSON.stringify({ theme: "dark" }));
    await configureAntigravityConfig(
      antigravitySettingsPath(),
      { mode: "proxy", credential: STATIC },
      QUIET,
    );
    removeAntigravityDefaultWiring(antigravitySettingsPath());
    expect(settings()).toEqual({ theme: "dark" });
    expect(existsSync(antigravityEnvPath(null))).toBe(false);
    expect(new OwnershipLedger().owns(ANTIGRAVITY_GATEWAY_CLAIM, antigravitySettingsPath())).toBe(
      false,
    );

    // Claimed, and emptied by the strip: the file goes.
    writeFileSync(antigravitySettingsPath(), "{}");
    await configureAntigravityConfig(
      antigravitySettingsPath(),
      { mode: "proxy", credential: STATIC },
      QUIET,
    );
    removeAntigravityDefaultWiring(antigravitySettingsPath());
    expect(existsSync(antigravitySettingsPath())).toBe(false);

    // The user's own gateway mode was never claimed and stays.
    writeFileSync(antigravitySettingsPath(), '{"modelProvider": "gateway"}');
    removeAntigravityDefaultWiring(antigravitySettingsPath());
    expect(readFileSync(antigravitySettingsPath(), "utf8")).toBe('{"modelProvider": "gateway"}');

    // A claimed file that can no longer be read stops the strip with the claim intact.
    writeFileSync(antigravitySettingsPath(), "{}");
    await configureAntigravityConfig(
      antigravitySettingsPath(),
      { mode: "proxy", credential: STATIC },
      QUIET,
    );
    writeFileSync(antigravitySettingsPath(), "{broken");
    let message = "";
    try {
      removeAntigravityDefaultWiring(antigravitySettingsPath());
    } catch (e) {
      message = errMessage(e);
    }
    expect(message).toContain("is not valid JSON");
    expect(new OwnershipLedger().owns(ANTIGRAVITY_GATEWAY_CLAIM, antigravitySettingsPath())).toBe(
      true,
    );
    writeFileSync(antigravitySettingsPath(), "{}");
    if (process.platform !== "win32") {
      // An unreadable one the same way (chmod is a no-op on Windows).
      chmodSync(antigravitySettingsPath(), 0o000);
      try {
        removeAntigravityDefaultWiring(antigravitySettingsPath());
        expect("the strip").toBe("refused");
      } catch (e) {
        expect(errMessage(e)).toContain("refusing to overwrite it");
      } finally {
        chmodSync(antigravitySettingsPath(), 0o644);
      }
    }
    // A named profile's removal takes its rendering alone; the shared key stays.
    await configureAntigravityConfig(
      antigravitySettingsPath(),
      { mode: "proxy", credential: STATIC, profile: WORK },
      QUIET,
    );
    expect(antigravityProfileArtifacts(WORK)).toEqual([antigravityEnvPath(WORK)]);
    removeAntigravityProfile(WORK);
    expect(existsSync(antigravityEnvPath(WORK))).toBe(false);
    expect(settings().modelProvider).toBe("gateway");
  } finally {
    cleanup();
  }
});
