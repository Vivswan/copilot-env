// The Direct catalog listing of one identity: its own catalog's rows, every id a candidate
// identity lists, and the rows verified servable that no catalog lists, as the profile sends
// them or as one harness does (`agent profile [<name>] models --<harness>`).
import { Credential } from "../copilot/auth/credential.ts";
import type { CatalogAnswers } from "../copilot/integration_identity.ts";
import { discoverServableClaudeModels } from "../copilot/models/discovery.ts";
import {
  type DirectModelRow,
  mergeDiscoveredModels,
  parseModelList,
} from "../copilot/models/model_list.ts";
import type { Profile } from "../store/profile.ts";
import { renderedAntigravityIntegrationId } from "./antigravity/env.ts";
import { renderedGrokIntegrationId } from "./grok/inspect.ts";
import type { HarnessId } from "./harness.ts";
import { renderedOpencodeIntegrationId } from "./opencode/inspect.ts";
import {
  type DirectWiring,
  directWiringFor,
  refusalLine,
  renderDirectWiring,
  resolveHarnessDirectWiring,
} from "./wiring/direct.ts";

/** The id each harness's Direct file sends for a profile (resolveHarnessDirectWiring's `keeps`); a slot harness resolves nothing of its own, so none. One entry per harness, so a new harness decides here or does not compile. */
const RENDERED_IDENTITIES: Record<HarnessId, ((profile: Profile) => string | null) | null> = {
  claude: null,
  codex: null,
  antigravity: renderedAntigravityIntegrationId,
  grok: renderedGrokIntegrationId,
  opencode: renderedOpencodeIntegrationId,
};

/** The Direct rows and the identity they were read from. */
export interface DirectModelListing {
  /** Every row, each with the identities whose catalog lists it. */
  models: DirectModelRow[];

  /** The identity the listing is seen from: a row without it is refused there. */
  identity: string;

  /** That identity's raw catalog body: what the harness's own wiring parser reads. */
  catalog: unknown;
}

/** A harness with no Direct identity on this credential has no catalog to list: the message is
 *  the shared line (refusalLine), the whole of what the command says, so the caller adds nothing. */
export class DirectRefusedError extends Error {}

/** The wiring a harness's listing reads under: its identity resolved as its write resolves it
 *  (resolveHarnessDirectWiring, keeping the id its file sends for `profile`), so the listing is
 *  what its files bake; a harness with no identity on this credential has no Direct catalog to
 *  list (DirectRefusedError). */
async function harnessListingWiring(
  wiring: DirectWiring,
  harness: HarnessId,
  token: string,
  profile: Profile,
): Promise<DirectWiring> {
  const resolved = await resolveHarnessDirectWiring(wiring, harness, token, {
    keeps: RENDERED_IDENTITIES[harness]?.(profile) ?? null,
  });
  if (resolved.kind === "refused") {
    throw new DirectRefusedError(refusalLine(harness, resolved.refusal, profile));
  }
  return resolved.wiring;
}

/** The same discovery the Claude Desktop wiring runs, so a discovery fix reaches both; the
 *  listings still differ, because Desktop keeps only the Claude rows. `harness` reads the catalog
 *  under that harness's own identity (what its files bake); null, under the profile's. `surveyed`
 *  is what a survey of the same run already holds: a request among them is not sent again. */
export async function directModels(
  profile: Profile,
  harness: HarnessId | null,
  surveyed?: CatalogAnswers,
): Promise<DirectModelListing> {
  const resolved = new Credential(undefined, profile).resolveWithReason();
  if (resolved.token === null) throw new Error(resolved.reason);
  const token = resolved.token;
  // A listing renders what the wiring bakes (renderDirectWiring: the pin and literal over the
  // slot's probed halves) and writes no pair; a half never probed is probed here, and even that
  // answer is not stored: storing is the landing commands' (directWiringFor's `land`).
  const wiring = renderDirectWiring(profile) ?? (await directWiringFor(profile, token, "probe"));
  const direct =
    harness === null ? wiring : await harnessListingWiring(wiring, harness, token, profile);
  const discovered = await discoverServableClaudeModels(
    token,
    direct.directUserAgent,
    direct.directIntegrationId,
    direct.directBaseUrl,
    { surveyed },
  );
  return {
    models: mergeDiscoveredModels(parseModelList(discovered.catalogBody), discovered),
    identity: discovered.identity,
    catalog: discovered.catalogBody,
  };
}
