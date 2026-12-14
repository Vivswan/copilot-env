// One GET with backoff for the reads behind a cooldown: a GitHub Releases page, an npm packument.
// A refusal the server meant (401, 404, a rate limit) gives up at once, since retrying would not
// fix it; a transient one (a server error, a bare 429 or 403, a dropped connection) is retried, so
// a fault resolves instead of reading as a spurious "nothing found".
import { retry } from "@std/async";
import type { Fetch } from "./fetch.ts";

// The endpoints occasionally 5xx, rate-limit, or drop; a few backed-off retries resolve those.
// GitHub answers a spent or burst-flagged address with 403 or 429 alike.
const RETRYABLE_STATUSES = new Set([403, 408, 425, 429, 500, 502, 503, 504]);

// GitHub's rate-limit statuses; a refusal under one is read for its rate-limit signals.
const RATE_LIMIT_STATUSES = new Set([403, 429]);

// A GitHub rate-limit refusal's body names the rate limit; the phrase is read, never the exact wording.
const RATE_LIMIT_MESSAGE = /rate limit/i;

// Three backoffs doubling from RETRY_BASE_MS before the fault reads as nothing found.
const MAX_FETCH_ATTEMPTS = 4;

// The first backoff (doubled, jittered); RetryFetchOptions.retryBaseMs overrides it, tests with 0.
const RETRY_BASE_MS = 400;

export interface RetryFetchOptions {
  fetchImpl?: Fetch;
  retryBaseMs?: number;
}

/** What one read came to: the text, a refusal the server meant (a non-retryable status), or
 *  nothing (a thrown fetch: network, DNS, a reset connection; or the attempts ran out). */
export type FetchedText =
  | { kind: "text"; text: string }
  | { kind: "refused"; status: number }
  | { kind: "failed" };

/** GitHub's rate-limit refusal, by any signal its page names: `retry-after`,
 *  `x-ratelimit-remaining: 0`, or the message. GitHub names the wait (that reset, that delay, else
 *  a minute), never a backoff of seconds, so it is refused at once; a bare 403 or 429 is retried. */
async function rateLimited(res: Response): Promise<boolean> {
  if (!RATE_LIMIT_STATUSES.has(res.status)) return false;
  if (res.headers.has("retry-after")) return true;
  if (res.headers.get("x-ratelimit-remaining") === "0") return true;
  return RATE_LIMIT_MESSAGE.test(await res.text());
}

/** One GET under the backoff above: the text, a refusal with its status, or failed with none (a
 *  thrown fetch, or the attempts ran out on a retryable status). */
export async function fetchTextWithRetry(
  url: string,
  headers: Record<string, string>,
  opts: RetryFetchOptions = {},
): Promise<FetchedText> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  // A refusal returns from the callback: to `retry` that is a success, so it comes straight back
  // after one attempt. No ceiling on the backoff: the library's default of 60s would refuse any
  // `retryBaseMs` above it.
  try {
    return await retry(
      async (): Promise<FetchedText> => {
        const res = await fetchImpl(url, { headers });
        if (res.ok) return { kind: "text", text: await res.text() };
        if (RETRYABLE_STATUSES.has(res.status) && !(await rateLimited(res))) {
          throw new Error(`HTTP ${res.status}`);
        }
        return { kind: "refused", status: res.status };
      },
      {
        maxAttempts: MAX_FETCH_ATTEMPTS,
        minTimeout: opts.retryBaseMs ?? RETRY_BASE_MS,
        maxTimeout: Number.POSITIVE_INFINITY,
        multiplier: 2,
        jitter: 1,
      },
    );
  } catch {
    return { kind: "failed" };
  }
}
