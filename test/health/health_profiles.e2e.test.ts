import { describe } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prepareLaunch } from "../../src/commands/run/launch.ts";
import {
  resetIntegrationIdentityCache,
  setIntegrationProbeFetch,
} from "../../src/copilot/integration_identity.ts";
import { proxyHelperCommand } from "../../src/harness/claude/config.ts";
import { BASE_URL_ENV } from "../../src/harness/claude/inspect.ts";
import { claudeLiveLaunch, claudeLiveOmitEnv } from "../../src/harness/claude/launch.ts";
import { configureCodexConfig } from "../../src/harness/codex/config.ts";
import { codexLiveLaunch } from "../../src/harness/codex/launch.ts";
import type { LaunchPlan, LiveLaunch } from "../../src/harness/harness.ts";
import type { ClaudeFacts } from "../../src/health/agents/claude.ts";
import { checkClaude } from "../../src/health/agents/claude.ts";
import type { CodexFacts } from "../../src/health/agents/codex.ts";
import { checkCodex } from "../../src/health/agents/codex.ts";
import { worstStatus } from "../../src/health/aggregate.ts";
import { checkAuth, checkProfileConsistency, evaluateAll } from "../../src/health/checks.ts";
import {
  type AuthFacts,
  classifyPortState,
  type HealthFacts,
  type NamedRuntimeTarget,
  type ProfileSlotFacts,
  type RuntimeTarget,
  type WatchdogFacts,
} from "../../src/health/facts.ts";
import { gatherFacts } from "../../src/health/probe.ts";
import { agentProbeDepsFor, runLiveCli } from "../../src/health/probe_deps.ts";
import type { CheckId, CheckResult, CheckStatus } from "../../src/health/types.ts";
import { must } from "../../src/lib/errors/assert.ts";
import { openaiBaseUrl, proxyLoopbackOrigin } from "../../src/proxy/port.ts";
import { CopilotEnvConfig } from "../../src/store/env_config.ts";
import { CopilotEnvState } from "../../src/store/env_state.ts";
import { CopilotApiPaths, profileHome } from "../../src/store/paths.ts";
import { type Profile, type ProfileName, parseProfileName } from "../../src/store/profile.ts";
import { writeAntigravityEnv, writeRunState } from "../helpers/agent_files.ts";
import { dryRunChanges, fingerprintTree } from "../helpers/dry_run.ts";
import { envSnapshot, isolateAgentHomes, isolateProxyHome } from "../helpers/env.ts";
import { offlineProbeDeps } from "../helpers/fakes/probe_deps.ts";
import { expect, removeDir, tempDir, test } from "../helpers/testing.ts";
import { agentDeps, probeOf, runIdentity, runOrphan, runPid, runPort } from "./probe_fixture.ts";

// --- fixtures -----------------------------------------------------------------

const restoreEnv = envSnapshot([BASE_URL_ENV]);

const P = parseProfileName("p");

// `skipped` turns the daemon probe into a skipped outcome; otherwise PortState is derived through
// the real classifier, so a fixture can never carry a torn ownership verdict. `pidScanUnproven` is
// the probe fact of that name: the tracked-pid identity scan FAILED.
interface NamedOverrides {
  slot?: ProfileSlotFacts;
  homeExists?: boolean;
  proxyExpected?: boolean;
  port?: number;
  portPersisted?: boolean;
  skipped?: string;
  reachable?: boolean;
  trackedPid?: number | null;
  pidTracked?: boolean;
  pidScanUnproven?: true;
  pidAlive?: boolean;
  identityConfirmed?: boolean | null;
  watchdog?: WatchdogFacts;
}

function namedTarget(name: string, overrides: NamedOverrides = {}): NamedRuntimeTarget {
  const proxyExpected = overrides.proxyExpected ?? true;
  const raw = {
    reachable: overrides.reachable ?? true,
    trackedPid: overrides.trackedPid === undefined ? 4321 : overrides.trackedPid,
    pidTracked: overrides.pidTracked ?? true,
    pidAlive: overrides.pidAlive ?? true,
    identityConfirmed:
      overrides.identityConfirmed === undefined ? true : overrides.identityConfirmed,
  };
  return {
    profile: parseProfileName(name),
    slot: overrides.slot ?? {
      exists: true,
      provider: "gh-token",
      mode: "proxy",
      storedToken: true,
      ghUser: null,
    },
    homeExists: overrides.homeExists ?? true,
    proxyExpected,
    port: overrides.port ?? 4242,
    portPersisted: overrides.portPersisted ?? true,
    probe:
      overrides.skipped === undefined
        ? {
            kind: "probed",
            ...raw,
            ...(overrides.pidScanUnproven ? { pidScanUnproven: true as const } : {}),
            portState: classifyPortState({ proxyExpected, ...raw }),
          }
        : { kind: "skipped", why: overrides.skipped },
    paths: {
      home: "/h/profiles/p",
      configFile: "/h/profiles/p/config.json",
      runDir: "/h/profiles/p/.run/x",
      stateFile: "/h/profiles/p/.run/x/.state.json",
      logFile: "/h/profiles/p/.run/x/.log",
      sqliteDb: "/h/profiles/p/.run/x/db.sqlite",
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

function named(t: RuntimeTarget | undefined): NamedRuntimeTarget {
  if (!t || t.profile === null) throw new Error("expected a named runtime target");
  return t;
}

// --- profile.consistency (pure) -----------------------------------------------

test("profile.consistency: the slot and home shape decide status, detail, and fix", () => {
  const slot = (mode: ProfileSlotFacts["mode"], exists = true): ProfileSlotFacts => ({
    exists,
    provider: exists ? "gh-token" : null,
    mode,
    storedToken: exists,
    ghUser: null,
  });
  const rows: {
    name: string;
    overrides: NamedOverrides;
    status: CheckStatus;
    detail?: string;
    fix?: string;
    fixContains?: string[];
  }[] = [
    { name: "proxy slot with its home", overrides: {}, status: "ok" },
    {
      // A direct slot needs no home, leftover or not.
      name: "direct slot, no home",
      overrides: { slot: slot("direct"), homeExists: false, proxyExpected: false },
      status: "ok",
      detail: "direct",
    },
    {
      name: "home without a slot",
      overrides: { slot: slot(null, false), homeExists: true },
      status: "warn",
      detail: "half-created",
      fixContains: ["agent profile p add", "agent profile p del"],
    },
    {
      name: "proxy slot without a home",
      overrides: { homeExists: false, portPersisted: false },
      status: "warn",
      detail: "no daemon home",
      fix: "agent profile p add",
    },
    {
      name: "slot with no recorded mode",
      overrides: { slot: slot(null) },
      status: "warn",
      detail: "no mode recorded",
      fixContains: ["agent profile p add"],
    },
  ];
  for (const row of rows) {
    const r = checkProfileConsistency(namedTarget("p", row.overrides));
    expect(r.status, row.name).toBe(row.status);
    expect(r.profile, row.name).toBe(P);
    expect(r.scopes, row.name).toContain("runtime");
    if (row.detail !== undefined) expect(r.detail, row.name).toContain(row.detail);
    if (row.fix !== undefined) expect(r.fix, row.name).toBe(row.fix);
    for (const needle of row.fixContains ?? []) expect(r.fix, row.name).toContain(needle);
  }
});

// A default target cannot reach checkProfileConsistency: the RuntimeTarget union makes it a compile error.

// --- named-target severity (pure) ---------------------------------------------

test("named daemon verdicts address the profile on every fix", () => {
  const down: NamedOverrides = {
    reachable: false,
    trackedPid: null,
    pidTracked: false,
    pidAlive: false,
    identityConfirmed: null,
  };
  const autoStartOn = { ...namedTarget("p").watchdog, autoStart: true };
  const rows: {
    name: string;
    check: (t: RuntimeTarget) => CheckResult;
    overrides: NamedOverrides;
    status: CheckStatus;
    fix: string | undefined;
    detail?: string;
  }[] = [
    {
      name: "port: down, auto-start off",
      check: runPort,
      overrides: down,
      status: "fail",
      fix: "agent profile p start",
    },
    {
      name: "pid: down, auto-start off",
      check: runPid,
      overrides: down,
      status: "fail",
      fix: "agent profile p start",
    },
    {
      name: "port: down, auto-start on",
      check: runPort,
      overrides: { ...down, watchdog: autoStartOn },
      status: "ok",
      fix: undefined,
      detail: "starts on demand (daemon.auto-start on)",
    },
    {
      name: "pid: down, auto-start on",
      check: runPid,
      overrides: { ...down, watchdog: autoStartOn },
      status: "ok",
      fix: undefined,
    },
    {
      // The profile's configs bake THIS port, so a foreign occupant genuinely captures its traffic.
      name: "identity: foreign listener",
      check: runIdentity,
      overrides: { identityConfirmed: false },
      status: "warn",
      fix: "free the port (stop the foreign process), then agent profile p start",
      detail: "misroute",
    },
    {
      name: "orphan: untracked daemon of ours",
      check: runOrphan,
      overrides: { pidTracked: false, trackedPid: null, identityConfirmed: true },
      status: "warn",
      fix: "agent profile p stop, then agent profile p start (re-tracks the daemon)",
    },
  ];
  for (const row of rows) {
    const r = row.check(namedTarget("p", row.overrides));
    expect(r.status, row.name).toBe(row.status);
    expect(r.fix, row.name).toBe(row.fix);
    expect(r.profile, row.name).toBe(P);
    if (row.detail !== undefined) expect(r.detail, row.name).toContain(row.detail);
  }
});

// --- evaluateAll row gating -----------------------------------------------------

test("evaluateAll gates the daemon rows on a probed proxy target", () => {
  const rows: {
    name: string;
    overrides: NamedOverrides;
    ids: CheckId[];
    worst?: CheckStatus;
    detail?: string[];
  }[] = [
    {
      name: "direct profile",
      overrides: {
        slot: {
          exists: true,
          provider: "gh-token",
          mode: "direct",
          storedToken: true,
          ghUser: null,
        },
        homeExists: false,
        proxyExpected: false,
        portPersisted: false,
        skipped: "no daemon expected (not a proxy-mode target)",
      },
      ids: ["profile.consistency"],
      worst: "ok",
    },
    {
      // No probes of a candidate port.
      name: "homeless proxy slot",
      overrides: { homeExists: false, portPersisted: false, skipped: "no daemon home on disk" },
      ids: ["profile.consistency"],
      worst: "warn",
    },
    {
      // The daemon was never probed, so its consistency line must not read as "daemon fine".
      name: "homed proxy profile whose port is not persisted here",
      overrides: { portPersisted: false, skipped: "no persisted port on this host" },
      ids: ["profile.consistency"],
      worst: "ok",
      detail: ["no port recorded on this host", "agent profile p start"],
    },
    {
      name: "homed proxy profile with a persisted port",
      overrides: {},
      ids: [
        "profile.consistency",
        "runtime.port",
        "runtime.pid",
        "runtime.paths",
        "runtime.watchdog",
        "runtime.identity",
        "runtime.orphan",
      ],
    },
  ];
  for (const row of rows) {
    const results = evaluateAll("full", { runtimes: [namedTarget("p", row.overrides)] });
    expect(
      results.map((r) => r.id),
      row.name,
    ).toEqual(row.ids);
    for (const r of results) expect(r.profile, row.name).toBe(P);
    if (row.worst !== undefined) expect(worstStatus(results), row.name).toBe(row.worst);
    for (const needle of row.detail ?? []) expect(results[0]?.detail, row.name).toContain(needle);
  }
});

// --- profile auth slot line -----------------------------------------------------

const RESOLVES = { storedToken: true, ghAuthenticated: false };

const NONE_RESOLVES = { storedToken: false, ghAuthenticated: false };
const GH_SLOT = { provider: "gh-cli" as const, mode: "direct" as const };

type NamedAuthFacts = Extract<AuthFacts, { profile: ProfileName }>;

interface NamedAuthRow {
  name: string;
  slot: NamedAuthFacts["slot"];
  resolves: Omit<NamedAuthFacts, "profile" | "slot" | "harnessIntegrationIds">;
  status: CheckStatus;
  detail?: string[];
  exactDetail?: string;
  notDetail?: string;
  fix?: string;
  value?: Record<string, unknown>;
}

const NAMED_AUTH_ROWS: NamedAuthRow[] = [
  {
    name: "provisioned proxy slot",
    slot: { provider: "gh-token", mode: "proxy" },
    resolves: RESOLVES,
    status: "ok",
    detail: ["gh-token", "agent profile p auth --get", "agent profile p start"],
  },
  {
    name: "provisioned direct slot",
    slot: { provider: "gh-token", mode: "direct" },
    resolves: RESOLVES,
    status: "ok",
    detail: ["for Direct"],
    notDetail: "daemon",
  },
  {
    // A missing credential never falls back to the default's.
    name: "no provider recorded",
    slot: { provider: null, mode: "proxy" },
    resolves: NONE_RESOLVES,
    status: "warn",
    detail: ["never fall back"],
    fix: "agent profile p add",
  },
  {
    name: "no slot at all",
    slot: null,
    resolves: NONE_RESOLVES,
    status: "warn",
    fix: "agent profile p add --direct|--proxy",
  },
  {
    // A bare `add` has no previous mode to stick to, so the re-add names the mode.
    name: "no provider and no mode recorded",
    slot: { provider: null, mode: null },
    resolves: NONE_RESOLVES,
    status: "warn",
    fix: "agent profile p add --direct|--proxy",
  },
  {
    // Token provider with no stored token: the slot is provisioned on paper only. The detail
    // states the gap; the command is the fix row's alone.
    name: "gh-token slot whose token is gone",
    slot: { provider: "gh-token", mode: "proxy" },
    resolves: NONE_RESOLVES,
    status: "warn",
    exactDetail: [
      "provider 'gh-token' is recorded for profile 'p' but no credential resolves",
      "the slot's stored token is missing",
    ].join("\n"),
    fix: "agent profile p auth",
  },
  // gh-cli resolves via a live gh login, not a stored token; the wording names the account.
  {
    name: "gh-cli AUTO, authenticated",
    slot: GH_SLOT,
    resolves: { ...NONE_RESOLVES, ghAuthenticated: true },
    status: "ok",
  },
  {
    // A proven miss: gh's login and the slot's re-provision are both the fix row's.
    name: "gh-cli AUTO, unauthenticated",
    slot: GH_SLOT,
    resolves: NONE_RESOLVES,
    status: "warn",
    detail: ["`gh` is unauthenticated (AUTO - follows gh's active account)"],
    fix: "`gh auth login`, or `agent profile p auth` to re-provision the profile",
  },
  {
    name: "gh-cli AUTO following octocat, unauthenticated",
    slot: GH_SLOT,
    resolves: { ...NONE_RESOLVES, ghActiveLogin: "octocat" },
    status: "warn",
    detail: ["`gh` is unauthenticated (AUTO - currently account octocat)"],
    fix: "`gh auth login`, or `agent profile p auth` to re-provision the profile",
  },
  {
    // A PINNED slot's proven miss names its account; gh's active login may be fine.
    name: "gh-cli pinned to work-bot, unauthenticated",
    slot: GH_SLOT,
    resolves: { ...NONE_RESOLVES, ghUser: "work-bot" },
    status: "warn",
    detail: ["`gh` is not authenticated as account 'work-bot'"],
    fix: "`gh auth login` for that account, or `agent profile p auth` to re-provision the profile",
  },
  {
    name: "gh-cli pinned to work-bot, authenticated",
    slot: GH_SLOT,
    resolves: { ...NONE_RESOLVES, ghAuthenticated: true, ghUser: "work-bot" },
    status: "ok",
    detail: ["gh CLI (`gh auth token --user work-bot`)"],
  },
  {
    name: "gh-cli AUTO following octocat, authenticated",
    slot: GH_SLOT,
    resolves: { ...NONE_RESOLVES, ghAuthenticated: true, ghActiveLogin: "octocat" },
    status: "ok",
    detail: ["gh CLI (`gh auth token`, AUTO - currently account octocat)"],
  },
  {
    // gh was never actually asked, so the confident wording and its advice never render.
    name: "gh-cli with an UNPROVEN gh probe",
    slot: GH_SLOT,
    resolves: { ...NONE_RESOLVES, ghAuthUnproven: true },
    status: "warn",
    exactDetail: [
      "provider 'gh-cli' is recorded for profile 'p' but its credential could not be checked",
      "could not check gh authentication " +
        "(`gh auth token` did not run to completion; AUTO - follows gh's active account)",
    ].join("\n"),
    fix: "agent profile p auth",
    value: { ghAuthUnproven: true },
  },
];

test("checkAuth (named): the slot and its credential resolution decide status, detail, and fix", () => {
  for (const row of NAMED_AUTH_ROWS) {
    const r = checkAuth({ profile: P, slot: row.slot, harnessIntegrationIds: {}, ...row.resolves });
    expect(r.status, row.name).toBe(row.status);
    expect(r.profile, row.name).toBe(P);
    expect(r.group, row.name).toBe("auth");
    for (const needle of row.detail ?? []) expect(r.detail, row.name).toContain(needle);
    if (row.exactDetail !== undefined) expect(r.detail, row.name).toBe(row.exactDetail);
    if (row.notDetail !== undefined) expect(r.detail, row.name).not.toContain(row.notDetail);
    if (row.fix !== undefined) expect(r.fix, row.name).toBe(row.fix);
    if (row.value !== undefined) expect(r.value, row.name).toMatchObject(row.value);
  }
});

// --- per-agent wiring checks, named ---------------------------------------------

// (config.toml present or absent, nothing selected) -> the warn's wording and the re-add fix. A wrong
// row tells a profile owner to re-add when the file is fine, or says "not wired" over a present file.
test("checkCodex(named): missing wiring warns with the profile re-add fix", () => {
  const unwired = {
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
  } satisfies CodexFacts;
  const rows: Array<{ override: Partial<Pick<CodexFacts, "configExists">>; detail: string }> = [
    { override: {}, detail: "profile 'p' is not wired into Codex" },
    { override: { configExists: true }, detail: 'not "copilot-env-p"' },
  ];
  for (const row of rows) {
    const r = checkCodex({ ...unwired, ...row.override }, P);
    expect({ override: row.override, status: r.status, profile: r.profile, fix: r.fix }).toEqual({
      override: row.override,
      status: "warn",
      profile: P,
      fix: "agent profile p add",
    });
    expect(r.detail, JSON.stringify(row.override)).toContain(row.detail);
  }
});

test("checkClaude(named): missing wiring warns; a stale proxy port points at the profile re-add", () => {
  // `satisfies` keeps the literal arm narrow so the spreads below can flip arms.
  const base = {
    home: "/h/.claude",
    settingsPath: join("/h/.claude", "settings-p.json"),
    settingsExists: false,
    wired: false,
    credential: null,
    helperPath: null,
    baseUrl: null,
    baseUrlMatches: false,
    providerMode: "none",
    otherReason: null,
    directAuth: { kind: "absent", command: null },
    directUsesToken: false,
    identity: { kind: "unjudged" },
  } satisfies ClaudeFacts;
  const unwired = checkClaude(base, P);
  expect(unwired.status).toBe("warn");
  expect(unwired.profile).toBe(P);
  expect(unwired.detail).toContain("profile 'p' is not wired into Claude");
  expect(unwired.fix).toBe("agent profile p add");
  // The default keeps its historical informational verdict.
  expect(checkClaude(base, null).status).toBe("ok");

  const stale = checkClaude(
    {
      ...base,
      settingsExists: true,
      wired: true,
      credential: "command",
      helperPath: join("/h/.claude", "copilot-proxy-token-p.sh"),
      baseUrl: "http://127.0.0.1:9999",
      baseUrlMatches: false,
      providerMode: "proxy",
    },
    P,
  );
  expect(stale.status).toBe("warn");
  expect(stale.fix).toContain("agent profile p add");

  // Foreign wiring in the profile's settings file is drift: the profile promises managed wiring, and
  // the writer refuses to overwrite an unmanaged file, so the fix names the removal first.
  const other = checkClaude(
    {
      ...base,
      settingsExists: true,
      helperPath: "/opt/x/helper.sh",
      providerMode: "other",
      otherReason: "custom",
    },
    P,
  );
  expect(other.status).toBe("warn");
  expect(other.detail).toContain("expects managed wiring");
  expect(other.fix).toContain(join("/h/.claude", "settings-p.json"));
  expect(other.fix).toContain("agent profile p add");
  expect(
    checkClaude(
      {
        ...base,
        settingsExists: true,
        helperPath: "/opt/x/helper.sh",
        providerMode: "other",
        otherReason: "custom",
      },
      null,
    ).status,
  ).toBe("ok");
});

test("named wiring in the OTHER mode than the slot records warns as an interrupted rewire", () => {
  // (recorded mode) against a wiring that is direct -> green when they agree, the interrupted-rewire
  // warn when they do not. A wrong row greens a profile whose two halves disagree.
  const codexDirect = {
    home: "/c",
    configExists: true,
    providerSelected: true,
    providerMode: "direct",
    modelProvider: "copilot-env-p",
    baseUrl: "https://api.githubcopilot.com",
    baseUrlMatches: true,
    envKeyMatches: true,
    providerWired: true,
    credential: "command",
    envFilePresent: false,
    envKeyInDotenv: false,
    envKeyInEnviron: false,
    tokenAvailable: false,
    directAuth: { kind: "absent", command: null },
    directUsesToken: true,
    identity: { kind: "unjudged" },
    directNeedsNoGh: true,
    otherReason: null,
  } satisfies CodexFacts;
  const rows: Array<{
    override: Pick<CodexFacts, "expectedMode">;
    status: CheckStatus;
    detail?: string;
    fix?: string;
  }> = [
    {
      override: { expectedMode: "proxy" },
      status: "warn",
      detail: "recorded mode is proxy",
      fix: "agent profile p add",
    },
    { override: { expectedMode: "direct" }, status: "ok" },
  ];
  for (const row of rows) {
    const r = checkCodex({ ...codexDirect, ...row.override }, P);
    expect({ override: row.override, status: r.status, fix: r.fix }).toEqual({
      override: row.override,
      status: row.status,
      fix: row.fix,
    });
    if (row.detail !== undefined) {
      expect(r.detail, String(row.override.expectedMode)).toContain(row.detail);
    }
  }

  const claudeProxy = checkClaude(
    {
      home: "/h/.claude",
      settingsPath: join("/h/.claude", "settings-p.json"),
      settingsExists: true,
      wired: true,
      credential: "command",
      helperPath: join("/h/.claude", "copilot-proxy-token-p.sh"),
      baseUrl: "http://127.0.0.1:4555",
      baseUrlMatches: true,
      providerMode: "proxy",
      otherReason: null,
      directAuth: { kind: "absent", command: null },
      directUsesToken: false,
      identity: { kind: "unjudged" },
      expectedMode: "direct",
    },
    P,
  );
  expect(claudeProxy.status).toBe("warn");
  expect(claudeProxy.detail).toContain("recorded mode is direct");
  expect(claudeProxy.fix).toBe("agent profile p add");
});

// --- --live argv + env scrub -----------------------------------------------------

test("the --live launch is the launcher's start minus interactivity, never the Direct-detect argv", async () => {
  // What would drift silently: health borrowing `--bare` (auth through the apiKeyHelper alone, no
  // settings discovery) or `--model` from the detect descriptor, which no `cl`/`cx` session passes.
  // The launcher's plan is read off a scratch state, the default and `p` both Direct, on the dry
  // run's overlay (the wiring hook's writes land nowhere); the identity probe the hook runs for a
  // slot without a stored pair is stubbed to accept.
  const homes = isolateAgentHomes("copilot-health-live-");
  // The default launch scrubs a local proxy URL the shell exports; the probe scrubs nothing, so
  // the two agree only over a shell that exports none.
  delete process.env[BASE_URL_ENV];
  try {
    const state = new CopilotEnvState();
    state.recordDefaultMode("direct");
    state.commitProfile(P, {
      credential: { kind: "stored", provider: "gh-token", token: "tok" },
      mode: "direct",
    });
    setIntegrationProbeFetch(() =>
      Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 })),
    );
    for (const profile of [null, P] as Profile[]) {
      const claude = claudeLiveLaunch(homes.claudeHome, profile);
      const codex = codexLiveLaunch(homes.codexHome, profile);
      for (const launch of [claude, codex]) {
        expect(launch.args).not.toContain("--bare");
        expect(launch.args).not.toContain("--model");
      }
      // The selector and the scrub are the launcher's own, read off its plan for the same profile.
      const {
        result: [claudePlan, codexPlan],
      } = await dryRunChanges(
        async (): Promise<[LaunchPlan, LaunchPlan]> => [
          must(
            await prepareLaunch({ kind: "claude", profile, relaxed: false, args: [] }),
            "a wired profile has a claude launch plan",
          ),
          must(
            await prepareLaunch({ kind: "codex", profile, relaxed: false, args: [] }),
            "a wired profile has a codex launch plan",
          ),
        ],
      );
      const selector = (args: string[], flag: string) => {
        const i = args.indexOf(flag);
        return i === -1 ? [] : args.slice(i, i + 2);
      };
      expect(selector(claude.args, "--settings")).toEqual(selector(claudePlan.args, "--settings"));
      expect(selector(codex.args, "--profile")).toEqual(selector(codexPlan.args, "--profile"));
      expect(claude.omitEnv).toEqual(claudePlan.scrub);
      expect(codex.omitEnv).toEqual(codexPlan.scrub);
      // External fact: Claude namespaces its keychain entry by CLAUDE_CONFIG_DIR, so exporting even
      // the default dir hides a keychain-held key from the probe that a real session reads.
      expect(claude.env).toEqual({});
    }
  } finally {
    setIntegrationProbeFetch(null);
    resetIntegrationIdentityCache();
    restoreEnv();
    removeDir(homes.dir);
  }
});

test("a --live exit 0 counts only when the stream carries the model's answer", async () => {
  // External fact neither CLI enforces for us: with the user's real hooks running, a
  // UserPromptSubmit hook that stops the prompt makes claude exit 0 after zero model turns, and
  // health must not read that as "responded". The event shapes are the CLIs' own JSON-lines output.
  const CLAUDE_ANSWER =
    '{"type":"system","subtype":"init"}\n' +
    '{"type":"assistant","message":{"content":[{"type":"text","text":"OK"}]}}\n' +
    '{"type":"result","num_turns":1,"is_error":false}';
  const CLAUDE_HOOK_STOP =
    '{"type":"system","subtype":"init"}\n{"type":"result","num_turns":0,"is_error":false}';
  const CODEX_ANSWER =
    '{"type":"turn.started"}\n{"type":"item.completed","item":{"type":"agent_message","text":"OK"}}\n{"type":"turn.completed"}';
  const CODEX_NO_ANSWER =
    '{"type":"item.completed","item":{"type":"error","message":"hooks bypassed"}}\n{"type":"turn.completed"}';
  const cases: [LiveLaunch, string, boolean][] = [
    [claudeLiveLaunch("/h", null), CLAUDE_ANSWER, true],
    [claudeLiveLaunch("/h", null), CLAUDE_HOOK_STOP, false],
    [codexLiveLaunch("/h", null), CODEX_ANSWER, true],
    [codexLiveLaunch("/h", null), CODEX_NO_ANSWER, false],
  ];
  for (const [launch, stdout, answered] of cases) {
    expect(launch.answered(stdout)).toBe(answered);
  }
  // The mechanism: runLiveCli turns an exit 0 without an answer into a failed probe that shows why.
  // The stream rides an env var, so no argv quoting is involved.
  // This runtime stands in for the CLI at the spawn.
  const asThisRuntime = process.execPath;
  const hookStopped = await runLiveCli(
    {
      ...claudeLiveLaunch("/h", null),
      args: ["-e", "console.log(process.env.HOOK_STOP_STREAM)"],
      env: { HOOK_STOP_STREAM: CLAUDE_HOOK_STOP },
    },
    asThisRuntime,
  );
  expect(hookStopped.kind).toBe("failed");
  expect(hookStopped.kind === "failed" ? hookStopped.detail : "").toContain(
    'exit 0 without a model answer\n{"type":"system","subtype":"init"}',
  );
  // A failed exit whose stream ends in claude's result event reports the event's `result` text,
  // not the counters the one-line event opens with.
  const apiError = await runLiveCli(
    {
      ...claudeLiveLaunch("/h", null),
      args: ["-e", "console.log(process.env.API_ERROR_STREAM); process.exit(1)"],
      env: {
        API_ERROR_STREAM:
          '{"type":"system","subtype":"init"}\n' +
          '{"duration_api_ms":0,"total_cost_usd":0,"usage":{"input_tokens":0},"is_error":true,' +
          '"api_error_status":400,"result":"API Error: 400 model x does not support reasoning effort","type":"result"}',
      },
    },
    asThisRuntime,
  );
  expect(apiError.kind === "failed" ? apiError.detail : "").toBe(
    '{"type":"system","subtype":"init"}\nAPI Error: 400 model x does not support reasoning effort',
  );
});

test("a named Claude live probe scrubs ANTHROPIC_BASE_URL; the default scrubs nothing", async () => {
  // Only a named profile drops the var: env would beat its settings file and answer with the DEFAULT wiring.
  expect(claudeLiveOmitEnv(null)).toEqual([]);
  expect(claudeLiveOmitEnv(P)).toEqual(["ANTHROPIC_BASE_URL"]);
  // The mechanism: runLiveCli really drops the requested vars from the child env.
  process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:9999";
  try {
    const probe = (omitEnv: readonly string[]) => {
      const launch: LiveLaunch = {
        args: ["-e", "process.exit(process.env.ANTHROPIC_BASE_URL ? 1 : 0)"],
        env: { CLAUDE_CONFIG_DIR: tempDir("copilot-health-profiles-") },
        omitEnv,
        answered: () => true,
      };
      return runLiveCli(launch, process.execPath);
    };
    expect((await probe(claudeLiveOmitEnv(P))).kind).toBe("ok");
    expect((await probe(claudeLiveOmitEnv(null))).kind).toBe("failed");
  } finally {
    restoreEnv();
  }
});

// --- gatherFacts seams (seeded profile fixtures) --------------------------------

test("a named target's daemon is probed only on a proxy slot with a home and a persisted port; a homed reservation outliving its slot is probed on its recorded port", async () => {
  const home = isolateProxyHome("copilot-health-targets-");
  try {
    const store = new CopilotEnvState();
    const a = parseProfileName("a-direct");
    const b = parseProfileName("b-proxy");
    const c = parseProfileName("c-half");
    store.commitProfile(a, {
      credential: { kind: "stored", provider: "gh-token", token: "tok-a" },
      mode: "direct",
    });
    store.commitProfile(b, {
      credential: { kind: "stored", provider: "gh-token", token: "tok-b" },
      mode: "proxy",
    });
    mkdirSync(profileHome(b), { recursive: true });
    writeRunState({ port: 4555 }, b);
    mkdirSync(join(home, "profiles", "c-half"), { recursive: true });
    // d-leftover: a home and a reservation outliving their slot (an interrupted del). Named incident:
    // the 2026-12-11 review of expectedProxyPort, whose first cut answered 0 for a slotless profile,
    // so health probed port 0 here. A recorded port answers before any slot reading.
    const d = parseProfileName("d-leftover");
    mkdirSync(profileHome(d), { recursive: true });
    writeRunState({ port: 4556 }, d);

    const probed: string[] = [];
    const deps = offlineProbeDeps({
      reach: async (url) => {
        probed.push(url);
        return false;
      },
      ...agentDeps({ codex: join(home, "no-codex"), claude: join(home, "no-claude") }),
    });
    const target = async (profile: ProfileName) =>
      named((await gatherFacts("proxy", { profile }, deps)).runtimes?.[0]);

    const aTarget = await target(a);
    expect(aTarget.proxyExpected).toBe(false);
    expect(aTarget.homeExists).toBe(false);
    expect(aTarget.probe.kind).toBe("skipped");
    const bTarget = await target(b);
    expect(bTarget.proxyExpected).toBe(true);
    expect(bTarget.homeExists).toBe(true);
    expect(bTarget.port).toBe(4555);
    expect(bTarget.portPersisted).toBe(true);
    expect(bTarget.probe.kind).toBe("probed");
    // c-half: a homed daemon MAY be running, but with no persisted port there is nothing safe to probe.
    const cTarget = await target(c);
    expect(cTarget.proxyExpected).toBe(true);
    expect(cTarget.slot.exists).toBe(false);
    expect(cTarget.portPersisted).toBe(false);
    expect(cTarget.probe.kind).toBe("skipped");
    const dTarget = await target(d);
    expect(dTarget.proxyExpected).toBe(true);
    expect(dTarget.slot.exists).toBe(false);
    expect(dTarget.port).toBe(4556);
    expect(dTarget.portPersisted).toBe(true);
    expect(dTarget.probe.kind).toBe("probed");
    // Never a-direct's or c-half's unpersisted candidates.
    expect(probed).toEqual([`${proxyLoopbackOrigin(4555)}/`, `${proxyLoopbackOrigin(4556)}/`]);
  } finally {
    restoreEnv();
    removeDir(home);
  }
});

test("a named profile narrows gathering to its target and excludes account-wide facts", async () => {
  const home = isolateProxyHome("copilot-health-narrow-");
  try {
    const store = new CopilotEnvState();
    store.commitProfile(P, {
      credential: { kind: "stored", provider: "gh-token", token: "tok-p" },
      mode: "proxy",
    });
    mkdirSync(profileHome(P), { recursive: true });
    writeRunState({ port: 4555 }, P);

    const codexHome = join(home, "codex-home");
    configureCodexConfig(codexHome, {
      mode: "proxy",
      profile: P,
      baseUrl: openaiBaseUrl("4555"),
      credential: { kind: "command" },
    });
    const claudeHome = join(home, "claude-home");
    mkdirSync(claudeHome, { recursive: true });
    writeFileSync(
      join(claudeHome, "settings-p.json"),
      JSON.stringify({
        apiKeyHelper: proxyHelperCommand(P),
        env: { ANTHROPIC_BASE_URL: proxyLoopbackOrigin(4555) },
      }),
    );

    const probed: string[] = [];
    const facts = await gatherFacts(
      "full",
      { profile: P },
      offlineProbeDeps({
        reach: async (url) => {
          probed.push(url);
          return false;
        },
        ...agentDeps({ codex: codexHome, claude: claudeHome }),
      }),
    );
    expect(facts.profile).toBe(P);
    expect(facts.runtimes?.map((t) => t.profile)).toEqual([P]);
    expect(probed).toEqual([`${proxyLoopbackOrigin(4555)}/`]);
    expect(facts.bootstrap).toBeUndefined();
    expect(facts.proxy).toBeUndefined();
    expect(facts.shell).toBeUndefined();
    expect(facts.clis).toBeUndefined();
    expect(facts.codexHost).toBeUndefined();
    expect(facts.autoupdate).toBeUndefined();
    // The credential line is the profile's own slot, never the default's.
    expect(facts.auth).toMatchObject({
      profile: P,
      slot: { provider: "gh-token", mode: "proxy" },
    });
    expect(facts.codex?.providerMode).toBe("proxy");
    expect(facts.codex?.providerWired).toBe(true);
    expect(facts.claude?.providerMode).toBe("proxy");
    expect(facts.claude?.baseUrlMatches).toBe(true);
    expect(facts.claude?.settingsPath).toBe(join(claudeHome, "settings-p.json"));

    const results = evaluateAll("full", facts);
    const ids = results.map((r) => r.id);
    expect(ids).toContain("profile.consistency");
    expect(ids).toContain("runtime.port");
    expect(ids).toContain("setup.auth");
    expect(ids).toContain("setup.codex");
    expect(ids).toContain("setup.claude");
    for (const absent of [
      "bootstrap.version",
      "bootstrap.runtime",
      "bootstrap.nodeModules",
      "proxy.package",
      "setup.shell",
      "setup.launchers",
      "setup.codex-host",
      "setup.autoupdate",
    ]) {
      expect(ids).not.toContain(absent);
    }
    for (const r of results) expect(r.profile).toBe(P);
  } finally {
    restoreEnv();
    removeDir(home);
  }
});

// --- zero writes over a seeded home ----------------------------------------------

test("health gathering does zero writes over a home with seeded profiles, and creates nothing over an absent one", async () => {
  // No port reservation for the homeless proxy slot, no state, activity, or home creation anywhere.
  const home = isolateProxyHome("copilot-health-zerowrites-");
  try {
    const store = new CopilotEnvState();
    store.commitProfile(P, {
      credential: { kind: "stored", provider: "gh-token", token: "tok-p" },
      mode: "proxy",
    });
    mkdirSync(profileHome(P), { recursive: true });
    writeRunState({ port: 4555 }, P);
    // A proxy slot with NO home: its resolvePort answer is an unreserved candidate that must not persist.
    const q = parseProfileName("q-homeless");
    store.commitProfile(q, {
      credential: { kind: "stored", provider: "gh-token", token: "tok-q" },
      mode: "proxy",
    });
    mkdirSync(join(home, "profiles", "r-half"), { recursive: true });

    const before = fingerprintTree(home);
    const deps = offlineProbeDeps({
      ...agentDeps({ codex: join(home, "no-codex"), claude: join(home, "no-claude") }),
    });
    await gatherFacts("proxy", {}, deps); // the default sweep
    await gatherFacts("full", { profile: P }, deps); // narrowed, homed proxy
    await gatherFacts("full", { profile: q }, deps); // narrowed, homeless slot
    await gatherFacts("runtime", { profile: parseProfileName("r-half") }, deps);
    const after = fingerprintTree(home);
    expect(after).toEqual(before);

    // An absent home: gatherFacts must not mkdir it, nor a run dir or port reservation beside it.
    const root = tempDir("copilot-health-zerowrites-absent-");
    try {
      const absent = join(root, "api-home");
      process.env.COPILOT_API_HOME = absent;
      const facts = await gatherFacts(
        "proxy",
        {},
        offlineProbeDeps({
          ...agentDeps({ codex: join(root, "codex-home"), claude: join(root, "claude-home") }),
        }),
      );
      expect(facts.runtimes?.map((t) => t.profile)).toEqual([null]);
      expect(existsSync(absent)).toBe(false);
      expect(readdirSync(root)).toEqual([]);
    } finally {
      removeDir(root);
    }
  } finally {
    restoreEnv();
    removeDir(home);
  }
});

/** The store contract of a static wiring, with the command shape as the control: the slot is never
 *  asked for a credential and no gh probe runs, in either mode; freshness is the ONE store question
 *  it asks. */
async function expectStaticWiringAsksStoreForFreshnessOnly(
  store: CopilotEnvState,
  home: string,
  codexHome: string,
): Promise<void> {
  // A gh-cli slot makes the command shape probe gh (the control); the static shape carries the
  // value in the config, so the same slot is never asked and no gh probe runs.
  store.commitProfile(P, { credential: { kind: "gh-cli", ghUser: null }, mode: "direct" });
  let ghProbes = 0;
  const ghCounting = offlineProbeDeps({
    ...agentDeps({ codex: codexHome, claude: join(home, "no-claude") }),
    directAuth: () => {
      ghProbes += 1;
      return Promise.resolve({ kind: "absent", command: null });
    },
  });
  const commandShape = await gatherFacts("codex", { profile: P }, ghCounting);
  expect(commandShape.codex?.credential).toBe("command");
  expect(commandShape.codex?.directNeedsNoGh).toBe(false);
  expect(ghProbes).toBe(1);

  configureCodexConfig(codexHome, {
    mode: "direct",
    direct: null,
    profile: P,
    credential: { kind: "static", token: "tok-p" },
  });
  const staticShape = await gatherFacts("codex", { profile: P }, ghCounting);
  expect(staticShape.codex?.providerMode).toBe("direct");
  expect(staticShape.codex?.credential).toBe("static");
  expect(staticShape.codex?.directNeedsNoGh).toBe(true);
  expect(ghProbes).toBe(1);
  // The store is not consulted for a static wiring: no provider fact, and a gh-cli slot has no
  // stored value to compare the baked one against.
  expect(staticShape.codex?.provider).toBeUndefined();
  expect(staticShape.codex?.bakedCredential).toBe("unchecked");
  expect(evaluateAll("codex", staticShape)[0]?.status).toBe("ok");

  // The identity compare asks the same slot: the default's static wiring, with its port recorded
  // and the store unreadable (EACCES), still reports, the identity unjudged like the freshness;
  // the command shape keeps the strict read. chmod 000 binds no root and no Windows ACL, so the
  // unreadable store is posed only where it holds.
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    configureCodexConfig(codexHome, {
      mode: "direct",
      direct: null,
      credential: { kind: "static", token: "tok-default" },
    });
    writeRunState({ port: 4141 });
    const stateFile = new CopilotApiPaths().stateStoreFile;
    chmodSync(stateFile, 0o000);
    try {
      const unreadable = await gatherFacts("codex", {}, ghCounting);
      expect(unreadable.codex?.credential).toBe("static");
      expect(unreadable.codex?.identity).toEqual({ kind: "unjudged" });
      expect(evaluateAll("codex", unreadable)[0]?.status).toBe("ok");
    } finally {
      chmodSync(stateFile, 0o600);
    }
  }

  // Freshness is the ONE store question a static wiring asks: equal to the stored token is
  // fresh; a rotated store (agent auth after the wire) is stale and names the profile's rewire.
  store.commitProfile(P, {
    credential: { kind: "stored", provider: "gh-token", token: "tok-p" },
    mode: "direct",
  });
  const fresh = await gatherFacts("codex", { profile: P }, ghCounting);
  expect(fresh.codex?.bakedCredential).toBe("fresh");
  expect(evaluateAll("codex", fresh)[0]?.status).toBe("ok");
  store.commitProfile(P, {
    credential: { kind: "stored", provider: "gh-token", token: "tok-rotated" },
    mode: "direct",
  });
  const stale = await gatherFacts("codex", { profile: P }, ghCounting);
  expect(stale.codex?.bakedCredential).toBe("stale");
  const staleResult = evaluateAll("codex", stale)[0];
  expect(staleResult?.status).toBe("warn");
  expect(staleResult?.detail).toContain("out of step with the store");
  expect(staleResult?.detail).not.toContain("tok-");
  expect(staleResult?.fix).toBe(`agent profile ${P} add`);
  expect(ghProbes).toBe(1);

  // A PROXY static wiring skips gh the same way, but the direct-only JSON field stays false:
  // "needs no gh" is a Direct verdict, never a proxy one.
  configureCodexConfig(codexHome, {
    mode: "proxy",
    profile: P,
    baseUrl: openaiBaseUrl("4555"),
    credential: { kind: "static", token: "proxy-key" },
  });
  const proxyStatic = await gatherFacts("codex", { profile: P }, ghCounting);
  expect(proxyStatic.codex?.providerMode).toBe("proxy");
  expect(proxyStatic.codex?.credential).toBe("static");
  expect(proxyStatic.codex?.directNeedsNoGh).toBe(false);
  expect(ghProbes).toBe(1);
}

test("gatherFacts narrowed to a DIRECT profile inspects direct wiring with the profile's credential", async () => {
  const home = isolateProxyHome("copilot-health-narrowdirect-");
  try {
    const store = new CopilotEnvState();
    store.commitProfile(P, {
      credential: { kind: "stored", provider: "gh-token", token: "tok-p" },
      mode: "direct",
    });

    const codexHome = join(home, "codex-home");
    configureCodexConfig(codexHome, {
      mode: "direct",
      direct: null,
      profile: P,
      credential: { kind: "command" },
    });

    const facts = await gatherFacts(
      "codex",
      { profile: P },
      offlineProbeDeps({
        ...agentDeps({ codex: codexHome, claude: join(home, "no-claude") }),
      }),
    );
    // The slot's stored token means Direct needs no gh.
    expect(facts.codex?.providerMode).toBe("direct");
    expect(facts.codex?.providerWired).toBe(true);
    expect(facts.codex?.directNeedsNoGh).toBe(true);
    expect(facts.codex?.provider).toBe("gh-token");
    const results = evaluateAll("codex", facts);
    expect(results.map((r) => r.id)).toEqual(["setup.codex"]);
    expect(results[0]?.status).toBe("ok");
    expect(results[0]?.profile).toBe(P);

    await expectStaticWiringAsksStoreForFreshnessOnly(store, home, codexHome);
  } finally {
    restoreEnv();
    removeDir(home);
  }
});

// What would drift silently: a named health run resolving a proxy port for a Direct slot. Named
// incident: on 2026-12-11, with `daemon.port`, `daemon.min-port`, and `daemon.max-port` on one
// value, a Direct named profile's wiring scope threw `no free port left in range` from the
// candidate scan instead of reporting, and the runtime scope reached the same scan for its snapshot.
test("gatherFacts on a DIRECT profile under a single-port range reports its wiring and its runtime target, scanning no candidate port; a loopback table on port 0 is not wired", async () => {
  const home = isolateProxyHome("copilot-health-oneport-");
  try {
    const store = new CopilotEnvState();
    store.commitProfile(P, {
      credential: { kind: "stored", provider: "gh-token", token: "tok-p" },
      mode: "direct",
    });
    const codexHome = join(home, "codex-home");
    configureCodexConfig(codexHome, {
      mode: "direct",
      direct: null,
      profile: P,
      credential: { kind: "command" },
    });
    // The range is the default daemon's port alone: a candidate scan for p has nothing to give.
    new CopilotEnvConfig().set({
      "daemon.port": 4545,
      "daemon.min-port": 4545,
      "daemon.max-port": 4545,
    });
    const deps = offlineProbeDeps({
      ...agentDeps({ codex: codexHome, claude: join(home, "no-claude") }),
    });
    const wiring = await gatherFacts("codex", { profile: P }, deps);
    expect(wiring.codex?.providerMode).toBe("direct");
    expect(wiring.codex?.providerWired).toBe(true);
    const target = named((await gatherFacts("runtime", { profile: P }, deps)).runtimes?.[0]);
    expect(target.proxyExpected).toBe(false);
    expect(target.port).toBeNull();
    expect(target.probe.kind).toBe("skipped");
    // A hand-edited loopback table on port 0 matches "no port expected" no more than any other.
    configureCodexConfig(codexHome, {
      credential: { kind: "command" },
      mode: "proxy",
      profile: P,
      baseUrl: "http://127.0.0.1:0/v1",
    });
    const edited = await gatherFacts("codex", { profile: P }, deps);
    expect(edited.codex?.baseUrlMatches).toBe(false);
    expect(edited.codex?.providerWired).toBe(false);
  } finally {
    restoreEnv();
    removeDir(home);
  }
});

// What would drift silently: the `--live` start judgment resolving a proxy port for a Direct slot.
// Named incident: on 2026-12-11, with `daemon.port`, `daemon.min-port`, and `daemon.max-port` on
// one value, `agent health --live` on a Direct named profile threw `no free port left in range`
// from antigravityLiveStart's candidate scan before any probe ran. `agy` is made found so the
// judgment runs; the refusal it returns is the row, and nothing is spawned.
test("agent health --live on a DIRECT profile under a single-port range judges the agy start and reports its refusal, scanning no candidate port", async () => {
  const home = isolateProxyHome("copilot-health-oneport-live-");
  try {
    new CopilotEnvState().commitProfile(P, {
      credential: { kind: "stored", provider: "gh-token", token: "tok-p" },
      mode: "direct",
    });
    new CopilotEnvConfig().set({
      "daemon.port": 4545,
      "daemon.min-port": 4545,
      "daemon.max-port": 4545,
    });
    const agyFound = join(home, "agy");
    const deps = offlineProbeDeps({
      agents: agentProbeDepsFor((command) =>
        command === "agy" ? { kind: "found", path: agyFound } : { kind: "absent" },
      ),
    });
    const facts = await gatherFacts("antigravity", { live: true, profile: P }, deps);
    expect(facts.live?.antigravity).toEqual({
      kind: "failed",
      cli: "agy",
      detail: expect.stringContaining("agy is not wired for this profile"),
    });
  } finally {
    restoreEnv();
    removeDir(home);
  }
});

// What would drift silently: the `--live` start launching agy at a rendering that is not this
// profile's wiring. Named incident: the 2026-12-11 landing gate of expectedProxyPort: a Direct
// named profile under the single-port range, its `AGY_LLM_GATEWAY_URL` hand-edited to
// `http://127.0.0.1:0`, read wired and launched agy against that endpoint. The start refuses it
// the way it refuses an absent rendering, naming the sync.
test("agent health --live on a DIRECT profile under a single-port range refuses an agy rendering that is not this profile's wiring, naming the sync, instead of launching", async () => {
  const home = isolateProxyHome("copilot-health-oneport-rendering-");
  try {
    new CopilotEnvState().commitProfile(P, {
      credential: { kind: "stored", provider: "gh-token", token: "tok-p" },
      mode: "direct",
    });
    new CopilotEnvConfig().set({
      "daemon.port": 4545,
      "daemon.min-port": 4545,
      "daemon.max-port": 4545,
    });
    // The file a hand edit leaves: a loopback gateway on port 0, which no slot of ours expects.
    writeAntigravityEnv(P, {
      route: { mode: "proxy", port: "0" },
      token: "gho_x",
      models: ["claude-haiku-5.5"],
    });
    const deps = offlineProbeDeps({
      agents: agentProbeDepsFor((command) =>
        command === "agy" ? { kind: "found", path: join(home, "agy") } : { kind: "absent" },
      ),
    });
    const facts = await gatherFacts("antigravity", { live: true, profile: P }, deps);
    expect(facts.live?.antigravity).toEqual({
      kind: "failed",
      cli: "agy",
      detail: expect.stringMatching(/http:\/\/127\.0\.0\.1:0.*agent profile p sync --antigravity/),
    });
  } finally {
    restoreEnv();
    removeDir(home);
  }
});

// --- --live narrowing --------------------------------------------------------------

test("--live probes run for the narrowed profile alone, else for the default alone", async () => {
  const home = isolateProxyHome("copilot-health-live-");
  try {
    const store = new CopilotEnvState();
    store.commitProfile(P, {
      credential: { kind: "stored", provider: "gh-token", token: "tok-p" },
      mode: "direct",
    });
    const b = parseProfileName("b-proxy");
    store.commitProfile(b, {
      credential: { kind: "stored", provider: "gh-token", token: "tok-b" },
      mode: "proxy",
    });
    mkdirSync(profileHome(b), { recursive: true });
    const seen: { agent: string; profile: Profile }[] = [];
    const skipped = (agent: string) => async (profile: Profile) => {
      seen.push({ agent, profile });
      return { kind: "skipped", reason: "not-installed" } as const;
    };
    const deps = offlineProbeDeps({
      ...agentDeps(
        { codex: join(home, "no-codex"), claude: join(home, "no-claude") },
        { codex: skipped("codex"), claude: skipped("claude") },
      ),
      shellTargets: () => [],
      commandLook: () => ({ kind: "absent" }),
    });

    const narrowed = await gatherFacts("full", { live: true, profile: P }, deps);
    expect(seen.map((call) => call.profile)).toEqual([P, P]);
    expect(narrowed.live?.codex?.kind).toBe("skipped");
    expect(narrowed.live?.claude?.kind).toBe("skipped");

    // The default sweep runs exactly the default's two probes, never one per named profile.
    seen.length = 0;
    await gatherFacts("full", { live: true }, deps);
    expect(seen.map((call) => call.profile)).toEqual([null, null]);
  } finally {
    restoreEnv();
    removeDir(home);
  }
});

test("an UNPROVEN gh probe travels from the directAuth seam into both auth fact rows", async () => {
  // ghResolutionFacts (probe.ts, the auth job) projects an unproven DirectAuthFacts into
  // ghAuthUnproven for both targets; dropping it silently restores the confident "gh is
  // unauthenticated" render.
  const home = isolateProxyHome("copilot-health-unproven-gh-");
  try {
    const store = new CopilotEnvState();
    store.setCredential(null, { kind: "gh-cli", ghUser: null });
    store.commitProfile(P, { credential: { kind: "gh-cli", ghUser: null }, mode: "direct" });
    const unproven = {
      kind: "unproven",
      command: "/bin/gh",
      ghDetail: "`gh auth token` did not complete (ETIMEDOUT)",
    } as const;
    const ghDeps = {
      directAuth: () => Promise.resolve(unproven),
      ghActiveLogin: () => Promise.resolve(null),
    };
    const facts = await gatherFacts("auth", {}, ghDeps);
    expect(facts.auth).toEqual({
      profile: null,
      storedToken: false,
      ghAuthenticated: false,
      ghDetail: "`gh auth token` did not complete (ETIMEDOUT)",
      ghAuthUnproven: true,
      provider: "gh-cli",
      profiles: { [P]: { provider: "gh-cli", mode: "direct" } },
      pinnedIntegrationId: null,
      harnessIntegrationIds: {},
    });
    const authCheck = evaluateAll("auth", facts).find((r) => r.id === "setup.auth");
    expect(authCheck?.status).toBe("warn");
    expect(authCheck?.detail).toBe(
      [
        "provider 'gh-cli' is selected but its credential could not be checked",
        "could not check gh authentication " +
          "(`gh auth token` did not complete (ETIMEDOUT); AUTO - follows gh's active account)",
        "named profiles: p (gh-cli, direct)",
      ].join("\n"),
    );

    const narrowed = await gatherFacts("auth", { profile: P }, ghDeps);
    expect(narrowed.auth).toEqual({
      profile: P,
      slot: { provider: "gh-cli", mode: "direct" },
      harnessIntegrationIds: {},
      storedToken: false,
      ghAuthenticated: false,
      ghDetail: "`gh auth token` did not complete (ETIMEDOUT)",
      ghAuthUnproven: true,
    });
    const profileCheck = evaluateAll("auth", narrowed).find((r) => r.id === "setup.auth");
    expect(profileCheck?.status).toBe("warn");
    expect(profileCheck?.detail).toBe(
      [
        "provider 'gh-cli' is recorded for profile 'p' but its credential could not be checked",
        "could not check gh authentication " +
          "(`gh auth token` did not complete (ETIMEDOUT); AUTO - follows gh's active account)",
      ].join("\n"),
    );
  } finally {
    restoreEnv();
    removeDir(home);
  }
});

test("a shell-target discovery failure marks the census UNPROVEN, never 'not wired'", async () => {
  const home = isolateProxyHome("copilot-health-shelltargets-");
  try {
    const facts = await gatherFacts(
      "setup",
      {},
      offlineProbeDeps({
        shellTargets: () => {
          throw new Error("powershell exploded");
        },
        commandLook: () => ({ kind: "absent" }),
        ...agentDeps({ codex: join(home, "no-codex"), claude: join(home, "no-claude") }),
      }),
    );
    expect(facts.shell).toEqual({
      files: [],
      integrationWired: false,
      launchersWired: false,
      targetsUnproven: true,
    });
    const shellCheck = evaluateAll("setup", facts).find((r) => r.id === "setup.shell");
    expect(shellCheck?.status).toBe("warn");
    expect(shellCheck?.detail).toBe(
      "could not check the shell rc/profile files (target discovery failed to run)",
    );
    expect(shellCheck?.fix).toBe("agent shell");
  } finally {
    restoreEnv();
    removeDir(home);
  }
});

// --- named profile name type guard (ids stay per-target unique) --------------------

test("profile.consistency and setup.auth reuse ids across the runs `agent health` folds, disambiguated by profile", () => {
  // One run per target (the default's, then each named profile's), concatenated as the
  // every-profile command does: the same id recurs once per target, never per run.
  const results = [
    ...evaluateAll("full", {
      profile: null,
      auth: {
        profile: null,
        storedToken: true,
        ghAuthenticated: false,
        provider: "gh-token",
        profiles: {},
        pinnedIntegrationId: null,
        harnessIntegrationIds: {},
      },
    }),
    ...evaluateAll("full", {
      profile: P,
      runtimes: [namedTarget("p")],
      auth: {
        profile: P,
        slot: { provider: "gh-token", mode: "direct" },
        harnessIntegrationIds: {},
        storedToken: true,
        ghAuthenticated: false,
      },
    }),
    ...evaluateAll("full", { profile: "q-two" as ProfileName, runtimes: [namedTarget("q-two")] }),
  ];
  const consistency = results.filter((r) => r.id === "profile.consistency");
  expect(consistency.map((r) => r.profile)).toEqual([P, "q-two" as ProfileName]);
  const auth = results.filter((r) => r.id === "setup.auth");
  expect(auth.map((r) => `${r.profile}:${r.status}`)).toEqual(["null:ok", "p:ok"]);
});

/** The named proxy target's runtime gather with the tracked-pid scan answering `cls`. */
function gatherWithScan(cls: "yes" | "no" | "unknown"): Promise<HealthFacts> {
  return gatherFacts(
    "runtime",
    { profile: P },
    offlineProbeDeps({
      reach: async () => true,
      proxyIdentity: async () => true,
      classifyTrackedPid: async () => cls,
    }),
  );
}

interface UnprovenPidRow {
  name: string;
  overrides: NamedOverrides;
  status: CheckStatus;
  detail: string[];
  exactDetail?: string;
  scanUnproven: true | undefined;
}

const UNPROVEN_PID_ROWS: UnprovenPidRow[] = [
  {
    name: "unproven scan, nothing excuses",
    overrides: { pidTracked: false, pidScanUnproven: true },
    status: "warn",
    detail: [],
    exactDetail: "tracked pid 4321 could not be verified (the process scan failed)",
    scanUnproven: true,
  },
  {
    // Control: the same facts WITHOUT the unproven mark keep the confident fail.
    name: "completed scan",
    overrides: { pidTracked: false },
    status: "fail",
    detail: [],
    exactDetail: "tracked pid 4321 is stale or foreign",
    scanUnproven: undefined,
  },
  {
    // A tracked pid would also read ok here, so the unknown decides nothing; the detail and value
    // still carry the failed look.
    name: "unproven scan, both agents direct",
    overrides: { pidTracked: false, pidScanUnproven: true, proxyExpected: false },
    status: "ok",
    detail: ["could not be verified"],
    scanUnproven: true,
  },
  {
    name: "unproven scan, down with auto-start on",
    overrides: {
      pidTracked: false,
      pidScanUnproven: true,
      reachable: false,
      identityConfirmed: null,
      watchdog: { ...namedTarget("p").watchdog, autoStart: true },
    },
    status: "ok",
    detail: ["could not be verified", "starts on demand"],
    scanUnproven: true,
  },
];

// A FAILED identity scan (classifyDaemonPid "unknown") used to flatten into pidTracked:false, rendering
// a confident "orphaned" warn and "stale or foreign" fail for a daemon health never looked at. The
// probe now carries pidScanUnproven and the renderers say "could not be verified".

describe("unproven tracked-pid scans", () => {
  test("interrogation carries a FAILED scan as pidScanUnproven, never a confident untracked", async () => {
    const home = isolateProxyHome("copilot-health-unproven-");
    try {
      new CopilotEnvState().commitProfile(P, {
        credential: { kind: "stored", provider: "gh-token", token: "tok-p" },
        mode: "proxy",
      });
      mkdirSync(profileHome(P), { recursive: true });
      writeRunState({ pid: 4321, port: 4555 }, P);

      // pidTracked stays the fail-closed false, but the probe SAYS the reading is unproven. Restoring
      // the boolean flatten (unknown -> plain false) turns exactly these assertions red.
      const unknown = probeOf((await gatherWithScan("unknown")).runtimes?.[0]);
      expect(unknown.pidTracked).toBe(false);
      expect(unknown.pidScanUnproven).toBe(true);
      expect(unknown.portState.kind).toBe("orphan");

      // Controls: completed scans keep their confident verdicts, with NO unproven mark.
      const yes = probeOf((await gatherWithScan("yes")).runtimes?.[0]);
      expect(yes.pidTracked).toBe(true);
      expect(yes.pidScanUnproven).toBeUndefined();
      expect(yes.portState).toEqual({ kind: "tracked" });
      const no = probeOf((await gatherWithScan("no")).runtimes?.[0]);
      expect(no.pidTracked).toBe(false);
      expect(no.pidScanUnproven).toBeUndefined();
      expect(no.portState.kind).toBe("orphan");
    } finally {
      restoreEnv();
      removeDir(home);
    }
  });

  test("runtime.pid under an unproven scan: could-not-verify replaces the confident fail, the excused arms stay ok", () => {
    for (const row of UNPROVEN_PID_ROWS) {
      const pid = runPid(namedTarget("p", row.overrides));
      expect(pid.status, row.name).toBe(row.status);
      if (row.exactDetail !== undefined) expect(pid.detail, row.name).toBe(row.exactDetail);
      for (const needle of row.detail) expect(pid.detail, row.name).toContain(needle);
      if (row.status !== "fail") expect(pid.detail, row.name).not.toContain("stale or foreign");
      expect(pid.value?.scanUnproven, row.name).toBe(row.scanUnproven);
    }
  });

  test("runtime.orphan on an unproven scan says the daemon may be tracked, not that it is an orphan", () => {
    const unproven = runOrphan(namedTarget("p", { pidTracked: false, pidScanUnproven: true }));
    expect(unproven.status).toBe("warn");
    expect(unproven.detail).toContain(
      "tracked pid 4321 could not be verified (the process scan failed)",
    );
    expect(unproven.detail).toContain("may be the tracked daemon");
    expect(unproven.detail).not.toContain("is not the tracked daemon");
    expect(unproven.value?.orphan).toBe(null);

    // Control: a completed scan keeps the confident orphan warning.
    const confident = runOrphan(namedTarget("p", { pidTracked: false }));
    expect(confident.status).toBe("warn");
    expect(confident.detail).toContain("is not the tracked daemon");
    expect(confident.value?.orphan).toBe(true);
  });
});
