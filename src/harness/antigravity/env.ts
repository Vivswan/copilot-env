// The variables agy's gateway mode reads (agy 1.5.25), one record rendered by the write owner
// (config.ts) into the profile's env file and read back by `agent profile env`, the `ag` start,
// and health: the readers resolve nothing and request nothing. agy has no credential command slot,
// so the value itself rides here under every mode: the GitHub credential on Direct, the daemon's
// own API key on the proxy.
import { dirname } from "node:path";
import * as v from "valibot";
import {
  CODEX_EXEC_USER_AGENT,
  directClientHeaders,
  isDirectBaseUrl,
} from "../../copilot/integration_identity.ts";
import type { TextReadResult } from "../../lib/fs/facade.ts";
import * as fs from "../../lib/fs/facade.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { parseJsonRecord } from "../../lib/text/json.ts";
import { parseLoopbackProxyUrl, proxyLoopbackOrigin } from "../../proxy/port.ts";
import { modelListIds } from "../../store/config_registry.ts";
import { configSetCommand } from "../../store/env_config.ts";
import type { Profile } from "../../store/profile.ts";
import type { ManagedEnvValue } from "../harness.ts";
import { antigravityEnvPath, antigravitySyncCommand } from "./paths.ts";

/** The gateway base; agy string-appends `/v1/chat/completions` to it, whatever it carries. */
export const GATEWAY_URL_ENV = "AGY_LLM_GATEWAY_URL";

/** Sent as `Authorization: Bearer`; read once at start, never reloaded (a 401 mid-session ends the turn). */
export const GATEWAY_API_KEY_ENV = "AGY_LLM_GATEWAY_API_KEY";

/** `openai` is the wire Copilot and the proxy serve; unset, agy speaks its genai wire, which 400s. */
export const GATEWAY_WIRE_PROTOCOL_ENV = "AGY_LLM_GATEWAY_WIRE_PROTOCOL";

/** A JSON object of request headers, sent verbatim; agy's own User-Agent is not overridable. */
export const GATEWAY_HEADERS_ENV = "AGY_LLM_GATEWAY_HEADERS";

/** The whole picker, comma-separated; set, agy makes no model request (unset, it GETs /v1/models). */
export const GATEWAY_MODELS_ENV = "AGY_LLM_GATEWAY_MODELS";

/** Every variable the wiring manages, in the order the directives print. */
export const GATEWAY_ENV_NAMES = [
  GATEWAY_URL_ENV,
  GATEWAY_API_KEY_ENV,
  GATEWAY_WIRE_PROTOCOL_ENV,
  GATEWAY_HEADERS_ENV,
  GATEWAY_MODELS_ENV,
] as const;

export type GatewayEnvName = (typeof GATEWAY_ENV_NAMES)[number];

/** A rendering as stored and read back: the headers on Direct alone (the daemon sends the identity itself); unknown keys dropped on read. */
const GATEWAY_ENV_SCHEMA = v.object({
  [GATEWAY_URL_ENV]: v.string(),
  [GATEWAY_API_KEY_ENV]: v.string(),
  [GATEWAY_WIRE_PROTOCOL_ENV]: v.string(),
  [GATEWAY_HEADERS_ENV]: v.optional(v.string()),
  [GATEWAY_MODELS_ENV]: v.string(),
});

export type GatewayEnv = v.InferOutput<typeof GATEWAY_ENV_SCHEMA>;

/** The wire protocol value agy reads for the OpenAI chat-completions wire. */
const OPENAI_WIRE = "openai";

/** The chat route, then the `#` that parks agy's appended "/v1/chat/completions" in the fragment (agy 1.5.25; the mechanism: docs/agents/antigravity.md). */
export const DIRECT_URL_SUFFIX = "/chat/completions#";

function directGatewayUrl(baseUrl: string): string {
  return `${baseUrl}${DIRECT_URL_SUFFIX}`;
}

/** The Copilot host a Direct gateway URL names, or null when the URL is not that shape. */
export function directGatewayOrigin(url: string): string | null {
  if (!url.endsWith(DIRECT_URL_SUFFIX)) return null;
  const origin = url.slice(0, -DIRECT_URL_SUFFIX.length);
  return isDirectBaseUrl(origin) ? origin : null;
}

/** The Direct client headers as agy takes them: THE header builder every Direct writer uses, minus
 *  the User-Agent, which agy sends as its own (ANTIGRAVITY_USER_AGENT, wiring/direct_user_agent.ts). */
function directGatewayHeaders(integrationId: string | null): string {
  const headers: Record<string, string> = directClientHeaders(CODEX_EXEC_USER_AGENT, integrationId);
  delete headers["User-Agent"];
  return JSON.stringify(headers);
}

/** Where a rendering sends agy: the Copilot host under the slot's identity, or the profile's daemon. */
export type GatewayRoute =
  | { mode: "direct"; baseUrl: string; integrationId: string | null }
  | { mode: "proxy"; port: string };

/** What a wiring renders for a profile: the route, the credential VALUE, and the picker. */
export interface GatewayEnvInput {
  route: GatewayRoute;
  token: string;
  models: readonly string[];
}

export function renderGatewayEnv({ route, token, models }: GatewayEnvInput): GatewayEnv {
  const common = {
    [GATEWAY_API_KEY_ENV]: token,
    [GATEWAY_WIRE_PROTOCOL_ENV]: OPENAI_WIRE,
    [GATEWAY_MODELS_ENV]: models.join(","),
  };
  if (route.mode === "proxy") {
    return { [GATEWAY_URL_ENV]: proxyLoopbackOrigin(route.port), ...common };
  }
  return {
    [GATEWAY_URL_ENV]: directGatewayUrl(route.baseUrl),
    ...common,
    [GATEWAY_HEADERS_ENV]: directGatewayHeaders(route.integrationId),
  };
}

/** The env file three-way, as the inspector and the readers classify it. */
export type GatewayEnvRead =
  | { kind: "env"; env: GatewayEnv }
  | { kind: "absent" }
  | { kind: "malformed" }
  | { kind: "unreadable" };

export function parseGatewayEnv(read: TextReadResult): GatewayEnvRead {
  if (read.kind === "unreadable") return { kind: "unreadable" };
  if (read.kind === "absent") return { kind: "absent" };
  const doc = parseJsonRecord(read.text);
  if (doc === null) return { kind: "malformed" };
  const parsed = v.safeParse(GATEWAY_ENV_SCHEMA, doc);
  return parsed.success ? { kind: "env", env: parsed.output } : { kind: "malformed" };
}

/** The rendering stored for `profile`, read through the facade (a dry run's plan answers). */
export function readGatewayEnv(profile: Profile): GatewayEnvRead {
  return parseGatewayEnv(fs.readTextResult(antigravityEnvPath(profile)));
}

/** Owner-only, as the store files are: the credential value sits in it. */
export function writeGatewayEnv(profile: Profile, env: GatewayEnv): void {
  const path = antigravityEnvPath(profile);
  fs.mkdir(dirname(path));
  fs.writeText(path, `${JSON.stringify(env, null, 2)}\n`, {
    mode: 0o600,
    secretKeys: [GATEWAY_API_KEY_ENV],
  });
}

/** Ours by shape, for the clear: the daemon's loopback origin, or the Direct URL's `#` form; nothing
 *  else writes either into a shell. */
function managedUrlShape(url: string): boolean {
  return parseLoopbackProxyUrl(url) !== null || url.endsWith(DIRECT_URL_SUFFIX);
}

// Narration to stderr: `agent profile env`'s stdout is what the shell evals.
const logger = createStderrLogger();

/** What an empty picker means for agy, said wherever one is met. */
export const EMPTY_PICKER_EVIDENCE =
  "agy would discover a model itself and fail the first prompt (model not recognized)";

/** A rendering's picker, decided ONCE for every path that hands agy a rendering (the `ag` start,
 *  the live probe, `agent profile env`, the health row, `--check`): ready with its ids, or empty
 *  with the fetch that fills it and the key that names it. */
export type PickerReadiness =
  | { kind: "ready"; models: string[] }
  | { kind: "empty"; line: string; repair: string; alternative: string };

export function pickerReadiness(env: GatewayEnv, profile: Profile): PickerReadiness {
  const models = modelListIds(env[GATEWAY_MODELS_ENV]);
  if (models.length > 0) return { kind: "ready", models };
  const repair = antigravitySyncCommand(profile);
  return {
    kind: "empty",
    line: `the Antigravity picker is empty: ${EMPTY_PICKER_EVIDENCE}; run \`${repair}\``,
    repair,
    alternative: configSetCommand("antigravity.models", "<id,...>", profile),
  };
}

/** The `agent profile env` directives: the rendering's values while a READY one is stored (an
 *  absent header is cleared, so a stale Direct export never reaches the proxy), else a clear of
 *  every variable when the shell's URL is ours by shape, else nothing. An empty picker is said on
 *  stderr and exports nothing (why: docs/agents/antigravity.md, the model picker). */
export function managedAntigravityEnv(profile: Profile): Record<GatewayEnvName, ManagedEnvValue> {
  const read = readGatewayEnv(profile);
  const picker = read.kind === "env" ? pickerReadiness(read.env, profile) : null;
  if (picker?.kind === "empty") logger.warn(`${picker.line}.`);
  const directive = (name: GatewayEnvName): ManagedEnvValue => {
    if (read.kind === "env" && picker?.kind === "ready") {
      const value = read.env[name];
      return value === undefined ? { unset: true } : { value };
    }
    const current = process.env[GATEWAY_URL_ENV];
    return current !== undefined && managedUrlShape(current) ? { unset: true } : null;
  };
  return Object.fromEntries(GATEWAY_ENV_NAMES.map((name) => [name, directive(name)])) as Record<
    GatewayEnvName,
    ManagedEnvValue
  >;
}
