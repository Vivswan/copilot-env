// One GET with backoff for the reads behind a cooldown: a GitHub Releases page, an npm packument.
// A non-retryable status (401, 404) gives up at once, since retrying would not fix it; a transient
// one (5xx, 429, a dropped connection) is retried, so a fault resolves instead of reading as a
// spurious "nothing found".
import { retry } from "@std/async";
import type { Fetch } from "./fetch.ts";

// The endpoints occasionally 5xx, rate-limit, or drop; a few backed-off retries resolve those.
const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

// Three backoffs doubling from RETRY_BASE_MS before the fault reads as nothing found.
const MAX_FETCH_ATTEMPTS = 4;

// The first backoff (doubled, jittered); RetryFetchOptions.retryBaseMs overrides it, tests with 0.
const RETRY_BASE_MS = 400;

export interface RetryFetchOptions {
  fetchImpl?: Fetch;
  retryBaseMs?: number;
}

/** The response text, or null for a non-retryable status, a thrown fetch (network, DNS, a reset
 *  connection), or attempts run out. */
export async function fetchTextWithRetry(
  url: string,
  headers: Record<string, string>,
  opts: RetryFetchOptions = {},
): Promise<string | null> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  // A non-retryable status returns null from the callback: to `retry` that is a success, so it
  // comes straight back after one attempt. No ceiling on the backoff: the library's default of
  // 60s would refuse any `retryBaseMs` above it.
  try {
    return await retry(
      async () => {
        const res = await fetchImpl(url, { headers });
        if (res.ok) return await res.text();
        if (RETRYABLE_STATUSES.has(res.status)) throw new Error(`HTTP ${res.status}`);
        return null;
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
    return null;
  }
}
