import { createHash } from "node:crypto";

/** The one spelling behind every content key (a cache file name, a dedup key, a catalog digest),
 *  so two of them can never hash the same bytes two ways. */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
