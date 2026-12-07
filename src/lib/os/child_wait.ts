// The one wait on a spawned child that every CLI probe and process scan shares. Bun on macOS can
// drop a child's exit notification (oven-sh/bun#41024): the child is gone, yet no exit or close
// event ever comes, and the spawn timeout only kills a child that is already dead. A child bun never
// reaped is a zombie, and macOS answers kill(pid, 0) with success for one (xnu's kill() finds it on
// the zombie list, as POSIX asks), so the pid alone cannot show it; its pipes closed at its exit
// all the same, so their EOF is the second signal.
import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { type PidLiveness, pidLiveness } from "./pid.ts";

/** How often the pid is asked; a child that exits normally never waits on it. */
const LIVENESS_POLL_MS = 250;

/** Many times the few milliseconds an exit still in flight takes to land; one the runtime dropped never does. */
const LOST_EXIT_GRACE_MS = 1_000;

/** A settled child's pipes get this long to hand over their last bytes while another holder keeps them open. */
const PIPE_HANDOVER_GRACE_MS = 100;

/** Effectively unbounded (a probe's output is tiny); past it the output is incomplete, and the outcome says so. */
const OUTPUT_CAP_CHARS = 64 * 1024 * 1024;

/** The `lost` end as a caller's "did not complete" reason. */
const LOST_EXIT_REASON = "the child is gone and the runtime reported no exit for it";

/** `exited` is the runtime's own report; `failed` its error event (ENOENT) or an output past the
 *  cap; `lost` a child that is gone with no exit reported, whose code nothing can read any more;
 *  `timeout` the caller's bound passed with the child still unaccounted for. */
export type ChildEnd =
  | { kind: "exited"; code: number | null; signal: NodeJS.Signals | null }
  | { kind: "failed"; error: Error }
  | { kind: "lost" }
  | { kind: "timeout"; afterMs: number };

export interface ChildOutcome {
  /** How the wait ended. */
  end: ChildEnd;

  /** What the pipe delivered before the wait settled, up to the output cap. */
  stdout: string;

  /** The same for the child's stderr. */
  stderr: string;
}

export interface ChildWaitOptions {
  /** The caller's bound, the spawn's own timeout: the wait never outlives it. */
  timeoutMs: number;

  /** The pid probe; a test fakes a dropped exit through it. */
  liveness?: (pid: number) => PidLiveness;

  /** The output cap; a test reaches the overflow without writing 64 MiB. */
  outputCapChars?: number;
}

/** The reason an end other than the child's own exit gives a caller's "did not complete" line. */
export function childEndReason(end: Exclude<ChildEnd, { kind: "exited" }>): string {
  switch (end.kind) {
    case "failed":
      return end.error.message;
    case "lost":
      return LOST_EXIT_REASON;
    case "timeout":
      return `the child did not settle within ${end.afterMs} ms`;
  }
}

/** The exit the runtime recorded on the child without delivering the event, when it did. */
function recordedExit(child: ChildProcess): ChildEnd | null {
  const code = typeof child.exitCode === "number" ? child.exitCode : null;
  const signal = typeof child.signalCode === "string" ? child.signalCode : null;
  if (code === null && signal === null) return null;
  return { kind: "exited", code, signal };
}

/** Never rejects. */
export function waitForChild(child: ChildProcess, opts: ChildWaitOptions): Promise<ChildOutcome> {
  const { timeoutMs, liveness = pidLiveness, outputCapChars = OUTPUT_CAP_CHARS } = opts;
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let overflowed = false;
    let openPipes = 0;
    let ended: ChildEnd | null = null;
    let lostTimer: ReturnType<typeof setTimeout> | null = null;
    let handoverTimer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;

    const settle = (end: ChildEnd): void => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(bound);
      if (lostTimer !== null) clearTimeout(lostTimer);
      if (handoverTimer !== null) clearTimeout(handoverTimer);
      // Our ends of the pipes close with the answer; a descendant's later writes are not the child's.
      child.stdout?.destroy();
      child.stderr?.destroy();
      // The runtime still counts a child whose exit it lost as running, and would hold the process
      // open for it.
      child.unref();
      // A truncated output is no complete run, whatever the exit said.
      const overflow = new Error(`the child's output passed ${outputCapChars} characters`);
      resolve({ end: overflowed ? { kind: "failed", error: overflow } : end, stdout, stderr });
    };

    const onEnd = (end: ChildEnd): void => {
      if (ended !== null) return;
      ended = end;
      if (openPipes === 0) settle(end);
      else handoverTimer = setTimeout(() => settle(end), PIPE_HANDOVER_GRACE_MS);
    };

    const suspectLost = (): void => {
      if (lostTimer !== null) return;
      lostTimer = setTimeout(
        () => onEnd(recordedExit(child) ?? { kind: "lost" }),
        LOST_EXIT_GRACE_MS,
      );
    };

    const onPipeEnd = (): void => {
      openPipes--;
      if (openPipes > 0) return;
      if (ended === null) suspectLost();
      else settle(ended);
    };

    const poll = setInterval(() => {
      if (child.pid === undefined || liveness(child.pid) === "alive") return;
      clearInterval(poll);
      suspectLost();
    }, LIVENESS_POLL_MS);

    const bound = setTimeout(() => settle({ kind: "timeout", afterMs: timeoutMs }), timeoutMs);

    const capped = (text: string, chunk: string): string => {
      const room = outputCapChars - text.length;
      if (chunk.length > room) overflowed = true;
      return room <= 0 ? text : text + chunk.slice(0, room);
    };
    const collect = (pipe: Readable | null, append: (chunk: string) => void): void => {
      if (pipe === null) return;
      openPipes++;
      pipe.setEncoding("utf8");
      pipe.on("data", (chunk: string) => append(chunk));
      pipe.on("end", onPipeEnd);
    };
    collect(child.stdout, (chunk) => {
      stdout = capped(stdout, chunk);
    });
    collect(child.stderr, (chunk) => {
      stderr = capped(stderr, chunk);
    });

    child.on("error", (error: Error) => onEnd({ kind: "failed", error }));
    child.on("exit", (code, signal) => onEnd({ kind: "exited", code, signal }));
  });
}
