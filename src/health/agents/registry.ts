// The health side of the harness registry: what `agent health` asks of each agent, keyed by
// harness id so a harness without a health module is a compile error here. The gatherers and
// evaluators themselves live in <id>.ts; probe.ts and checks.ts iterate this record and name
// no agent.
import { HARNESS_IDS, type HarnessId } from "../../harness/harness.ts";
import type { Profile } from "../../store/profile.ts";
import type { HealthFacts, LiveProbeFacts } from "../facts.ts";
import type { ProbeRun } from "../probe.ts";
import type { ProbeDeps } from "../probe_deps.ts";
import type { CheckResult, HealthScope } from "../types.ts";

export interface AgentHealth {
  /** Its wiring facts into `facts`, under the agent's scopes (agentScopes); no request, no write.
   *  `scope` lets an account-wide extra (Codex's host farm) keep to the setup scopes. */
  gather(run: ProbeRun, scope: HealthScope, facts: HealthFacts): Promise<void>;

  /** The agent's rows out of the facts gathered, in report order; absent facts earn no row. */
  checks(facts: HealthFacts, profile: Profile): CheckResult[];

  /** `--live`'s facts once the seam answered (ProbeDeps.agents): the agent may name a failure
   *  signature of its own wiring; absent, the facts stand. */
  judgeLive?(facts: LiveProbeFacts, profile: Profile): LiveProbeFacts;
}

/** Every agent's home by harness id, as the wiring predicates take them (HarnessHomes). */
export function harnessHomes(deps: ProbeDeps): Partial<Record<HarnessId, string>> {
  const homes: Partial<Record<HarnessId, string>> = {};
  for (const id of HARNESS_IDS) homes[id] = deps.agents[id].home();
  return homes;
}

import { type AntigravityFacts, antigravityHealth } from "./antigravity.ts";
import { type ClaudeFacts, claudeHealth } from "./claude.ts";
import { type CodexFacts, codexHealth } from "./codex.ts";

/** Each agent's wiring facts under its id: HealthFacts derives its per-agent groups from this
 *  record, so a harness without a facts type is a compile error here, never a field in facts.ts. */
export interface AgentFactsById {
  codex: CodexFacts;
  claude: ClaudeFacts;
  antigravity: AntigravityFacts;
}

/** Narration order is the registry's (HARNESS_IDS); the record only has to be complete. */
export const AGENT_HEALTH: Record<HarnessId, AgentHealth> = {
  claude: claudeHealth,
  codex: codexHealth,
  antigravity: antigravityHealth,
};
