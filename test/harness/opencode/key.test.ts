// The key file carries the one value OpenCode's managed entry names by `{file:}`, read back
// three-way by the start, health, and the inspector. What would drift silently: a value OpenCode
// would trim to nothing (an empty file) or break a header with (a newline inside) reading as a key.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { readOpencodeKey } from "../../../src/harness/opencode/key.ts";
import { opencodeKeyPath } from "../../../src/harness/opencode/paths.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import { envSnapshot, isolateProxyHome } from "../../helpers/env.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";

const WORK = parseProfileName("work");

function writeKeyFile(content: string): void {
  const path = opencodeKeyPath(null);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

test("the key file reads back three-way: absent, a key (trimmed as OpenCode trims it), malformed (empty, or whitespace inside the value), unreadable", () => {
  const restoreEnv = envSnapshot();
  const dir = isolateProxyHome("copilot-opencode-key-");
  try {
    expect(readOpencodeKey(null)).toEqual({ kind: "absent" });
    writeKeyFile("gho_example\n");
    expect(readOpencodeKey(null)).toEqual({ kind: "key", token: "gho_example" });
    writeKeyFile("  gho_example  \n\n");
    expect(readOpencodeKey(null)).toEqual({ kind: "key", token: "gho_example" });
    writeKeyFile("\n");
    expect(readOpencodeKey(null)).toEqual({ kind: "malformed" });
    writeKeyFile("gho_one\ngho_two\n");
    expect(readOpencodeKey(null)).toEqual({ kind: "malformed" });
    mkdirSync(opencodeKeyPath(WORK), { recursive: true });
    expect(readOpencodeKey(WORK)).toEqual({ kind: "unreadable" });
  } finally {
    restoreEnv();
    removeDir(dir);
  }
});
