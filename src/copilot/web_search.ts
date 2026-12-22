// Claude Code wired Direct cannot use its builtin WebSearch (an Anthropic server-side tool Copilot's
// compat layer rejects with a 400), but `POST /responses` with `tools: [{"type":"web_search"}]` runs
// the search on Copilot's backend. This is the plain client behind the `agent profile mcp --serve` server's
// `web_search` tool; it lives here, not in the MCP server, so that server stays a thin protocol adapter.

import { abortable } from "@std/async/abortable";
import { defaultFetch, type Fetch } from "../lib/net/fetch.ts";
import { createStderrLogger } from "../lib/terminal/logger.ts";
import { caught, rethrown } from "../lib/terminal/message.ts";
import { isRecord } from "../lib/text/json.ts";
import { GPT_SMALL_ALIAS } from "../store/config_registry.ts";
import { CopilotEnvConfig, configSetCommand } from "../store/env_config.ts";
import type { Profile } from "../store/profile.ts";
import { Credential } from "./auth/credential.ts";
import { ghTokenEnvVarsList, ghTokenFromEnv } from "./auth/gh_cli.ts";
import { directRequestIdentity } from "./direct_pair.ts";
import {
  CODEX_EXEC_USER_AGENT,
  directClientHeaders,
  type IdentityAndHost,
} from "./integration_identity.ts";
import { fetchDirectRawModels } from "./models/catalog.ts";
import { catalogViewOf } from "./models/model_ids.ts";
import { type CatalogView, catalogModelPick } from "./models/models.ts";

/** stderr: over the MCP stdio transport, stdout is the wire. */
const logger = createStderrLogger();

/** The POST's own budget; a caller's `signal` races it rather than replacing it. */
const WEB_SEARCH_TIMEOUT_MS = 120_000;

/** Every search call's system instructions: the tool's contract is an answer from the live results. */
const SEARCH_INSTRUCTIONS =
  "Search the web to answer the user's query. Answer concisely from the search results and cite the source URLs.";

/** The repair every "cannot pick a model" failure names: a stored id is sent as it is, catalog or not. */
const SEARCH_MODEL_REPAIR = `${configSetCommand("proxy.message-websearch-model", "<model>")} names a model to search with instead`;

/** Rejects on abort WITHOUT cancelling the work (abortable only races): the identity probe's
 *  memoized result is worth keeping even when this call stops waiting for it. An MCP cancellation
 *  carries a plain string as the reason, which the race surfaces as it is; the tool error needs
 *  an Error. */
async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  try {
    return await abortable(promise, signal);
  } catch (e) {
    if (!signal.aborted || e !== signal.reason || e instanceof Error) throw e;
    throw new Error(`web_search was cancelled: ${String(signal.reason)}`);
  }
}

interface WebSearchOptions {
  /** A named profile NEVER falls back to the default credential. */
  profile?: Profile;

  /** Wins over stored config. */
  model?: string;

  /** Test seam for both the identity probe and the POST. */
  fetchImpl?: Fetch;

  /** Absent = WEB_SEARCH_TIMEOUT_MS; bounds the POST alone, not the identity probe. */
  timeoutMs?: number;

  /** An MCP cancellation arrives here: it aborts the POST (joined with the timeout) and the wait on memoized work. */
  signal?: AbortSignal;
}

// Per host and token, so a long-lived MCP server pays the catalog fetch once; an injected fetchImpl bypasses it.
const catalogMemo = new Map<string, Promise<CatalogView>>();

export function resetWebSearchCatalogCache(): void {
  catalogMemo.clear();
}

/** An injected fetchImpl bypasses the memo (the memo discipline of integration_identity.ts): test
 *  stubs sharing a token must not collide. */
function memoizedCatalogView(
  profile: Profile,
  token: string,
  pair: IdentityAndHost,
  fetchImpl?: Fetch,
): Promise<CatalogView> {
  const { apiBase, integrationId } = pair;
  const build = async () =>
    catalogViewOf(
      await fetchDirectRawModels({
        profile,
        directToken: token,
        pair,
        fetchImpl,
        // The catalog names models for the /responses call below, so it is asked on that call's
        // host under that call's own identity (the version-free UA it sends).
        identity: { kind: "agents", userAgent: CODEX_EXEC_USER_AGENT },
      }),
    );
  if (fetchImpl !== undefined) return build();
  // Copilot gates the catalog per identity, so two profiles on one token and host with different
  // stored identities must not read each other's catalog.
  const key = `${apiBase}|${integrationId ?? ""}|${token}`;
  let pending = catalogMemo.get(key);
  if (pending === undefined) {
    pending = build();
    // A failed fetch must not poison the memo for a long-lived server.
    pending.catch(() => catalogMemo.delete(key));
    catalogMemo.set(key, pending);
  }
  return pending;
}

/**
 * The model the POST names, from the one `proxy.message-websearch-model` value the proxy reads
 * too (start.ts):
 *   a configured value       -> resolved through the catalog's alias map here, as `agent start`
 *                               lands it for the proxy; sent as it is when the catalog cannot be read
 *   nothing configured       -> the `gpt-small` alias over the credential's catalog, the same pick
 *                               `agent start` lands (catalogModelPick); a fallback is said on stderr
 *                               as `agent start` says its own (reportCatalogLandings), and with no
 *                               catalog or nothing usable there is no model to send: an error names
 *                               the repair
 */
async function resolveWebSearchModel(
  configured: string | null,
  profile: Profile,
  token: string,
  pair: IdentityAndHost,
  fetchImpl?: Fetch,
): Promise<string> {
  const requested = configured ?? GPT_SMALL_ALIAS;
  let view: CatalogView;
  try {
    view = await memoizedCatalogView(profile, token, pair, fetchImpl);
  } catch (e) {
    const frame = (message: string) =>
      `could not resolve '${requested}' against the live catalog (${message})`;
    if (configured === null) {
      throw rethrown(e, (message) => `${frame(message)}; ${SEARCH_MODEL_REPAIR}`);
    }
    logger.warn(caught(e, (message) => `${frame(message)}; sending it as-is`));
    return configured;
  }

  if (configured !== null) return view.aliases[configured] ?? configured;

  const pick = catalogModelPick(view, GPT_SMALL_ALIAS, "responses");
  if (pick === null) {
    throw new Error(
      `${GPT_SMALL_ALIAS} has no match a Responses search can use in this credential's catalog, ` +
        `and nothing it lists fits; ${SEARCH_MODEL_REPAIR}`,
    );
  }
  if (pick.source === "fallback") {
    logger.info(
      `${GPT_SMALL_ALIAS} has no match a Responses search can use in this credential's catalog; searching with ${pick.model} (the cheapest Responses model it lists)`,
    );
  }
  return pick.model;
}

/**
 * The ONE extra rule over Credential: an env fallback (GH_TOKEN et al.) when the default slot has no
 * provider recorded at all, so a bare clone (`GH_TOKEN=... bin/agent profile mcp --serve`) works without
 * `agent auth`. A recorded-but-broken provider still errors instead of silently switching credentials.
 */
export function resolveWebSearchCredential(profile: Profile = null): string {
  const credential = new Credential(undefined, profile);
  const { token, reason } = credential.resolveWithReason();
  if (token !== null) return token;
  if (profile === null && credential.provider() === null) {
    const fromEnv = ghTokenFromEnv();
    if (fromEnv !== null) return fromEnv;
    throw new Error(`${reason} or set one of ${ghTokenEnvVarsList()}`);
  }
  throw new Error(reason);
}

export async function webSearch(query: string, opts: WebSearchOptions = {}): Promise<string> {
  const profile = opts.profile ?? null;
  const token = resolveWebSearchCredential(profile);
  // No fetch is injected in production, so a probe stays MEMOIZED: a cancelled tool call stops
  // WAITING for a cold probe while the probe runs on and fills its memo for the next call.
  // The User-Agent is deliberately VERSION-FREE: the versioned codexUserAgent lives in the codex
  // layer, which this module must not import. Identity and host come as one pair, the profile's
  // stored pair under the pin and literal (directRequestIdentity), and the catalog fetch below
  // reuses the host, so one host and one identity serve every request here.
  const config = new CopilotEnvConfig();
  const pair = await raceWithAbort(
    directRequestIdentity(profile, token, CODEX_EXEC_USER_AGENT, {
      fetchImpl: opts.fetchImpl,
      narrator: logger,
    }),
    opts.signal,
  );
  const { integrationId, apiBase } = pair;
  const clientHeaders = directClientHeaders(CODEX_EXEC_USER_AGENT, integrationId);
  const configured = opts.model ?? config.messageApiWebSearchModel(profile);
  const model = await raceWithAbort(
    resolveWebSearchModel(configured, profile, token, pair, opts.fetchImpl),
    opts.signal,
  );
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    ...clientHeaders,
  };
  const url = `${apiBase}/responses`;
  const fetchImpl: Fetch = opts.fetchImpl ?? defaultFetch;
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? WEB_SEARCH_TIMEOUT_MS);
  const res = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      stream: false,
      reasoning: { effort: "low" },
      tools: [{ type: "web_search" }],
      // Without this the model may answer from its own weights, and the tool's whole contract is
      // "the answer came from the live web".
      tool_choice: { type: "web_search" },
      instructions: SEARCH_INSTRUCTIONS,
      input: query,
    }),
    signal: opts.signal === undefined ? timeout : AbortSignal.any([timeout, opts.signal]),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    // The body lands in MCP error content (model context); a huge error page must not flood it.
    const capped = detail.length > 600 ? `${detail.slice(0, 600)}...` : detail;
    throw new Error(`POST ${url} returned ${res.status} ${res.statusText} ${capped}`.trim());
  }
  return parseResponsesOutput(await res.json());
}

/** The `output_text` parts of the body's `message` items, in order; `web_search_call` items and
 *  malformed entries are skipped. */
function outputTextParts(body: unknown): Record<string, unknown>[] {
  const output = isRecord(body) && Array.isArray(body.output) ? body.output : [];
  const parts: Record<string, unknown>[] = [];
  for (const item of output) {
    if (!isRecord(item) || item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (!isRecord(part) || part.type !== "output_text") continue;
      parts.push(part);
    }
  }
  return parts;
}

/** A `url_citation` annotation as its url and title ("" when it carries none); null for any other
 *  or malformed annotation. */
function citation(annotation: unknown): { url: string; title: string } | null {
  if (!isRecord(annotation) || annotation.type !== "url_citation") return null;
  if (typeof annotation.url !== "string" || annotation.url === "") return null;
  const title = typeof annotation.title === "string" ? annotation.title : "";
  return { url: annotation.url, title };
}

/** url -> title over every citation, the first title seen for a url kept. */
function citedSources(parts: readonly Record<string, unknown>[]): Map<string, string> {
  const sources = new Map<string, string>();
  for (const part of parts) {
    if (!Array.isArray(part.annotations)) continue;
    for (const annotation of part.annotations) {
      const cited = citation(annotation);
      if (cited === null || sources.has(cited.url)) continue;
      sources.set(cited.url, cited.title);
    }
  }
  return sources;
}

/** The no-answer error, naming the response status when it is not `completed`. */
function noAnswerError(body: unknown): Error {
  const status = isRecord(body) && typeof body.status === "string" ? body.status : null;
  const unfinished = status !== null && status !== "completed";
  return new Error(
    "the /responses body carried no answer text (no message output items)" +
      (unfinished ? ` - response status: ${status}` : ""),
  );
}

/** Exported for fixture tests. The `output` array carries `web_search_call` items (ignored) and
 *  `message` items whose `output_text` parts may carry `url_citation` annotations. */
export function parseResponsesOutput(body: unknown): string {
  const parts = outputTextParts(body);
  const texts: string[] = [];
  for (const part of parts) {
    if (typeof part.text === "string" && part.text.trim() !== "") texts.push(part.text);
  }
  const answer = texts.join("\n").trim();
  if (answer === "") throw noAnswerError(body);

  const sources = citedSources(parts);
  if (sources.size === 0) return answer;
  const lines = [...sources.entries()].map(([sourceUrl, title]) =>
    title === "" ? `- ${sourceUrl}` : `- ${title}: ${sourceUrl}`,
  );
  return `${answer}\n\nSources:\n${lines.join("\n")}`;
}
