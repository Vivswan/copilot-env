// The picker a harness renders when its CLI fetches no usable model list of its own (agy's
// AGY_LLM_GATEWAY_MODELS, grok's [model.<id>] tables): Copilot's catalog under the harness's own
// client identity (Copilot keys the catalog on it), narrowed to the wires the harness posts, and
// the one rule that decides between the key, the stored list, and a fetch.
import { Credential } from "../../copilot/auth/credential.ts";
import { type EndpointSmoke, WIRE_PATHS } from "../../copilot/endpoint_smoke.ts";
import type { IdentityAndHost } from "../../copilot/integration_identity.ts";
import { type ModelListEntry, parseModelList } from "../../copilot/models/model_list.ts";
import { cheapestAvailableModel, parseAvailableModels } from "../../copilot/models/models.ts";
import { fetchModelCatalog } from "../../copilot/models/models_fetch.ts";
import type { Fetch } from "../../lib/net/fetch.ts";
import { liveLookupsDisabled } from "../../lib/os/live_lookups.ts";
import type { NonEmpty } from "../../lib/text/json.ts";
import { MODEL_LIST_AUTO, modelListIds } from "../../store/config_registry.ts";
import { CopilotEnvConfig } from "../../store/env_config.ts";
import { type Profile, profileLabel } from "../../store/profile.ts";
import type { HarnessId } from "../harness.ts";
import { directWiringFor, renderDirectWiring } from "./direct.ts";
import { harnessClientHeaders, harnessUserAgent, userAgentFamily } from "./direct_user_agent.ts";

/** The wire every picker harness posts; a policy naming none takes it. */
export const CHAT_WIRE: readonly PickerWire[] = ["chat"];

/** The `supported_endpoints` marker of each wire, and the word a report uses for it. */
const WIRES: Readonly<Record<PickerWire, { endpoint: string; word: string }>> = {
  chat: { endpoint: WIRE_PATHS.chat, word: "chat-completions" },
  responses: { endpoint: WIRE_PATHS.responses, word: "responses" },
  messages: { endpoint: WIRE_PATHS.messages, word: "messages" },
};

/** The Direct-detect smoke of a chat-completions harness: pings the cheapest model the catalog lists for that route, never a responses-only one. */
export const CHAT_COMPLETIONS_SMOKE: EndpointSmoke = {
  wire: "chat",
  pickModel: (body) =>
    cheapestAvailableModel(
      parseAvailableModels(body).filter((model) => model.endpoints.includes(WIRE_PATHS.chat)),
      "any",
    ),
};

/** A Copilot wire a picker harness posts: agy the chat-completions wire alone, grok the responses wire too, OpenCode the anthropic messages wire as well. */
export type PickerWire = "chat" | "responses" | "messages";

/** One picker entry: the id the CLI sends, the wire its table posts on, and the name, context
 *  window, and reasoning efforts the catalog lists for it (null: not listed); the output limit
 *  too, for the harness that renders it (OpenCode), absent from a picker that reads none (grok's
 *  tables, agy's list). */
export interface PickerModel {
  id: string;
  wire: PickerWire;
  name: string | null;
  contextWindow: number | null;
  reasoningEfforts: NonEmpty<string> | null;
  maxOutput?: number | null;
}

/** The `<id>.models` keys: a harness's picker named outright by the user. */
export type ModelListKey = "antigravity.models" | "grok.models" | "opencode.models";

/** The wire a model's table posts on: the first of `wires` its `supported_endpoints` list, null
 *  when it lists none of them (an entry with no list at all included). */
function wireOf(endpoints: readonly string[], wires: readonly PickerWire[]): PickerWire | null {
  return wires.find((wire) => endpoints.includes(WIRES[wire].endpoint)) ?? null;
}

/** The ids `wires` serve, in catalog order, each on the first of `wires` its entry lists, with
 *  the name, limits, and efforts its entry carries. A body that is not a catalog throws
 *  (parseModelList's rule), so schema drift never empties a picker. */
export function pickerModels(catalog: unknown, wires: readonly PickerWire[]): PickerModel[] {
  const entries = new Map<string, ModelListEntry>(
    parseModelList(catalog).map((entry) => [entry.id, entry]),
  );
  const models: PickerModel[] = [];
  for (const model of parseAvailableModels(catalog)) {
    const wire = wireOf(model.endpoints, wires);
    if (wire === null) continue;
    const entry = entries.get(model.id);
    models.push({
      id: model.id,
      wire,
      name: entry?.name ?? null,
      contextWindow: entry?.contextWindow ?? null,
      reasoningEfforts: entry?.reasoningEfforts ?? null,
      maxOutput: entry?.maxOutput ?? null,
    });
  }
  return models;
}

/** Which listed ids a picker harness can call: its own picker's ids over `wires`. */
export function pickerCallable(
  catalog: unknown,
  wires: readonly PickerWire[] = CHAT_WIRE,
): (id: string) => boolean {
  const ids = new Set(pickerModels(catalog, wires).map((model) => model.id));
  return (id) => ids.has(id);
}

/** The key's override as a list; null under `auto` (the catalog) or unset. */
export function configuredPicker(key: ModelListKey, profile: Profile): string[] | null {
  const value = new CopilotEnvConfig().resolve(key, { profile }).value;
  if (value === undefined || value === MODEL_LIST_AUTO) return null;
  return modelListIds(value);
}

/** An id with no metadata: a stored list's entry, a configured id never rendered, a probe's one
 *  table. The chat wire is the one every picker harness posts, and grok's own default for a table
 *  naming no backend. */
export function barePickerModel(id: string): PickerModel & { wire: "chat" } {
  return {
    id,
    wire: "chat",
    name: null,
    contextWindow: null,
    reasoningEfforts: null,
    maxOutput: null,
  };
}

/** Ids alone as a picker, for a stored list that carries no metadata. */
export function pickerOfIds(ids: readonly string[]): (PickerModel & { wire: "chat" })[] {
  return ids.map(barePickerModel);
}

/** Copilot's catalog under `harness`'s own header set (harnessClientHeaders: its User-Agent, the
 *  integration id it bakes), narrowed to the ids `wires` serve. Throws on any failure, a catalog
 *  with no such id included (no picker is in it), named with the wires, the pair the fetch ran as,
 *  and the count it saw, since Copilot keys the catalog on that pair; the write owner decides
 *  whether a stored list stands in. */
export async function fetchPickerModels(
  harness: HarnessId,
  token: string,
  pair: IdentityAndHost,
  wires: readonly PickerWire[],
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
      const models = pickerModels(got.body, wires);
      if (models.length === 0) {
        const family = userAgentFamily(harnessUserAgent(harness));
        const identity = pair.integrationId ?? "no integration id";
        const listed = parseModelList(got.body).length;
        const words = wires.map((wire) => WIRES[wire].word).join(" or ");
        throw new Error(
          `${pair.apiBase}/models lists 0 ${words} models under ${family} with ${identity} (${listed} listed)`,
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

  /** The wires the harness posts, a model listing several rendered on the first; absent, the chat wire alone. */
  wires?: readonly PickerWire[];

  /** Injection seam for tests: the catalog GET. */
  fetchImpl?: Fetch;

  /** Said when a fetch fails and the stored entries stand in. */
  onFailure(message: string): void;
}

/** Copilot's catalog as the route's client draws it (the harness on Direct, the daemon on the
 *  proxy), by id in catalog order; null when the fetch fails, said through `onFailure`. */
async function fetchedPicker(policy: PickerPolicy): Promise<Map<string, PickerModel> | null> {
  try {
    const { token, pair, client } = await policy.access();
    const wires = policy.wires ?? CHAT_WIRE;
    const models = await fetchPickerModels(client, token, pair, wires, policy.fetchImpl);
    return new Map(models.map((model) => [model.id, model]));
  } catch (e) {
    policy.onFailure(e instanceof Error ? e.message : String(e));
    return null;
  }
}

/**
 * The picker, by one rule. The key names the ids outright; otherwise the catalog does. Each id's
 * wire, name, and limits come from Copilot's catalog on an explicit pass (fetchedPicker), the
 * stored entry standing in when the fetch fails or the catalog does not list the id, bare
 * otherwise. A write that is no refresh (the launcher's hot path) and the live-lookup seam (the
 * test suite, CI) fetch nothing: the stored entries stand, empty included, so a start never waits
 * on Copilot and no test depends on the network. Whether the list is a picker the CLI can serve is
 * not decided here: the write owner runs it through pickerReadiness.
 */
export async function resolvePicker(policy: PickerPolicy): Promise<PickerModel[]> {
  const { configured, stored, refresh } = policy;
  const listed = refresh && !liveLookupsDisabled() ? await fetchedPicker(policy) : null;
  if (configured === null) return listed === null ? stored : [...listed.values()];
  const known = new Map(stored.map((model) => [model.id, model]));
  return configured.map((id) => listed?.get(id) ?? known.get(id) ?? barePickerModel(id));
}
