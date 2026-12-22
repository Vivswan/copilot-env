// Away from 5.0.12, one fix-up.
//
// The Direct wiring set CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1 in Claude's settings file, and a
// named proxy profile blanked it to "". Set, the variable keeps Claude Code's MCP tool search off,
// so every MCP tool loads on every request. The writers no longer touch the key, and a re-render
// leaves a key it does not own alone, so this step takes it out of every settings file whose wiring
// is ours, as the uninstall strip judges ours. A file that cannot be read, parsed, or rewritten is
// named, and the step fails once the others are done, so a re-run of `agent migrate` reaches it.

import { consola } from "consola";
import { saveSettings } from "../harness/claude/config.ts";
import { inspectClaudeWiring } from "../harness/claude/inspect.ts";
import { resolveClaudeHome, settingsPathFor } from "../harness/claude/paths.ts";
import { caught } from "../lib/terminal/message.ts";
import { isRecord } from "../lib/text/json.ts";
import { loadJsonForUpdate } from "../store/json_store.ts";
import type { Profile } from "../store/profile.ts";
import { claudeSettingsProfiles, failIfAny } from "./4.0.0.ts";
import type { Migration } from "./index.ts";

/** Claude Code's spelling of the knob the Direct wiring set (an external contract). */
const RETIRED_BETAS_KEY = "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS";

/** The key out of one profile's settings file. Throws when the file refused the read, the parse,
 *  or the rewrite; a file that is not our wiring, or has no key, is left as it is. */
function removeClaudeBetasKey(claudeHome: string, profile: Profile): void {
  const settingsPath = settingsPathFor(claudeHome, profile);
  const doc = loadJsonForUpdate(settingsPath);
  if (!inspectClaudeWiring(JSON.stringify(doc), 0, profile).wired) return;

  const env = isRecord(doc.env) ? doc.env : null;
  if (env === null || !Object.hasOwn(env, RETIRED_BETAS_KEY)) return;

  delete env[RETIRED_BETAS_KEY];
  if (Object.keys(env).length === 0) delete doc.env;
  saveSettings(settingsPath, doc, `${RETIRED_BETAS_KEY} removed`);
  consola.info(
    `  removed ${RETIRED_BETAS_KEY} from ${settingsPath} (set, it kept Claude Code's MCP tool search off)`,
  );
}

/** Exported for the migration test; `claudeHome` isolates. */
export function removeClaudeBetasKeys(claudeHome: string = resolveClaudeHome()): void {
  const failed: string[] = [];
  for (const profile of claudeSettingsProfiles(claudeHome)) {
    const settingsPath = settingsPathFor(claudeHome, profile);
    try {
      removeClaudeBetasKey(claudeHome, profile);
    } catch (e) {
      consola.warn(
        caught(
          e,
          (message) =>
            `  could not update ${settingsPath} (${message}); fix the file or its permissions, then re-run \`agent migrate <from> <to>\` with the versions this update named`,
        ),
      );
      failed.push(settingsPath);
    }
  }
  failIfAny(failed);
}

export const v5012ClaudeBetasKey: Migration = {
  version: "5.0.12",
  description:
    "take CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS out of Claude's settings files; set, it kept MCP tool search off",
  run: () => removeClaudeBetasKeys(),
};
