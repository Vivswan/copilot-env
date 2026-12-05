// One discriminated read behind config.ts's managed-config sites, so each site's error
// POLICY (throw, skip, seed a default) stays a small visible switch. "unparseable" is distinct so
// write paths can refuse to clobber a config that exists but could not be read: a hand-edit typo
// must never cost the user their config.toml.
import { errMessage } from "../../lib/errors/error.ts";
import { isEnoent } from "../../lib/fs/errno.ts";
import * as fs from "../../lib/fs/facade.ts";
import { dottedKey, isRecord } from "../../lib/text/json.ts";
import { isTomlTable, parseToml, stringifyToml } from "../../lib/text/toml.ts";

export type CodexTomlRead =
  | { kind: "absent" }
  | { kind: "ok"; doc: Record<string, unknown> }
  | { kind: "unparseable"; error: string };

// TOML's own insignificant whitespace (spaces, tabs, LF/CRLF) after the one leading BOM parseToml also drops.
const BLANK_TOML = /^\ufeff?(?:[ \t\n]|\r\n)*$/;

/** Any filesystem error but ENOENT THROWS raw, so a caller cannot mistake an unreadable config for
 *  a missing one. A blank document reads as "absent": it carries nothing worth preserving, and
 *  the seed-a-default site (loadOrCreateConfig) treats it like a missing file. Blank is BLANK_TOML,
 *  NOT String.trim(): trim also eats an NBSP or a lone CR, which the parser rejects, and a rejected
 *  file must read as "unparseable" (refuse to clobber), never as "absent". Read through the
 *  facade, so a dry run's planned content answers in place of the disk. */
export function readCodexToml(path: string): CodexTomlRead {
  let text: string;
  try {
    text = fs.readText(path);
  } catch (e) {
    if (isEnoent(e)) return { kind: "absent" };
    throw e;
  }
  if (BLANK_TOML.test(text)) return { kind: "absent" };
  try {
    return { kind: "ok", doc: parseToml(text) };
  } catch (e) {
    // smol-toml quotes the offending source line in its message, which for a static-key config can
    // be the bearer itself; callers log this diagnostic.
    return {
      kind: "unparseable",
      error: errMessage(e).replace(/Bearer \S+/g, "Bearer <redacted>"),
    };
  }
}

/** The leaf the static-key write bakes the bearer into. */
export function codexBearerLeaf(providerId: string): string {
  return `model_providers.${providerId}.http_headers.Authorization`;
}

/** The dotted keys of the authorization headers in one `http_headers` table at `path`.
 *  Case-insensitive, as HTTP reads the header name (a user's own `authorization` spelling is a
 *  bearer too). */
function bearerHeaderLeaves(headers: Record<string, unknown>, path: readonly string[]): string[] {
  return Object.keys(headers)
    .filter((header) => header.toLowerCase() === "authorization")
    .map((header) => dottedKey([...path, header]));
}

/** Every table is walked, not just the managed providers: a legacy `[profiles.<name>]` table a
 *  migration still moves carries one too. */
export function codexBearerLeaves(doc: Record<string, unknown>): string[] {
  const leaves: string[] = [];
  const walk = (value: unknown, path: readonly string[]): void => {
    if (!isTomlTable(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (key === "http_headers" && isRecord(child)) {
        leaves.push(...bearerHeaderLeaves(child, [...path, key]));
      }
      walk(child, [...path, key]);
    }
  };
  walk(doc, []);
  return leaves;
}

/** The file's current bearers are redacted too: a table a migration renames leaves its old bearer
 *  as a row that goes. The non-secret rows print attribute by attribute; a bearer prints
 *  `<redacted>`. In place, as Codex itself writes it: a user's symlinked config.toml stays a
 *  link. */
export function saveCodexToml(path: string, doc: Record<string, unknown>, detail?: string): void {
  const current = readCodexToml(path);
  const secretKeys = new Set([
    ...codexBearerLeaves(doc),
    ...(current.kind === "ok" ? codexBearerLeaves(current.doc) : []),
  ]);
  fs.writeText(path, stringifyToml(doc), { atomic: false, detail, secretKeys });
}
