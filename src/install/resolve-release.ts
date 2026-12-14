// The one source of "which GitHub release to install / update to", read from the Releases REST
// API: copilot-env's own releases for `agent update` and the autoupdate preflight, and the agent
// CLI vendors' for `agent shell clis --cooldown`. install.sh / install.ps1 resolve `latest`
// themselves: they run before anything of ours is on disk.
//
// Every read carries the GitHub token at hand (githubApiToken), picked once per lookup: the
// anonymous limit of 60 reads an hour is per address, which every machine behind one egress
// shares, and a user has 5,000 of their own. With none the read is anonymous.

import { githubApiToken } from "../copilot/auth/github_api_token.ts";
import { fetchTextWithRetry, type RetryFetchOptions } from "../lib/net/retry_fetch.ts";
import { COPILOT_ENV_USER_AGENT } from "../lib/net/user_agent.ts";
import { SECONDS_PER_DAY } from "../lib/time/time.ts";

/** A repository whose releases are read. `repo` is `owner/name`; `tagPattern` admits its stable
 *  tags alone (a vendor marks prereleases, but a tag shape such as `rust-vX.Y.Z-alpha.N` is
 *  dropped here too). */
export interface ReleaseRepo {
  repo: string;
  tagPattern: RegExp;
}

/** copilot-env's own releases, for `agent update` and the autoupdate preflight. */
const COPILOT_ENV_RELEASES: ReleaseRepo = {
  repo: "Vivswan/copilot-env",
  tagPattern: /^v\d+\.\d+\.\d+$/,
};

/** The API's page ceiling, newest first. */
const PER_PAGE = 100;

/** An aged pick's page budget; daily vendor prereleases push a week-old stable past page one. */
const MAX_PAGES = 5;

/** How far back an aged pick looks, for the message that says nothing was old enough. */
export const AGED_RELEASE_HORIZON = PER_PAGE * MAX_PAGES;

function releasesApi(repo: string, page: number): string {
  return `https://api.github.com/repos/${repo}/releases?per_page=${PER_PAGE}&page=${page}`;
}

/** The Releases API's headers, with the bearer when a token is at hand. */
function githubHeaders(token: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2026-03-10",
    "User-Agent": COPILOT_ENV_USER_AGENT,
  };
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  return headers;
}

/** The tag picks the release and the running platform picks the asset within it
 *  (releaseAssetName, src/install/targets.ts), so nothing else from the API row is needed. */
export interface Release {
  tag: string;
  dateSeconds: number;
}

/** One API page: its stable releases newest-first, and the rows it held before the stable filter
 *  (fewer than PER_PAGE: the last page). */
export interface ReleasePage {
  releases: Release[];
  rows: number;
}

/** One API row as a stable release: neither draft nor prerelease, its tag admitted by
 *  `tagPattern`, with a readable publish (else creation) date; null for any other row. */
function stableRelease(item: unknown, tagPattern: RegExp): Release | null {
  if (typeof item !== "object" || item === null) return null;
  const r = item as Record<string, unknown>;
  if (r.draft === true || r.prerelease === true) return null;
  if (typeof r.tag_name !== "string" || !tagPattern.test(r.tag_name)) return null;
  const date = typeof r.published_at === "string" ? r.published_at : r.created_at;
  if (typeof date !== "string") return null;
  const dateSeconds = Math.floor(Date.parse(date) / 1000);
  if (!Number.isFinite(dateSeconds)) return null;
  return { tag: r.tag_name, dateSeconds };
}

/** Unparseable text, or an API error object, reads as an empty last page. */
export function parseReleasesJson(
  jsonText: string,
  tagPattern: RegExp = COPILOT_ENV_RELEASES.tagPattern,
): ReleasePage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { releases: [], rows: 0 };
  }
  if (!Array.isArray(parsed)) return { releases: [], rows: 0 };

  const releases: Release[] = [];
  for (const item of parsed) {
    const release = stableRelease(item, tagPattern);
    if (release !== null) releases.push(release);
  }
  // The API's order is not trusted; sort newest-first here.
  releases.sort((a, b) => b.dateSeconds - a.dateSeconds);
  return { releases, rows: parsed.length };
}

export function pickAged(releases: Release[], nowSeconds: number, days: number): Release | null {
  const cutoff = nowSeconds - days * SECONDS_PER_DAY;
  return releases.find((r) => r.dateSeconds <= cutoff) ?? null; // newest-first
}

/** The fetch and its retry base (src/lib/net/retry_fetch.ts), as the callers hand them in, and
 *  the token the reads carry: absent, the one at hand (githubApiToken); null, none. */
export interface ResolveOptions extends RetryFetchOptions {
  token?: string | null;
}

type PageReader = (source: ReleaseRepo, page: number) => Promise<ReleasePage | null>;

/** One lookup's reader. The token is picked once, and dropped for the lookup's remaining pages
 *  the first time GitHub rejects it (401), that page read again anonymously. */
function pageReader(opts: ResolveOptions): PageReader {
  let token = opts.token === undefined ? githubApiToken() : opts.token;
  return async (source, page) => {
    const url = releasesApi(source.repo, page);
    let read = await fetchTextWithRetry(url, githubHeaders(token), opts);
    if (read.kind === "refused" && read.status === 401 && token !== null) {
      token = null;
      read = await fetchTextWithRetry(url, githubHeaders(token), opts);
    }
    return read.kind === "text" ? parseReleasesJson(read.text, source.tagPattern) : null;
  };
}

async function resolveLatest(
  source: ReleaseRepo,
  opts: ResolveOptions = {},
): Promise<Release | null> {
  const page = await pageReader(opts)(source, 1);
  return page?.releases[0] ?? null;
}

export type AgedRelease =
  | { kind: "release"; release: Release }
  /** Nothing within AGED_RELEASE_HORIZON was old enough; `oldest` is the oldest stable release the
   *  pages held, null when they held none. */
  | { kind: "none"; oldest: Release | null }
  /** A page could not be read (offline, or the API refused after the retries). */
  | { kind: "unread" };

export async function resolveAged(
  source: ReleaseRepo,
  days: number,
  opts: ResolveOptions = {},
): Promise<AgedRelease> {
  const now = Date.now() / 1000;
  const read = pageReader(opts);
  let oldest: Release | null = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const listing = await read(source, page);
    if (listing === null) return { kind: "unread" };

    const pick = pickAged(listing.releases, now, days);
    if (pick !== null) return { kind: "release", release: pick };
    oldest = listing.releases.at(-1) ?? oldest;
    if (listing.rows < PER_PAGE) break;
  }
  return { kind: "none", oldest };
}

/** copilot-env's own next release, for `agent update` and the autoupdate preflight: the newest,
 *  or with a cooldown the newest at least that old, else the oldest known, so a repository whose
 *  every release is fresh still updates. Null when the lookup failed or found no release. */
export async function resolveTarget(
  cooldownDays: number | null,
  opts: ResolveOptions = {},
): Promise<Release | null> {
  if (cooldownDays === null) return await resolveLatest(COPILOT_ENV_RELEASES, opts);
  const aged = await resolveAged(COPILOT_ENV_RELEASES, cooldownDays, opts);
  switch (aged.kind) {
    case "release":
      return aged.release;
    case "none":
      return aged.oldest;
    case "unread":
      return null;
  }
}
