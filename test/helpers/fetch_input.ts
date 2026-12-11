// The fetch stubs the tests hand a seam: one builder over an answer function, the JSON body
// stub the price and credits reads share, and the hand-written /models catalog the identity
// probes answer with. A stub's call log reads the address off whichever of `fetch`'s three input
// spellings the caller passed, so a test asserts on one string whatever the code under test built.

import type { ModelListEntry } from "../../src/copilot/models/model_list.ts";

/** The URL a fetch input addresses: the string itself, a URL's href, or a Request's url. */
export function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

export interface FetchStub {
  /** Typed as the global so it fits either seam (`Fetch` and `typeof fetch`); nothing reads its statics. */
  fetch: typeof fetch;

  /** How many calls reached the stub, a cache hit being the call that never did. */
  calls: number;
}

/** A fetch whose every call `answer` decides from the address and the init. A synchronous throw
 *  in `answer` escapes the call itself, as it did from the hand-written stubs this replaces. */
export function fetchStub(
  answer: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
): FetchStub {
  const stub: FetchStub = {
    calls: 0,
    fetch: ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      stub.calls++;
      return Promise.resolve(answer(requestUrl(input), init));
    }) as typeof fetch,
  };
  return stub;
}

/** Serves `body` as JSON to every URL. `fail` rejects every call with the TypeError the real
 *  transport throws, the URL in its message; an aborted signal rejects with its reason first, as
 *  the transport does. */
export function jsonFetchStub(body: unknown, opts: { fail?: boolean } = {}): FetchStub {
  return fetchStub((url, init) => {
    if (init?.signal?.aborted) return Promise.reject(init.signal.reason);
    if (opts.fail) return Promise.reject(new TypeError(`error sending request for url (${url})`));
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
}

function stubCatalogIds(size: number): string[] {
  return Array.from({ length: size }, (_, i) => `m${i}`);
}

/** A stub catalog of `size` entries (`m0`, `m1`, ...) plus `extra`, as a survey reads it
 *  (parseModelList: id order, every other field absent), so a stub and its expectation share one
 *  spelling. */
export function catalogEntries(size: number, extra: readonly string[] = []): ModelListEntry[] {
  return [...stubCatalogIds(size), ...extra].sort().map((id) => ({
    id,
    name: null,
    vendor: null,
    type: null,
    contextWindow: null,
    maxOutput: null,
    preview: false,
    reasoningEfforts: null,
  }));
}

/** A 2xx /models answer of `size` entries, in generation order, plus `extra` ids after them. */
export function catalogResponse(size: number, extra: readonly string[] = []): Response {
  const ids = [...stubCatalogIds(size), ...extra];
  return new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), { status: 200 });
}
