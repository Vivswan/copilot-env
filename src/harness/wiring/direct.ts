// The Direct half of a wiring: the branded pair every writer bakes, the one probe that selects it
// (directWiringFor), the slot's rendering of it for a re-render, the one harness's view of it
// (harnessDirectWiring): each harness bakes its own identity pin over the profile's, and the
// identity a harness with a User-Agent of its own resolves and renders (resolveHarnessDirectWiring,
// directWriteIdentity).
import { consola } from "consola";
import { Credential } from "../../copilot/auth/credential.ts";
import {
  type DirectOverlay,
  directOverlay,
  landDirectPair,
  renderDirectPair,
} from "../../copilot/direct_pair.ts";
import {
  directClientHeaders,
  headerFormedIdentityCandidates,
  probeIntegrationIdentity,
  registerProbeMemo,
  selectDirectIdentityAndHost,
} from "../../copilot/integration_identity.ts";
import type { Fetch } from "../../lib/net/fetch.ts";
import { ScannableError } from "../../lib/terminal/message.ts";
import { AUTH_PROVIDERS, CopilotEnvState, type HarnessIdentities } from "../../store/env_state.ts";
import {
  agentAddCommand,
  agentAuthCommand,
  agentProfileVerbCommand,
  type Profile,
  profileLabel,
} from "../../store/profile.ts";
import { HARNESS_IDS, type HarnessId } from "../harness.ts";
import {
  codexUserAgent,
  harnessClientHeaders,
  harnessIdentitySource,
  harnessUserAgent,
} from "./direct_user_agent.ts";

/** The Direct facts a wiring bakes, resolved ONCE above the writers and handed down, so no
 *  writer probes. Producible only through directWiring(): a probe's answer (directWiringFor) or
 *  the slot's rendered pair (renderDirectWiring), both below; a hand-built literal cannot carry
 *  the brand, so no writer can bake a pair of its own making. */
export interface DirectWiring {
  /** This view's `Copilot-Integration-Id` (the profile's: the pin, else the probed one); null sends none. */
  readonly directIntegrationId: string | null;

  /** The Copilot host to bake as the base URL (selectDirectIdentityAndHost). */
  readonly directBaseUrl: string;

  /** The User-Agent this view sends: the codex one, or the harness's own under harnessDirectWiring. */
  readonly directUserAgent: string;

  /** THE client header set this view sends: directUserAgent and directIntegrationId through the one builder. */
  readonly directHeaders: Readonly<Record<string, string>>;

  /** The id each harness bakes (its own pin over the profile's); read through harnessDirectWiring, never here. */
  readonly directIdentities: Readonly<Record<HarnessId, string | null>>;

  /** The slot's per-harness pins as given (`set identity <id> --<harness>`): a pinned harness is never probed (resolveHarnessDirectWiring). */
  readonly directPins: Readonly<HarnessIdentities>;

  /** The brand: DIRECT_WIRING is unexported, so only this module's directWiring() can mint one. */
  readonly [DIRECT_WIRING]: true;
}

const DIRECT_WIRING: unique symbol = Symbol("DirectWiring");

/** A Direct landing selects its identity and host with the credential; with none, the selection
 *  would run no request and hand back the fallback pair, which a landing then stores as state and
 *  every re-render replays. So the landing is refused before any write, and the user is asked to
 *  log in (configureClaudeConfig refuses a named Direct profile the same way). */
export function directNeedsCredentialError(profile: Profile): Error {
  const authCommand = agentAuthCommand(profile);
  return new ScannableError({
    headline: `a Direct wiring needs a credential and none resolves for ${profileLabel(profile)}.`,
    evidence: ["without one, the fallback identity and host baked as state"],
    lead: "Fix:",
    actions: [[authCommand, "log in first, then retry"]],
  });
}

/** The one constructor; the module boundary is the funnel (see DirectWiring). `pins` is the
 *  slot's per-harness map; a test wiring passes none. The profile's view sends the codex
 *  User-Agent, what the profile-wide probe and survey send. */
export function directWiring(
  integrationId: string | null,
  baseUrl: string,
  pins: HarnessIdentities = {},
): DirectWiring {
  const directIdentities = Object.fromEntries(
    HARNESS_IDS.map((id) => [id, pins[id] ?? integrationId]),
  ) as Record<HarnessId, string | null>;
  const directUserAgent = codexUserAgent();
  return {
    directIntegrationId: integrationId,
    directBaseUrl: baseUrl,
    directUserAgent,
    directHeaders: directClientHeaders(directUserAgent, integrationId),
    directIdentities,
    directPins: pins,
    [DIRECT_WIRING]: true,
  };
}

/** `wiring` as `harness` sends it under `integrationId`: its own User-Agent, the header set built on both, the host unchanged. */
function harnessView(
  wiring: DirectWiring,
  harness: HarnessId,
  integrationId: string | null,
): DirectWiring {
  return {
    ...wiring,
    directIntegrationId: integrationId,
    directUserAgent: harnessUserAgent(harness),
    directHeaders: harnessClientHeaders(harness, integrationId),
  };
}

/** THE accessor of what a `slot` harness sends (harnessIdentitySource): `wiring` as `harness`
 *  bakes and probes it, its pin as the integration id, its own User-Agent, the header set built
 *  on both, the host unchanged. Every writer takes it through planWrite
 *  (src/harness/wiring/credential.ts), every Direct probe through resolveDefaultMode, the
 *  listing, the picker fetch, and health through here, so a harness's own code never picks an
 *  identity. An `own-user-agent` harness reads the same view and then resolves its identity
 *  through resolveHarnessDirectWiring. */
export function harnessDirectWiring(wiring: DirectWiring, harness: HarnessId): DirectWiring {
  return harnessView(wiring, harness, wiring.directIdentities[harness]);
}

/** Why a harness has no Direct identity on this credential (resolveHarnessDirectWiring): the fact a command's line says, and the account health's detail says. */
export interface DirectIdentityRefusal {
  /** `identity`: no header-formed id is accepted under the harness's own User-Agent (the proxy route is the remedy); `credential`: Copilot refused the credential itself, a 401 or 403 on the first candidate (a credential landing is). */
  kind: "identity" | "credential";

  /** The longer account, for health's detail; the remedy a reporter adds is its own (credentialRefusalRemedy, the proxy landing). */
  reason: string;

  /** The fact alone, for a command's line (refusalLine): `no identity accepted under its User-Agent`, `credential refused (401)`. */
  fact: string;
}

/** What a harness's Direct identity resolved to (resolveHarnessDirectWiring). */
type HarnessDirectResolution =
  /** The wiring as the harness sends it: the slot's identity, its pin, or the id a conclusive probe accepted. */
  | { kind: "wiring"; wiring: DirectWiring }
  /** An inconclusive probe (Copilot unreachable, a transient status): the caller's rendered id kept, else the first candidate, unverified. */
  | { kind: "fallback"; wiring: DirectWiring }
  /** No identity on this credential: none accepted under the harness's own User-Agent, or the credential itself refused. */
  | { kind: "refused"; refusal: DirectIdentityRefusal };

/** The probe's verdict under a harness's own User-Agent, as the memo holds it: what every caller on one (harness, token, host) shares, before its own `keeps` is applied. */
type OwnIdentityVerdict =
  | { kind: "accepted"; id: string }
  | { kind: "none" }
  | { kind: "credential"; status: string; why: string }
  | { kind: "inconclusive"; why: string };

/** One own-User-Agent probe a process ran: its harness, the promise the callers share, its verdict once settled, and whether its inconclusive warning was said. */
interface HeldVerdict {
  harness: HarnessId;
  pending: Promise<OwnIdentityVerdict>;
  verdict: OwnIdentityVerdict | null;
  said: boolean;
}

/** One own-User-Agent probe per (harness, token, host) in a process, its warning said once; injected I/O bypasses it, and it clears with the identity module's memos (registerProbeMemo). */
const RESOLUTIONS = new Map<string, HeldVerdict>();

registerProbeMemo(() => RESOLUTIONS.clear());

/** The one line a report says when no identity accepts a harness's own User-Agent: the proxy route is the remedy, since the daemon speaks to Copilot as itself. */
function noDirectIdentityReason(harness: HarnessId): string {
  return `no Copilot identity accepts ${harness}'s User-Agent on this credential; the proxy route carries ${harness} through the daemon's identity`;
}

/** The one line a report says when Copilot refused the credential itself under a harness's own User-Agent: the identity was never in question. */
function credentialRefusedReason(harness: HarnessId, why: string): string {
  return `Copilot refused this credential under ${harness}'s User-Agent (${why}): the credential is the problem, not ${harness}'s identity`;
}

/** The remedy a credential refusal names, for `profile`: the credential landing in its explicit
 *  form (`--provider`: bare `agent auth` keeps a token that still resolves, a revoked one included,
 *  and says "Already authenticated."), which clears the pair and re-renders nothing by itself, then
 *  the harness's own re-render (`sync`); the two commands, plain. */
export function credentialRefusalRemedy(profile: Profile, sync: string): string {
  return `${agentAuthCommand(profile)} --provider <${AUTH_PROVIDERS.join("|")}>, then ${sync}`;
}

/** The line a command says for a refusal: the harness, the fact, the command, nothing more (the
 *  explanation is the docs' and health's detail).
 *    <harness>: no identity accepted under its User-Agent; proxy route: agent init --proxy
 *    <harness>: credential refused (401); run agent auth --provider <...>, then agent profile sync --<harness> */
export function refusalLine(
  harness: HarnessId,
  refusal: DirectIdentityRefusal,
  profile: Profile,
): string {
  const sync = `${agentProfileVerbCommand(profile, "sync")} --${harness}`;
  const command =
    refusal.kind === "identity"
      ? `proxy route: ${agentAddCommand(profile)} --proxy`
      : `run ${credentialRefusalRemedy(profile, sync)}`;
  return `${harness}: ${refusal.fact}; ${command}`;
}

/** What a resolution runs with beside the wiring, the harness, and the token. */
interface ResolveOptions {
  /** The id the caller's rendering already sends (null: none, or no rendering), kept when the probe is inconclusive; the first candidate stands in for none. Every reader states it, so the writer, the auto probe, the listing, and health keep one id. */
  keeps: string | null;

  /** The test seam; given, the memo is bypassed. */
  fetchImpl?: Fetch;

  /** A read-only caller (the identity view) renders nothing, so it never says the inconclusive line and leaves the one saying to a writer. */
  quiet?: boolean;
}

/** The first candidate's answer as the probe spells a rejection (`<status> <body snippet>`): a 401 or 403 there is the credential's answer, not an identity's. */
const CREDENTIAL_REFUSAL_RE = /^(40[13])\b/;

/** The identity refusal's fact, as a command's line says it (refusalLine, the init box). */
const NO_IDENTITY_FACT = "no identity accepted under its User-Agent";

/** The probe under `harness`'s own User-Agent on the wiring's host: the first header-formed
 *  candidate accepted wins; a 401 or 403 on the first candidate is the credential refused; every
 *  one refused is none; a chain no candidate answered definitively is inconclusive, with the
 *  probe's own account of the first failure. */
async function probeOwnIdentity(
  wiring: DirectWiring,
  harness: HarnessId,
  token: string,
  fetchImpl: Fetch | undefined,
): Promise<OwnIdentityVerdict> {
  const candidates = headerFormedIdentityCandidates(harnessUserAgent(harness));
  const probe = await probeIntegrationIdentity(token, candidates, {
    apiBase: wiring.directBaseUrl,
    fetchImpl,
  });
  if (probe.identity !== null) return { kind: "accepted", id: probe.identity.name };
  const first = probe.outcomes[0]?.detail ?? "transient error";
  const status = CREDENTIAL_REFUSAL_RE.exec(first)?.[1];
  if (status !== undefined) return { kind: "credential", status, why: first };
  if (probe.conclusive) return { kind: "none" };
  return { kind: "inconclusive", why: first };
}

/** One caller's resolution from the shared verdict: an inconclusive probe keeps the id that
 *  caller's file sends (`keeps`: each profile on one credential its own), else the first
 *  candidate as the profile-wide selection keeps its default, said when `say` (once per held
 *  verdict). */
function applyVerdict(
  wiring: DirectWiring,
  harness: HarnessId,
  verdict: OwnIdentityVerdict,
  keeps: string | null,
  say: boolean,
): HarnessDirectResolution {
  switch (verdict.kind) {
    case "accepted":
      return { kind: "wiring", wiring: harnessView(wiring, harness, verdict.id) };
    case "none":
      return {
        kind: "refused",
        refusal: {
          kind: "identity",
          reason: noDirectIdentityReason(harness),
          fact: NO_IDENTITY_FACT,
        },
      };
    case "credential":
      return {
        kind: "refused",
        refusal: {
          kind: "credential",
          reason: credentialRefusedReason(harness, verdict.why),
          fact: `credential refused (${verdict.status})`,
        },
      };
    case "inconclusive": {
      const fallback = headerFormedIdentityCandidates(harnessUserAgent(harness))[0].name;
      const stands = keeps === null ? `using ${fallback}` : `keeping ${keeps}`;
      if (say) {
        consola.warn(
          `Could not verify the Copilot integration identity for ${harness} (${verdict.why}); ${stands}, unverified.`,
        );
      }
      return { kind: "fallback", wiring: harnessView(wiring, harness, keeps ?? fallback) };
    }
  }
}

/** THE accessor of what a harness sends once its identity is resolved. A harness pinned by `set
 *  identity <id> --<harness>` sends its pin (checked under its User-Agent when set); a `slot`
 *  harness the profile's identity (harnessDirectWiring); an `own-user-agent` harness what the
 *  probe under its User-Agent found (probeOwnIdentity), run once per process for one credential
 *  on one host (the default sync passes a writer twice; the init box reads what the landing
 *  resolved) and applied per caller (applyVerdict), never stored, so the slot's pair stays what
 *  Claude and Codex send. Every explicit Direct render of such a harness (its writer's refresh,
 *  its auto probe, its listing, health's expectation) resolves here, so what it sends is what
 *  every report names. */
export async function resolveHarnessDirectWiring(
  wiring: DirectWiring,
  harness: HarnessId,
  token: string,
  options: ResolveOptions,
): Promise<HarnessDirectResolution> {
  const pinned = wiring.directPins[harness] !== undefined;
  if (pinned || harnessIdentitySource(harness) === "slot") {
    return { kind: "wiring", wiring: harnessDirectWiring(wiring, harness) };
  }
  const { keeps } = options;
  const quiet = options.quiet === true;
  if (options.fetchImpl !== undefined) {
    const verdict = await probeOwnIdentity(wiring, harness, token, options.fetchImpl);
    return applyVerdict(wiring, harness, verdict, keeps, !quiet);
  }
  const key = JSON.stringify([harness, token, wiring.directBaseUrl]);
  let held = RESOLUTIONS.get(key);
  if (held === undefined) {
    held = {
      harness,
      pending: probeOwnIdentity(wiring, harness, token, undefined),
      verdict: null,
      said: false,
    };
    RESOLUTIONS.set(key, held);
  }
  held.verdict = await held.pending;
  const say = !held.said && !quiet;
  if (say) held.said = true;
  return applyVerdict(wiring, harness, held.verdict, keeps, say);
}

/** What a Direct write renders of its harness's identity on one pass (directWriteIdentity). */
export interface DirectWriteIdentity {
  /** The id the rendering sends; null sends none. */
  integrationId: string | null;

  /** The picker this pass renders: the shared rule with its fetch (`picker`); the rule unfetched (`stored`: the credential was refused); no model (`none`: no identity accepted, or the quiet reuse of a rendering left empty). */
  picker: "picker" | "stored" | "none";

  /** The refusal this pass met, said in place of the picker's line (unfilledPickerLine); null when the identity resolved. */
  refusal: DirectIdentityRefusal | null;
}

/** What a write's pass knows of the rendering it starts from. */
export interface DirectWritePass {
  /** An explicit pass (`init`, `add`, `sync`) resolves the identity; the quiet reuse (a launch's re-render) keeps the rendering's. */
  refresh: boolean;

  /** The id the rendering already sends; null for none, or no rendering. */
  rendered: string | null;

  /** Whether the rendering holds no model. */
  empty: boolean;

  /** The test seam; given, the memo is bypassed. */
  fetchImpl?: Fetch;
}

/** The identity a Direct write of `harness` renders, by the one rule its writers share (agy's
 *  env, grok's tables). An explicit pass resolves it on the slot's host
 *  (resolveHarnessDirectWiring), the pair the picker fetch, the file's headers, health, and
 *  `--check` then share; a probe Copilot did not answer conclusively keeps the id the file
 *  already sends, and a credential Copilot refused outright keeps the whole rendering, nothing
 *  fetched. The quiet reuse probes nothing and creates nothing: a start never waits on Copilot,
 *  so it re-renders the picker with the file's own id, and a file the explicit pass left empty
 *  (no identity accepted, an empty catalog) stays so, whatever the harness's `models` key names,
 *  so the start meets the empty picker's refusal instead of a model Copilot refuses. A write with
 *  no pair (`direct` null) sends no id on the generic host, as before any probe. */
export async function directWriteIdentity(
  harness: HarnessId,
  direct: DirectWiring | null,
  token: string,
  pass: DirectWritePass,
): Promise<DirectWriteIdentity> {
  if (direct === null) return { integrationId: null, picker: "picker", refusal: null };
  if (!pass.refresh) {
    const picker = pass.empty ? "none" : "picker";
    return { integrationId: pass.rendered, picker, refusal: null };
  }
  const resolved = await resolveHarnessDirectWiring(direct, harness, token, {
    keeps: pass.rendered,
    fetchImpl: pass.fetchImpl,
  });
  if (resolved.kind === "refused" && resolved.refusal.kind === "identity") {
    return { integrationId: null, picker: "none", refusal: resolved.refusal };
  }
  if (resolved.kind === "refused") {
    return { integrationId: pass.rendered, picker: "stored", refusal: resolved.refusal };
  }
  return { integrationId: resolved.wiring.directIntegrationId, picker: "picker", refusal: null };
}

/** The identity refusal this process resolved for `harness` (none accepted under its User-Agent),
 *  as the fact alone, for a reader that runs after the landing in the same process (the init box,
 *  which adds the proxy landing); null while nothing resolved so. A refused credential is the
 *  slot's landing's to refuse, before any write. */
export function heldDirectRefusal(harness: HarnessId): string | null {
  for (const held of RESOLUTIONS.values()) {
    if (held.harness === harness && held.verdict?.kind === "none") return NO_IDENTITY_FACT;
  }
  return null;
}

/** The id alone that `harness` bakes under `wiring`, for a reader that sends nothing (health's
 *  baked-identity compare): no header set is built, so no CLI is asked for its version. */
export function harnessIntegrationId(wiring: DirectWiring, harness: HarnessId): string | null {
  return wiring.directIdentities[harness];
}

/** The identity NAME each harness is under, for a listing's legend and the health lines:
 *  CODEX_IDENTITY_NAME stands for the header-less set. */
export function harnessIdentityNames(
  wiring: DirectWiring,
  nameOf: (id: string | null) => string,
): Record<HarnessId, string> {
  return Object.fromEntries(
    HARNESS_IDS.map((id) => [id, nameOf(wiring.directIdentities[id])]),
  ) as Record<HarnessId, string>;
}

/** `probe` stores nothing, so a listing such as `agent profile models --<harness>` can never
 *  overwrite the stored pair with a transient answer. Throws when the credential is rejected
 *  under every known identity.
 *
 *    `land`, a named profile -> the landing: a credential landing, an import, or a re-render that
 *                               finds the slot empty
 *    the default profile     -> never lands here; commitDefaultWiring (../landing.ts)
 *                               stores its pair once both agents' files are written */
export async function directWiringFor(
  profile: Profile,
  token: string | null | undefined,
  landing: "probe" | "land",
): Promise<DirectWiring> {
  const resolved = token === undefined ? new Credential(undefined, profile).resolve() : token;
  if (resolved === null) throw directNeedsCredentialError(profile);
  const overlay = directOverlay(profile);
  const userAgent = codexUserAgent();
  // The one identity-then-host rule (selectDirectIdentityAndHost, which the landing runs too): a
  // literal skips the HOST probe, never the identity selection, and a host `auto` moved to re-runs
  // the selection there.
  const { integrationId, apiBase } =
    landing === "land"
      ? await landDirectPair(profile, resolved, userAgent, overlay)
      : await selectDirectIdentityAndHost(resolved, userAgent, {
          pinned: overlay.pinned,
          fixedHost: overlay.literal,
        });
  return directWiring(integrationId, apiBase, new CopilotEnvState().readHarnessIdentities(profile));
}

/** How a Direct wiring gets its identity and host. `probe`: select afresh on the host in use and
 *  store the pair in the slot (a credential landing: `add`, `agent profile <name> auth`, an import).
 *  `stored`: render the slot's pair under the pin and literal in force (a re-render: `sync`,
 *  the `cl --profile` hook's re-render, the Desktop reconcile); a slot never probed is the
 *  one gap, closed by probing and storing at that re-render. */
export type DirectResolution = "probe" | "stored";

/**
 * Whether `profile`'s next Direct write is a LANDING (the pair probed and stored) rather than a
 * re-render: a half is present when it is STORED or covered by the pin or literal in `overlay`,
 * read from the same store the pair comes from. A pin is never stored, so a half it covers stays
 * unprobed by design and must not read as a gap: a pinned profile probes once, at its landing, and
 * every re-render after that makes zero requests. The default (configureDefaultAgents) and a named
 * profile (resolveDirectWiring) take this one rule; an import's plan passes the overlay the bundle
 * WILL put in force (directOverlayIn), so plan and apply judge the same document.
 */
export function directPairIncomplete(
  profile: Profile,
  overlay: DirectOverlay = directOverlay(profile),
): boolean {
  return renderDirectPair(profile, overlay) === null;
}

/**
 * What a re-render bakes for `profile` (null = the default slot), read from copilot-env's own
 * state alone: the `identity` pin, else the slot's probed identity; the `host` literal, else the
 * slot's probed host. Zero requests and zero reads of the agent files (they are outputs). Null
 * when a half the overlays do not cover was never probed: the caller lands it (directPairIncomplete
 * decides), or, for a read-only status, reports the gap.
 */
export function renderDirectWiring(profile: Profile): DirectWiring | null {
  const rendered = renderDirectPair(profile);
  if (rendered === null) return null;
  return directWiring(
    rendered.integrationId,
    rendered.apiBase,
    new CopilotEnvState().readHarnessIdentities(profile),
  );
}

/** A named profile's re-render: the stored pair rendered under the overlays, or, when the stored
 *  pair is incomplete (directPairIncomplete, the same rule the default takes), the one landing that
 *  probes on the host in use and stores what it answered. Throws when the credential is rejected
 *  under every identity. */
export async function resolveDirectWiring(
  profile: Profile,
  credentialToken?: string | null,
): Promise<DirectWiring> {
  if (directPairIncomplete(profile)) {
    return await directWiringFor(profile, credentialToken, "land");
  }
  const rendered = renderDirectWiring(profile);
  if (rendered === null) {
    throw new Error(`${profileLabel(profile)}'s stored Direct pair did not render`);
  }
  return rendered;
}
