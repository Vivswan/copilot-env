// `bun test` always runs in checkout mode, so the compiled half of the root contract is
// only checkable by building a binary and running it from an install root.
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { configureCodexConfig } from "../../../src/harness/codex/config.ts";
import { codexConfigPath, codexProviderId } from "../../../src/harness/codex/paths.ts";
import { agentLauncherCommand, proxyTokenCommand } from "../../../src/harness/launcher.ts";
import {
  derivedCompiledRoot,
  installStateRoot,
  isProtectedRoot,
  PROJECT_ROOT,
} from "../../../src/lib/self/root.ts";
import { type Profile, parseProfileName } from "../../../src/store/profile.ts";
import { envSnapshot, isolateAgentHomes } from "../../helpers/env.ts";
import { expect, removeDir, tempDir, test } from "../../helpers/testing.ts";

test("PROJECT_ROOT is a real absolute directory on disk", () => {
  // The contract compiled mode exists to keep: external programs (codex, claude)
  // are handed paths under this root and must be able to open them.
  expect(isAbsolute(PROJECT_ROOT)).toBe(true);
  expect(existsSync(PROJECT_ROOT)).toBe(true);
  // On Windows the launcher argv is `powershell -NoProfile ... -File <launcher>`, so the path
  // is picked off `-File`: a fixed index would land on a flag and assert nothing.
  const { command, args } = proxyTokenCommand();
  const launcherPath = process.platform === "win32" ? args[args.indexOf("-File") + 1] : command;
  expect(launcherPath).toBeDefined();
  expect(isAbsolute(String(launcherPath))).toBe(true);
  expect(existsSync(String(launcherPath))).toBe(true);
  if (process.platform !== "win32") expect(launcherPath).toBe(join(PROJECT_ROOT, "bin", "agent"));
});

test("protection follows the RootMode kind, with no filesystem probe", () => {
  // A source checkout is protected whether or not it carries a .git dir, and an
  // installed binary root is deletable whether or not it does. The ambient probe
  // this replaced got both backwards in a container and in a non-git copy.
  expect(isProtectedRoot({ kind: "checkout", root: "/nowhere/clone" })).toBe(true);
  expect(isProtectedRoot({ kind: "compiled", root: "/nowhere/install" })).toBe(false);
  expect(isProtectedRoot()).toBe(true); // the ambient mode, under `bun test`
});

test("derivedCompiledRoot: a flat root derives two levels up from the binary; a versioned binary roots at the current link, never its version dir", () => {
  // The GC-survival property: every path persisted outside the install is built
  // from this root, and a `versions/<name>` component in it would die with the
  // next-but-one update's garbage collection.
  const top = tempDir("copilot-root-derive-");
  try {
    expect(derivedCompiledRoot(join(top, "bin", "copilot-env"))).toBe(top);

    const binary = join(top, "versions", "v9.9.9", "bin", "copilot-env");
    mkdirSync(join(top, "versions", "v9.9.9", "bin"), { recursive: true });

    // No `current` entry yet (mid-bootstrap): the derivation stays honest and
    // answers the version dir rather than inventing a link that is not there.
    expect(derivedCompiledRoot(binary)).toBe(join(top, "versions", "v9.9.9"));

    // A REAL DIRECTORY named `current` never qualifies: only a link into
    // versions/ is the layout, or a flat install that happens to live at
    // <x>/versions/<name> beside an unrelated <x>/current would be misrooted
    // (and the destructive gates would then aim at <x>).
    mkdirSync(join(top, "current"));
    expect(derivedCompiledRoot(binary)).toBe(join(top, "versions", "v9.9.9"));
    rmSync(join(top, "current"), { recursive: true });

    // A link pointing OUTSIDE versions/ is somebody else's `current`.
    symlinkSync(join(top, "elsewhere"), join(top, "current"), "junction");
    expect(derivedCompiledRoot(binary)).toBe(join(top, "versions", "v9.9.9"));
    rmSync(join(top, "current"), { force: true });

    // The real layout: a link whose target names a version dir.
    symlinkSync(join(top, "versions", "v9.9.9"), join(top, "current"), "junction");
    const derived = derivedCompiledRoot(binary);
    expect(derived).toBe(join(top, "current"));
    expect(derived.includes(join("versions", "v9.9.9"))).toBe(false);

    // The current-shaped derivation (an execPath the OS did not resolve through
    // the link) is already right and passes through unmapped.
    expect(derivedCompiledRoot(join(top, "current", "bin", "copilot-env"))).toBe(
      join(top, "current"),
    );
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

test("installStateRoot: machine state lives at the versioned TOP, else at the root itself", () => {
  const top = tempDir("copilot-root-state-");
  try {
    // A plain (flat or checkout) root keeps its state in place.
    expect(installStateRoot(top)).toBe(top);
    // `<top>/current` without the link layout is just a directory name.
    expect(installStateRoot(join(top, "current"))).toBe(join(top, "current"));

    mkdirSync(join(top, "versions", "v1.0.0"), { recursive: true });
    symlinkSync(join(top, "versions", "v1.0.0"), join(top, "current"), "junction");
    expect(installStateRoot(join(top, "current"))).toBe(top);
    // The top spelling answers itself: state never moves twice.
    expect(installStateRoot(top)).toBe(top);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

// Codex runs `auth.command` on a timer and cannot answer a prompt, so the argv the proxy writer
// puts on disk must be the headless resolver, and a named profile's must address its own daemon
// (its provider table sits in config.toml beside the default's; <name>.config.toml only selects it).
test("the proxy credential resolver Codex is wired to run is `agent profile [<name>] proxy-token --yes`", () => {
  const restoreEnv = envSnapshot();
  const homes = isolateAgentHomes("copilot-root-argv-", { mkdirs: true });
  try {
    const work = parseProfileName("work");
    const rows: { profile: Profile; args: string[] }[] = [
      { profile: null, args: ["profile", "proxy-token", "--yes"] },
      { profile: work, args: ["profile", "work", "proxy-token", "--yes"] },
    ];
    for (const { profile, args } of rows) {
      configureCodexConfig(homes.codexHome, {
        mode: "proxy",
        credential: { kind: "command" },
        baseUrl: "http://localhost:4141/v1",
        profile,
      });
      const doc = parseToml(readFileSync(codexConfigPath(homes.codexHome), "utf8")) as {
        model_providers?: Record<string, { auth?: { command?: string; args?: string[] } }>;
      };
      const auth = doc.model_providers?.[codexProviderId(profile)]?.auth;
      const launcher = agentLauncherCommand(args);
      expect({ command: auth?.command, args: auth?.args }, codexProviderId(profile)).toEqual({
        command: launcher.command,
        args: launcher.args,
      });
    }
  } finally {
    restoreEnv();
    removeDir(homes.dir);
  }
});
