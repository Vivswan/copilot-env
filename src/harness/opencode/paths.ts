// Where OpenCode (`opencode`) reads its global config and keeps its database, and where
// copilot-env keeps what it renders for it. OPENCODE_CONFIG_DIR replaces the global config dir
// alone and OPENCODE_DB the database alone (OpenCode 2.5.1), so a named profile gets both under
// copilot-env's root home; the default profile keeps OpenCode's own (the XDG dirs, or the shell's
// export unless it names one of ours).
import { dirname, join, resolve } from "node:path";
import { canonicalPath } from "../../lib/fs/canonical_path.ts";
import { userHomeDir } from "../../lib/os/home.ts";
import { resolveRootHome } from "../../store/paths.ts";
import {
  agentProfileVerbCommand,
  type Profile,
  type ProfileName,
  profileKey,
} from "../../store/profile.ts";

/** The knob OpenCode reads its global config dir from (2.5.1); it moves opencode.json alone. */
export const OPENCODE_CONFIG_DIR_ENV = "OPENCODE_CONFIG_DIR";

/** The knob OpenCode reads its database path from (2.5.1); it moves opencode.db alone, the log stays under the data dir. */
export const OPENCODE_DB_ENV = "OPENCODE_DB";

/** A headless one-shot never checks for an OpenCode update (2.5.1's quiet-run knob). */
export const OPENCODE_HEADLESS_ENV = { OPENCODE_DISABLE_AUTOUPDATE: "1" } as const;

/** The project config left out of a start of ours: both spellings OpenCode 2.5.1 reads (the first ahead of the second), so an inherited `0` of either cannot bring a project's own selection back. */
export const OPENCODE_PROJECT_CONFIG_OFF_ENV = {
  OPENCODE_CONFIG_PROJECT_DISABLE: "1",
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
} as const;

/** The global config file copilot-env writes; OpenCode reads `opencode.jsonc` beside it too, merged after. */
const CONFIG_FILE = "opencode.json";

/** The user's own global file beside it, read by OpenCode after opencode.json; never written by copilot-env. */
const OVERLAY_FILE = "opencode.jsonc";

/** OpenCode's database file name on its release channel. */
const DB_FILE = "opencode.db";

/** The one OPENCODE_DB value that names no file: an in-memory database. */
const MEMORY_DB = ":memory:";

/** An XDG base dir as OpenCode resolves it: the variable, an empty one unset, else the default under the user's home. */
function xdgDir(variable: string, ...fallback: string[]): string {
  const exported = process.env[variable];
  return exported ? exported : join(userHomeDir(), ...fallback);
}

/** OpenCode's own global config dir: `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode` (2.5.1, every platform). */
function plainOpencodeConfigDir(): string {
  return join(xdgDir("XDG_CONFIG_HOME", ".config"), "opencode");
}

/** OpenCode's own data dir: `$XDG_DATA_HOME/opencode`, else `~/.local/share/opencode` (the database, the log). */
function plainOpencodeDataDir(): string {
  return join(xdgDir("XDG_DATA_HOME", ".local", "share"), "opencode");
}

/** THE spelling of the config file under a config dir, so every writer and reader agrees byte for byte. */
export function opencodeConfigPath(configDir: string): string {
  return join(configDir, CONFIG_FILE);
}

/** The user's `opencode.jsonc` under a config dir: never read for the wiring, never written; health names it when it is there. */
export function opencodeOverlayPath(configDir: string): string {
  return join(configDir, OVERLAY_FILE);
}

/** copilot-env's own OpenCode directory under the root home: the key files and the named homes. */
function opencodeRoot(): string {
  return join(resolveRootHome(), "opencode");
}

/** A NAMED profile's home: its OPENCODE_CONFIG_DIR, its database inside, under copilot-env's root
 *  home. Never inside the profile's daemon home, whose existence means a daemon runs there. */
export function opencodeProfileHome(name: ProfileName): string {
  return join(opencodeRoot(), name);
}

/** Whether a path is one of OUR named homes, by shape: the one export `agent profile env` may
 *  clear, and the one the default profile never reads as its own. Compared through canonicalPath,
 *  so a `./` spelling, a trailing separator, or a symlink alias is the same home. */
export function isManagedOpencodeHome(dir: string): boolean {
  return dirname(canonicalPath(dir)) === canonicalPath(opencodeRoot());
}

/** The config dir a profile's wiring lands in and its start runs under: a named profile's own
 *  home; the default's is the shell's OPENCODE_CONFIG_DIR unless it names one of our named homes
 *  (a stale `agent profile <name> env` eval must not send the default's wiring into a profile's
 *  home), else OpenCode's own. `||` treats an empty export as unset. */
export function opencodeConfigDir(profile: Profile): string {
  if (profile !== null) return opencodeProfileHome(profile);
  const exported = process.env[OPENCODE_CONFIG_DIR_ENV];
  if (exported && !isManagedOpencodeHome(exported)) return exported;
  return plainOpencodeConfigDir();
}

/** An OPENCODE_DB value as OpenCode reads it (2.5.1): `:memory:` as is, else `path.resolve` against the data dir (an absolute value normalized by the same call). */
function exportedDbPath(value: string): string {
  return value === MEMORY_DB ? value : resolve(plainOpencodeDataDir(), value);
}

/** Whether an OPENCODE_DB value names a database inside one of OUR named homes, by the same shape
 *  rule as the config dir, the value resolved as OpenCode resolves it first. */
export function isManagedOpencodeDb(value: string): boolean {
  if (value === MEMORY_DB) return false;
  return isManagedOpencodeHome(dirname(exportedDbPath(value)));
}

/** The database a profile's OpenCode writes its sessions to: a named profile's own, inside its
 *  home; the default's is the shell's OPENCODE_DB (as OpenCode resolves it; `:memory:` names no
 *  file) unless it sits in one of our named homes, else OpenCode's own. */
export function opencodeDbPath(profile: Profile): string {
  if (profile !== null) return join(opencodeProfileHome(profile), DB_FILE);
  const exported = process.env[OPENCODE_DB_ENV];
  if (exported && !isManagedOpencodeDb(exported)) return exportedDbPath(exported);
  return join(plainOpencodeDataDir(), DB_FILE);
}

/** The key file copilot-env renders for `profile` (key.ts): the credential value the managed
 *  entry names by `{file:<path>}`. Beside the named homes, never inside one: the default has no
 *  home of ours. */
export function opencodeKeyPath(profile: Profile): string {
  return join(opencodeRoot(), `${profileKey(profile)}.key`);
}

/** Every root OpenCode writes under, moved into `home` for a spawn copilot-env makes for its own
 *  purposes (the version lookup, the Direct detect probe): the config dir, the database, the XDG
 *  data, cache, and state roots (the log, the repos dir, the cache, the service state), and the OS
 *  temp root (OpenCode's `<tmpdir>/opencode`; TMPDIR on POSIX, TEMP and TMP on Windows), so
 *  nothing of such a spawn lands in the user's homes; `home` is removed after. Such a spawn reads
 *  no project config either, and checks for no update. */
export function opencodeScratchRoots(home: string): Record<string, string> {
  const tmp = join(home, "tmp");
  return {
    [OPENCODE_CONFIG_DIR_ENV]: home,
    [OPENCODE_DB_ENV]: join(home, DB_FILE),
    XDG_CONFIG_HOME: join(home, "xdg-config"),
    XDG_DATA_HOME: join(home, "xdg-data"),
    XDG_CACHE_HOME: join(home, "xdg-cache"),
    XDG_STATE_HOME: join(home, "xdg-state"),
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    ...OPENCODE_HEADLESS_ENV,
    ...OPENCODE_PROJECT_CONFIG_OFF_ENV,
  };
}

/** The re-render that refreshes the managed entry and the picker, spelled for the profile. */
export function opencodeSyncCommand(profile: Profile): string {
  return `${agentProfileVerbCommand(profile, "sync")} --opencode`;
}
