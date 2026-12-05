// The checkout scan behind every tree lint: what .gitignore names exactly is pruned before it
// is entered, with git's own distinction kept (a `name/` entry prunes directories named so, a
// bare `name` drops files and directories alike), so a file sharing an ignored directory's
// name is scanned and the directory is not.

import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, removeDir, tempDir, test } from "../helpers/testing.ts";
import { repositoryFiles } from "./tree.ts";

test("a directories-only entry prunes the directory and keeps a file of the same name, a bare entry drops both, a dangling link is skipped", () => {
  const root = tempDir("copilot-tree-");
  try {
    const write = (file: string): void => {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), "");
    };
    writeFileSync(join(root, ".gitignore"), "cache/\nnode_modules\n/release-assets/\n.env\n");
    // A dangling link named like an ignored entry is dropped before it is read; one that is not
    // ignored points at nothing and is no file either. Without the symlink privilege (a Windows
    // account may lack it, EPERM) the links are not planted and the ignore rows still run.
    const dangling: [target: string, link: string][] = [
      ["absent-secret", ".env"],
      ["absent-target", "broken"],
    ];
    for (const [target, link] of dangling) {
      try {
        symlinkSync(target, join(root, link));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      }
    }
    // Each ignored thing beside a same-named thing that stays.
    for (const file of [
      "a/cache/y.txt",
      "node_modules/z.js",
      "release-assets/r.txt",
      "a/release-assets/kept.txt",
      "src/x.ts",
    ]) {
      write(file);
    }
    for (const plain of ["cache", "a/node_modules"]) write(plain);
    expect(repositoryFiles(root)).toEqual([
      ".gitignore",
      "a/release-assets/kept.txt",
      "cache",
      "src/x.ts",
    ]);
  } finally {
    removeDir(root);
  }
});
