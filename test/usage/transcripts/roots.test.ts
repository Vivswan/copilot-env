// The incident: a root that exists but cannot be read discovered as absent, so `agent cost` printed
// "no transcripts" over usage that was there. The helper's other promise, one root for two
// spellings of a directory, is what keeps a farm home's symlinked sessions from counting twice.
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { existingDistinctDirs } from "../../../src/usage/transcripts/roots.ts";
import { captureAllWrites } from "../../helpers/output.ts";
import { expect, tempDir, test } from "../../helpers/testing.ts";

test("existingDistinctDirs keeps one root per directory under its first spelling, and skips an absent path or a file in silence", async () => {
  const dir = tempDir("usage-roots-");
  const brain = join(dir, "brain");
  mkdirSync(brain, { recursive: true });
  const link = join(dir, "brain-link");
  // A junction needs no privilege on Windows; the type is ignored elsewhere.
  symlinkSync(brain, link, "junction");
  const file = join(dir, "notes.jsonl");
  writeFileSync(file, "not a directory");
  const absent = join(dir, "nope", "brain");

  let roots: string[] = [];
  const output = await captureAllWrites(() => {
    roots = existingDistinctDirs([link, brain, file, absent, join(file, "under-a-file")]);
  });
  expect(roots).toEqual([link]);
  expect(output).toBe("");
});

// chmod is a no-op on Windows, and root's DAC override walks through a 000 parent, so the refusal
// cannot be staged on either.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a root that exists but cannot be read is warned by name and skipped, never discovered as absent",
  async () => {
    const dir = tempDir("usage-roots-");
    const locked = join(dir, "locked");
    const brain = join(locked, "brain");
    mkdirSync(brain, { recursive: true });
    const open = join(dir, "open");
    mkdirSync(open);
    chmodSync(locked, 0o000);
    try {
      let roots: string[] = [];
      const output = await captureAllWrites(() => {
        roots = existingDistinctDirs([brain, open]);
      });
      expect(roots).toEqual([open]);
      expect(output).toContain(`could not read ${brain} (`);
      expect(output).toContain("EACCES");
    } finally {
      chmodSync(locked, 0o755);
    }
  },
);
