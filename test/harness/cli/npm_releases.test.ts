import { parsePackument, resolveAgedNpm } from "../../../src/harness/cli/npm_releases.ts";
import type { RetryFetchOptions } from "../../../src/lib/net/retry_fetch.ts";
import { MILLISECONDS_PER_DAY } from "../../../src/lib/time/time.ts";
import { expect, test } from "../../helpers/testing.ts";

/** The clock every age below is measured from, fixed so the rows never drift. */
const NOW = Date.UTC(2026, 11, 9);

/** A publish instant `msAgo` before NOW, as npm prints it. */
const at = (msAgo: number): string => new Date(NOW - msAgo).toISOString();

/** An age of `n` days in milliseconds, the unit the rows below are written in. */
const days = (n: number): number => n * MILLISECONDS_PER_DAY;

/** A hand-written packument in the registry's shape: `latest` is the stable channel's pointer and
 *  `alpha` runs ahead of it under plain version numbers; `time` dates an unpublished version
 *  (0.0.1) that `versions` no longer holds; 2.3.9 is 800 ms short of seven days old. */
function packument(distTags: Record<string, string> | null): string {
  return JSON.stringify({
    ...(distTags === null ? {} : { "dist-tags": distTags }),
    time: {
      created: at(days(60)),
      modified: at(0),
      "0.0.1": at(days(60)),
      "2.3.4": at(days(20)),
      "2.3.8-alpha.1": at(days(9)),
      "2.3.9": at(days(7) - 800),
      "2.4.0": at(days(2)),
      "2.4.7": at(0),
    },
    versions: { "2.3.4": {}, "2.3.8-alpha.1": {}, "2.3.9": {}, "2.4.0": {}, "2.4.7": {} },
  });
}

const TAGS = { latest: "2.4.0", alpha: "2.4.7" };

/** A fetch answering every request with one status and body, recording the URLs asked. */
function answering(
  status: number,
  body: string,
  asked: string[] = [],
): NonNullable<RetryFetchOptions["fetchImpl"]> {
  return (input) => {
    asked.push(String(input));
    return Promise.resolve(new Response(body, { status }));
  };
}

// The Grok installer takes any version number its CDN holds, alpha-channel builds included, and
// npm's `time` map dates them all: a pick that read the map alone would land an alpha build
// (2.4.7 above `latest` 2.4.0), a suffixed prerelease, or a version since unpublished. A `latest`
// tag that is no plain version gives no ceiling to cap at, and one the comparator cannot order
// (`01.0.0`) would fail open; both read as unusable rather than admitting every build.
test("parsePackument keeps the stable versions still published and no newer than the latest tag, newest first, and reads a document whose latest tag is missing, suffixed, or uncomparable as unusable", () => {
  expect(parsePackument(packument(TAGS))).toEqual([
    { tag: "2.4.0", publishedAtMs: NOW - days(2) },
    { tag: "2.3.9", publishedAtMs: NOW - days(7) + 800 },
    { tag: "2.3.4", publishedAtMs: NOW - days(20) },
  ]);
  expect(parsePackument(packument({ latest: "next" }))).toBeNull();
  expect(parsePackument(packument({ latest: "01.0.0" }))).toBeNull();
  expect(parsePackument(packument(null))).toBeNull();
  expect(parsePackument("<html>")).toBeNull();
  expect(parsePackument(JSON.stringify({ versions: {} }))).toBeNull();
});

// One registry read holds every version, so there is no page walk: the pick, the none-old-enough
// answer with the oldest named, and an unread answer for a refused or unparseable response all
// come from that one GET at the package's registry URL (its scope slash encoded as npm serves it).
// The age is compared to the millisecond: 800 ms short of seven days is not seven days old.
test("resolveAgedNpm reads the package once at its registry URL, compares ages to the millisecond, and answers release, none with the oldest, or unread", async () => {
  const asked: string[] = [];
  const ok: RetryFetchOptions = {
    fetchImpl: answering(200, packument(TAGS), asked),
    retryBaseMs: 0,
  };
  expect(await resolveAgedNpm("@example/cli", 7, ok, NOW)).toEqual({
    kind: "release",
    release: { tag: "2.3.4", dateSeconds: Math.floor((NOW - days(20)) / 1000) },
  });
  expect(await resolveAgedNpm("@example/cli", 7, ok, NOW + 800)).toEqual({
    kind: "release",
    release: { tag: "2.3.9", dateSeconds: Math.floor((NOW - days(7) + 800) / 1000) },
  });
  expect(asked).toEqual([
    "https://registry.npmjs.org/@example%2Fcli",
    "https://registry.npmjs.org/@example%2Fcli",
  ]);
  expect(await resolveAgedNpm("@example/cli", 30, ok, NOW)).toEqual({
    kind: "none",
    oldest: { tag: "2.3.4", dateSeconds: Math.floor((NOW - days(20)) / 1000) },
  });
  const refused: RetryFetchOptions = { fetchImpl: answering(404, ""), retryBaseMs: 0 };
  expect(await resolveAgedNpm("@example/cli", 7, refused, NOW)).toEqual({ kind: "unread" });
  const html: RetryFetchOptions = { fetchImpl: answering(200, "<html>"), retryBaseMs: 0 };
  expect(await resolveAgedNpm("@example/cli", 7, html, NOW)).toEqual({ kind: "unread" });
});
