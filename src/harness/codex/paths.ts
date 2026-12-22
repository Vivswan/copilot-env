// Dependency-light on purpose (node builtins only) so any layer names the same files without
// importing the config writer in config.ts.
import os from "node:os";
import * as path from "node:path";
import { userHomeDir } from "../../lib/os/home.ts";
import type { Profile, ProfileName } from "../../store/profile.ts";

/** The home is userHomeDir's (src/lib/os/home.ts): %USERPROFILE% on Windows, where Codex reads,
 *  never a Git-for-Windows/MSYS HOME. path.join, not string concat, so every writer and checker
 *  produces byte-identical paths; `||` (not `??`) treats an empty CODEX_HOME as unset. */
export function defaultCodexHome(): string {
  return process.env.CODEX_HOME || plainCodexHome();
}

/** `~/.codex` with no `$CODEX_HOME` precedence: where unmanagedCodexHome lands once the export is
 *  recognised as our own farm's, and a home the cleanup sweep always visits. */
export function plainCodexHome(): string {
  return path.join(userHomeDir(), ".codex");
}

/** The `model_provider` copilot-env writes, direct and proxy alike: the table's contents carry the mode. */
export const CODEX_PROVIDER_ID = "copilot-env";

/** [otel] needs nothing: log and trace export ship as none, metrics follows analytics.enabled. */
export const CODEX_TELEMETRY_OFF = {
  analytics: { enabled: false },
  feedback: { enabled: false },
} as const;

/** A named profile is selected by its own `<name>.config.toml` (`codex --profile <name>` layers it
 *  over config.toml), whose top-level `model_provider` points here; config.toml's default selection
 *  is never touched. */
export function codexProviderId(profile: Profile = null): string {
  return profile === null ? CODEX_PROVIDER_ID : `${CODEX_PROVIDER_ID}-${profile}`;
}

/** THE spelling of Codex's config file path, so every writer and checker agrees byte for byte. */
export function codexConfigPath(codexHome: string): string {
  return path.join(codexHome, "config.toml");
}

/** A named profile's own file, `<name>.config.toml`, which `codex --profile <name>` layers over
 *  config.toml. */
export function codexProfileConfigPath(codexHome: string, name: ProfileName): string {
  return path.join(codexHome, `${name}.config.toml`);
}

/** HOME before os.homedir(), the per-host Codex farm's contract; resolved per call so a retargeted
 *  HOME sees the live value. */
function homeDir(): string {
  return process.env.HOME || os.homedir();
}

/** The one spelling of the hosts subdirectory: the builder (host_farm.ts) and the cleanup
 *  sweeps (knownCodexHomes) both derive from it, so a move can never leave a sweep deleting from
 *  the old directory. `root` is the `codex.home` key's path when set, else ~/.codex. */
export function codexFarmHostsDir(root: string = path.join(homeDir(), ".codex")): string {
  return path.join(root, "hosts");
}
