// The health side of the harness registry: what `agent health` asks of each agent, keyed by
// harness id so a harness without a health module is a compile error here. The gatherers and
// evaluators themselves live in <id>.ts; probe.ts and checks.ts iterate this record and name
// no agent.
import type { Harness, HarnessId } from "../../harness/harness.ts";
import type { Profile } from "../../store/profile.ts";
import type { HealthFacts, LiveProbeFacts } from "../facts.ts";
import type { ProbeRun } from "../probe.ts";
import type { ProbeDeps } from "../probe_deps.ts";
import type { CheckResult, HealthScope } from "../types.ts";

export interface AgentHealth {
  /** Its wiring facts into `facts` under its scopes, no request, no write; `scope` keeps an account-wide extra to setup. */
  gather(run: ProbeRun, scope: HealthScope, facts: HealthFacts): Promise<void>;

  /** The agent's rows out of the facts gathered, in report order; absent facts earn no row. */
  checks(facts: HealthFacts, profile: Profile): CheckResult[];

  /** `--live`'s facts once the seam answered: the agent may name a failure signature of its own wiring; absent, they stand. */
  judgeLive?(facts: LiveProbeFacts, profile: Profile): LiveProbeFacts;
}

/** The managed agents' homes by harness id, as the wiring predicates take them (HarnessHomes);
 *  an agent that is off has its resolver left unrun. */
export function harnessHomes(
  deps: ProbeDeps,
  managed: readonly Harness[],
): Partial<Record<HarnessId, string>> {
  const homes: Partial<Record<HarnessId, string>> = {};
  for (const { id } of managed) homes[id] = deps.agents[id].home();
  return homes;
}

import { type AntigravityFacts, antigravityHealth } from "./antigravity.ts";
import { type ClaudeFacts, claudeHealth } from "./claude.ts";
import { type CodexFacts, codexHealth } from "./codex.ts";
import { type GrokFacts, grokHealth } from "./grok.ts";
import { type OpencodeFacts, opencodeHealth } from "./opencode.ts";

/** Each agent's wiring facts under its id: HealthFacts derives its per-agent groups from this
 *  record, so a harness without a facts type is a compile error here, never a field in facts.ts. */
export interface AgentFactsById {
  claude: ClaudeFacts;
  codex: CodexFacts;
  antigravity: AntigravityFacts;
  grok: GrokFacts;
  opencode: OpencodeFacts;
}

/** Narration order is the registry's (HARNESS_IDS); the record only has to be complete. */
export const AGENT_HEALTH: Record<HarnessId, AgentHealth> = {
  claude: claudeHealth,
  codex: codexHealth,
  antigravity: antigravityHealth,
  grok: grokHealth,
  opencode: opencodeHealth,
};
