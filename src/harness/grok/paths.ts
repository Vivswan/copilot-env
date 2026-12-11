// Where Grok (`grok`) keeps its config and sessions, and where copilot-env keeps what it renders
// for it. GROK_HOME relocates grok's home whole (config.toml, sessions/, auth.json, logs/), so a
// named profile gets a home of its own under copilot-env's root home; the default profile keeps
// grok's own home (~/.grok, or the shell's GROK_HOME unless that export names one of ours).
import { dirname, join } from "node:path";
import { canonicalPath } from "../../lib/fs/canonical_path.ts";
import { userHomeDir } from "../../lib/os/home.ts";
import { resolveRootHome } from "../../store/paths.ts";
import {
  agentProfileVerbCommand,
  type Profile,
  type ProfileName,
  profileKey,
} from "../../store/profile.ts";

/** The knob grok reads its home from (grok 1.0.106); it moves config, sessions, auth, and logs together. */
export const GROK_HOME_ENV = "GROK_HOME";

/** grok's own home, `~/.grok` (userHomeDir: %USERPROFILE% on Windows, where grok reads). */
export function plainGrokHome(userHome: string = userHomeDir()): string {
  return join(userHome, ".grok");
}

/** THE spelling of grok's config file path, so every writer and reader agrees byte for byte. */
export function grokConfigPath(home: string): string {
  return join(home, "config.toml");
}

/** copilot-env's own Grok directory under the root home: the renderings and the named homes. */
function grokRoot(): string {
  return join(resolveRootHome(), "grok");
}

/** A NAMED profile's GROK_HOME: grok's whole state for that profile, under copilot-env's root
 *  home. Never inside the profile's daemon home, whose existence means a daemon runs there. */
export function grokProfileHome(name: ProfileName): string {
  return join(grokRoot(), name);
}

/** Whether a GROK_HOME value is one of OUR named homes, by shape: the one export `agent profile
 *  env` may clear, and the one the default profile never reads as its home. Compared through
 *  canonicalPath, so a `./` spelling, a trailing separator, or a symlink alias is the same home. */
export function isManagedGrokHome(home: string): boolean {
  return dirname(canonicalPath(home)) === canonicalPath(grokRoot());
}

/** The default profile's home: the shell's GROK_HOME unless it names one of our named homes (a
 *  stale `agent profile <name> env` eval must not send the default's wiring into a profile's
 *  home), else ~/.grok. `||` treats an empty export as unset. */
export function defaultGrokHome(): string {
  const exported = process.env[GROK_HOME_ENV];
  if (exported && !isManagedGrokHome(exported)) return exported;
  return plainGrokHome();
}

/** The home a profile's wiring lands in and its start runs under. */
export function grokHomeFor(profile: Profile): string {
  return profile === null ? defaultGrokHome() : grokProfileHome(profile);
}

/** The rendering copilot-env stores for `profile` (env.ts): the credential value every managed
 *  table names by `env_key`. Beside the named homes, never inside one: the default has no home of ours. */
export function grokEnvPath(profile: Profile): string {
  return join(grokRoot(), `${profileKey(profile)}.env.json`);
}

/** The re-render that refreshes the tables and the picker, spelled for the profile. */
export function grokSyncCommand(profile: Profile): string {
  return `${agentProfileVerbCommand(profile, "sync")} --grok`;
}
