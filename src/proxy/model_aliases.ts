// The post-start alias sync: the daemon's catalog, fetched once, lands the model defaults it lacks
// and the aliases the proxy's own normalizer cannot derive. String literals here are external
// contracts (copilot-api model ids, admin routes): never change them in a refactor.
import { consola } from "consola";
import { generateAliases } from "../copilot/models/model_ids.ts";
import {
  type CatalogModel,
  parseAvailableModels,
  parseCatalogModels,
} from "../copilot/models/models.ts";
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
  reportCatalogStandIns,
} from "./proxy_config.ts";

/** Best-effort: on failure no aliases are set and the proxy still resolves plain dash-form ids via
 *  its own normalizer, and the daemon keeps the config it launched with (the POST is what reloads
 *  it) until the next start. */
async function syncModelAliases(admin: CopilotAdminClient, catalog: CatalogModel[]): Promise<void> {
  try {
    const aliases = generateAliases(catalog);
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
  const byTarget = new Map<string, string[]>();
  for (const source of sources) {
    const target = mappings[source];
    if (target === undefined) {
      continue;
    }
    const list = byTarget.get(target) ?? [];
    list.push(source);
    byTarget.set(target, list);
  }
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

/** The extraPrompts blank must precede the alias sync: the setModelMappings POST triggers the daemon's
 *  reloadConfig(), which applies it. */
/**
 * The daemon's catalog, fetched ONCE for the two landings derived from it: the model defaults it
 * lacks replaced in config.json (applyDefaultConfig with the catalog), then the aliases pushed
 * live, whose POST reloads the daemon's config and so applies the replacements. Best-effort: on a
 * failed fetch the pre-launch render (the built-in defaults) stands and the warning says so.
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
          `Could not read the daemon's catalog (${message}); no model aliases synced and the built-in model defaults stand; check \`agent health\`.`,
      ),
    );
    await printModelAliases(admin);
    return;
  }

  const landed = applyDefaultConfig(
    ctx.profile,
    ctx.paths,
    ctx.envConfig,
    parseAvailableModels(raw),
  );
  reportCatalogStandIns(landed);
  await syncModelAliases(admin, parseCatalogModels(raw));
}
