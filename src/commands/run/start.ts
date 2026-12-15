// `agent start` and `agent profile [<name>] start`: the proxy daemon's launch, its probes, and
// what it says; the launch pipeline itself is src/proxy/launch.ts.
import { type Command, Option } from "commander";
import { consola } from "consola";
import { type PreflightOptions, runPreflight } from "../../autoupdate/preflight.ts";
import { Credential, credentialSourceLabel } from "../../copilot/auth/credential.ts";
import {
  enabledHarnesses,
  harnessByCli,
  managedLaunchers,
  profileLaunchers,
} from "../../harness/registry.ts";
import { codexUserAgent } from "../../harness/wiring/direct_user_agent.ts";
import * as fs from "../../lib/fs/facade.ts";
import type { Fetch } from "../../lib/net/fetch.ts";
import { PROJECT_ROOT } from "../../lib/self/root.ts";
import { colorEnabled, paintFor, statusPaint } from "../../lib/terminal/ansi.ts";
import { createStderrLogger, withConsolaOnStderr } from "../../lib/terminal/logger.ts";
import { caught, scannable } from "../../lib/terminal/message.ts";
import { formatTable } from "../../lib/terminal/table.ts";
import { terminalWidth } from "../../lib/terminal/wrap.ts";
import { formatDuration } from "../../lib/time/time.ts";
import { idleTimeoutMs } from "../../proxy/daemon/idle_watchdog.ts";
import { proxyStatus, recordHeartbeat } from "../../proxy/daemon.ts";
import type { CopilotApiEntry } from "../../proxy/float/entry.ts";
import { ensureProxyFloor, entryProxyVersion, previewProxyFloor } from "../../proxy/float/floor.ts";
import type { ProxyFloatDeps } from "../../proxy/float/policy.ts";
import { PROXY_PACKAGE_NAME } from "../../proxy/float/version.ts";
import {
  awaitReadiness,
  discloseDeviceIdWrite,
  isIdempotentNoOp,
  resolveStartPort,
  spawnConfiguredDaemon,
  withStartLock,
} from "../../proxy/launch.ts";
import {
  type CleanupAction,
  cleanupExistingProxies,
  planCleanup,
} from "../../proxy/launch_cleanup.ts";
import {
  type LaunchToken,
  readLaunchToken,
  resolveLaunchCredential,
} from "../../proxy/launch_credential.ts";
import { syncCatalogAfterStart } from "../../proxy/model_aliases.ts";
import { daemonPolicy } from "../../proxy/port.ts";
import { applyDefaultConfig, ProxyConfig } from "../../proxy/proxy_config.ts";
import { CopilotEnvRunState } from "../../proxy/run_state.ts";
import { CopilotEnvConfig, configSetCommand } from "../../store/env_config.ts";
import { assertProfileSlot } from "../../store/env_state.ts";
import { CopilotApiPaths } from "../../store/paths.ts";
import {
  agentStartCommand,
  agentStopCommand,
  type Profile,
  type ProfileName,
  parseProfileFlag,
} from "../../store/profile.ts";
import { runDryRun } from "../dry_run.ts";
import { DRY_RUN_HELP, HELP_GROUPS, type Opts } from "../registration.ts";
import type { ProfileVerbContext } from "../wire/profile.ts";

/** The named profile's launch line for the box, none with no managed harness to launch: the
 *  launchers while the shell defines them (`shell.launchers`), else the verb they stand for. */
function profileLaunchLine(profile: ProfileName): string[] {
  const commands = new CopilotEnvConfig().launchersEnabled()
    ? profileLaunchers(profile).map(({ command }) => `\`${command}\``)
    : enabledHarnesses().map((harness) => `\`agent profile ${profile} launch ${harness.cli}\``);
  if (commands.length === 0) return [];
  return [`  • Launch an agent under this profile:  ${commands.join(" / ")}`];
}

/** The managed agents' own CLIs, which run under the default's wiring once the shell evaluated
 *  `agent profile env`: "`claude` / `codex`"; empty with none managed. */
function directClis(): string {
  return enabledHarnesses()
    .map((harness) => `\`${harness.cli}\``)
    .join(" / ");
}

/** The managed plain launchers with their agents, for the box: "`cl` (Claude) / `co` (Copilot)". */
function launchHints(): string {
  return managedLaunchers()
    .filter((launcher) => !launcher.relaxed)
    .map((launcher) => `\`${launcher.name}\` (${harnessByCli(launcher.cli)?.label ?? "Copilot"})`)
    .join(" / ");
}

/** `--check` is the proxy resolver's probe and rides with no launch flag (the CLI refuses the pair,
 *  Commander's conflicts), so the two shapes are two arms. */
export type StartFlags =
  | {
      /** Exit 0 if the proxy is running, else 1. */
      check: true;

      /** The daemon's profile; unset is the default profile. */
      profile?: string;
    }
  | {
      /** The launch, never the probe. */
      check?: false;

      /** Print the launch's landings up to the spawn (previewLaunch) and land nothing. */
      dryRun?: boolean;

      /** Use this port and fail if it is busy; always a (re)launch, never the managed no-op. */
      port?: number;

      /** Start a fresh daemon even if one is healthy; never the managed no-op. */
      force?: boolean;

      /** The daemon's profile; unset is the default profile. */
      profile?: string;
    };

export type StartAction =
  | { kind: "check"; profile: Profile }
  | { kind: "launch"; dryRun: boolean; force: boolean; port?: number; profile: Profile };

/** Each flag shape is one action; the profile name is parsed first, so a bad name reports itself. */
export function parseStartAction(flags: StartFlags): StartAction {
  const profile: Profile = parseProfileFlag(flags.profile);
  if (flags.check) return { kind: "check", profile };
  return {
    kind: "launch",
    dryRun: Boolean(flags.dryRun),
    force: Boolean(flags.force),
    port: flags.port,
    profile,
  };
}

/** Constructed once per launch and passed down, so every step reads the same config cursor. */
interface LaunchContext {
  profile: Profile;
  paths: CopilotApiPaths;
  config: ProxyConfig;
  envConfig: CopilotEnvConfig;
  state: CopilotEnvRunState;
  logFile: string;
}

/** Per planCleanup action: a clear lands (the live cleanup's own store write), a stop is listed, a leave is warned. */
const PREVIEW_ROLE: Record<CleanupAction["kind"], "clear" | "stop" | "leave"> = {
  "stop-tracked": "stop",
  "clear-tracking": "clear",
  "stop-holder": "stop",
  "leave-holder": "leave",
  "stop-orphan": "stop",
};

/** The launch's landings up to its spawn, in the real start's order, on the dry run's overlay: the
 *  run and daemon directories, the projected configuration (a config.json the real start refuses
 *  to rewrite refuses the preview too), the tracking the cleanup would clear, the port, and the
 *  credential resolution (the token judged under the daemon's identity, the pair landed in the
 *  slot: a rejected token is the same refusal). Their rows are the plan. planCleanup is the live
 *  cleanup's decision source; the signals it would send and the spawn land no file, so each is
 *  said in one line. A new CleanupAction kind without a PREVIEW_ROLE row does not compile. */
async function previewLaunch(
  action: { force: boolean; port?: number },
  ctx: LaunchContext,
): Promise<void> {
  const { profile, paths, envConfig, state, logFile } = ctx;
  // The launch's own gate, first here as it is first in the real run: no credential is the same
  // refusal, and the spawn line names the source the daemon would run with.
  const launch = readLaunchToken(profile);
  const source = credentialSourceLabel(new Credential(undefined, profile).read());
  fs.mkdir(paths.runDir);
  // The floor gate precedes even the managed no-op in the real start, so a proxy below the floor
  // refuses the preview the same way.
  await previewProxyFloor();
  if (isIdempotentNoOp(action, envConfig)) {
    const status = await proxyStatus(profile);
    if (status.up) {
      reportStartNoOp(status.port, profile);
      return;
    }
  }
  fs.mkdir(paths.home);
  applyDefaultConfig(profile, paths, envConfig);
  // The cleanup runs before the port is validated in the real start, so its signals are said here,
  // where a refused port still leaves them in the preview.
  const plan = await planCleanup(paths.home, profile, state);
  const pids = (role: "stop" | "leave", paint = (text: string): string => text): string =>
    plan
      .filter((step) => PREVIEW_ROLE[step.kind] === role)
      .map((step) => `pid ${paint(String(step.pid))}`)
      .join(", ");
  if (plan.some((step) => PREVIEW_ROLE[step.kind] === "clear")) {
    state.set(daemonPolicy(profile).releasesPortOnStop ? { pid: null, port: null } : { pid: null });
  }
  const stops = pids("stop");
  if (stops !== "") consola.info(`Would stop the proxy processes in the way first (${stops}).`);
  const left = pids("leave", paintFor(colorEnabled()).cyan);
  if (left !== "") {
    consola.warn(
      scannable({
        headline: `Would leave the daemon.lock holder alone (${left}).`,
        evidence: [
          "not identifiable as our daemon from this host",
          "the launch blocked by the held lock",
        ],
      }),
    );
  }
  const port = await resolveStartPort(action.port, false, profile, false, envConfig);
  const { copilotHost } = await resolveLaunchCredential(profile, launch, envConfig, {
    userAgent: codexUserAgent(),
  });
  // The real launch records the port it took before anything wires from it (a launcher's config
  // reads copilotApiResolvePort), so the plan records it too; the pid beside it is minted at spawn.
  state.set({ port });
  discloseDeviceIdWrite();
  consola.info(
    `Would spawn the proxy daemon on port ${port} with the ${source} credential, its requests ` +
      `sent to ${copilotHost}, its log at ${logFile}.`,
  );
}

/** A manual start is a keep-alive against the idle watchdog, hence the heartbeat. */
function reportStartNoOp(port: number, profile: Profile): void {
  recordHeartbeat(profile);
  consola.success(`Proxy already running on port ${port} - leaving it up.`);
  // "[start:noop]" is an external contract: CI's lifecycle smoke keys its managed-no-op gate on
  // this token.
  consola.info("[start:noop]");
  consola.info(
    `Run \`${agentStartCommand(
      profile,
    )} --force\` to launch a fresh daemon (e.g. after a credential or config change).`,
  );
}

/** The heartbeat keeps a freshly started, quiet proxy from reading as idle before its first
 *  request. The auto-stop is said out loud because a manual `start` arms the same watchdog and the
 *  proxy will exit on its own. */
function reportManagedLifecycle(profile: Profile): void {
  recordHeartbeat(profile);
  // idle-timeout 0 never arms a timer, so auto-stop is promised only when a window is in effect.
  const idleMs = idleTimeoutMs();
  if (idleMs > 0) {
    consola.info(
      `Managed lifecycle on: auto-stops after ${formatDuration(idleMs)} idle ` +
        `(\`${configSetCommand("daemon.idle-timeout", "0")}\` disables auto-stop; ` +
        `\`${configSetCommand("daemon.auto-start", "false")}\` keeps it up).`,
    );
  } else {
    consola.info(
      "Managed lifecycle on (daemon.auto-start); idle auto-stop disabled (daemon.idle-timeout 0) -- " +
        "the proxy stays up until `agent stop`.",
    );
  }
}

/** The summary's first line, consola-decorated; the table rows go through console.log: consola
 *  would put its icon in front of the first row and read a hard-split path chunk as markup. The
 *  publish-date lookup goes through the float's fetch seam, so a test's offline float stays
 *  offline through the summary. */
async function proxyLine(entry: CopilotApiEntry, fetchLike: Fetch): Promise<string> {
  if (entry.kind === "file") return `   Proxy: ${entry.path} (COPILOT_API_ENTRY)`;
  const version = entryProxyVersion(entry);
  if (version === null) return `   Proxy: ${PROXY_PACKAGE_NAME} (version unknown)`;
  let published = "";
  try {
    const res = await fetchLike(`https://registry.npmjs.org/${PROXY_PACKAGE_NAME}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(3000),
    });
    if (res.ok) {
      const body = (await res.json()) as { time?: Record<string, string> };
      const ts = body.time?.[version];
      if (ts) {
        published = ` (published ${ts.slice(0, 10)})`;
      }
    }
  } catch {
    // offline or slow registry: the version alone is still useful
  }
  return `   Proxy: ${PROXY_PACKAGE_NAME} ${version}${published}`;
}

/** The label column stays put; a value column too wide for the terminal (a path) splits at its
 *  own edge. */
export function renderStartSummary(
  summary: ReadonlyArray<readonly [label: string, value: string]>,
  width: number | null = terminalWidth(),
  color = colorEnabled(),
): string {
  return formatTable(
    summary.map(([label, value]) => [`${label}:`, value]),
    {
      indent: "   ",
      wrap: [false, "hard"],
      width,
      color,
    },
  ).join("\n");
}

/** The proxy line and the path block print back to back, so their lines never interleave with
 *  other output. */
async function reportStartSummary(
  profile: Profile,
  live: { pid: number; port: number },
  paths: CopilotApiPaths,
  logFile: string,
  entry: CopilotApiEntry,
  fetchLike: Fetch,
): Promise<void> {
  consola.info(await proxyLine(entry, fetchLike));
  console.log(
    renderStartSummary([
      ["Logs", logFile],
      ["PID", String(live.pid)],
      ["Port", String(live.port)],
      ["SQLite", paths.sqliteDb],
      ["Install root", PROJECT_ROOT],
    ]),
  );
  // The default box is an output contract.
  consola.log("");
  consola.box(
    profile === null
      ? [
          "Next steps",
          "",
          `  • Launch an agent:  ${launchHints()}`,
          ...(directClis() === "" ? [] : [`    ...or run ${directClis()} directly.`]),
          `  • Enable those launchers:  \`${configSetCommand("shell.launchers", "true")}\``,
          "  • `agent cost` reports proxy usage  ·  `agent stop` stops the proxy.",
        ].join("\n")
      : [
          "Next steps",
          "",
          ...profileLaunchLine(profile),
          `  • \`${agentStopCommand(
            profile,
          )}\` stops this daemon (\`agent stop --all\` stops every one).`,
        ].join("\n"),
  );
}

/** The exit code is the contract: every machine caller (the proxy resolver, the launchers) discards
 *  the output and reads only it. */
async function reportCheckProbe(profile: Profile): Promise<void> {
  const status = await proxyStatus(profile);
  if (status.up) {
    consola.success(`proxy is ${statusPaint("running", colorEnabled())} on port ${status.port}`);
  } else {
    consola.info(`proxy is ${statusPaint("not running", colorEnabled())}`);
  }
  process.exitCode = status.up ? 0 : 1;
}

/** Injectable so a test can hand runPreflight hermetic state and lock paths. */
export type PreflightRunner = (opts: PreflightOptions) => Promise<void>;

/**
 * Runs inside the start lock because PROJECT_ROOT names the `current` link (src/lib/self/root.ts): a
 * daemon spawned after the flip would run the new release's preloads under this binary's launch
 * logic. Best-effort by contract: a failed check or update is a stderr warning, never a failed
 * `start`, and consola rides stderr for this scope so the installer's narration cannot reach stdout.
 *
 *   spawn this turn's daemon -> preflight may flip `current` -> lock released -> waiting starts spawn
 *
 * A waiter that already loaded the OLD binary spawns through the NEW `current`: an accepted one-launch skew.
 */
async function selfUpdatePreflight(preflight: PreflightRunner): Promise<void> {
  await withConsolaOnStderr(async () => {
    try {
      await preflight({ nowMs: Date.now() });
    } catch (e) {
      createStderrLogger().warn(caught(e, (message) => `autoupdate preflight error: ${message}`));
    }
  });
}

/** `floatDeps` are the proxy float's seams (the registry fetch, the installer), for the tests. */
export async function runStart(
  action: StartAction,
  preflight: PreflightRunner = runPreflight,
  floatDeps: ProxyFloatDeps = {},
): Promise<void> {
  const profile = action.profile;
  // First, on both arms: a named profile hard-fails and never falls back, so a typo'd name is
  // refused before a probe answers "not running" for a daemon that never existed, or a launch
  // makes a half-created daemon home behind its refusal.
  if (profile !== null) assertProfileSlot(profile);
  if (action.kind === "check") {
    await reportCheckProbe(profile);
    return;
  }
  /** Resolved together so paths and stores can never disagree. */
  const launchContext = (): LaunchContext => {
    const paths = new CopilotApiPaths(profile);
    return {
      profile,
      paths,
      config: ProxyConfig.forProfile(profile),
      envConfig: new CopilotEnvConfig(),
      state: CopilotEnvRunState.forProfile(profile),
      logFile: paths.logFile,
    };
  };

  if (action.dryRun) {
    // Under a collecting dry run already (proxy-token's, a launcher's) the plan is the caller's;
    // a bare `start --dry-run` collects its own, so its landings (the port, the credential pair)
    // record instead of writing.
    const preview = (): Promise<void> => previewLaunch(action, launchContext());
    if (fs.dryRunActive()) await preview();
    else await runDryRun(preview);
    return;
  }

  // The refusal is the FIRST thing a launch does (readLaunchToken): before the start lock, any
  // directory, the cleanup of the running daemon, the port probe, or a spawn. A `--force` with no
  // credential would otherwise stop the daemon and then refuse, leaving the user worse off than
  // before the command.
  const launch = readLaunchToken(profile);

  await withStartLock(async () => {
    try {
      await launchUnderLock(action, profile, launchContext, launch, floatDeps);
    } finally {
      // On every exit path: a failed launch still gets its daily check, and its error passes
      // through.
      await selfUpdatePreflight(preflight);
    }
  });
}

async function launchUnderLock(
  action: { force: boolean; port?: number },
  profile: Profile,
  launchContext: () => LaunchContext,
  launch: LaunchToken,
  floatDeps: ProxyFloatDeps,
): Promise<void> {
  const ctx = launchContext();
  const paths = ctx.paths;
  fs.mkdir(paths.runDir);
  // Inside the start lock: the gate rewrites the shared daemon config and re-warms the float's
  // cache, so two concurrent starts must not run it over each other. The spawn below runs the
  // entry it judged.
  let entry = await ensureProxyFloor(floatDeps);

  if (isIdempotentNoOp(action, ctx.envConfig)) {
    const status = await proxyStatus(profile);
    if (status.up) {
      reportStartNoOp(status.port, profile);
      return;
    }
  }

  fs.mkdir(paths.home);
  applyDefaultConfig(profile, ctx.paths, ctx.envConfig);
  const cleanup = await cleanupExistingProxies(profile, ctx.state);
  // The gate ran ahead of the cleanup (fail-closed before any running daemon is disturbed), so a
  // float that found that daemon running kept the previous tree in place. With it stopped, the
  // gate runs once more: the refused float left no stage behind, so this pass is a reinstall from
  // the per-version cache plus the swap, and one start lands the update.
  if (cleanup.stopped) entry = await ensureProxyFloor(floatDeps);

  const port = await resolveStartPort(action.port, true, profile, true, ctx.envConfig);
  const { credential, copilotHost } = await resolveLaunchCredential(
    profile,
    launch,
    ctx.envConfig,
    {
      // The daemon sends the codex User-Agent the agent configs bake, so it is probed under it.
      userAgent: codexUserAgent(),
    },
  );
  const spawned = spawnConfiguredDaemon({
    port,
    logFile: ctx.logFile,
    profile,
    paths,
    credential,
    copilotHost,
    entry,
    config: ctx.envConfig,
  });
  const live = await awaitReadiness({
    pid: spawned.pid,
    port,
    logFile: ctx.logFile,
    profile,
    pinnedPort: action.port,
    state: ctx.state,
    relaunch: spawned.relaunch,
    config: ctx.envConfig,
  });

  if (spawned.idleWatchdog) {
    reportManagedLifecycle(profile);
  }
  await syncCatalogAfterStart(ctx, live.port);
  await reportStartSummary(profile, live, paths, ctx.logFile, entry, floatDeps.fetchLike ?? fetch);
}

// --- the flags the alias and the verb share, in one wording ---------------------------------------

function parsePort(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value = String(raw);
  if (!/^\d+$/.test(value)) {
    throw new Error(`--port expects a whole number (got '${value}')`);
  }
  const port = Number.parseInt(value, 10);
  if (port < 1 || port > 65535) {
    throw new Error(`--port must be between 1 and 65535 (got ${port})`);
  }
  return port;
}

function addStartOptions(cmd: Command): Command {
  return cmd
    .option("--dry-run", DRY_RUN_HELP)
    .option("--port <port>", "Use this port; fail if it is busy.")
    .addOption(
      new Option("--check", "Exit 0 if the proxy is running, else 1.").conflicts([
        "dryRun",
        "port",
        "force",
      ]),
    )
    .option("--force", "Start a fresh daemon even if one is healthy.");
}

function startAction(opts: Opts, profile: string | undefined): Promise<void> {
  const flags: StartFlags = opts.check
    ? { check: true, profile }
    : {
        dryRun: Boolean(opts.dryRun),
        port: parsePort(opts.port),
        force: Boolean(opts.force),
        profile,
      };
  return runStart(parseStartAction(flags));
}

export function registerStartVerb({
  rawProfile,
  verb,
  refuseStrayWords,
}: ProfileVerbContext): void {
  const profile = rawProfile ?? undefined;
  addStartOptions(
    verb(
      HELP_GROUPS.run,
      "start",
      "Start its proxy daemon in the background",
      "Start this profile's proxy daemon in the background and return. " +
        "A named profile runs its own daemon on its own port and credential.",
    ),
  ).action((opts: Opts, cmd: Command) => {
    refuseStrayWords(cmd, "start");
    return startAction(opts, profile);
  });
}

/** `agent start`: the default's `agent profile start`, as its own command. */
export function registerStartCommand(program: Command): void {
  addStartOptions(
    program
      .command("start")
      .helpGroup(HELP_GROUPS.run)
      .summary("Start the default profile's proxy daemon")
      .description(
        "Start the default profile's proxy daemon in the background and return. " +
          "Named profile: `agent profile <name> start`.",
      ),
  ).action((opts: Opts) => startAction(opts, undefined));
}
