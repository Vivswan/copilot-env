// The health side of the harness registry: what `agent health` asks of each agent, keyed by
// harness id so a harness without a health module is a compile error here. The gatherers and
// evaluators themselves live in agent_<id>.ts; probe.ts and checks.ts iterate this record and name
// no agent.
import { HARNESS_IDS, type HarnessId } from "../agents/harness.ts";
import type { Profile } from "../copilot_api/profile.ts";
import type { HealthFacts, LiveProbeFacts } from "./facts.ts";
import type { ProbeRun } from "./probe.ts";
import type { ProbeDeps } from "./probe_deps.ts";
import type { CheckResult, HealthScope } from "./types.ts";

export interface AgentHealth {
  /** Its wiring facts into `facts`, under the agent's scopes (agentScopes); no request, no write.
   *  `scope` lets an account-wide extra (Codex's host farm) keep to the setup scopes. */
  gather(run: ProbeRun, scope: HealthScope, facts: HealthFacts): Promise<void>;

  /** The agent's rows out of the facts gathered, in report order; absent facts earn no row. */
  checks(facts: HealthFacts, profile: Profile): CheckResult[];

  /** `--live`: the agent's one-shot start through its configured home (the ProbeDeps seam). */
  live(deps: ProbeDeps, profile: Profile): Promise<LiveProbeFacts>;

  /** The agent's configured home out of the seams, for the wiring predicates' overrides. */
  home(deps: ProbeDeps): string;
}

/** Every agent's home by harness id, as the wiring predicates take them (HarnessHomes). */
export function harnessHomes(deps: ProbeDeps): Partial<Record<HarnessId, string>> {
  const homes: Partial<Record<HarnessId, string>> = {};
  for (const id of HARNESS_IDS) homes[id] = AGENT_HEALTH[id].home(deps);
  return homes;
}

import { claudeHealth } from "./agent_claude.ts";
import { codexHealth } from "./agent_codex.ts";

/** Narration order is the registry's (HARNESS_IDS); the record only has to be complete. */
export const AGENT_HEALTH: Record<HarnessId, AgentHealth> = {
  claude: claudeHealth,
  codex: codexHealth,
};
