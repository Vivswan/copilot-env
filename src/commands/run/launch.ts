// The one implementation behind the launcher one-liners `agent profile env` emits on both
// platforms. The child env is composed here rather than inherited: the wiring step may have just
// moved a port or built the farm, and nothing refreshes the shell's env between wiring and exec
// inside one process.
//
// A child with inherited stdio rather than an execve-style replacement, which Windows has no form
// of: the agent's exit code (or 128+signal) passes through, and the parent's own exit still runs
// (the write-report flush, the scratch cleanup). The parent waits in the event loop, so a relay the
// plan asks for (agy's on Direct) can serve the child for exactly as long as it runs.
import { constants } from "node:os";
import { withLaunchRelay } from "../../copilot/direct_chat_relay.ts";
import { type CliCommand, resolveAgentCli } from "../../harness/cli/clis.ts";
import { refreshCodexCatalogAndSync } from "../../harness/codex/catalog/reference.ts";
import type { Harness, HarnessId, LaunchInput, LaunchPlan } from "../../harness/harness.ts";
import { runAgentConfig } from "../../harness/landing.ts";
import {
  COPILOT_LAUNCHER,
  harnessByCli,
  harnessEnabled,
  harnesses,
  harnessFor,
  harnessOffError,
  launcherNames,
  relaxedLauncherNames,
} from "../../harness/registry.ts";
import { wireManagedAgents } from "../../harness/wiring/named.ts";
import { deferWriteReports, flushWriteReports } from "../../lib/fs/report_write.ts";
import { displayUrl } from "../../lib/net/display_url.ts";
import { childEnv } from "../../lib/os/command.ts";
import { caught, printWrappedToStderr } from "../../lib/terminal/message.ts";
import { CopilotEnvState, type ProfileMode, partialSlotGap } from "../../store/env_state.ts";
import {
  type Profile,
  type ProfileName,
  parseProfileFlag,
  parseProfileName,
} from "../../store/profile.ts";
import { runDryRun } from "../dry_run.ts";
import { DRY_RUN_HELP, HELP_GROUPS, type Opts } from "../registration.ts";
import type { ProfileVerbContext } from "../wire/profile.ts";
import { proxyTokenDeps, resolveProxyToken } from "./proxy_token.ts";

export interface LaunchFlags {
  cli: string;
  args: string[];
  profile?: string;
  relaxed?: boolean;
}

/** Copilot's arm carries no profile: profiles wire the harnesses, so a copilot profile launch is
 *  unrepresentable rather than silently ignored. */
export type LaunchAction =
  | { kind: HarnessId; profile: Profile; relaxed: boolean; args: string[] }
  | { kind: typeof COPILOT_LAUNCHER.cli; relaxed: boolean; args: string[] };

type HarnessLaunchAction = Extract<LaunchAction, { profile: Profile }>;

/** The CLI names a launch takes, in the spelling the error lists them. */
function launchCliNames(): string[] {
  return [...harnesses().map((harness) => harness.cli), COPILOT_LAUNCHER.cli];
}

export function parseLaunchAction(flags: LaunchFlags): LaunchAction {
  const harness = harnessByCli(flags.cli);
  if (harness === null && flags.cli !== COPILOT_LAUNCHER.cli) {
    throw new Error(`unknown agent CLI '${flags.cli}' (expected ${launchCliNames().join(" | ")})`);
  }
  const relaxed = Boolean(flags.relaxed);
  let profile = parseProfileFlag(flags.profile);
  let args = [...flags.args];
  if (harness === null) {
    if (profile !== null) {
      throw new Error(
        `copilot takes no profile (profiles wire ${harnesses()
          .map((h) => h.label)
          .join(", ")})`,
      );
    }
    return { kind: COPILOT_LAUNCHER.cli, relaxed, args };
  }
  // Off, the agent is not wired by any pass, so a start through our wiring has nothing to start.
  if (!harnessEnabled(harness.id)) throw harnessOffError(harness.id);
  // The one-line wrappers cannot split `cl --profile work ...`, so a LEADING pair is hoisted here
  // into the named profile; under a named verb the pair rides through to the agent CLI untouched.
  // co never hoists.
  if (profile === null && args[0] === "--profile" && args[1]) {
    profile = parseProfileName(args[1]);
    args = args.slice(2);
  }
  return { kind: harness.id, profile, relaxed, args };
}

/** The shared resolver matrix (resolveProxyToken) without `--yes`, so a down unmanaged proxy
 *  prompts. The print step emits no key (launch needs reachability, not the credential) and runs
 *  the Codex catalog refresh instead: a launch is where a stale catalog is felt, and the
 *  token-returning commands never write agent files. Default profile only, like every catalog
 *  write. False = the launch must abort; the resolver already explained itself on stderr. */
async function ensureProxyUp(profile: Profile): Promise<boolean> {
  const deps = proxyTokenDeps(async (p) => {
    if (p !== null) return;
    await refreshCodexCatalogAndSync("proxy");
  });
  return (await resolveProxyToken({ assumeYes: false, profile }, deps)) === 0;
}

/** Null = the resolver said no and already explained itself on stderr. */
async function ensureProfileReady(name: ProfileName): Promise<ProfileMode | null> {
  const slot = new CopilotEnvState().readProfileSlot(name);
  // A partial slot reports its gap, exactly `agent profile <name> check`'s contract.
  if (slot.kind === "partial") {
    throw new Error(partialSlotGap(name, slot));
  }
  if (slot.mode === "proxy" && !(await ensureProxyUp(name))) return null;
  return slot.mode;
}

/** The default slot's recorded mode is the truth for every harness; the agent files are outputs.
 *  On a proxy or unrecorded default the proxy is ensured THEN the wiring re-synced, because a cold
 *  start may have moved the port: a fresh default (no recorded mode) lands EVERY harness
 *  (runAgentConfig's null-record rule), a recorded proxy re-renders the launching harness alone.
 *  Null = abort. */
async function wireDefaultProvider(harness: Harness): Promise<ProfileMode | "none" | null> {
  const mode = new CopilotEnvState().readProfileSlot(null).mode ?? "none";
  if (mode === "proxy" || mode === "none") {
    if (!(await ensureProxyUp(null))) return null;
    // The launcher hot path: the re-render refreshes the port and the key, never a catalog.
    await runAgentConfig(harness.adapter, { kind: "configure", mode: "proxy" }, { quiet: true });
  }
  return mode;
}

/** The named-profile hook, run after the profile's daemon was ensured: every harness is
 *  re-rendered from the slot's pair (a one-harness write could leave them disagreeing), so a cold
 *  start's moved port is what the files carry. Exported as the test seam for `cl --profile`'s
 *  write. */
export async function rewireNamedProfile(
  harness: Harness,
  name: ProfileName,
  mode: ProfileMode,
): Promise<void> {
  try {
    await wireManagedAgents(name, mode, true, "stored");
  } catch (e) {
    if (harness.launch.namedRewireFailure === "abort") throw e;
    printWrappedToStderr(
      caught(
        e,
        (message) =>
          "agent profile launch: could not refresh the profile wiring; launching with the " +
          `existing config (${message}).`,
      ),
    );
  }
}

async function prepareHarnessLaunch(action: HarnessLaunchAction): Promise<LaunchPlan | null> {
  const harness = harnessFor(action.kind);
  let mode: LaunchInput["mode"];
  if (action.profile === null) {
    const wired = await wireDefaultProvider(harness);
    if (wired === null) return null;
    mode = wired;
  } else {
    const ready = await ensureProfileReady(action.profile);
    if (ready === null) return null;
    await rewireNamedProfile(harness, action.profile, ready);
    mode = ready;
  }
  const input: LaunchInput = {
    profile: action.profile,
    mode,
    relaxed: action.relaxed,
    args: action.args,
  };
  await harness.launch.beforePlan?.(input);
  return harness.launch.plan(input);
}

/** Null = abort with exit 1; the failing step already narrated on stderr. */
export async function prepareLaunch(action: LaunchAction): Promise<LaunchPlan | null> {
  if (action.kind === COPILOT_LAUNCHER.cli)
    return COPILOT_LAUNCHER.plan(action.relaxed, action.args);
  return prepareHarnessLaunch(action);
}

/** Signals handed to the child while it runs; none on Windows, where no SIGTERM arrives and a console close reaches the child itself. */
const FORWARDED_SIGNALS: NodeJS.Signals[] =
  process.platform === "win32" ? [] : ["SIGTERM", "SIGHUP"];

/** The agent's exit code, or 128 + its signal, under the launcher's signal policy, in place before
 *  the spawn. SIGINT is ignored: the terminal gives it to the child too, and the child decides, so
 *  the launcher must outlive it to keep the relay. SIGTERM and SIGHUP go to the child. */
async function runUnderSignalPolicy(spawn: () => Bun.Subprocess): Promise<number> {
  const ignore = (): void => {};
  // Set before any forward runs: signal events are emitted asynchronously, after this tick.
  let child: Bun.Subprocess | undefined;
  const forward = (signal: NodeJS.Signals): void => child?.kill(signal);
  process.on("SIGINT", ignore);
  for (const signal of FORWARDED_SIGNALS) process.on(signal, forward);
  try {
    child = spawn();
    const code = await child.exited;
    const signal = child.signalCode;
    if (signal === null) return code;
    return 128 + (typeof signal === "number" ? signal : constants.signals[signal]);
  } finally {
    process.off("SIGINT", ignore);
    for (const signal of FORWARDED_SIGNALS) process.off(signal, forward);
  }
}

/** The agent's own exit code once it hands the terminal back; the launcher sets no bound of its
 *  own. A relay the plan asks for lives exactly as long as the child. Bun's own spawn, awaited in
 *  the event loop so the relay can serve meanwhile. */
function spawnAgentCli(plan: LaunchPlan, file: string): Promise<number> {
  return withLaunchRelay(plan.relay, plan.env, (extra) =>
    runUnderSignalPolicy(() =>
      // biome-ignore lint/plugin/no_unbounded_child_spawn: the agent CLI runs for the user with the terminal handed over
      Bun.spawn([file, ...plan.args], {
        stdio: ["inherit", "inherit", "inherit"],
        env: childEnv({ extra, omit: (upper) => plan.scrub.includes(upper) }),
      }),
    ),
  );
}

/** The command a launch spawns: the harness's CLI, or the Copilot CLI. */
function launchCommand(action: LaunchAction): CliCommand {
  if (action.kind === COPILOT_LAUNCHER.cli) return COPILOT_LAUNCHER.cli;
  return harnessFor(action.kind).cli;
}

/** Before anything is prepared, real or dry run alike; the path found is the one spawned. */
function requireCli(cli: CliCommand): string {
  const look = resolveAgentCli(cli);
  if (look.kind === "absent") {
    throw new Error(`'${cli}' is not installed. Run 'agent shell clis' to install the agent CLIs.`);
  }
  if (look.kind === "command-script") throw new Error(look.note);
  return look.path;
}

/** process.exitCode, never process.exit, so pending stderr writes flush. A dry run prepares the
 *  launch (the wiring it lands is the plan) and says what it would spawn instead of spawning it. */
export async function runLaunch(action: LaunchAction, dryRun = false): Promise<void> {
  // The one preparation (the refusal, the wiring, the plan); only what happens to the plan differs.
  const prepare = async (): Promise<{ plan: LaunchPlan; file: string } | null> => {
    const file = requireCli(launchCommand(action));
    const plan = await prepareLaunch(action);
    if (plan === null) {
      process.exitCode = 1;
      return null;
    }
    return { plan, file };
  };
  if (dryRun) {
    await runDryRun(async () => {
      const prepared = await prepare();
      if (prepared === null) return;
      const { plan, file } = prepared;
      const relay =
        plan.relay === undefined
          ? ""
          : `, ${plan.relay.variable} on a loopback relay to ${plan.relay.upstream}${
              plan.relay.proxy === undefined ? "" : ` through ${displayUrl(plan.relay.proxy)}`
            }`;
      printWrappedToStderr(
        `Would launch ${[`${plan.command} (${file})`, ...plan.args].join(" ")} with ${
          Object.keys(plan.env).length
        } managed env var(s) set and ${plan.scrub.length} scrubbed${relay}.`,
      );
    });
    return;
  }
  // The wiring writes are named AFTER the agent hands the terminal back, not into a screen it is
  // about to clear; the launcher outlives a signal the agent handles (runUnderSignalPolicy), so they land.
  deferWriteReports();
  try {
    const prepared = await prepare();
    if (prepared === null) return;
    process.exitCode = await spawnAgentCli(prepared.plan, prepared.file);
  } finally {
    flushWriteReports();
  }
}

export function registerLaunchVerb({ rawProfile, verb }: ProfileVerbContext): void {
  const profile = rawProfile ?? undefined;
  verb(
    HELP_GROUPS.run,
    "launch",
    "Run an agent CLI under this profile",
    `Run an agent CLI under this profile's wiring, as the ${launcherNames()} launchers do. ` +
      "Put the CLI's own arguments after --.",
  )
    .argument("<cli>", `${launchCliNames().join(" | ")} (copilot: default profile only).`)
    .argument("[args...]", "Arguments for the CLI, passed on as-is.")
    .option("--relaxed", `Add the CLI's most-relaxed flag (${relaxedLauncherNames()}).`)
    .option("--dry-run", DRY_RUN_HELP)
    .action((cli: string, args: string[], opts: Opts) =>
      runLaunch(
        parseLaunchAction({ cli, args, profile, relaxed: Boolean(opts.relaxed) }),
        Boolean(opts.dryRun),
      ),
    );
}
