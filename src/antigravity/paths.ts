// Where the Antigravity CLI (`agy`) keeps its settings. One file serves every profile: `agy
// --settings` refuses the `modelProvider` key, so a named profile differs from the default by its
// environment alone (src/antigravity/config.ts), never by a file of its own.
import { join } from "node:path";
import { userHomeDir } from "../utils/home.ts";

/** The settings file agy reads at start, under a directory agy has no knob to move. */
export function antigravitySettingsPath(home: string = userHomeDir()): string {
  return join(home, ".gemini", "antigravity-cli", "settings.json");
}
