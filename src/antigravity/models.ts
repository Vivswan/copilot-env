// The model list agy shows. agy never asks its gateway for models: AGY_LLM_GATEWAY_MODELS is the
// whole picker, so copilot-env renders it from the catalog the wiring fetches and keeps the answer
// in its own home, where `agent profile env` and the launcher read it with no request.
import { dirname, join } from "node:path";
import { fetchRawModels } from "../copilot_api/catalog.ts";
import { CopilotEnvConfig } from "../copilot_api/env_config.ts";
import type { IdentityAndHost } from "../copilot_api/integration_identity.ts";
import { parseAvailableModels, parseModelList } from "../copilot_api/models.ts";
import { CopilotApiPaths } from "../copilot_api/paths.ts";
import type { Profile } from "../copilot_api/profile.ts";
import * as fs from "../utils/fs_facade.ts";
import { parseJsonRecord } from "../utils/json.ts";

/** The route agy's OpenAI wire posts to; ids serving `/responses` alone 400 on it. */
const CHAT_COMPLETIONS_ENDPOINT = "/chat/completions";

/** The `antigravity.models` value that means "the catalog decides". */
const MODELS_AUTO = "auto";

/** The stored list's file name, under the profile's own daemon home. */
const MODELS_FILENAME = "antigravity-models.json";

export function antigravityModelsPath(profile: Profile): string {
  return join(new CopilotApiPaths(profile).home, MODELS_FILENAME);
}

/** The ids agy may address through the proxy's chat-completions route, in catalog order. A body
 *  that is not a catalog throws (parseModelList's rule), so schema drift never empties the picker. */
export function chatCompletionModels(catalog: unknown): string[] {
  parseModelList(catalog);
  return parseAvailableModels(catalog)
    .filter((model) => model.endpoints.includes(CHAT_COMPLETIONS_ENDPOINT))
    .map((model) => model.id);
}

/** The list the last wiring stored, or null when none did (or the file is not ours to read). */
export function readAntigravityModels(profile: Profile): string[] | null {
  const read = fs.readTextResult(antigravityModelsPath(profile));
  if (read.kind !== "text") return null;
  const models = parseJsonRecord(read.text)?.models;
  if (!Array.isArray(models)) return null;
  return models.filter((model): model is string => typeof model === "string");
}

/** What the env carries: the `antigravity.models` override as a list, else the stored catalog list. */
export function antigravityModelList(profile: Profile): string[] | null {
  const configured = new CopilotEnvConfig().resolve("antigravity.models", { profile }).value;
  if (configured === undefined || configured === MODELS_AUTO) return readAntigravityModels(profile);
  return configured
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "");
}

/** Fetches the catalog under the slot's credential and `pair` (the identity a landing chose but
 *  has not committed yet), else the stored identity; stores the chat-completions ids and returns
 *  them. A failed fetch throws; the caller decides whether the wiring survives it. */
export async function refreshAntigravityModels(
  profile: Profile,
  directToken?: string | null,
  pair?: IdentityAndHost,
): Promise<string[]> {
  const body = await fetchRawModels("direct", {
    profile,
    directToken: directToken ?? undefined,
    pair,
  });
  const models = chatCompletionModels(body);
  const path = antigravityModelsPath(profile);
  fs.mkdir(dirname(path));
  fs.writeText(path, `${JSON.stringify({ models }, null, 2)}\n`, {
    detail: "the model list agy shows",
  });
  return models;
}
