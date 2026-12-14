import { describe } from "bun:test";
import { updatePreviewMessage } from "../../../src/commands/maintain/update.ts";
import {
  parseReleasesJson,
  pickAged,
  type Release,
  resolveAged,
  resolveTarget,
} from "../../../src/install/resolve-release.ts";
import { must } from "../../../src/lib/errors/assert.ts";
import { CopilotEnvState } from "../../../src/store/env_state.ts";
import { envSnapshot, isolateProxyHome } from "../../helpers/env.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";

// resolve-release.ts is the single source of truth for which release `agent
// update` and the autoupdate preflight move to. The network side is thin; the
// logic worth testing is parsing + selection.

// Seconds since the epoch, the unit Release.dateSeconds holds.
const secs = (iso: string): number => Math.floor(Date.parse(iso) / 1000);

// A release row in the GitHub Releases API's shape.
const rel = (tag: string, date: string, over: Record<string, unknown> = {}): unknown => ({
  tag_name: tag,
  published_at: date,
  draft: false,
  prerelease: false,
  ...over,
});

// The Release the parser yields for rel(tag, date): the tag and its seconds.
const parsed = (tag: string, date: string): Release => ({ tag, dateSeconds: secs(date) });

test("updatePreviewMessage lists the steps one per line and names the migration preview", () => {
  const rows: Array<[boolean, string]> = [
    [true, "  verify its checksum and build provenance"],
    [false, "  verify its checksum"],
  ];
  for (const [provenance, verify] of rows) {
    expect(String(updatePreviewMessage("v1.0.0", "v1.2.3", provenance)), String(provenance)).toBe(
      [
        "Would download the v1.2.3 release for this platform.",
        verify,
        "  let the new binary lay down its runtime files",
        "  flip current to it",
        "  refresh the launcher shims",
        "  run the migrations v1.0.0 -> v1.2.3",
        "Then:",
        "  agent migrate 1.0.0 1.2.3 --dry-run  preview the migrations",
      ].join("\n"),
    );
  }
});

test("parseReleasesJson keeps published vX.Y.Z releases newest-first, drops the rest, and counts the page's rows", () => {
  const rows: { name: string; json: string; releases: Release[]; count: number }[] = [
    {
      name: "sorted newest-first",
      json: JSON.stringify([
        rel("v1.9.0", "2026-05-27T00:00:00Z"),
        rel("v3.0.0", "2026-06-05T00:00:00Z"),
      ]),
      releases: [
        parsed("v3.0.0", "2026-06-05T00:00:00Z"),
        parsed("v1.9.0", "2026-05-27T00:00:00Z"),
      ],
      count: 2,
    },
    {
      name: "drafts, prereleases, and non-vX.Y.Z tags are skipped but still counted",
      json: JSON.stringify([
        rel("v1.0.0", "2026-06-01T00:00:00Z"),
        rel("v1.1.0", "2026-06-02T00:00:00Z", { draft: true }),
        rel("v1.2.0", "2026-06-03T00:00:00Z", { prerelease: true }),
        rel("v1.3.0-rc1", "2026-06-04T00:00:00Z"),
        rel("nightly", "2026-06-05T00:00:00Z"),
      ]),
      releases: [parsed("v1.0.0", "2026-06-01T00:00:00Z")],
      count: 5,
    },
    // A draft's assets are not publicly downloadable, so it is never a target.
    {
      name: "a draft alone leaves nothing",
      json: JSON.stringify([rel("v3.0.0", "2026-06-05T00:00:00Z", { draft: true })]),
      releases: [],
      count: 1,
    },
    {
      name: "created_at stands in for a missing published_at",
      json: JSON.stringify([{ tag_name: "v1.0.0", created_at: "2026-06-01T00:00:00Z" }]),
      releases: [parsed("v1.0.0", "2026-06-01T00:00:00Z")],
      count: 1,
    },
    { name: "invalid JSON", json: "not json", releases: [], count: 0 },
    { name: "an API error object", json: '{"message":"Not Found"}', releases: [], count: 0 },
    { name: "an empty array", json: "[]", releases: [], count: 0 },
  ];
  for (const { name, json, releases, count } of rows) {
    expect(parseReleasesJson(json), name).toEqual({ releases, rows: count });
  }
});

test("pickAged selects the newest release old enough, or nothing", () => {
  const now = secs("2026-06-06T00:00:00Z");
  const { releases } = parseReleasesJson(
    JSON.stringify([
      rel("v3.0.0", "2026-06-05T00:00:00Z"), // 1 day old
      rel("v1.9.0", "2026-05-27T00:00:00Z"), // 10 days old
      rel("v1.8.0", "2026-05-07T00:00:00Z"), // 30 days old
    ]),
  );
  const fresh = parseReleasesJson(JSON.stringify([rel("v4.0.0", "2026-06-05T23:00:00Z")]));
  const rows: { name: string; pick: () => Release | null; tag: string | null }[] = [
    {
      name: "pickAged(7) skips the too-fresh release",
      pick: () => pickAged(releases, now, 7),
      tag: "v1.9.0",
    },
    { name: "pickAged(0) is the latest", pick: () => pickAged(releases, now, 0), tag: "v3.0.0" },
    {
      name: "pickAged is null when none is old enough",
      pick: () => pickAged(fresh.releases, now, 7),
      tag: null,
    },
  ];
  for (const { name, pick, tag } of rows) {
    expect(pick()?.tag ?? null, name).toBe(tag);
  }
});

/** A fetch stub answering each `page=N` from `pages` (a short page is the last), or the status. */
function pagedFetch(pages: unknown[][], failPage?: number) {
  const seen: number[] = [];
  const fetchImpl = (input: string | URL | Request): Promise<Response> => {
    const page = Number(new URL(String(input)).searchParams.get("page"));
    seen.push(page);
    if (page === failPage) return Promise.resolve(new Response("", { status: 404 }));
    return Promise.resolve(Response.json(pages[page - 1] ?? []));
  };
  return { fetchImpl, seen };
}

/** The unit daysAgo counts in. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** A published_at this many days before now, in the API's ISO form. */
const daysAgo = (days: number): string => new Date(Date.now() - days * DAY_MS).toISOString();

/** A full page of too-fresh prereleases: what a vendor that publishes many alphas a day returns first. */
const FRESH_PAGE: unknown[] = Array.from({ length: 100 }, (_, i) =>
  rel(`v9.0.0-alpha.${i}`, daysAgo(0), { prerelease: true }),
);

/** The source resolveAged reads: a repo and the tag pattern its stable releases match. */
const COPILOT_ENV = { repo: "example/repo", tagPattern: /^v\d+\.\d+\.\d+$/ };

// The vendors' release lists are longer than one API page, and a page can be all prereleases;
// a one-page read called a week-old release absent and, before that, picked a fresher one.
test("resolveAged reads pages until one holds a release old enough, stops at a short page with the oldest it saw, and reports an unread page", async () => {
  const rows: {
    name: string;
    pages: unknown[][];
    failPage?: number;
    days: number;
    result: Awaited<ReturnType<typeof resolveAged>>;
    seen: number[];
  }[] = [
    {
      name: "the pick sits on page two",
      pages: [FRESH_PAGE, [rel("v2.0.0", daysAgo(2)), rel("v1.0.0", daysAgo(9))]],
      days: 7,
      result: { kind: "release", release: { tag: "v1.0.0", dateSeconds: expect.any(Number) } },
      seen: [1, 2],
    },
    {
      name: "a short page ends the read with the oldest stable release seen",
      pages: [[rel("v2.0.0", daysAgo(2)), rel("v1.0.0", daysAgo(3))]],
      days: 7,
      result: { kind: "none", oldest: { tag: "v1.0.0", dateSeconds: expect.any(Number) } },
      seen: [1],
    },
    {
      name: "five full pages with nothing old enough give up",
      pages: [
        FRESH_PAGE,
        FRESH_PAGE,
        FRESH_PAGE,
        FRESH_PAGE,
        FRESH_PAGE,
        [rel("v1.0.0", daysAgo(9))],
      ],
      days: 7,
      result: { kind: "none", oldest: null },
      seen: [1, 2, 3, 4, 5],
    },
    {
      name: "a page that cannot be read is unread, whatever the pages before it held",
      pages: [FRESH_PAGE],
      failPage: 2,
      days: 7,
      result: { kind: "unread" },
      seen: [1, 2],
    },
  ];
  for (const row of rows) {
    const { fetchImpl, seen } = pagedFetch(row.pages, row.failPage);
    const result = await resolveAged(COPILOT_ENV, row.days, { fetchImpl, retryBaseMs: 0 });
    expect(result, row.name).toEqual(row.result);
    expect(seen, row.name).toEqual(row.seen);
  }
});

// copilot-env's own update keeps installing something from a repository whose every release is
// fresh (the first weeks of a new repository), where a vendor install must not.
test("resolveTarget with a cooldown falls back to the oldest release when none is old enough", async () => {
  const { fetchImpl } = pagedFetch([[rel("v2.0.0", daysAgo(2)), rel("v1.0.0", daysAgo(3))]]);
  const target = await resolveTarget(7, { fetchImpl, retryBaseMs: 0 });
  expect(target?.tag).toBe("v1.0.0");
});

describe("resolveTarget retry (de-flakes the release lookup)", () => {
  const releasesJson = JSON.stringify([rel("v1.0.0", "2026-06-01T00:00:00Z")]);

  /** A lookup over `answer`, anonymous unless `token` says otherwise (the pick stays out). */
  function resolveWith(
    answer: (init?: RequestInit) => Promise<Response>,
    token: string | null = null,
  ): Promise<Release | null> {
    return resolveTarget(null, {
      fetchImpl: (_input: string, init?: RequestInit) => answer(init),
      retryBaseMs: 0,
      token,
    });
  }

  /** One attempt's outcome: a thrown fetch, a bare status, or a status with its headers or body. */
  type Attempt =
    | number
    | "throw"
    | { status: number; headers?: Record<string, string>; body?: string };

  // GitHub answers a spent or burst-flagged address with 403 or 429 alike: an anonymous read from
  // a shared egress address was refused with 403 while the same read carrying a token passed. A
  // rate-limit refusal names its wait (a reset, a retry-after, else a minute), so a retry within
  // seconds only spends requests GitHub asks a limited client not to make.
  test("retries transient failures, gives up at once on a 404, an anonymous 401, or a rate limit, and stops after the last attempt", async () => {
    const rows: { name: string; attempts: Attempt[]; tag: string | null; calls: number }[] = [
      {
        name: "a thrown error, then a 503, then success",
        attempts: ["throw", 503, 200],
        tag: "v1.0.0",
        calls: 3,
      },
      {
        name: "a bare 403, then success",
        attempts: [403, 200],
        tag: "v1.0.0",
        calls: 2,
      },
      {
        name: "a 403 with the budget spent (x-ratelimit-remaining: 0) is not retried",
        attempts: [{ status: 403, headers: { "x-ratelimit-remaining": "0" } }],
        tag: null,
        calls: 1,
      },
      {
        name: "a 429 with retry-after (a burst) is not retried",
        attempts: [{ status: 429, headers: { "retry-after": "60" } }],
        tag: null,
        calls: 1,
      },
      {
        name: "a 403 saying so in its body (a secondary limit, no header) is not retried",
        attempts: [
          { status: 403, body: '{"message":"You have exceeded a secondary rate limit."}' },
        ],
        tag: null,
        calls: 1,
      },
      {
        name: "a 503 with retry-after is a server error still: retried",
        attempts: [{ status: 503, headers: { "retry-after": "1" } }, 200],
        tag: "v1.0.0",
        calls: 2,
      },
      { name: "a 404 is not retried", attempts: [404], tag: null, calls: 1 },
      { name: "an anonymous 401 is not retried", attempts: [401], tag: null, calls: 1 },
      {
        name: "a persistent 503 exhausts the attempts",
        attempts: [503, 503, 503, 503],
        tag: null,
        calls: 4,
      },
    ];
    for (const { name, attempts, tag, calls } of rows) {
      let seen = 0;
      const resolved = await resolveWith(() => {
        const outcome = attempts[seen] ?? 200;
        seen++;
        if (outcome === "throw") return Promise.reject(new Error("ECONNRESET"));
        const attempt = typeof outcome === "number" ? { status: outcome } : outcome;
        const body = attempt.status === 200 ? releasesJson : (attempt.body ?? "");
        return Promise.resolve(
          new Response(body, { status: attempt.status, headers: attempt.headers }),
        );
      });
      expect(resolved?.tag ?? null, name).toBe(tag);
      expect(seen, name).toBe(calls);
    }
  });

  // A stored token GitHub no longer accepts (rotated at its source, revoked) must not turn a
  // public read into the 401 the anonymous lookup never had.
  test("a 401 on the token at hand reads that page again anonymously, once", async () => {
    const rows: { name: string; anonymous: number; tag: string | null }[] = [
      { name: "the anonymous read succeeds", anonymous: 200, tag: "v1.0.0" },
      { name: "the anonymous read is refused too: no third read", anonymous: 401, tag: null },
    ];
    for (const row of rows) {
      const bearers: boolean[] = [];
      const resolved = await resolveWith((init) => {
        const bearer = new Headers(init?.headers).has("authorization");
        bearers.push(bearer);
        const status = bearer ? 401 : row.anonymous;
        return Promise.resolve(new Response(status === 200 ? releasesJson : "", { status }));
      }, "ghp_stale");
      expect(resolved?.tag ?? null, row.name).toBe(row.tag);
      expect(bearers, row.name).toEqual([true, false]);
    }
  });

  test("the drop holds for the lookup's remaining pages", async () => {
    const reads: [page: number, bearer: boolean][] = [];
    const fetchImpl = (input: string, init?: RequestInit): Promise<Response> => {
      const page = Number(new URL(input).searchParams.get("page"));
      const bearer = new Headers(init?.headers).has("authorization");
      reads.push([page, bearer]);
      if (bearer) return Promise.resolve(new Response("", { status: 401 }));
      return Promise.resolve(Response.json(page === 1 ? FRESH_PAGE : [rel("v1.0.0", daysAgo(9))]));
    };
    const aged = await resolveAged(COPILOT_ENV, 7, {
      fetchImpl,
      retryBaseMs: 0,
      token: "ghp_stale",
    });
    expect(aged).toEqual({
      kind: "release",
      release: { tag: "v1.0.0", dateSeconds: expect.any(Number) },
    });
    expect(reads).toEqual([
      [1, true],
      [1, false],
      [2, false],
    ]);
  });

  // The pick (githubApiToken) at the boundary it serves: what the request carries. Under the
  // suite the live-lookups knob keeps gh out, so "nothing at hand" needs no gh-free PATH.
  test("the request carries the token at hand: the stored credential over the shell's, the shell's with none stored, none when nothing is at hand", async () => {
    const rows: {
      name: string;
      stored: string | null;
      env: Record<string, string>;
      authorization: string | null;
    }[] = [
      {
        name: "the stored credential over the shell's",
        stored: "ghu_stored",
        env: { GH_TOKEN: "ghp_shell", GITHUB_TOKEN: "ghp_shell" },
        authorization: "Bearer ghu_stored",
      },
      {
        name: "the shell's with nothing stored",
        stored: null,
        env: { GITHUB_TOKEN: "ghp_shell" },
        authorization: "Bearer ghp_shell",
      },
      { name: "nothing at hand", stored: null, env: {}, authorization: null },
    ];
    const restoreEnv = envSnapshot();
    let home = "";
    try {
      for (const row of rows) {
        home = removeDir(home);
        home = isolateProxyHome("copilot-update-token-");
        Object.assign(process.env, row.env);
        if (row.stored !== null) {
          new CopilotEnvState().setCredential(null, {
            kind: "stored",
            provider: "gh-token",
            token: row.stored,
          });
        }
        const sent: Headers[] = [];
        const resolved = await resolveTarget(null, {
          fetchImpl: (_input: string, init?: RequestInit) => {
            sent.push(new Headers(init?.headers));
            return Promise.resolve(new Response(releasesJson, { status: 200 }));
          },
          retryBaseMs: 0,
        });
        expect(resolved?.tag, row.name).toBe("v1.0.0");
        const headers = must(sent[0], `${row.name}: the fetch stub saw the one request`);
        expect(headers.get("authorization"), row.name).toBe(row.authorization);
        expect(headers.get("accept"), row.name).toBe("application/vnd.github+json");
      }
    } finally {
      restoreEnv();
      removeDir(home);
    }
  });
});
