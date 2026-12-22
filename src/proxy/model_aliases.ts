// The post-start alias sync: the daemon's catalog, fetched once, lands the catalog defaults and
// the aliases the proxy's own normalizer cannot derive. String literals here are external
// contracts (copilot-api model ids, admin routes): never change them in a refactor.
import { consola } from "consola";
import { aliasesByTarget, catalogViewOf } from "../copilot/models/model_ids.ts";
import { colorEnabled, paintFor } from "../lib/terminal/ansi.ts";
import { caught } from "../lib/terminal/message.ts";
import { formatTable } from "../lib/terminal/table.ts";
import { terminalWidth } from "../lib/terminal/wrap.ts";
import type { CopilotEnvConfig } from "../store/env_config.ts";
import type { CopilotApiPaths } from "../store/paths.ts";
import type { Profile } from "../store/profile.ts";
import { CopilotAdminClient } from "./admin.ts";
import {
  applyDefaultConfig,
  disableExtraPrompts,
  type ProxyConfig,
  reportCatalogLandings,
} from "./proxy_config.ts";

/** Best-effort: on failure no aliases are set and the proxy still resolves plain dash-form ids via
 *  its own normalizer, and the daemon keeps the config it launched with (the POST is what reloads
 *  it) until the next start. */
async function syncModelAliases(
  admin: CopilotAdminClient,
  aliases: Readonly<Record<string, string>>,
): Promise<void> {
  try {
    await admin.setModelMappings(aliases);
    consola.success(`Synced ${Object.keys(aliases).length} model aliases from catalog.`);
  } catch (e) {
    consola.warn(
      caught(
        e,
        (message) =>
          `Could not sync model aliases from catalog (${message}); the daemon keeps its launch config until the next start; check \`agent health\`.`,
      ),
    );
  }
  await printModelAliases(admin);
}

async function printModelAliases(admin: CopilotAdminClient): Promise<void> {
  let mappings: Record<string, string>;
  try {
    mappings = await admin.getModelMappings();
  } catch (e) {
    consola.warn(
      caught(
        e,
        (message) => `Could not read live model mappings (${message}); check \`agent health\`.`,
      ),
    );
    return;
  }
  // One message, one consola timestamp: a stamp per row wraps and interleaves at terminal width.
  consola.info(renderModelAliases(mappings));
}

export function renderModelAliases(
  mappings: Record<string, string>,
  width: number | null = terminalWidth(),
  color = colorEnabled(),
): string {
  const sources = Object.keys(mappings);
  const byTarget = aliasesByTarget(mappings);
  const targets = [...byTarget.keys()].sort();
  const rows = formatTable(
    targets.map((target) => [target, "<-", (byTarget.get(target) ?? []).sort().join(", ")]),
    { indent: "   ", wrap: [false, false, true], width, color },
  );
  const heading = paintFor(color).bold(
    `Model aliases (${sources.length} -> ${targets.length} models):`,
  );
  return `${heading}\n${rows.join("\n")}`;
}

/**
 * The daemon's catalog, fetched ONCE for the two landings derived from it: the catalog defaults
 * resolved in config.json (applyDefaultConfig with the catalog view), then the aliases pushed
 * live, whose POST reloads the daemon's config and so applies the landings. Best-effort: on a
 * failed fetch the pre-launch render (the catalog defaults cleared, the proxy's own standing)
 * holds and the warning says so. The extraPrompts blank must precede the alias sync: the
 * setModelMappings POST triggers the daemon's reloadConfig(), which applies it.
 */
export async function syncCatalogAfterStart(
  ctx: {
    profile: Profile;
    paths: CopilotApiPaths;
    config: ProxyConfig;
    envConfig: CopilotEnvConfig;
  },
  port: number,
): Promise<void> {
  disableExtraPrompts(ctx.config);
  const admin = new CopilotAdminClient({
    port,
    apiKey: ctx.config.ensureApiKey(),
    adminKey: ctx.config.ensureAdminApiKey(),
  });
  let raw: unknown;
  try {
    raw = await admin.getRawModels();
  } catch (e) {
    consola.warn(
      caught(
        e,
        (message) =>
          `Could not read the daemon's catalog (${message}); no model aliases synced and the proxy's own model defaults stand; check \`agent health\`.`,
      ),
    );
    await printModelAliases(admin);
    return;
  }

  const view = catalogViewOf(raw);
  const landed = applyDefaultConfig(ctx.profile, ctx.paths, ctx.envConfig, view);
  reportCatalogLandings(landed, ctx.profile);
  await syncModelAliases(admin, view.aliases);
}
