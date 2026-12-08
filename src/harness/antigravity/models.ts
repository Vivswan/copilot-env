// The picker agy shows (AGY_LLM_GATEWAY_MODELS). Set, agy makes no model request; unset, agy 1.5.25
// GETs <base>/v1/models, which under the Direct URL's `#` form lands on /chat/completions (a 405) and
// ends the turn with "model not recognized". So the wiring renders the list from Copilot's catalog
// under agy's own client identity, and the `antigravity.models` key replaces the whole list.
// Copilot keys its catalog on the User-Agent: agy's family gets the editor catalog with or without
// its version and suffix (verified live 2026-12-06: 40 models under either spelling, 55 under
// codex_exec), so the version-free family lists exactly what agy's own requests may address.
import type { IdentityAndHost } from "../../copilot/integration_identity.ts";
import { parseModelList } from "../../copilot/models/model_list.ts";
import { parseAvailableModels } from "../../copilot/models/models.ts";
import { fetchModelCatalog } from "../../copilot/models/models_fetch.ts";
import type { Fetch } from "../../lib/net/fetch.ts";
import { modelListIds } from "../../store/config_registry.ts";
import { CopilotEnvConfig } from "../../store/env_config.ts";
import type { Profile } from "../../store/profile.ts";
import { harnessClientHeaders } from "../wiring/direct_user_agent.ts";

/** The route agy's OpenAI wire posts to; an id serving `/responses` alone 400s on it. */
export const CHAT_COMPLETIONS_ENDPOINT = "/chat/completions";

/** The `antigravity.models` value that leaves the list to the catalog. */
const MODELS_AUTO = "auto";

/** The ids agy may address through the chat-completions route, in catalog order. A body that is
 *  not a catalog throws (parseModelList's rule), so schema drift never empties the picker. */
export function chatCompletionModels(catalog: unknown): string[] {
  parseModelList(catalog);
  return parseAvailableModels(catalog)
    .filter((model) => model.endpoints.includes(CHAT_COMPLETIONS_ENDPOINT))
    .map((model) => model.id);
}

/** Which listed ids agy can call: the ids the automatic picker takes from `catalog`, its own. */
export function antigravityCallable(catalog: unknown): (id: string) => boolean {
  const ids = new Set(chatCompletionModels(catalog));
  return (id) => ids.has(id);
}

/** The `antigravity.models` override as a list; null under `auto`. */
export function configuredAntigravityModels(profile: Profile): string[] | null {
  const value = new CopilotEnvConfig().resolve("antigravity.models", { profile }).value;
  if (value === undefined || value === MODELS_AUTO) return null;
  return modelListIds(value);
}

/** Copilot's catalog under agy's own header set (harnessClientHeaders: its User-Agent family, the
 *  integration id it bakes), narrowed to the chat-completions ids. Throws on any failure, a catalog with no such id included
 *  (no picker is in it); the write owner decides whether a stored list stands in. */
export async function fetchAntigravityModels(
  token: string,
  pair: IdentityAndHost,
  fetchImpl?: Fetch,
): Promise<string[]> {
  const got = await fetchModelCatalog({
    host: pair.apiBase,
    token,
    headers: harnessClientHeaders("antigravity", pair.integrationId),
    fetchImpl,
  });
  switch (got.kind) {
    case "ok": {
      const models = chatCompletionModels(got.body);
      if (models.length === 0)
        throw new Error(`${pair.apiBase}/models lists no chat-completions model`);
      return models;
    }
    case "http":
      throw new Error(`GET ${pair.apiBase}/models returned ${got.status} ${got.statusText}`);
    default:
      throw got.error;
  }
}
