// Status, liveness, heartbeat, and teardown for the proxy daemon, kept out of the command files so
// models, profile, auth, and uninstall never import another command.
import { consola } from "consola";
import { assertNever } from "../lib/errors/assert.ts";
import { dryRunActive } from "../lib/fs/facade.ts";
import { pidAlive } from "../lib/os/pid.ts";
import { colorEnabled, paintFor } from "../lib/terminal/ansi.ts";
import { scannable } from "../lib/terminal/message.ts";
import { daemonLockVerdict } from "./daemon_lock.ts";
import { CopilotEnvConfig } from "./env_config.ts";
import { clearPersistedInferenceActivity } from "./inference_activity.ts";
import { CopilotApiPaths, profileHomeNames } from "./paths.ts";
import { daemonPolicy, loopbackListening } from "./port.ts";
import { classifyDaemonPid, isCopilotApiPid, terminatePid } from "./process.ts";
import { agentStopCommand, type Profile } from "./profile.ts";
import { CopilotEnvRunState } from "./run_state.ts";

/** An "up" verdict ALWAYS carries the port it was probed on, so no consumer handles a portless up daemon. */
export type ProxyStatus = { up: false } | { up: true; port: number };

/** proxyStatus() minus the async pid classification and the port probe, for a synchronous renderer
 *  (the `agent config` "restart the proxy to apply" line). A false positive costs a spare hint, never an action. */
export function trackedDaemonAlive(profile: Profile = null): boolean {
  const { pid } = CopilotEnvRunState.forProfile(profile).read();
  if (pid === undefined) return false;
  const lock = daemonLockVerdict(new CopilotApiPaths(profile).home, pid);
  return lock === "alive" || (lock === "unproven" && pidAlive(pid));
}

/** The preferences are account-wide, so a stored daemon-read key needs every daemon restarted,
 *  whichever profile launched it. */
export function anyTrackedDaemonAlive(): boolean {
  return [null, ...profileHomeNames()].some((profile) => trackedDaemonAlive(profile));
}

// pid AND port come from the SAME run-state snapshot, so the port returned is the port probed. What the
// snapshot does NOT settle:
//   lock says dead, pid gone, or a confident "not copilot-api"  -> down, whatever listens
//   unproven lock + unknown pid + no recorded port              -> a recycled pid and any listener on the config-sourced default port read as up
export async function proxyStatus(profile: Profile = null): Promise<ProxyStatus> {
  const { pid, port } = CopilotEnvRunState.forProfile(profile).read();
  if (pid === undefined) {
    return { up: false };
  }
  // The daemon lock rules first: the daemon holds `<home>/daemon.lock` for its whole life, so a held
  // lock naming the tracked pid is OS-proven liveness and a released one is death, immune to pid reuse
  // and cheaper than the Windows WMI classification. "unproven" (a pre-lock daemon, or a marker naming
  // another pid) falls back to the pid checks below.
  const lock = daemonLockVerdict(new CopilotApiPaths(profile).home, pid);
  if (lock === "dead") {
    return { up: false };
  }
  if (lock === "unproven") {
    if (!pidAlive(pid)) {
      return { up: false };
    }
    // Only a CONFIDENT "no" rules the proxy out. "unknown" (the caller's token cannot read the pid's
    // command line, as in Codex's sandboxed app without WMI) falls through to the port probe, so a
    // healthy proxy is not reported down.
    if ((await classifyDaemonPid(pid)) === "no") {
      return { up: false };
    }
  }
  // Only a config-ported daemon has a meaningful fallback port; a reservation-ported daemon's
  // reservation IS the recorded port, so without it there is nothing to probe.
  const probePort =
    port ??
    (daemonPolicy(profile).port.source === "config"
      ? new CopilotEnvConfig().defaultPort()
      : undefined);
  if (probePort === undefined) return { up: false };
  return (await portListening(probePort)) ? { up: true, port: probePort } : { up: false };
}

// `--check` runs from an open agent's resolver and from monitors. Both loopbacks are probed
// CONCURRENTLY and the FIRST success wins (fetch's localhost happy-eyeballs), so only a both-fail
// result waits, for at most one timeout.
export function portListening(port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    let remaining = 2;
    for (const host of ["127.0.0.1", "::1"] as const) {
      void loopbackListening(host, port, timeoutMs).then((ok) => {
        if (ok) {
          resolve(true);
        } else if (--remaining === 0) resolve(false);
      });
    }
  });
}

/** Keeps the in-daemon idle watchdog from stopping a proxy an open agent still uses.
 *  setIfExists: a typo'd profile name must not fabricate a phantom profile home. */
export function recordHeartbeat(profile: Profile = null): void {
  CopilotEnvRunState.forProfile(profile).setIfExists({ lastEnsureAt: Date.now() });
}

/** Whether the tracked pid is signalled, the lock ruling first (same table as proxyStatus): "dead" is
 *  never signalled however alive the pid table says it is, since the OS may have recycled the pid.
 *  "unproven" signals on "yes" AND "unknown" (a sandboxed token that cannot read the pid's identity,
 *  e.g. Windows Constrained Language Mode): treating "unknown" as gone would leave a live daemon
 *  running while reporting it stopped. "refused" is a held lock whose pid this host cannot identify
 *  as our daemon, warned here. */
async function trackedSignalDecision(
  trackedPid: number,
  profile: Profile,
  classify: (pid: number) => Promise<"yes" | "no" | "unknown">,
): Promise<"signal" | "skip" | "refused"> {
  const lock = daemonLockVerdict(new CopilotApiPaths(profile).home, trackedPid);
  switch (lock) {
    case "alive":
      // "alive" proves a live holder SOMEWHERE, not that the local pid is it: on a home shared across
      // hosts the holder is another HOST's daemon, and the tracked number can sit on any innocent local
      // process. An unconfirmed pid is refused LOUDLY with tracking kept: silently unbinding something
      // provably up would lie.
      if (await isCopilotApiPid(trackedPid)) return "signal";
      consola.warn(
        scannable({
          headline: `Not stopping pid ${paintFor(colorEnabled()).cyan(String(trackedPid))}: this host cannot identify it as our daemon.`,
          evidence: [
            "daemon.lock held",
            "a shared home's daemon on another host, or an unreadable process table",
            "tracking left in place",
          ],
          lead: "Fix:",
          actions: [[agentStopCommand(profile), "run it on the host whose daemon holds the lock"]],
        }),
      );
      return "refused";
    case "dead":
      return "skip";
    case "unproven": {
      const cls = await classify(trackedPid);
      return cls === "yes" || cls === "unknown" ? "signal" : "skip";
    }
    default:
      return assertNever(lock);
  }
}

/** Whether the daemon is gone after its signal. On Windows SIGTERM maps to TerminateProcess, a hard
 *  kill; SQLite WAL recovery makes that safe. */
async function stoppedAfterSignal(
  trackedPid: number,
  graceMs: number,
  classify: (pid: number) => Promise<"yes" | "no" | "unknown">,
): Promise<boolean> {
  const verdict = await terminatePid(trackedPid, graceMs, classify);
  switch (verdict) {
    case "refused-reused-pid":
      // The daemon died inside the grace and the OS recycled its pid onto a FOREIGN process; keeping
      // the tracking would aim every follow-up stop at an innocent bystander. terminatePid already
      // warned that the impostor was spared.
      consola.info(
        `Cleared the stale tracking: the proxy (pid ${paintFor(colorEnabled()).cyan(String(trackedPid))}) exited and another process now holds its pid.`,
      );
      return true;
    case "term-only":
    case "died-in-grace":
    case "killed":
      // With graceMs 0 a just-SIGTERMed process can still be alive for a tick; a caller needing
      // certainty passes graceMs > 0.
      return !pidAlive(trackedPid);
    default:
      return assertNever(verdict);
  }
}

/**
 * The shared core of `agent stop` and the de-authenticate teardown. `graceMs > 0` waits and escalates
 * to SIGKILL for callers that must be sure; `0` sends one SIGTERM without waiting. `classify` is the test seam.
 *   lock "alive" but the owner-filtered scan cannot confirm ours  -> REFUSED with a warning, tracking kept
 *   kill refused at the SIGKILL boundary (pid recycled)           -> counts as STOPPED: the daemon is provably gone
 */
export async function stopTrackedProxy(
  graceMs = 0,
  profile: Profile = null,
  classify: (pid: number) => Promise<"yes" | "no" | "unknown"> = classifyDaemonPid,
): Promise<{ trackedPid?: number; signalled: boolean; stopped: boolean }> {
  const state = CopilotEnvRunState.forProfile(profile);
  // A named profile's port reservation (CopilotEnvRunStateData.port) is stable (the baked agent wiring points at it), so only
  // the default's port tracking reverts on stop.
  const clearPort = daemonPolicy(profile).releasesPortOnStop ? { port: null } : {};
  const trackedPid = state.read().pid;
  if (trackedPid === undefined) {
    // Stale activity marks still go, so a fresh start is not seen as recently active; setIfExists keeps
    // a typo'd `agent profile <name> stop` from fabricating a profile home.
    state.setIfExists({ lastEnsureAt: null });
    clearPersistedInferenceActivity(profile);
    return { signalled: false, stopped: true };
  }
  const decision = await trackedSignalDecision(trackedPid, profile, classify);
  if (decision === "refused") return { trackedPid, signalled: false, stopped: false };
  const signalled = decision === "signal";

  // A dry run takes the same path to here (the refusal above is the real command's) and sends no
  // signal; the tracking write below records like every store write.
  let stopped = true;
  if (signalled && dryRunActive()) {
    consola.info(`Would stop the tracked proxy daemon (pid ${trackedPid}).`);
  } else if (signalled) {
    stopped = await stoppedAfterSignal(trackedPid, graceMs, classify);
  }

  // Tracking survives only when we waited and the daemon is confirmed still alive: a stuck daemon a
  // follow-up `agent stop` must be able to target. The graceMs 0 path cannot confirm death, so it stays optimistic.
  const keepTracking = graceMs > 0 && !stopped;
  state.set(
    keepTracking ? { lastEnsureAt: null } : { pid: null, ...clearPort, lastEnsureAt: null },
  );
  clearPersistedInferenceActivity(profile);
  return { trackedPid, signalled, stopped };
}
