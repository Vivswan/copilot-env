// The npm registry document for the proxy: fetched whole (the abbreviated doc lacks the publish
// times the cooldown needs) and parsed at one boundary, so a malformed document is rejected
// whole, never partially trusted.
import * as v from "valibot";
import type { Fetch } from "../../lib/net/fetch.ts";
import { rethrown } from "../../lib/terminal/message.ts";
import { PROXY_PACKAGE_NAME } from "./version.ts";

/** The full document: its `time` map carries the publish times the cooldown needs; the abbreviated doc lacks it. */
const PROXY_REGISTRY_URL = `https://registry.npmjs.org/${PROXY_PACKAGE_NAME.replaceAll("/", "%2F")}`;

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

const REGISTRY_SCHEMA = v.object({
  "dist-tags": v.optional(v.record(v.string(), v.string()), {}),
  versions: v.record(
    v.string(),
    v.looseObject({
      scripts: v.optional(v.record(v.string(), v.unknown())),
      hasInstallScript: v.optional(v.boolean()),
    }),
  ),
  time: v.record(v.string(), v.string()),
});

/** A malformed document is rejected whole, never partially trusted. A version without a parseable
 *  publish time can never prove it clears the cooldown, so it is dropped here. */
export function parseRegistryDoc(raw: unknown): ProxyRegistryDoc {
  const parsed = v.safeParse(REGISTRY_SCHEMA, raw);
  if (!parsed.success) {
    throw new Error(
      `npm registry document for ${PROXY_PACKAGE_NAME} did not match the expected shape (versions/time/dist-tags); refusing to select from it`,
    );
  }
  const releases = new Map<string, ProxyRelease>();
  for (const [version, manifest] of Object.entries(parsed.output.versions)) {
    const iso = parsed.output.time[version];
    if (iso === undefined) continue;
    const publishedAtMs = Date.parse(iso);
    if (Number.isNaN(publishedAtMs)) continue;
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
    response = await fetchLike(PROXY_REGISTRY_URL);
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
