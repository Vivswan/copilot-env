// THE list of harnesses. A harness is added here and in HARNESS_IDS (harness.ts), nowhere else:
// the record is keyed by HarnessId, so a missing or extra entry is a compile error.

import { ScannableError } from "../lib/terminal/message.ts";
import { byCodeUnit } from "../lib/text/order.ts";
import type { HarnessEnabledKey } from "../store/config_registry.ts";
import { CopilotEnvConfig, configSetCommand } from "../store/env_config.ts";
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

/** EVERY harness's adapter, on or off: what uninstall, a profile's removal, and the settings
 *  bundle take, so a harness switched off is still cleaned up and carried. The wiring passes
 *  take enabledAgents. */
export function allAgents(): AgentAdapter[] {
  return harnesses().map((harness) => harness.adapter);
}

/** Whether `<id>.enabled` keeps the harness in this machine's managed set. The key's template
 *  type is the pin: a harness without its registry key does not compile. */
export function harnessEnabled(id: HarnessId): boolean {
  return new CopilotEnvConfig().harnessEnabled(`${id}.enabled`);
}

/** The harnesses this machine manages, in HARNESS_IDS order: what the wiring passes, the
 *  launchers, health, and the identity view take. Uninstall and a profile's removal take every
 *  harness (harnesses, allAgents), so a harness switched off is still cleaned up. */
export function enabledHarnesses(): Harness[] {
  const config = new CopilotEnvConfig();
  return harnessesEnabledBy((keys) => config.harnessesEnabled(keys));
}

/** The harnesses whose `<id>.enabled` key `pick` returns, in HARNESS_IDS order: the one
 *  projection of the keys over the registry, under whichever read the caller chooses (strict here,
 *  degraded in health). */
export function harnessesEnabledBy(
  pick: (keys: readonly HarnessEnabledKey[]) => readonly HarnessEnabledKey[],
): Harness[] {
  const all = harnesses();
  const on = new Set<string>(pick(all.map((harness) => `${harness.id}.enabled` as const)));
  return all.filter((harness) => on.has(`${harness.id}.enabled`));
}

/** The managed harnesses' adapters: the pool every all-agent landing takes. */
export function enabledAgents(): AgentAdapter[] {
  return enabledHarnesses().map((harness) => harness.adapter);
}

/** The refusal every site that names one harness (a `--<id>` flag, a launch, a health scope)
 *  gives for one that is off: nothing is rendered, read, started, or pinned for it until it is on. */
export function harnessOffError(id: HarnessId): ScannableError {
  const label = harnessFor(id).label;
  return new ScannableError({
    headline: `${label} is off.`,
    lead: "Fix:",
    actions: [[configSetCommand(`${id}.enabled`, "true"), `manage ${label} again`]],
  });
}

/** The refusal of a wiring pass with no agent on: a landing over no agent would record a mode
 *  nothing renders and report a setup of nothing, so `init`, `add`, `sync`, and the credential
 *  landing refuse before any step runs. */
export function noAgentOnError(): ScannableError {
  return new ScannableError({
    headline: "no agent is on.",
    evidence: ["every `<agent>.enabled` key is false, so there is nothing to wire"],
    lead: "Fix:",
    actions: harnesses().map((harness) => [
      configSetCommand(`${harness.id}.enabled`, "true"),
      `manage ${harness.label}`,
    ]),
  });
}

// The Copilot CLI launches but is no harness (no wiring, no profile): its letters and its launch
// plan sit beside the registry. The plan carries no profile: profiles wire the harnesses.
// `--disable-client-telemetry` is per run: the CLI keeps no local setting for it.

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
      "--disable-client-telemetry",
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

/** Every launcher letter (every harness's and the Copilot CLI's), the plain ones first and the
 *  relaxed ones after, each run alphabetical, so the order never depends on the registry's. Read at
 *  command registration for help text, so it reads no store; `agent profile env` defines the
 *  managed harnesses' alone (launcherFunctionLines). */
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

/** The launchers of `harnesses` and the Copilot CLI, in launchers() order. */
export function launchersFor(harnesses: readonly Harness[]): Launcher[] {
  const clis = new Set<CliCommand>([COPILOT_LAUNCHER.cli, ...harnesses.map((h) => h.cli)]);
  return launchers().filter((launcher) => clis.has(launcher.cli));
}

/** The launchers `agent profile env` defines and every runtime hint names: the managed
 *  harnesses' and the Copilot CLI's. */
export function managedLaunchers(): Launcher[] {
  return launchersFor(enabledHarnesses());
}

function launcherNamesOf(rows: readonly Launcher[], relaxed: boolean, separator: string): string {
  return rows
    .filter((launcher) => launcher.relaxed === relaxed)
    .map((launcher) => launcher.name)
    .join(separator);
}

/** Every plain launcher name, alphabetical, for help text: "ag / cl / co / cx / gk / oc". */
export function launcherNames(separator = " / "): string {
  return launcherNamesOf(launchers(), false, separator);
}

/** Every relaxed launcher name the same way: "agx / clx / cox / cxx / gkx / ocx". */
export function relaxedLauncherNames(separator = " / "): string {
  return launcherNamesOf(launchers(), true, separator);
}

/** The plain launcher names of `harnesses` and the Copilot CLI, for a caller that already holds
 *  its managed set (health's run). */
export function launcherNamesFor(harnesses: readonly Harness[], separator = " / "): string {
  return launcherNamesOf(launchersFor(harnesses), false, separator);
}

/** The managed plain launcher names, for a hint at run time. */
export function managedLauncherNames(separator = " / "): string {
  return launcherNamesOf(managedLaunchers(), false, separator);
}

/** The managed relaxed launcher names the same way. */
export function managedRelaxedLauncherNames(separator = " / "): string {
  return launcherNamesOf(managedLaunchers(), true, separator);
}

/** The plain launcher of each harness addressed at a named profile (`cl --profile work`), with
 *  the harness's label, in launcher order; the Copilot CLI's selects no profile and is left out. */
export function profileLaunchers(name: ProfileName): { command: string; label: string }[] {
  const byCli = new Map(enabledHarnesses().map((harness) => [harness.cli, harness.label]));
  return launchers().flatMap((launcher) => {
    const label = byCli.get(launcher.cli);
    if (launcher.relaxed || label === undefined) return [];
    return [{ command: `${launcher.name} --profile ${name}`, label }];
  });
}
