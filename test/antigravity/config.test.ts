// What would drift silently: agy's gateway contract as observed on 2026-12-04 with agy 1.5.24
// (the `modelProvider = "gateway"` key, the six AGY_LLM_GATEWAY_* variables, the OpenAI wire), the
// three-way read of a file agy also writes, and the env rule that mirrors Claude's base URL export.
import { afterEach } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  antigravityGatewayEnv,
  antigravityLaunchEnv,
  configureAntigravityConfig,
  GATEWAY_API_KEY_ENV,
  GATEWAY_MODELS_ENV,
  GATEWAY_TIER_FLASH_ENV,
  GATEWAY_TIER_FLASH_LITE_ENV,
  GATEWAY_URL_ENV,
  GATEWAY_WIRE_PROTOCOL_ENV,
  inspectAntigravityWiring,
  managedAntigravityEnv,
  removeAntigravityWiring,
} from "../../src/antigravity/config.ts";
import {
  antigravityModelList,
  antigravityModelsPath,
  chatCompletionModels,
} from "../../src/antigravity/models.ts";
import { CopilotApiConfig } from "../../src/copilot_api/config.ts";
import { CopilotEnvConfig } from "../../src/copilot_api/env_config.ts";
import { CopilotEnvState } from "../../src/copilot_api/env_state.ts";
import { OwnershipLedger } from "../../src/copilot_api/ownership.ts";
import { readTextResult } from "../../src/utils/fs_facade.ts";
import { envSnapshot } from "../helpers/env.ts";
import { writeRunState } from "../helpers/fixtures.ts";
import { expect, removeDir, tempDir, test } from "../helpers/testing.ts";

const restoreEnv = envSnapshot();
let dir = "";

afterEach(() => {
  restoreEnv();
  dir = removeDir(dir);
});

/** A scratch HOME and copilot-env home, the shell carrying none of the gateway variables. */
function isolate(): { settings: string } {
  dir = removeDir(dir);
  dir = tempDir("copilot-env-antigravity-");
  process.env.HOME = dir;
  process.env.COPILOT_API_HOME = join(dir, "gw");
  delete process.env[GATEWAY_URL_ENV];
  return { settings: join(dir, ".gemini", "antigravity-cli", "settings.json") };
}

function writeSettings(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

test("inspectAntigravityWiring is three-way: gateway mode is proxy, an absent or empty key is none, any other provider or an unreadable file is other", () => {
  const { settings } = isolate();
  const inspect = () => inspectAntigravityWiring(readTextResult(settings));
  expect(inspect()).toEqual({
    providerMode: "none",
    wired: false,
    settingsExists: false,
    otherReason: null,
  });
  writeSettings(settings, "");
  expect(inspect().settingsExists).toBe(true);
  writeSettings(settings, '{"modelProvider": "gateway", "model": "Gemini 4 Carbon"}\n');
  expect(inspect()).toEqual({
    providerMode: "proxy",
    wired: true,
    settingsExists: true,
    otherReason: null,
  });
  // agy's own API-key mode is the user's: never reclaimed by a read, only by an explicit write.
  writeSettings(settings, '{"modelProvider": "gemini"}\n');
  expect(inspect()).toMatchObject({
    providerMode: "other",
    otherReason: "custom",
    provider: "gemini",
  });
  writeSettings(settings, "{");
  expect(inspect()).toMatchObject({ providerMode: "other", otherReason: "malformed" });
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    chmodSync(settings, 0o000);
    expect(inspect()).toMatchObject({ providerMode: "other", otherReason: "read-error" });
    chmodSync(settings, 0o644);
  }
});

test("configureAntigravityConfig sets the one key, keeps agy's own keys, mints the daemon key once, rewrites nothing when already wired, and refuses a malformed file or a dangling link", () => {
  const { settings } = isolate();
  writeRunState({ port: 4242 });
  writeSettings(settings, '{"model": "Gemini 4 Carbon", "modelProvider": "gemini"}\n');
  configureAntigravityConfig(settings, null);
  expect(readJson(settings)).toEqual({ model: "Gemini 4 Carbon", modelProvider: "gateway" });
  // The write is claimed, so the uninstall can tell our key from agy's own gateway mode.
  expect(new OwnershipLedger().owns("antigravityGateway", settings)).toBe(true);
  const key = CopilotApiConfig.forProfile(null).apiKey();
  expect(key).toMatch(/^[0-9a-f]{64}$/);

  const before = readFileSync(settings, "utf8");
  configureAntigravityConfig(settings, null);
  expect([readFileSync(settings, "utf8"), CopilotApiConfig.forProfile(null).apiKey()]).toEqual([
    before,
    key,
  ]);

  writeSettings(settings, "{ not json");
  expect(() => configureAntigravityConfig(settings, null)).toThrow("refusing to overwrite");

  if (process.platform !== "win32") {
    // A link to nothing reads ENOENT like an absent file, but writing would create its target.
    const dangling = join(dir, "dangling.json");
    symlinkSync(join(dir, "missing.json"), dangling);
    expect(() => configureAntigravityConfig(dangling, null)).toThrow("ENOENT");
    expect(existsSync(join(dir, "missing.json"))).toBe(false);
  }
});

test("removeAntigravityWiring strips only a key copilot-env set: a claimed file loses the key (or goes when empty) and the claim, a gateway file the user wrote stays", () => {
  const { settings } = isolate();
  writeRunState({ port: 4242 });
  const ledger = new OwnershipLedger();
  // The user's own gateway mode: `gateway` is agy's value too, so the wiring adopts nothing and the
  // uninstall leaves the file as it found it.
  writeSettings(settings, '{"modelProvider": "gateway", "model": "corp-chat"}\n');
  configureAntigravityConfig(settings, null);
  expect(ledger.owns("antigravityGateway", settings)).toBe(false);
  removeAntigravityWiring(settings);
  expect(readJson(settings)).toEqual({ modelProvider: "gateway", model: "corp-chat" });

  // Ours: set by a wiring, so stripped, the file kept for the keys that remain.
  writeSettings(settings, '{"model": "Gemini 4 Carbon"}\n');
  configureAntigravityConfig(settings, null);
  removeAntigravityWiring(settings);
  expect(readJson(settings)).toEqual({ model: "Gemini 4 Carbon" });
  expect(ledger.owns("antigravityGateway", settings)).toBe(false);

  // Ours, and nothing else in the file: the file goes with the key.
  writeSettings(settings, "{}\n");
  configureAntigravityConfig(settings, null);
  removeAntigravityWiring(settings);
  expect(existsSync(settings)).toBe(false);

  // Ours once, then the user switched agy to another provider: nothing to strip, and the claim
  // is released so the file is theirs again.
  writeSettings(settings, "{}\n");
  configureAntigravityConfig(settings, null);
  writeSettings(settings, '{"modelProvider": "gemini"}\n');
  removeAntigravityWiring(settings);
  expect(readJson(settings)).toEqual({ modelProvider: "gemini" });
  expect(ledger.owns("antigravityGateway", settings)).toBe(false);

  // Ours, then made malformed (and, where permissions apply, unreadable): the strip throws before
  // the claim goes, so a retry still owns it.
  writeSettings(settings, "{}\n");
  configureAntigravityConfig(settings, null);
  writeSettings(settings, "{ not json");
  expect(() => removeAntigravityWiring(settings)).toThrow("refusing to overwrite");
  expect(ledger.owns("antigravityGateway", settings)).toBe(true);
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    writeSettings(settings, "{}\n");
    chmodSync(settings, 0o000);
    expect(() => removeAntigravityWiring(settings)).toThrow();
    expect(ledger.owns("antigravityGateway", settings)).toBe(true);
    chmodSync(settings, 0o644);
  }
});

test("the gateway env is the six variables once the slot has a mode and a minted key; before that the shell's loopback URL is cleared and anything else left alone", () => {
  isolate();
  writeRunState({ port: 4242 });
  // Nothing wired, nothing in the shell: no directive at all.
  const nothing = managedAntigravityEnv(null);
  expect(Object.values(nothing).every((v) => v === null)).toBe(true);
  expect(antigravityGatewayEnv(null)).toBeNull();
  expect(() => antigravityLaunchEnv(null)).toThrow("agent profile sync --antigravity");

  // Nothing wired, a stale loopback export from an earlier wiring: every variable is cleared.
  process.env[GATEWAY_URL_ENV] = "http://127.0.0.1:4141";
  expect(Object.values(managedAntigravityEnv(null)).every((v) => v !== null && "unset" in v)).toBe(
    true,
  );
  // A URL that is not ours is the user's.
  process.env[GATEWAY_URL_ENV] = "https://gateway.example.com";
  expect(Object.values(managedAntigravityEnv(null)).every((v) => v === null)).toBe(true);

  // Wired: a recorded mode (direct included, agy rides the proxy under either) and the minted key.
  new CopilotEnvState().recordDefaultMode("direct");
  const key = CopilotApiConfig.forProfile(null).ensureApiKey();
  expect(managedAntigravityEnv(null)).toEqual({
    [GATEWAY_URL_ENV]: { value: "http://127.0.0.1:4242" },
    [GATEWAY_API_KEY_ENV]: { value: key },
    [GATEWAY_WIRE_PROTOCOL_ENV]: { value: "openai" },
    [GATEWAY_MODELS_ENV]: { value: "gpt-5-mini" },
    [GATEWAY_TIER_FLASH_ENV]: { value: "gpt-5-mini" },
    [GATEWAY_TIER_FLASH_LITE_ENV]: { value: "gpt-5-mini" },
  });
  expect(antigravityLaunchEnv(null)[GATEWAY_API_KEY_ENV]).toBe(key);
});

test("the model list is the stored catalog list, or the antigravity.models override split and trimmed, and the stored list keeps only chat-completions ids", () => {
  isolate();
  // A hand-written catalog: one id on every wire, one on /responses alone, one not picker-enabled.
  const catalog = {
    data: [
      {
        id: "claude-haiku-5-5",
        model_picker_enabled: true,
        capabilities: { type: "chat" },
        supported_endpoints: ["/chat/completions", "/v1/messages"],
      },
      {
        id: "gpt-5.6-luna",
        model_picker_enabled: true,
        capabilities: { type: "chat" },
        supported_endpoints: ["/responses", "ws:/responses"],
      },
      {
        id: "gpt-4o",
        model_picker_enabled: false,
        capabilities: { type: "chat" },
        supported_endpoints: ["/chat/completions"],
      },
      {
        id: "gpt-5.2",
        model_picker_enabled: true,
        capabilities: { type: "chat" },
        supported_endpoints: ["/chat/completions", "/responses"],
      },
    ],
  };
  expect(chatCompletionModels(catalog)).toEqual(["claude-haiku-5-5", "gpt-5.2"]);

  expect(antigravityModelList(null)).toBeNull();
  const stored = antigravityModelsPath(null);
  mkdirSync(dirname(stored), { recursive: true });
  writeFileSync(stored, JSON.stringify({ models: ["claude-haiku-5-5", "gpt-5.2"] }));
  expect(antigravityModelList(null)).toEqual(["claude-haiku-5-5", "gpt-5.2"]);

  new CopilotEnvConfig().set({ "antigravity.models": " gemini-4-carbon, gpt-5.2 ,, " });
  expect(antigravityModelList(null)).toEqual(["gemini-4-carbon", "gpt-5.2"]);
});
