// The Direct half of a wiring: the branded pair every writer bakes, the one probe that selects it
// (directWiringFor), the slot's rendering of it for a re-render, and the one harness's view of it
// (harnessDirectWiring): each harness bakes its own identity pin over the profile's.
import { Credential } from "../../copilot/auth/credential.ts";
import {
  type DirectOverlay,
  directOverlay,
  landDirectPair,
  renderDirectPair,
} from "../../copilot/direct_pair.ts";
import {
  directClientHeaders,
  selectDirectIdentityAndHost,
} from "../../copilot/integration_identity.ts";
import { ScannableError } from "../../lib/terminal/message.ts";
import { CopilotEnvState, type HarnessIdentities } from "../../store/env_state.ts";
import { agentAuthCommand, type Profile, profileLabel } from "../../store/profile.ts";
import { HARNESS_IDS, type HarnessId } from "../harness.ts";
import { codexUserAgent, harnessClientHeaders, harnessUserAgent } from "./direct_user_agent.ts";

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
    [DIRECT_WIRING]: true,
  };
}

/** THE accessor of what a harness sends: `wiring` as `harness` bakes and probes it, its pin as
 *  the integration id, its own User-Agent, the header set built on both, the host unchanged.
 *  Every writer takes it through planWrite (src/harness/wiring/credential.ts), every Direct
 *  probe through resolveDefaultMode, the listing, the picker fetch, and health through here, so
 *  a harness's own code never picks an identity. */
export function harnessDirectWiring(wiring: DirectWiring, harness: HarnessId): DirectWiring {
  const directIntegrationId = wiring.directIdentities[harness];
  return {
    ...wiring,
    directIntegrationId,
    directUserAgent: harnessUserAgent(harness),
    directHeaders: harnessClientHeaders(harness, directIntegrationId),
  };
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
