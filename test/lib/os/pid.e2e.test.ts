// What would drift silently: the two readings the child wait (src/lib/os/child_wait.ts) trusts
// from this OS's null signal, which no test with a fake can prove. The runtime's own pid reads
// alive; a child it has reaped reads dead, on Linux, macOS, and Windows alike.
import { pidLiveness } from "../../../src/lib/os/pid.ts";
import { outputOf, spawnChild } from "../../helpers/run.ts";
import { expect, test } from "../../helpers/testing.ts";

test("pidLiveness: this process reads alive, and a child the runtime has reaped reads dead", async () => {
  // The child holds on its stdin, so the alive reading is of a running child, never of one caught
  // mid-exit, which an OS may already answer ESRCH for.
  const child = spawnChild(process.execPath, {
    args: ["-e", "process.stdin.resume(); process.stdin.on('end', () => process.exit(0))"],
    stdin: "pipe",
  });
  const pid = child.pid;
  expect({ self: pidLiveness(process.pid), child: pidLiveness(pid) }).toEqual({
    self: "alive",
    child: "alive",
  });
  child.stdin.end();
  const { exitCode } = await outputOf(child);
  expect({ exitCode, child: pidLiveness(pid) }).toEqual({ exitCode: 0, child: "dead" });
});
