// The injectable I/O surface behind `agent health`'s fact gathering (probe.ts): the spawns (gh,
// the pid scan, the agent CLIs, PowerShell's shell-target discovery, `command -v`), the network,
// the clock, and the two agent homes. Every store, config, and file read is a direct call in
// probe.ts against the isolated home the tests seed, so nothing else is faked. Tests hand
// gatherFacts a partial override of this record.
import { spawn } from "node:child_process";
import { activeGhLogin, ghAuthStatusSpawnSpec } from "../copilot/auth/gh_cli.ts";
import {
  type GhTokenLook,
  ghAccountsLookFromSpawn,
  ghAuthTokenLookAsync,
  runGhSpecAsync,
} from "../copilot/auth/gh_look.ts";
import { classifyAgentCli } from "../harness/cli/clis.ts";
import { HARNESS_IDS, type Harness, type HarnessId, type LiveLaunch } from "../harness/harness.ts";
import { jsonOutputReason, PROBE_TIMEOUT_MS, probeOutputLines } from "../harness/live_probe.ts";
import { harnesses } from "../harness/registry.ts";
import { assertNever } from "../lib/errors/assert.ts";
import { type CommandLook, childEnv, findCommand } from "../lib/os/command.ts";
import { classifyOwnedDaemonPid } from "../proxy/process_scan.ts";
import { shellTargetFiles } from "../shell/integration.ts";
import type { Profile } from "../store/profile.ts";
import type { DirectAuthFacts, LiveProbeFacts } from "./facts.ts";

export interface ProbeDeps {
  reach(url: string, timeoutMs: number): Promise<boolean>;

  /** Whether the responder at `url` carries copilot-api's x-trace-id identity header. */
  proxyIdentity(url: string, timeoutMs: number): Promise<boolean | null>;

  /** Three-state identity of the tracked pid (classifyDaemonPid): "unknown" means the scan
   *  FAILED and must render as "could not verify", never as a confident "not tracked"; the
   *  boolean flatten this replaced read a broken scan as an orphan. */
  classifyTrackedPid(pid: number): Promise<"yes" | "no" | "unknown">;

  /** The clock the idle watchdog is judged against. */
  now(): number;

  /** The PATH look behind the CLI census. */
  commandLook(command: string): CommandLook;

  shellTargets(): string[];

  /** One seam per harness (AgentProbeDeps), built from the registry; a test overrides a record. */
  agents: Record<HarnessId, AgentProbeDeps>;

  /** One `gh auth token` probe, pinned to `ghUser`'s account (null = gh's active). */
  directAuth(ghUser: string | null): Promise<DirectAuthFacts>;

  /** The github.com login an auto gh-cli slot follows right now, or null. */
  ghActiveLogin(): Promise<string | null>;
}

/** What `agent health` asks of one harness: its configured home, and its `--live` prompt through it. */
export interface AgentProbeDeps {
  home(): string;

  /** `--live` as the harness's launcher would start it; `profile` selects a named profile's wiring. */
  live(profile: Profile): Promise<LiveProbeFacts>;
}

/** A harness's seams off its registry entry: an absent CLI skips as not installed before any wiring is
 *  read (every CLI row does); a start the harness refuses fails the row with its reason; else the spawn. */
function agentProbeDeps(harness: Harness, find: (command: string) => CommandLook): AgentProbeDeps {
  const home = (): string => harness.health.home();
  return {
    home,
    live(profile) {
      const found = find(harness.cli);
      if (classifyAgentCli(harness.cli, found).kind === "absent") {
        return Promise.resolve({ kind: "skipped", reason: "not-installed" });
      }
      const start = harness.health.liveStart(home(), profile);
      if (start.kind === "refused") {
        return Promise.resolve({ kind: "failed", cli: harness.cli, detail: start.detail });
      }
      return runLiveCli(start.launch, () => found);
    },
  };
}

/** Every harness's seams by id, over `find` (the test seam for the CLI look). */
export function agentProbeDepsFor(
  find: (command: string) => CommandLook = findCommand,
): Record<HarnessId, AgentProbeDeps> {
  const out = {} as Record<HarnessId, AgentProbeDeps>;
  for (const harness of harnesses()) out[harness.id] = agentProbeDeps(harness, find);
  for (const id of HARNESS_IDS) if (!(id in out)) throw new Error(`no harness registered as ${id}`);
  return out;
}

/** Probe the URL: any HTTP response (even an error status) means "reachable". */
async function reachUrl(url: string, timeoutMs: number): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return true;
  } catch {
    return false;
  }
}

/** copilot-api stamps every response with an `x-trace-id` header: a cheap, unauthenticated
 *  identity marker. true when present, false when the responder answered without it (a foreign
 *  service on the port), null when nothing answered. */
async function proxyIdentity(url: string, timeoutMs: number): Promise<boolean | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return res.headers.has("x-trace-id");
  } catch {
    return null;
  }
}

/** The token look's kind IS the verdict's kind: an unproven look (a spawn error, the timeout
 *  kill) never flattens into a proven miss. `ghUser` records which pinned account the probe asked
 *  about; `ghCommand` the call that served a found token. */
function directAuthFromLook(
  command: string,
  look: GhTokenLook,
  ghUser: string | null,
): DirectAuthFacts {
  const pinned = ghUser === null ? {} : { ghUser };
  switch (look.kind) {
    case "unproven":
      return { kind: "unproven", command, ghDetail: look.detail, ...pinned };
    case "absent":
      return { kind: "absent", command, ghDetail: look.detail, ...pinned };
    case "found":
      return { kind: "found", command, ghCommand: look.command, ...pinned };
    default:
      return assertNever(look);
  }
}

/** Null when gh is absent, has no account, or the look never completed: naming only, never a
 *  verdict, so the flatten is safe. Async like directAuth so the status spawn overlaps the
 *  other probes; runGhSpecAsync captures both streams (older gh wrote the status to stderr) and a
 *  timeout kill reads as unproven, so a truncated list can never name the wrong account. */
async function ghActiveLoginProbe(): Promise<string | null> {
  const look = findCommand("gh");
  if (look.kind !== "found") return null;
  const listing = ghAccountsLookFromSpawn(await runGhSpecAsync(ghAuthStatusSpawnSpec(look.path)));
  return listing.kind === "listed" ? activeGhLogin(listing.accounts) : null;
}

async function directAuth(ghUser: string | null): Promise<DirectAuthFacts> {
  const look = findCommand("gh");
  const pinned = ghUser === null ? {} : { ghUser };
  if (look.kind === "absent") return { kind: "absent", command: null, ...pinned };
  // The SAME recipe `agent auth` and every resolve run (ghAuthTokenSpawnSpec: ONE gh call, the
  // pinned `--user` form or the active account's), off the event loop so it overlaps the other
  // probes under gatherFacts' Promise.all. The token is read into memory with the rest of gh's
  // output and only the verdict and the serving call are kept.
  return directAuthFromLook(look.path, await ghAuthTokenLookAsync(ghUser, look.path), ghUser);
}

/** The CLI's output, line for line, so `agent health --live` shows the complete error: a JSON
 *  event that reports an error stands in as its reason text (jsonOutputReason), every other line
 *  is verbatim (the Direct-detect probe keeps one line instead: summarizeProbeFailure). With no
 *  output (a timeout kill: code null + signal) the bare exit/timeout status keeps the detail from
 *  being blank. */
function formatLiveFailure(
  code: number | null,
  signal: string | null,
  errorMessage: string | undefined,
  stdout: string,
  stderr: string,
): string {
  const lines = probeOutputLines(stdout, stderr).map((l) => jsonOutputReason(l.trim()) ?? l);
  if (lines.length) return lines.join("\n");
  if (errorMessage) return errorMessage;
  if (code === null && signal) {
    return `no response within ${Math.round(PROBE_TIMEOUT_MS / 1000)}s (killed by ${signal})`;
  }
  return `exit ${code ?? "?"}`;
}

/** `--live` tests the real setup: the parent env inherited whole but for `launch.omitEnv`, the
 *  scrub a named profile needs so a shell export of the default wiring cannot answer for it. */
export function runLiveCli(
  launch: LiveLaunch,
  find: (command: string) => CommandLook = findCommand,
): Promise<LiveProbeFacts> {
  const look = classifyAgentCli(launch.cli, find(launch.cli));
  if (look.kind === "absent") return Promise.resolve({ kind: "skipped", reason: "not-installed" });
  if (look.kind === "command-script") {
    return Promise.resolve({ kind: "failed", cli: look.path, detail: look.note });
  }
  const resolved = look.path;
  return new Promise((resolve) => {
    // Output is captured so a failure reports the FULL reason. The 64 MB cap is effectively
    // unbounded (a smoke prompt's output is tiny) and only guards a pathologically chatty CLI.
    const child = spawn(resolved, launch.args, {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
      env: childEnv({
        extra: launch.env,
        omit: (upper) => launch.omitEnv.includes(upper),
      }),
    });
    const CAP = 64 * 1024 * 1024;
    let out = "";
    let err = "";
    child.stdout?.on("data", (d: Buffer) => {
      if (out.length < CAP) out += d.toString();
    });
    child.stderr?.on("data", (d: Buffer) => {
      if (err.length < CAP) err += d.toString();
    });
    child.on("error", (e: Error) =>
      resolve({
        kind: "failed",
        cli: resolved,
        detail: formatLiveFailure(null, null, e.message, out, err),
      }),
    );
    child.on("close", (code, signal) => {
      if (code === 0 && launch.answered(out)) {
        resolve({ kind: "ok", cli: resolved });
      } else {
        const reason = formatLiveFailure(code, signal, undefined, out, err);
        resolve({
          kind: "failed",
          cli: resolved,
          detail: code === 0 ? `exit 0 without a model answer\n${reason}` : reason,
        });
      }
    });
  });
}

export function defaultProbeDeps(): ProbeDeps {
  return {
    reach: reachUrl,
    proxyIdentity,
    // The owner-gated three-state, not bare classifyDaemonPid: the boolean scan this replaced
    // was owner-filtered, so an elevated Windows health run must not start claiming another
    // user's daemon as our tracked pid.
    classifyTrackedPid: classifyOwnedDaemonPid,
    now: () => Date.now(),
    commandLook: findCommand,
    shellTargets: shellTargetFiles,
    agents: agentProbeDepsFor(),
    directAuth,
    ghActiveLogin: ghActiveLoginProbe,
  };
}
