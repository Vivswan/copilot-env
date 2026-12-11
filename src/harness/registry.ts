// THE list of harnesses. A harness is added here and in HARNESS_IDS (harness.ts), nowhere else:
// the record is keyed by HarnessId, so a missing or extra entry is a compile error.

import { byCodeUnit } from "../lib/text/order.ts";
import type { ProfileName } from "../store/profile.ts";
import type { AgentAdapter } from "./adapter.ts";
import { antigravityHarness } from "./antigravity/harness.ts";
import { claudeHarness } from "./claude/harness.ts";
import type { CliCommand } from "./cli/clis.ts";
import { codexHarness } from "./codex/harness.ts";
import { grokHarness } from "./grok/harness.ts";
import { HARNESS_IDS, type Harness, type HarnessId, type LaunchPlan } from "./harness.ts";
import { opencodeHarness } from "./opencode/harness.ts";

const HARNESSES: Record<HarnessId, () => Harness> = {
  claude: claudeHarness,
  codex: codexHarness,
  antigravity: antigravityHarness,
  grok: grokHarness,
  opencode: opencodeHarness,
};

/** Every harness, in HARNESS_IDS order. Built per call: a harness holds closures, never state. */
export function harnesses(): Harness[] {
  return HARNESS_IDS.map((id) => HARNESSES[id]());
}

/** Every harness's label, comma-joined, for help text that names the agents. */
export function harnessLabels(): string {
  return harnesses()
    .map((harness) => harness.label)
    .join(", ");
}

export function harnessFor(id: HarnessId): Harness {
  return HARNESSES[id]();
}

/** The harness whose CLI command is `cli`, or null (the Copilot CLI launches but is no harness). */
export function harnessByCli(cli: string): Harness | null {
  return harnesses().find((harness) => harness.cli === cli) ?? null;
}

/** THE cross-agent adapter list; the all-agent flows iterate it rather than naming agents. */
export function managedAgents(): AgentAdapter[] {
  return harnesses().map((harness) => harness.adapter);
}

/** The harnesses the `--<id>` flags named, in registry order; none named is every harness. */
export function harnessesNamed(agents: readonly HarnessId[]): Harness[] {
  return harnesses().filter((harness) => agents.length === 0 || agents.includes(harness.id));
}

// The Copilot CLI launches but is no harness (no wiring, no profile): its letters and its launch
// plan sit beside the registry. The plan carries no profile: profiles wire the harnesses.

/** The Copilot CLI's launch row: its letters and its plan. */
export const COPILOT_LAUNCHER = {
  cli: "copilot",
  letters: { plain: "co", relaxed: "cox" },
  plan: (relaxed: boolean, args: readonly string[]): LaunchPlan => ({
    command: "copilot",
    args: [
      "--autopilot",
      "--enable-reasoning-summaries",
      "--experimental",
      ...(relaxed ? ["--allow-all"] : []),
      ...args,
    ],
    env: {},
    scrub: [],
  }),
} as const satisfies {
  cli: CliCommand;
  letters: { plain: string; relaxed: string };
  plan: (relaxed: boolean, args: readonly string[]) => LaunchPlan;
};

/** One shell launcher: its function name, the CLI it starts, and whether it adds the relaxed flag. */
export interface Launcher {
  name: string;
  cli: CliCommand;
  relaxed: boolean;
}

/** Every launcher, the plain ones first and the relaxed ones after, each run alphabetical, so the
 *  order never depends on the registry's. */
export function launchers(): Launcher[] {
  const rows = [
    ...harnesses().map((harness) => ({ cli: harness.cli, ...harness.launch.letters })),
    { cli: COPILOT_LAUNCHER.cli, ...COPILOT_LAUNCHER.letters },
  ];
  const byName = (a: Launcher, b: Launcher): number => byCodeUnit(a.name, b.name);
  const plain = rows.map(({ cli, plain }) => ({ name: plain, cli, relaxed: false })).sort(byName);
  const relaxed = rows
    .map(({ cli, relaxed }) => ({ name: relaxed, cli, relaxed: true }))
    .sort(byName);
  return [...plain, ...relaxed];
}

/** The plain launcher names as prose lists them: "cl / co / cx". */
export function launcherNames(separator = " / "): string {
  return launchers()
    .filter((launcher) => !launcher.relaxed)
    .map((launcher) => launcher.name)
    .join(separator);
}

/** The relaxed launcher names the same way: "agx / clx / cox / cxx". */
export function relaxedLauncherNames(separator = " / "): string {
  return launchers()
    .filter((launcher) => launcher.relaxed)
    .map((launcher) => launcher.name)
    .join(separator);
}

/** The plain launcher of each harness addressed at a named profile (`cl --profile work`), with
 *  the harness's label, in launcher order; the Copilot CLI's selects no profile and is left out. */
export function profileLaunchers(name: ProfileName): { command: string; label: string }[] {
  const byCli = new Map(harnesses().map((harness) => [harness.cli, harness.label]));
  return launchers().flatMap((launcher) => {
    const label = byCli.get(launcher.cli);
    if (launcher.relaxed || label === undefined) return [];
    return [{ command: `${launcher.name} --profile ${name}`, label }];
  });
}
