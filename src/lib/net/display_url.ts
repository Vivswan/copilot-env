// How a report prints a URL an agent's config carries: the destination alone, never the raw text.

/** The `origin + pathname` of an `http:` or `https:` URL, which the URL standard makes exactly
 *  scheme, host, port, and path, so no shape carries userinfo, a query, or a fragment through;
 *  `<unparseable base_url>` for every other scheme (`blob:` wraps an inner URL in its pathname,
 *  `ftp:`, `ws:`) and for text no parser takes. */
export function displayUrl(url: string): string {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  if (parsed === null || !/^https?:$/.test(parsed.protocol)) return "<unparseable base_url>";
  return `${parsed.origin}${parsed.pathname}`;
}
