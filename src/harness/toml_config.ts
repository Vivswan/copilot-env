// The managed TOML config files (Codex's config.toml, Grok's) through one reader and one saver.
// The read is discriminated so each site's error POLICY (throw, skip, seed a default) stays a
// small visible switch; "unparseable" is distinct so a write path can refuse to clobber a config
// that exists but could not be read: a hand-edit typo must never cost the user their config.toml.
// The save redacts the file's secret leaves, before and after, from the write ledger's line.
import { errMessage } from "../lib/errors/error.ts";
import type { ShownValue } from "../lib/fs/disk.ts";
import { isEnoent } from "../lib/fs/errno.ts";
import * as fs from "../lib/fs/facade.ts";
import { parseToml } from "../lib/text/toml.ts";

export type TomlConfigRead =
  | { kind: "absent" }
  | { kind: "ok"; doc: Record<string, unknown> }
  | { kind: "unparseable"; error: string };

// TOML's own insignificant whitespace (spaces, tabs, LF/CRLF) after the one leading BOM parseToml also drops.
const BLANK_TOML = /^\ufeff?(?:[ \t\n]|\r\n)*$/;

/** Any filesystem error but ENOENT THROWS raw, so a caller cannot mistake an unreadable config for
 *  a missing one. A blank document reads as "absent": it carries nothing worth preserving, and
 *  the seed-a-default sites treat it like a missing file. Blank is BLANK_TOML, NOT String.trim():
 *  trim also eats an NBSP or a lone CR, which the parser rejects, and a rejected file must read as
 *  "unparseable" (refuse to clobber), never as "absent". Read through the facade, so a dry run's
 *  planned content answers in place of the disk. The parse error is the position alone
 *  (TomlSyntaxError): the file's text, a credential's line included, never rides in it. */
export function readTomlConfig(path: string): TomlConfigRead {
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
    return { kind: "unparseable", error: errMessage(e) };
  }
}

/** The dotted leaves of a document a dry run must print as `<redacted>` (src/lib/text/json.ts dottedKey). */
export type SecretLeaves = (doc: Record<string, unknown>) => string[];

/** The dotted leaves a dry run prints through a function of the value (a URL by host and path). */
export type ShownLeaves = (doc: Record<string, unknown>) => Readonly<Record<string, ShownValue>>;

/** `text` is the document already serialized (a writer serializes before any reservation it
 *  makes), `doc` the same document for the secret and shown leaves; the file's current leaves are
 *  taken too, so a table a pass renames or removes leaves its secret as a row that goes and its
 *  URL as a row shown the same way. In place, as the CLIs themselves write: a user's symlinked
 *  config.toml stays a link. */
export function saveTomlConfig(
  path: string,
  doc: Record<string, unknown>,
  text: string,
  secretLeaves: SecretLeaves,
  detail?: string,
  shownLeaves: ShownLeaves = () => ({}),
): void {
  const current = readTomlConfig(path);
  const before = current.kind === "ok" ? current.doc : null;
  const secretKeys = new Set([
    ...secretLeaves(doc),
    ...(before === null ? [] : secretLeaves(before)),
  ]);
  const shownKeys = { ...(before === null ? {} : shownLeaves(before)), ...shownLeaves(doc) };
  fs.writeText(path, text, { atomic: false, detail, secretKeys, shownKeys });
}
