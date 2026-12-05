import type { ProfileMode } from "../store/env_state.ts";
import type { Profile } from "../store/profile.ts";
import type { HealthFacts } from "./facts.ts";
import {
  type CheckResult,
  type CheckStatus,
  HEALTH_SCOPES,
  type HealthJson,
  type HealthScope,
} from "./types.ts";

export function isHealthScope(s: string): s is HealthScope {
  return (HEALTH_SCOPES as readonly string[]).includes(s);
}

export function filterByScope(results: CheckResult[], scope: HealthScope): CheckResult[] {
  return results.filter((r) => r.scopes.includes(scope));
}

const RANK: Record<CheckStatus, number> = { ok: 0, warn: 1, fail: 2 };

export function worstStatus(results: CheckResult[]): CheckStatus {
  let worst: CheckStatus = "ok";
  for (const r of results) {
    if (RANK[r.status] > RANK[worst]) worst = r.status;
  }
  return worst;
}

export function exitCodeFor(results: CheckResult[]): 0 | 1 {
  return results.some((r) => r.status === "fail") ? 1 : 0;
}

/** `results` arrive scope-filtered; `scopes` is a filter input, not report data. `profile` is the
 *  target the run was narrowed to (null = the default/whole environment; per-check `profile` still
 *  names each check's own target). */
export function buildHealthJson(
  scope: HealthScope,
  results: CheckResult[],
  profile: Profile = null,
): HealthJson {
  const status = worstStatus(results);
  const exitCode = exitCodeFor(results);
  return {
    scope,
    profile,
    ok: exitCode === 0,
    status,
    exitCode,
    checks: results.map(({ scopes: _scopes, ...row }) => row),
  };
}

/** Each probed profile's recorded mode, read off the runtime targets, for the report's rows. */
export function profileModes(
  facts: HealthFacts,
  modes = new Map<string, ProfileMode | null>(),
): Map<string, ProfileMode | null> {
  for (const target of facts.runtimes ?? []) {
    if (target.profile !== null) modes.set(target.profile, target.slot.mode);
  }
  return modes;
}

/** The named profiles' rows folded into the whole environment's, in the report's own order:
 *  runtime rows together, each profile's other rows (its credential, its wiring) after. */
export function foldProfileRows(results: CheckResult[], named: readonly CheckResult[][]): void {
  const runtimeRows: CheckResult[] = [];
  const otherRows: CheckResult[] = [];
  for (const rows of named) {
    for (const result of rows) {
      (result.group === "runtime" ? runtimeRows : otherRows).push(result);
    }
  }
  results.splice(results.findLastIndex((r) => r.group === "runtime") + 1, 0, ...runtimeRows);
  results.push(...otherRows);
}
