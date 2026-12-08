// What would drift silently: the arm where the runtime never reports a child's exit (bun on macOS,
// oven-sh/bun#41024). Nothing in CI reproduces the dropped event on demand, so each row below fakes
// a child whose exit or close never fires and pins that the wait still settles, inside the shortest
// spawn bound it serves (PROCESS_SCAN_TIMEOUT_MS), with the end the caller maps to its fallback.
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { PROCESS_SCAN_TIMEOUT_MS } from "../../../src/lib/os/app_scan.ts";
import {
  type ChildOutcome,
  type ChildWaitOptions,
  waitForChild,
} from "../../../src/lib/os/child_wait.ts";
import { expect, test } from "../../helpers/testing.ts";

/** The surface the wait reads off a ChildProcess, over real streams, with no process behind it. */
interface FakeChild extends EventEmitter {
  pid: number | undefined;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  killed: boolean;
  stdout: PassThrough;
  stderr: PassThrough;
  unrefs: number;
  kill(): never;
  unref(): void;
}

function fakeChild(pid: number | undefined = 4242): FakeChild {
  return Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    killed: false,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    unrefs: 0,
    kill(): never {
      throw new Error("the wait killed a child; only the spawn's own timeout may");
    },
    unref(): void {
      this.unrefs++;
    },
  });
}

/** The fake under the type the wait takes: it holds the members the wait reads, not a whole ChildProcess. */
const asChild = (child: FakeChild): ChildProcess => child as unknown as ChildProcess;

/** Every row's bound unless it names one: the shortest the production callers pass. */
const SCAN_BOUND: ChildWaitOptions = { timeoutMs: PROCESS_SCAN_TIMEOUT_MS };

/** The first test's table, run all at once: a row is one fake child and the outcome its wait must settle on. */
const ROWS: {
  /** The row's label in a failed expectation. */
  name: string;

  /** The wait's options; the pid probe answers `liveness` (a zombie bun never reaped reads alive on macOS). */
  opts: ChildWaitOptions;

  /** Drives the fake once the wait is attached. */
  drive: (child: FakeChild) => Promise<void> | void;

  /** The whole outcome the caller maps. */
  expected: ChildOutcome;
}[] = [
  {
    name: "control: the runtime reports the exit and both pipes end",
    opts: { ...SCAN_BOUND, liveness: () => "alive" },
    drive: (child) => {
      child.stdout.end("ok\n");
      child.stderr.end();
      child.emit("exit", 0, null);
    },
    expected: { end: { kind: "exited", code: 0, signal: null }, stdout: "ok\n", stderr: "" },
  },
  {
    name: "the exit arrives while a descendant still holds a pipe: settled on the exit, the pipe cut",
    opts: { ...SCAN_BOUND, liveness: () => "alive" },
    drive: (child) => {
      child.stdout.write("tok\n");
      child.stderr.end();
      child.emit("exit", 0, null);
    },
    expected: { end: { kind: "exited", code: 0, signal: null }, stdout: "tok\n", stderr: "" },
  },
  {
    name: "the spawn itself fails: its error is the end, whatever the pipes do",
    opts: { ...SCAN_BOUND, liveness: () => "alive" },
    drive: (child) => {
      child.pid = undefined;
      child.emit("error", new Error("spawn gh ENOENT"));
    },
    expected: {
      end: { kind: "failed", error: new Error("spawn gh ENOENT") },
      stdout: "",
      stderr: "",
    },
  },
  {
    name: "dropped exit, zombie: the pid reads alive and both pipes end, so the wait settles lost",
    opts: { ...SCAN_BOUND, liveness: () => "alive" },
    drive: (child) => {
      child.stdout.end("present\n");
      child.stderr.end();
    },
    expected: { end: { kind: "lost" }, stdout: "present\n", stderr: "" },
  },
  {
    name: "dropped exit, reaped: the pid reads dead while a descendant holds a pipe, so the wait settles lost",
    opts: { ...SCAN_BOUND, liveness: () => "dead" },
    drive: (child) => {
      child.stdout.write("tok\n");
      child.stderr.end();
    },
    expected: { end: { kind: "lost" }, stdout: "tok\n", stderr: "" },
  },
  {
    name: "dropped event with the exit recorded on the child: that exit is the end, never lost",
    opts: { ...SCAN_BOUND, liveness: () => "dead" },
    drive: (child) => {
      child.exitCode = 3;
      child.stdout.end();
      child.stderr.end();
    },
    expected: { end: { kind: "exited", code: 3, signal: null }, stdout: "", stderr: "" },
  },
  {
    name: "an exit in flight: the pid reads dead first, the exit lands inside the grace and wins",
    opts: { ...SCAN_BOUND, liveness: () => "dead" },
    drive: async (child) => {
      child.stdout.end();
      child.stderr.end();
      await sleep(600);
      child.emit("exit", 1, null);
    },
    expected: { end: { kind: "exited", code: 1, signal: null }, stdout: "", stderr: "" },
  },
  {
    // The zombie whose pipe a descendant holds: neither signal comes, so the caller's bound ends it.
    name: "nothing ever signals: the caller's bound settles the wait as the timeout",
    opts: { timeoutMs: 300, liveness: () => "alive" },
    drive: (child) => {
      child.stdout.write("partial");
    },
    expected: { end: { kind: "timeout", afterMs: 300 }, stdout: "partial", stderr: "" },
  },
  {
    // A truncated listing is no complete scan: process_scan's pid classification reads one whole.
    name: "output past the cap: the run fails whatever the exit said, and keeps what fit",
    opts: { ...SCAN_BOUND, liveness: () => "alive", outputCapChars: 8 },
    drive: (child) => {
      child.stdout.end("0123456789\n");
      child.stderr.end();
      child.emit("exit", 0, null);
    },
    expected: {
      end: { kind: "failed", error: new Error("the child's output passed 8 characters") },
      stdout: "01234567",
      stderr: "",
    },
  },
];

test("waitForChild settles a child whose exit the runtime never reports, inside the shortest spawn bound, and only after an exit in flight had its grace", async () => {
  await Promise.all(
    ROWS.map(async (row) => {
      const child = fakeChild();
      const started = performance.now();
      const settled = waitForChild(asChild(child), row.opts);
      await row.drive(child);
      const outcome = await settled;
      const elapsed = performance.now() - started;
      expect({ name: row.name, ...outcome }).toEqual({ name: row.name, ...row.expected });
      expect(elapsed, `${row.name}: settled at ${Math.round(elapsed)} ms`).toBeLessThan(
        PROCESS_SCAN_TIMEOUT_MS,
      );
      // The pipes are ours to close; the unref lets the process end while the runtime still counts
      // a lost child as running.
      expect(
        { pipesCut: child.stdout.destroyed && child.stderr.destroyed, unrefs: child.unrefs },
        row.name,
      ).toEqual({ pipesCut: true, unrefs: 1 });
    }),
  );
});

test("waitForChild leaves a child that is still running alone: alive pid, open pipes, no exit means no settle and no kill", async () => {
  const child = fakeChild();
  let settled = false;
  const outcome = waitForChild(asChild(child), { ...SCAN_BOUND, liveness: () => "alive" }).then(
    () => {
      settled = true;
    },
  );
  child.stdout.write("still talking\n");
  // Longer than the wait's lost grace, so a settle on the open pipes alone would have shown.
  await sleep(1_500);
  expect(settled).toBe(false);
  child.stdout.end();
  child.stderr.end();
  child.emit("exit", 0, null);
  await outcome;
  expect(settled).toBe(true);
});
