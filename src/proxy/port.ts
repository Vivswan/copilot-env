import * as net from "node:net";

import { BOUNDED_LOCK_POLICY, withRequiredFileLockSync } from "../lib/fs/file_lock.ts";
import { isLoopbackHostname } from "../lib/net/loopback.ts";
import { CopilotEnvConfig, configSetCommand } from "../store/env_config.ts";
import { allProfileNames, CopilotEnvState } from "../store/env_state.ts";
import { CopilotApiPaths } from "../store/paths.ts";
import type { Profile, ProfileName } from "../store/profile.ts";
import { CopilotEnvRunState } from "./run_state.ts";

// --- the per-daemon policy ------------------------------------------------------

/**
 * THE one place the default profile's default-only behavior is decided: launch, status, and stop
 * read these fields instead of re-deriving from `profile === null`. Two literal shapes, so a
 * contradictory combination is unrepresentable. No home field on purpose: a daemon's home is store/paths.ts's
 * to resolve.
 */
type DaemonPolicy =
  | {
      readonly port: { readonly source: "config" };
      readonly strictPortEligible: true;
      readonly releasesPortOnStop: true;
    }
  | {
      /** The profile's reservation, minted once by reserveProfilePort and kept across stops. */
      readonly port: { readonly source: "reservation"; readonly name: ProfileName };

      /** A named profile's reservation is soft and always auto-increments. */
      readonly strictPortEligible: false;

      /** The baked agent wiring points at the reservation, so it survives a stop. */
      readonly releasesPortOnStop: false;
    };

export function daemonPolicy(profile: Profile): DaemonPolicy {
  if (profile === null) {
    return {
      port: { source: "config" },
      strictPortEligible: true,
      releasesPortOnStop: true,
    };
  }
  return {
    port: { source: "reservation", name: profile },
    strictPortEligible: false,
    releasesPortOnStop: false,
  };
}

/** [daemon.min-port, daemon.max-port]; an inverted range is refused HERE, the one spelling every
 *  port decision (a pin, the default, a reservation, the free-port scan) runs through. */
export function proxyPortRange(config: CopilotEnvConfig): { min: number; max: number } {
  const min = config.minPort();
  const max = config.maxPort();
  if (min > max) {
    throw new Error(
      `invalid port range: daemon.min-port (${min}) is greater than daemon.max-port (${max}); ` +
        `fix it with \`${configSetCommand("daemon.min-port", "<n>")}\` / \`${configSetCommand(
          "daemon.max-port",
          "<n>",
        )}\`.`,
    );
  }
  return { min, max };
}

/** A bare TCP connect, no HTTP: the daemon's access log never sees a probe. A connect that neither
 *  completes nor errors within `timeoutMs` reads as not listening. */
function loopbackListening(
  host: "127.0.0.1" | "::1",
  port: number,
  timeoutMs = 2000,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (listening: boolean): void => {
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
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

/** No range policy: for callers honoring a port the range no longer covers (an existing profile
 *  reservation after min/max narrowed). IPv4 only, the address the daemon binds. */
export async function proxyPortFree(port: number): Promise<boolean> {
  return !(await loopbackListening("127.0.0.1", port));
}

export async function checkProxyPort(
  port: number,
  config: CopilotEnvConfig = new CopilotEnvConfig(),
): Promise<"free" | "busy" | "out-of-range"> {
  const { min, max } = proxyPortRange(config);
  if (!Number.isInteger(port) || port < min || port > max) {
    return "out-of-range";
  }
  return (await proxyPortFree(port)) ? "free" : "busy";
}

export async function copilotApiFindPort(
  start?: number,
  config: CopilotEnvConfig = new CopilotEnvConfig(),
): Promise<number> {
  const maxAttempts = 50;
  const { min, max } = proxyPortRange(config);
  const from = Math.min(Math.max(start ?? config.defaultPort(), min), max);
  const to = Math.min(from + maxAttempts, max + 1);
  for (let port = from; port < to; port++) {
    if (await proxyPortFree(port)) {
      return port;
    }
  }
  throw new Error(
    `no free port found in range ${from}-${to - 1}; free a port or run \`${configSetCommand(
      "daemon.port",
      "<n>",
    )}\` to start the search elsewhere`,
  );
}

/**
 * The raw allocator's peek, for a proxy write, a catalog request, or a daemon start: an unreserved
 * named profile gets the CANDIDATE its reservation would pick without recording it (WRITE paths go
 * through reserveProfilePort). A wiring inspection (`--check`, health, a start's judgment) enters
 * through expectedProxyPort instead, which asks nothing of a Direct slot.
 */
export function copilotApiResolvePort(profile: Profile = null): string {
  const statePort = CopilotEnvRunState.forProfile(profile).read().port;
  if (statePort !== undefined) return String(statePort);
  return String(copilotApiFallbackPort(profile));
}

/**
 * Independent of the addressed profile's own run state (its record is EXCLUDED from the candidate
 * scan), so expectedProxyPort can fall back from a caller's own state snapshot without a
 * concurrent write to that file steering the answer.
 */
function copilotApiFallbackPort(
  profile: Profile,
  config: CopilotEnvConfig = new CopilotEnvConfig(),
): number {
  const port = daemonPolicy(profile).port;
  return port.source === "config" ? config.defaultPort() : candidateProfilePort(port.name, config);
}

/** READ-ONLY (`--check`, health): the port `profile`'s files are judged against, null when none is
 *  expected. A recorded port answers first (a reservation outlives its slot and a narrowed range, and
 *  never scans); without one, only a slot recording proxy earns a candidate: a Direct slot reserves
 *  none, and a range holding the default daemon's port alone has none to scan. The default's port
 *  is configured, never scanned, so it is never null. `snapshot`: the caller's own run-state read. */
export function expectedProxyPort(profile: null, snapshot?: { port?: number }): number;
export function expectedProxyPort(profile: Profile, snapshot?: { port?: number }): number | null;
export function expectedProxyPort(
  profile: Profile,
  snapshot: { port?: number } = CopilotEnvRunState.forProfile(profile).read(),
): number | null {
  if (snapshot.port !== undefined) return snapshot.port;
  const slot = profile === null ? null : new CopilotEnvState().readProfileSlot(profile);
  if (slot !== null && slot.mode !== "proxy") return null;
  return copilotApiFallbackPort(profile);
}

/** Every profile the store or the disk knows (allProfileNames): a slot whose daemon home does not
 *  exist yet still holds its reservation once planned, so a dry run allocating two profiles in a
 *  row gives them distinct ports, as the real run does. */
function recordedPorts(excluding: Profile, defaultPort: number): Set<number> {
  const ports = new Set<number>([defaultPort]);
  const recordedDefault = new CopilotEnvRunState().read().port;
  if (recordedDefault !== undefined) ports.add(recordedDefault);
  for (const name of allProfileNames()) {
    if (name === excluding) continue;
    const port = CopilotEnvRunState.forProfile(name).read().port;
    if (port !== undefined) ports.add(port);
  }
  return ports;
}

/** The scan starts just past the default daemon's port so profile reservations cluster beside it,
 *  then wraps to the bottom of the range. */
function candidateProfilePort(
  excluding: Profile = null,
  config: CopilotEnvConfig = new CopilotEnvConfig(),
): number {
  const { min, max } = proxyPortRange(config);
  const defaultPort = config.defaultPort();
  const used = recordedPorts(excluding, defaultPort);
  const from = Math.min(Math.max(defaultPort + 1, min), max);
  for (let port = from; port <= max; port++) {
    if (!used.has(port)) return port;
  }
  for (let port = min; port < from; port++) {
    if (!used.has(port)) return port;
  }
  throw new Error(
    `no free port left in range ${min}-${max} to reserve for a profile; ` +
      `widen it with \`${configSetCommand("daemon.max-port", "<n>")}\`.`,
  );
}

/**
 * The scan-then-write holds the shared BOUNDED_LOCK_POLICY lock; a holder still there after the wait is
 * a LockBusyError, so two profiles wired at once never allocate unlocked.
 * An EXISTING reservation is honored even if min/max has since narrowed: the range governs NEW allocations only.
 *
 *   reservation busy at bind time  -> `start` re-records the LIVE-BOUND port outside this lock
 *   a reserver that raced it       -> finds ITS port busy at its own start and moves too; collisions self-heal there
 */
export function reserveProfilePort(profile: ProfileName): number {
  const state = CopilotEnvRunState.forProfile(profile);
  const recorded = state.read().port;
  if (recorded !== undefined) return recorded;
  const lockPath = new CopilotApiPaths().profilePortsLock;
  return withRequiredFileLockSync(lockPath, BOUNDED_LOCK_POLICY, () => {
    // A concurrent reserver may have recorded one during the wait.
    const raced = state.read().port;
    if (raced !== undefined) return raced;
    const port = candidateProfilePort();
    state.set({ port });
    return port;
  });
}

/**
 * The WRITE-path port for `profile`'s agent wiring (src/harness/claude/config.ts, src/harness/codex/config.ts):
 * PERSISTED, so the baked base URLs and the daemon agree across restarts. A wiring inspection reads
 * through expectedProxyPort, which peeks without recording.
 */
export function wiringPortFor(profile: Profile): string {
  const port = daemonPolicy(profile).port;
  return port.source === "config" ? copilotApiResolvePort() : String(reserveProfilePort(port.name));
}

/** 127.0.0.1, never `localhost`: the daemon binds IPv4 only, and on Windows `localhost` resolves to
 *  ::1 first with no IPv4 fallback in fetch or the agent CLIs, so a `localhost` URL would
 *  ECONNREFUSED while the proxy is up. */
export function proxyLoopbackOrigin(port: number | string): string {
  return `http://127.0.0.1:${port}`;
}

export function openaiBaseUrl(port: string): string {
  return `${proxyLoopbackOrigin(port)}/v1`;
}

/** Any loopback hostname (isLoopbackHostname, THE one rule) is accepted on read: a hand-edit that
 *  still means the local proxy. Each read site layers its own port/path expectation on top
 *  (matchesProxyOrigin, or a bare null-test in `agent profile env`). */
export function parseLoopbackProxyUrl(url: string): { port: string; path: string } | null {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:") return null;
    if (!isLoopbackHostname(u.hostname)) return null;
    return { port: u.port, path: u.pathname.replace(/\/$/, "") };
  } catch {
    return null;
  }
}

/** "" is the bare origin Claude bakes; "/v1" is Codex's OpenAI-wire base. */
type ProxyPathContract = "" | "/v1";

/** A null `expectedPort` (no port expected: a Direct slot without a reservation) matches nothing. */
export function matchesProxyOrigin(
  url: string,
  expectedPort: number | null,
  expectedPath: ProxyPathContract,
): boolean {
  const parsed = parseLoopbackProxyUrl(url);
  if (parsed === null || expectedPort === null) return false;
  return parsed.port === String(expectedPort) && parsed.path === expectedPath;
}
