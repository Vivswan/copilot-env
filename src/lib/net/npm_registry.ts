// One reading of an npm packument, for the two cooldowns that pick from one: the proxy float's
// and `agent shell clis --cooldown`'s. The full document (the abbreviated one lacks `time`) is
// validated whole here, and every published version gets its publish instant; each caller keeps
// its own selection policy.
import * as v from "valibot";

/** A plain `x.y.z` release: no `v`, no prerelease or build suffix. The packument's bookkeeping
 *  keys (`created`, `modified`) fail it too. */
export function isStableVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+$/.test(version);
}

/** The registry URL of a package's full document, a scope's slash encoded as npm serves it. */
export function packumentUrl(pkg: string): string {
  return `https://registry.npmjs.org/${pkg.replaceAll("/", "%2F")}`;
}

/** One version's manifest, keeping the two members the proxy's lifecycle-script check reads. */
const MANIFEST_SCHEMA = v.looseObject({
  scripts: v.optional(v.record(v.string(), v.unknown())),
  hasInstallScript: v.optional(v.boolean()),
});

/** The members both readers use. `time` dates every version ever published, unpublished ones
 *  included, so `versions` says which still exist. */
export const PACKUMENT_SCHEMA = v.object({
  "dist-tags": v.optional(v.record(v.string(), v.string()), {}),
  versions: v.record(v.string(), MANIFEST_SCHEMA),
  time: v.record(v.string(), v.string()),
});

export type Packument = v.InferOutput<typeof PACKUMENT_SCHEMA>;

/** A version `versions` still holds, with its publish instant and its manifest row. */
export interface PublishedVersion {
  version: string;
  publishedAtMs: number;
  manifest: Packument["versions"][string];
}

/** Every published version `time` dates readably, in the document's order. A version without a
 *  parseable publish time can never prove it clears a cooldown, so it is dropped here. */
export function publishedVersions(doc: Packument): PublishedVersion[] {
  const published: PublishedVersion[] = [];
  for (const [version, manifest] of Object.entries(doc.versions)) {
    const iso = doc.time[version];
    const publishedAtMs = iso === undefined ? Number.NaN : Date.parse(iso);
    if (Number.isNaN(publishedAtMs)) continue;
    published.push({ version, publishedAtMs, manifest });
  }
  return published;
}
