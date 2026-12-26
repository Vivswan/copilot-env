// The variables agy's gateway mode reads (agy 1.5.25), one record rendered by the write owner
// (config.ts) into the profile's env file and read back by `agent profile env`, the `ag` start,
// and health: the readers resolve nothing and request nothing. agy has no credential command slot,
// so the value itself rides here under every mode: the GitHub credential on Direct, the daemon's
// own API key on the proxy.
import * as v from "valibot";
import {
  directClientHeaders,
  INTEGRATION_ID_HEADER,
  isDirectBaseUrl,
} from "../../copilot/integration_identity.ts";
import type { TextReadResult } from "../../lib/fs/facade.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { parseJsonRecord } from "../../lib/text/json.ts";
import { parseLoopbackProxyUrl, proxyLoopbackOrigin } from "../../proxy/port.ts";
import { modelListIds } from "../../store/config_registry.ts";
import { configSetCommand } from "../../store/env_config.ts";
import { agentProfileVerbCommand, type Profile } from "../../store/profile.ts";
import type { ManagedEnvValue } from "../harness.ts";
import {
  type PickerReadiness,
  parseRendering,
  type RenderingRead,
  pickerReadiness as readiness,
  readRendering,
  writeRendering,
} from "../wiring/rendering.ts";
import { antigravityEnvPath } from "./paths.ts";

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

/** agy's forward proxy for its gateway hop, used for a loopback gateway too (agy 1.6.4; unset,
 *  the HTTP_PROXY family applies, which exempts loopback). The gateway `ag` and the live probe
 *  give agy is a loopback hop in both modes, so every start takes it off agy; the Direct relay
 *  applies it to the Copilot hop. */
export const GATEWAY_PROXY_URL_ENV = "AGY_LLM_GATEWAY_PROXY_URL";

/** The CA bundle agy trusts on its gateway hop, a PEM path; taken off agy and applied as the proxy URL is. */
export const GATEWAY_CA_CERT_ENV = "AGY_LLM_GATEWAY_CA_CERT";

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

/** The Direct client headers as agy takes them: THE header builder every Direct writer uses,
 *  without the User-Agent, which agy sends as its own (ANTIGRAVITY_USER_AGENT,
 *  wiring/direct_user_agent.ts names it at request time). */
function directGatewayHeaders(integrationId: string | null): string {
  return JSON.stringify(directClientHeaders(null, integrationId));
}

/** The `Copilot-Integration-Id` a rendering's Direct headers carry: null for none, or no headers
 *  (a proxy rendering). The writer's quiet reuse re-renders with it, an explicit pass whose probe
 *  was inconclusive keeps it, and health judges it. */
export function gatewayIntegrationId(env: GatewayEnv): string | null {
  const headers = env[GATEWAY_HEADERS_ENV];
  const parsed = headers === undefined ? null : parseJsonRecord(headers);
  const id = parsed?.[INTEGRATION_ID_HEADER];
  return typeof id === "string" && id !== "" ? id : null;
}

/** The id `profile`'s stored rendering sends (null: none, or no rendering): what every reader of
 *  agy's identity keeps when Copilot does not answer (resolveHarnessDirectWiring's `keeps`). */
export function renderedAntigravityIntegrationId(profile: Profile): string | null {
  const read = readGatewayEnv(profile);
  return read.kind === "env" ? gatewayIntegrationId(read.env) : null;
}

/** Where a rendering sends agy: the Copilot host under the id the write resolved (directWriteIdentity), or the profile's daemon. */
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

/** The env file three-way, as the inspector and the readers classify it (the shared rendering). */
export type GatewayEnvRead = RenderingRead<GatewayEnv>;

export function parseGatewayEnv(read: TextReadResult): GatewayEnvRead {
  return parseRendering(read, GATEWAY_ENV_SCHEMA);
}

/** The rendering stored for `profile`, read through the facade (a dry run's plan answers). */
export function readGatewayEnv(profile: Profile): GatewayEnvRead {
  return readRendering(antigravityEnvPath(profile), GATEWAY_ENV_SCHEMA);
}

export function writeGatewayEnv(profile: Profile, env: GatewayEnv): void {
  writeRendering(antigravityEnvPath(profile), env, [GATEWAY_API_KEY_ENV]);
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

/** The shared picker verdict (../wiring/rendering.ts) in agy's words, over the rendering's list. */
export function pickerReadiness(env: GatewayEnv, profile: Profile): PickerReadiness {
  return readiness(modelListIds(env[GATEWAY_MODELS_ENV]), {
    label: "Antigravity",
    evidence: EMPTY_PICKER_EVIDENCE,
    repair: agentProfileVerbCommand(profile, "sync"),
    alternative: configSetCommand("antigravity.models", "<id,...>", profile),
  });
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
