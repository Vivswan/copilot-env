import { describe } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { directHelperCommand } from "../../src/harness/claude/config.ts";
import { defaultSetupNeedsProxy } from "../../src/harness/wiring/routes.ts";
import { checkClaude } from "../../src/health/agents/claude.ts";
import type { CodexFacts } from "../../src/health/agents/codex.ts";
import { checkCodex } from "../../src/health/agents/codex.ts";
import {
  buildHealthJson,
  exitCodeFor,
  filterByScope,
  worstStatus,
} from "../../src/health/aggregate.ts";
import {
  checkAuth,
  checkAutoupdate,
  checkCli,
  checkLaunchers,
  checkNodeModules,
  checkProxyPackage,
  checkProxyResolved,
  checkRuntime,
  checkRuntimeWatchdog,
  checkShellIntegration,
  evaluateAll,
} from "../../src/health/checks.ts";
import {
  type AuthFacts,
  type BootstrapFacts,
  type CodexHostFacts,
  classifyPortState,
  type DaemonProbed,
  type DefaultRuntimeTarget,
  type HealthFacts,
  type PortState,
  type ProxyFacts,
  type WatchdogFacts,
} from "../../src/health/facts.ts";
import { gatherFacts, proxyFloatSkips } from "../../src/health/probe.ts";
import { agentProbeDepsFor, type ProbeDeps } from "../../src/health/probe_deps.ts";
import { renderReport } from "../../src/health/report.ts";
import type { CheckId, CheckResult, CheckStatus, HealthScope } from "../../src/health/types.ts";
import type { CommandLook } from "../../src/lib/os/command.ts";
import {
  markInference,
  resetInferenceActivityForTests,
} from "../../src/proxy/daemon/inference_activity.ts";
import { CopilotEnvConfig } from "../../src/store/env_config.ts";
import { CopilotEnvState } from "../../src/store/env_state.ts";
import { parseProfileName } from "../../src/store/profile.ts";
import {
  type ClaudeSettingsOptions,
  type CodexConfigTomlOptions,
  writeAntigravityEnv,
  writeClaudeSettings,
  writeCodexConfigToml,
  writeGrokWiring,
  writeOpencodeWiring,
  writeRunState,
} from "../helpers/agent_files.ts";
import { withColumns } from "../helpers/columns.ts";
import { envSnapshot, isolateProxyHome } from "../helpers/env.ts";
import { offlineProbeDeps } from "../helpers/fakes/probe_deps.ts";
import { captureChannels } from "../helpers/output.ts";
import { expect, removeDir, tempDir, test } from "../helpers/testing.ts";
import { agentDeps, probeOf, runIdentity, runOrphan, runPid, runPort } from "./probe_fixture.ts";

// --- fixtures ---------------------------------------------------------------

function result(id: CheckId, status: CheckStatus, scopes: HealthScope[]): CheckResult {
  const base = { id, label: String(id), group: "runtime" as const, profile: null, scopes };
  return status === "ok"
    ? { ...base, status, detail: "" }
    : { ...base, status, detail: "", fix: "fix-hint" };
}

// PortState is always derived through the probe's own classifier, so a fixture can never carry a
// torn ownership verdict.
interface TargetOverrides {
  proxyExpected?: boolean;
  port?: number;
  portPersisted?: boolean;
  reachable?: boolean;
  trackedPid?: number | null;
  pidTracked?: boolean;
  pidAlive?: boolean;
  identityConfirmed?: boolean | null;
  watchdog?: WatchdogFacts;
}

function probedFrom(proxyExpected: boolean, o: TargetOverrides): DaemonProbed {
  const raw = {
    reachable: o.reachable ?? true,
    trackedPid: o.trackedPid === undefined ? 1234 : o.trackedPid,
    pidTracked: o.pidTracked ?? true,
    pidAlive: o.pidAlive ?? true,
    identityConfirmed: o.identityConfirmed === undefined ? true : o.identityConfirmed,
  };
  return { kind: "probed", ...raw, portState: classifyPortState({ proxyExpected, ...raw }) };
}

function defaultTarget(overrides: TargetOverrides = {}): DefaultRuntimeTarget {
  const proxyExpected = overrides.proxyExpected ?? true;
  return {
    profile: null,
    proxyExpected,
    port: overrides.port ?? 4141,
    portPersisted: overrides.portPersisted ?? true,
    probe: probedFrom(proxyExpected, overrides),
    paths: {
      home: "/h",
      configFile: "/h/config.json",
      runDir: "/h/.run/x",
      stateFile: "/h/.run/x/.state.json",
      logFile: "/h/.run/x/.log",
      sqliteDb: "/h/.run/x/db.sqlite",
    },
    watchdog: overrides.watchdog ?? {
      autoStart: false,
      idleTimeoutMs: 3_600_000,
      lastEnsureAt: null,
      lastRequestMs: null,
      now: 1_000_000_000,
    },
  };
}

const BOOTSTRAP_OK: BootstrapFacts = {
  cliVersion: "3.1.0",
  runtimeVersion: "1.4.2",
  runtimePath: "/opt/bun",
  nodeModules: { present: true, fresh: true },
};

const CODEX_UNCONFIGURED: CodexFacts = {
  home: "/c",
  configExists: false,
  providerSelected: false,
  providerMode: "none",
  modelProvider: null,
  baseUrl: null,
  baseUrlMatches: false,
  envKeyMatches: false,
  providerWired: false,
  credential: "none",
  envFilePresent: false,
  envKeyInDotenv: false,
  envKeyInEnviron: false,
  tokenAvailable: false,
  directAuth: { kind: "absent", command: null },
  directUsesToken: false,
  identity: { kind: "unjudged" },
  directNeedsNoGh: false,
  otherReason: null,
};

const CODEX_HOST_UNSUPPORTED: CodexHostFacts = {
  supported: false,
  hostHome: "/h/.codex/hosts/box",
  exists: false,
  wired: false,
  probeError: null,
  active: false,
  enabled: false,
};

// --- aggregate --------------------------------------------------------------

test("aggregate: filterByScope, worstStatus, and exitCodeFor over one check list", () => {
  const all = [
    result("runtime.port", "ok", ["full", "proxy", "runtime"]),
    result("setup.shell", "warn", ["full", "setup"]),
    result("setup.codex", "ok", ["full", "setup", "codex"]),
    result("bootstrap.runtime", "ok", ["full", "proxy"]),
  ];
  const ids = (scope: HealthScope) => filterByScope(all, scope).map((r) => r.id);
  expect(ids("runtime")).toEqual(["runtime.port"]);
  expect(ids("setup")).toEqual(["setup.shell", "setup.codex"]);
  expect(ids("codex")).toEqual(["setup.codex"]);
  expect(ids("proxy")).toEqual(["runtime.port", "bootstrap.runtime"]);
  expect(ids("full")).toEqual(["runtime.port", "setup.shell", "setup.codex", "bootstrap.runtime"]);

  // Severity ranks fail > warn > ok wherever the fail sits; only a fail moves the exit code.
  const failing = [...all.slice(0, 2), result("runtime.pid", "fail", ["full"]), ...all.slice(2)];
  expect(worstStatus([])).toBe("ok");
  expect(worstStatus(all)).toBe("warn");
  expect(worstStatus(failing)).toBe("fail");
  expect(exitCodeFor([])).toBe(0);
  expect(exitCodeFor(all)).toBe(0);
  expect(exitCodeFor(failing)).toBe(1);
});

test("buildHealthJson exposes scope/ok/status/exitCode/checks with ok === no-fail", () => {
  const okJson = buildHealthJson("full", [result("runtime.port", "warn", ["full"])]);
  expect(okJson).toMatchObject({ scope: "full", ok: true, status: "warn", exitCode: 0 });
  expect(okJson.checks).toHaveLength(1);
  expect(okJson.checks[0]?.fix).toBe("fix-hint");
  expect(
    buildHealthJson("full", [result("runtime.port", "ok", ["full"])]).checks[0]?.fix,
  ).toBeUndefined();
  // The top-level profile is the run's narrowing; each check names its own target, environment checks null.
  expect(okJson.profile).toBeNull();
  expect(okJson.checks[0]?.profile).toBeNull();

  const failJson = buildHealthJson("runtime", [result("runtime.port", "fail", ["runtime"])]);
  expect(failJson).toMatchObject({ ok: false, status: "fail", exitCode: 1 });
});

// --- proxy version checks -------------------------------------------------

/** checkProxyPackage over in-bounds facts with `facts` laid over them. */
function proxyPackageWith(facts: Partial<ProxyFacts>): CheckResult {
  return checkProxyPackage({
    version: "1.10.5",
    bounds: { ok: true, version: "1.10.5" },
    configError: null,
    cooldownSeconds: 604800,
    floatSkips: false,
    resolved: null,
    standalone: false,
    ...facts,
  });
}

const PROXY_MISSING: Partial<ProxyFacts> = {
  version: null,
  bounds: { ok: false, reason: "missing", version: null },
};

interface ProxyPackageRow {
  name: string;
  facts: Partial<ProxyFacts>;
  status: CheckStatus;
  fix?: string;
  noFix?: true;
  detail?: string;
  detailNot?: string;
  value?: Record<string, unknown>;
}

/** `value` leaves for --json consumers, asserted key by key (undefined pins an absent stamp). */
const PROXY_PACKAGE_ROWS: ProxyPackageRow[] = [
  { name: "missing", facts: PROXY_MISSING, status: "fail" },
  {
    name: "below the floor",
    facts: {
      version: "1.0.0",
      bounds: { ok: false, reason: "belowFloor", version: "1.0.0", floor: "1.10.0" },
    },
    status: "fail",
  },
  {
    name: "above the ceiling",
    facts: {
      version: "2.0.0",
      bounds: { ok: false, reason: "aboveCeiling", version: "2.0.0", ceiling: "1.99.0" },
    },
    status: "warn",
    fix: "agent update",
  },
  { name: "in bounds, 7d cooldown", facts: {}, status: "ok", detail: "cooldown 7d" },
  {
    name: "in bounds, no cooldown",
    facts: { cooldownSeconds: 0 },
    status: "ok",
    detail: "no cooldown",
  },
  {
    name: "in bounds, 3d cooldown",
    facts: { cooldownSeconds: 259200 },
    status: "ok",
    detail: "cooldown 3d",
  },
  {
    name: "in bounds, 90s cooldown",
    facts: { cooldownSeconds: 90 },
    status: "ok",
    detail: "cooldown 90s",
  },
  {
    name: "in bounds, unknown cooldown",
    facts: { cooldownSeconds: null },
    status: "ok",
    detail: "cooldown: unknown",
  },
  // Both default agents wired Direct (Claude's base URL exactly the Direct host) and no profile
  // home: the float skips, so an out-of-bounds version reads ok with a note (the suggested fixes
  // could not move the version anyway). The phrasing is human copy; only the stable "not
  // enforced" token is pinned, and the floatSkips stamp mirrors the runtime checks' bothDirect.
  {
    name: "below the floor, both agents direct",
    facts: {
      version: "1.0.0",
      bounds: { ok: false, reason: "belowFloor", version: "1.0.0", floor: "1.10.0" },
      floatSkips: true,
    },
    status: "ok",
    detail: "not enforced",
    noFix: true,
    value: { floatSkips: true },
  },
  {
    name: "above the ceiling, both agents direct",
    facts: {
      version: "2.0.0",
      bounds: { ok: false, reason: "aboveCeiling", version: "2.0.0", ceiling: "1.99.0" },
      floatSkips: true,
    },
    status: "ok",
    noFix: true,
  },
  {
    // A missing package is a broken CHECKOUT in any mode: a reinstall fixes it, float or no float.
    name: "missing, both agents direct",
    facts: { ...PROXY_MISSING, floatSkips: true },
    status: "fail",
    fix: "bun install --frozen-lockfile",
  },
  {
    name: "in bounds, both agents direct",
    facts: { floatSkips: true },
    status: "ok",
    detailNot: "not enforced",
    value: { floatSkips: undefined },
  },
  {
    // An unreadable copilot-env.config fails in any mode: the early return fires before the exemption.
    name: "unreadable config, both agents direct",
    facts: { bounds: null, configError: "bad config", floatSkips: true },
    status: "fail",
    detail: "copilot-env.config",
  },
  // A compiled binary ships no node_modules; the float resolves the proxy at `agent start`,
  // so "missing" is the normal pre-start state of a binary install, not a broken one.
  {
    name: "missing, compiled install, both agents direct",
    facts: { ...PROXY_MISSING, floatSkips: true, standalone: true },
    status: "ok",
    detail: "not required",
    noFix: true,
    value: { standalone: true },
  },
  {
    name: "missing, compiled install, proxy expected",
    facts: { ...PROXY_MISSING, standalone: true },
    status: "ok",
    detail: "agent start",
    noFix: true,
  },
];

test("proxy package: the version bounds decide status and fix, the cooldown the detail", () => {
  for (const row of PROXY_PACKAGE_ROWS) {
    const r = proxyPackageWith(row.facts);
    expect(r.status, row.name).toBe(row.status);
    if (row.fix !== undefined) expect(r.fix, row.name).toBe(row.fix);
    if (row.noFix) expect(r.fix, row.name).toBeUndefined();
    if (row.detail !== undefined) expect(r.detail, row.name).toContain(row.detail);
    if (row.detailNot !== undefined) expect(r.detail, row.name).not.toContain(row.detailNot);
    for (const [key, want] of Object.entries(row.value ?? {})) {
      expect((r.value as Record<string, unknown>)[key], `${row.name}: ${key}`).toBe(want);
    }
  }
});

test("proxy resolved: no record is ok, a record with a missing install fails", () => {
  const facts = (resolved: ProxyFacts["resolved"], floatSkips = false): ProxyFacts => ({
    version: resolved?.version ?? "1.10.5",
    bounds: { ok: true, version: resolved?.version ?? "1.10.5" },
    configError: null,
    cooldownSeconds: 604800,
    floatSkips,
    resolved,
    standalone: false,
  });

  // Never floated: the mapped package runs under the generated config, which is a working fallback.
  const none = checkProxyResolved(facts(null));
  expect(none.status).toBe("ok");
  expect(none.detail).toContain("not floated");
  expect(none.fix).toBeUndefined();
  // Direct-only says so explicitly rather than implying a pending float.
  expect(checkProxyResolved(facts(null, true)).detail).toContain(
    "no managed agent routes to the proxy",
  );

  // Recorded but the install is gone: the launch runs that exact version from it, so no fallback exists.
  const stale = checkProxyResolved(facts({ version: "1.10.5", resolvedAtMs: 1, installed: false }));
  expect(stale.status).toBe("fail");
  expect(stale.fix).toBe("agent start");

  const ok = checkProxyResolved(facts({ version: "1.10.5", resolvedAtMs: 1, installed: true }));
  expect(ok.status).toBe("ok");
  expect(ok.detail).toContain("1.10.5");
});

// --- runtime checks (preserve original semantics) ---------------------------

test("gatherFacts probes the proxy at 127.0.0.1, never localhost (Windows IPv6 safety)", async () => {
  // The daemon binds IPv4; on Windows `localhost` resolves to ::1 first with no fallback, so a
  // localhost probe falsely reports the proxy down.
  const restoreEnv = envSnapshot();
  const home = isolateProxyHome("copilot-health-loopback-");
  try {
    writeRunState({ port: 4141 });
    let probed = "";
    await gatherFacts(
      "runtime",
      {},
      {
        reach: async (url: string) => {
          probed = url;
          return true;
        },
      },
    );
    expect(probed).toBe("http://127.0.0.1:4141/");
  } finally {
    restoreEnv();
    removeDir(home);
  }
});

// What would drift silently: `agent health` gathering, and so failing, the wiring of an agent
// `<id>.enabled` switched off, or narrating a pin of its on the auth row.
test("gatherFacts gathers nothing of an agent that is off: the setup scope has no row for it, and its identity pin is no auth fact", async () => {
  const restoreEnv = envSnapshot();
  const home = isolateProxyHome("copilot-health-off-");
  try {
    // Claude alone managed; grok off with a pin, so the pin's absence is the key's doing.
    new CopilotEnvConfig().set({
      "antigravity.enabled": false,
      "codex.enabled": false,
      "grok.enabled": false,
      "opencode.enabled": false,
    });
    // A Direct default with a credential: the per-harness pins live on such a slot alone.
    const state = new CopilotEnvState();
    state.setCredential(null, { kind: "stored", provider: "gh-token", token: "ghu_test" });
    state.recordDefaultMode("direct");
    state.setHarnessIdentity(null, "grok", "copilot-developer-cli");
    state.setHarnessIdentity(null, "claude", "copilot-developer-cli");
    const deps = offlineProbeDeps({ shellTargets: (): string[] => [] });
    const setupFacts = await gatherFacts("setup", {}, deps);
    // The launcher row names the managed launchers and the Copilot CLI's, never the whole inventory.
    expect(setupFacts.shell?.launcherNames).toBe("cl/co");
    const setup = evaluateAll("setup", setupFacts).map((row) => row.id);
    expect(setup).toContain("setup.claude");
    expect(setup).toContain("setup.cli.claude");
    expect(setup).not.toContain("setup.grok");
    expect(setup).not.toContain("setup.cli.grok");
    const auth = await gatherFacts("auth", {}, deps);
    expect(Object.keys(auth.auth?.harnessIntegrationIds ?? {})).toEqual(["claude"]);
    // The proxy-needed census: a Direct Claude beside a proxy-wired grok that is off needs no
    // proxy; the control with grok on does.
    const claudeHome = join(home, "claude-off-grok");
    writeClaudeSettings(claudeHome, {
      apiKeyHelper: directHelperCommand(),
      baseUrl: "https://api.githubcopilot.com",
    });
    const grokHome = join(home, "grok-off");
    writeGrokWiring(
      grokHome,
      null,
      { mode: "proxy", port: "4141" },
      ["claude-haiku-5.5"],
      "ghu_test",
    );
    const homes = { claude: claudeHome, grok: grokHome };
    const port = 4141;
    expect(defaultSetupNeedsProxy({ homes, expectedPort: port })).toBe(false);
    new CopilotEnvConfig().set({ "grok.enabled": true });
    expect(defaultSetupNeedsProxy({ homes, expectedPort: port })).toBe(true);
  } finally {
    restoreEnv();
    removeDir(home);
  }
});

const DOWN = { reachable: false, trackedPid: null, pidTracked: false };

const AUTO_START = { ...defaultTarget().watchdog, autoStart: true };

const ON_DEMAND = {
  status: "ok",
  detail: "starts on demand (daemon.auto-start on)",
  noFix: true,
  value: { autoStart: true },
} as const;

interface Verdict {
  status: CheckStatus;
  fix?: string;
  noFix?: true;
  detail?: string;
  value?: Record<string, unknown>;
}

/** `exitCode` is exitCodeFor over the runtime scope, `fullExitCode` over the full one when it
 *  should agree. */
interface RuntimeVerdictRow {
  name: string;
  target: DefaultRuntimeTarget;
  port?: Verdict;
  pid?: Verdict;
  exitCode?: number;
  fullExitCode?: number;
}

const RUNTIME_VERDICT_ROWS: RuntimeVerdictRow[] = [
  {
    name: "tracked and reachable",
    target: defaultTarget(),
    port: { status: "ok" },
    pid: { status: "ok" },
  },
  { name: "unreachable", target: defaultTarget({ reachable: false }), port: { status: "fail" } },
  {
    name: "down, nothing tracked",
    target: defaultTarget(DOWN),
    port: { status: "fail" },
    pid: { status: "fail" },
    exitCode: 1,
  },
  {
    name: "down while both Codex and Claude are direct",
    target: defaultTarget({ ...DOWN, proxyExpected: false }),
    port: { status: "ok", detail: "no managed agent routes to it" },
    pid: { status: "ok" },
    exitCode: 0,
  },
  {
    // The fixture's watchdog has autoStart off, so nothing would relaunch the daemon.
    name: "down with auto-start off",
    target: defaultTarget({ ...DOWN, identityConfirmed: null }),
    port: { status: "fail", fix: "agent start" },
    pid: { status: "fail", fix: "agent start" },
    exitCode: 1,
  },
  {
    name: "reachable but the tracked pid is stale or foreign",
    target: defaultTarget({ pidTracked: false }),
    port: { status: "ok" },
    pid: { status: "fail" },
  },
  {
    name: "reachable with no tracked pid",
    target: defaultTarget({ trackedPid: null, pidTracked: false, pidAlive: false }),
    pid: { status: "fail" },
  },
  {
    // With auto-start on the resolver launches the daemon on demand, so "down between sessions"
    // is normal.
    name: "down with auto-start on",
    target: defaultTarget({
      ...DOWN,
      pidAlive: false,
      identityConfirmed: null,
      watchdog: AUTO_START,
    }),
    port: ON_DEMAND,
    pid: ON_DEMAND,
    exitCode: 0,
    fullExitCode: 0,
  },
  {
    // Auto-start never excuses an orphan or foreign occupant: the resolver would not relaunch
    // over a busy port.
    name: "occupied port with auto-start on",
    target: defaultTarget({ trackedPid: null, pidTracked: false, watchdog: AUTO_START }),
    pid: { status: "fail" },
  },
];

function assertVerdict(name: string, actual: CheckResult, want: Verdict): void {
  expect(actual.status, name).toBe(want.status);
  if (want.fix !== undefined) expect(actual.fix, name).toBe(want.fix);
  if (want.noFix) expect(actual.fix, name).toBeUndefined();
  if (want.detail !== undefined) expect(actual.detail, name).toContain(want.detail);
  for (const [key, value] of Object.entries(want.value ?? {})) {
    expect((actual.value as Record<string, unknown>)[key], `${name}: ${key}`).toBe(value);
  }
}

test("runtime port + pid verdicts over the probe states of a default target", () => {
  for (const row of RUNTIME_VERDICT_ROWS) {
    if (row.port) assertVerdict(`${row.name} port`, runPort(row.target), row.port);
    if (row.pid) assertVerdict(`${row.name} pid`, runPid(row.target), row.pid);
    if (row.exitCode !== undefined) {
      expect<number>(
        exitCodeFor(evaluateAll("runtime", { runtimes: [row.target] })),
        row.name,
      ).toBe(row.exitCode);
    }
    if (row.fullExitCode !== undefined) {
      expect<number>(exitCodeFor(evaluateAll("full", { runtimes: [row.target] })), row.name).toBe(
        row.fullExitCode,
      );
    }
  }
});

test("runtime: a foreign listener on the port is not a problem when both agents are direct", () => {
  // The driving bug: both agents Direct plus an unrelated service on the default port made health
  // warn about a port nothing routes to.
  const listener = defaultTarget({
    proxyExpected: false,
    trackedPid: null,
    pidTracked: false,
    identityConfirmed: null, // the probe gate: identity is never probed when nothing routes
  });
  const port = runPort(listener);
  expect(port.status).toBe("ok");
  expect(port.detail).toContain(
    `port ${listener.port} has a listener, but no managed agent routes`,
  );
  expect(port.fix).toBeUndefined();
  expect((port.value as Record<string, unknown>).bothDirect).toBe(true);
  const identity = runIdentity(listener);
  expect(identity.status).toBe("ok");
  expect(identity.detail).toContain("not probed");
  expect(identity.detail).toContain("no managed agent routes");
  const orphan = runOrphan(listener);
  expect(orphan.status).toBe("ok");
  expect(orphan.detail).toContain("no managed agent routes to it");
  const pid = runPid(listener);
  expect(pid.status).toBe("ok");
  expect((pid.value as Record<string, unknown>).bothDirect).toBe(true);
  // Identity is never probed for a both-direct target, so even a tracked-and-alive pid may not claim the port.
  const trackedListener = defaultTarget({ proxyExpected: false, identityConfirmed: null });
  expect(runOrphan(trackedListener).detail).toContain("no managed agent routes to it");
  const results = evaluateAll("full", { runtimes: [listener] });
  expect(worstStatus(results)).toBe("ok");
  expect(exitCodeFor(results)).toBe(0);
});

test("classifyPortState matches the pre-union ownership decision tree over every input", () => {
  // The retired checkRuntimeOrphan derivation, kept verbatim as the oracle: the
  // classifier must agree on the FULL input product, not hand-picked cases.
  const oracle = (f: {
    proxyExpected: boolean;
    reachable: boolean;
    pidTracked: boolean;
    identityConfirmed: boolean | null;
  }): PortState => {
    const foreign = f.identityConfirmed === false;
    const orphan = f.reachable && !f.pidTracked && f.proxyExpected && !foreign;
    if (foreign) return { kind: "foreign" };
    if (orphan) {
      return {
        kind: "orphan",
        identity: f.identityConfirmed === true ? "confirmed" : "unconfirmed",
      };
    }
    if (!f.proxyExpected && f.reachable) return { kind: "unrouted" };
    if (f.reachable && f.pidTracked) return { kind: "tracked" };
    return { kind: "down" };
  };
  for (const proxyExpected of [true, false]) {
    for (const reachable of [true, false]) {
      for (const pidTracked of [true, false]) {
        for (const identityConfirmed of [true, false, null]) {
          const input = { proxyExpected, reachable, pidTracked, identityConfirmed };
          expect(classifyPortState(input)).toEqual(oracle(input));
        }
      }
    }
  }
  // A few named anchors, so a broken oracle cannot silently agree with a broken
  // classifier on the states the checks actually branch on.
  expect(
    classifyPortState({
      proxyExpected: true,
      reachable: true,
      pidTracked: true,
      identityConfirmed: true,
    }),
  ).toEqual({ kind: "tracked" });
  expect(
    classifyPortState({
      proxyExpected: true,
      reachable: true,
      pidTracked: true,
      identityConfirmed: false,
    }),
  ).toEqual({ kind: "foreign" });
  expect(
    classifyPortState({
      proxyExpected: true,
      reachable: true,
      pidTracked: false,
      identityConfirmed: null,
    }),
  ).toEqual({ kind: "orphan", identity: "unconfirmed" });
  expect(
    classifyPortState({
      proxyExpected: false,
      reachable: true,
      pidTracked: false,
      identityConfirmed: null,
    }),
  ).toEqual({ kind: "unrouted" });
  expect(
    classifyPortState({
      proxyExpected: true,
      reachable: false,
      pidTracked: false,
      identityConfirmed: null,
    }),
  ).toEqual({ kind: "down" });
});

test("runtime watchdog: off, disabled, and active states are all ok with informative detail", () => {
  const off = checkRuntimeWatchdog(defaultTarget()); // the fixture has watchdog.autoStart=false
  expect(off.status).toBe("ok");
  expect(off.detail).toContain("off");
  expect(off.value).toEqual({ autoStart: false });

  const disabled = checkRuntimeWatchdog(
    defaultTarget({
      watchdog: { ...defaultTarget().watchdog, autoStart: true, idleTimeoutMs: 0 },
    }),
  );
  expect(disabled.detail).toContain("disabled");

  // Active: window 1h, last beat 20m ago, no request traffic -> 40m remaining, 20m idle.
  const now = 1_000_000_000;
  const active = checkRuntimeWatchdog(
    defaultTarget({
      watchdog: {
        autoStart: true,
        idleTimeoutMs: 3_600_000,
        lastEnsureAt: now - 20 * 60_000,
        lastRequestMs: null,
        now,
      },
    }),
  );
  expect(active.status).toBe("ok");
  expect(active.detail).toContain("auto-stops in 40m");
  expect(active.detail).toContain("idle for 20m");
  expect(active.detail).toContain("last beat 20m ago");
  expect(active.detail).toContain("last request none");
  expect(active.value?.remainingMs).toBe(40 * 60_000);
  expect(active.value?.idleMs).toBe(20 * 60_000);

  // Idle past the window clamps remaining to 0; the persisted request mark beats the older beat.
  const expired = checkRuntimeWatchdog(
    defaultTarget({
      watchdog: {
        autoStart: true,
        idleTimeoutMs: 600_000,
        lastEnsureAt: now - 3_600_000,
        lastRequestMs: now - 1_200_000, // 20m ago, more recent than the beat
        now,
      },
    }),
  );
  expect(expired.value?.idleMs).toBe(1_200_000);
  expect(expired.value?.remainingMs).toBe(0);
  expect(expired.detail).toContain("auto-stops in 0s");

  // The daemon's real baseline includes a startedAtMs the probe cannot see, so no precise full window is faked.
  const fresh = checkRuntimeWatchdog(
    defaultTarget({
      watchdog: {
        autoStart: true,
        idleTimeoutMs: 3_600_000,
        lastEnsureAt: null,
        lastRequestMs: null,
        now,
      },
    }),
  );
  expect(fresh.detail).toContain("idle for unknown");
  expect(fresh.detail).toContain("auto-stops in unknown");
  expect(fresh.value?.idleMs).toBeNull();
  expect(fresh.value?.remainingMs).toBeNull();
});

test("runtime watchdog: both agents direct collapses to one line, no stale countdown", () => {
  // A daemon nothing routes to may still carry marks from an earlier run; its countdown is noise.
  const stale = checkRuntimeWatchdog(
    defaultTarget({
      proxyExpected: false,
      watchdog: {
        autoStart: true,
        idleTimeoutMs: 3_600_000,
        lastEnsureAt: 1_000_000_000 - 25 * 3_600_000,
        lastRequestMs: null,
        now: 1_000_000_000,
      },
    }),
  );
  expect(stale.status).toBe("ok");
  expect(stale.detail).toBe("not required (no managed agent routes to the proxy)");
  expect(stale.detail).not.toContain("auto-stops");
  expect(stale.detail).not.toContain("idle for");
  expect(stale.detail).not.toContain("last beat");
  expect(stale.value).toEqual({ bothDirect: true });

  // The gate precedes the auto-start and idle-timeout branches, so neither reintroduces the narration.
  const offAndDirect = checkRuntimeWatchdog(
    defaultTarget({
      proxyExpected: false,
      watchdog: { ...defaultTarget().watchdog, autoStart: false },
    }),
  );
  expect(offAndDirect.detail).toBe("not required (no managed agent routes to the proxy)");
  const disabledAndDirect = checkRuntimeWatchdog(
    defaultTarget({
      proxyExpected: false,
      watchdog: { ...defaultTarget().watchdog, autoStart: true, idleTimeoutMs: 0 },
    }),
  );
  expect(disabledAndDirect.detail).toBe("not required (no managed agent routes to the proxy)");
});

test("runtime identity: confirmed ok, foreign warns, down/not-probed stays ok", () => {
  const ok = runIdentity(defaultTarget()); // identityConfirmed: true
  expect(ok.status).toBe("ok");
  expect(ok.detail).toContain("confirmed copilot-api");

  // Agent requests genuinely route to the foreign occupant here, so the warning must survive the
  // both-direct exemption.
  const foreign = runIdentity(defaultTarget({ identityConfirmed: false }));
  expect(foreign.status).toBe("warn");
  expect(foreign.detail).toContain("non-copilot-api");
  expect(foreign.detail).toContain("misroute");
  expect(foreign.fix).toContain("free the port");

  // runtime.port owns the down verdict.
  expect(runIdentity(defaultTarget({ reachable: false, identityConfirmed: null })).status).toBe(
    "ok",
  );
  expect(runIdentity(defaultTarget({ identityConfirmed: null })).status).toBe("ok");
  expect(runIdentity(defaultTarget()).scopes).toEqual(["full", "proxy"]);
});

test("runtime orphan: untracked-but-ours warns, foreign defers to identity, tracked ok", () => {
  const orphan = runOrphan(
    defaultTarget({ pidTracked: false, trackedPid: null, identityConfirmed: true }),
  );
  expect(orphan.status).toBe("warn");
  expect(orphan.detail).toContain("orphaned");
  expect(orphan.fix).toContain("agent stop");

  // A foreign listener is runtime.identity's verdict, so orphan must not also warn.
  expect(runOrphan(defaultTarget({ pidTracked: false, identityConfirmed: false })).status).toBe(
    "ok",
  );

  // A foreign responder while the tracked pid is alive: orphan stays ok and must not claim the
  // tracked daemon owns the port; the misrouting warning is runtime.identity's.
  const foreignTracked = runOrphan(defaultTarget({ identityConfirmed: false }));
  expect(foreignTracked.status).toBe("ok");
  expect(foreignTracked.detail).not.toContain("tracked daemon");
  expect(foreignTracked.detail).toContain("not copilot-api");

  expect(runOrphan(defaultTarget()).status).toBe("ok");

  expect(runOrphan(defaultTarget({ pidTracked: false, proxyExpected: false })).status).toBe("ok");
});

const DIRECT_HOST = "https://api.githubcopilot.com";

/** `proxyAnswers` is what the identity probe answers when it fires: ours (true) or a foreign
 *  service (false). `whenDown` is the same wiring with the daemon down: the port and pid verdicts
 *  (auto-start defaults off). */
/** The default's Direct rendering (the generic host, no id); agy's own home holds nothing. */
function writeAntigravityDirect(): void {
  writeAntigravityEnv(null, {
    route: { mode: "direct", baseUrl: DIRECT_HOST, integrationId: null },
    token: "x",
    models: ["gpt-4o-mini"],
  });
}

/** The default's Direct grok wiring: the one table in `grokHome`'s config.toml and the rendering. */
function writeGrokDirect(grokHome: string): void {
  writeGrokWiring(
    grokHome,
    null,
    { mode: "direct", baseUrl: DIRECT_HOST, integrationId: null },
    ["gpt-4o-mini"],
    "x",
  );
}

/** The default's Direct OpenCode wiring: the one entry in `configDir`'s opencode.json and the key file. */
function writeOpencodeDirect(configDir: string): void {
  writeOpencodeWiring(
    configDir,
    null,
    { mode: "direct", baseUrl: DIRECT_HOST, integrationId: null },
    ["gpt-4o-mini"],
    "x",
  );
}

interface IdentityRow {
  name: string;
  scope: HealthScope;
  codex: CodexConfigTomlOptions | null;
  claude: ClaudeSettingsOptions | null;
  identityCalls: number;
  proxyExpected: boolean;
  proxyAnswers: boolean;
  identityConfirmed: boolean | null;
  identity: { status: CheckStatus; detail?: string };
  sweep?: CheckStatus;
  whenDown?: { port: { status: CheckStatus; fix: string }; pid: CheckStatus };
  antigravityDirect?: true;
}

// Nothing routes to a both-direct port, so the identity probe must not fire and the misroute
// warning is structurally unreachable there, not merely suppressed; one proxy-wired agent brings
// the probe back and a foreign responder earns the warning. The fast `runtime` scope never
// spends the extra request. `antigravityDirect` renders the default's Antigravity Direct too, so
// a both-direct row is direct for every harness; absent, agy stays unwired.

const IDENTITY_ROWS: IdentityRow[] = [
  {
    name: "both direct",
    scope: "proxy",
    codex: { baseUrl: DIRECT_HOST },
    claude: { apiKeyHelper: directHelperCommand(), baseUrl: DIRECT_HOST },
    antigravityDirect: true,
    identityCalls: 0,
    proxyExpected: false,
    proxyAnswers: false,
    identityConfirmed: null,
    identity: { status: "ok" },
    sweep: "ok",
  },
  {
    name: "Codex through the proxy, Claude unconfigured",
    scope: "proxy",
    codex: { baseUrl: "http://127.0.0.1:4141/v1", envKey: "OPENAI_API_KEY" },
    claude: null,
    identityCalls: 1,
    proxyExpected: true,
    proxyAnswers: false,
    identityConfirmed: false,
    identity: { status: "warn", detail: "misroute" },
  },
  {
    // Claude's MODE keys off apiKeyHelper alone, so this config reads both-direct while
    // ANTHROPIC_BASE_URL sends Claude's traffic to the local daemon. Health once trusted the modes
    // and reported "not required" with the daemon down; the base-URL fact must bring back the
    // full runtime treatment, the identity probe included, and our own daemon answering it
    // is confirmed.
    name: "mixed default Claude config (direct helper, proxy base URL)",
    scope: "proxy",
    codex: { baseUrl: DIRECT_HOST },
    claude: { apiKeyHelper: directHelperCommand(), baseUrl: "http://127.0.0.1:4141" },
    identityCalls: 1,
    proxyExpected: true,
    proxyAnswers: true,
    identityConfirmed: true,
    identity: { status: "ok" },
    whenDown: { port: { status: "fail", fix: "agent start" }, pid: "fail" },
  },
  {
    name: "the fast runtime scope, nothing configured",
    scope: "runtime",
    codex: null,
    claude: null,
    identityCalls: 0,
    proxyExpected: true,
    proxyAnswers: false,
    identityConfirmed: null,
    identity: { status: "ok" },
  },
];

async function assertDownVerdicts(
  row: IdentityRow,
  want: NonNullable<IdentityRow["whenDown"]>,
  homes: Pick<ProbeDeps, "agents">,
): Promise<void> {
  const down = await gatherFacts(row.scope, {}, { ...homes, reach: async () => false });
  const downTarget = down.runtimes?.[0];
  if (!downTarget) throw new Error(`${row.name}: expected the default runtime target`);
  expect(downTarget.proxyExpected, row.name).toBe(row.proxyExpected);
  const port = runPort(downTarget);
  expect(port.status, row.name).toBe(want.port.status);
  expect(port.fix, row.name).toContain(want.port.fix);
  expect(runPid(downTarget).status, row.name).toBe(want.pid);
}

/** Gathers the row's wiring in its own isolated root (no profile homes) and asserts its identity
 *  verdicts. */
async function assertIdentityRow(row: IdentityRow): Promise<void> {
  const root = tempDir("copilot-health-identity-");
  const restoreEnv = envSnapshot();
  process.env.COPILOT_API_HOME = join(root, "api-home");
  try {
    writeRunState({ port: 4141 });
    const codexHome = join(root, "codex-home");
    if (row.codex) writeCodexConfigToml(codexHome, row.codex);
    const claudeHome = join(root, "claude-home");
    if (row.claude) writeClaudeSettings(claudeHome, row.claude);
    const agyHome = join(root, "agy-home");
    const grokHome = join(root, "grok-home");
    const opencodeHome = join(root, "opencode-home");
    if (row.antigravityDirect) {
      writeAntigravityDirect();
      writeGrokDirect(grokHome);
      writeOpencodeDirect(opencodeHome);
    }
    const homes = {
      ...agentDeps({
        codex: codexHome,
        claude: claudeHome,
        antigravity: agyHome,
        grok: grokHome,
        opencode: opencodeHome,
      }),
    };
    let identityCalls = 0;
    const facts = await gatherFacts(
      row.scope,
      {},
      {
        ...homes,
        reach: async () => true, // a listener answers on the port
        proxyIdentity: async () => {
          identityCalls++;
          return row.proxyAnswers; // false: no x-trace-id, a foreign service
        },
      },
    );
    const target = facts.runtimes?.[0];
    if (!target) throw new Error(`${row.name}: expected the default runtime target`);
    expect(identityCalls, row.name).toBe(row.identityCalls);
    expect(target.proxyExpected, row.name).toBe(row.proxyExpected);
    expect(probeOf(target).identityConfirmed, row.name).toBe(row.identityConfirmed);
    const identity = runIdentity(target);
    expect(identity.status, row.name).toBe(row.identity.status);
    if (row.identity.detail !== undefined) {
      expect(identity.detail, row.name).toContain(row.identity.detail);
    }
    if (row.sweep !== undefined) {
      expect(worstStatus(evaluateAll(row.scope, { runtimes: facts.runtimes })), row.name).toBe(
        row.sweep,
      );
    }
    if (row.whenDown !== undefined) await assertDownVerdicts(row, row.whenDown, homes);
  } finally {
    restoreEnv();
    rmSync(root, { recursive: true, force: true });
  }
}

test("gatherFacts probes identity only in an identity-probing scope and only when an agent routes through the proxy", async () => {
  for (const row of IDENTITY_ROWS) await assertIdentityRow(row);
});

test("an unreadable agent config reaches health as other/read-error, never as none", async () => {
  // Both files are read three-way (readTextResult); a null read would collapse an unreadable file
  // into the absent/none verdict (Claude) or the absent "not wired" OK verdict (Codex). A directory
  // at the file's path is unreadable on every OS.
  const restoreEnv = envSnapshot(["OPENAI_API_KEY"]);
  const home = isolateProxyHome("copilot-health-unreadable-");
  try {
    delete process.env.OPENAI_API_KEY;
    const claudeHome = join(home, "claude-home");
    mkdirSync(join(claudeHome, "settings.json"), { recursive: true });
    const codexHome = join(home, "codex-home");
    mkdirSync(join(codexHome, "config.toml"), { recursive: true });
    const deps = {
      ...agentDeps({ claude: claudeHome, codex: codexHome }),
      directAuth: () => Promise.resolve({ kind: "absent" as const, command: null }),
      ghActiveLogin: () => Promise.resolve(null),
    };

    const claude = (await gatherFacts("claude", {}, deps)).claude;
    if (!claude) throw new Error("expected claude facts");
    expect(claude).toMatchObject({ providerMode: "other", otherReason: "read-error" });
    const claudeVerdict = checkClaude(claude, null);
    expect(claudeVerdict.status).toBe("warn");
    expect(claudeVerdict.detail).toContain("could not be read");

    const codex = (await gatherFacts("codex", {}, deps)).codex;
    if (!codex) throw new Error("expected codex facts");
    expect(codex).toMatchObject({
      providerMode: "other",
      otherReason: "read-error",
      configExists: true,
    });
    const codexVerdict = checkCodex(codex, null);
    expect(codexVerdict.status).toBe("warn");
    expect(codexVerdict.detail).toContain("could not be read");
    expect(codexVerdict.fix).toContain("repair");
  } finally {
    restoreEnv();
    removeDir(home);
  }
});

test("health's own proxy probes do not move the watchdog activity signal", async () => {
  // lastRequestMs reads the observer's persisted `.activity.json` mark; only inference POSTs move
  // it, so health's own GET probes cannot reset the idle signal.
  const restoreEnv = envSnapshot();
  const home = isolateProxyHome("copilot-health-watchdog-");
  try {
    writeRunState({ pid: 123, port: 4141, lastEnsureAt: 1000 });
    new CopilotEnvConfig().set({ "daemon.auto-start": true, "daemon.idle-timeout": 60 });
    resetInferenceActivityForTests();
    markInference(100_000); // the persisted mark of an old real request
    let probes = 0;
    const facts = await gatherFacts(
      "proxy",
      {},
      {
        reach: async () => {
          probes++;
          return true;
        },
        proxyIdentity: async () => {
          probes++;
          return true;
        },
        classifyTrackedPid: async () => "yes",
        now: () => 5_000_000,
      },
    );
    expect(probes).toBeGreaterThan(0);
    expect(facts.runtimes?.[0]?.watchdog).toEqual({
      autoStart: true,
      idleTimeoutMs: 60_000,
      lastEnsureAt: 1000,
      lastRequestMs: 100_000,
      now: 5_000_000,
    });
  } finally {
    resetInferenceActivityForTests();
    restoreEnv();
    removeDir(home);
  }
});

test("gatherFacts derives proxy.floatSkips from the float's own predicate", async () => {
  // The exemption must key off proxyUnusedEverywhere, the float's own skip predicate, so health and
  // the float agree. The predicate's edge cases live in agents_wiring.test.ts.
  const root = tempDir("copilot-health-float-");
  const restoreEnv = envSnapshot();
  process.env.COPILOT_API_HOME = join(root, "api-home"); // isolated: no profile homes
  delete process.env.COPILOT_API_VERSION; // an inherited pin would force the float
  try {
    const codexHome = join(root, "codex-home");
    writeCodexConfigToml(codexHome, { baseUrl: "https://api.githubcopilot.com" });
    const claudeHome = join(root, "claude-home");
    const apiKeyHelper = directHelperCommand();
    writeClaudeSettings(claudeHome, {
      apiKeyHelper,
      baseUrl: "https://api.githubcopilot.com",
    });

    const agyHome = join(root, "agy-home");
    writeAntigravityDirect();
    const grokHome = join(root, "grok-home");
    writeGrokDirect(grokHome);
    const opencodeHome = join(root, "opencode-home");
    writeOpencodeDirect(opencodeHome);

    const overrides = {
      reach: async () => false,
      ...agentDeps({
        codex: codexHome,
        claude: claudeHome,
        antigravity: agyHome,
        grok: grokHome,
        opencode: opencodeHome,
      }),
    };
    const direct = await gatherFacts("proxy", {}, overrides);
    expect(direct.proxy?.floatSkips).toBe(true);

    // A mixed Claude config (direct helper, proxy base URL) floats again, so the bounds are enforced again.
    writeClaudeSettings(claudeHome, { apiKeyHelper, baseUrl: "http://127.0.0.1:4141" });
    const mixed = await gatherFacts("proxy", {}, overrides);
    expect(mixed.proxy?.floatSkips).toBe(false);
  } finally {
    restoreEnv();
    rmSync(root, { recursive: true, force: true });
  }
});

test("with no recorded port the default target probes the configured port, marked unpersisted", async () => {
  // proxyStatus's rule: the port comes from the run-state snapshot, else the configured default,
  // and only a recorded port counts as persisted (a named target's probe gate).
  const restoreEnv = envSnapshot();
  const home = isolateProxyHome("copilot-health-fallback-");
  try {
    new CopilotEnvConfig().set({ "daemon.port": 4444 });
    const facts = await gatherFacts("runtime", {}, { reach: async () => false });
    expect(facts.runtimes?.[0]).toMatchObject({ port: 4444, portPersisted: false });
  } finally {
    restoreEnv();
    removeDir(home);
  }
});

// --- bootstrap checks -------------------------------------------------------

test("the runtime is named; node_modules absent fails, stale warns, fresh ok", () => {
  // One row for both runtimes: the bun version, then the executable the daemon is spawned from.
  expect(checkRuntime(BOOTSTRAP_OK)).toMatchObject({
    status: "ok",
    detail: "bun 1.4.2; the proxy daemon runs from this executable\n/opt/bun",
    value: { available: true, version: "1.4.2", executable: "/opt/bun" },
  });
  expect(checkNodeModules(BOOTSTRAP_OK).status).toBe("ok");
  expect(
    checkNodeModules({ ...BOOTSTRAP_OK, nodeModules: { present: false, fresh: false } }).status,
  ).toBe("fail");
  expect(
    checkNodeModules({ ...BOOTSTRAP_OK, nodeModules: { present: true, fresh: false } }).status,
  ).toBe("warn");
  // A compiled binary embeds its dependencies (nodeModules null); it cannot have node_modules to fail on.
  const embedded = checkNodeModules({ ...BOOTSTRAP_OK, nodeModules: null });
  expect(embedded.status).toBe("ok");
  expect(embedded.detail).toContain("embedded");
  expect(embedded.fix).toBeUndefined();
});

// --- setup checks -----------------------------------------------------------

test("shell + launcher wiring: missing warns, present ok", () => {
  const wired = { files: [], integrationWired: true, launchersWired: true, launcherNames: "co" };
  const bare = { files: [], integrationWired: false, launchersWired: false, launcherNames: "co" };
  expect(checkShellIntegration(wired).status).toBe("ok");
  const notWired = checkShellIntegration(bare);
  expect(notWired.status).toBe("warn");
  expect(notWired.detail).toBe("not wired into any shell rc/profile");
  // An UNPROVEN census (discovery never ran) keeps the warn + fix but never the confident "not wired".
  const unproven = checkShellIntegration({ ...bare, targetsUnproven: true });
  expect(unproven.status).toBe("warn");
  expect(unproven.detail).toBe(
    "could not check the shell rc/profile files (target discovery failed to run)",
  );
  expect(unproven.fix).toBe("agent shell");
  expect(unproven.value).toMatchObject({ targetsUnproven: true });
  expect(checkLaunchers(wired).status).toBe("ok");
  expect(checkLaunchers(bare).status).toBe("warn");
});

test("optional CLI: missing warns (not fail) with the install fix, present ok", () => {
  expect(
    checkCli({ command: "claude", name: "Claude", look: { kind: "found", path: "/bin/claude" } })
      .status,
  ).toBe("ok");
  const missing = checkCli({ command: "codex", name: "Codex", look: { kind: "absent" } });
  expect(missing.status).toBe("warn");
  expect(missing.detail).toBe("not installed (optional)");
  expect(missing.fix).toBe("agent shell clis");
  expect(missing.value).toEqual({ command: "codex", resolved: null });
});

// --- auth (credential) check ------------------------------------------------

test("checkAuth: the default credential facts decide status, detail, and fix", () => {
  const base = {
    profile: null,
    storedToken: false,
    ghAuthenticated: false,
    profiles: {},
    pinnedIntegrationId: null,
    harnessIntegrationIds: {},
  };
  const rows: {
    name: string;
    facts: AuthFacts;
    status: CheckStatus;
    detail: string[];
    fix?: string;
  }[] = [
    {
      name: "stored token",
      facts: { ...base, storedToken: true, provider: "gh-token" },
      status: "ok",
      detail: ["stored GitHub token", "gh-token"],
    },
    {
      name: "gh CLI authenticated, no stored token",
      facts: { ...base, ghAuthenticated: true, provider: "gh-cli" },
      status: "ok",
      detail: ["gh CLI"],
    },
    {
      name: "no provider",
      facts: { ...base, provider: null },
      status: "warn",
      detail: ["not authenticated"],
      fix: "agent auth",
    },
    {
      // Only validated names arrive here: the producer sweeps via profileNames() (pinned in env_state.test.ts).
      name: "named profiles line",
      facts: {
        ...base,
        storedToken: true,
        provider: "gh-token",
        profiles: {
          [parseProfileName("fast")]: { provider: null, mode: "proxy" },
          [parseProfileName("work")]: { provider: "gh-token", mode: "direct" },
        },
      },
      status: "ok",
      detail: ["named profiles: fast (no auth, proxy), work (gh-token, direct)"],
    },
  ];
  for (const row of rows) {
    const res = checkAuth(row.facts);
    expect(res.group, row.name).toBe("auth");
    expect(res.status, row.name).toBe(row.status);
    for (const needle of row.detail) expect(res.detail, row.name).toContain(needle);
    expect(res.fix, row.name).toBe(row.fix);
  }
});

// What would drift silently: a detail line that carried its own "run `agent auth`" beside the
// fix row that says the same.
test("checkAuth: a token provider whose stored token is gone states the gap as a fact and leaves the command to the fix", () => {
  const gone = checkAuth({
    storedToken: false,
    ghAuthenticated: false,
    profile: null,
    provider: "gh-token",
    profiles: {},
    pinnedIntegrationId: null,
    harnessIntegrationIds: {},
  });
  expect([gone.status, gone.detail, gone.fix]).toEqual([
    "warn",
    [
      "provider 'gh-token' is selected but no credential resolves",
      "the stored token is missing",
    ].join("\n"),
    "agent auth",
  ]);
});

// What would drift silently: the printed shape of a credential miss at 80 columns, the account
// (39 characters at most) wrapping under its own bullet and both ways out on the fix row.
test("renderReport prints a credential miss as bullets and one fix row at 80 columns: the pinned gh miss at the longest login, and a named slot whose token is gone", async () => {
  const login = "l".repeat(39);
  const pinned = checkAuth({
    storedToken: false,
    ghAuthenticated: false,
    ghUser: login,
    profile: null,
    provider: "gh-cli",
    profiles: {},
    pinnedIntegrationId: null,
    harnessIntegrationIds: {},
  });
  const gone = checkAuth({
    profile: parseProfileName("p"),
    slot: { provider: "gh-token", mode: "proxy" },
    harnessIntegrationIds: {},
    storedToken: false,
    ghAuthenticated: false,
  });
  const { stdout } = await withColumns(80, () =>
    captureChannels(() => renderReport("full", [pinned, gone], new Map(), false)),
  );
  expect(stdout).toContain(
    [
      "  ! Authentication",
      "      \u2022 provider 'gh-cli' is selected but no credential resolves",
      "      \u2022 `gh` is not authenticated as account",
      `        '${login}'`,
      "      \u2192 fix: `gh auth login` for that account, or `agent auth` to switch",
    ].join("\n"),
  );
  expect(stdout).toContain(
    [
      "  ! Authentication",
      "      \u2022 provider 'gh-token' is recorded for profile 'p' but no credential",
      "        resolves",
      "      \u2022 the slot's stored token is missing",
      "      \u2192 fix: agent profile p auth",
    ].join("\n"),
  );
});

/** The gh probe's reading on the default target's gh-cli provider. */
type GhLook = Partial<
  Pick<
    AuthFacts,
    "ghAuthenticated" | "ghUser" | "ghActiveLogin" | "ghCommand" | "ghDetail" | "ghAuthUnproven"
  >
>;

function ghCliAuth(look: GhLook): CheckResult {
  return checkAuth({
    storedToken: false,
    ghAuthenticated: false,
    profile: null,
    provider: "gh-cli",
    profiles: {},
    pinnedIntegrationId: null,
    harnessIntegrationIds: {},
    ...look,
  });
}

test("checkAuth: gh-cli with an UNPROVEN gh probe warns could-not-check, never `gh auth login` advice", () => {
  const unproven = ghCliAuth({ ghAuthUnproven: true });
  expect(unproven.status).toBe("warn");
  expect(unproven.detail).toBe(
    [
      "provider 'gh-cli' is selected but its credential could not be checked",
      "could not check gh authentication " +
        "(`gh auth token` did not run to completion; AUTO - follows gh's active account)",
    ].join("\n"),
  );
  expect(unproven.fix).toBe("agent auth");
  expect(unproven.value).toMatchObject({ ghAuthUnproven: true });
  // An unproven PINNED look names the gh call that timed out and keeps what the completed call
  // said: the pinned call completed (a miss); the status call behind the fallback was the one killed.
  const pinnedDetail =
    "`gh auth token --user work-bot --hostname github.com` exited 1: no oauth token " +
    "found; `gh auth status --hostname github.com` did not complete";
  const unprovenPinned = ghCliAuth({
    ghAuthUnproven: true,
    ghUser: "work-bot",
    ghDetail: pinnedDetail,
  });
  expect(unprovenPinned.status).toBe("warn");
  expect(unprovenPinned.detail).toContain(`could not check gh authentication (${pinnedDetail}; `);
  expect(unprovenPinned.detail).not.toContain("`gh auth token` did not run to completion");
  // A PROVEN miss keeps the confident wording and advice.
  const proven = ghCliAuth({});
  // The detail states the fact; both ways out (gh's login, or another provider) are the fix.
  expect([proven.detail, proven.fix]).toEqual([
    [
      "provider 'gh-cli' is selected but no credential resolves",
      "`gh` is unauthenticated (AUTO - follows gh's active account)",
    ].join("\n"),
    "`gh auth login`, or `agent auth` to switch provider",
  ]);
});

test("checkAuth: a gh-cli verdict names the account it is about and the gh call that served it", () => {
  // A failing AUTO slot names the account it follows: the failure is about octocat's credential.
  const provenNamed = ghCliAuth({ ghActiveLogin: "octocat" });
  expect(provenNamed.detail).toContain(
    "`gh` is unauthenticated (AUTO - currently account octocat)",
  );
  expect(provenNamed.fix).toBe("`gh auth login`, or `agent auth` to switch provider");
  // A PINNED slot's verdict names its account (the probe ran `gh auth token --user`); gh's active one may be fine.
  const pinned = ghCliAuth({ ghUser: "work-bot" });
  expect([pinned.detail, pinned.fix]).toEqual([
    [
      "provider 'gh-cli' is selected but no credential resolves",
      "`gh` is not authenticated as account 'work-bot'",
    ].join("\n"),
    "`gh auth login` for that account, or `agent auth` to switch",
  ]);
  const pinnedOk = ghCliAuth({ ghAuthenticated: true, ghUser: "work-bot" });
  expect(pinnedOk.status).toBe("ok");
  expect(pinnedOk.detail).toContain("gh CLI (`gh auth token --user work-bot`)");
  // A pin gh could not answer with `--user` was served by the plain host-scoped call: the report
  // names the call that ran, never the one it assumed.
  const pinnedServedPlain = ghCliAuth({
    ghAuthenticated: true,
    ghUser: "work-bot",
    ghCommand: "gh auth token --hostname github.com",
  });
  expect(pinnedServedPlain.detail).toContain(
    "gh CLI (`gh auth token --hostname github.com`, account work-bot)",
  );
  // An AUTO slot names the account it follows right now (no hidden information).
  const autoNamed = ghCliAuth({ ghAuthenticated: true, ghActiveLogin: "octocat" });
  expect(autoNamed.status).toBe("ok");
  expect(autoNamed.detail).toContain("gh CLI (`gh auth token`, AUTO - currently account octocat)");
});

// --- live (--live) checks ---------------------------------------------------

test("the live seam skips an absent CLI as not-installed before any wiring is read", async () => {
  expect(await agentProbeDepsFor(() => ({ kind: "absent" })).codex.live(null)).toEqual({
    kind: "skipped",
    reason: "not-installed",
  });
});

// On Windows an npm install leaves a `codex.cmd` shim, which a direct spawn turns into a bare EINVAL.
test("the live seam fails an npm .cmd shim with its note before any wiring is read, never spawning it", async () => {
  const shim = agentProbeDepsFor(() => ({ kind: "found", path: "C:\\npm\\codex.cmd" })).codex;
  expect(await shim.live(null)).toEqual({
    kind: "failed",
    cli: "C:\\npm\\codex.cmd",
    detail:
      "C:\\npm\\codex.cmd is an npm-installed copy of codex this build cannot run; npm uninstall -g @openai/codex, then agent shell clis",
  });
});

// --- setup facts ------------------------------------------------------------

test("the shell census reads each target file for the marker; launchersWired is the config key", async () => {
  const restoreEnv = envSnapshot();
  const home = isolateProxyHome("copilot-health-shell-");
  try {
    const wired = join(home, "rc-wired");
    const bare = join(home, "rc-bare");
    writeFileSync(wired, `before\n# copilot-env shell integration\nsource x\n`);
    writeFileSync(bare, "source y\n");
    const missing = join(home, "rc-missing");
    const deps = {
      shellTargets: () => [wired, bare, missing],
      commandLook: (): CommandLook => ({ kind: "absent" }),
      ...agentDeps({ codex: join(home, "no-codex"), claude: join(home, "no-claude") }),
    };
    const facts = await gatherFacts("setup", {}, deps);
    expect(facts.shell).toMatchObject({
      files: [
        { path: wired, hasIntegration: true },
        { path: bare, hasIntegration: false },
        { path: missing, hasIntegration: false },
      ],
      integrationWired: true,
      launchersWired: false,
    });
    // The marker decides per file; the launchers follow the `shell.launchers` key alone.
    new CopilotEnvConfig().set({ "shell.launchers": true });
    const unwired = await gatherFacts("setup", {}, { ...deps, shellTargets: () => [bare] });
    expect(unwired.shell).toMatchObject({ integrationWired: false, launchersWired: true });
  } finally {
    restoreEnv();
    removeDir(home);
  }
});

test("checkAutoupdate: full status always shown (disabled too); recorded error warns", () => {
  const base = { enabled: false, cooldownDays: 7, lastCheckMs: 0, lastResult: "" };
  const disabled = checkAutoupdate(base);
  expect(disabled.status).toBe("ok");
  expect(disabled.detail).toContain("disabled");
  expect(disabled.detail).toContain("cooldown 7d");
  expect(disabled.detail).toContain("last check never");
  expect(disabled.detail).toContain("last result: (none)");

  const enabled = {
    ...base,
    enabled: true,
    lastCheckMs: 1_700_000_000_000,
    lastResult: "up to date",
  };
  expect(checkAutoupdate(enabled).status).toBe("ok");
  expect(checkAutoupdate(enabled).detail).toContain("enabled");
  expect(checkAutoupdate(enabled).detail).toContain("up to date");

  const errored = { ...enabled, lastResult: "error: the install failed after update" };
  const r = checkAutoupdate(errored);
  expect(r.status).toBe("warn");
  expect(r.fix).toBe("agent update --auto-status");
});

// --- evaluateAll scope filtering --------------------------------------------

test("evaluateAll: each scope yields its own check ids", () => {
  const full: HealthFacts = {
    runtimes: [defaultTarget()],
    bootstrap: BOOTSTRAP_OK,
    proxy: {
      version: "1.10.5",
      bounds: { ok: true, version: "1.10.5" },
      configError: null,
      cooldownSeconds: 604800,
      floatSkips: false,
      resolved: null,
      standalone: false,
    },
    shell: { files: [], integrationWired: true, launchersWired: false, launcherNames: "co" },
    clis: [{ command: "claude", name: "Claude", look: { kind: "absent" } }],
    codex: CODEX_UNCONFIGURED,
    codexHost: CODEX_HOST_UNSUPPORTED,
    claude: {
      home: "/h/.claude",
      settingsPath: "/h/.claude/settings.json",
      settingsExists: false,
      credential: null,
      helperPath: null,
      baseUrl: null,
      baseUrlMatches: false,
      providerMode: "none",
      wired: false,
      otherReason: null,
      directAuth: { kind: "absent", command: null },
      directUsesToken: false,
      identity: { kind: "unjudged" },
    },
    claudeDesktop: { kind: "no-library", enabled: true, installed: false },
    autoupdate: { enabled: false, cooldownDays: 7, lastCheckMs: 0, lastResult: "" },
  };
  const rows: {
    scope: HealthScope;
    facts: HealthFacts;
    exactly?: CheckId[];
    includes?: CheckId[];
  }[] = [
    // The fast probe scope: exactly the two runtime checks.
    {
      scope: "runtime",
      facts: { runtimes: [defaultTarget()] },
      exactly: ["runtime.port", "runtime.pid"],
    },
    {
      scope: "codex",
      facts: { codex: CODEX_UNCONFIGURED, codexHost: CODEX_HOST_UNSUPPORTED },
      exactly: ["setup.codex"],
    },
    {
      scope: "full",
      facts: full,
      includes: [
        "runtime.paths",
        "setup.cli.claude",
        "proxy.package",
        "setup.codex-host",
        "setup.claude",
        "setup.claude-desktop",
        "setup.autoupdate",
      ],
    },
  ];
  for (const row of rows) {
    const ids = evaluateAll(row.scope, row.facts).map((r) => r.id);
    if (row.exactly) expect(ids, row.scope).toEqual(row.exactly);
    for (const id of row.includes ?? []) expect(ids, row.scope).toContain(id);
  }
});

// proxyFloatSkips backs the health engine's Direct-only skip report.
// The wiring-level answer (proxyUnusedEverywhere) and its edge cases live in
// test/harness/wiring/routes.test.ts; this pins the env-pin override the float adds.
describe("proxyFloatSkips", () => {
  const CODEX_DIRECT_TOML = [
    'model_provider = "copilot-env"',
    "",
    "[model_providers.copilot-env]",
    'base_url = "https://api.githubcopilot.com"',
    "",
  ].join("\n");

  test("direct-only skips, but a COPILOT_API_VERSION pin forces the float", () => {
    const dir = tempDir("copilot-health-skips-");
    const restoreEnv = envSnapshot(["COPILOT_API_VERSION"]);
    delete process.env.COPILOT_API_VERSION; // an inherited pin would force the float
    process.env.COPILOT_API_HOME = join(dir, "api-home"); // the Antigravity rendering lands here
    const agyHome = join(dir, "agy-home");
    writeAntigravityDirect();
    const grokHome = join(dir, "grok-home");
    writeGrokDirect(grokHome);
    const opencodeHome = join(dir, "opencode-home");
    writeOpencodeDirect(opencodeHome);
    try {
      const codexHome = join(dir, "codex-home");
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(join(codexHome, "config.toml"), CODEX_DIRECT_TOML);
      const claudeHome = join(dir, "claude-home");
      mkdirSync(claudeHome, { recursive: true });
      writeFileSync(
        join(claudeHome, "settings.json"),
        JSON.stringify({
          apiKeyHelper: directHelperCommand(),
          env: { ANTHROPIC_BASE_URL: "https://api.githubcopilot.com" },
        }),
      );
      const homes = {
        codex: codexHome,
        claude: claudeHome,
        antigravity: agyHome,
        grok: grokHome,
        opencode: opencodeHome,
      };
      expect(proxyFloatSkips(homes)).toBe(true);
      // An env pin is per-invocation intent: the float must run (and health's
      // bounds exemption must not fire) even on a direct-only machine.
      process.env.COPILOT_API_VERSION = "1.2.3";
      expect(proxyFloatSkips(homes)).toBe(false);
    } finally {
      restoreEnv();
      removeDir(dir);
    }
  });
});
