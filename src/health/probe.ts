// I/O fact-gathering for `agent health`. Each scope gathers ONLY the facts it needs; the
// `runtime` scope stays minimal (no shell or CLI probes), though the tracked-pid check still
// spawns `ps`/PowerShell. Store, config, and file reads are direct calls against the isolated
// home tests seed; the spawns, the network, the clock, and the agent homes are the ProbeDeps seams
// (probe_deps.ts).
import { join } from "node:path";
import { AutoupdateState, effectiveUpdateCooldownDays } from "../autoupdate/state.ts";
import { Credential } from "../copilot/auth/credential.ts";
import { AGENT_CLIS } from "../harness/cli/clis.ts";
import type { Harness, HarnessId } from "../harness/harness.ts";
import { harnessByCli, harnessesEnabledBy, launcherNamesFor } from "../harness/registry.ts";
import {
  type DirectWiring,
  harnessIntegrationId,
  renderDirectWiring,
  resolveHarnessDirectWiring,
} from "../harness/wiring/direct.ts";
import {
  defaultSetupNeedsProxy,
  type HarnessHomes,
  proxyUnusedEverywhere,
} from "../harness/wiring/routes.ts";
import { assertNever } from "../lib/errors/assert.ts";
import { errMessage } from "../lib/errors/error.ts";
import * as fs from "../lib/fs/facade.ts";
import { readTextOrNull } from "../lib/fs/facade.ts";
import { pidAlive } from "../lib/os/pid.ts";
import { isStandaloneBinary, PROJECT_ROOT } from "../lib/self/root.ts";
import { packageVersion } from "../lib/self/version.ts";
import { idleTimeoutMs } from "../proxy/daemon/idle_watchdog.ts";
import { persistedInferenceMs } from "../proxy/daemon/inference_activity.ts";
import {
  PROXY_VERSION_ENV,
  readProjectConfig,
  resolveMinimumReleaseAgeSeconds,
} from "../proxy/float/policy.ts";
import { floatedProxyEntry, readResolvedVersionRecord } from "../proxy/float/record.ts";
import { installedProxyVersion, proxyVersionBoundsStatus } from "../proxy/float/version.ts";
import { expectedProxyPort, proxyLoopbackOrigin } from "../proxy/port.ts";
import { ProxyConfig } from "../proxy/proxy_config.ts";
import { CopilotEnvRunState, type CopilotEnvRunStateData } from "../proxy/run_state.ts";
import { hasMarker, MARKER } from "../shell/integration.ts";
import { CopilotEnvConfig } from "../store/env_config.ts";
import {
  type AuthProvider,
  CopilotEnvState,
  credentialProvider,
  type ProfileMode,
  storedCredentialKind,
} from "../store/env_state.ts";
import { CopilotApiPaths, profileHomeExists, resolveRootHome } from "../store/paths.ts";
import type { Profile, ProfileName } from "../store/profile.ts";
import { AGENT_HEALTH, harnessHomes } from "./agents/registry.ts";
import {
  type AuthFacts,
  type BakedCredentialFreshness,
  type BakedIdentity,
  type BootstrapFacts,
  classifyPortState,
  type DaemonProbed,
  type DefaultRuntimeTarget,
  type DirectAuthFacts,
  type HealthFacts,
  type NamedRuntimeTarget,
  type OwnIdentityFacts,
  type ProfileAuthFacts,
  type ProfileSlotFacts,
  type ProxyFacts,
  type RuntimeTarget,
  type RuntimeTargetCommon,
  runtimePathsView,
  type ShellFacts,
  type ShellFileFact,
  type WiringCredential,
} from "./facts.ts";
import { defaultProbeDeps, type ProbeDeps } from "./probe_deps.ts";
import {
  AUTH_SCOPES,
  agentLiveScopes,
  agentScopes,
  BOOTSTRAP_SCOPES,
  type HealthScope,
  RUNTIME_SCOPES,
  SETUP_SCOPES,
} from "./types.ts";

/** The credential the run's Direct wiring resolves; readRunCredential explains its fields. */
interface RunCredential {
  provider: AuthProvider | null;
  storedToken: boolean;
  ghUser: string | null;
  mode: ProfileMode | null;
  slotExists: boolean;
}

/** A named profile's store slot view (never tokens): ONE profileSlotStatus() call snapshots the
 *  whole slot, so consumers pairing its fields can never see a torn combination under a
 *  concurrent credential write. */
function profileSlotFacts(name: ProfileName): ProfileSlotFacts {
  const { exists, slot } = new CopilotEnvState().profileSlotStatus(name);
  return {
    exists,
    provider: credentialProvider(slot.credential),
    mode: slot.mode,
    storedToken: slot.credential.kind === "stored",
    ghUser: slot.credential.kind === "gh-cli" ? slot.credential.ghUser : null,
  };
}

/** Named profiles: name -> recorded provider + mode (never tokens). Swept via profileNames() (the
 *  store's validated, sorted view), never the raw record: its keys are a trust boundary, and only
 *  profileNames() mints the brand. */
function authProfiles(): Record<ProfileName, ProfileAuthFacts> {
  const store = new CopilotEnvState();
  const profiles: Record<ProfileName, ProfileAuthFacts> = {};
  for (const name of store.profileNames()) {
    const slot = store.readProfileSlot(name);
    profiles[name] = { provider: credentialProvider(slot.credential), mode: slot.mode };
  }
  return profiles;
}

/** AuthFacts carries a slot's gh verdict flattened (its keys are the health JSON's); null is a
 *  credential gh never backs. */
function ghResolutionFacts(
  gh: DirectAuthFacts | null,
): Pick<
  AuthFacts,
  "ghAuthenticated" | "ghUser" | "ghActiveLogin" | "ghCommand" | "ghDetail" | "ghAuthUnproven"
> {
  if (gh === null) return { ghAuthenticated: false };
  const account = {
    ...(gh.ghUser == null ? {} : { ghUser: gh.ghUser }),
    ...(gh.ghActiveLogin == null ? {} : { ghActiveLogin: gh.ghActiveLogin }),
  };
  switch (gh.kind) {
    case "found":
      return { ghAuthenticated: true, ...account, ghCommand: gh.ghCommand };
    case "absent":
      return {
        ghAuthenticated: false,
        ...account,
        ...(gh.command === null ? {} : { ghDetail: gh.ghDetail }),
      };
    case "unproven":
      return {
        ghAuthenticated: false,
        ...account,
        ...(gh.command === null ? {} : { ghDetail: gh.ghDetail }),
        ghAuthUnproven: true,
      };
    default:
      return assertNever(gh);
  }
}

/** Same predicate as bin/agent's freshness gate: node_modules at least as new as bun.lock. */
function nodeModulesFresh(): boolean {
  try {
    const lock = fs.stat(join(PROJECT_ROOT, "bun.lock")).mtimeMs;
    const modules = fs.stat(join(PROJECT_ROOT, "node_modules")).mtimeMs;
    return modules >= lock;
  } catch {
    return false;
  }
}

/** The default store pair, or the narrowed profile's own slot (named profiles never fall back).
 *  `mode` is the named slot's recorded mode; the default run leaves it null and judges from the
 *  agents' own wiring instead of the recorded default mode (recordDefaultMode). `slotExists` false
 *  is a named profile whose store WAS read and holds no slot (never an unproven empty; an
 *  unreadable store propagates, profileHomeNames' strict stance). */
function readRunCredential(profile: Profile): RunCredential {
  if (profile === null) {
    const store = new CopilotEnvState().read();
    return {
      provider: store.authProvider,
      storedToken: store.githubToken !== null,
      ghUser: store.ghUser,
      mode: null,
      slotExists: true,
    };
  }
  const slot = profileSlotFacts(profile);
  return {
    provider: slot.provider,
    storedToken: slot.storedToken,
    ghUser: slot.ghUser,
    mode: slot.mode,
    slotExists: slot.exists,
  };
}

// --- orchestration ----------------------------------------------------------

/**
 * READ-ONLY: nothing here writes a file or reserves a port. `state` is the caller's ONE run-state
 * read for the target (proxyStatus's rule: pid and port from the same snapshot, so a concurrent
 * start/stop cannot pair one daemon's pid with another's port), and the port given is expectedProxyPort
 * over it, so the no-recorded-port case costs no second read and a Direct slot scans no candidate.
 */
function snapshotTarget(
  profile: Profile,
  deps: ProbeDeps,
  state: CopilotEnvRunStateData,
  port: number | null,
  proxyExpected: boolean,
): RuntimeTargetCommon {
  // The observer's persisted `.activity.json` mark; our own reach/identity GET probes are not inference
  // POSTs, so health observing the proxy never moves these numbers.
  const lastRequestMs = persistedInferenceMs(profile);
  return {
    proxyExpected,
    port,
    portPersisted: state.port !== undefined,
    paths: runtimePathsView(new CopilotApiPaths(profile)),
    watchdog: {
      autoStart: new CopilotEnvConfig().autoStartEnabled(),
      idleTimeoutMs: idleTimeoutMs(),
      lastEnsureAt: state.lastEnsureAt ?? null,
      lastRequestMs: lastRequestMs > 0 ? lastRequestMs : null,
      now: deps.now(),
    },
  };
}

async function interrogateDaemon(
  scope: HealthScope,
  deps: ProbeDeps,
  port: number,
  trackedPid: number | null,
  proxyExpected: boolean,
): Promise<DaemonProbed> {
  // proxyLoopbackOrigin, matching portListening: a localhost probe reads DOWN on Windows while
  // the proxy is up.
  const probeUrl = `${proxyLoopbackOrigin(port)}/`;
  // The pid identity is three-state (deps.classifyTrackedPid): "no tracked pid" is a genuine
  // "no", but a FAILED scan is "unknown", carried as pidScanUnproven beside the pidTracked
  // flatten so a broken `ps` renders as "could not verify" instead of a confident verdict.
  const [reachable, pidClass] = await Promise.all([
    deps.reach(probeUrl, 2000),
    trackedPid === null
      ? Promise.resolve<"yes" | "no" | "unknown">("no")
      : deps.classifyTrackedPid(trackedPid),
  ]);
  const pidTracked = pidClass === "yes";
  // The identity probe (an extra local request) runs only in the full/proxy scopes, never the
  // fast `runtime` probe scope, and only when something is reachable AND this target's setup
  // routes through the port: with every agent direct, nothing we manage talks to whatever
  // answers, so its identity is never grounds for a misroute warning.
  const identityConfirmed =
    BOOTSTRAP_SCOPES.includes(scope) && reachable && proxyExpected
      ? await deps.proxyIdentity(probeUrl, 2000)
      : null;
  return {
    kind: "probed",
    reachable,
    trackedPid,
    pidTracked,
    ...(pidClass === "unknown" ? { pidScanUnproven: true as const } : {}),
    pidAlive: trackedPid !== null && pidAlive(trackedPid),
    identityConfirmed,
    portState: classifyPortState({ proxyExpected, reachable, pidTracked, identityConfirmed }),
  };
}

/** Always interrogated, with the configured default port as the fallback. */
async function gatherDefaultTarget(
  scope: HealthScope,
  run: ProbeRun,
): Promise<DefaultRuntimeTarget> {
  const { deps } = run;
  const state = CopilotEnvRunState.forProfile(null).read();
  const port = expectedProxyPort(null, state);
  // When nothing in the default setup routes to the local daemon (every agent direct AND
  // Claude's base URL not aimed at it), a down proxy must not read as a runtime failure.
  const proxyExpected = defaultSetupNeedsProxy({
    homes: harnessHomes(deps, run.managed),
    expectedPort: port,
    harnesses: run.managed,
  });
  return {
    profile: null,
    ...snapshotTarget(null, deps, state, port, proxyExpected),
    port,
    probe: await interrogateDaemon(scope, deps, port, state.pid ?? null, proxyExpected),
  };
}

/** The daemon is interrogated only when a proxy is expected, the home exists, AND the port is
 *  persisted, on that recorded port: a DIRECT profile has no daemon, a homeless proxy slot has no
 *  persisted port, and an unpersisted candidate port is never probed. */
function namedProbeDecision(
  proxyExpected: boolean,
  homeExists: boolean,
  recorded: number | undefined,
): { kind: "probe"; port: number } | { kind: "skipped"; why: string } {
  if (!proxyExpected)
    return { kind: "skipped", why: "no daemon expected (not a proxy-mode target)" };
  if (!homeExists) return { kind: "skipped", why: "no daemon home on disk" };
  if (recorded === undefined) return { kind: "skipped", why: "no persisted port on this host" };
  return { kind: "probe", port: recorded };
}

/**
 * `proxyExpected` derives from the slot's recorded mode, or, with no slot but a home, is assumed
 * (a homed daemon may be running, and a daemon past its start records its port in run state).
 */
async function gatherNamedTarget(
  name: ProfileName,
  scope: HealthScope,
  deps: ProbeDeps,
): Promise<NamedRuntimeTarget> {
  const slot = profileSlotFacts(name);
  const homeExists = profileHomeExists(name);
  const proxyExpected = slot.mode === "proxy" || (homeExists && !slot.exists);
  const state = CopilotEnvRunState.forProfile(name).read();
  const decision = namedProbeDecision(proxyExpected, homeExists, state.port);
  return {
    profile: name,
    slot,
    homeExists,
    ...snapshotTarget(name, deps, state, expectedProxyPort(name, state), proxyExpected),
    probe:
      decision.kind === "probe"
        ? await interrogateDaemon(scope, deps, decision.port, state.pid ?? null, proxyExpected)
        : decision,
  };
}

/**
 * One health run's shared state: the addressed profile, the seams, and the reads several jobs
 * consult, each made at most once per run. The gh probes run asynchronously, so each ~5s
 * `gh auth token` call overlaps the other probes instead of serializing into the health timeout.
 */
export class ProbeRun {
  readonly profile: Profile;

  readonly deps: ProbeDeps;

  /** The harnesses this run reports on (managedHarnesses), read once for every gather. */
  readonly managed: readonly Harness[];

  private wiringPortCache: number | null | undefined;

  private readonly directAuthCache = new Map<string | null, Promise<DirectAuthFacts>>();

  private activeLoginCache: Promise<string | null> | undefined;

  private credentialCache: RunCredential | undefined;

  constructor(profile: Profile, deps: ProbeDeps) {
    this.profile = profile;
    this.deps = deps;
    this.managed = managedHarnesses();
  }

  /** The addressed target's resolved port (READ-ONLY: a named profile's reservation is peeked,
   *  never made), null when it expects none. Lazy and cached: only the scopes that inspect wiring
   *  resolve it, so a runtime/auth run never computes a named profile's candidate port at all. */
  wiringPort(): number | null {
    if (this.wiringPortCache === undefined) this.wiringPortCache = expectedProxyPort(this.profile);
    return this.wiringPortCache;
  }

  /** gh auth backs BOTH agents' direct mode: probed at most once per run AND per pinned account.
   *  Jobs addressing the same account await the same promise. */
  sharedDirectAuth(ghUser: string | null): Promise<DirectAuthFacts> {
    let probe = this.directAuthCache.get(ghUser);
    if (probe === undefined) {
      probe = this.deps.directAuth(ghUser);
      this.directAuthCache.set(ghUser, probe);
    }
    return probe;
  }

  /** The account an AUTO gh-cli slot follows right now, for the report's naming: probed once per
   *  run, only when some auto gh-cli slot is actually being judged. */
  sharedActiveLogin(): Promise<string | null> {
    this.activeLoginCache ??= this.deps.ghActiveLogin();
    return this.activeLoginCache;
  }

  /** The auth verdict, plus the followed account's name on an AUTO slot (a pinned slot already
   *  names itself via ghUser). */
  async slotGhFacts(ghUser: string | null): Promise<DirectAuthFacts> {
    if (ghUser !== null) return await this.sharedDirectAuth(ghUser);
    // Both spawns start before either is awaited: two timing-out gh calls cost one 5s budget,
    // not two back to back.
    const [directAuth, activeLogin] = await Promise.all([
      this.sharedDirectAuth(null),
      this.sharedActiveLogin(),
    ]);
    return activeLogin === null ? directAuth : { ...directAuth, ghActiveLogin: activeLogin };
  }

  /** The credential the run's Direct wiring resolves (readRunCredential): one store read, cached;
   *  several jobs consult it. */
  runCredential(): RunCredential {
    this.credentialCache ??= readRunCredential(this.profile);
    return this.credentialCache;
  }

  /** The (~5s) gh probe is skipped, and Direct reported as "uses token", only when the config is
   *  `managed` (execs `agent auth --get`, or `agent profile <name> auth --get`) AND the credential
   *  classifies as a stored token; gh-cli means a live gh probe. Classification is
   *  storedCredentialKind() (env_state.ts): a leftover token with no provider is "none", so no gh
   *  probe (no implicit fallback) and Direct never reads green. A static shape asks the store
   *  nothing: the value is in the config, so no gh is needed whatever the store says. Shared by
   *  the Codex and Claude jobs. */
  async directAuthFor(
    credential: WiringCredential,
  ): Promise<{ directAuth: DirectAuthFacts; noGhNeeded: boolean }> {
    // Reported as the unprobed `{"command":null,"authenticated":false}` row. The auth VERDICT never
    // reads it: directAuthVerdict (agents/shared.ts) judges a gh-cli provider only, which probes.
    const noProbe: DirectAuthFacts = { kind: "absent", command: null };
    if (credential === "static") return { directAuth: noProbe, noGhNeeded: true };
    const managed = credential === "command";
    const { provider, storedToken, ghUser } = this.runCredential();
    switch (storedCredentialKind(provider, storedToken)) {
      case "stored":
        return { directAuth: noProbe, noGhNeeded: managed };
      case "gh-cli":
        return { directAuth: await this.slotGhFacts(ghUser), noGhNeeded: false };
      case "none":
        return { directAuth: noProbe, noGhNeeded: false };
    }
  }

  /** A static wiring holds the credential itself, so the store is consulted for ONE thing only:
   *  whether the baked value is what a rewire would bake now: the slot's stored token VALUE
   *  (direct) or the profile daemon's minted API key (proxy), compared and never reported. A store
   *  or daemon home that cannot answer reads "unchecked", never a failure of the agent check (the
   *  value in the config is what the agent uses) and never "fresh". */
  bakedFreshness(mode: "direct" | "proxy", baked: string | null): BakedCredentialFreshness {
    if (baked === null) return "unchecked";
    try {
      let expected: string | null;
      if (mode === "proxy") {
        expected = ProxyConfig.forProfile(this.profile).apiKey();
      } else {
        const credential = new Credential(undefined, this.profile).read();
        expected = credential.kind === "stored" ? credential.token : null;
      }
      if (expected === null) return "unchecked";
      return expected === baked ? "fresh" : "stale";
    } catch {
      return "unchecked";
    }
  }

  /** The freshness fact of a static wiring, in the mode it bakes for; nothing for the other shapes
   *  (the command shape resolves at runtime, so there is no baked value to compare). `baked` is
   *  read for the static shape alone, so no other shape pays for the parse. */
  bakedCredentialFacts(
    wiring: { credential: WiringCredential | null; providerMode: string },
    baked: () => string | null,
  ): { bakedCredential?: BakedCredentialFreshness } {
    if (wiring.credential !== "static") return {};
    const mode = wiring.providerMode === "direct" ? "direct" : "proxy";
    return { bakedCredential: this.bakedFreshness(mode, baked()) };
  }

  /** One harness's Direct file against the slot (BakedIdentity): `baked` reads the file's own
   *  header set once the wiring is Direct, and the expectation is the accessor's view of the
   *  slot's rendered pair (harnessDirectWiring); off Direct, or with no rendered pair, nothing
   *  is judged. A static wiring resolves nothing at request time, so a slot that cannot be read
   *  leaves it unjudged (bakedFreshness's tolerance); the command shape keeps the strict read,
   *  since its requests depend on that store. */
  bakedIdentityFacts(
    harness: HarnessId,
    wiring: { providerMode: string; credential: WiringCredential | null },
    baked: () => string | null,
  ): { identity: BakedIdentity } {
    if (wiring.providerMode !== "direct") return { identity: { kind: "unjudged" } };
    let rendered: DirectWiring | null;
    try {
      rendered = renderDirectWiring(this.profile);
    } catch (e) {
      if (wiring.credential !== "static") throw e;
      return { identity: { kind: "unjudged" } };
    }
    if (rendered === null) return { identity: { kind: "unjudged" } };
    return {
      identity: {
        kind: "judged",
        baked: baked(),
        expected: harnessIntegrationId(rendered, harness),
      },
    };
  }

  /** What a re-render would resolve as an own-User-Agent harness's identity
   *  (resolveHarnessDirectWiring: the first header-formed id the credential accepts under that
   *  User-Agent, on the slot's rendered pair), probed with the file's own `token` and keeping the
   *  id it bakes when Copilot does not answer, against that id. Judged when `direct` (the wiring
   *  is Direct, or a Direct record left no table); unjudged with no token to probe with, no
   *  rendered pair (a slot never probed), or a store this static wiring cannot read
   *  (bakedFreshness's tolerance). */
  async ownIdentityFacts(
    harness: HarnessId,
    direct: boolean,
    token: string | null,
    baked: string | null,
  ): Promise<OwnIdentityFacts> {
    const unjudged: OwnIdentityFacts = { identity: { kind: "unjudged" }, refusal: null };
    if (!direct || token === null) return unjudged;
    let rendered: DirectWiring | null;
    try {
      rendered = renderDirectWiring(this.profile);
    } catch {
      return unjudged;
    }
    if (rendered === null) return unjudged;
    const resolved = await resolveHarnessDirectWiring(rendered, harness, token, { keeps: baked });
    if (resolved.kind === "refused") return { ...unjudged, refusal: resolved.refusal };
    if (resolved.kind === "fallback") {
      return { identity: { kind: "unverified", baked }, refusal: null };
    }
    return {
      identity: { kind: "judged", baked, expected: resolved.wiring.directIntegrationId },
      refusal: null,
    };
  }

  /** The store facts the checks frame a credential miss with. A static wiring omits the provider:
   *  it resolves nothing at request time, so an unreadable store must not fail its agent check. A
   *  named profile's recorded mode stays whatever the shape: the slot DEFINES the profile, and an
   *  interrupted `profile <name> add` (slot flipped, agents not yet rewritten) must never read
   *  green. */
  storeFacts(credential: WiringCredential | null): {
    provider?: AuthProvider | null;
    expectedMode?: ProfileMode | null;
  } {
    return {
      ...(credential === "static" ? {} : { provider: this.runCredential().provider }),
      ...(this.profile === null ? {} : { expectedMode: this.runCredential().mode }),
    };
  }
}

async function gatherRuntime(run: ProbeRun, scope: HealthScope, facts: HealthFacts): Promise<void> {
  const target: RuntimeTarget =
    run.profile === null
      ? await gatherDefaultTarget(scope, run)
      : await gatherNamedTarget(run.profile, scope, run.deps);
  facts.runtimes = [target];
}

function bootstrapFacts(standalone: boolean): BootstrapFacts {
  return {
    cliVersion: packageVersion(),
    runtimeVersion: process.versions.bun,
    runtimePath: process.execPath,
    // A compiled binary embeds its dependencies: no node_modules to judge.
    nodeModules: standalone
      ? null
      : {
          present: fs.exists(join(PROJECT_ROOT, "node_modules")),
          fresh: nodeModulesFresh(),
        },
  };
}

/** What the float resolved, and the version that would actually RUN, in the daemon entry's own
 *  precedence: the float's install tree, else the range package.json pins, read off the installed
 *  copy in node_modules. Judging bounds on anything else (a record whose tree is gone) would grade
 *  a copy the daemon never loads. */
function floatedProxyFacts(rootHome: string): Pick<ProxyFacts, "resolved" | "version"> {
  const record = readResolvedVersionRecord(rootHome);
  // The float's own verifier: the install tree is the version that runs, so health never calls
  // installed a tree the daemon could not run from, and never hides one the record outran (a
  // record alone, its tree gone, is recorded and not installed).
  const floated = floatedProxyEntry(rootHome);
  if (floated !== null) {
    const resolvedAtMs = record?.resolvedAtMs ?? 0;
    return {
      resolved: { version: floated.version, resolvedAtMs, installed: true },
      version: floated.version,
    };
  }
  const version = installedProxyVersion(PROJECT_ROOT);
  if (record === null) return { resolved: null, version };
  return { resolved: { ...record, installed: false }, version };
}

/** An env pin is per-invocation intent and forces the normal path; a stored `daemon.version` pin
 *  does NOT, since the config only matters once an agent is wired to the proxy again.
 *  proxyFacts reports a skipped float instead of a stale one. */
export function proxyFloatSkips(homes?: HarnessHomes, harnesses?: readonly Harness[]): boolean {
  const envPinned = Boolean(process.env[PROXY_VERSION_ENV]?.trim());
  return !envPinned && proxyUnusedEverywhere({ homes, harnesses });
}

function proxyFacts(run: ProbeRun, standalone: boolean): ProxyFacts {
  const { resolved, version } = floatedProxyFacts(resolveRootHome());
  // A bad COPILOT_API_MIN_RELEASE_AGE / cooldown setting must not crash health.
  let cooldownSeconds: number | null = null;
  try {
    cooldownSeconds = resolveMinimumReleaseAgeSeconds();
  } catch {
    cooldownSeconds = null;
  }
  // Reading copilot-env.config can throw on a malformed/missing file; that becomes a
  // proxy-check failure rather than crashing the whole report. The exemption uses the
  // float's OWN skip predicate (not the runtime checks' looser both-direct read) so health
  // and the float can never disagree about whether the bounds are enforced.
  const floatSkips = proxyFloatSkips(harnessHomes(run.deps, run.managed), run.managed);
  const common = { version, cooldownSeconds, floatSkips, resolved, standalone };
  try {
    const bounds = proxyVersionBoundsStatus(version, readProjectConfig());
    return { ...common, bounds, configError: null };
  } catch (e) {
    return { ...common, bounds: null, configError: errMessage(e) };
  }
}

async function gatherBootstrap(run: ProbeRun, facts: HealthFacts): Promise<void> {
  const standalone = isStandaloneBinary();
  facts.bootstrap = bootstrapFacts(standalone);
  facts.proxy = proxyFacts(run, standalone);
}

async function gatherAuth(run: ProbeRun, facts: HealthFacts): Promise<void> {
  const profile = run.profile;
  // gh is a credential ONLY when storedCredentialKind() says gh-cli (no implicit fallback);
  // reuses the shared (cached) gh probe, so no extra spawn. A named profile's line is its
  // own slot alone (runCredential's one snapshot); it never falls back to the default
  // credential.
  const credential = run.runCredential();
  const gh =
    storedCredentialKind(credential.provider, credential.storedToken) === "gh-cli"
      ? await run.slotGhFacts(credential.ghUser)
      : null;
  const resolution = {
    storedToken: credential.storedToken,
    ...ghResolutionFacts(gh),
  };
  if (profile === null) {
    facts.auth = {
      profile,
      ...resolution,
      provider: credential.provider,
      profiles: authProfiles(),
      // The `identity` config key; null when unset or `auto` (src/store/env_config.ts).
      pinnedIntegrationId: new CopilotEnvConfig().pinnedIntegrationId(null),
      harnessIntegrationIds: managedPins(null, run.managed),
    };
    return;
  }
  facts.auth = {
    profile,
    ...resolution,
    slot: credential.slotExists ? { provider: credential.provider, mode: credential.mode } : null,
    harnessIntegrationIds: managedPins(profile, run.managed),
  };
}

/** The harnesses `agent health` reports on, by the `<id>.enabled` keys on one degraded store
 *  read: the selection degrades on its own (an unreadable store manages every agent), whatever a
 *  strict read elsewhere in the run does. */
export function managedHarnesses(): Harness[] {
  const config = new CopilotEnvConfig();
  return harnessesEnabledBy((keys) => config.harnessesEnabledDegraded(keys));
}

/** The per-harness identity pins of `profile`, the managed harnesses' alone: a pin on an agent
 *  that is off waits with it. */
function managedPins(profile: Profile, managed: readonly Harness[]): Record<string, string> {
  const pins = new CopilotEnvState().readHarnessIdentities(profile);
  return Object.fromEntries(
    managed.flatMap((harness) => {
      const pin = pins[harness.id];
      return pin === undefined ? [] : [[harness.id, pin]];
    }),
  );
}

/** Resolving shell targets shells out to PowerShell on Windows and can throw; degrade to "no
 *  targets" rather than crashing the diagnostic, but MARKED (targetsUnproven), so the empty
 *  census renders "could not check", never a confident "not wired". */
function shellFacts(deps: ProbeDeps, managed: readonly Harness[]): ShellFacts {
  let targets: string[] = [];
  let targetsUnproven = false;
  try {
    targets = deps.shellTargets();
  } catch {
    targetsUnproven = true;
  }
  const files: ShellFileFact[] = targets.map((path) => {
    const content = readTextOrNull(path);
    return { path, hasIntegration: content !== null && hasMarker(content, MARKER) };
  });
  return {
    files,
    integrationWired: files.some((f) => f.hasIntegration),
    // The `shell.launchers` config key (see ShellFacts).
    launchersWired: new CopilotEnvConfig().launchersEnabled(),
    launcherNames: launcherNamesFor(managed, "/"),
    ...(targetsUnproven ? { targetsUnproven: true as const } : {}),
  };
}

async function gatherSetup(run: ProbeRun, facts: HealthFacts): Promise<void> {
  facts.shell = shellFacts(run.deps, run.managed);
  // The managed agents' CLIs and the Copilot CLI (no harness): an agent that is off has no row.
  const managed = new Set(run.managed.map((harness) => harness.id));
  facts.clis = AGENT_CLIS.filter((c) => {
    const harness = harnessByCli(c.command);
    return harness === null || managed.has(harness.id);
  }).map((c) => ({
    command: c.command,
    name: c.name,
    look: run.deps.commandLook(c.command),
  }));
  facts.autoupdate = {
    ...new AutoupdateState().read(),
    enabled: new CopilotEnvConfig().autoUpdateEnabled(),
    cooldownDays: effectiveUpdateCooldownDays(),
  };
}

/** Every agent's gather under its scopes (agents.ts), and, under `--live`, its smoke prompt against
 *  its CONFIGURED home (a named profile's narrowing routes it through that profile's wiring), only
 *  in the agent-focused scopes and only when asked for (a slow live model call). */
function agentJobs(
  run: ProbeRun,
  scope: HealthScope,
  facts: HealthFacts,
  live: boolean,
): Promise<void>[] {
  const jobs: Promise<void>[] = [];
  const liveFacts: NonNullable<HealthFacts["live"]> = {};
  // An agent that is off gets no rows: nothing of it is gathered, and each agent's checks place
  // rows for gathered facts alone.
  for (const { id } of run.managed) {
    const agent = AGENT_HEALTH[id];
    if (agentScopes(id).includes(scope)) jobs.push(agent.gather(run, scope, facts));
    if (!live || !agentLiveScopes(id).includes(scope)) continue;
    facts.live = liveFacts;
    jobs.push(
      (async () => {
        const facts = await run.deps.agents[id].live(run.profile);
        liveFacts[id] = agent.judgeLive?.(facts, run.profile) ?? facts;
      })(),
    );
  }
  return jobs;
}

/** `opts.profile` narrows the run to ONE named profile: its runtime target, its credential slot,
 *  and its per-agent wiring. The account-wide fact groups (bootstrap, proxy package,
 *  shell/CLI/tool setup, autoupdate, the agents' account-wide extras) are not gathered at all, so they cannot leak
 *  into a narrowed report. With no profile the run is the default's: its own daemon alone, as a
 *  named profile's run is its daemon alone (`agent health` gathers every profile's run itself). */
export async function gatherFacts(
  scope: HealthScope,
  opts: { live?: boolean; profile?: Profile } = {},
  overrides?: Partial<ProbeDeps>,
): Promise<HealthFacts> {
  const run = new ProbeRun(opts.profile ?? null, { ...defaultProbeDeps(), ...overrides });
  const profile = run.profile;
  const facts: HealthFacts = { profile };
  const jobs: Promise<void>[] = [];
  if (RUNTIME_SCOPES.includes(scope)) jobs.push(gatherRuntime(run, scope, facts));
  if (profile === null && BOOTSTRAP_SCOPES.includes(scope)) jobs.push(gatherBootstrap(run, facts));
  jobs.push(...agentJobs(run, scope, facts, Boolean(opts.live)));
  if (AUTH_SCOPES.includes(scope)) jobs.push(gatherAuth(run, facts));
  if (profile === null && SETUP_SCOPES.includes(scope)) jobs.push(gatherSetup(run, facts));
  await Promise.all(jobs);
  return facts;
}
