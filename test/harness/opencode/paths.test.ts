// Where OpenCode's wiring lands and where the start sends OpenCode, pinned for the rules the
// source states only in prose: a shell OPENCODE_CONFIG_DIR or OPENCODE_DB naming one of OUR named
// homes (a stale `agent profile <name> env` eval) is never the default profile's, while any other
// export is, and the default's own paths are OpenCode 2.5.1's XDG ones (observed 2026-12-10:
// `$XDG_CONFIG_HOME/opencode/opencode.json`, `$XDG_DATA_HOME/opencode/opencode.db`, a relative
// OPENCODE_DB resolved against the data dir).
import { join, resolve, sep } from "node:path";
import {
  isManagedOpencodeHome,
  OPENCODE_CONFIG_DIR_ENV,
  OPENCODE_DB_ENV,
  opencodeConfigDir,
  opencodeConfigPath,
  opencodeDbPath,
  opencodeKeyPath,
  opencodeProfileHome,
} from "../../../src/harness/opencode/paths.ts";
import { resolveRootHome } from "../../../src/store/paths.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import { envSnapshot, isolateProxyHome } from "../../helpers/env.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";

const WORK = parseProfileName("work");

const XDG_KEYS = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", OPENCODE_CONFIG_DIR_ENV, OPENCODE_DB_ENV];

test("the default config dir and database follow the XDG dirs, then the shell's own exports, never a home of ours; a named profile's sit under the root home's opencode directory with its key file beside them", () => {
  const restoreEnv = envSnapshot(XDG_KEYS);
  const dir = isolateProxyHome("copilot-opencode-paths-");
  try {
    for (const key of XDG_KEYS) delete process.env[key];
    const home = process.env.HOME ?? "";
    const root = resolveRootHome();
    // The named layout the cost reader and the docs rely on: the home, the database inside, the key beside.
    expect(opencodeConfigPath(opencodeConfigDir(WORK))).toBe(
      join(root, "opencode", "work", "opencode.json"),
    );
    expect(opencodeDbPath(WORK)).toBe(join(root, "opencode", "work", "opencode.db"));
    expect(opencodeKeyPath(WORK)).toBe(join(root, "opencode", "work.key"));
    expect(opencodeKeyPath(null)).toBe(join(root, "opencode", "default.key"));

    // OpenCode's own: ~/.config/opencode and ~/.local/share/opencode/opencode.db, the XDG
    // variables moving each (an empty one unset).
    expect(opencodeConfigDir(null)).toBe(join(home, ".config", "opencode"));
    expect(opencodeDbPath(null)).toBe(join(home, ".local", "share", "opencode", "opencode.db"));
    process.env.XDG_CONFIG_HOME = join(dir, "cfg");
    process.env.XDG_DATA_HOME = "";
    expect(opencodeConfigDir(null)).toBe(join(dir, "cfg", "opencode"));
    expect(opencodeDbPath(null)).toBe(join(home, ".local", "share", "opencode", "opencode.db"));

    // The shell's own exports stand; a relative OPENCODE_DB resolves against the data dir.
    process.env[OPENCODE_CONFIG_DIR_ENV] = join(dir, "my-opencode");
    process.env[OPENCODE_DB_ENV] = join(dir, "sessions.db");
    expect(opencodeConfigDir(null)).toBe(join(dir, "my-opencode"));
    expect(opencodeDbPath(null)).toBe(join(dir, "sessions.db"));
    expect(isManagedOpencodeHome(join(dir, "my-opencode"))).toBe(false);
    process.env[OPENCODE_DB_ENV] = "mine.db";
    expect(opencodeDbPath(null)).toBe(resolve(home, ".local", "share", "opencode", "mine.db"));
    process.env[OPENCODE_DB_ENV] = ":memory:";
    expect(opencodeDbPath(null)).toBe(":memory:");
    process.env[OPENCODE_DB_ENV] = [dir, "gone", "..", "sessions.db"].join(sep);
    expect(opencodeDbPath(null)).toBe(join(dir, "sessions.db"));

    // Ours by shape: a directory right under the root home's opencode directory, a `./`
    // spelling included; the default falls back to OpenCode's own for either variable.
    process.env[OPENCODE_CONFIG_DIR_ENV] = [opencodeProfileHome(WORK), "..", ".", "work"].join(sep);
    process.env[OPENCODE_DB_ENV] = opencodeDbPath(WORK);
    expect(isManagedOpencodeHome(opencodeProfileHome(WORK))).toBe(true);
    expect(opencodeConfigDir(null)).toBe(join(dir, "cfg", "opencode"));
    expect(opencodeDbPath(null)).toBe(join(home, ".local", "share", "opencode", "opencode.db"));
    // A deeper path under a named home is not a named home.
    expect(isManagedOpencodeHome(join(opencodeProfileHome(WORK), "deeper"))).toBe(false);
  } finally {
    restoreEnv();
    removeDir(dir);
  }
});
