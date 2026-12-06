// Where Antigravity (`agy`) keeps its settings and its conversations, and where copilot-env keeps
// the environment it renders for it. One settings file serves every profile: agy takes `modelProvider` in the
// settings FILE alone (`--settings` refuses it), so a named profile differs from the default by its
// environment, never by a file of its own.
import { join } from "node:path";
import { userHomeDir } from "../../lib/os/home.ts";
import { resolveRootHome } from "../../store/paths.ts";
import { agentProfileVerbCommand, type Profile, profileKey } from "../../store/profile.ts";

/** agy's config directory: `.gemini/antigravity-cli` under the user home, which agy has no knob to
 *  move ($HOME on POSIX, %USERPROFILE% on Windows: userHomeDir reads what agy reads). */
export function antigravityHome(userHome: string = userHomeDir()): string {
  return join(userHome, ".gemini", "antigravity-cli");
}

/** The brains conversations live under, one directory per conversation: the CLI's, and the
 *  Antigravity IDE's, which writes the same transcript shape (`agent cost` reads both). */
export function antigravityBrainDirs(userHome: string = userHomeDir()): string[] {
  return [
    join(antigravityHome(userHome), "brain"),
    join(userHome, ".gemini", "antigravity", "brain"),
  ];
}

/** The settings file agy reads at start, in `home` (antigravityHome). */
export function antigravitySettingsPath(home: string = antigravityHome()): string {
  return join(home, "settings.json");
}

/** The re-render that refreshes the rendering and the picker, spelled for the profile. */
export function antigravitySyncCommand(profile: Profile): string {
  return `${agentProfileVerbCommand(profile, "sync")} --antigravity`;
}

/** The environment a wiring rendered for `profile` (env.ts), under copilot-env's own root home:
 *  what `agent profile env`, the `ag` start, and health read with no request and no credential
 *  resolve. Never inside a profile's daemon home, whose existence means a daemon runs there. */
export function antigravityEnvPath(profile: Profile): string {
  return join(resolveRootHome(), "antigravity", `${profileKey(profile)}.env.json`);
}
