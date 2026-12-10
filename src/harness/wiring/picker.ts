// The picker a harness renders when its CLI fetches no usable model list of its own (agy's
// AGY_LLM_GATEWAY_MODELS, grok's [model.<id>] tables): Copilot's catalog under the harness's own
// client identity (Copilot keys the catalog on it), narrowed to the chat-completions route both
// post to, and the one rule that decides between the key, the stored list, and a fetch.
import { Credential } from "../../copilot/auth/credential.ts";
import type { EndpointSmoke } from "../../copilot/endpoint_smoke.ts";
import type { IdentityAndHost } from "../../copilot/integration_identity.ts";
import { type ModelListEntry, parseModelList } from "../../copilot/models/model_list.ts";
import {
  CHAT_COMPLETIONS_ENDPOINT,
  cheapestAvailableModel,
  parseAvailableModels,
} from "../../copilot/models/models.ts";
import { fetchModelCatalog } from "../../copilot/models/models_fetch.ts";
import type { Fetch } from "../../lib/net/fetch.ts";
import { liveLookupsDisabled } from "../../lib/os/live_lookups.ts";
import { MODEL_LIST_AUTO, modelListIds } from "../../store/config_registry.ts";
import { CopilotEnvConfig } from "../../store/env_config.ts";
import { type Profile, profileLabel } from "../../store/profile.ts";
import type { HarnessId } from "../harness.ts";
import { directWiringFor, renderDirectWiring } from "./direct.ts";
import { harnessClientHeaders, harnessUserAgent, userAgentFamily } from "./direct_user_agent.ts";

/** One picker entry: the id the CLI sends, and the name and context window the catalog lists
 *  (null: not listed). */
export interface PickerModel {
  id: string;
  name: string | null;
  contextWindow: number | null;
}

/** The ids the chat-completions route serves, in catalog order, each with the name and limits
 *  its entry carries. A body that is not a catalog throws (parseModelList's rule), so schema
 *  drift never empties a picker. */
export function chatCompletionModels(catalog: unknown): PickerModel[] {
  const entries = new Map<string, ModelListEntry>(
    parseModelList(catalog).map((entry) => [entry.id, entry]),
  );
  return parseAvailableModels(catalog)
    .filter((model) => model.endpoints.includes(CHAT_COMPLETIONS_ENDPOINT))
    .map((model) => ({
      id: model.id,
      name: entries.get(model.id)?.name ?? null,
      contextWindow: entries.get(model.id)?.contextWindow ?? null,
    }));
}

/** Which listed ids a chat-completions harness can call: the automatic picker's own ids. */
export function pickerCallable(catalog: unknown): (id: string) => boolean {
  const ids = new Set(chatCompletionModels(catalog).map((model) => model.id));
  return (id) => ids.has(id);
}

/** The Direct-detect smoke of a chat-completions harness: pings the cheapest model the catalog lists for that route, never a responses-only one. */
export const CHAT_COMPLETIONS_SMOKE: EndpointSmoke = {
  wire: "chat",
  pickModel: (body) =>
    cheapestAvailableModel(
      parseAvailableModels(body).filter((model) =>
        model.endpoints.includes(CHAT_COMPLETIONS_ENDPOINT),
      ),
      "any",
    ),
};

/** The `<id>.models` keys: a harness's picker named outright by the user. */
export type ModelListKey = "antigravity.models" | "grok.models";

/** The key's override as a list; null under `auto` (the catalog) or unset. */
export function configuredPicker(key: ModelListKey, profile: Profile): string[] | null {
  const value = new CopilotEnvConfig().resolve(key, { profile }).value;
  if (value === undefined || value === MODEL_LIST_AUTO) return null;
  return modelListIds(value);
}

/** Ids alone as a picker, for a stored list that carries no metadata. */
export function pickerOfIds(ids: readonly string[]): PickerModel[] {
  return ids.map((id) => ({ id, name: null, contextWindow: null }));
}

/** Copilot's catalog under `harness`'s own header set (harnessClientHeaders: its User-Agent, the
 *  integration id it bakes), narrowed to the chat-completions ids. Throws on any failure, a
 *  catalog with no such id included (no picker is in it), named with the pair the fetch ran as
 *  and the count it saw, since Copilot keys the catalog on that pair; the write owner decides
 *  whether a stored list stands in. */
export async function fetchPickerModels(
  harness: HarnessId,
  token: string,
  pair: IdentityAndHost,
  fetchImpl?: Fetch,
): Promise<PickerModel[]> {
  const got = await fetchModelCatalog({
    host: pair.apiBase,
    token,
    headers: harnessClientHeaders(harness, pair.integrationId),
    fetchImpl,
  });
  switch (got.kind) {
    case "ok": {
      const models = chatCompletionModels(got.body);
      if (models.length === 0) {
        const family = userAgentFamily(harnessUserAgent(harness));
        const identity = pair.integrationId ?? "no integration id";
        const listed = parseModelList(got.body).length;
        throw new Error(
          `${pair.apiBase}/models lists 0 chat-completions models under ${family} with ${identity} (${listed} listed)`,
        );
      }
      return models;
    }
    case "http":
      throw new Error(`GET ${pair.apiBase}/models returned ${got.status} ${got.statusText}`);
    default:
      throw got.error;
  }
}

/** The credential, identity, and client a catalog fetch runs as, resolved only when a fetch
 *  happens: on Direct the harness itself (its own User-Agent draws its own catalog), on the proxy
 *  the daemon, which speaks to Copilot as codex_exec with the profile's pair. */
export type CatalogAccess = () => Promise<{
  token: string;
  pair: IdentityAndHost;
  client: HarnessId;
}>;

/** The GitHub credential a proxy write's catalog fetch runs under (its own token is the daemon
 *  key), and the slot's identity: the pair the daemon selects at its start, probed here when the
 *  slot holds none (never stored: a listing is not a landing). The client is the daemon's own. */
export function proxyCatalogAccess(
  profile: Profile,
  directToken: string | null | undefined,
): CatalogAccess {
  return async () => {
    const token = directToken ?? new Credential(undefined, profile).resolve();
    if (token === null) {
      throw new Error(`no GitHub credential resolves for ${profileLabel(profile)}`);
    }
    const direct = renderDirectWiring(profile) ?? (await directWiringFor(profile, token, "probe"));
    return {
      token,
      pair: { integrationId: direct.directIntegrationId, apiBase: direct.directBaseUrl },
      client: "codex",
    };
  };
}

/** What one write knows about its picker before the rule runs. */
export interface PickerPolicy {
  /** The harness's `<id>.models` key as a list; null under `auto`. */
  configured: string[] | null;

  /** The picker the previous rendering holds, empty when none. */
  stored: PickerModel[];

  /** An explicit sync, add, or import; false on the launcher's hot path. */
  refresh: boolean;

  /** The credential, identity, and client a fetch runs as. */
  access: CatalogAccess;

  /** Injection seam for tests: the catalog GET. */
  fetchImpl?: Fetch;

  /** Said when a fetch fails and the stored list stands in. */
  onFailure(message: string): void;
}

/**
 * The picker, by one rule: the key outright (each id with the metadata a stored entry of that id
 * carried); else, when the write is no refresh (the launcher's hot path), the stored list, empty
 * included (no request there); else Copilot's catalog as the route's client draws it (the
 * harness on Direct, the daemon on the proxy), the stored list standing in when the fetch fails
 * (said through `onFailure`). The live-lookup seam (the test suite, CI) keeps the stored list: no
 * test depends on the network. Whether the list is a picker the CLI can serve is not decided
 * here: the write owner runs it through pickerReadiness.
 */
export async function resolvePicker(policy: PickerPolicy): Promise<PickerModel[]> {
  const { configured, stored, refresh, access, fetchImpl } = policy;
  if (configured !== null) {
    const known = new Map(stored.map((model) => [model.id, model]));
    return configured.map((id) => known.get(id) ?? { id, name: null, contextWindow: null });
  }
  if (!refresh) return stored;
  if (liveLookupsDisabled()) return stored;
  try {
    const { token, pair, client } = await access();
    return await fetchPickerModels(client, token, pair, fetchImpl);
  } catch (e) {
    policy.onFailure(e instanceof Error ? e.message : String(e));
    return stored;
  }
}
