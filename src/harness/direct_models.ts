// The Direct catalog listing behind `agent profile [<name>] models --direct`: every candidate
// identity's catalog under the credential, merged into one row set with a slot per identity.
import { Credential } from "../copilot/auth/credential.ts";
import { discoverServableClaudeModels } from "../copilot/models/discovery.ts";
import {
  type DirectModelRow,
  mergeDiscoveredModels,
  parseModelList,
} from "../copilot/models/model_list.ts";
import type { Profile } from "../store/profile.ts";
import { directWiringFor, renderDirectWiring } from "./wiring/direct.ts";
import { codexUserAgent } from "./wiring/direct_user_agent.ts";

/** The identity slots a Direct listing shows, in probe order, and the identity in force. */
export interface IdentityColumn {
  /** `answered` is false when that identity's catalog gave no answer (narrated at the fetch). */
  slots: { identity: string; answered: boolean }[];

  /** The identity the wiring bakes: a row without its letter is refused there. */
  inForce: string;
}

/** The Direct rows and the identity slots they were read under; `kind` tells a listing's two
 *  sources apart where the proxy's rows carry no slots. */
export interface DirectModelListing {
  kind: "direct";
  models: DirectModelRow[];
  column: IdentityColumn;
}

/** The same discovery the Claude Desktop wiring runs, so a discovery fix reaches both; the
 *  listings still differ, because Desktop keeps only the Claude rows. */
export async function directModels(profile: Profile): Promise<DirectModelListing> {
  const resolved = new Credential(undefined, profile).resolveWithReason();
  if (resolved.token === null) throw new Error(resolved.reason);
  const token = resolved.token;
  // A listing renders what the wiring bakes (renderDirectWiring: the pin and literal over the
  // slot's probed halves) and writes nothing; a half never probed is probed here, and even that
  // answer is not stored: storing is the landing commands' (directWiringFor's `land`).
  const direct = renderDirectWiring(profile) ?? (await directWiringFor(profile, token, "probe"));
  const discovered = await discoverServableClaudeModels(
    token,
    codexUserAgent(),
    direct.directIntegrationId,
    direct.directBaseUrl,
    {},
  );
  return {
    kind: "direct",
    models: mergeDiscoveredModels(parseModelList(discovered.catalogBody), discovered),
    column: {
      slots: discovered.catalogs.map((catalog) => ({
        identity: catalog.identity,
        answered: catalog.kind === "catalog",
      })),
      inForce: discovered.identity,
    },
  };
}
