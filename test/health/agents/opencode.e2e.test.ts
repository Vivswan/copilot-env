// OpenCode's rows: the decision to start opencode at all (the registry's health seam), the home
// the gatherer reads for each profile, the wiring row's verdicts over hand-built facts, and the
// two live failures named in their own words. The incident behind the first, agy's: a live prompt
// with no wiring answered through the CLI's own provider and passed for Copilot.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  COPILOT_CLI_INTEGRATION_ID,
  INTEGRATION_ID_HEADER,
  setIntegrationProbeFetch,
} from "../../../src/copilot/integration_identity.ts";
import { opencodeHarness } from "../../../src/harness/opencode/harness.ts";
import {
  opencodeConfigDir,
  opencodeKeyPath,
  opencodeOverlayPath,
  opencodeProfileHome,
} from "../../../src/harness/opencode/paths.ts";
import {
  checkOpencode,
  nameOpencodeLiveFailure,
  type OpencodeFacts,
  opencodeHealth,
} from "../../../src/health/agents/opencode.ts";
import { checkCli } from "../../../src/health/checks.ts";
import type { HealthFacts, LiveProbeFacts } from "../../../src/health/facts.ts";
import { gatherFacts } from "../../../src/health/probe.ts";
import {
  agentProbeDepsFor,
  defaultProbeDeps,
  formatLiveFailure,
} from "../../../src/health/probe_deps.ts";
import type { CheckResult } from "../../../src/health/types.ts";
import { CopilotEnvState } from "../../../src/store/env_state.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import { stageOpencodeBinary, writeOpencodeWiring } from "../../helpers/agent_files.ts";
import { envSnapshot, isolateAgentHomes } from "../../helpers/env.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";
import { agentDeps } from "../probe_fixture.ts";

/** The named profile the own-home cases use. */
const WORK = parseProfileName("work");

/** A Direct route on a synthetic Copilot host; the slots hold no pair, so any host is the route. */
const DIRECT = { mode: "direct", baseUrl: "https://copilot.example", integrationId: null } as const;

test("the live start is a launch only through a wired profile: no wiring, an empty picker, and a missing key file are refused by name and nothing is spawned", () => {
  const restoreEnv = envSnapshot();
  const homes = isolateAgentHomes("copilot-opencode-live-");
  try {
    const seam = opencodeHarness().health;

    const unwired = seam.liveStart(opencodeConfigDir(null), null);
    expect(unwired.kind).toBe("refused");
    if (unwired.kind === "refused") {
      expect(unwired.detail).toContain("opencode is not wired for this profile");
      expect(unwired.detail).toContain("has no OpenCode wiring yet");
    }

    // The home's entry and the key file wire: the start pins the managed selection by `-m`
    // through a private server and leaves the project config out.
    writeOpencodeWiring(opencodeConfigDir(null), null, DIRECT, ["claude-haiku-5.5"], "gho_x");
    const wired = seam.liveStart(opencodeConfigDir(null), null);
    expect(wired.kind).toBe("launch");
    if (wired.kind === "launch") {
      expect(wired.launch.args).toContain("--standalone");
      expect(wired.launch.args).toContain("copilot-env/claude-haiku-5.5");
    }

    // A named profile with no home of its own is refused too; one whose picker is empty by the
    // same rule the `oc` start applies.
    expect(seam.liveStart(opencodeConfigDir(null), WORK).kind).toBe("refused");
    writeOpencodeWiring(opencodeProfileHome(WORK), WORK, DIRECT, [], "gho_w");
    const emptyPicker = seam.liveStart(opencodeConfigDir(null), WORK);
    expect(emptyPicker.kind).toBe("refused");
    if (emptyPicker.kind === "refused") {
      expect(emptyPicker.detail).toContain("picker is empty");
      expect(emptyPicker.detail).toContain("agent profile work sync --opencode");
    }
    // A wired config whose key file is gone would send no credential.
    writeOpencodeWiring(opencodeProfileHome(WORK), WORK, DIRECT, ["claude-haiku-5.5"], "gho_w");
    rmSync(opencodeKeyPath(WORK));
    const missing = seam.liveStart(opencodeConfigDir(null), WORK);
    expect(missing.kind).toBe("refused");
    if (missing.kind === "refused") expect(missing.detail).toContain("key file is missing");

    // The seam's spawn skips an absent opencode as not installed before any wiring is read.
    const deps = agentProbeDepsFor(() => ({ kind: "absent" })).opencode;
    return deps.live(null).then((facts) => {
      expect(facts).toEqual({ kind: "skipped", reason: "not-installed" });
    });
  } finally {
    restoreEnv();
    removeDir(homes.dir);
  }
});

// The OpenCode installer puts ~/.opencode/bin on PATH through the rc file $SHELL names, so a zsh
// under a bash $SHELL can have the binary and no PATH entry: the census row and the live seam take
// the launch's look (resolveAgentCli: PATH, then the install dir); with nothing at either the
// verdicts stand.
test("the census row and the live seam find an opencode at its install dir when PATH lacks it; with nothing there both read not installed", async () => {
  const restoreEnv = envSnapshot(["PATH"]);
  const homes = isolateAgentHomes("copilot-opencode-off-path-");
  try {
    const emptyBin = join(homes.dir, "empty-bin");
    mkdirSync(emptyBin);
    process.env.PATH = emptyBin;
    const deps = defaultProbeDeps();
    const opencodeRow = async (): Promise<CheckResult> => {
      const facts = await gatherFacts("setup", {}, { shellTargets: (): string[] => [] });
      const row = facts.clis?.find((c) => c.command === "opencode");
      if (row === undefined) throw new Error("no opencode row in the census");
      return checkCli(row);
    };
    expect(await opencodeRow()).toMatchObject({
      status: "warn",
      detail: "not installed (optional)",
    });
    expect(await deps.agents.opencode.live(null)).toEqual({
      kind: "skipped",
      reason: "not-installed",
    });

    const installed = stageOpencodeBinary(join(homes.dir, ".opencode", "bin"));
    expect(await opencodeRow()).toMatchObject({ status: "ok", detail: installed });
    // Found before any wiring is read: the unwired home's refusal is the verdict.
    const live = await deps.agents.opencode.live(null);
    expect(live.kind).toBe("failed");
    if (live.kind === "failed") {
      expect(live.detail).toContain("opencode is not wired for this profile");
    }
  } finally {
    restoreEnv();
    removeDir(homes.dir);
  }
});

// What would drift silently: a named profile's row reading the DEFAULT's opencode.json (green on a
// profile with no entry of its own), or the default's row reading a named home.
/** The user's jsonc gets its own ok row (id, path, the one-line notice) and the wiring row says nothing of it. */
function expectOverlayRow(facts: HealthFacts, overlayPath: string): void {
  const overlay = opencodeHealth.checks(facts, WORK).find((r) => r.id === "setup.opencode-overlay");
  expect(overlay).toMatchObject({ status: "ok", value: { overlayFile: overlayPath } });
  expect(overlay?.detail).toContain("copilot-env does not read it");
  expect(checkOpencode(facts.opencode as OpencodeFacts, WORK).detail).not.toContain("jsonc");
}

test("the gatherer reads each profile's own home: the seam's for the default, the profile's under copilot-env's root for a named one; the identity is judged under OpenCode's own User-Agent; a user's opencode.jsonc beside the config is named", async () => {
  const restoreEnv = envSnapshot();
  const homes = isolateAgentHomes("copilot-opencode-gather-");
  try {
    const defaultHome = join(homes.dir, "default-opencode-home");
    writeOpencodeWiring(defaultHome, null, DIRECT, ["claude-haiku-5.5"], "gho_d");
    new CopilotEnvState().commitProfile(WORK, {
      credential: { kind: "stored", provider: "gh-token", token: "ghp_w" },
      mode: "direct",
    });
    const deps = agentDeps({ opencode: defaultHome });
    const byDefault = await gatherFacts("opencode", {}, deps);
    expect(byDefault.opencode).toMatchObject({
      home: defaultHome,
      providerMode: "direct",
      models: ["claude-haiku-5.5"],
      overlayPath: null,
    });
    // The named profile has no home of its own yet: none, whatever the default holds.
    const unwired = await gatherFacts("opencode", { profile: WORK }, deps);
    expect(unwired.opencode).toMatchObject({
      home: opencodeProfileHome(WORK),
      providerMode: "none",
      models: [],
    });
    expect(checkOpencode(unwired.opencode as OpencodeFacts, WORK).status).toBe("warn");
    writeOpencodeWiring(opencodeProfileHome(WORK), WORK, DIRECT, ["gpt-4o-mini"], "gho_w");
    const named = await gatherFacts("opencode", { profile: WORK }, deps);
    expect(named.opencode).toMatchObject({
      home: opencodeProfileHome(WORK),
      providerMode: "direct",
      models: ["gpt-4o-mini"],
      expectedMode: "direct",
      identity: { kind: "unjudged" },
      refusal: null,
    });

    // A jsonc of the user's beside the config: named in the facts, not read.
    writeFileSync(opencodeOverlayPath(opencodeProfileHome(WORK)), '{ "theme": "mine" }\n');
    const beside = await gatherFacts("opencode", { profile: WORK }, deps);
    expect(beside.opencode?.overlayPath).toBe(opencodeOverlayPath(opencodeProfileHome(WORK)));
    expectOverlayRow(beside, opencodeOverlayPath(opencodeProfileHome(WORK)));

    // The slot's pair stored (the codex identity) beside an entry baking no id: the expectation is
    // what a re-render resolves under OpenCode's own User-Agent (the first header-formed id the
    // credential accepts there), never the slot's identity; with none accepted, the reason.
    const agents: string[] = [];
    setIntegrationProbeFetch((_url, init) => {
      const headers = new Headers(init?.headers);
      agents.push(headers.get("user-agent") ?? "");
      const accepted = headers.get(INTEGRATION_ID_HEADER) === COPILOT_CLI_INTEGRATION_ID;
      return Promise.resolve(
        accepted ? Response.json({ data: [] }) : new Response("refused", { status: 400 }),
      );
    });
    new CopilotEnvState().setProfileDirectPair(WORK, {
      integrationId: null,
      host: "https://copilot.example",
    });
    const judged = await gatherFacts("opencode", { profile: WORK }, deps);
    expect(judged.opencode).toMatchObject({
      identity: { kind: "judged", baked: null, expected: COPILOT_CLI_INTEGRATION_ID },
      refusal: null,
    });
    expect(agents.length).toBeGreaterThan(0);
    expect(agents.every((agent) => agent.startsWith("opencode/latest/"))).toBe(true);
    setIntegrationProbeFetch(() => Promise.resolve(new Response("refused", { status: 400 })));
    const refused = await gatherFacts("opencode", { profile: WORK }, deps);
    expect(refused.opencode).toMatchObject({
      identity: { kind: "unjudged" },
      refusal: {
        kind: "identity",
        reason:
          "no Copilot identity accepts opencode's User-Agent on this credential; the proxy route carries opencode through the daemon's identity",
      },
    });
    // Copilot unreachable: the baked id stands unverified, nothing prescribed.
    setIntegrationProbeFetch(() => Promise.resolve(new Response("", { status: 503 })));
    const unreachable = await gatherFacts("opencode", { profile: WORK }, deps);
    expect(unreachable.opencode).toMatchObject({
      identity: { kind: "unverified", baked: null },
      refusal: null,
    });
  } finally {
    setIntegrationProbeFetch(null);
    restoreEnv();
    removeDir(homes.dir);
  }
});

/** The wired Direct facts the rows below vary. */
const WIRED = {
  providerMode: "direct",
  wired: true,
  otherReason: null,
  issue: null,
  credential: "static",
  baseUrl: "https://copilot.example/v1",
  baseUrlMatches: true,
  integrationId: null,
  models: ["claude-haiku-5.5"],
  defaultModel: "copilot-env/claude-haiku-5.5",
  selected: "claude-haiku-5.5",
  token: "gho_x",
  home: "/home/user/.config/opencode",
  configPath: "/home/user/.config/opencode/opencode.json",
  keyPath: "/home/user/.local/share/copilot-env/opencode/work.key",
  dbPath: "/home/user/.local/share/opencode/opencode.db",
  overlayPath: null,
  directAuth: { kind: "absent", command: null },
  directUsesToken: true,
  identity: { kind: "unjudged" },
  refusal: null,
  bakedCredential: "fresh",
} satisfies OpencodeFacts;

/** WIRED's entry with no selection: the "none" arm, a key file present. */
const UNWIRED = {
  ...WIRED,
  providerMode: "none",
  wired: false,
  baseUrl: null,
  baseUrlMatches: false,
  integrationId: null,
  defaultModel: null,
  selected: null,
} satisfies OpencodeFacts;

// What would drift silently: a wiring that cannot serve a prompt reading green (no entry, no
// selection, no credential, a model posting elsewhere).
test("the wiring row: green wired and fresh (proxy names its daemon); red on an empty picker; warn with the sync on no selection, a model posting elsewhere, or a key file gone; nothing of ours is fine for the default; a user's `model` is said", () => {
  expect(checkOpencode(WIRED, WORK).status).toBe("ok");
  expect(checkOpencode(WIRED, WORK).detail).toContain(
    "model copilot-env/claude-haiku-5.5 -> https://copilot.example/v1",
  );
  const theirs = checkOpencode(
    { ...WIRED, defaultModel: '{"providerID":"anthropic","model":"claude-x"}' },
    WORK,
  );
  expect(theirs.status).toBe("ok");
  expect(theirs.detail).toContain("is yours; OpenCode decides");

  const proxy = checkOpencode(
    { ...WIRED, providerMode: "proxy", baseUrl: "http://127.0.0.1:4141/v1", integrationId: null },
    null,
  );
  expect(proxy.status).toBe("ok");
  expect(proxy.detail).toContain("the daemon must be running");

  // A model posting to another host than this profile's route.
  const elsewhere = checkOpencode({ ...WIRED, baseUrlMatches: false }, WORK);
  expect(elsewhere.status).toBe("warn");
  expect(elsewhere.detail).toContain("not this profile's Copilot route");

  // A key file beside no entry: the empty picker, red with the fetch that fills it.
  const empty = checkOpencode({ ...UNWIRED, models: [], directUsesToken: false }, WORK);
  expect(empty.status).toBe("fail");
  expect(empty.fix).toBe("agent profile work sync --opencode");
  expect(empty.detail).toContain("Model unavailable");

  // An entry with no selection: an unfinished wiring, the sync repairs it.
  const unselected = checkOpencode({ ...UNWIRED, directUsesToken: false }, null);
  expect(unselected.status).toBe("warn");
  expect(unselected.fix).toBe("agent profile sync --opencode");
  expect(unselected.detail).toContain("model is unset");

  // A wired config whose key file is gone sends no credential.
  const unkeyed = checkOpencode({ ...WIRED, credential: "none", token: null }, WORK);
  expect(unkeyed.status).toBe("warn");
  expect(unkeyed.fix).toBe("agent profile work add");
  expect(unkeyed.detail).toContain("OpenCode would send no credential");

  // Nothing of ours: fine for the default, an interrupted add for a named profile.
  const bare = {
    ...UNWIRED,
    credential: "none",
    models: [],
    token: null,
    directUsesToken: false,
  } satisfies OpencodeFacts;
  expect(checkOpencode(bare, null).status).toBe("ok");
  expect(checkOpencode(bare, WORK)).toMatchObject({
    status: "warn",
    fix: "agent profile work add",
  });
});

// What would drift silently: health naming the slot's identity for OpenCode, the JSON row's
// `authenticated: false` beside an ok status, or a refused identity read as a picker to fetch again.
test("the wiring row: the identity line names the id the entry sends and, when it differs, the accepted one with the sync, or unverified with nothing prescribed; no identity is red with the proxy; no gh verdict in the JSON", () => {
  const same = checkOpencode(
    {
      ...WIRED,
      identity: {
        kind: "judged",
        baked: COPILOT_CLI_INTEGRATION_ID,
        expected: COPILOT_CLI_INTEGRATION_ID,
      },
    },
    WORK,
  );
  expect(same.status).toBe("ok");
  expect(same.detail).toContain(`identity: ${COPILOT_CLI_INTEGRATION_ID}`);
  const stale = checkOpencode(
    { ...WIRED, identity: { kind: "judged", baked: null, expected: COPILOT_CLI_INTEGRATION_ID } },
    WORK,
  );
  expect(stale).toMatchObject({ status: "warn", fix: "agent profile work sync --opencode" });
  expect(stale.detail).toContain(
    `identity: no integration id, the credential now accepts ${COPILOT_CLI_INTEGRATION_ID} under opencode's User-Agent (stale rendering)`,
  );
  const unverified = checkOpencode(
    { ...WIRED, identity: { kind: "unverified", baked: null } },
    WORK,
  );
  expect(unverified.status).toBe("ok");
  expect(unverified.detail).toContain(
    "identity: no integration id (not verified: Copilot unreachable)",
  );
  const refused = checkOpencode(
    {
      ...UNWIRED,
      models: [],
      directUsesToken: false,
      refusal: {
        kind: "identity",
        reason: "no Copilot identity accepts opencode's User-Agent on this credential",
        fact: "no identity accepted under its User-Agent",
      },
    },
    WORK,
  );
  expect(refused).toMatchObject({ status: "fail", fix: "agent profile work add --proxy" });
  expect(same.value?.directAuth).toBeNull();
});

// OpenCode 2.5.1's events for a model no provider lists and for a refused credential (the probe,
// 2026-12-10): the live row says what each means through our wiring.
test("a live failure is named in OpenCode's terms: a model the managed entry does not list, or a credential the endpoint refused", () => {
  const unavailable: LiveProbeFacts = {
    kind: "failed",
    cli: "/home/user/.opencode/bin/opencode",
    detail: "Error: Model unavailable: copilot-env/gone",
  };
  const named = nameOpencodeLiveFailure(unavailable, null);
  if (named.kind !== "failed") throw new Error("expected failed");
  expect(named.detail).toContain(
    "opencode was asked for copilot-env/gone, which the managed entry does not list",
  );
  // The event as OpenCode prints it, through the health formatter the live row reads (the message
  // with the structured type and status beside it), then the namer.
  const event =
    '{"type":"error","error":{"type":"provider.auth","message":"Incorrect API key provided","status":401}}';
  const refused: LiveProbeFacts = {
    kind: "failed",
    cli: "/home/user/.opencode/bin/opencode",
    detail: formatLiveFailure(1, null, undefined, `${event}\n`, ""),
  };
  expect(refused.detail).toBe("Incorrect API key provided (provider.auth, status 401)");
  const credential = nameOpencodeLiveFailure(refused, WORK);
  if (credential.kind !== "failed") throw new Error("expected failed");
  expect(credential.detail).toContain("Copilot refused the credential the key file carries (401)");
  // The repair is the shared credential-refusal remedy on the profile's own slot: the auth command
  // with its provider choice, then the harness sync; never the default's.
  expect(credential.detail).toContain("run agent profile work auth --provider <");
  expect(credential.detail).toContain(">, then agent profile work sync --opencode");
  expect(nameOpencodeLiveFailure({ kind: "ok", cli: "opencode" }, null)).toEqual({
    kind: "ok",
    cli: "opencode",
  });
});
