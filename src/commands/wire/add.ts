// `agent profile [<name>] add` and `agent init`: the mode for BOTH agents, then the credential step
// when the profile has none. The store's profile slot (credential + mode, src/store/env_state.ts) is
// the source of truth; the agent files are derived from it. The flags are validated and the
// questions asked here; the named landing itself is src/harness/wiring/named.ts.
import { type Command, Option } from "commander";
import {
  Credential,
  type ResolvedProvisioned,
  resolveProvisioned,
} from "../../copilot/auth/credential.ts";
import { type AgentAdapter, configuringLine } from "../../harness/adapter.ts";
import type { Harness, HarnessId } from "../../harness/harness.ts";
import {
  configureDefaultAgents,
  decideDefaultMode,
  everyAgent,
  probedVerdict,
} from "../../harness/landing.ts";
import {
  type AgentProviderMode,
  parseModeFlags,
  type RequestedMode,
} from "../../harness/provider_mode.ts";
import {
  harnesses,
  harnessLabels,
  managedAgents,
  profileLaunchers,
} from "../../harness/registry.ts";
import { type DirectWiring, directWiringFor } from "../../harness/wiring/direct.ts";
import { landNamedProfile } from "../../harness/wiring/named.ts";
import { assertNever } from "../../lib/errors/assert.ts";
import { bold, colorEnabled, paintFor } from "../../lib/terminal/ansi.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { type ScannableMessage, scannable } from "../../lib/terminal/message.ts";
import { prompt } from "../../lib/terminal/prompt.ts";
import { stopTrackedProxy } from "../../proxy/daemon.ts";
import { configSetCommand } from "../../store/env_config.ts";
import {
  AUTH_PROVIDERS,
  CopilotEnvState,
  type ProfileMode,
  type ProvisionedCredential,
} from "../../store/env_state.ts";
import {
  agentAddCommand,
  agentAuthCommand,
  agentStartCommand,
  agentStopCommand,
  isReservedProfileWord,
  type Profile,
  type ProfileName,
  parseProfileName,
  profileLabel,
} from "../../store/profile.ts";
import {
  acquireCredential,
  type CredentialAcquisition,
  ensureAuthenticated,
  loggingInLine,
  parseAcquisition,
} from "../auth/sign_in.ts";
import { type Narration, runDryRun } from "../dry_run.ts";
import { confirmOrRefuse, DRY_RUN_HELP, HELP_GROUPS, type Opts } from "../registration.ts";
import { launcherList } from "./list.ts";
import { type ProfileVerbContext, reservedWordError } from "./profile.ts";

// Narration to stderr, so a verb whose stdout is a payload keeps it clean.
const logger = createStderrLogger();

/** The `--auto` option line `add` and `init` share. */
const AUTO_HELP = "Probe Direct vs the proxy and record the verdict.";

/** The sign-in step's one credential flag on `add` and `init`, in one wording. */
const GH_USER_HELP =
  "Sign in through this gh account, or auto to follow gh's active account (gh-cli).";

/** What `add` was asked for, past the flag parse (parseAddMode below): a flag's mode,
 *  `auto` (--auto: the Direct-vs-proxy probe's verdict), or `unflagged` (no mode flag). The default
 *  profile probes on `unflagged` exactly as on `auto`, every run; a named profile re-wires its
 *  recorded mode on `unflagged` and refuses a fresh one (a profile always has exactly one mode). */
type AddMode = ProfileMode | "auto" | "unflagged";

export interface AddArgs {
  /** The flag parse's verdict; a named profile with no recorded mode refuses `unflagged` (AddMode). */
  mode: AddMode;

  /** Print what the landing would write, attribute by attribute, and write nothing. */
  dryRun?: boolean;

  /** Record the mode alone and print the credential step instead of running it. */
  noAuth?: boolean;

  /** Move a recorded mode without asking: to the flag's mode, or to the probe's verdict. */
  yes?: boolean;

  /** `--gh-user <login|auto>`: the gh account the sign-in step pins, or auto, implying gh-cli. */
  ghUser?: string;
}

/** `add`'s question before a recorded mode moves, in one wording: asked at the CLI boundary for a
 *  flag, and by the landing for a probe verdict that differs from the record (followProbe). */
function modeSwitchQuestion(profile: Profile, recorded: ProfileMode, mode: ProfileMode): string {
  return `Switch ${whose(profile)} from ${recorded} to ${mode}? Both agents' files are rewritten.`;
}

function whose(profile: Profile): string {
  return profile === null ? "the default profile" : profileLabel(profile);
}

const NO_CREDENTIAL_TO_PROBE =
  "no credential to probe with; pass --direct or --proxy, or run without --no-auth";

const AUTH_PROVIDERS_HELP = `--provider <${AUTH_PROVIDERS.join(
  "|",
)}>  (or --set <token>, --gh-user <login|auto>)`;

/** The landing's answer when the probe's verdict differs from the recorded mode: one line says so,
 *  then the question a flag-driven switch asks, defaulting to yes: Enter follows the probe, a "no"
 *  keeps the record, and Ctrl+C aborts the run (the default policy would answer the default).
 *  `--yes` answers it; a script (no terminal) or a dry run asks nothing and keeps the record,
 *  naming the flag that would move it. */
async function followProbe(
  profile: Profile,
  recorded: ProfileMode,
  verdict: ProfileMode,
  args: AddArgs,
): Promise<ProfileMode> {
  logger.log(`  The probe says ${verdict}; ${whose(profile)} records ${recorded}.`);
  if (args.yes) return verdict;
  const keep = (why: string): ProfileMode => {
    logger.log(
      `  Keeping ${recorded}${why}; pass --${verdict} to switch, or --yes to follow the probe.`,
    );
    return recorded;
  };
  if (args.dryRun) return keep(" (a dry run asks nothing)");
  if (!process.stdin.isTTY) return keep(" (not a terminal)");
  const confirmed = await prompt(modeSwitchQuestion(profile, recorded, verdict), {
    type: "confirm",
    initial: true,
    cancel: "reject",
  });
  return confirmed === true ? verdict : keep("");
}

/** The box the default's `add` closes with: what each agent was wired to and the next steps. */
function modeLabel(mode: AgentProviderMode): string {
  if (mode === "direct") return "GitHub Copilot Direct";
  if (mode === "proxy") return "the local proxy";
  // "other" is any config that is not ours: a foreign provider, but also a
  // malformed or unreadable one (the classifiers fold read/parse failures in).
  if (mode === "other") return "a custom or unrecognized provider config (not managed)";
  if (mode === "none") return "not configured";
  return assertNever(mode);
}

function cliList(agents: readonly Harness[]): string {
  const list = new Intl.ListFormat("en-GB", { style: "long", type: "conjunction" });
  return list.format(agents.map((harness) => `\`${harness.cli}\``));
}

/** An always-static agent (the adapter's policy) has no file of its own to read: its whole wiring,
 *  credential included, is the environment the launchers compose for it. */
function wiredByEnv(harness: Harness): boolean {
  return harness.adapter.directCapable && harness.adapter.credentialPolicy.kind === "always-static";
}

/** How an env-wired agent is started: its launchers, or its own CLI inside the shell integration. */
function envStartLine(harness: Harness): string {
  const { plain, relaxed } = harness.launch.letters;
  return `run \`${plain}\` / \`${relaxed}\`, or \`${harness.cli}\` in a shell with the integration`;
}

/** One line per env-wired agent among `agents`: a bare start of its CLI would miss the wiring. */
function envLines(agents: readonly Harness[]): string[] {
  return agents
    .filter(wiredByEnv)
    .map(
      (harness) =>
        `\`${harness.cli}\` - reads its wiring from the environment: ${envStartLine(harness)}`,
    );
}

/** The "run them" lines for `agents`: the file readers in one line, each env-wired one in its own. */
function runLines(agents: readonly Harness[], tail: string): string[] {
  const byFile = agents.filter((harness) => !wiredByEnv(harness));
  const lines =
    byFile.length === 0
      ? []
      : [`${cliList(byFile)} - read their own files; run them directly${tail}`];
  return [...lines, ...envLines(agents)];
}

function printGuidance(
  modes: Record<HarnessId, AgentProviderMode>,
  usedToken = false,
  failedAgents: readonly HarnessId[] = [],
): void {
  const all = harnesses();
  // The verdict on the setup, and every "run them" line, is over the harnesses this run wrote:
  // a default write lands all of them.
  const judged = all;
  const allDirect = judged.every((harness) => modes[harness.id] === "direct");
  const anyProxy = judged.some((harness) => modes[harness.id] === "proxy");

  // A write that failed left that agent's files as they were: "unchanged", never "not configured".
  const label = (harness: Harness): string =>
    failedAgents.includes(harness.id)
      ? "unchanged (this run's write failed; see the warning above)"
      : modeLabel(modes[harness.id]);
  const width = Math.max(...all.map((harness) => harness.label.length));
  const lines: string[] = all.map(
    (harness) => `${harness.label.padEnd(width)}  →  ${label(harness)}`,
  );

  // Backticked commands render as highlighted inline code inside the box, so no space-padded
  // columns.
  const section = (title: string, items: string[]): void => {
    lines.push("", bold(title));
    for (const item of items) lines.push(`  • ${item}`);
  };

  if (anyProxy) {
    lines.push("", "At least one agent uses the local proxy.");
    const wired = judged.filter((harness) => ["direct", "proxy"].includes(modes[harness.id]));
    section("Start the proxy", [
      "`agent start` - launch the daemon",
      `\`${configSetCommand(
        "shell.launchers",
        "true",
      )}\` - ${launcherList()} then auto-start it for you`,
      ...envLines(wired),
      "`agent cost` - report proxy usage",
    ]);
  } else if (allDirect) {
    const tail = usedToken ? " (using your GitHub token - no `gh` CLI needed)." : ".";
    lines.push("", `Every agent uses GitHub Copilot Direct - no local proxy needed${tail}`);
    section("Run the agents", [
      ...runLines(judged, ", no `agent start` / `agent stop`"),
      `\`${configSetCommand("shell.launchers", "true")}\` - optional ${launcherList("", true)} shortcuts`,
    ]);
    section("Good to know", [
      "`agent cost` reports proxy usage only - Direct usage won't appear",
      "Model aliases come from the proxy; in Direct, use the provider's exact ids",
    ]);
  } else {
    lines.push("", "Mixed setup - the agents aren't configured the same way.");
    const direct = judged.filter((harness) => modes[harness.id] === "direct");
    const steps: string[] = runLines(direct, " (a Direct agent needs no proxy)");
    steps.push("Anything unconfigured? Re-run `agent init` or check `agent health`");
    section("Next steps", steps);
  }

  section("Profiles (optional)", [
    "Run several sessions at once - direct, proxy, or another account.",
    "A profile = one credential + one mode, wired into EVERY agent:",
    `\`agent profile <name> add --direct|--proxy\` → ${launcherList(" --profile <name>")}`,
    "`agent profile` lists them; `agent profile <name> del` removes one.",
  ]);

  if (allDirect) {
    lines.push(
      "",
      "if needed, switch everything to the proxy:  `agent init --proxy`, then `agent start`",
    );
  }

  logger.log("");
  logger.box(lines.join("\n"));
}

/** The credential step `add` runs on a profile that has none: `auth`'s flow for `acquisition`,
 *  which then wires both agents. `noAuth` leaves it to `auth` and says so; a script with a bare
 *  acquisition is refused BEFORE the mode lands, dry run or not, so nothing is half done. A dry
 *  run names the step when it would have to ask, and otherwise runs it on the caller's overlay:
 *  an explicit --gh-user pin is checked read-only and refused exactly as the real run refuses it. A
 *  profile with a credential is never asked again. `probing`: this add decides its mode by the
 *  probe, which needs the credential first (the refusal's advice differs). */
function credentialStep(
  profile: Profile,
  args: AddArgs,
  probing: boolean,
  acquisition: CredentialAcquisition,
): () => Promise<void> {
  // Resolving, not merely stored: a gh-cli slot whose gh login is gone is as good as none.
  if (new Credential(undefined, profile).isAuthenticated()) return () => Promise.resolve();
  const authCommand = agentAuthCommand(profile);
  if (args.noAuth) {
    return () => {
      logger.log(`  Next:  ${authCommand} ${AUTH_PROVIDERS_HELP}`);
      return Promise.resolve();
    };
  }
  // Only a bare acquisition would prompt: headless it is refused in the dry run as in the real
  // one, and a flag-settled one (an explicit --gh-user) needs no terminal in either.
  if (acquisition.kind === "choose" && !process.stdin.isTTY) throw notATerminal(profile, probing);
  if (args.dryRun && acquisition.kind === "choose") {
    return () => {
      logger.log(plannedCredentialStep(profile));
      return Promise.resolve();
    };
  }
  return () => ensureAuthenticated(profile, acquisition);
}

/** A dry run's word for the sign-in it would have to ask for, indented like the add's other step
 *  narrations. */
function plannedCredentialStep(profile: Profile): ScannableMessage {
  return scannable({
    headline: "  Would run the credential step.",
    evidence: [`  the step: ${agentAuthCommand(profile)}`, "  a dry run never logs in"],
  });
}

/** A script without a credential: a probing add has nothing to probe with, a flagged one can
 *  record its mode alone. */
function notATerminal(profile: Profile, probing: boolean): Error {
  const record = probing
    ? "pass --direct or --proxy with --no-auth to record the mode alone"
    : "pass --no-auth to record the mode alone";
  return new Error(
    `not a terminal - ${record}, then \`${agentAuthCommand(profile)} ${AUTH_PROVIDERS_HELP}\``,
  );
}

/** How a named `--auto` signs the profile in: `auth`'s flow for `acquisition` (the test seam). */
type AcquireNamedCredential = (
  name: ProfileName,
  acquisition: CredentialAcquisition,
) => Promise<ProvisionedCredential>;

/** `agent profile [<name>] add` and `agent init`: the mode for BOTH agents, then the credential
 *  step when the profile has none (a profile without a credential records its mode alone; the
 *  credential landing wires both agents). `--auto` on a named profile runs the two in the other
 *  order, since the probe needs the credential. `adapters` is the landing's pair and `acquire` the
 *  sign-in (the test seams). */
export async function addProfile(
  profile: Profile,
  args: AddArgs,
  adapters: readonly AgentAdapter[] = managedAgents(),
  acquire: AcquireNamedCredential = (name, acquisition) =>
    acquireCredential(acquisition, name, { rerun: `${agentAddCommand(name)} --auto` }),
): Promise<void> {
  if (args.ghUser !== undefined && args.noAuth) {
    throw new Error("--gh-user runs the sign-in step; drop --no-auth");
  }
  // Parsed before anything lands, so a malformed login refuses with nothing half done.
  const acquisition = parseAcquisition(undefined, undefined, args.ghUser);
  if (profile === null) {
    const flagged: ProfileMode | null =
      args.mode === "auto" || args.mode === "unflagged" ? null : args.mode;
    const step = credentialStep(null, args, flagged === null, acquisition);
    return addDefault(args, flagged, step, adapters);
  }
  if (args.mode === "auto") return addNamedProbed(profile, args, adapters, acquire, acquisition);
  const step = credentialStep(profile, args, false, acquisition);
  const requested = args.mode;
  const land = () => addNamed(profile, requested, adapters);
  if (args.dryRun) {
    // One overlay for the mode and the step: a fresh name has no slot anywhere else for the
    // step to address.
    await runDryRun(async () => {
      await land();
      await step();
    });
    return;
  }
  (await land())();
  await step();
}

/** Before the default's credential step: a flagged mode is recorded, so both agents wait for the
 *  credential; a probing default has nothing to record until the step lands one, so --no-auth is
 *  refused. */
function recordFlaggedDefault(flagged: ProfileMode | null, args: AddArgs): void {
  if (flagged === null) {
    if (args.noAuth) throw new Error(NO_CREDENTIAL_TO_PROBE);
    return;
  }
  new CopilotEnvState().recordDefaultMode(flagged);
  if (args.dryRun) return;
  logger.success(`the default profile records ${flagged}; every agent waits for its credential.`);
}

/** `agent init`: the default's landing. `flagged` null (no flag, or --auto) probes EVERY run and
 *  lands the verdict; a verdict that differs from the record asks first (followProbe). --direct /
 *  --proxy land that mode with no probe (the CLI asked before a move). The landing probes and
 *  writes with the credential, so a flagged default without one records its mode alone and the
 *  credential step follows, while a probing default has nothing to record until the step lands the
 *  credential (--no-auth is refused). */
async function addDefault(
  args: AddArgs,
  flagged: ProfileMode | null,
  step: () => Promise<void>,
  adapters: readonly AgentAdapter[],
): Promise<void> {
  const land = async () => {
    // Every mode, proxy included: a failed login throws, so no agent is configured without a
    // credential. The auto probe below then judges THIS credential's Direct access.
    await ensureAuthenticated();
    const mode: RequestedMode = flagged ?? "auto";
    const outcome = await configureDefaultAgents(
      {
        ...everyAgent(mode),
        onVerdict: (recorded, verdict) => followProbe(null, recorded, verdict, args),
      },
      adapters,
    );
    // configureDefaultAgents wrote only the default's Desktop entry; this covers the named
    // profiles.
    for (const harness of harnesses()) await harness.afterDefaultSync?.();
    return outcome;
  };
  // The record, the step, and the landing in one sequence, so a dry run plans all three on one
  // overlay: a step that plans a credential there is what lets the landing follow.
  const whole = async (): Promise<Awaited<ReturnType<typeof land>> | null> => {
    if (!new Credential().isAuthenticated()) {
      recordFlaggedDefault(flagged, args);
      await step();
      // A printed step (--no-auth) or a planned bare step lands nothing, so the wiring waits for
      // the login that follows.
      if (!new Credential().isAuthenticated()) return null;
      if (args.dryRun && flagged === null) {
        // The default's probe runs the agents' own CLIs against the store on disk, where a
        // credential planned here does not exist, so its verdict cannot be planned honestly; a
        // named profile bakes its token into the probe and plans the whole landing. Indented like
        // the step's narration beside it.
        logger.log(
          scannable({
            headline: "  Would probe Direct vs the proxy, then wire every agent.",
            evidence: [
              "  the probe runs as the landed credential",
              "  no verdict planned: the probe reads the store, not the plan",
            ],
          }),
        );
        return null;
      }
    }
    return land();
  };
  if (args.dryRun) {
    await runDryRun(whole);
    return;
  }
  const outcome = await whole();
  if (outcome === null) return;
  printGuidance(outcome, new CopilotEnvState().read().githubToken !== null, outcome.failedAgents);
}

/** `agent profile <name> add [--direct|--proxy]`: the flag's mode, or the recorded one with no
 *  flag (a fresh name needs a flag, or --auto). The credential is `auth`'s: with none, or one
 *  that no longer resolves, the mode lands alone and the wiring waits for the credential landing,
 *  which wires both agents itself. */
async function addNamed(
  name: ProfileName,
  requested: ProfileMode | "unflagged",
  adapters: readonly AgentAdapter[],
): Promise<Narration> {
  const state = new CopilotEnvState();
  const slot = state.readProfileSlot(name);
  const mode: ProfileMode | null = requested === "unflagged" ? slot.mode : requested;
  if (mode === null) {
    throw new Error(
      `pass --direct, --proxy, or --auto: ${profileLabel(name)} does not exist yet, and a ` +
        "profile always has exactly one mode",
    );
  }
  const resolved = resolveProvisioned(slot.credential);
  await stopIfLeavingProxy(name, slot.mode, mode);
  if (resolved === null) {
    state.recordProfileMode(name, mode);
    const switched = switchedFrom(slot.mode, mode);
    return () => {
      logger.success(
        `${profileLabel(name)} records ${mode}${
          switched === null ? "" : ` (${switched})`
        }; every agent waits for its credential.`,
      );
    };
  }
  return landNamed(name, slot.mode, mode, resolved.credential, adapters);
}

/** The probe's credential: the slot's own when it resolves, else the sign-in, recorded at once
 *  into a slot that exists (a fresh name's lands with the verdict, in one commit). */
async function credentialForProbe(
  name: ProfileName,
  stored: ResolvedProvisioned | null,
  exists: boolean,
  args: AddArgs,
  acquire: AcquireNamedCredential,
  acquisition: CredentialAcquisition,
): Promise<ResolvedProvisioned> {
  if (stored !== null) return stored;
  if (!args.dryRun) logger.log(loggingInLine(name));
  const acquired = await acquire(name, acquisition);
  if (exists) new Credential(undefined, name).record(acquired);
  const resolved = resolveProvisioned(acquired);
  if (resolved === null) {
    throw new Error(`${profileLabel(name)}'s new credential does not resolve; retry the login`);
  }
  return resolved;
}

/** `agent profile <name> add --auto`: the profile's own credential first, then the Direct-vs-proxy
 *  probe under it, then the verdict landed and both agents wired. A slot a flagged `add` created
 *  records the sign-in at once, as `agent auth` would, so a probe that then throws costs no second
 *  login; a fresh name has no slot to record into, and its credential lands with the verdict in
 *  one commit. A recorded mode the verdict differs from asks first (followProbe). Without a
 *  credential there is nothing to probe with: --no-auth is refused; a dry run names a credential
 *  step that would have to ask, and runs one the flags settle (an explicit --gh-user) on its
 *  overlay, probe and landing included. */
async function addNamedProbed(
  name: ProfileName,
  args: AddArgs,
  adapters: readonly AgentAdapter[],
  acquire: AcquireNamedCredential,
  acquisition: CredentialAcquisition,
): Promise<void> {
  const { exists, slot } = new CopilotEnvState().profileSlotStatus(name);
  const stored = resolveProvisioned(slot.credential);
  if (stored === null) {
    if (args.noAuth) throw new Error(NO_CREDENTIAL_TO_PROBE);
    if (acquisition.kind === "choose" && !process.stdin.isTTY) throw notATerminal(name, true);
    if (args.dryRun && acquisition.kind === "choose") {
      logger.log(plannedCredentialStep(name));
      return;
    }
  }
  const land = async (): Promise<Narration> => {
    const { credential, token } = await credentialForProbe(
      name,
      stored,
      exists,
      args,
      acquire,
      acquisition,
    );
    // The probe runs as THIS profile: its own pair, selected ONCE and shared by both agents' probes
    // and the landing (the pair the probe validated is the pair that lands), and its token baked
    // into the throwaway config the agent CLI runs against (a fresh name has no slot a resolver
    // command could read).
    let selection: Promise<DirectWiring> | null = null;
    const chosen = await decideDefaultMode(adapters, token, {
      resolveDirect: () => (selection ??= directWiringFor(name, token, "probe")),
      credential: { kind: "static", token },
    });
    const verdict = probedVerdict(chosen, adapters);
    const mode =
      slot.mode === null || slot.mode === verdict
        ? verdict
        : await followProbe(name, slot.mode, verdict, args);
    await stopIfLeavingProxy(name, slot.mode, mode);
    // A direct verdict resolved the one selection for every agent; a kept direct record over a
    // proxy verdict has no validated pair and lands as `add --direct` does.
    const validated = verdict === "direct" && selection !== null ? await selection : null;
    return landNamed(name, slot.mode, mode, credential, adapters, validated);
  };
  if (args.dryRun) await runDryRun(land);
  else (await land())();
}

/** "switched from <mode>" when the add moved the profile off a recorded mode, else null. */
function switchedFrom(previous: ProfileMode | null, mode: ProfileMode): string | null {
  return previous !== null && previous !== mode ? `switched from ${previous}` : null;
}

/** Switching away from proxy strands the profile's daemon: nothing will route to it anymore (a dry
 *  run takes the same path and sends no signal: stopTrackedProxy). Runs at the mode decision,
 *  whether or not a credential lets the wiring follow. */
async function stopIfLeavingProxy(
  name: ProfileName,
  previous: ProfileMode | null,
  mode: ProfileMode,
): Promise<void> {
  if (previous !== "proxy" || mode !== "direct") return;
  const { signalled } = await stopTrackedProxy(0, name);
  if (signalled) logger.log(`  Stopped ${profileLabel(name)}'s proxy daemon (now direct).`);
}

/** The named landing (landNamedProfile) with what to say around it: the configuring line before
 *  the writes, the ready box once they are real. */
async function landNamed(
  name: ProfileName,
  previous: ProfileMode | null,
  mode: ProfileMode,
  credential: ProvisionedCredential,
  adapters: readonly AgentAdapter[],
  validated: DirectWiring | null = null,
): Promise<Narration> {
  logger.log(configuringLine(profileLabel(name), mode, " (every agent)"));
  await landNamedProfile(name, mode, credential, adapters, validated);
  const switched = switchedFrom(previous, mode);
  const evidence: string[] = [];
  const actions: [string, string][] = profileLaunchers(name).map(({ command, label }) => [
    command,
    `launch ${label}`,
  ]);
  if (mode === "proxy") {
    evidence.push("its proxy daemon starts on demand");
    actions.push(
      [agentStartCommand(name), "start its proxy daemon by hand"],
      [agentStopCommand(name), "stop it"],
    );
  }
  return () => {
    logger.success(
      scannable({
        headline: `profile '${paintFor(colorEnabled()).cyan(name)}' is ready.`,
        evidence: switched === null ? [] : [switched],
      }),
    );
    // Its own line at log level, as before: a quieter run (CONSOLA_LEVEL=2) still sees it.
    logger.log(
      scannable({ headline: "Launch it with any agent.", evidence, lead: "Then:", actions }),
    );
  };
}

// --- the flags ---------------------------------------------------------------------------------

/** `unflagged` for no mode flag: parseModeFlags answers `auto` to none. The CLI admits one mode
 *  flag (Commander's conflicts: a profile has ONE mode). */
function parseAddMode(opts: Opts): AddMode {
  if (opts.auto) return "auto";
  const mode = parseModeFlags(opts);
  return mode === "auto" ? "unflagged" : mode;
}

/** `add`'s question, asked here only when an explicit flag moves a recorded mode; a probe's
 *  verdict that differs from the record is asked by the landing, after the probe. */
async function confirmModeChange(opts: Opts, rawProfile: string | null): Promise<void> {
  const mode = parseAddMode(opts);
  if (mode === "auto" || mode === "unflagged") return;
  const profile = rawProfile === null ? null : parseProfileName(rawProfile);
  const recorded = new CopilotEnvState().readProfileSlot(profile).mode;
  if (recorded === null || recorded === mode) return;
  const switching = await confirmOrRefuse(
    modeSwitchQuestion(profile, recorded, mode),
    opts,
    "switch the mode",
  );
  if (!switching) throw new Error("switch the mode aborted - nothing was changed");
}

/** Commander stores a `--no-<x>` flag as `<x>: false`. */
function addArgs(opts: Opts): AddArgs {
  return {
    mode: parseAddMode(opts),
    dryRun: Boolean(opts.dryRun),
    noAuth: opts.auth === false,
    yes: Boolean(opts.yes),
    ghUser: opts.ghUser as string | undefined,
  };
}

export function registerAddVerb({
  rawProfile,
  minted,
  verb,
  refuseStrayWords,
}: ProfileVerbContext): void {
  verb(
    HELP_GROUPS.wire,
    "add",
    "Create or re-wire the profile, every agent",
    `Create or re-wire this profile: one mode for every agent (${harnessLabels()}), plus the sign-in step ` +
      "if needed (a mode change asks first). A fresh named profile needs --direct, --proxy, or --auto; " +
      "with no flag a named profile keeps its recorded mode and the default profile probes.",
  )
    .addOption(
      new Option("--direct", "Wire to GitHub Copilot Direct.").conflicts(["proxy", "auto"]),
    )
    .addOption(
      new Option("--proxy", "Wire to the local proxy (a named profile: its own daemon).").conflicts(
        ["auto"],
      ),
    )
    .option("--auto", AUTO_HELP)
    .option("--yes", "Switch a recorded mode without asking.")
    .option("--no-auth", "Skip the sign-in; with no credential pass --direct or --proxy.")
    .option("--gh-user <login|auto>", GH_USER_HELP)
    .option("--dry-run", DRY_RUN_HELP)
    .action(async (opts: Opts, cmd: Command) => {
      refuseStrayWords(cmd, "add");
      if (rawProfile !== null && isReservedProfileWord(rawProfile)) {
        throw reservedWordError(rawProfile);
      }
      await confirmModeChange(opts, rawProfile);
      return addProfile(minted(), addArgs(opts));
    });
}

/** `agent init`: the default's `agent profile add`, as its own command. */
export function registerInitCommand(program: Command): void {
  program
    .command("init")
    .helpGroup(HELP_GROUPS.wire)
    .summary("Set up every agent for the default profile")
    .description(
      `Set up every agent (${harnessLabels()}) for the default profile: sign in if needed, probe whether Direct ` +
        "or the local proxy works, and wire every agent (a mode change asks first). " +
        "Any profile: `agent profile [<name>] add`.",
    )
    .addOption(
      new Option("--direct", "Wire every agent to GitHub Copilot Direct; no probe.").conflicts([
        "proxy",
        "auto",
      ]),
    )
    .addOption(
      new Option("--proxy", "Wire every agent to the local proxy; no probe.").conflicts(["auto"]),
    )
    .option("--auto", AUTO_HELP)
    .option("--yes", "Switch a recorded mode without asking.")
    .option("--no-auth", "Skip the sign-in; with no credential pass --direct or --proxy.")
    .option("--gh-user <login|auto>", GH_USER_HELP)
    .option("--dry-run", DRY_RUN_HELP)
    .action(async (opts: Opts) => {
      await confirmModeChange(opts, null);
      return addProfile(null, addArgs(opts));
    });
}
