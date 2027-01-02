// A hand-written install host for the pure planner tests: a user on each platform with a bash
// login shell, no vendor knobs set, no profile file present, no npm on PATH. Every fact the
// vendors' installers would read from the machine is a value here, so a plan is computable on
// any OS and nothing probes the machine the test runs on.
import type { InstallHost, Interpreter } from "../../../src/harness/cli/vendors.ts";

/** The host, with `over` on top: a SHELL given in `env` is what the host's `shell` answers for
 *  every interpreter, as currentHost splits the real environment. */
export function host(platform: NodeJS.Platform, over: Partial<InstallHost> = {}): InstallHost {
  const windows = platform === "win32";
  const { SHELL, ...env } = over.env ?? {};
  // bash fills an unset SHELL with the login shell; the fixture's sh is dash, which fills nothing.
  const shell = (interpreter: Interpreter): string | null =>
    SHELL ?? (windows || interpreter === "sh" ? null : "/bin/bash");
  return {
    platform,
    arch: "x64",
    home: windows ? "C:\\Users\\user" : "/home/user",
    localAppData: windows ? "C:\\Users\\user\\AppData\\Local" : "/home/user/.local",
    root: false,
    exists: () => false,
    entry: () => ({ kind: "absent" }),
    realpath: (path) => path,
    isFile: () => false,
    readText: () => null,
    avx2: () => true,
    musl: () => false,
    tmpdir: windows ? "C:\\Users\\user\\AppData\\Local\\Temp" : "/tmp",
    npmConfiguredRegistry: () => null,
    ...over,
    env,
    shell: over.shell ?? shell,
  };
}
