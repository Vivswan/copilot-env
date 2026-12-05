// An arrow over globalThis.fetch rather than the function itself: the global is read at call time,
// so a module-level seam sees a test's stub, and the plain signature takes any stub without
// `.preconnect`.

/** THE default behind every injectable fetch seam (`opts.fetchImpl ?? defaultFetch`). */
export const defaultFetch = (
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> => globalThis.fetch(input, init);

/** fetch's shape as the seams call it, a URL string and an init: the one type a test's stub
 *  satisfies to keep every registry, probe, and credits read offline. */
export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
