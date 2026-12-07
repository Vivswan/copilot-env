// The Antigravity wiring inspector: the inverse of config.ts's write contract, so `agent health`,
// `agent profile check --antigravity`, the route decision, and the live start share one
// classification. Two files make the wiring: agy's shared settings.json, judged against the
// managed-keys table (empty today, so the file is unmanaged and never decides), and the profile's
// rendered env (env.ts), which says where agy is sent.
import { INTEGRATION_ID_HEADER } from "../../copilot/integration_identity.ts";
import type { TextReadResult } from "../../lib/fs/facade.ts";
import { parseJsonRecord, stableStringify } from "../../lib/text/json.ts";
import { matchesProxyOrigin, parseLoopbackProxyUrl } from "../../proxy/port.ts";
import { modelListIds } from "../../store/config_registry.ts";
import { MANAGED_SETTINGS } from "./config.ts";
import {
  directGatewayOrigin,
  GATEWAY_API_KEY_ENV,
  GATEWAY_HEADERS_ENV,
  GATEWAY_MODELS_ENV,
  GATEWAY_URL_ENV,
  type GatewayEnv,
  type GatewayEnvRead,
  parseGatewayEnv,
} from "./env.ts";

/** Minted with providerMode by inspectAntigravityWiring so consumers switch on it instead of
 *  re-deriving.
 *    "custom"          -> a managed key holds another value (the user's, named on the settings arm)
 *    "malformed"       -> settings.json is present but not a JSON object
 *    "read-error"      -> settings.json exists but could not be read
 *    "env-malformed"   -> the rendered env file is not a rendering of ours
 *    "env-read-error"  -> the rendered env file exists but could not be read */
type AntigravityOtherReason =
  | "custom"
  | "malformed"
  | "read-error"
  | "env-malformed"
  | "env-read-error";

/** The settings file against the table.
 *    "unmanaged" -> the table names no key: the file is the user's and never judged
 *    "ours"      -> every managed key holds its value
 *    "none"      -> a managed key is absent (`missing`), nothing foreign
 *    "other"     -> a managed key holds another value (`key`), or the file refuses the read */
export type AntigravitySettingsStatus =
  | { kind: "unmanaged" }
  | { kind: "ours" }
  | { kind: "none"; missing: string[] }
  | { kind: "other"; otherReason: "custom"; key: string }
  | { kind: "other"; otherReason: "malformed" | "read-error" };

/**
 * Discriminated on providerMode, like Claude's. `wired` is computed here, in the owner. The
 * credential is always static: agy carries the value in its environment under every mode.
 *   settings        -> the settings file against the table (every arm)
 *   baseUrl         -> the gateway URL the rendering carries
 *   baseUrlMatches  -> proxy: the URL names the resolved daemon port; direct: the Copilot host shape
 *   models          -> the picker the rendering carries; empty is a broken agy (it would discover)
 */
export type AntigravityWiringStatus =
  | {
      providerMode: "direct" | "proxy";
      settings: AntigravitySettingsStatus;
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
      settings: AntigravitySettingsStatus;
      wired: false;
      otherReason: null;
      credential: null;
      baseUrl: null;
      baseUrlMatches: false;
      models: [];
    }
  | {
      providerMode: "other";
      settings: AntigravitySettingsStatus;
      wired: false;
      otherReason: AntigravityOtherReason;
      credential: null;
      baseUrl: string | null;
      baseUrlMatches: false;
      models: [];
    };

/** The settings half, three-way: a file that exists but cannot be read is "other", never "none".
 *  `read` is null when the pass had no business in the file (readAntigravitySettings), which is
 *  unmanaged like an empty table. `managed` is the test seam; the callers pass the table. */
export function inspectAntigravitySettings(
  read: TextReadResult | null,
  managed: Readonly<Record<string, unknown>> = MANAGED_SETTINGS,
): AntigravitySettingsStatus {
  const keys = Object.keys(managed);
  if (read === null || keys.length === 0) return { kind: "unmanaged" };
  if (read.kind === "unreadable") return { kind: "other", otherReason: "read-error" };
  const doc = read.kind === "absent" || read.text.trim() === "" ? {} : parseJsonRecord(read.text);
  if (doc === null) return { kind: "other", otherReason: "malformed" };
  const missing: string[] = [];
  for (const key of keys) {
    if (!(key in doc)) {
      missing.push(key);
      continue;
    }
    if (stableStringify(doc[key]) !== stableStringify(managed[key])) {
      return { kind: "other", otherReason: "custom", key };
    }
  }
  return missing.length === 0 ? { kind: "ours" } : { kind: "none", missing };
}

function otherStatus(
  settings: AntigravitySettingsStatus,
  otherReason: AntigravityOtherReason,
  baseUrl: string | null = null,
): AntigravityWiringStatus {
  return {
    providerMode: "other",
    settings,
    wired: false,
    otherReason,
    credential: null,
    baseUrl,
    baseUrlMatches: false,
    models: [],
  };
}

function noneStatus(settings: AntigravitySettingsStatus): AntigravityWiringStatus {
  return {
    providerMode: "none",
    settings,
    wired: false,
    otherReason: null,
    credential: null,
    baseUrl: null,
    baseUrlMatches: false,
    models: [],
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
 * The verdict authorizes `--check`, the live start, and the route, so a file that exists but
 * cannot be read is "other", never "none". The settings half decides first (a managed key the
 * user set otherwise is theirs whatever we rendered, a missing one is an unfinished wiring); the
 * rendered env then names the mode. With the table empty the rendering alone decides.
 */
export function inspectAntigravityWiring(
  settings: TextReadResult | null,
  env: TextReadResult,
  expectedPort: number,
  managed: Readonly<Record<string, unknown>> = MANAGED_SETTINGS,
): AntigravityWiringStatus {
  const half = inspectAntigravitySettings(settings, managed);
  if (half.kind === "other") return otherStatus(half, half.otherReason);
  const rendering: GatewayEnvRead = parseGatewayEnv(env);
  if (rendering.kind === "unreadable") return otherStatus(half, "env-read-error");
  if (rendering.kind === "malformed") return otherStatus(half, "env-malformed");
  if (rendering.kind === "absent" || half.kind === "none") return noneStatus(half);
  const url = rendering.env[GATEWAY_URL_ENV];
  const mode = renderedMode(url, expectedPort);
  if (mode === null) return otherStatus(half, "env-malformed", url);
  return {
    providerMode: mode.mode,
    settings: half,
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

/** The `Copilot-Integration-Id` the rendering's Direct headers carry (null: none, or no
 *  headers), for the health compare against the slot. */
export function bakedAntigravityIntegrationId(status: AntigravityWiringStatus): string | null {
  if (!status.wired) return null;
  const headers = status.env[GATEWAY_HEADERS_ENV];
  const parsed = headers === undefined ? null : parseJsonRecord(headers);
  const id = parsed?.[INTEGRATION_ID_HEADER];
  return typeof id === "string" && id !== "" ? id : null;
}
