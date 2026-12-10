// Where grok's wiring lands and where the start sends grok, pinned for the one rule the source
// states only in prose: a shell GROK_HOME naming one of OUR named homes (a stale
// `agent profile <name> env` eval) is never the default profile's home, while any other export is.
import { join } from "node:path";
import {
  defaultGrokHome,
  GROK_HOME_ENV,
  grokEnvPath,
  grokHomeFor,
  grokProfileHome,
  isManagedGrokHome,
  plainGrokHome,
} from "../../../src/harness/grok/paths.ts";
import { resolveRootHome } from "../../../src/store/paths.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import { envSnapshot, isolateProxyHome } from "../../helpers/env.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";

const WORK = parseProfileName("work");

test("the default home follows the shell's GROK_HOME unless it names one of our named homes, which falls back to ~/.grok; a named profile's home and rendering sit under the root home's grok directory", () => {
  const restoreEnv = envSnapshot();
  const dir = isolateProxyHome("copilot-grok-paths-");
  try {
    const root = resolveRootHome();
    expect(grokProfileHome(WORK)).toBe(join(root, "grok", "work"));
    expect(grokEnvPath(WORK)).toBe(join(root, "grok", "work.env.json"));
    expect(grokEnvPath(null)).toBe(join(root, "grok", "default.env.json"));
    expect(grokHomeFor(WORK)).toBe(grokProfileHome(WORK));

    delete process.env[GROK_HOME_ENV];
    expect(defaultGrokHome()).toBe(plainGrokHome());
    process.env[GROK_HOME_ENV] = "";
    expect(defaultGrokHome()).toBe(plainGrokHome());
    process.env[GROK_HOME_ENV] = join(dir, "my-grok");
    expect(defaultGrokHome()).toBe(join(dir, "my-grok"));
    expect(isManagedGrokHome(join(dir, "my-grok"))).toBe(false);
    // Ours by shape: a directory right under the root home's grok directory.
    process.env[GROK_HOME_ENV] = grokProfileHome(WORK);
    expect(isManagedGrokHome(grokProfileHome(WORK))).toBe(true);
    expect(defaultGrokHome()).toBe(plainGrokHome());
    expect(grokHomeFor(null)).toBe(plainGrokHome());
    // A deeper path under it is not a named home.
    expect(isManagedGrokHome(join(grokProfileHome(WORK), "sessions"))).toBe(false);
  } finally {
    restoreEnv();
    removeDir(dir);
  }
});
