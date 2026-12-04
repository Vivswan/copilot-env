// The bodies of `agent profile [<name>] <verb>`, one function per verb on the Profile it targets
// (src/commands/profile_verbs.ts routes onto them). The store's profile slot (credential + mode,
// src/copilot_api/env_state.ts) is the source of truth; the agent files are derived from it.
import { consola } from "consola";
import { claudeDesktopStatus, reconcileClaudeDesktopWiring } from "../agents/claude_desktop.ts";
import {
  type AgentAdapter,
  configuringLine,
  type DirectWiring,
  decideDefaultMode,
  type ManagedAgentId,
  probedVerdict,
  type RemoveProfileOptions,
} from "../agents/configure.ts";
import {
  configureDefaultAgents,
  runAntigravity,
  runClaude,
  runCodex,
} from "../agents/configure_defaults.ts";
import { managedAgents, wireManagedAgents, wireProfileAgents } from "../agents/profile_wiring.ts";
import {
  type AgentProviderMode,
  MANAGED_MODE_DETAIL,
  type ManagedAgentMode,
  providerModeExitCode,
  type RequestedMode,
} from "../agents/provider_mode.ts";
import { antigravityInstalled } from "../agents/wiring.ts";
import {
  antigravityGatewayEnv,
  GATEWAY_URL_ENV,
  inspectAntigravityWiring,
} from "../antigravity/config.ts";
import { antigravitySettingsPath } from "../antigravity/paths.ts";
import { inspectClaudeWiring } from "../claude/config.ts";
import { renderClaudeDesktopStatus } from "../claude/desktop_status.ts";
import { resolveClaudeHome, settingsPathFor } from "../claude/paths.ts";
import { directWiringFor } from "../codex/config.ts";
import { effectiveCodexHome } from "../codex/host.ts";
import { inspectCodexWiring } from "../codex/inspect.ts";
import { codexConfigPath, codexProfileConfigPath } from "../codex/paths.ts";
import { Credential, ghAuthToken } from "../copilot_api/credential.ts";
import { type ProxyStatus, proxyStatus, stopTrackedProxy } from "../copilot_api/daemon.ts";
import { directOverlay, storeProbedPair } from "../copilot_api/direct_pair.ts";
import { CopilotEnvConfig, configSetCommand } from "../copilot_api/env_config.ts";
import {
  AUTH_PROVIDERS,
  allProfileNames,
  assertKnownProfile,
  CopilotEnvState,
  credentialProvider,
  type ProfileMode,
  type ProvisionedCredential,
  partialSlotGap,
  type StoredCredential,
} from "../copilot_api/env_state.ts";
import { profileHome, profileHomeNames } from "../copilot_api/paths.ts";
import { copilotApiResolvePort } from "../copilot_api/port.ts";
import { DAEMON_SIGKILL_GRACE_MS } from "../copilot_api/process.ts";
import {
  agentAuthCommand,
  agentStartCommand,
  agentStopCommand,
  DEFAULT_PROFILE_NAME,
  type Profile,
  type ProfileName,
  profileLabel,
} from "../copilot_api/profile.ts";
import { bold, colorEnabled, dim, paintFor, statusPaint } from "../utils/ansi.ts";
import { assertNever } from "../utils/assert.ts";
import { isEnoentOrNotdir } from "../utils/fs.ts";
import * as fs from "../utils/fs_facade.ts";
import { createStderrLogger } from "../utils/logger.ts";
import {
  caught,
  printKeyValue,
  printWrapped,
  type ScannableMessage,
  scannable,
} from "../utils/message.ts";
import { prompt } from "../utils/prompt.ts";
import { formatTable, terminalWidth } from "../utils/table.ts";
import {
  acquireCredential,
  type CredentialAcquisition,
  ensureAuthenticated,
  loggingInLine,
  parseAcquisition,
} from "./auth.ts";
import { runDryRun } from "./dry_run.ts";

// Narration to stderr, so a verb whose stdout is a payload keeps it clean.
const logger = createStderrLogger();

/** What a handler says once its writes landed, held back until the dispatcher knows they did: a
 *  dry run prints the plan and drops the narration, so no handler carries a mode flag. */
type Narration = () => void;

// --- add ---------------------------------------------------------------------------------------

/** What `add` was asked for, past the flag parse (src/commands/profile_verbs.ts): a flag's mode,
 *  `auto` (--auto: the Direct-vs-proxy probe's verdict), or `unflagged` (no mode flag). The default
 *  profile probes on `unflagged` exactly as on `auto`, every run; a named profile re-wires its
 *  recorded mode on `unflagged` and refuses a fresh one (a profile always has exactly one mode). */
export type AddMode = ManagedAgentMode | "auto" | "unflagged";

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
export function modeSwitchQuestion(
  profile: Profile,
  recorded: ProfileMode,
  mode: ProfileMode,
): string {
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

function printGuidance(
  landed: Record<ManagedAgentId, AgentProviderMode>,
  usedToken = false,
  failedAgents: readonly ManagedAgentId[] = [],
): void {
  const { codex, claude, antigravity } = landed;
  // Antigravity rides the proxy under either mode, so it never decides the setup's shape here.
  const bothDirect = codex === "direct" && claude === "direct";
  const anyProxy = codex === "proxy" || claude === "proxy";

  // A write that failed left that agent's files as they were: "unchanged", never "not configured".
  const label = (agent: ManagedAgentId, mode: AgentProviderMode): string =>
    failedAgents.includes(agent)
      ? "unchanged (this run's write failed; see the warning above)"
      : modeLabel(mode);
  const lines: string[] = [
    `Codex        →  ${label("codex", codex)}`,
    `Claude       →  ${label("claude", claude)}`,
    `Antigravity  →  ${label("antigravity", antigravity)} (agy reaches Copilot through the proxy alone)`,
  ];

  // Backticked commands render as highlighted inline code inside the box, so no space-padded
  // columns.
  const section = (title: string, items: string[]): void => {
    lines.push("", bold(title));
    for (const item of items) lines.push(`  • ${item}`);
  };

  if (anyProxy) {
    lines.push("", "At least one agent uses the local proxy.");
    section("Start the proxy", [
      "`agent start` - launch the daemon",
      `\`${configSetCommand(
        "shell.launchers",
        "true",
      )}\` - \`cl\` / \`cx\` then auto-start it for you`,
      "`agent cost` - report proxy usage",
    ]);
  } else if (bothDirect) {
    const tail = usedToken ? " (using your GitHub token - no `gh` CLI needed)." : ".";
    lines.push("", `Codex and Claude use GitHub Copilot Direct - no local proxy for them${tail}`);
    section("Run the agents", [
      "Just use `claude` and `codex` - no `agent start` / `agent stop`",
      "`ag` starts the proxy for `agy` on demand (or `agent start` first, then `agy`)",
      `\`${configSetCommand(
        "shell.launchers",
        "true",
      )}\` - optional \`cl\` / \`co\` / \`cx\` / \`ag\` shortcuts`,
    ]);
    section("Good to know", [
      "`agent cost` reports proxy usage only - Direct usage won't appear",
      "Model aliases come from the proxy; in Direct, use the provider's exact ids",
    ]);
  } else {
    lines.push("", "Mixed setup - the agents aren't configured the same way.");
    const steps: string[] = [];
    if (codex === "direct")
      steps.push("`codex` - the Direct agent needs no proxy; run it directly");
    if (claude === "direct")
      steps.push("`claude` - the Direct agent needs no proxy; run it directly");
    steps.push("Anything unconfigured? Re-run `agent init` or check `agent health`");
    section("Next steps", steps);
  }

  section("Profiles (optional)", [
    "Run several sessions at once - direct, proxy, or another account.",
    "A profile = one credential + one mode, wired into EVERY agent:",
    "`agent profile <name> add --direct|--proxy` → `cl --profile <name>` / `cx --profile <name>` / `ag --profile <name>`",
    "`agent profile` lists them; `agent profile <name> del` removes one.",
  ]);

  if (bothDirect) {
    lines.push(
      "",
      "if needed, switch everything to the proxy:  `agent init --proxy`, then `agent start`",
    );
  }

  logger.log("");
  logger.box(lines.join("\n"));
}

/** The credential step `add` runs on a profile that has none: `auth`'s flow for `acquisition`,
 *  which then wires every agent. `noAuth` leaves it to `auth` and says so; a script with a bare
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
 *  credential landing wires every agent). `--auto` on a named profile runs the two in the other
 *  order, since the probe needs the credential. `adapters` is the landing's pair and `acquire` the
 *  sign-in (the test seams). */
export async function addProfile(
  profile: Profile,
  args: AddArgs,
  adapters: readonly AgentAdapter[] = managedAgents(),
  acquire: AcquireNamedCredential = (name, acquisition) =>
    acquireCredential(acquisition, name, { rerun: `agent profile ${name} add --auto` }),
): Promise<void> {
  if (args.ghUser !== undefined && args.noAuth) {
    throw new Error("--gh-user runs the sign-in step; drop --no-auth");
  }
  // Parsed before anything lands, so a malformed login refuses with nothing half done.
  const acquisition = parseAcquisition(undefined, undefined, args.ghUser);
  if (profile === null) {
    const flagged: ManagedAgentMode | null =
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

/** Before the default's credential step: a flagged mode is recorded, so every agent waits for the
 *  credential; a probing default has nothing to record until the step lands one, so --no-auth is
 *  refused. */
function recordFlaggedDefault(flagged: ManagedAgentMode | null, args: AddArgs): void {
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
  flagged: ManagedAgentMode | null,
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
        codex: mode,
        claude: mode,
        antigravity: mode,
        onVerdict: (recorded, verdict) => followProbe(null, recorded, verdict, args),
      },
      adapters,
    );
    // configureDefaultAgents wrote only the default's Desktop entry; this covers the named
    // profiles.
    await reconcileClaudeDesktopWiring();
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
  const { codex, claude, antigravity, failedAgents } = outcome;
  printGuidance(
    { codex, claude, antigravity },
    new CopilotEnvState().read().githubToken !== null,
    failedAgents,
  );
}

/** A credential that resolves now, with its token. */
interface ResolvedProvisioned {
  credential: ProvisionedCredential;
  token: string;
}

function resolveProvisioned(credential: StoredCredential): ResolvedProvisioned | null {
  if (credential.kind === "stored") return { credential, token: credential.token };
  if (credential.kind === "gh-cli") {
    const token = ghAuthToken(credential.ghUser);
    return token === null ? null : { credential, token };
  }
  return null;
}

/** `agent profile <name> add [--direct|--proxy]`: the flag's mode, or the recorded one with no
 *  flag (a fresh name needs a flag, or --auto). The credential is `auth`'s: with none, or one
 *  that no longer resolves, the mode lands alone and the wiring waits for the credential landing,
 *  which wires every agent itself. */
async function addNamed(
  name: ProfileName,
  requested: ManagedAgentMode | "unflagged",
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
 *  probe under it, then the verdict landed and every agent wired. A slot a flagged `add` created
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
    // The probe runs as THIS profile: its own pair, selected ONCE and shared by every agent's probes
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
 *  whether or not a credential lets the wiring follow. With an agy installed the daemon still
 *  serves it under Direct, so it stays. */
async function stopIfLeavingProxy(
  name: ProfileName,
  previous: ProfileMode | null,
  mode: ProfileMode,
): Promise<void> {
  if (previous !== "proxy" || mode !== "direct" || antigravityInstalled()) return;
  const { signalled } = await stopTrackedProxy(0, name);
  if (signalled) logger.log(`  Stopped ${profileLabel(name)}'s proxy daemon (now direct).`);
}

/** The wiring of a named profile whose credential resolves: one atomic commit of the whole slot
 *  BEFORE the writes, so the store never holds a half profile; a wiring failure leaves a
 *  complete-but-unwired slot that a re-add or `agent sync` re-derives. `validated` is the Direct
 *  pair a probe already selected and passed: it is stored and rendered as it is, so every agent
 *  bake what was validated; null (a flagged add) selects at the landing. */
async function landNamed(
  name: ProfileName,
  previous: ProfileMode | null,
  mode: ProfileMode,
  credential: ProvisionedCredential,
  adapters: readonly AgentAdapter[],
  validated: DirectWiring | null = null,
): Promise<Narration> {
  logger.log(configuringLine(profileLabel(name), mode, " (every agent)"));
  new CopilotEnvState().commitProfile(name, { credential, mode });
  if (validated !== null) {
    storeProbedPair(
      name,
      { integrationId: validated.directIntegrationId, apiBase: validated.directBaseUrl },
      directOverlay(name),
    );
  }
  await wireProfileAgents(name, mode, false, validated === null ? "probe" : "stored", adapters);
  const switched = switchedFrom(previous, mode);
  const evidence: string[] = [];
  const actions: [string, string][] = [
    [`cl --profile ${name}`, "launch Claude"],
    [`cx --profile ${name}`, "launch Codex"],
  ];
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
      scannable({ headline: "Launch it with either agent.", evidence, lead: "Then:", actions }),
    );
  };
}

// --- del ---------------------------------------------------------------------------------------

/** Dependency order: the daemon holds the credential in memory and an unstoppable one throws before
 *  anything is deleted (a dry run takes the same refusal and otherwise sends no signal); the store
 *  slot goes in one atomic write, credential and mode together. Every removal goes through the
 *  facade, so a dry run names each file and slot key it would take. Shared with
 *  `agent uninstall`. */
export async function deleteProfileEverywhere(
  name: ProfileName,
  options: RemoveProfileOptions = {},
): Promise<void> {
  const { stopped } = await stopTrackedProxy(DAEMON_SIGKILL_GRACE_MS, name);
  // Anything short of CONFIRMED stopped aborts (a kill survivor, or a stop refused because the pid
  // could not be corroborated as ours): deleting the home under a possibly-live daemon would
  // corrupt what it is writing.
  if (!stopped) {
    throw new Error(
      `${profileLabel(name)}'s proxy daemon did not stop; retry, or stop it manually ` +
        `(\`${agentStopCommand(name)}\`) before deleting`,
    );
  }
  for (const agent of managedAgents()) agent.removeProfile(name, options);
  new CopilotEnvState().deleteProfile(name);
  new CopilotEnvConfig().deleteProfile(name);
  try {
    fs.rm(profileHome(name), { recursive: true, force: true });
  } catch (e) {
    // A lookup under a regular file where `profiles/` should be is ENOTDIR: nothing of the
    // profile's is there to remove.
    if (!isEnoentOrNotdir(e)) throw e;
  }
}

/** `agent profile <name> del`: a NAMED profile everywhere; the default is not deletable (the CLI
 *  refuses it before asking). */
export async function delProfile(name: ProfileName, dryRun: boolean): Promise<void> {
  const land = async (): Promise<Narration> => {
    // A foreign same-named settings-<name>.json or a hand-made [model_providers.copilot-env-<name>]
    // is not ours to delete unless the store or home says the profile was real.
    const existed =
      new CopilotEnvState().profileSlotStatus(name).exists ||
      profileHomeNames().includes(name) ||
      Object.hasOwn(new CopilotEnvConfig().read().profiles, name);
    if (!existed) {
      consola.info(`${profileLabel(name)} does not exist - nothing to delete.`);
      process.exitCode = 1;
      return () => {};
    }
    await deleteProfileEverywhere(name);
    return () =>
      consola.success(`Deleted ${profileLabel(name)} (credential, wiring, daemon home).`);
  };
  if (dryRun) await runDryRun(land);
  else (await land())();
}

// --- show, list --------------------------------------------------------------------------------

/** The daemon cell of `show` and the list. A direct profile has no daemon: "-", never a blank that
 *  reads as missing data. */
function daemonCell(daemon: ProxyStatus | null): string {
  if (daemon === null) return "-";
  if (daemon.up) return `up (port ${daemon.port})`;
  return "down";
}

/** One profile's row of the list, as key/value lines: the same words. */
export async function showProfile(profile: Profile): Promise<void> {
  if (profile !== null) assertKnownProfile(profile);
  const slot = new CopilotEnvState().readProfileSlot(profile);
  const daemon = daemonExpected(slot.mode) ? await proxyStatus(profile) : null;
  printWrapped(profileLabel(profile));
  printKeyValue("  mode", slot.mode ?? "incomplete");
  printKeyValue("  provider", credentialProvider(slot.credential) ?? "no credential");
  printKeyValue("  daemon", daemonCell(daemon));
}

/** A profile's daemon is expected on proxy, and under Direct too once an agy rides it. */
function daemonExpected(mode: ProfileMode | null): boolean {
  return mode === "proxy" || (mode === "direct" && antigravityInstalled());
}

/** `daemon` is null for a profile that expects none (daemonExpected). */
interface ProfileListRow {
  name: string;
  provider: string | null;
  mode: ProfileMode | null;
  daemon: ProxyStatus | null;
}

export function renderProfileTable(
  rows: ProfileListRow[],
  width: number | null = terminalWidth(),
  color = colorEnabled(),
): string {
  const status = (word: string): string => statusPaint(word, color);
  const cells = rows.map((r) => [
    r.name,
    status(r.mode ?? "incomplete"),
    status(r.provider ?? "no credential"),
    status(daemonCell(r.daemon)),
  ]);
  return formatTable(cells, {
    header: ["NAME", "MODE", "PROVIDER", "DAEMON"],
    indent: "     ",
    width,
    color,
  }).join("\n");
}

export async function listProfiles(): Promise<void> {
  const state = new CopilotEnvState();
  // The default is a profile too: a row as soon as its slot carries anything.
  const defaultSlot = state.readProfileSlot(null);
  const profiles: Profile[] = [
    ...(defaultSlot.mode !== null || defaultSlot.credential.kind !== "none" ? [null] : []),
    ...allProfileNames(),
  ];
  if (profiles.length === 0) {
    consola.info("No profiles yet. Create one: `agent profile <name> add --direct|--proxy`.");
  } else {
    // Concurrent probes: each can spend the full connect timeout on a wedged daemon, and paid
    // serially that would make the list crawl once a couple of profiles are down.
    const rows: ProfileListRow[] = await Promise.all(
      profiles.map(async (profile): Promise<ProfileListRow> => {
        const slot = state.readProfileSlot(profile);
        const daemon = daemonExpected(slot.mode) ? await proxyStatus(profile) : null;
        return {
          name: profile ?? DEFAULT_PROFILE_NAME,
          provider: credentialProvider(slot.credential),
          mode: slot.mode,
          daemon,
        };
      }),
    );
    // One message, so consola stamps one prefix instead of one per row.
    const hint = dim("   Launch one:  cl --profile <name>  /  cx --profile <name>");
    consola.info(
      `${rows.length} profile${rows.length === 1 ? "" : "s"}:\n\n${renderProfileTable(
        rows,
      )}\n\n${hint}\n`,
    );
  }
}

// --- sync --------------------------------------------------------------------------------------

function agentsNamed(agent: ManagedAgentId | null): AgentAdapter[] {
  return managedAgents().filter((adapter) => agent === null || adapter.id === agent);
}

/** The default's re-render, each agent through its own writer (configure_defaults.ts): the
 *  recorded mode, never a move. The Desktop reconcile rides on Claude's write. */
async function syncDefault(agent: ManagedAgentId | null): Promise<void> {
  const configure = { kind: "configure", mode: "auto" } as const;
  await ensureAuthenticated();
  const wanted = (id: ManagedAgentId): boolean => agent === null || agent === id;
  if (wanted("claude")) await runClaude(configure);
  if (wanted("codex")) await runCodex(configure);
  if (wanted("antigravity")) await runAntigravity(configure);
  // The default's Desktop entry rode on the write itself; the reconcile covers the named profiles.
  if (wanted("claude")) await reconcileClaudeDesktopWiring();
}

async function syncNamed(name: ProfileName, agents: readonly AgentAdapter[]): Promise<void> {
  const slot = new CopilotEnvState().readProfileSlot(name);
  if (slot.kind === "partial") throw new Error(partialSlotGap(name, slot));
  await wireProfileAgents(name, slot.mode, true, "stored", agents);
}

/** `agent profile [<name>] sync [--claude|--codex]`: the agent files from the recorded mode, one
 *  agent or both; a mode is set by `add` alone. */
export async function syncProfile(
  profile: Profile,
  agent: ManagedAgentId | null,
  dryRun: boolean,
): Promise<void> {
  if (profile === null) {
    const land = () => syncDefault(agent);
    if (dryRun) await runDryRun(land);
    else await land();
    return;
  }
  const agents = agentsNamed(agent);
  const land = () => syncNamed(profile, agents);
  if (dryRun) {
    await runDryRun(land);
    return;
  }
  await land();
  const only = agent === null ? "" : ` (${agents.map((adapter) => adapter.label).join(", ")} only)`;
  logger.log(`  ✓ Synced ${profileLabel(profile)}${only}.`);
}

/** Every NAMED profile from its slot, quiet and discovery-free (the launcher's hook); the
 *  default's re-render is `agent sync`'s, which counts it in. One broken profile never blocks the
 *  rest; the count of failures is the caller's exit code. */
export async function syncNamedProfiles(): Promise<{ synced: number; failed: number }> {
  let synced = 0;
  let failed = 0;
  const state = new CopilotEnvState();
  for (const name of state.profileNames()) {
    const slot = state.readProfileSlot(name);
    if (slot.kind !== "complete") continue;
    try {
      await wireManagedAgents(name, slot.mode, true, "stored");
      synced++;
    } catch (e) {
      failed++;
      logger.warn(caught(e, (message) => `could not sync ${profileLabel(name)}: ${message}`));
    }
  }
  // Cleanup only: the profile writes above landed their own entries, and the launcher hot path
  // never probes or discovers. Zero complete profiles still sweep.
  await reconcileClaudeDesktopWiring({ quiet: true });
  return { synced, failed };
}

/** `agent sync`: every profile's re-render. The default's is `profile sync`'s (each agent's own,
 *  the Desktop entry discovered); the named loop is the launcher's quiet hook and stays
 *  discovery-free, so the default is not folded into it. One landing for both phases, so a dry
 *  run plans the named files over the default's planned content and prints one plan. The
 *  default's failure is recorded, never a stop: the named sweep still runs, and the exit code says
 *  a profile did not land. */
export async function syncEveryProfile(dryRun: boolean): Promise<void> {
  const land = async (): Promise<Narration> => {
    const withDefault = new CopilotEnvState().readProfileSlot(null).kind === "complete";
    let defaultSynced = 0;
    if (withDefault) {
      try {
        await syncDefault(null);
        defaultSynced = 1;
      } catch (e) {
        logger.warn(caught(e, (message) => `could not sync the default profile: ${message}`));
        process.exitCode = 1;
      }
    }
    const named = await syncNamedProfiles();
    if (named.failed > 0) process.exitCode = 1;
    const synced = named.synced + defaultSynced;
    return () =>
      logger.log(
        `  ✓ Synced ${synced} profile${synced === 1 ? "" : "s"}${
          defaultSynced === 1 ? " (the default included)" : ""
        }.`,
      );
  };
  if (dryRun) await runDryRun(land);
  else (await land())();
}

// --- check -------------------------------------------------------------------------------------

/** Tails the `--check` provider report (src/agents/configure.ts) on stdout; it never touches the
 *  exit code. */
export function printClaudeDesktopCheck(): void {
  const { lines, fix } = renderClaudeDesktopStatus(claudeDesktopStatus());
  const [head, ...rest] = lines;
  printKeyValue("Claude Desktop", head ?? "");
  for (const line of rest) printWrapped(`  ${line}`);
  if (fix !== null) printWrapped(`  fix: ${fix}`);
}

/** The launcher contract, driven by the store slot. A missing or partial profile exits as "other"
 *  (never start a daemon): a partial slot is never launchable. */
function checkSlot(profile: Profile): void {
  const slot = new CopilotEnvState().readProfileSlot(profile);
  switch (slot.kind) {
    case "partial":
      if (profile === null) {
        printKeyValue(profileLabel(profile), slot.mode ?? "none");
        printWrapped(
          scannable({
            headline: "the default profile has no complete wiring yet.",
            lead: "Fix:",
            actions: [["agent init", "wire every agent"]],
          }),
        );
      } else {
        printWrapped(partialSlotGap(profile, slot));
      }
      process.exitCode = providerModeExitCode("other");
      return;
    case "complete":
      printKeyValue(profileLabel(profile), slot.mode);
      process.exitCode = providerModeExitCode(slot.mode);
      return;
    default:
      assertNever(slot);
  }
}

function modeDetail(mode: "direct" | "proxy" | "other" | "none"): string {
  switch (mode) {
    case "direct":
    case "proxy":
      return `${mode} (${MANAGED_MODE_DETAIL[mode]})`;
    case "other":
      return "other (a provider copilot-env does not manage)";
    case "none":
      return "none (not wired)";
    default:
      return assertNever(mode);
  }
}

/** One agent's file of a NAMED profile, read as the launcher reads it: `settings-<name>.json`, or
 *  `<name>.config.toml`'s selection into config.toml. The exit code is the provider-mode
 *  contract, as for the default's per-agent check. */
function checkNamedAgent(name: ProfileName, agent: ManagedAgentId): void {
  const port = Number(copilotApiResolvePort(name));
  switch (agent) {
    case "claude": {
      const path = settingsPathFor(resolveClaudeHome(), name);
      const status = inspectClaudeWiring(fs.readTextResult(path), port, name);
      printKeyValue("Claude provider mode", modeDetail(status.providerMode));
      printKeyValue(`settings-${name}.json`, path);
      process.exitCode = providerModeExitCode(status.providerMode);
      return;
    }
    case "codex": {
      const home = effectiveCodexHome();
      const profileToml = codexProfileConfigPath(home, name);
      const status = inspectCodexWiring(
        fs.readTextResult(codexConfigPath(home)),
        null,
        port,
        false,
        { profile: name, profileToml: fs.readTextResult(profileToml) },
      );
      printKeyValue("Codex provider mode", modeDetail(status.providerMode));
      printKeyValue(`${name}.config.toml`, profileToml);
      process.exitCode = providerModeExitCode(status.providerMode);
      return;
    }
    case "antigravity": {
      // One file for every profile; what is the profile's own is the environment `ag` composes.
      const path = antigravitySettingsPath();
      const status = inspectAntigravityWiring(fs.readTextResult(path));
      printKeyValue("Antigravity provider mode", modeDetail(status.providerMode));
      printKeyValue("settings.json", path);
      const env = antigravityGatewayEnv(name);
      printKeyValue(GATEWAY_URL_ENV, env?.[GATEWAY_URL_ENV] ?? "(no proxy key minted yet)");
      process.exitCode = providerModeExitCode(status.providerMode);
      return;
    }
    default:
      assertNever(agent);
  }
}

/** `agent profile [<name>] check [--claude|--codex]`: the recorded mode on the launcher exit-code
 *  contract, or one agent's own file (the default's Claude check adds the Desktop status). */
export async function checkProfile(profile: Profile, agent: ManagedAgentId | null): Promise<void> {
  if (agent === null) {
    checkSlot(profile);
    return;
  }
  if (profile !== null) {
    checkNamedAgent(profile, agent);
    return;
  }
  switch (agent) {
    case "claude":
      // The exit code stays the provider-mode contract; the Desktop status only prints.
      await runClaude({ kind: "check" });
      printClaudeDesktopCheck();
      return;
    case "codex":
      await runCodex({ kind: "check" });
      return;
    case "antigravity":
      await runAntigravity({ kind: "check" });
      return;
    default:
      assertNever(agent);
  }
}
