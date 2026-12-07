// The Antigravity wiring inspector: the inverse of config.ts's write contract, so `agent health`,
// `agent profile check --antigravity`, and the route decision share one classification. Two files
// make the wiring: agy's shared settings.json (the gateway key) and the profile's rendered env
// (env.ts), which alone says where agy is sent.
import type { TextReadResult } from "../../lib/fs/facade.ts";
import { parseJsonRecord } from "../../lib/text/json.ts";
import { matchesProxyOrigin, parseLoopbackProxyUrl } from "../../proxy/port.ts";
import { modelListIds } from "../../store/config_registry.ts";
import {
  directGatewayOrigin,
  GATEWAY_API_KEY_ENV,
  GATEWAY_MODELS_ENV,
  GATEWAY_URL_ENV,
  type GatewayEnv,
  type GatewayEnvRead,
  parseGatewayEnv,
} from "./env.ts";

/** agy's settings key that selects its backend. */
export const MODEL_PROVIDER_KEY = "modelProvider";

/** The MODEL_PROVIDER_KEY value of agy's gateway mode, the one that reads the env (external contract). */
export const GATEWAY_PROVIDER = "gateway";

/** Minted with providerMode by inspectAntigravityWiring so consumers switch on it instead of
 *  re-deriving.
 *    "custom"          -> modelProvider names another backend (settingsProvider), agy's own API-key mode included
 *    "malformed"       -> settings.json is present but not a JSON object
 *    "read-error"      -> settings.json exists but could not be read
 *    "env-malformed"   -> the rendered env file is not a rendering of ours
 *    "env-read-error"  -> the rendered env file exists but could not be read */
export type AntigravityOtherReason =
  | "custom"
  | "malformed"
  | "read-error"
  | "env-malformed"
  | "env-read-error";

/** The settings file half: the gateway key set, absent, or something else. */
type SettingsHalf =
  | { kind: "gateway" }
  | { kind: "none"; settingsExists: boolean }
  | {
      kind: "other";
      otherReason: "custom" | "malformed" | "read-error";
      settingsProvider: string | null;
    };

/**
 * Discriminated on providerMode, like Claude's. `wired` is computed here, in the owner. The
 * credential is always static: agy carries the value in its environment under every mode.
 *   baseUrl         -> the gateway URL the rendering carries
 *   baseUrlMatches  -> proxy: the URL names the resolved daemon port; direct: the Copilot host shape
 *   models          -> the picker the rendering carries; empty is a broken agy (it would discover)
 *   gateway         -> on the "none" arm: the settings key is set (the rendering is what is missing)
 */
export type AntigravityWiringStatus =
  | {
      providerMode: "direct" | "proxy";
      settingsExists: true;
      wired: true;
      otherReason: null;
      credential: "static";
      baseUrl: string;
      baseUrlMatches: boolean;
      models: string[];
      env: GatewayEnv;
    }
  | {
      providerMode: "none";
      settingsExists: boolean;
      wired: false;
      otherReason: null;
      credential: null;
      baseUrl: null;
      baseUrlMatches: false;
      models: [];
      gateway: boolean;
    }
  | {
      providerMode: "other";
      settingsExists: true;
      wired: false;
      otherReason: AntigravityOtherReason;
      credential: null;
      baseUrl: string | null;
      baseUrlMatches: false;
      models: [];
      settingsProvider: string | null;
    };

function settingsHalf(read: TextReadResult): SettingsHalf {
  if (read.kind === "unreadable")
    return { kind: "other", otherReason: "read-error", settingsProvider: null };
  if (read.kind === "absent" || read.text.trim() === "") {
    return { kind: "none", settingsExists: read.kind !== "absent" };
  }
  const doc = parseJsonRecord(read.text);
  if (doc === null) return { kind: "other", otherReason: "malformed", settingsProvider: null };
  const provider = doc[MODEL_PROVIDER_KEY];
  if (provider === GATEWAY_PROVIDER) return { kind: "gateway" };
  if (provider === undefined || provider === "") return { kind: "none", settingsExists: true };
  return {
    kind: "other",
    otherReason: "custom",
    settingsProvider: typeof provider === "string" ? provider : null,
  };
}

function otherStatus(
  otherReason: AntigravityOtherReason,
  settingsProvider: string | null = null,
  baseUrl: string | null = null,
): AntigravityWiringStatus {
  return {
    providerMode: "other",
    settingsExists: true,
    wired: false,
    otherReason,
    credential: null,
    baseUrl,
    baseUrlMatches: false,
    models: [],
    settingsProvider,
  };
}

function noneStatus(settingsExists: boolean, gateway: boolean): AntigravityWiringStatus {
  return {
    providerMode: "none",
    settingsExists,
    wired: false,
    otherReason: null,
    credential: null,
    baseUrl: null,
    baseUrlMatches: false,
    models: [],
    gateway,
  };
}

/** The mode a rendering's URL names: the daemon's loopback origin, or the Direct `#` form. */
function renderedMode(
  url: string,
  expectedPort: number,
): { mode: "direct" | "proxy"; matches: boolean } | null {
  if (parseLoopbackProxyUrl(url) !== null) {
    return { mode: "proxy", matches: matchesProxyOrigin(url, expectedPort, "") };
  }
  if (directGatewayOrigin(url) !== null) return { mode: "direct", matches: true };
  return null;
}

/**
 * The verdict authorizes `--check`, the uninstall strip, and the route, so a file that exists but
 * cannot be read is "other", never "none". The settings half decides first (a foreign provider is
 * the user's whatever we rendered); the rendered env then names the mode, and a gateway key with
 * no rendering, or a rendering with no gateway key, is "none" with the gap on the arm.
 */
export function inspectAntigravityWiring(
  settings: TextReadResult,
  env: TextReadResult,
  expectedPort: number,
): AntigravityWiringStatus {
  const half = settingsHalf(settings);
  if (half.kind === "other") return otherStatus(half.otherReason, half.settingsProvider);
  const rendering: GatewayEnvRead = parseGatewayEnv(env);
  if (rendering.kind === "unreadable") return otherStatus("env-read-error");
  if (rendering.kind === "malformed") return otherStatus("env-malformed");
  if (half.kind === "none") return noneStatus(half.settingsExists, false);
  if (rendering.kind === "absent") return noneStatus(true, true);
  const url = rendering.env[GATEWAY_URL_ENV];
  const mode = renderedMode(url, expectedPort);
  if (mode === null) return otherStatus("env-malformed", null, url);
  return {
    providerMode: mode.mode,
    settingsExists: true,
    wired: true,
    otherReason: null,
    credential: "static",
    baseUrl: url,
    baseUrlMatches: mode.matches,
    models: modelListIds(rendering.env[GATEWAY_MODELS_ENV]),
    env: rendering.env,
  };
}

/** The baked credential value of a rendering, for health's freshness compare alone: the status
 *  carries the env, so this reads it off the same parse and no report prints it. */
export function bakedAntigravityToken(status: AntigravityWiringStatus): string | null {
  if (!status.wired) return null;
  const token = status.env[GATEWAY_API_KEY_ENV];
  return token === "" ? null : token;
}
