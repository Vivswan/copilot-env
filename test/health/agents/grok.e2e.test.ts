// Grok's rows: the decision to start grok at all (the registry's health seam), the home the
// gatherer reads for each profile, the wiring row's verdicts over hand-built facts, and the two
// live failures named in their own words. The incident behind the first, agy's: a live prompt
// with no wiring answered through the CLI's own provider and passed for Copilot.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { renderGrokEnv } from "../../../src/harness/grok/env.ts";
import { grokHarness } from "../../../src/harness/grok/harness.ts";
import { defaultGrokHome, grokEnvPath, grokProfileHome } from "../../../src/harness/grok/paths.ts";
import { checkGrok, type GrokFacts, nameGrokLiveFailure } from "../../../src/health/agents/grok.ts";
import type { LiveProbeFacts } from "../../../src/health/facts.ts";
import { gatherFacts } from "../../../src/health/probe.ts";
import { agentProbeDepsFor } from "../../../src/health/probe_deps.ts";
import { CopilotEnvState } from "../../../src/store/env_state.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import { writeGrokWiring } from "../../helpers/agent_files.ts";
import { envSnapshot, isolateAgentHomes } from "../../helpers/env.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";
import { agentDeps } from "../probe_fixture.ts";

/** The named profile the own-home cases use. */
const WORK = parseProfileName("work");

/** A Direct route on a synthetic Copilot host; the slots hold no pair, so any host is the route. */
const DIRECT = { mode: "direct", baseUrl: "https://copilot.example", integrationId: null } as const;

test("the live start is a launch only through a wired profile: no wiring, an empty picker, and a missing rendering are refused by name and nothing is spawned", () => {
  const restoreEnv = envSnapshot();
  const homes = isolateAgentHomes("copilot-grok-live-");
  try {
    const seam = grokHarness().health;
    expect(seam.home()).toBe(defaultGrokHome());

    const unwired = seam.liveStart(defaultGrokHome(), null);
    expect(unwired.kind).toBe("refused");
    if (unwired.kind === "refused") {
      expect(unwired.detail).toContain("grok is not wired for this profile");
      expect(unwired.detail).toContain("has no Grok wiring yet");
    }

    // The home's tables and the rendering wire: the start pins both into the child and the
    // managed default by `-m`.
    writeGrokWiring(defaultGrokHome(), null, DIRECT, ["claude-haiku-5.5"], "gho_x");
    const wired = seam.liveStart(defaultGrokHome(), null);
    expect(wired.kind).toBe("launch");
    if (wired.kind === "launch") {
      expect(wired.launch.env.GROK_HOME).toBe(defaultGrokHome());
      expect(wired.launch.env.COPILOT_ENV_GROK_API_KEY).toBe("gho_x");
      expect(wired.launch.args).toContain("claude-haiku-5.5");
    }

    // A named profile with no home of its own is refused too; one whose picker is empty by the
    // same rule the `gk` start applies.
    expect(seam.liveStart(defaultGrokHome(), WORK).kind).toBe("refused");
    writeGrokWiring(grokProfileHome(WORK), WORK, DIRECT, [], "gho_w");
    const emptyPicker = seam.liveStart(defaultGrokHome(), WORK);
    expect(emptyPicker.kind).toBe("refused");
    if (emptyPicker.kind === "refused") {
      expect(emptyPicker.detail).toContain("picker is empty");
      expect(emptyPicker.detail).toContain("agent profile work sync --grok");
    }
    // A wired config whose rendering is gone would send no credential.
    writeGrokWiring(grokProfileHome(WORK), WORK, DIRECT, ["claude-haiku-5.5"], "gho_w");
    rmSync(grokEnvPath(WORK));
    const missing = seam.liveStart(defaultGrokHome(), WORK);
    expect(missing.kind).toBe("refused");
    if (missing.kind === "refused") expect(missing.detail).toContain("rendering is missing");

    // The seam's spawn skips an absent grok as not installed before any wiring is read.
    const deps = agentProbeDepsFor(() => ({ kind: "absent" })).grok;
    return deps.live(null).then((facts) => {
      expect(facts).toEqual({ kind: "skipped", reason: "not-installed" });
    });
  } finally {
    restoreEnv();
    removeDir(homes.dir);
  }
});

// What would drift silently: a named profile's row reading the DEFAULT's config.toml (green on a
// profile with no tables of its own), or the default's row reading a named home.
test("the gatherer reads each profile's own home: the seam's for the default, the profile's under copilot-env's root for a named one", async () => {
  const restoreEnv = envSnapshot();
  const homes = isolateAgentHomes("copilot-grok-gather-");
  try {
    const defaultHome = join(homes.dir, "default-grok-home");
    writeGrokWiring(defaultHome, null, DIRECT, ["claude-haiku-5.5"], "gho_d");
    new CopilotEnvState().commitProfile(WORK, {
      credential: { kind: "stored", provider: "gh-token", token: "ghp_w" },
      mode: "direct",
    });
    const deps = agentDeps({ grok: defaultHome });
    const byDefault = await gatherFacts("grok", {}, deps);
    expect(byDefault.grok).toMatchObject({
      home: defaultHome,
      providerMode: "direct",
      models: ["claude-haiku-5.5"],
    });
    // The named profile has no home of its own yet: none, whatever the default holds.
    const unwired = await gatherFacts("grok", { profile: WORK }, deps);
    expect(unwired.grok).toMatchObject({
      home: grokProfileHome(WORK),
      providerMode: "none",
      models: [],
    });
    expect(checkGrok(unwired.grok as GrokFacts, WORK).status).toBe("warn");
    writeGrokWiring(grokProfileHome(WORK), WORK, DIRECT, ["gpt-4o-mini"], "gho_w");
    const named = await gatherFacts("grok", { profile: WORK }, deps);
    expect(named.grok).toMatchObject({
      home: grokProfileHome(WORK),
      providerMode: "direct",
      models: ["gpt-4o-mini"],
      expectedMode: "direct",
    });
  } finally {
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
  baseUrl: "https://copilot.example",
  baseUrlMatches: true,
  integrationId: null,
  models: ["claude-haiku-5.5"],
  defaultModel: "claude-haiku-5.5",
  selected: "claude-haiku-5.5",
  sessionSummary: "claude-haiku-5.5",
  sessionSummaryTable: true,
  env: renderGrokEnv("gho_x"),
  home: "/home/user/.grok",
  configPath: "/home/user/.grok/config.toml",
  envPath: "/home/user/.local/share/copilot-env/grok/work.env.json",
  directAuth: { kind: "absent", command: null },
  directUsesToken: true,
  identity: { kind: "unjudged" },
  bakedCredential: "fresh",
} satisfies GrokFacts;

/** WIRED's tables with no selection: the "none" arm, a rendering present. */
const UNWIRED = {
  ...WIRED,
  providerMode: "none",
  wired: false,
  baseUrl: null,
  baseUrlMatches: false,
  integrationId: null,
  defaultModel: null,
  selected: null,
} satisfies GrokFacts;

// What would drift silently: a wiring that cannot serve a prompt reading green (no table, no
// selection, no credential, a table posting elsewhere).
test("the wiring row: green when wired and fresh (proxy names its daemon); red on an empty picker; warn with the sync on no selection, a table posting elsewhere, or a rendering gone; nothing of ours is fine for the default, a warn named", () => {
  expect(checkGrok(WIRED, WORK).status).toBe("ok");
  expect(checkGrok(WIRED, WORK).detail).toContain("[models] default claude-haiku-5.5 -> ");

  const proxy = checkGrok(
    { ...WIRED, providerMode: "proxy", baseUrl: "http://127.0.0.1:4141/v1", integrationId: null },
    null,
  );
  expect(proxy.status).toBe("ok");
  expect(proxy.detail).toContain("the daemon must be running");

  // A table posting to another host than this profile's route.
  const elsewhere = checkGrok({ ...WIRED, baseUrlMatches: false }, WORK);
  expect(elsewhere.status).toBe("warn");
  expect(elsewhere.detail).toContain("not this profile's Copilot route");

  // A rendering beside no table: the empty picker, red with the fetch that fills it.
  const empty = checkGrok({ ...UNWIRED, models: [], directUsesToken: false }, WORK);
  expect(empty.status).toBe("fail");
  expect(empty.fix).toBe("agent profile work sync --grok");
  expect(empty.detail).toContain("grok-4.6");

  // Tables with no selection: an unfinished wiring, the sync repairs it.
  const unselected = checkGrok({ ...UNWIRED, directUsesToken: false }, null);
  expect(unselected.status).toBe("warn");
  expect(unselected.fix).toBe("agent profile sync --grok");
  expect(unselected.detail).toContain("[models] default is unset");

  // A wired config whose rendering is gone sends no credential.
  const unrendered = checkGrok({ ...WIRED, credential: "none", env: null }, WORK);
  expect(unrendered.status).toBe("warn");
  expect(unrendered.fix).toBe("agent profile work add");
  expect(unrendered.detail).toContain("grok would send no credential");

  // Nothing of ours: fine for the default, an interrupted add for a named profile.
  const bare = {
    ...UNWIRED,
    credential: "none",
    models: [],
    env: null,
    directUsesToken: false,
  } satisfies GrokFacts;
  expect(checkGrok(bare, null).status).toBe("ok");
  expect(checkGrok(bare, WORK)).toMatchObject({ status: "warn", fix: "agent profile work add" });
});

// What would drift silently: a selection the user pointed elsewhere, or a table grok would not
// route through our credential, reading as ours; a drifted wiring reading green.
test("the wiring row: a selection that is not ours, or a table carrying api_key, warns with the shared repair; mode drift warns with the re-add", () => {
  const other = {
    ...UNWIRED,
    providerMode: "other",
    credential: null,
    env: null,
    directUsesToken: false,
  } as const;
  const custom = checkGrok(
    { ...other, otherReason: "custom", defaultModel: "grok-4.6", selected: "grok-4.6" },
    null,
  );
  expect(custom.status).toBe("warn");
  expect(custom.detail).toContain(
    '[models] default = "grok-4.6" names a model copilot-env does not manage',
  );
  expect(custom.fix).toContain("agent profile sync --grok");

  const table = checkGrok(
    {
      ...other,
      otherReason: "table",
      defaultModel: "claude-haiku-5.5",
      selected: "claude-haiku-5.5",
      issue: "carries api_key, which grok takes ahead of the rendered credential",
    },
    WORK,
  );
  expect(table.status).toBe("warn");
  expect(table.detail).toContain("[model.claude-haiku-5.5] carries api_key");
  expect(table.fix).toContain("agent profile work add");

  const drifted = checkGrok({ ...WIRED, expectedMode: "proxy" }, WORK);
  expect(drifted).toMatchObject({ status: "warn", fix: "agent profile work add" });
  expect(drifted.detail).toContain("out of step with the store slot");
  // The default's slot records a mode too: a proxy table under a Direct record warns with the sync.
  const defaultDrift = checkGrok(
    {
      ...WIRED,
      providerMode: "proxy",
      baseUrl: "http://127.0.0.1:4141/v1",
      integrationId: null,
      expectedMode: "direct",
    },
    null,
  );
  expect(defaultDrift).toMatchObject({ status: "warn", fix: "agent profile sync --grok" });
});

// What would drift silently: a title call falling to grok-4.6 reading green, a user's own title
// table warned forever, or a credential in a base_url's query printed in the row or its JSON.
test("the wiring row: the session-title role warns with the sync only when unset or naming no table; a base_url's query values print redacted in the text and the JSON alike", () => {
  // The session-title role unset, or naming no table in the file, turns a sound wiring warn with
  // the sync (with no session_summary, grok 1.0.106 sent the title call as grok-4.6); one naming
  // the user's own table is their choice and stays green.
  const untitled = checkGrok({ ...WIRED, sessionSummary: null, sessionSummaryTable: false }, WORK);
  expect(untitled).toMatchObject({ status: "warn", fix: "agent profile work sync --grok" });
  expect(untitled.detail).toContain("[models] session_summary is unset");
  const dangling = checkGrok(
    { ...WIRED, sessionSummary: "gone", sessionSummaryTable: false },
    null,
  );
  expect(dangling).toMatchObject({ status: "warn", fix: "agent profile sync --grok" });
  expect(dangling.detail).toContain('session_summary = "gone" names no table');
  expect(
    checkGrok({ ...WIRED, sessionSummary: "grok-4.6", sessionSummaryTable: true }, WORK).status,
  ).toBe("ok");

  // A base_url carrying a credential in its query prints with the values redacted, text and JSON
  // alike, in the two states the inspector returns with a query: a proxy table on the loopback
  // (the text branch), and a table posting elsewhere (the JSON value).
  const loopback = checkGrok(
    {
      ...WIRED,
      providerMode: "proxy",
      integrationId: null,
      baseUrl: "http://127.0.0.1:4141/v1?api-key=SECRET-VALUE&v=2",
    },
    WORK,
  );
  expect(loopback.detail).toContain("-> http://127.0.0.1:4141/v1");
  expect(JSON.stringify(loopback)).not.toContain("SECRET-VALUE");
  expect(JSON.stringify(loopback)).not.toContain("api-key");
  const elsewhere = checkGrok(
    {
      ...UNWIRED,
      providerMode: "other",
      otherReason: "table",
      credential: null,
      env: null,
      directUsesToken: false,
      baseUrl: "https://gateway.example/v1?api-key=SECRET-VALUE",
      issue: "base_url is neither a Copilot host nor the daemon",
    },
    WORK,
  );
  expect(JSON.stringify(elsewhere)).toContain('"baseUrl":"https://gateway.example/v1"');
  expect(JSON.stringify(elsewhere)).not.toContain("SECRET-VALUE");
});

// grok 1.0.106's two failure texts the probe saw (2026-12-09); every other outcome stands.
test("nameGrokLiveFailure names an unknown model id as a model outside our tables and a 401 as the host refusing the rendered credential, and leaves every other outcome alone", () => {
  const unknown: LiveProbeFacts = {
    kind: "failed",
    cli: "/bin/grok",
    detail: `Couldn't set model 'grok-4.6': Invalid params: "unknown model id". Run 'grok models' to see available models.`,
  };
  const named = nameGrokLiveFailure(unknown);
  if (named.kind !== "failed") throw new Error("unreachable");
  expect(named.detail).toContain("grok was asked for grok-4.6, which is no table of ours");
  expect(named.detail.endsWith(unknown.detail)).toBe(true);
  const refused: LiveProbeFacts = {
    kind: "failed",
    cli: "/bin/grok",
    detail: "Unauthorized (401) from https://copilot.example/chat/completions: bad token",
  };
  const credential = nameGrokLiveFailure(refused);
  if (credential.kind !== "failed") throw new Error("unreachable");
  expect(credential.detail).toContain(
    "https://copilot.example/chat/completions refused the credential the rendering carries",
  );
  const other: LiveProbeFacts = { kind: "failed", cli: "/bin/grok", detail: "exit 1" };
  expect(nameGrokLiveFailure(other)).toEqual(other);
  const ok: LiveProbeFacts = { kind: "ok", cli: "/bin/grok" };
  expect(nameGrokLiveFailure(ok)).toEqual(ok);
});
