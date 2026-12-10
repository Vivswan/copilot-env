// Copilot's inference hosts gate each request on a client identity, and which identities accept
// which credential class is undocumented server behavior that has changed over time. So instead of
// per-token-shape rules we PROBE an ordered candidate list (GET /models, first 2xx wins) on the host
// the result is USED on. An identity is a HEADER SET, not an id: the `User-Agent` and the
// `Copilot-Integration-Id` (or its absence) decide together what the host serves. ONE identity per
// credential serves every mode: the Direct configs bake it, and the daemon's client-headers preload
// applies the same set to the proxy's upstream requests, so both see one catalog.
// Verified July 2026, on individual AND enterprise-plan seats:
//   fine-grained PAT under `vscode-chat`            -> 400 "Personal Access Tokens are not supported for this endpoint"
//   fine-grained PAT under `copilot-developer-cli`  -> accepted
//   `gho_` OAuth token under either                 -> accepted
//   any PAT at the editor token exchange            -> 403, so a passthrough token lives or dies by this header alone
// Verified September 2026 (the catalog is gated on the PAIR):
//   codex_exec UA, no id                            -> 50 models, Fable included
//   codex_exec UA with any id                       -> 33-41 models, no Fable
//   the proxy's own editor UA, with or without id   -> 40-41 models, no Fable
import { consola } from "consola";
import { errMessage } from "../lib/errors/error.ts";
import { defaultFetch, type Fetch } from "../lib/net/fetch.ts";
import { isLoopbackHostname } from "../lib/net/loopback.ts";
import { COPILOT_ENV_USER_AGENT } from "../lib/net/user_agent.ts";
import { narrationMuted } from "../lib/terminal/logger.ts";
import { isRecord } from "../lib/text/json.ts";
import { CODEX_IDENTITY_NAME } from "../store/config_registry.ts";
import type { StoredDirectPair } from "../store/env_state.ts";
import type { ModelListEntry } from "./models/model_list.ts";
import { fetchModelCatalog, type ModelCatalogOutcome } from "./models/models_fetch.ts";

/** The gating header. Its VALUES below are external contracts: never rename. */
export const INTEGRATION_ID_HEADER = "Copilot-Integration-Id";

/** VS Code Chat's identity and copilot-api's former default: the last candidate; discovery reads its catalog. */
export const VSCODE_CHAT_INTEGRATION_ID = "vscode-chat";

/** GitHub Copilot CLI's identity, the one verified to accept fine-grained PATs. */
export const COPILOT_CLI_INTEGRATION_ID = "copilot-developer-cli";

/** Tried after the CLI one; accepts PATs on some plans. */
export const COPILOT_SANDBOX_INTEGRATION_ID = "copilot-developer-sandbox";

/** ONE spelling for codexUserAgent (codex layer, appends `/<version>`) and the version-free web-search client. */
export const CODEX_EXEC_USER_AGENT = "codex_exec";

/** Where the account's designated API base is discovered (best-effort). */
export const COPILOT_USER_URL = "https://api.github.com/copilot_internal/user";

/** The generic host, what `host auto` lands on unless it is blocked for the credential. */
export const DEFAULT_COPILOT_API_BASE = "https://api.githubcopilot.com";

/** The base-URL SHAPE of a Direct wiring: an https origin, whatever the host. Detection keys on
 *  copilot-env's own markers (the managed helper, provider name, auth shape) plus this shape, never
 *  on a host list, so a wiring baked for a past plan host or literal stays ours and a rewire moves
 *  it from the slot's stored pair (resolveDirectWiring, src/harness/wiring/direct.ts). */
export function isDirectBaseUrl(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  // The same origin-only shape the `host` validator enforces: a path, query, or userinfo
  // is some other API, and a loopback https origin is nobody's Copilot host.
  return (
    parsed.protocol === "https:" &&
    !isLoopbackHostname(parsed.hostname) &&
    (parsed.pathname === "/" || parsed.pathname === "") &&
    parsed.search === "" &&
    parsed.hash === "" &&
    parsed.username === "" &&
    parsed.password === ""
  );
}

const PROBE_TIMEOUT_MS = 5000;

// A module-level seam, not only a per-call arg, so command entry points reached through many layers
// (runClaude, applyCodexConfig, agent start) stay hermetic in tests without threading a dep through every one.
let defaultProbeFetch: Fetch = defaultFetch;

/** Test hook. Clears the memos so a new fetch is actually exercised. */
export function setIntegrationProbeFetch(fetchImpl: Fetch | null): void {
  defaultProbeFetch = fetchImpl ?? defaultFetch;
  clearMemos();
}

export interface IntegrationIdentity {
  /** The id header's value, or CODEX_IDENTITY_NAME for the set that sends none. */
  name: string;

  /** Authorization is added by callers. */
  headers: Record<string, string>;
}

/** The header set a Direct agent bakes for `id`, through THE single builder. */
export function directIdentity(userAgent: string, id: string): IntegrationIdentity {
  return { name: id, headers: directClientHeaders(userAgent, id) };
}

/**
 * THE single builder: the probe candidates and every writer that applies the result (Codex `http_headers`,
 * Claude ANTHROPIC_CUSTOM_HEADERS, the /responses web-search client, the daemon's client-headers
 * preload through daemonClientHeaders, src/proxy/launch_credential.ts) go through it, so the probe can never validate a header set
 * nothing actually sends. The id is omitted when null: that absence, beside the codex User-Agent, IS
 * the codex identity (the file header's catalog facts). A null User-Agent omits that header too, for
 * a CLI that sends its own and takes no override (grok's `extra_headers`).
 */
export function directClientHeaders(
  userAgent: string | null,
  integrationId?: string | null,
): Record<string, string> {
  const headers: Record<string, string> = { "Openai-Intent": "conversation-edits" };
  if (userAgent !== null) headers["User-Agent"] = userAgent;
  if (integrationId) headers[INTEGRATION_ID_HEADER] = integrationId;
  return headers;
}

/** The ids a `Copilot-Integration-Id` header forms, in probe order (identityCandidates says why). */
const HEADER_FORMED_INTEGRATION_IDS: readonly [string, ...string[]] = [
  COPILOT_CLI_INTEGRATION_ID,
  COPILOT_SANDBOX_INTEGRATION_ID,
  VSCODE_CHAT_INTEGRATION_ID,
];

/**
 * THE candidate list, one for every mode, in probe order: the codex identity (no id header) first,
 * the set the widest catalog was verified under; then the CLI and sandbox ids that accept
 * credentials the codex set refuses (a fine-grained PAT); then copilot-api's former default (its
 * upstream default before the daemon's client-headers preload), for a credential the others
 * reject, whose catalog discovery consults for unadvertised models. The order is fixed: a later
 * candidate is reached only once every earlier one answered without a 2xx. `userAgent` is a
 * parameter because this module must not import the codex layer: callers pass the detected
 * codexUserAgent() or the version-free CODEX_EXEC_USER_AGENT (web_search.ts).
 */
export function identityCandidates(
  userAgent: string,
): [IntegrationIdentity, ...IntegrationIdentity[]] {
  return [
    { name: CODEX_IDENTITY_NAME, headers: directClientHeaders(userAgent) },
    ...headerFormedIdentityCandidates(userAgent),
  ];
}

/**
 * The candidates a header forms, under `userAgent`, in the same order: the list for a harness
 * that sends a User-Agent of its own (grok's `grok-shell`), which the codex identity's set does
 * not include, since that set IS the codex_exec User-Agent with no id and a CLI that cannot send
 * that User-Agent cannot form it. Verified December 2026 on a seat gating the catalog on the pair:
 *   grok-shell UA, no id               -> 7 models, none on /chat/completions
 *   grok-shell UA, copilot-developer-cli -> 49 models, 12 on /chat/completions
 */
export function headerFormedIdentityCandidates(
  userAgent: string,
): [IntegrationIdentity, ...IntegrationIdentity[]] {
  const [first, ...rest] = HEADER_FORMED_INTEGRATION_IDS;
  return [directIdentity(userAgent, first), ...rest.map((id) => directIdentity(userAgent, id))];
}

/** What a pin of `id` sends, for the pin's pre-check: the one header set every mode sends. */
export function pinnedIdentityCandidates(id: string, userAgent: string): IntegrationIdentity[] {
  return [directIdentity(userAgent, id)];
}

function bakedIntegrationId(identity: IntegrationIdentity): string | null {
  return identity.headers[INTEGRATION_ID_HEADER] ?? null;
}

interface IdentityProbeOutcome {
  /** The candidate's `IntegrationIdentity.name`: an id, or CODEX_IDENTITY_NAME for the set that sends none. */
  name: string;

  /** "ok", an HTTP rejection ("400 <body snippet>"), or a network error message. */
  detail: string;
}

/** The probe's verdict; an inconclusive run keeps the caller on the default rather than failing
 *  hard on a flaky network. */
interface IdentityProbeResult {
  /** The first candidate accepted (a 2xx); null when every one was refused or the chain was inconclusive. */
  identity: IntegrationIdentity | null;

  /** false when a network error or an ambiguous status left the run inconclusive (callers keep the default). */
  conclusive: boolean;

  /** The host probed (`IdentityProbeDeps.apiBase`), echoed so a refusal names it. */
  apiBase: string;

  /** In probe order. */
  outcomes: IdentityProbeOutcome[];
}

interface IdentityProbeDeps {
  /** Test seam; injected I/O bypasses the answer memo (memoizable). */
  fetchImpl?: Fetch;

  /** Per request; absent = PROBE_TIMEOUT_MS, and a value given bypasses the memo too (memoizable). */
  timeoutMs?: number;

  /** A caller deadline over the WHOLE probe chain, combined with each request's own timeout. */
  signal?: AbortSignal;

  /** The host the verdict is used on, always the caller's: selectDirectIdentityAndHost owns the host question. */
  apiBase: string;
}

function requestSignal(timeoutMs: number, deadline: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return deadline === undefined ? timeout : AbortSignal.any([deadline, timeout]);
}

/** Error bodies can be huge. */
function truncate(text: string, max = 160): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max)}...` : line;
}

/**
 * The account's designated host, read by the survey (its "designated" column) and by the `auto` host
 * rule once the generic host is blocked. `inconclusive` marks a TRANSIENT lookup failure: the survey
 * shows that column as unknown rather than "the same", since the fallback returned here may not be
 * where this credential is served.
 */
async function accountApiBase(
  token: string,
  fetchImpl: Fetch,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<{ apiBase: string; inconclusive: boolean }> {
  try {
    const res = await fetchImpl(COPILOT_USER_URL, {
      headers: {
        Authorization: `token ${token}`,
        "User-Agent": COPILOT_ENV_USER_AGENT,
      },
      signal: requestSignal(timeoutMs, signal),
    });
    if (!res.ok) {
      // A definitive status (401, a bad token) just means "no custom host"; a transient one leaves the
      // real host unknown.
      return {
        apiBase: DEFAULT_COPILOT_API_BASE,
        inconclusive: !isDefinitiveRejection(res.status),
      };
    }
    const body: unknown = await res.json();
    const endpoints = isRecord(body) ? body.endpoints : undefined;
    const api = isRecord(endpoints) ? endpoints.api : undefined;
    // The origin alone, so the value compares with the `host` literal and a baked base URL.
    const apiBase =
      typeof api === "string" && api.startsWith("https://") && URL.canParse(api)
        ? new URL(api).origin
        : DEFAULT_COPILOT_API_BASE;
    return { apiBase, inconclusive: false };
  } catch {
    return { apiBase: DEFAULT_COPILOT_API_BASE, inconclusive: true };
  }
}

/** Only 400 (the verified "Personal Access Tokens are not supported" identity rejection) and 401 (invalid
 *  token) qualify; 403/404/408/429/5xx read inconclusive so a policy blip, an outage, or rate limiting
 *  degrades to the default identity instead of throwing. */
function isDefinitiveRejection(status: number): boolean {
  return status === 400 || status === 401;
}

export type IdentityVerdict =
  /** `models` is the /models catalog under this identity, by the one parse every listing shares
   *  (parseModelList: id-less entries dropped, duplicate ids merged, id order), null when the
   *  2xx body was not the catalog shape; the identity view counts it and lists its rows. */
  | { kind: "accepted"; models: ModelListEntry[] | null }
  /** A definitive 400/401, as `<status> <body snippet>`. */
  | { kind: "rejected"; detail: string }
  /** A network error (`status` null) or a non-definitive status: the identity may still work. The
   *  host rule reads `status` (genericHostBlockedBy), so the same probe answers both questions. */
  | { kind: "inconclusive"; detail: string; status: number | null };

/** THE one "blocked host" rule (`host auto`): a status the credential could never draw for
 *  an identity reason. 403, 404, and 5xx mean the account is served elsewhere; 2xx serves, 400 is an
 *  identity rejection and 401 a bad token (identical on every host), and a transient 408 or 429
 *  says nothing about the host. A network-level failure counts as blocked at the call site. */
function genericHostBlockedBy(status: number): boolean {
  return status === 403 || status === 404 || status >= 500;
}

// One answer per (token, host, header set) for the process's life, so a table and a selection never disagree.
const answerMemo = new Map<string, Promise<ModelCatalogOutcome>>();

/** The memos derived from these answers elsewhere (a harness's resolved identity, src/harness/wiring/direct.ts), cleared with this module's own so a test that swaps the fetch starts them afresh too. */
const DERIVED_MEMOS: (() => void)[] = [];

/** Registers a memo derived from the probe's answers, cleared whenever this module's are. */
export function registerProbeMemo(clear: () => void): void {
  DERIVED_MEMOS.push(clear);
}

function clearMemos(): void {
  hostMemo.clear();
  answerMemo.clear();
  for (const clear of DERIVED_MEMOS) clear();
}

/** THE key of one GET /models request: its bearer, its host, and its header set as THE builder
 *  spells it (directClientHeaders). The memo, a survey's answers, and discovery's read of them
 *  share it, so an answer stands in for the identical request and no other. */
export function catalogRequestKey(
  token: string,
  apiBase: string,
  headers: Record<string, string>,
): string {
  return JSON.stringify([token, apiBase, headers]);
}

/** Whether a probe's deps are the production ones, so its answers may be memoized. Injected I/O
 *  bypasses every memo: a memo is keyed on inputs only, so two stubs sharing a (token, headers)
 *  pair would collide. So does a caller deadline: an aborted probe must not be memoized as this
 *  process's verdict. */
function memoizable(deps: Pick<IdentityProbeDeps, "fetchImpl" | "timeoutMs" | "signal">): boolean {
  return deps.fetchImpl === undefined && deps.timeoutMs === undefined && deps.signal === undefined;
}

/** `<status> <body snippet>` for a rejection, `network error: <reason>` otherwise. */
function failureDetail(
  outcome: Exclude<ModelCatalogOutcome, { kind: "ok" | "unparsable" }>,
): string {
  return truncate(
    outcome.kind === "http"
      ? `${outcome.status} ${outcome.body}`
      : `network error: ${errMessage(outcome.error)}`,
  );
}

/** What every candidate's GET /models goes out with, resolved once per probe, survey, or host rule
 *  from its deps; `memoize` is memoizable(deps), so injected I/O and a caller deadline bypass the
 *  answer memo. */
interface CandidateProbe {
  token: string;
  fetchImpl: Fetch;
  timeoutMs: number;
  signal: AbortSignal | undefined;
  memoize: boolean;
}

function candidateProbe(
  token: string,
  deps: Pick<IdentityProbeDeps, "fetchImpl" | "timeoutMs" | "signal">,
): CandidateProbe {
  return {
    token,
    fetchImpl: deps.fetchImpl ?? defaultProbeFetch,
    timeoutMs: deps.timeoutMs ?? PROBE_TIMEOUT_MS,
    signal: deps.signal,
    memoize: memoizable(deps),
  };
}

/** One GET /models under one identity on `apiBase`, as it answered; never throws.
 *
 *  The memo holds one answer per (token, host, header set) in a process, shared by the survey, the
 *  selectors, and the host rule: the table `agent profile identity` prints and a selection in the
 *  same process come from the SAME responses, so a status that flips between two request rounds
 *  cannot show an accepted cell beside a refusal.
 *
 *  Process-lifetime and never invalidated: a CLI invocation ends in seconds, while the MCP server
 *  (src/mcp/server.ts, reached through web_search.ts) keeps its answers until the transport closes. */
function askCandidate(
  candidate: IntegrationIdentity,
  apiBase: string,
  probe: CandidateProbe,
): Promise<ModelCatalogOutcome> {
  const request = (): Promise<ModelCatalogOutcome> =>
    fetchModelCatalog({
      host: apiBase,
      token: probe.token,
      headers: candidate.headers,
      fetchImpl: probe.fetchImpl,
      timeoutMs: probe.timeoutMs,
      signal: probe.signal,
    });
  if (!probe.memoize) return request();
  const key = catalogRequestKey(probe.token, apiBase, candidate.headers);
  return answerMemo.getOrInsertComputed(key, request);
}

/** The verdict an answer carries. Acceptance is the status alone, as it always has been: a 2xx
 *  whose body is not the catalog counts as accepted with no size. */
function catalogVerdict(got: ModelCatalogOutcome): IdentityVerdict {
  switch (got.kind) {
    case "ok":
      return { kind: "accepted", models: got.models };
    case "unparsable":
      return { kind: "accepted", models: null };
    case "http":
      return isDefinitiveRejection(got.status)
        ? { kind: "rejected", detail: failureDetail(got) }
        : { kind: "inconclusive", detail: failureDetail(got), status: got.status };
    case "network":
      return { kind: "inconclusive", detail: failureDetail(got), status: null };
  }
}

/** The verdict of `candidate` on `apiBase`, from the one answer every reader shares (askCandidate). */
async function probeCandidate(
  candidate: IntegrationIdentity,
  apiBase: string,
  probe: CandidateProbe,
): Promise<IdentityVerdict> {
  return catalogVerdict(await askCandidate(candidate, apiBase, probe));
}

/** Never throws; `conclusive` marks a verdict worth acting on, and it has two shapes.
 *
 *  a candidate accepted                                        -> identity set, conclusive
 *  every candidate rejected 400/401                            -> identity null, conclusive
 *  a candidate 403/404/408/429/5xx/network error               -> identity null, inconclusive
 */
export async function probeIntegrationIdentity(
  token: string,
  candidates: readonly IntegrationIdentity[],
  deps: IdentityProbeDeps,
): Promise<IdentityProbeResult> {
  const probe = candidateProbe(token, deps);
  const { apiBase } = deps;
  const outcomes: IdentityProbeOutcome[] = [];
  let sawInconclusive = false;
  for (const candidate of candidates) {
    const verdict = await probeCandidate(candidate, apiBase, probe);
    if (verdict.kind === "accepted") {
      outcomes.push({ name: candidate.name, detail: "ok" });
      return { identity: candidate, conclusive: true, apiBase, outcomes };
    }
    if (verdict.kind === "inconclusive") sawInconclusive = true;
    outcomes.push({ name: candidate.name, detail: verdict.detail });
  }
  return { identity: null, conclusive: !sawInconclusive, apiBase, outcomes };
}

/** Why a host is a survey column. */
export type SurveyHostRole = "generic" | "designated" | "configured";

export interface IdentityHostSurvey {
  /** The API base actually probed. */
  apiBase: string;

  /** Why the host is a column: the generic host always is, the others only when they differ from it. */
  role: SurveyHostRole;

  /** In candidate order; every candidate is probed, an acceptance stops nothing. */
  verdicts: { name: string; verdict: IdentityVerdict }[];
}

export interface IdentitySurvey {
  /** The generic host, then the account's designated host if it differs, then the `host` literal if unlike both. */
  hosts: IdentityHostSurvey[];

  /** The designated-host lookup failed transiently, so that column is missing, not "the same". */
  designatedUnknown: boolean;
}

interface IdentitySurveyDeps extends Omit<IdentityProbeDeps, "apiBase"> {
  /** The `host` literal, or null for `auto`. */
  configuredHost?: string | null;
}

/** The answer to each GET /models a survey sent, under its request (catalogRequestKey): a
 *  catalog, a refusal, or a failure. A verdict keeps a catalog's parsed rows; a reader that needs
 *  the body whole (discovery) takes the answer from here and sends none of those requests again. */
export type CatalogAnswers = ReadonlyMap<string, ModelCatalogOutcome>;

/** A survey beside the answers its verdicts were read from. */
interface SurveyedIdentities {
  /** The verdict of every candidate on every host that matters. */
  survey: IdentitySurvey;

  /** The answer behind each of those verdicts. */
  answers: CatalogAnswers;
}

/** The full picture behind the first-accepted probe: every candidate on every host that matters,
 *  concurrently, with each answer kept whole. Never throws. */
export async function surveyIdentityCatalogs(
  token: string,
  candidates: readonly IntegrationIdentity[],
  deps: IdentitySurveyDeps = {},
): Promise<SurveyedIdentities> {
  const probe = candidateProbe(token, deps);
  const answers = new Map<string, ModelCatalogOutcome>();
  const surveyHost = async (apiBase: string, role: SurveyHostRole): Promise<IdentityHostSurvey> => {
    const verdicts = await Promise.all(
      candidates.map(async (candidate) => {
        const got = await askCandidate(candidate, apiBase, probe);
        answers.set(catalogRequestKey(token, apiBase, candidate.headers), got);
        return { name: candidate.name, verdict: catalogVerdict(got) };
      }),
    );
    return { apiBase, role, verdicts };
  };
  const designated = await accountApiBase(token, probe.fetchImpl, probe.timeoutMs, deps.signal);
  const hosts: { apiBase: string; role: SurveyHostRole }[] = [
    { apiBase: DEFAULT_COPILOT_API_BASE, role: "generic" },
  ];
  if (designated.apiBase !== DEFAULT_COPILOT_API_BASE) {
    hosts.push({ apiBase: designated.apiBase, role: "designated" });
  }
  const configured = deps.configuredHost ?? null;
  if (configured !== null && !hosts.some((h) => h.apiBase === configured)) {
    hosts.push({ apiBase: configured, role: "configured" });
  }
  const survey: IdentitySurvey = {
    hosts: await Promise.all(hosts.map((h) => surveyHost(h.apiBase, h.role))),
    designatedUnknown: designated.inconclusive,
  };
  return { survey, answers };
}

/** The verdicts of surveyIdentityCatalogs alone, for a caller that reads no catalog body. */
export async function surveyIntegrationIdentities(
  token: string,
  candidates: readonly IntegrationIdentity[],
  deps: IdentitySurveyDeps = {},
): Promise<IdentitySurvey> {
  return (await surveyIdentityCatalogs(token, candidates, deps)).survey;
}

/** The generic host's answer under the caller's identity, read by genericHostBlockedBy. */
type HostProbe = { kind: "kept" } | { kind: "blocked"; detail: string };

/** The SAME memoized answer the survey and the identity selection read (askCandidate), judged as
 *  the host rule: one request per (token, host, header set) in a process, so the table and the host
 *  verdict can never come from different answers. */
async function probeGenericHost(
  token: string,
  headers: Record<string, string>,
  deps: Omit<IdentityProbeDeps, "apiBase">,
): Promise<HostProbe> {
  const verdict = await probeCandidate(
    { name: headers[INTEGRATION_ID_HEADER] ?? CODEX_IDENTITY_NAME, headers },
    DEFAULT_COPILOT_API_BASE,
    candidateProbe(token, deps),
  );
  if (verdict.kind !== "inconclusive") return { kind: "kept" };
  const blocked = verdict.status === null || genericHostBlockedBy(verdict.status);
  return blocked ? { kind: "blocked", detail: verdict.detail } : { kind: "kept" };
}

/** Where the host resolver narrates a non-default answer; consola instances and stderr loggers fit. */
export interface HostNarrator {
  info: (message: string) => void;
}

interface ResolveHostOptions extends Omit<IdentityProbeDeps, "apiBase"> {
  /** The `host` literal: returned as-is, nothing probed. Null = `auto`. */
  literal?: string | null;

  /** Callers whose stdout is a contract pass a stderr logger. */
  narrator?: HostNarrator;
}

// One `host auto` answer, and one narration of it, per (token, identity) in a process (memoizable).
// The narration is the first caller's that is not muted (an import's preview is), so the real run
// after a muted one still says it.
interface HostAnswer {
  resolved: Promise<{ apiBase: string; note: string | null }>;
  said: boolean;
}

const hostMemo = new Map<string, HostAnswer>();

/**
 * Module-private, like the identity step below: only selectDirectIdentityAndHost may call it, so
 * no consumer can select an identity on one host and send to another. `headers` is the identity's
 * header set the caller will send, so it must be resolved before this.
 */
async function resolveCopilotHost(
  token: string | null,
  headers: Record<string, string>,
  opts: ResolveHostOptions = {},
): Promise<string> {
  const { literal = null, narrator = consola, ...deps } = opts;
  if (literal !== null) return literal;
  if (token === null) return DEFAULT_COPILOT_API_BASE;
  const memoize = memoizable(deps);
  const key = JSON.stringify([token, headers]);
  const cached = memoize ? hostMemo.get(key) : undefined;
  const answer = cached ?? { resolved: resolveAutoHost(token, headers, deps), said: false };
  if (memoize && cached === undefined) hostMemo.set(key, answer);
  const { apiBase, note } = await answer.resolved;
  if (note !== null && !answer.said) {
    answer.said = !narrationMuted();
    narrator.info(note);
  }
  return apiBase;
}

async function resolveAutoHost(
  token: string,
  headers: Record<string, string>,
  deps: Omit<IdentityProbeDeps, "apiBase">,
): Promise<{ apiBase: string; note: string | null }> {
  const fetchImpl = deps.fetchImpl ?? defaultProbeFetch;
  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS;
  const generic = await probeGenericHost(token, headers, deps);
  if (generic.kind === "kept") return { apiBase: DEFAULT_COPILOT_API_BASE, note: null };
  const designated = await accountApiBase(token, fetchImpl, timeoutMs, deps.signal);
  const genericHost = new URL(DEFAULT_COPILOT_API_BASE).host;
  const note =
    designated.apiBase === DEFAULT_COPILOT_API_BASE
      ? `Copilot API host: ${genericHost} answered ${generic.detail} and the account host lookup ` +
        "gave no other host; staying on it."
      : `Copilot API host: ${designated.apiBase} (${genericHost} answered ${generic.detail}).`;
  return { apiBase: designated.apiBase, note };
}

/** Test hook. */
export function resetIntegrationIdentityCache(): void {
  clearMemos();
}

function identityRejectionHints(): string[] {
  return [
    "a fine-grained PAT needs the 'Copilot Requests' permission (repo-less, on your personal account)",
    "classic PATs and PATs on accounts without a Copilot seat are rejected outright",
    "run `agent auth` to switch to a gh-cli login or the Copilot device flow, which always work",
  ];
}

interface ResolveIdentityOptions extends IdentityProbeDeps {
  /** The `identity` config pin, or null to probe. */
  pinned?: string | null;

  /** Callers whose stdout is a contract (`agent auth --get`) pass a stderr logger. */
  narrator?: HostNarrator;
}

/**
 * THROWS with the real reason when every candidate is definitively rejected (no mode can work with
 * this credential); returns the codex identity (the first candidate) on an inconclusive result, so
 * a transient failure degrades to the default instead of blocking a launch.
 */
async function acceptedIdentity(
  token: string,
  candidates: readonly [IntegrationIdentity, ...IntegrationIdentity[]],
  deps: IdentityProbeDeps,
): Promise<IntegrationIdentity> {
  // Every candidate request is memoized per (token, host, header set), so the probe sites in one
  // process (both agents at init, start narration + launch, catalog fetches) share one network round.
  const probe = await probeIntegrationIdentity(token, candidates, deps);
  if (probe.identity !== null) return probe.identity;
  if (!probe.conclusive) {
    consola.warn(
      "Could not verify the Copilot integration identity (transient error); using the default.",
    );
    return candidates[0];
  }
  throw new IdentityRejectedError(
    probe.apiBase,
    [
      `${probe.apiBase} rejects this credential under every known client identity:`,
      ...probe.outcomes.map((o) => `  - ${o.name}: ${o.detail}`),
      ...identityRejectionHints().map((h) => `  ${h}`),
    ].join("\n"),
  );
}

/** Every known identity was definitively rejected on `apiBase`, the host in use at that point (the
 *  generic host, a literal, or the host `auto` moved to): no mode can use this credential, and the
 *  landing (a rewire, a daemon start) fails with the message. */
class IdentityRejectedError extends Error {
  constructor(
    readonly apiBase: string,
    message: string,
  ) {
    super(message);
  }
}

/** Narrated once, so `agent start`/`init` explain a surprising id. */
function narrateIdentity(chosen: string, pinned: boolean, narrator: HostNarrator = consola): void {
  if (pinned) {
    narrator.info(
      `Copilot integration identity: ${chosen} (pinned via the \`identity\` config key).`,
    );
  } else if (chosen !== CODEX_IDENTITY_NAME) {
    narrator.info(
      `Copilot integration identity: ${chosen} (the default ${CODEX_IDENTITY_NAME} rejected this credential).`,
    );
  }
}

/**
 * null = the codex identity (no id header). A null token (nothing resolved) cannot be probed, so the
 * pin (or the codex identity) is returned as-is.
 */
async function resolveIntegrationId(
  token: string | null,
  userAgent: string,
  opts: ResolveIdentityOptions,
): Promise<string | null> {
  const { pinned = null, narrator, ...deps } = opts;
  if (pinned !== null) {
    narrateIdentity(pinned, true, narrator);
    return pinned;
  }
  if (token === null) return null;
  // Probed on the host the caller passes (the host in use); the first accepted candidate wins.
  const identity = await acceptedIdentity(token, identityCandidates(userAgent), deps);
  narrateIdentity(identity.name, false, narrator);
  return bakedIntegrationId(identity);
}

/** One identity and the one host it was accepted on: what every consumer, Direct config or daemon
 *  launch, sends to, fetches with, or pins to. */
export interface IdentityAndHost {
  /** The id header's value; null = the codex identity, which sends none. */
  integrationId: string | null;

  /** The https origin the identity was accepted on: a Direct config's base URL, the daemon's pinned host. */
  apiBase: string;
}

interface IdentityAndHostOptions extends Omit<ResolveIdentityOptions, "apiBase"> {
  /** The host every request goes to (a caller's, else the `host` literal), with no host probe; null = `auto`. */
  fixedHost?: string | null;
}

/**
 * THE one rule for pairing an identity with a host, for every mode, so no consumer selects on one
 * host and sends to another: identity selection on the host in use (`fixedHost`, else the generic
 * host), then the host under that identity's exact headers (resolveCopilotHost), then, when `auto`
 * moved the host, selection AGAIN there: the first run's answer was the generic host's (a blocked
 * host leaves it at the default), and the moved host is where the identity must be accepted. A pin
 * never re-selects. `userAgent` is the one the caller sends (codexUserAgent() for the agent configs
 * and the daemon; CODEX_EXEC_USER_AGENT for the version-free web-search client).
 */
export async function selectDirectIdentityAndHost(
  token: string | null,
  userAgent: string,
  opts: IdentityAndHostOptions = {},
): Promise<IdentityAndHost> {
  const { fixedHost = null, ...identityOpts } = opts;
  const identityOn = (apiBase: string): Promise<string | null> =>
    resolveIntegrationId(token, userAgent, { ...identityOpts, apiBase });
  const first = await identityOn(fixedHost ?? DEFAULT_COPILOT_API_BASE);
  const apiBase = await resolveCopilotHost(token, directClientHeaders(userAgent, first), {
    literal: fixedHost,
    fetchImpl: identityOpts.fetchImpl,
    signal: identityOpts.signal,
    narrator: identityOpts.narrator,
  });
  const moved =
    fixedHost === null &&
    (identityOpts.pinned ?? null) === null &&
    apiBase !== DEFAULT_COPILOT_API_BASE;
  return { integrationId: moved ? await identityOn(apiBase) : first, apiBase };
}

/** The verdict `column` holds for the identity `name`; undefined while it was not probed there. */
export function verdictOf(column: IdentityHostSurvey, name: string): IdentityVerdict | undefined {
  return column.verdicts.find((v) => v.name === name)?.verdict;
}

/** Every identity any host of the survey probed, in first-seen order. */
export function surveyedNames(survey: IdentitySurvey): string[] {
  return [...new Set(survey.hosts.flatMap((h) => h.verdicts.map((v) => v.name)))];
}

export function sameOrigin(a: string, b: string): boolean {
  return URL.canParse(a) && URL.canParse(b) && new URL(a).origin === new URL(b).origin;
}

/** `ids` not already among `builtins` are appended, so the pin, the stored identity, and each
 *  harness's own pin always carry a probed verdict, built-in candidates or not. */
export function withExtraCandidates(
  builtins: readonly IntegrationIdentity[],
  ids: readonly (string | null)[],
  build: (id: string) => IntegrationIdentity,
): IntegrationIdentity[] {
  const seen = new Set(builtins.map((c) => c.name));
  const extras: IntegrationIdentity[] = [];
  for (const id of ids) {
    if (id === null || seen.has(id)) continue;
    seen.add(id);
    extras.push(build(id));
  }
  return [...builtins, ...extras];
}

/** The identity a landing on `hostInUse` would select from these verdicts: the first candidate
 *  accepted there, in candidate order (probeIntegrationIdentity's rule). Null when none is. */
export function nextLandingPick(
  survey: IdentitySurvey,
  hostInUse: string,
  candidates: readonly IntegrationIdentity[],
): string | null {
  const column = survey.hosts.find((h) => sameOrigin(h.apiBase, hostInUse));
  if (column === undefined) return null;
  return candidates.find((c) => verdictOf(column, c.name)?.kind === "accepted")?.name ?? null;
}

/** What the slot decides for this credential, resolved once where the pair is read (readSlot) so
 *  the table never re-derives it from the halves. */
export type SlotReading =
  /** Both halves known: the pin over the stored identity, on the literal over the stored host;
   *  what every Direct re-render bakes AND what a daemon launch sends. */
  | { kind: "in-use"; identity: string }
  /** No pin and nothing stored: the next landing selects afresh on the host in use, so its pick
   *  (the first candidate accepted there, in probe order; null when none is) can be previewed. */
  | { kind: "empty"; wouldPick: string | null }
  /** One half known (a pin without a stored host, or a stored half whose overlay cleared): the
   *  next landing probes again from the generic host, so there is no pick to preview here. */
  | { kind: "half"; missing: "identity" | "host" };

/** THE identity in use and where, as every re-render and daemon launch read it: the pin over the
 *  slot's stored pair, the literal over its host. A pinned landing stores only the host and a
 *  landing under a literal only the identity, so a cleared overlay leaves ONE half: the next
 *  landing then re-selects from the generic host, not the host in use, and only the empty slot's
 *  pick (`wouldPick`) is previewed. */
export function readSlot(
  pinned: string | null,
  stored: StoredDirectPair,
  configuredHost: string | null,
  wouldPick: string | null,
): SlotReading {
  const identity = pinned ?? stored.integrationId;
  const host = configuredHost ?? stored.host;
  if (identity !== undefined && host !== undefined) {
    return { kind: "in-use", identity: identity ?? CODEX_IDENTITY_NAME };
  }
  if (pinned === null && stored.integrationId === undefined && stored.host === undefined) {
    return { kind: "empty", wouldPick };
  }
  return { kind: "half", missing: host === undefined ? "host" : "identity" };
}
