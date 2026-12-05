import { BlockList, isIP } from "node:net";

/** An IPv4-mapped IPv6 address (`::ffff:7f00:1`, the URL parser's spelling) matches the IPv4 subnet by itself. */
const LOOPBACK = new BlockList();

LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

/** THE one loopback test for a URL's hostname (as `new URL().hostname` spells it): the whole
 *  127.0.0.0/8 block, `::1` and its IPv4-mapped forms (bracketed), and `localhost` with or without
 *  the trailing dot. Owned here so the `host` validator (store/config_registry.ts), isDirectBaseUrl
 *  (copilot/integration_identity.ts), and the proxy's origin parser (proxy/port.ts) can never
 *  disagree on what a Copilot host is not. */
export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost") return true;
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const family = isIP(bare);
  return family !== 0 && LOOPBACK.check(bare, family === 6 ? "ipv6" : "ipv4");
}
