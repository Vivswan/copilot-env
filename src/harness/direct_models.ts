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
import type { HarnessId } from "./harness.ts";
import {
  type DirectWiring,
  directWiringFor,
  renderDirectWiring,
  resolveHarnessDirectWiring,
} from "./wiring/direct.ts";

/** The Direct rows and the identity they were read from. */
export interface DirectModelListing {
  /** Every row, each with the identities whose catalog lists it. */
  models: DirectModelRow[];

  /** The identity the listing is seen from: a row without it is refused there. */
  identity: string;

  /** That identity's raw catalog body: what the harness's own wiring parser reads. */
  catalog: unknown;
}

/** The wiring a harness's listing reads under: its identity resolved as its write resolves it
 *  (resolveHarnessDirectWiring), so the listing is what its files bake; a harness with no identity
 *  on this credential has no Direct catalog to list, and the reason is the error. */
async function harnessListingWiring(
  wiring: DirectWiring,
  harness: HarnessId,
  token: string,
): Promise<DirectWiring> {
  const resolved = await resolveHarnessDirectWiring(wiring, harness, token);
  if (resolved.kind === "none") throw new Error(resolved.reason);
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
  const direct = harness === null ? wiring : await harnessListingWiring(wiring, harness, token);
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
