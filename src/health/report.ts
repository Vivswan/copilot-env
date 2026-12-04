// Human-readable renderer for `agent health`. Side-effect-free except stdout (the orchestrator
// owns process.exitCode), like the builder/printer split in src/usage/cost.ts. The `--json` path
// bypasses this entirely.
import type { ProfileMode } from "../copilot_api/env_state.ts";
import { colorEnabled, paintFor, statusPaint, type Tone } from "../utils/ansi.ts";
import { printWrapped } from "../utils/message.ts";
import { worstStatus } from "./aggregate.ts";
import type { CheckGroup, CheckResult, CheckStatus, HealthScope } from "./types.ts";

const GROUP_ORDER: CheckGroup[] = [
  "setup",
  "auth",
  "bootstrap",
  "codex",
  "claude",
  "antigravity",
  "proxy",
  "runtime",
];
const GROUP_LABEL: Record<CheckGroup, string> = {
  setup: "Setup",
  auth: "Authentication",
  bootstrap: "Bootstrap",
  codex: "Codex",
  claude: "Claude",
  antigravity: "Antigravity",
  proxy: "Proxy",
  runtime: "Runtime",
};

type Paint = Record<Tone, (text: string) => string>;

function glyph(status: CheckStatus, paint: Paint): string {
  if (status === "ok") return paint.green("✔");
  if (status === "warn") return paint.yellow("!");
  return paint.red("✘");
}

/** First-appearance (evaluation) order: the default (null) target evaluates first, so it leads. */
function sectionProfiles(results: CheckResult[]): CheckResult["profile"][] {
  const seen: CheckResult["profile"][] = [];
  for (const r of results) {
    if (!seen.includes(r.profile)) seen.push(r.profile);
  }
  return seen;
}

/** A profile's Runtime section header says which kind of daemon it describes. */
function sectionHeading(
  group: CheckGroup,
  profile: CheckResult["profile"],
  profileModes: ReadonlyMap<string, ProfileMode | null>,
): string {
  if (profile === null) return GROUP_LABEL[group];
  if (group === "runtime") {
    const mode = profileModes.get(profile) ?? null;
    return `${GROUP_LABEL[group]} - profile '${profile}' (${mode ?? "no mode"})`;
  }
  return `${GROUP_LABEL[group]} - profile '${profile}'`;
}

function printResult(r: CheckResult, paint: Paint): void {
  const lines = r.detail.split("\n");
  if (lines.length <= 1) {
    printWrapped(`  ${glyph(r.status, paint)} ${r.label}: ${lines[0] ?? ""}`);
  } else {
    printWrapped(`  ${glyph(r.status, paint)} ${r.label}`);
    for (const line of lines) printWrapped(`      ${paint.dim("•")} ${line}`);
  }
  // CheckOutcome (src/health/types.ts): every warn/fail carries a fix, ok never does.
  if (r.status !== "ok") printWrapped(`      ${paint.dim(`→ fix: ${r.fix}`)}`);
}

function printSummary(results: CheckResult[], paint: Paint, color: boolean): void {
  const counts = { ok: 0, warn: 0, fail: 0 };
  for (const r of results) counts[r.status]++;
  const summary = (["ok", "warn", "fail"] as const)
    .map((status) => `${counts[status]} ${statusPaint(status, color)}`)
    .join(", ");
  const overall = worstStatus(results);
  printWrapped(`\n${glyph(overall, paint)} ${paint.bold(summary)}`);
}

/** `profileModes` carries each named runtime target's recorded mode (from its store slot, null =
 *  none recorded) so a profile's Runtime section header can say which kind of daemon it
 *  describes. */
export function renderReport(
  scope: HealthScope,
  results: CheckResult[],
  profileModes: ReadonlyMap<string, ProfileMode | null> = new Map(),
  color = colorEnabled(),
): void {
  const paint = paintFor(color);
  printWrapped(paint.bold(`copilot-env health - scope: ${scope}`));
  for (const group of GROUP_ORDER) {
    const inGroup = results.filter((r) => r.group === group);
    for (const profile of sectionProfiles(inGroup)) {
      const section = inGroup.filter((r) => r.profile === profile);
      printWrapped(`\n${paint.bold(sectionHeading(group, profile, profileModes))}`);
      for (const r of section) printResult(r, paint);
    }
  }
  printSummary(results, paint, color);
}
