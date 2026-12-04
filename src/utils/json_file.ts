// The one loader behind every JSON settings file an agent also writes (Claude's settings.json,
// agy's): what the writers merge their managed keys into. Read through the facade, so a dry run's
// planned content answers.
import { isEnoentOrNotdir } from "./fs.ts";
import * as fs from "./fs_facade.ts";
import { parseJsonRecord } from "./json.ts";

/** Absent or empty gives `{}`; a malformed or unreadable file throws, so settings we could not
 *  read are never overwritten. Absence is fs.readTextResult's: ENOENT or ENOTDIR with no entry at
 *  the path, so a dangling symlink is unreadable, never a blank slate written through. */
export function loadJsonObject(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = fs.readText(path);
  } catch (e) {
    if (isEnoentOrNotdir(e) && fs.entryAbsent(path)) return {};
    throw e;
  }
  if (text.trim() === "") return {};
  const doc = parseJsonRecord(text);
  if (doc === null) throw new Error(`${path} is not valid JSON; refusing to overwrite it`);
  return doc;
}
