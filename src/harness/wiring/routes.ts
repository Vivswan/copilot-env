// The single place every agent's effective default route is read together; every "are the agents
// direct?" consumer goes through here so the answer cannot drift. The two predicates at the
// bottom answer two DIFFERENT questions: pick by question, not by name.

import { copilotApiResolvePort } from "../../proxy/port.ts";
import { profileHomeNames } from "../../store/paths.ts";
import type { DefaultRoute, Harness, HarnessId } from "../harness.ts";
import { enabledHarnesses } from "../registry.ts";

/** A caller's already-resolved agent homes, by harness id (tests, health's seams). */
export type HarnessHomes = Partial<Record<HarnessId, string>>;

/** Overrides for tests and callers that already resolved the homes/port; the defaults are the
 *  effective ones (each harness's own home, copilotApiResolvePort). */
export interface AgentWiringOptions {
  homes?: HarnessHomes;
  expectedPort?: number;

  /** The harnesses whose routes are read; absent, the managed ones (`<id>.enabled`). */
  harnesses?: readonly Harness[];
}

/** Every managed DEFAULT selection's route, read from the effective homes (Harness.defaultRoute):
 *  an agent that is off routes nothing, so its file is not read. */
function readDefaultRoutes(
  opts: AgentWiringOptions = {},
): Partial<Record<HarnessId, DefaultRoute>> {
  const expectedPort = opts.expectedPort ?? Number(copilotApiResolvePort());
  const routes: Partial<Record<HarnessId, DefaultRoute>> = {};
  for (const harness of opts.harnesses ?? enabledHarnesses()) {
    routes[harness.id] = harness.defaultRoute({ home: opts.homes?.[harness.id], expectedPort });
  }
  return routes;
}

/**
 * Health's question: when false, a down daemon on that port is not a failure. False only when
 * every agent's default route is Direct: Claude's MODE keys off apiKeyHelper alone, so a direct
 * helper with a proxy ANTHROPIC_BASE_URL reads "direct" while its traffic goes to the daemon, and
 * its route says so. A base URL routed elsewhere does not count, and named profiles are ignored
 * (a proxy profile runs its own daemon in its own home). For "unused by everything" see
 * proxyUnusedEverywhere.
 */
export function defaultSetupNeedsProxy(opts: AgentWiringOptions = {}): boolean {
  return !Object.values(readDefaultRoutes(opts)).every((route) => route.kind === "direct");
}

/**
 * The float's question: unused by the default selection AND every named profile, so floating
 * against npm would be wasted work. Stricter than the inverse of defaultSetupNeedsProxy: any
 * profile home counts as proxy use (only proxy wiring or `agent profile <name> start` creates one),
 * and every route must be EXACTLY the managed Direct one. Any read failure counts as "maybe used",
 * so uncertain wiring floats normally.
 */
export function proxyUnusedEverywhere(opts: AgentWiringOptions = {}): boolean {
  try {
    if (profileHomeNames().length > 0) return false;
    return Object.values(readDefaultRoutes(opts)).every(
      (route) => route.kind === "direct" && route.exact,
    );
  } catch {
    return false;
  }
}
