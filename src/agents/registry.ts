// THE list of harnesses. A harness is added here and in HARNESS_IDS (harness.ts), nowhere else:
// the record is keyed by HarnessId, so a missing or extra entry is a compile error.
import { claudeHarness } from "../claude/harness.ts";
import { codexHarness } from "../codex/harness.ts";
import { byCodeUnit } from "../utils/order.ts";
import type { CliCommand } from "./cli_install.ts";
import type { AgentAdapter } from "./configure.ts";
import { HARNESS_IDS, type Harness, type HarnessId } from "./harness.ts";

const HARNESSES: Record<HarnessId, () => Harness> = {
  claude: claudeHarness,
  codex: codexHarness,
};

/** Every harness, in HARNESS_IDS order. Built per call: a harness holds closures, never state. */
export function harnesses(): Harness[] {
  return HARNESS_IDS.map((id) => HARNESSES[id]());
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

/** The Copilot CLI launches but is no harness (no wiring, no profile), so its launcher letters sit
 *  beside the registry rather than in it. */
export const COPILOT_LAUNCHER = {
  cli: "copilot",
  letters: { plain: "co", relaxed: "cox" },
} as const satisfies { cli: CliCommand; letters: { plain: string; relaxed: string } };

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
