// The shared raw `/models` body (`agent profile models`, src/harness/codex/catalog/file.ts, Desktop) by source:
//   proxy  -> the running local daemon's GET /models
//   direct -> copilot/models/catalog.ts, under the identity the consumer names

import { type DirectRawModelsOptions, fetchDirectRawModels } from "../copilot/models/catalog.ts";
import { CopilotAdminClient } from "./admin.ts";
import { copilotApiResolvePort } from "./port.ts";
import { ProxyConfig } from "./proxy_config.ts";

export type CatalogSource = "direct" | "proxy";

export interface FetchRawModelsOptions extends DirectRawModelsOptions {
  /** Callers that just probed liveness pass that port so the fetch cannot race a restart onto another. */
  port?: number;
}

export async function fetchRawModels(
  source: CatalogSource,
  opts: FetchRawModelsOptions = {},
): Promise<unknown> {
  const profile = opts.profile ?? null;
  if (source === "proxy") {
    const config = ProxyConfig.forProfile(profile);
    const admin = new CopilotAdminClient({
      port: opts.port ?? Number(copilotApiResolvePort(profile)),
      apiKey: config.ensureApiKey(),
      adminKey: config.ensureAdminApiKey(),
    });
    return admin.getRawModels();
  }
  return fetchDirectRawModels(opts);
}
