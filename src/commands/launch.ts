// The one implementation behind the cl/co/cx one-liners `agent profile env` emits on both
// platforms. The child env is composed here rather than inherited: the wiring step may have just
// moved a port or built the farm, and nothing refreshes the shell's env between wiring and exec
// inside one process.
//
// A child with inherited stdio rather than an execve-style replacement, which Windows has no form
// of: the agent's exit code (or 128+signal) passes through, and the parent's own exit still runs
// (the write-report flush, the scratch cleanup).
import { spawnSync } from "node:child_process";
import { constants } from "node:os";
import { resolveAgentCli } from "../agents/cli_install.ts";
import { runAntigravity, runClaude, runCodex } from "../agents/configure_defaults.ts";
import { wireManagedAgents, wireProfileAgents } from "../agents/profile_wiring.ts";
import {
  ANTIGRAVITY_RELAXED_FLAG,
  antigravityAdapter,
  antigravityLaunchEnv,
  GATEWAY_ENV_NAMES,
} from "../antigravity/config.ts";
import { BASE_URL_ENV, managedClaudeBaseUrl } from "../claude/config.ts";
import { resolveClaudeHome, settingsPathFor } from "../claude/paths.ts";
import { refreshCodexCatalogAndSync } from "../codex/catalog_reference.ts";
import { narrateCodexHome, resolveCodexHome } from "../codex/host.ts";
import { CopilotEnvState, type ProfileMode, partialSlotGap } from "../copilot_api/env_state.ts";
import {
  type Profile,
  type ProfileName,
  parseProfileFlag,
  parseProfileName,
} from "../copilot_api/profile.ts";
import { childEnv } from "../utils/command.ts";
import { caught, printWrappedToStderr } from "../utils/message.ts";
import { deferWriteReports, flushWriteReports } from "../utils/report_write.ts";
import type { ManagedEnvValue } from "../utils/shell_quote.ts";
import { runDryRun } from "./dry_run.ts";
import { proxyTokenDeps, resolveProxyToken } from "./proxy_token.ts";

/** Each name is also the command spawned. */
const LAUNCH_CLIS = ["claude", "codex", "copilot", "agy"] as const;

type LaunchCliName = (typeof LAUNCH_CLIS)[number];

export interface LaunchFlags {
  cli: string;
  args: string[];
  profile?: string;
  relaxed?: boolean;
}

/** Copilot's arm carries no profile: profiles wire Codex, Claude, and Antigravity, so a copilot
 *  profile launch is unrepresentable rather than silently ignored. */
export type LaunchAction =
  | { kind: "claude"; profile: Profile; relaxed: boolean; args: string[] }
  | { kind: "codex"; profile: Profile; relaxed: boolean; args: string[] }
  | { kind: "agy"; profile: Profile; relaxed: boolean; args: string[] }
  | { kind: "copilot"; relaxed: boolean; args: string[] };

type ClaudeLaunch = Extract<LaunchAction, { kind: "claude" }>;
type CodexLaunch = Extract<LaunchAction, { kind: "codex" }>;
type AntigravityLaunch = Extract<LaunchAction, { kind: "agy" }>;
type CopilotLaunch = Extract<LaunchAction, { kind: "copilot" }>;

export function parseLaunchAction(flags: LaunchFlags): LaunchAction {
  if (!(LAUNCH_CLIS as readonly string[]).includes(flags.cli)) {
    throw new Error(`unknown agent CLI '${flags.cli}' (expected claude | codex | copilot | agy)`);
  }
  const cli = flags.cli as LaunchCliName;
  const relaxed = Boolean(flags.relaxed);
  let profile = parseProfileFlag(flags.profile);
  let args = [...flags.args];
  // The one-line wrappers cannot split `cl --profile work ...`, so a LEADING pair is hoisted here
  // into the named profile; under a named verb the pair rides through to the agent CLI untouched.
  // co never hoists.
  if (cli !== "copilot" && profile === null && args[0] === "--profile" && args[1]) {
    profile = parseProfileName(args[1]);
    args = args.slice(2);
  }
  if (cli === "copilot") {
    if (profile !== null) {
      throw new Error("copilot takes no profile (profiles wire Codex, Claude, and Antigravity)");
    }
    return { kind: "copilot", relaxed, args };
  }
  return { kind: cli, profile, relaxed, args };
}

/** Pure data, so tests assert the composition without spawning an agent. */
export interface LaunchPlan {
  /** Resolved on PATH before anything is prepared (requireCli); the path found is what is spawned. */
  command: LaunchCliName;

  /** The managed flags first, the user's own after them. */
  args: string[];

  /** Laid over the inherited environment once `scrub` removed every casing of its names (childEnv). */
  env: Record<string, string>;

  /** Canonical UPPER-CASE names. */
  scrub: string[];
}

const CLAUDE_MANAGED_FLAGS = ["--permission-mode", "auto", "--enable-auto-mode"] as const;

/** Every inherited casing is scrubbed first: on Windows `Codex_Home` and `CODEX_HOME` would both
 *  reach the child and which one it reads is undefined (childEnv). The home is read AFTER
 *  the wiring step (resolveCodexHome): a proxy re-wire may have just built the farm, and a shell
 *  CODEX_HOME can never send Codex to a config other than the one copilot-env wrote. */
function pinCodexHome(plan: LaunchPlan): void {
  plan.scrub.push("CODEX_HOME");
  plan.env.CODEX_HOME = narrateCodexHome(resolveCodexHome());
}

function applyManagedEnv(plan: LaunchPlan, key: string, value: ManagedEnvValue): void {
  if (value === null) return;
  if ("unset" in value) plan.scrub.push(key);
  else plan.env[key] = value.value;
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

/** The default slot's recorded mode is the truth for every agent; the agent files are outputs. On
 *  a proxy or unrecorded default the proxy is ensured THEN the wiring re-synced, because a cold
 *  start may have moved the port: a fresh default (no recorded mode) lands EVERY agent
 *  (runAgentConfig's null-record rule), a recorded proxy re-renders the launching agent alone.
 *  Null = abort. */
async function wireDefaultProvider(
  agent: "claude" | "codex",
): Promise<ProfileMode | "none" | null> {
  const mode = new CopilotEnvState().readProfileSlot(null).mode ?? "none";
  if (mode === "proxy" || mode === "none") {
    if (!(await ensureProxyUp(null))) return null;
    await (agent === "claude"
      ? runClaude({ kind: "configure", mode: "proxy" })
      : runCodex({ kind: "configure", mode: "proxy" }));
  }
  return mode;
}

/** Antigravity's proxy is ensured under EVERY recorded mode (a Direct default still runs a daemon
 *  for it), then its wiring re-rendered so the port and key the environment carries are the ones
 *  the daemon just bound. Null = abort. */
async function wireAntigravityProvider(profile: Profile): Promise<boolean> {
  if (profile === null) {
    if (!(await ensureProxyUp(null))) return false;
    await runAntigravity({ kind: "configure", mode: "auto" }, { modelList: "reuse" });
    return true;
  }
  const slot = new CopilotEnvState().readProfileSlot(profile);
  if (slot.kind === "partial") throw new Error(partialSlotGap(profile, slot));
  if (!(await ensureProxyUp(profile))) return false;
  await wireProfileAgents(profile, slot.mode, true, "stored", [antigravityAdapter()], {
    modelList: "reuse",
  });
  return true;
}

/** The `cl --profile <name>` hook, run after the profile's daemon was ensured: every agent is
 *  re-rendered from the slot's pair (a Claude-only write could leave the two disagreeing), then the
 *  absolute path `claude --settings` gets. */
export async function writeProfileSettings(name: ProfileName, mode: ProfileMode): Promise<string> {
  await wireManagedAgents(name, mode, true, "stored", { modelList: "reuse" });
  return settingsPathFor(resolveClaudeHome(), name);
}

async function prepareClaudeLaunch(action: ClaudeLaunch): Promise<LaunchPlan | null> {
  const { relaxed } = action;
  const plan: LaunchPlan = {
    command: "claude",
    args: [],
    env: { CLAUDE_CODE_NO_FLICKER: "1" },
    scrub: [],
  };
  // IS_SANDBOX tells Claude it runs sandboxed, so skipping permission prompts is acceptable.
  if (relaxed) plan.env.IS_SANDBOX = "1";
  const flags = [...CLAUDE_MANAGED_FLAGS, ...(relaxed ? ["--dangerously-skip-permissions"] : [])];
  if (action.profile !== null) {
    const mode = await ensureProfileReady(action.profile);
    if (mode === null) return null;
    const settings = await writeProfileSettings(action.profile, mode);
    // The shell may carry the DEFAULT proxy's URL (from `agent profile env`), which would
    // override the profile's own env block.
    plan.scrub.push(BASE_URL_ENV);
    plan.args = ["--settings", settings, ...flags, ...action.args];
    return plan;
  }
  if ((await wireDefaultProvider("claude")) === null) return null;
  // Read AFTER the wiring step so a fresh proxy port is what gets exported.
  applyManagedEnv(plan, BASE_URL_ENV, managedClaudeBaseUrl(null));
  plan.args = [...flags, ...action.args];
  return plan;
}

async function prepareCodexLaunch(action: CodexLaunch): Promise<LaunchPlan | null> {
  const plan: LaunchPlan = { command: "codex", args: [], env: {}, scrub: [] };
  const flags = action.relaxed
    ? ["--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust"]
    : [];
  if (action.profile !== null) {
    const mode = await ensureProfileReady(action.profile);
    if (mode === null) return null;
    // After the daemon was ensured (a cold start may move its port), so this refresh bakes the
    // port the daemon actually bound. A failed refresh warns and launches with the existing
    // config.
    try {
      await wireManagedAgents(action.profile, mode, true, "stored", { modelList: "reuse" });
    } catch (e) {
      printWrappedToStderr(
        caught(
          e,
          (message) =>
            "agent profile launch: could not refresh the profile wiring; launching with the " +
            `existing config (${message}).`,
        ),
      );
    }
    // Read AFTER the sync: the home its write resolved is the one the child must open.
    pinCodexHome(plan);
    plan.args = ["--profile", action.profile, ...flags, ...action.args];
    return plan;
  }
  const mode = await wireDefaultProvider("codex");
  if (mode === null) return null;
  // Read AFTER the wiring step: a proxy re-wire may have just built the farm.
  pinCodexHome(plan);
  // Codex parses `model_catalog_json` at startup, so a catalog an upgraded codex rejects must be
  // regenerated BEFORE it starts: a direct launch refreshes here first. The proxy launch
  // refreshed inside ensureProxyUp's print step.
  if (mode === "direct") await refreshCodexCatalogAndSync("direct");
  plan.args = [...flags, ...action.args];
  return plan;
}

/** The user's real agy start: the six gateway variables laid over the environment after the
 *  daemon is up, every inherited spelling of them scrubbed first so a shell export for the default
 *  cannot answer for a named profile. */
async function prepareAntigravityLaunch(action: AntigravityLaunch): Promise<LaunchPlan | null> {
  if (!(await wireAntigravityProvider(action.profile))) return null;
  return {
    command: "agy",
    args: [...(action.relaxed ? [ANTIGRAVITY_RELAXED_FLAG] : []), ...action.args],
    env: antigravityLaunchEnv(action.profile),
    scrub: [...GATEWAY_ENV_NAMES],
  };
}

function copilotLaunchPlan(action: CopilotLaunch): LaunchPlan {
  return {
    command: "copilot",
    args: [
      "--autopilot",
      "--enable-reasoning-summaries",
      "--experimental",
      ...(action.relaxed ? ["--allow-all"] : []),
      ...action.args,
    ],
    env: {},
    scrub: [],
  };
}

/** Null = abort with exit 1; the failing step already narrated on stderr. */
export async function prepareLaunch(action: LaunchAction): Promise<LaunchPlan | null> {
  switch (action.kind) {
    case "claude":
      return prepareClaudeLaunch(action);
    case "codex":
      return prepareCodexLaunch(action);
    case "agy":
      return prepareAntigravityLaunch(action);
    case "copilot":
      return copilotLaunchPlan(action);
  }
}

function spawnAgentCli(plan: LaunchPlan, file: string): number {
  // biome-ignore-start lint/plugin/no_unbounded_child_spawn: the agent CLI runs for the user with the terminal handed over
  const result = spawnSync(file, plan.args, {
    stdio: "inherit",
    env: childEnv({
      extra: plan.env,
      omit: (upper) => plan.scrub.includes(upper),
    }),
  });
  // biome-ignore-end lint/plugin/no_unbounded_child_spawn: the suppression ends with the launch
  if (result.error) throw result.error;
  if (result.status !== null) return result.status;
  const signalNumber = result.signal ? constants.signals[result.signal] : undefined;
  return signalNumber === undefined ? 1 : 128 + signalNumber;
}

/** Before anything is prepared, real or dry run alike; the path found is the one spawned. */
function requireCli(cli: LaunchAction["kind"]): string {
  const look = resolveAgentCli(cli);
  if (look.kind === "absent") {
    throw new Error(
      `'${cli}' is not installed. Run 'agent shell --clis' to install the agent CLIs.`,
    );
  }
  if (look.kind === "npm-shim") throw new Error(look.note);
  return look.path;
}

/** process.exitCode, never process.exit, so pending stderr writes flush. A dry run prepares the
 *  launch (the wiring it lands is the plan) and says what it would spawn instead of spawning it. */
export async function runLaunch(action: LaunchAction, dryRun = false): Promise<void> {
  // The one preparation (the refusal, the wiring, the plan); only what happens to the plan differs.
  const prepare = async (): Promise<{ plan: LaunchPlan; file: string } | null> => {
    const file = requireCli(action.kind);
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
      const { plan } = prepared;
      printWrappedToStderr(
        `Would launch ${[plan.command, ...plan.args].join(" ")} with ${
          Object.keys(plan.env).length
        } managed env var(s) set and ${plan.scrub.length} scrubbed.`,
      );
    });
    return;
  }
  // The wiring writes are named AFTER the agent hands the terminal back, not into a screen it is
  // about to clear. A signal that kills this process while the agent runs loses them: a signal
  // listener would keep the launcher alive past a signal aimed at it alone for as long as the agent
  // ignores the same signal.
  deferWriteReports();
  try {
    const prepared = await prepare();
    if (prepared === null) return;
    process.exitCode = spawnAgentCli(prepared.plan, prepared.file);
  } finally {
    flushWriteReports();
  }
}
