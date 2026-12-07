// The per-daemon runtime checks take the target AND its probe; these run one on a target whose
// daemon was interrogated, so a fixture that skipped the probe fails loudly instead of rendering.

import { HARNESS_IDS, type HarnessId } from "../../src/harness/harness.ts";
import {
  checkRuntimeIdentity,
  checkRuntimeOrphan,
  checkRuntimePid,
  checkRuntimePort,
} from "../../src/health/checks.ts";
import type { DaemonProbed, RuntimeTarget } from "../../src/health/facts.ts";
import {
  type AgentProbeDeps,
  defaultProbeDeps,
  type ProbeDeps,
} from "../../src/health/probe_deps.ts";
import type { CheckResult } from "../../src/health/types.ts";

export function probeOf(t: RuntimeTarget | undefined): DaemonProbed {
  if (t?.probe.kind !== "probed") throw new Error("expected a probed runtime target");
  return t.probe;
}

export const runPort = (t: RuntimeTarget): CheckResult => checkRuntimePort(t, probeOf(t));
export const runPid = (t: RuntimeTarget): CheckResult => checkRuntimePid(t, probeOf(t));
export const runIdentity = (t: RuntimeTarget): CheckResult => checkRuntimeIdentity(t, probeOf(t));
export const runOrphan = (t: RuntimeTarget): CheckResult => checkRuntimeOrphan(t, probeOf(t));

/** The per-harness seams a test overrides: each home given replaces the registry's, each live
 *  fake its spawn; a harness not named keeps the real seams (defaultProbeDeps). */
export function agentDeps(
  homes: Partial<Record<HarnessId, string>>,
  live: Partial<Record<HarnessId, AgentProbeDeps["live"]>> = {},
): Pick<ProbeDeps, "agents"> {
  const real = defaultProbeDeps().agents;
  const agents = {} as ProbeDeps["agents"];
  for (const id of HARNESS_IDS) {
    const home = homes[id];
    agents[id] = {
      home: home === undefined ? real[id].home : () => home,
      live: live[id] ?? real[id].live,
    };
  }
  return { agents };
}
