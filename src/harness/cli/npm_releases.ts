// The npm registry's publish dates behind `--cooldown`, for a vendor whose installer takes an
// exact version and publishes the same builds to npm (the Grok CLI). The `latest` tag is the
// stable channel's pointer: a version above it is an alpha-channel build whatever its number looks
// like, so a tag that is no plain version reads as unread, never as no ceiling.
import * as v from "valibot";
import type { AgedRelease, Release } from "../../install/resolve-release.ts";
import {
  isStableVersion,
  PACKUMENT_SCHEMA,
  packumentUrl,
  publishedVersions,
} from "../../lib/net/npm_registry.ts";
import { fetchTextWithRetry, type RetryFetchOptions } from "../../lib/net/retry_fetch.ts";
import { COPILOT_ENV_USER_AGENT } from "../../lib/net/user_agent.ts";
import { toSemverString, versionLessThan } from "../../lib/text/semver.ts";
import { MILLISECONDS_PER_DAY } from "../../lib/time/time.ts";

/** The full packument: npm's abbreviated form (install-v1+json) has no `time` map to date versions by. */
const NPM_HEADERS = { Accept: "application/json", "User-Agent": COPILOT_ENV_USER_AGENT } as const;

/** The document as the registry serves it: JSON text, validated whole. */
const PACKUMENT_TEXT = v.pipe(v.string(), v.parseJson(), PACKUMENT_SCHEMA);

/** A published stable version with its publish instant, kept to the millisecond npm records. */
export interface NpmRelease {
  tag: string;
  publishedAtMs: number;
}

/** A plain version the comparator parses: the shape alone admits `01.0.0`, which the comparator
 *  cannot order and would fail open on. */
function comparable(version: string): boolean {
  return isStableVersion(version) && toSemverString(version) !== null;
}

/** The stable versions still published and no newer than the `latest` tag, newest first; null for
 *  text that is not a packument, or one whose `latest` tag is no comparable version to cap at. */
export function parsePackument(jsonText: string): NpmRelease[] | null {
  const parsed = v.safeParse(PACKUMENT_TEXT, jsonText);
  if (!parsed.success) return null;
  const latest = parsed.output["dist-tags"].latest;
  if (latest === undefined || !comparable(latest)) return null;

  const releases: NpmRelease[] = [];
  for (const { version, publishedAtMs } of publishedVersions(parsed.output)) {
    if (!comparable(version) || versionLessThan(latest, version)) continue;
    releases.push({ tag: version, publishedAtMs });
  }
  releases.sort((a, b) => b.publishedAtMs - a.publishedAtMs);
  return releases;
}

function asRelease(release: NpmRelease): Release {
  return { tag: release.tag, dateSeconds: Math.floor(release.publishedAtMs / 1000) };
}

/** The newest version at least `days` old as of `nowMs`, as resolveAged picks a GitHub release:
 *  one read, since the packument holds every version, and the age compared to the millisecond. */
export async function resolveAgedNpm(
  pkg: string,
  days: number,
  opts: RetryFetchOptions = {},
  nowMs: number = Date.now(),
): Promise<AgedRelease> {
  const read = await fetchTextWithRetry(packumentUrl(pkg), NPM_HEADERS, opts);
  const releases = read.kind === "text" ? parsePackument(read.text) : null;
  if (releases === null) return { kind: "unread" };

  const cutoffMs = nowMs - days * MILLISECONDS_PER_DAY;
  const pick = releases.find((release) => release.publishedAtMs <= cutoffMs);
  if (pick !== undefined) return { kind: "release", release: asRelease(pick) };
  const oldest = releases.at(-1);
  return { kind: "none", oldest: oldest === undefined ? null : asRelease(oldest) };
}
