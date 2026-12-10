// The npm registry document for the proxy: fetched whole (the abbreviated doc lacks the publish
// times the cooldown needs) and parsed at one boundary (src/lib/net/npm_registry.ts), so a
// malformed document is rejected whole, never partially trusted.
import * as v from "valibot";
import type { Fetch } from "../../lib/net/fetch.ts";
import { PACKUMENT_SCHEMA, packumentUrl, publishedVersions } from "../../lib/net/npm_registry.ts";
import { rethrown } from "../../lib/terminal/message.ts";
import { PROXY_PACKAGE_NAME } from "./version.ts";

/** npm's install-time scripts, which the proxy home's `bun install` never runs. External contract. */
const NPM_LIFECYCLE_SCRIPT_KEYS = ["preinstall", "install", "postinstall"] as const;

interface ProxyRelease {
  version: string;
  publishedAtMs: number;
  lifecycleScripts: string[];
}

export interface ProxyRegistryDoc {
  releases: ReadonlyMap<string, ProxyRelease>;
  distTags: Readonly<Record<string, string>>;
}

/** A malformed document is rejected whole, never partially trusted; a version without a parseable
 *  publish time is dropped by the shared reader, since it can never prove it clears the cooldown. */
export function parseRegistryDoc(raw: unknown): ProxyRegistryDoc {
  const parsed = v.safeParse(PACKUMENT_SCHEMA, raw);
  if (!parsed.success) {
    throw new Error(
      `npm registry document for ${PROXY_PACKAGE_NAME} did not match the expected shape (versions/time/dist-tags); refusing to select from it`,
    );
  }
  const releases = new Map<string, ProxyRelease>();
  for (const { version, publishedAtMs, manifest } of publishedVersions(parsed.output)) {
    const scripts = manifest.scripts ?? {};
    const lifecycleScripts: string[] = NPM_LIFECYCLE_SCRIPT_KEYS.filter((k) => k in scripts);
    // hasInstallScript is npm's own summary flag, trusted even when the per-version manifest omits
    // the scripts map.
    if (manifest.hasInstallScript === true && lifecycleScripts.length === 0) {
      lifecycleScripts.push("install");
    }
    releases.set(version, { version, publishedAtMs, lifecycleScripts });
  }
  return { releases: releases, distTags: parsed.output["dist-tags"] };
}

export async function fetchRegistryDoc(fetchLike: Fetch = fetch): Promise<ProxyRegistryDoc> {
  let response: Response;
  try {
    response = await fetchLike(packumentUrl(PROXY_PACKAGE_NAME));
  } catch (e) {
    throw rethrown(e, (message) => `npm registry unreachable (${message})`);
  }
  if (!response.ok) {
    throw new Error(`npm registry responded HTTP ${response.status} for ${PROXY_PACKAGE_NAME}`);
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw new Error(`npm registry response for ${PROXY_PACKAGE_NAME} was not valid JSON`);
  }
  return parseRegistryDoc(raw);
}
