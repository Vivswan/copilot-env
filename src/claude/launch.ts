// The `cl` / `clx` start as a plan (src/agents/harness.ts): the launcher's flags, the profile's
// settings file, and the base URL the wiring step just settled.
import type { HarnessLaunch, LaunchPlan } from "../agents/harness.ts";
import { BASE_URL_ENV, managedClaudeBaseUrl } from "./config.ts";
import { resolveClaudeHome, settingsPathFor } from "./paths.ts";

/** Every `cl` start: auto mode on, so Claude works without the permission prompts. */
const CLAUDE_MANAGED_FLAGS = ["--permission-mode", "auto", "--enable-auto-mode"] as const;

/** The relaxed start's flag; IS_SANDBOX goes with it, so skipping the prompts is acceptable. */
const CLAUDE_RELAXED_FLAG = "--dangerously-skip-permissions";

/** Claude Code's `cl` / `clx` start. */
export const claudeLaunch: HarnessLaunch = {
  letters: { plain: "cl", relaxed: "clx" },
  // The settings file the start names must be the one just written.
  namedRewireFailure: "abort",
  plan({ profile, relaxed, args }): LaunchPlan {
    const plan: LaunchPlan = {
      command: "claude",
      args: [],
      env: { CLAUDE_CODE_NO_FLICKER: "1" },
      scrub: [],
    };
    if (relaxed) plan.env.IS_SANDBOX = "1";
    const flags = [...CLAUDE_MANAGED_FLAGS, ...(relaxed ? [CLAUDE_RELAXED_FLAG] : [])];
    if (profile !== null) {
      // The shell may carry the DEFAULT proxy's URL (from `agent profile env`), which would
      // override the profile's own env block; the absolute path is what `claude --settings` gets.
      plan.scrub.push(BASE_URL_ENV);
      plan.args = ["--settings", settingsPathFor(resolveClaudeHome(), profile), ...flags, ...args];
      return plan;
    }
    // Read AFTER the wiring step so a fresh proxy port is what gets exported.
    const managed = managedClaudeBaseUrl(null);
    if (managed !== null) {
      if ("unset" in managed) plan.scrub.push(BASE_URL_ENV);
      else plan.env[BASE_URL_ENV] = managed.value;
    }
    plan.args = [...flags, ...args];
    return plan;
  },
};
