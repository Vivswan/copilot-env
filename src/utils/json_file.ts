// The one loader behind every JSON settings file an agent also writes (Claude's settings.json,
// agy's): what the writers merge their managed keys into. Read through the facade, so a dry run's
// planned content answers.
import { isEnoentOrNotdir } from "./fs.ts";
import * as fs from "./fs_facade.ts";
import { parseJsonRecord } from "./json.ts";

/** Absent or empty gives `{}`; a malformed file throws, so settings we could not read are never
 *  overwritten. Absence agrees with fs.readTextResult's "absent" (ENOENT or ENOTDIR), so a caller
 *  that classified the read as none can never throw here. */
export function loadJsonObject(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = fs.readText(path);
  } catch (e) {
    if (isEnoentOrNotdir(e)) return {};
    throw e;
  }
  if (text.trim() === "") return {};
  const doc = parseJsonRecord(text);
  if (doc === null) throw new Error(`${path} is not valid JSON; refusing to overwrite it`);
  return doc;
}
