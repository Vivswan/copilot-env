// The install-recognition gates in front of every recursive delete: the marker layout, the
// manifest `agent install` writes, and the versioned top.
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, parse } from "node:path";
import {
  INSTALL_MANIFEST_FILE,
  INSTALL_ROOT_MARKERS,
  looksLikeInstallRoot,
} from "../../src/install/manifest.ts";
import { PROJECT_ROOT } from "../../src/lib/self/root.ts";
import { expect, tempDir, test } from "../helpers/testing.ts";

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
