// Discover every Claude model this credential can serve on /v1/messages, not just what /models
// advertises: Copilot serves some frontier models WITHOUT listing them in any identity's catalog, and
// the only machine-readable source is the allowlist its inference endpoints print when rejecting a
// gated model. Fully derived, no hand-kept model ids:
//   catalog   -> GET /models under the wiring's own identity
//   trigger   -> GET /models under the OTHER identities; an id they list that ours does not is the oracle's candidate
//   oracle    -> POST /responses with it; parse `Available models: [...]` from the 400 body
//   verify    -> a 1-token /v1/messages ping per extra under the EXACT headers the wiring bakes
//   1m probe  -> a >200k-token prompt; Copilot bills per REQUEST, so it costs the same as the ping
// Verdicts are identity-exact: meaningful only for the header set the consumer will actually send.

import { defaultFetch, type Fetch } from "../../lib/net/fetch.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { caught } from "../../lib/terminal/message.ts";
import { sha256Hex } from "../../lib/text/digest.ts";
import { isDue } from "../../lib/time/time.ts";
import { CODEX_IDENTITY_NAME } from "../../store/config_registry.ts";
import { CopilotEnvState, type ModelVerdict } from "../../store/env_state.ts";
import { PING_TIMEOUT_MS, RESPONSES_MIN_OUTPUT_TOKENS } from "../endpoint_smoke.ts";
import {
  type CatalogAnswers,
  catalogRequestKey,
  directClientHeaders,
  INTEGRATION_ID_HEADER,
  identityCandidates,
} from "../integration_identity.ts";
import type { IdentityCatalog } from "./model_list.ts";
import { type CatalogModel, ONE_M_SUFFIX, parseCatalogModels } from "./models.ts";
import { fetchModelCatalog } from "./models_fetch.ts";

/** Narration on stderr: a caller's stdout may be a listing. */
const logger = createStderrLogger();

/** Raw /models bodies, keyed per credential and identity: entitlements differ per account and host. */
const catalogs = new Map<string, unknown>();

/** oracleAllowlist's answer per candidate: the allowlist a rejection printed, or "servable" for a 2xx. */
const oracled = new Map<string, string[] | "servable">();

/** Ping verdicts with their time, so the TTL (isDue) can expire them; an "unknown" is never kept. */
const probed = new Map<string, { outcome: "yes" | "no"; atMs: number }>();

/** Test hook: the next discovery asks as a fresh process would. The three memos hold what this
 *  process already asked Copilot: a run on the fs overlay lands its store write nowhere, so the real
 *  run after it pays none of these again, and probes are kept one by one so a definitive small
 *  ping survives an inconclusive 1m probe. */
export function forgetDiscoveryAnswers(): void {
  catalogs.clear();
  oracled.clear();
  probed.clear();
}

/** The User-Agent segment of an answer's key: the family before the version (`codex_exec`,
 *  `antigravity`). Copilot keys its answers on the family, so a harness listing under its own
 *  User-Agent never inherits another's; a codex version bump must not re-bill every ping. */
function userAgentFamily(userAgent: string): string {
  return userAgent.split("/")[0] ?? userAgent;
}

/** The identity segment of an answer's key: the header's value, or for the set that sends none its
 *  own name, which the registry refuses as a pin, so no pinned identity can share a key with it. */
function identityKey(integrationId: string | null): string {
  return integrationId ?? CODEX_IDENTITY_NAME;
}

/** Above every 200k window, comfortably below the 1M prompt caps. */
const ONE_M_PROBE_TOKENS = 230_000;

/** How many gated candidates the oracle is asked before discovery gives up on an allowlist. */
const ORACLE_ATTEMPTS = 3;

/** The hex digits a verdict-cache key keeps of the host-and-token digest: six bytes, never the token. */
const CREDENTIAL_DIGEST_HEX = 12;

interface DiscoveryOptions {
  /** Test seam for EVERY request this module makes. */
  fetchImpl?: Fetch;

  /** Clock seam for the verdict-cache TTL. */
  nowMs?: () => number;

  /** The /models answers a survey of this run already holds: a request among them is not sent again. */
  surveyed?: CatalogAnswers;
}

interface DiscoveredClaudeModels {
  /** The wiring's own identity name: its integration id, or CODEX_IDENTITY_NAME for the header-less set. */
  identity: string;

  /** The raw /models body under the wiring's own identity (labels, windows). */
  catalogBody: unknown;

  /** Each candidate identity's /models answer, in probe order; a pinned identity outside them leads. */
  catalogs: IdentityCatalog[];

  /** Advertised catalog models plus the VERIFIED unadvertised extras. */
  models: CatalogModel[];

  /** The ids verified servable under the own identity that its catalog does not list (a subset of `models`). */
  unlisted: string[];
}

/** What every request of one discovery goes out with. */
interface DiscoveryWire {
  /** The test seam for EVERY request this module makes. */
  fetchImpl: Fetch;

  /** The host the wiring bakes (selectDirectIdentityAndHost). */
  apiBase: string;

  /** The credential's bearer. */
  token: string;

  /** The versioned codexUserAgent. */
  userAgent: string;

  /** The baked id; null = the default identity (no Copilot-Integration-Id header). */
  integrationId: string | null;

  /** identityKey(integrationId): the name the catalogs and verdicts are keyed by. */
  identity: string;

  /** The wiring's exact bytes plus the credential, for the POSTs (the GETs go through fetchModelCatalog, which adds the bearer). */
  headers: Record<string, string>;

  /** The verdict-cache key segment for the host and token: a short digest of both. */
  credential: string;

  /** DiscoveryOptions.surveyed: the survey's answers, when the caller holds a survey. */
  surveyed?: CatalogAnswers;
}

/**
 * `userAgent` MUST be the versioned codexUserAgent, `integrationId` the baked id (null = default), and
 * `apiBase` the host the wiring bakes (selectDirectIdentityAndHost): every request below goes there.
 * Throws only when the OWN-identity catalog fetch fails; a failing enrichment step keeps the catalog plus
 * every extra already verified under it.
 */
export async function discoverServableClaudeModels(
  token: string,
  userAgent: string,
  integrationId: string | null,
  apiBase: string,
  opts: DiscoveryOptions = {},
): Promise<DiscoveredClaudeModels> {
  const wire: DiscoveryWire = {
    fetchImpl: opts.fetchImpl ?? defaultFetch,
    apiBase,
    token,
    userAgent,
    integrationId,
    identity: identityKey(integrationId),
    headers: { ...directClientHeaders(userAgent, integrationId), Authorization: `Bearer ${token}` },
    credential: sha256Hex(`${apiBase}|${token}`).slice(0, CREDENTIAL_DIGEST_HEX),
    surveyed: opts.surveyed,
  };

  const catalogBody = await catalogUnder(wire, integrationId);
  const advertised = parseCatalogModels(catalogBody);
  const catalogs = await knownCatalogs(wire, catalogBody);
  const models = [...advertised];
  const unlisted: string[] = [];

  try {
    const extras = await oracleExtras(wire, advertised, catalogs);
    for (const id of extras.served) {
      // A non-Claude candidate the oracle's own capped completion served: servable under ours, no wire of ours to probe further.
      models.push({ id, is1m: false });
      unlisted.push(id);
    }
    const state = new CopilotEnvState();
    const now = opts.nowMs?.() ?? Date.now();
    for (const id of extras.toVerify) {
      // `agent profile models` and the Desktop wiring share the persisted verdicts, so a DEFINITIVE one costs its
      // billed ping once per model+identity+credential per day for sequential runs; overlapping runs each
      // probe. An inconclusive probe caches nothing (probeExtra), so it pings again on the next invocation.
      const key = `${wire.credential}|${userAgentFamily(wire.userAgent)}|${identityKey(integrationId)}|${id}`;
      let verdict = state.readModelVerdict(key);
      if (verdict === null || isDue(verdict.atMs, now)) {
        const probed = await probeExtra(wire, id, key, now);
        verdict = probed.verdict;
        if (probed.definitive) state.setModelVerdict(key, verdict);
      }
      if (verdict.servable) {
        models.push({ id, is1m: verdict.is1m });
        unlisted.push(id);
      }
    }
  } catch (e) {
    logger.warn(
      caught(
        e,
        (message) => `  model discovery: enrichment failed (${message}); using the catalog alone.`,
      ),
    );
  }
  return { identity: wire.identity, catalogBody, catalogs, models, unlisted };
}

/** The raw /models body under `integrationId` (the wiring's own, or another identity's for the
 *  trigger), fetched once per credential and identity in this process; a failure throws with the
 *  status (a 2xx that is not the catalog envelope, or a network error, throws its own) and is not
 *  remembered. A survey's answer to the identical request is read as the fetch's own. */
async function catalogUnder(wire: DiscoveryWire, integrationId: string | null): Promise<unknown> {
  const key = `${wire.credential}|${userAgentFamily(wire.userAgent)}|${identityKey(integrationId)}`;
  if (catalogs.has(key)) return catalogs.get(key);
  const headers = directClientHeaders(wire.userAgent, integrationId);
  const got =
    wire.surveyed?.get(catalogRequestKey(wire.token, wire.apiBase, headers)) ??
    (await fetchModelCatalog({
      host: wire.apiBase,
      token: wire.token,
      headers,
      fetchImpl: wire.fetchImpl,
    }));
  switch (got.kind) {
    case "ok":
      if (got.models === null) {
        throw new Error(`GET ${wire.apiBase}/models returned no catalog envelope`);
      }
      catalogs.set(key, got.body);
      return got.body;
    case "http":
      throw new Error(`GET ${wire.apiBase}/models returned ${got.status}`);
    default:
      throw got.error;
  }
}

/** The oracle's answer for `candidate`, asked once per credential and identity in this process:
 *  the allowlist, "servable", null for an error shape not understood (not kept), or "failed" when
 *  the ask itself failed (narrated, not kept). */
async function oracleAnswerFor(
  wire: DiscoveryWire,
  candidate: string,
): Promise<string[] | "servable" | null | "failed"> {
  const key = `${wire.credential}|${userAgentFamily(wire.userAgent)}|${wire.identity}|${candidate}`;
  const known = oracled.get(key);
  if (known !== undefined) return known;

  let asked: string[] | "servable" | null;
  try {
    asked = await oracleAllowlist(wire, candidate);
  } catch (e) {
    logger.warn(caught(e, (message) => `  model discovery: the oracle ask failed (${message}).`));
    return "failed";
  }
  if (asked !== null) oracled.set(key, asked);
  return asked;
}

/** What the oracle learned about the sibling-only candidates: `served`, the non-Claude candidates
 *  whose own completion answered 200 (the 200 is their proof); `toVerify`, the Claude ids to ping on
 *  their own wire: a served Claude candidate (its 200 was /responses, and the 1m probe is still
 *  owed) and the ids the first allowlist names that ours does not list. An ask that fails ends the
 *  asking and keeps what the earlier ones proved; an error shape not understood proves nothing. */
async function oracleExtras(
  wire: DiscoveryWire,
  advertised: CatalogModel[],
  catalogs: IdentityCatalog[],
): Promise<{ served: string[]; toVerify: string[] }> {
  const ownIds = new Set(advertised.map((m) => m.id));
  const candidates = siblingOnlyIds(catalogs, wire.identity, ownIds);
  const served: string[] = [];
  const toVerify: string[] = [];
  const noteClaude = (id: string): void => {
    if (id.startsWith("claude-") && !toVerify.includes(id)) toVerify.push(id);
  };
  for (const candidate of candidates.slice(0, ORACLE_ATTEMPTS)) {
    const answer = await oracleAnswerFor(wire, candidate);
    if (answer === "failed") break;
    if (answer === null) continue;
    if (answer === "servable") {
      if (candidate.startsWith("claude-")) noteClaude(candidate);
      else served.push(candidate);
      continue;
    }
    for (const id of answer) {
      if (!id.endsWith(ONE_M_SUFFIX) && !ownIds.has(id)) noteClaude(id);
    }
    break;
  }
  return { served, toVerify };
}

/** Every candidate identity's /models answer, the own one (already fetched) in its probe slot and
 *  a pinned identity outside the candidates leading. A sibling whose fetch fails is narrated and
 *  kept as unanswered, so a listing can tell "lists nothing" from "never answered". */
async function knownCatalogs(wire: DiscoveryWire, ownBody: unknown): Promise<IdentityCatalog[]> {
  const candidateIds = identityCandidates(wire.userAgent).map(
    (candidate) => candidate.headers[INTEGRATION_ID_HEADER] ?? null,
  );
  const ids = candidateIds.includes(wire.integrationId)
    ? candidateIds
    : [wire.integrationId, ...candidateIds];
  const catalogs: IdentityCatalog[] = [];
  for (const id of ids) {
    const identity = identityKey(id);
    if (id === wire.integrationId) {
      catalogs.push({ identity, kind: "catalog", body: ownBody });
      continue;
    }
    try {
      catalogs.push({ identity, kind: "catalog", body: await catalogUnder(wire, id) });
    } catch (e) {
      logger.warn(caught(e, (message) => `  the ${identity} catalog gave no answer (${message}).`));
      catalogs.push({ identity, kind: "unanswered" });
    }
  }
  return catalogs;
}

/** The ids the sibling catalogs list that the wiring's own does not: the oracle's candidates, any
 *  one of which makes it print its allowlist. First seen first, no duplicates. */
function siblingOnlyIds(
  catalogs: IdentityCatalog[],
  own: string,
  ownIds: ReadonlySet<string>,
): string[] {
  const candidates: string[] = [];
  for (const catalog of catalogs) {
    if (catalog.identity === own || catalog.kind !== "catalog") continue;
    for (const model of parseCatalogModels(catalog.body)) {
      if (!ownIds.has(model.id) && !candidates.includes(model.id)) candidates.push(model.id);
    }
  }
  return candidates;
}

/** The allowlist the rejection printed; "servable" for a 2xx (the id turned out servable, and
 *  max_output_tokens caps the accident at the wire's floor); null for an unrecognized error
 *  shape. */
async function oracleAllowlist(
  wire: DiscoveryWire,
  gatedId: string,
): Promise<string[] | "servable" | null> {
  const res = await wire.fetchImpl(`${wire.apiBase}/responses`, {
    method: "POST",
    headers: { ...wire.headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: gatedId,
      input: "x",
      stream: false,
      max_output_tokens: RESPONSES_MIN_OUTPUT_TOKENS,
    }),
    signal: AbortSignal.timeout(PING_TIMEOUT_MS),
  });
  const text = await res.text();
  if (res.ok) return "servable";
  const match = text.match(/Available models: \[([^\]]*)\]/);
  if (match === null || match[1] === undefined) return null;
  const ids = match[1].split(/\s+/).filter((id) => id !== "");
  return ids.length > 0 ? ids : null;
}

/** A fresh probe of one extra: the small ping, then the 1m probe when it answered. `definitive`
 *  is false when either came back "unknown" (a timeout / 429 / 5xx), and only a definitive verdict
 *  may be cached: an inconclusive one must not wedge a servable model out (or in) for a whole TTL
 *  window, so it is used once (servable while the ping answered, never 1m) and probed again next time. */
async function probeExtra(
  wire: DiscoveryWire,
  id: string,
  key: string,
  now: number,
): Promise<{ verdict: ModelVerdict; definitive: boolean }> {
  const ping = await probeOnce(`${key}|ping`, now, () => pingModel(wire, id, "x"));
  let oneM: ProbeOutcome = "no";
  if (ping.outcome === "yes") {
    const probe = await probeOnce(`${key}|1m`, now, () =>
      pingModel(wire, id, "x ".repeat(ONE_M_PROBE_TOKENS)),
    );
    oneM = probe.outcome;
  }
  return {
    verdict: { servable: ping.outcome === "yes", is1m: oneM === "yes", atMs: ping.atMs },
    definitive: ping.outcome !== "unknown" && oneM !== "unknown",
  };
}

/** One probe's outcome, taken once per process while it holds (the verdict TTL); "unknown" is never
 *  kept, so the next run probes again. */
async function probeOnce(
  key: string,
  now: number,
  probe: () => Promise<ProbeOutcome>,
): Promise<{ outcome: ProbeOutcome; atMs: number }> {
  const known = probed.get(key);
  if (known !== undefined && !isDue(known.atMs, now)) return known;
  const outcome = await probe();
  if (outcome !== "unknown") probed.set(key, { outcome, atMs: now });
  return { outcome, atMs: now };
}

/** DEFINITIVE outcomes only; "unknown" is never cached. The oversized-prompt variant doubles as the 1M probe.
 *    200            -> yes
 *    400            -> no: the model-level rejection class for our fixed request shape (unsupported model, exceeded prompt cap)
 *    anything else  -> unknown (another 2xx, auth, rate-limit, 5xx, network, timeout) */
type ProbeOutcome = "yes" | "no" | "unknown";

async function pingModel(
  wire: DiscoveryWire,
  model: string,
  content: string,
): Promise<ProbeOutcome> {
  try {
    const res = await wire.fetchImpl(`${wire.apiBase}/v1/messages`, {
      method: "POST",
      headers: {
        ...wire.headers,
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: model,
        max_tokens: 1,
        messages: [{ role: "user", content: content }],
      }),
      signal: AbortSignal.timeout(PING_TIMEOUT_MS),
    });
    // Drained so a keep-alive socket is reusable; the verdict is the status alone.
    await res.text().catch(() => "");
    if (res.status === 200) return "yes";
    return res.status === 400 ? "no" : "unknown";
  } catch {
    return "unknown";
  }
}
