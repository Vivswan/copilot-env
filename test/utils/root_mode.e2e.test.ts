// `bun test` always runs in checkout mode, so the compiled half of the root contract is
// only checkable by building a binary and running it from an install root.
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse } from "node:path";
import { parse as parseToml } from "smol-toml";
import { configureCodexConfig } from "../../src/codex/config.ts";
import { codexConfigPath, codexProviderId } from "../../src/codex/paths.ts";
import { type Profile, parseProfileName } from "../../src/copilot_api/profile.ts";
import {
  agentLauncherCommand,
  derivedCompiledRoot,
  INSTALL_MANIFEST_FILE,
  INSTALL_ROOT_MARKERS,
  installStateRoot,
  isProtectedRoot,
  looksLikeInstallRoot,
  PROJECT_ROOT,
  proxyTokenCommand,
} from "../../src/utils/root.ts";
import { envSnapshot, isolateAgentHomes } from "../helpers/env.ts";
import { expect, removeDir, tempDir, test } from "../helpers/testing.ts";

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

test("looksLikeInstallRoot gates the recursive delete on the marker layout or a valid manifest; unreadable fails closed", () => {
  // The compiled root is DERIVED (two levels up from the binary), so a binary copied
  // to ~/.local/bin would aim the uninstall rm -rf at ~/.local. Markers, not kind,
  // are what stop that.
  expect(looksLikeInstallRoot(PROJECT_ROOT)).toBe(true);
  expect(looksLikeInstallRoot(homedir())).toBe(false);
  expect(looksLikeInstallRoot(parse(PROJECT_ROOT).root)).toBe(false); // a filesystem root
  const strayBinOnly = join(PROJECT_ROOT, "bin");
  expect(looksLikeInstallRoot(strayBinOnly)).toBe(false); // has no shell/ or src/scripts

  // The manifest `agent install` writes is the install's own record: a valid one
  // qualifies the root by itself, so a user-deleted asset dir cannot make a real
  // install invisible to uninstall. Absent or invalid falls back to the marker
  // layout (checkouts and pre-manifest installs have no manifest to read).
  const root = tempDir("copilot-root-mode-");
  try {
    const manifestPath = join(root, INSTALL_MANIFEST_FILE);
    const valid = JSON.stringify({ version: "0.0.1", kind: "installed", assets: ["shell"] });

    expect(looksLikeInstallRoot(root)).toBe(false); // empty: no manifest, no markers
    writeFileSync(manifestPath, valid);
    expect(looksLikeInstallRoot(root)).toBe(true); // the manifest alone qualifies

    writeFileSync(manifestPath, "not json");
    expect(looksLikeInstallRoot(root)).toBe(false); // invalid, and no markers either

    // Each fixture isolates ONE wrong field against the valid form above, so
    // dropping any one validation in readInstallManifest breaks exactly one of
    // them -- the recursive-delete gate must not trust a foreign file.
    for (const text of [
      '{"version":"1.0.0","kind":"checkout","assets":[]}',
      '{"version":1,"kind":"installed","assets":[]}',
      '{"version":"1.0.0","kind":"installed","assets":"shell"}',
      '{"version":"1.0.0","kind":"installed","assets":[1]}',
    ]) {
      writeFileSync(manifestPath, text);
      expect(looksLikeInstallRoot(root)).toBe(false);
    }
    writeFileSync(manifestPath, "not json");

    for (const marker of INSTALL_ROOT_MARKERS) {
      mkdirSync(join(root, marker), { recursive: true });
    }
    expect(looksLikeInstallRoot(root)).toBe(true); // invalid manifest: markers decide

    // The preload shims' dir is the one marker with two spellings: a release past their move
    // lays them at src/proxy/preload, and an install of it has no src/scripts. Either spelling
    // completes the layout; bin and shell alone never do.
    rmSync(join(root, "src"), { recursive: true });
    expect(looksLikeInstallRoot(root)).toBe(false);
    mkdirSync(join(root, "src", "proxy", "preload"), { recursive: true });
    expect(looksLikeInstallRoot(root)).toBe(true);

    // Unreadable is NOT absent: a manifest we cannot read leaves ownership
    // unproven, and a root we cannot inspect is not one we may rm -rf. A
    // directory at the manifest path makes every platform's read fail.
    rmSync(manifestPath);
    mkdirSync(manifestPath);
    expect(looksLikeInstallRoot(root)).toBe(false);

    if (process.platform !== "win32") {
      // A dangling symlink reads as ENOENT but IS a directory entry, so it must
      // classify as unreadable, not absent. (Symlink creation needs privileges
      // on Windows; the unreadable class itself is covered above.)
      rmSync(manifestPath, { recursive: true });
      symlinkSync(join(root, "no-such-target"), manifestPath);
      expect(looksLikeInstallRoot(root)).toBe(false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Bun answers os.homedir() from a value read at startup, so a HOME retargeted at run time (the
// test harness does it per test; node and deno follow it) would leave every home-derived guard
// aimed at the real home: this one would then let `agent uninstall` sweep the directory HOME names.
test("looksLikeInstallRoot reads the home from HOME as it stands now, not from the runtime's startup value", () => {
  const home = tempDir("copilot-root-home-");
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  try {
    for (const marker of INSTALL_ROOT_MARKERS) mkdirSync(join(home, marker), { recursive: true });
    expect(looksLikeInstallRoot(home)).toBe(true); // the marker layout alone qualifies it ...
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    expect(looksLikeInstallRoot(home)).toBe(false); // ... until it IS the home
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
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

test("looksLikeInstallRoot recognizes a versioned top only with the link and a manifest", () => {
  const top = tempDir("copilot-root-vtop-");
  const valid = JSON.stringify({ version: "9.9.9", kind: "installed", assets: ["shell"] });
  try {
    // Layout-shaped names alone never qualify a directory for recursive
    // deletion: a real dir named `current` is not the layout ...
    mkdirSync(join(top, "versions", "v9.9.9"), { recursive: true });
    mkdirSync(join(top, "current"));
    writeFileSync(join(top, "versions", "v9.9.9", INSTALL_MANIFEST_FILE), valid);
    expect(looksLikeInstallRoot(top)).toBe(false);

    // ... and the real link still needs a per-version manifest behind it.
    rmSync(join(top, "current"), { recursive: true });
    symlinkSync(join(top, "versions", "v9.9.9"), join(top, "current"), "junction");
    rmSync(join(top, "versions", "v9.9.9", INSTALL_MANIFEST_FILE));
    expect(looksLikeInstallRoot(top)).toBe(false);

    writeFileSync(join(top, "versions", "v9.9.9", INSTALL_MANIFEST_FILE), valid);
    expect(looksLikeInstallRoot(top)).toBe(true);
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
