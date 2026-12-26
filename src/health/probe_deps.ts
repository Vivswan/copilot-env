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
import { withLaunchRelay } from "../copilot/direct_chat_relay.ts";
import { type CliCommand, type CommandFind, resolveAgentCli } from "../harness/cli/clis.ts";
import { HARNESS_IDS, type Harness, type HarnessId, type LiveLaunch } from "../harness/harness.ts";
import { jsonOutputReason, PROBE_TIMEOUT_MS, probeOutputLines } from "../harness/live_probe.ts";
import { harnesses } from "../harness/registry.ts";
import { assertNever } from "../lib/errors/assert.ts";
import { errMessage } from "../lib/errors/error.ts";
import { childEndReason, waitForChild } from "../lib/os/child_wait.ts";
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

  /** The agent-CLI look behind the CLI census (resolveAgentCli), in the row's found/absent vocabulary. */
  commandLook(command: CliCommand): CommandLook;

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

/** A harness's seams off its registry entry. The CLI's look comes before any wiring is read, as
 *  every CLI row's does.
 *    absent            -> skipped, not installed
 *    a command script  -> failed, with its note; never spawned
 *    a refused start   -> failed, with the harness's reason
 *    else              -> the spawn at the path found */
function agentProbeDeps(harness: Harness, find: CommandFind): AgentProbeDeps {
  const home = (): string => harness.health.home();
  return {
    home,
    live(profile) {
      const look = resolveAgentCli(harness.cli, { find });
      if (look.kind === "absent") {
        return Promise.resolve({ kind: "skipped", reason: "not-installed" });
      }
      if (look.kind === "command-script") {
        return Promise.resolve({ kind: "failed", cli: look.path, detail: look.note });
      }
      const start = harness.health.liveStart(home(), profile);
      if (start.kind === "refused") {
        return Promise.resolve({ kind: "failed", cli: harness.cli, detail: start.detail });
      }
      return runLiveCli(start.launch, look.path);
    },
  };
}

/** Every harness's seams by id, over `find` (the raw look resolveAgentCli takes; a test injects one). */
export function agentProbeDepsFor(
  find: CommandFind = findCommand,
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
export function formatLiveFailure(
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

/** The live child under `extra`, the env the relay (or none) hands over. */
async function runLiveChild(
  launch: LiveLaunch,
  resolved: string,
  extra: Record<string, string>,
): Promise<LiveProbeFacts> {
  // Output is captured so a failure reports the FULL reason.
  const child = spawn(resolved, launch.args, {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: PROBE_TIMEOUT_MS,
    windowsHide: true,
    env: childEnv({ extra, omit: (upper) => launch.omitEnv.includes(upper) }),
  });
  const { end, stdout, stderr } = await waitForChild(child, { timeoutMs: PROBE_TIMEOUT_MS });
  if (end.kind !== "exited") {
    const detail = formatLiveFailure(null, null, childEndReason(end), stdout, stderr);
    return { kind: "failed", cli: resolved, detail };
  }
  if (end.code === 0 && launch.answered(stdout)) return { kind: "ok", cli: resolved };

  const reason = formatLiveFailure(end.code, end.signal, undefined, stdout, stderr);
  return {
    kind: "failed",
    cli: resolved,
    detail: end.code === 0 ? `exit 0 without a model answer\n${reason}` : reason,
  };
}

/** `--live` tests the real setup: the parent env inherited whole but for `launch.omitEnv`, the
 *  scrub a named profile needs so a shell export of the default wiring cannot answer for it, under
 *  the relay the launcher would host. A relay that cannot start (a CA file it cannot read) fails
 *  this row alone. `resolved` is the CLI's path as the seam found it (agentProbeDeps); nothing is
 *  looked up here. */
export async function runLiveCli(launch: LiveLaunch, resolved: string): Promise<LiveProbeFacts> {
  try {
    return await withLaunchRelay(launch.relay, launch.env, (extra) =>
      runLiveChild(launch, resolved, extra),
    );
  } catch (e) {
    return { kind: "failed", cli: resolved, detail: errMessage(e) };
  }
}

/** The census row's look (CliFacts): the one agent-CLI look (resolveAgentCli), in the row's
 *  found/absent vocabulary. A command script is a found file at its path there, since only a spawn
 *  refuses it. */
function censusLook(command: CliCommand): CommandLook {
  const look = resolveAgentCli(command);
  return look.kind === "command-script" ? { kind: "found", path: look.path } : look;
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
    commandLook: censusLook,
    shellTargets: shellTargetFiles,
    agents: agentProbeDepsFor(),
    directAuth,
    ghActiveLogin: ghActiveLoginProbe,
  };
}
