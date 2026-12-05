// The `cl` / `clx` start as a plan (../harness.ts): the launcher's flags, the profile's
// settings file, and the base URL the wiring step just settled.
import {
  copilotApiResolvePort,
  parseLoopbackProxyUrl,
  proxyLoopbackOrigin,
} from "../../proxy/port.ts";
import { CopilotEnvState } from "../../store/env_state.ts";
import type { Profile } from "../../store/profile.ts";
import {
  type HarnessLaunch,
  jsonEvents,
  type LaunchPlan,
  type LiveLaunch,
  type ManagedEnvValue,
} from "../harness.ts";
import { PROBE_PROMPT } from "../live_probe.ts";
import { BASE_URL_ENV } from "./inspect.ts";
import { resolveClaudeHome, settingsPathFor } from "./paths.ts";

/** Every `cl` start: auto mode on, so Claude works without the permission prompts. */
const CLAUDE_MANAGED_FLAGS = ["--permission-mode", "auto", "--enable-auto-mode"] as const;

/** The relaxed start's flag; IS_SANDBOX goes with it, so skipping the prompts is acceptable. */
const CLAUDE_RELAXED_FLAG = "--dangerously-skip-permissions";

/** The port is peeked (copilotApiResolvePort), never reserved, and the settings file is an output
 *  here, never read. Direct, or nothing wired: a loopback URL in the shell is ours to clear whatever
 *  its port or path (a stale one on an old port must still read as ours); anything else is the
 *  user's. */
export function managedClaudeBaseUrl(profile: Profile): ManagedEnvValue {
  const mode = new CopilotEnvState().readProfileSlot(profile).mode;
  if (mode === "proxy") return { value: proxyLoopbackOrigin(copilotApiResolvePort(profile)) };
  const current = process.env[BASE_URL_ENV];
  if (current && parseLoopbackProxyUrl(current) !== null) return { unset: true };
  return null;
}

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

/** A NAMED profile drops a shell-exported ANTHROPIC_BASE_URL: env beats the profile's settings
 *  file, so a default-proxy export would silently answer for the profile and misattribute the
 *  result (the same scrub the `cl --profile` launcher performs). The default probe scrubs
 *  nothing: `--live` tests the real environment. */
export function claudeLiveOmitEnv(profile: Profile): readonly string[] {
  return profile === null ? [] : [BASE_URL_ENV];
}

/** The user's real Claude start (`cl`, `cl --profile`) as a one-shot `--print` in plan mode: the
 *  default discovers settings.json from CLAUDE_CONFIG_DIR exactly like a session, a named profile
 *  gets the launcher's `--settings` file; the saved model is under test, so none is pinned. */
export function claudeLiveLaunch(home: string, profile: Profile): LiveLaunch {
  return {
    cli: "claude",
    args: [
      ...(profile === null ? [] : ["--settings", settingsPathFor(home, profile)]),
      "--print",
      "--permission-mode",
      "plan",
      "--verbose",
      "--output-format",
      "stream-json",
      PROBE_PROMPT,
    ],
    // CLAUDE_CONFIG_DIR is never exported, not even as the default `home`: Claude namespaces its
    // keychain entry by that variable, so a shell without it would have a keychain-held key the
    // probe could no longer read. `home` is the same dir Claude resolves, so it serves only the
    // profile's settings path.
    env: {},
    omitEnv: claudeLiveOmitEnv(profile),
    // stream-json emits one `assistant` event per model message; a hook-stopped prompt emits none.
    answered: (stdout) => jsonEvents(stdout).some((e) => e.type === "assistant"),
  };
}
