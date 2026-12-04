// The Antigravity CLI (`agy`) config writer: the twin of src/claude/config.ts for an agent that can
// only ever reach Copilot through the local proxy. agy's gateway mode speaks the OpenAI wire,
// which the proxy serves, and the Copilot host serves it without the `/v1` prefix agy always
// prepends, so Direct is not a mode agy can take. What a wiring lands:
//
//   ~/.gemini/antigravity-cli/settings.json  modelProvider = "gateway" (the one managed key)
//   the environment                           AGY_LLM_GATEWAY_URL, _API_KEY, _WIRE_PROTOCOL,
//                                             _MODELS, _TIER_FLASH, _TIER_FLASH_LITE
//                                             (as agy 1.5.24 reads them, observed 2026-12-04)
//
// The file is shared by every profile (agy --settings refuses modelProvider), so a profile is its
// environment: `agent profile env` exports the default's, the launcher composes a named one's.
import * as path from "node:path";
import {
  type AgentAdapter,
  type ModelListPolicy,
  type RemoveProfileOptions,
  reservePlannedPort,
} from "../agents/configure.ts";
import { MANAGED_MODE_DETAIL, providerModeExitCode } from "../agents/provider_mode.ts";
import { liveLookupsDisabled } from "../codex/user_agent.ts";
import { CopilotApiConfig } from "../copilot_api/config.ts";
import { CopilotEnvConfig } from "../copilot_api/env_config.ts";
import { CopilotEnvState } from "../copilot_api/env_state.ts";
import type { IdentityAndHost } from "../copilot_api/integration_identity.ts";
import { OwnershipLedger } from "../copilot_api/ownership.ts";
import {
  copilotApiResolvePort,
  parseLoopbackProxyUrl,
  proxyLoopbackOrigin,
} from "../copilot_api/port.ts";
import { type Profile, profileLabel } from "../copilot_api/profile.ts";
import type { TextReadResult } from "../utils/fs_facade.ts";
import * as fs from "../utils/fs_facade.ts";
import { parseJsonRecord } from "../utils/json.ts";
import { loadJsonObject } from "../utils/json_file.ts";
import { createStderrLogger } from "../utils/logger.ts";
import { caught, printKeyValue, ScannableError } from "../utils/message.ts";
import type { ManagedEnvValue } from "../utils/shell_quote.ts";
import { antigravityModelList, readAntigravityModels, refreshAntigravityModels } from "./models.ts";
import { antigravitySettingsPath } from "./paths.ts";

// Narration goes to stderr; stdout is the `--check` report's (printKeyValue).
const logger = createStderrLogger();

/** agy's settings key that selects its backend. */
const MODEL_PROVIDER_KEY = "modelProvider";

/** The MODEL_PROVIDER_KEY value of agy's enterprise gateway mode, the one that takes a base URL. */
const GATEWAY_PROVIDER = "gateway";

/** The base URL, as agy 1.5.24 reads it; agy appends `/v1/chat/completions` whatever it carries. */
export const GATEWAY_URL_ENV = "AGY_LLM_GATEWAY_URL";

/** Sent as `Authorization: Bearer`, which the proxy's key gate reads. */
export const GATEWAY_API_KEY_ENV = "AGY_LLM_GATEWAY_API_KEY";

/** `openai` or `genai`; the proxy serves the former. */
export const GATEWAY_WIRE_PROTOCOL_ENV = "AGY_LLM_GATEWAY_WIRE_PROTOCOL";

/** The whole picker, comma-separated: agy never asks the endpoint for models. */
export const GATEWAY_MODELS_ENV = "AGY_LLM_GATEWAY_MODELS";

/** A tier knob agy's internal calls presumably read: an assumption, none reached the proxy in print mode. */
export const GATEWAY_TIER_FLASH_ENV = "AGY_LLM_GATEWAY_TIER_FLASH";

/** The lighter tier knob, under the same assumption as GATEWAY_TIER_FLASH_ENV. */
export const GATEWAY_TIER_FLASH_LITE_ENV = "AGY_LLM_GATEWAY_TIER_FLASH_LITE";

/** The wire the proxy serves at `/v1/chat/completions`; agy's other value, `genai`, it does not. */
const OPENAI_WIRE = "openai";

/** Every variable the wiring manages, in the order the exports print. */
export const GATEWAY_ENV_NAMES = [
  GATEWAY_URL_ENV,
  GATEWAY_API_KEY_ENV,
  GATEWAY_WIRE_PROTOCOL_ENV,
  GATEWAY_MODELS_ENV,
  GATEWAY_TIER_FLASH_ENV,
  GATEWAY_TIER_FLASH_LITE_ENV,
] as const;

export type GatewayEnvName = (typeof GATEWAY_ENV_NAMES)[number];

/** The variables a wired profile's agy gets; the two tiers are present only with a small model. */
export type GatewayEnv = Partial<Record<GatewayEnvName, string>> &
  Record<
    | typeof GATEWAY_URL_ENV
    | typeof GATEWAY_API_KEY_ENV
    | typeof GATEWAY_WIRE_PROTOCOL_ENV
    | typeof GATEWAY_MODELS_ENV,
    string
  >;

/** The re-render that mints the key and refreshes the model list, spelled for the profile. */
export function antigravitySyncCommand(profile: Profile): string {
  return profile === null
    ? "agent profile sync --antigravity"
    : `agent profile ${profile} sync --antigravity`;
}

/** agy's own `--dangerously-skip-permissions`, the `agx` launcher's addition. */
export const ANTIGRAVITY_RELAXED_FLAG = "--dangerously-skip-permissions";

/**
 * The file half of the wiring, three-way like Claude's: `proxy` when modelProvider is the gateway,
 * `none` when it is absent or empty, `other` for any other provider (`custom`, agy's own API-key
 * mode included) or a file that cannot be read (`read-error`) or parsed (`malformed`). The
 * environment half is judged separately (antigravityGatewayEnv), since the file carries no port.
 */
export type AntigravityWiringStatus =
  | { providerMode: "proxy"; wired: true; settingsExists: true; otherReason: null }
  | { providerMode: "none"; wired: false; settingsExists: boolean; otherReason: null }
  | {
      providerMode: "other";
      wired: false;
      settingsExists: true;
      otherReason: "custom" | "malformed" | "read-error";
      provider: string | null;
    };

export function inspectAntigravityWiring(settings: TextReadResult): AntigravityWiringStatus {
  if (settings.kind === "unreadable") {
    return {
      providerMode: "other",
      wired: false,
      settingsExists: true,
      otherReason: "read-error",
      provider: null,
    };
  }
  if (settings.kind === "absent" || settings.text.trim() === "") {
    return {
      providerMode: "none",
      wired: false,
      settingsExists: settings.kind !== "absent",
      otherReason: null,
    };
  }
  const doc = parseJsonRecord(settings.text);
  if (doc === null) {
    return {
      providerMode: "other",
      wired: false,
      settingsExists: true,
      otherReason: "malformed",
      provider: null,
    };
  }
  const provider = doc[MODEL_PROVIDER_KEY];
  if (provider === GATEWAY_PROVIDER) {
    return { providerMode: "proxy", wired: true, settingsExists: true, otherReason: null };
  }
  if (provider === undefined || provider === "") {
    return { providerMode: "none", wired: false, settingsExists: true, otherReason: null };
  }
  return {
    providerMode: "other",
    wired: false,
    settingsExists: true,
    otherReason: "custom",
    provider: typeof provider === "string" ? provider : null,
  };
}

/** In place, as agy itself rewrites the file: a symlinked settings.json stays a link. */
function saveSettings(settingsPath: string, doc: Record<string, unknown>, detail?: string): void {
  fs.mkdir(path.dirname(settingsPath));
  fs.writeText(settingsPath, `${JSON.stringify(doc, null, 2)}\n`, { atomic: false, detail });
}

/**
 * The settings write: the one managed key set, every other key kept, and the profile's daemon key
 * minted here when absent so the environment the same wiring renders has a value to carry. The
 * port is peeked for the narration and reserved before the write (reservePlannedPort). `gateway`
 * is agy's own value too, so a file already carrying it is the user's: nothing is written and no
 * claim is made; the claim is recorded after the write that set it (OwnershipLedger's doctrine).
 */
export function configureAntigravityConfig(settingsPath: string, profile: Profile): void {
  const doc = loadJsonObject(settingsPath);
  const plannedPort = copilotApiResolvePort(profile);
  CopilotApiConfig.forProfile(profile).ensureApiKey();
  reservePlannedPort(profile, plannedPort);
  if (doc[MODEL_PROVIDER_KEY] === GATEWAY_PROVIDER) return;
  doc[MODEL_PROVIDER_KEY] = GATEWAY_PROVIDER;
  saveSettings(settingsPath, doc, `Antigravity config, gateway mode via port ${plannedPort}`);
  new OwnershipLedger().record("antigravityGateway", settingsPath);
}

/** The strip `agent uninstall` runs: the key out of a file WE set it in, the file gone when nothing
 *  else is in it, and the claim released after. A file we never claimed (the user's own gateway
 *  mode, another provider) is left alone. A claimed file that is malformed or unreadable throws
 *  before the claim is released, so the uninstall stops with the state a retry needs. */
export function removeAntigravityWiring(settingsPath: string = antigravitySettingsPath()): void {
  const ledger = new OwnershipLedger();
  if (!ledger.owns("antigravityGateway", settingsPath)) return;
  const doc = loadJsonObject(settingsPath);
  if (doc[MODEL_PROVIDER_KEY] === GATEWAY_PROVIDER) {
    delete doc[MODEL_PROVIDER_KEY];
    if (Object.keys(doc).length > 0) {
      saveSettings(settingsPath, doc);
    } else {
      fs.assertNotDirectory(settingsPath);
      fs.rm(settingsPath, { force: true });
    }
  }
  ledger.release("antigravityGateway", settingsPath);
}

/** The values a WIRED profile's agy needs, or null: wired means the slot records a mode and the
 *  profile's daemon holds a key, judged here once for the shell export, the launcher, and health.
 *  With no stored or configured list the picker holds the small model alone, and with no small
 *  model resolved the tier variables are left out. */
export function antigravityGatewayEnv(profile: Profile): GatewayEnv | null {
  if (new CopilotEnvState().readProfileSlot(profile).mode === null) return null;
  const key = CopilotApiConfig.forProfile(profile).apiKey();
  if (key === null) return null;
  const small = new CopilotEnvConfig().resolve("proxy.small-model", { profile }).value;
  const models = antigravityModelList(profile) ?? (small === undefined ? [] : [small]);
  const tiers =
    small === undefined
      ? {}
      : { [GATEWAY_TIER_FLASH_ENV]: small, [GATEWAY_TIER_FLASH_LITE_ENV]: small };
  return {
    [GATEWAY_URL_ENV]: proxyLoopbackOrigin(copilotApiResolvePort(profile)),
    [GATEWAY_API_KEY_ENV]: key,
    [GATEWAY_WIRE_PROTOCOL_ENV]: OPENAI_WIRE,
    [GATEWAY_MODELS_ENV]: models.join(","),
    ...tiers,
  };
}

/**
 * The `agent profile env` directives: the values while the profile is wired (antigravityGatewayEnv),
 * else a clear of every variable when the shell's URL is a loopback one (ours, whatever its port),
 * else nothing. Mirrors managedClaudeBaseUrl: the file is an output, the slot is the truth.
 */
export function managedAntigravityEnv(profile: Profile): Record<GatewayEnvName, ManagedEnvValue> {
  const env = antigravityGatewayEnv(profile);
  if (env !== null) {
    return Object.fromEntries(
      GATEWAY_ENV_NAMES.map((name) => {
        const value = env[name];
        return [name, value === undefined ? { unset: true } : { value }];
      }),
    ) as Record<GatewayEnvName, ManagedEnvValue>;
  }
  const current = process.env[GATEWAY_URL_ENV];
  const ours = Boolean(current && parseLoopbackProxyUrl(current) !== null);
  return Object.fromEntries(
    GATEWAY_ENV_NAMES.map((name) => [name, ours ? { unset: true } : null]),
  ) as Record<GatewayEnvName, ManagedEnvValue>;
}

/** The launcher's child environment: the six values, or the refusal naming the wiring to run. */
export function antigravityLaunchEnv(profile: Profile): GatewayEnv {
  const env = antigravityGatewayEnv(profile);
  if (env === null) {
    throw new ScannableError({
      headline: `${profileLabel(profile)} has no proxy key for agy yet.`,
      evidence: ["the wiring mints it"],
      lead: "Fix:",
      actions: [[antigravitySyncCommand(profile), "wire agy, then launch again"]],
    });
  }
  return env;
}

/** The model list refresh beside a write: skipped under `reuse` while a list is stored (the
 *  launcher) and wherever live lookups are off (the test suite); a failed fetch warns rather than
 *  failing the wiring (agy still runs on the stored or configured list). */
async function refreshModelsBestEffort(
  profile: Profile,
  directToken: string | null | undefined,
  modelList: ModelListPolicy,
  pair: IdentityAndHost | undefined,
): Promise<void> {
  if (liveLookupsDisabled()) return;
  if (modelList === "reuse" && readAntigravityModels(profile) !== null) return;
  try {
    await refreshAntigravityModels(profile, directToken, pair);
  } catch (e) {
    logger.warn(
      caught(
        e,
        (message) =>
          `Could not refresh the model list agy shows (${message}); ` +
          `\`${antigravitySyncCommand(profile)}\` retries it.`,
      ),
    );
  }
}

/** Exit-code contract for `--check`, consumed by the `ag` launcher. */
function checkAntigravityConfig(): void {
  const settingsPath = antigravitySettingsPath();
  const status = inspectAntigravityWiring(fs.readTextResult(settingsPath));
  printKeyValue("Antigravity provider mode", `${status.providerMode} (${providerDetail(status)})`);
  printKeyValue("settings.json", settingsPath);
  if (status.providerMode === "proxy") {
    const env = antigravityGatewayEnv(null);
    printKeyValue(GATEWAY_URL_ENV, env?.[GATEWAY_URL_ENV] ?? "(no proxy key minted yet)");
    printKeyValue(GATEWAY_MODELS_ENV, env?.[GATEWAY_MODELS_ENV] ?? "(none)");
  }
  process.exitCode = providerModeExitCode(status.providerMode);
}

function providerDetail(status: AntigravityWiringStatus): string {
  switch (status.providerMode) {
    case "proxy":
      return `${MANAGED_MODE_DETAIL.proxy}, agy's gateway mode on the OpenAI wire`;
    case "other":
      return status.otherReason === "custom"
        ? `modelProvider ${status.provider ?? "(not a string)"} (not managed)`
        : `settings.json ${status.otherReason === "malformed" ? "is not valid JSON" : "could not be read"}`;
    case "none":
      return "not configured (the proxy is agy's only backend)";
  }
}

export function antigravityAdapter(): AgentAdapter {
  return {
    id: "antigravity",
    label: "Antigravity",
    directCapable: false,
    check: checkAntigravityConfig,
    async configureProfile(profile, _write, options) {
      configureAntigravityConfig(antigravitySettingsPath(), profile);
      await refreshModelsBestEffort(
        profile,
        options.directToken,
        options.modelList ?? "refresh",
        options.catalogPair,
      );
    },
    // Nothing is a profile's own: the file is shared and the environment is derived at each read.
    removeProfile(_name, _options?: RemoveProfileOptions) {},
  };
}
