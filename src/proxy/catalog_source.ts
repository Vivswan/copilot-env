// The shared raw `/models` body (`agent profile models`, src/harness/codex/catalog/file.ts, Desktop) by source:
//   proxy  -> the running local daemon's GET /models
//   direct -> copilot/models/catalog.ts, under the identity the consumer names

import { type DirectRawModelsOptions, fetchDirectRawModels } from "../copilot/models/catalog.ts";
import type { Profile } from "../store/profile.ts";
import { CopilotAdminClient } from "./admin.ts";
import { copilotApiResolvePort } from "./port.ts";
import { ProxyConfig } from "./proxy_config.ts";

export type CatalogSource = "direct" | "proxy";

export interface FetchRawModelsOptions extends DirectRawModelsOptions {
  /** Callers that just probed liveness pass that port so the fetch cannot race a restart onto another. */
  port?: number;
}

/** The running daemon's admin client for `profile`, on the port the caller just probed when it has one. */
export function proxyAdmin(profile: Profile, port?: number): CopilotAdminClient {
  const config = ProxyConfig.forProfile(profile);
  return new CopilotAdminClient({
    port: port ?? Number(copilotApiResolvePort(profile)),
    apiKey: config.ensureApiKey(),
    adminKey: config.ensureAdminApiKey(),
  });
}

export async function fetchRawModels(
  source: CatalogSource,
  opts: FetchRawModelsOptions = {},
): Promise<unknown> {
  const profile = opts.profile ?? null;
  if (source === "proxy") return proxyAdmin(profile, opts.port).getRawModels();
  return fetchDirectRawModels(opts);
}
