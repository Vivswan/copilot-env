// Antigravity's live row: the decision to start agy at all (the registry's health seam), and the
// one failure the Direct `#` form can produce. The incident behind the first: a rendering left behind without the gateway
// key in agy's settings let a live prompt answer through agy's own sign-in and pass for Copilot.
import { DEFAULT_COPILOT_API_BASE } from "../../../src/copilot/integration_identity.ts";
import { GATEWAY_URL_ENV, renderGatewayEnv } from "../../../src/harness/antigravity/env.ts";
import { antigravityHarness } from "../../../src/harness/antigravity/harness.ts";
import { antigravityHome } from "../../../src/harness/antigravity/paths.ts";
import {
  type AntigravityFacts,
  checkAntigravity,
  nameDirectQuirkFailure,
} from "../../../src/health/agents/antigravity.ts";
import type { LiveProbeFacts } from "../../../src/health/facts.ts";
import { agentProbeDepsFor } from "../../../src/health/probe_deps.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import { writeAntigravityEnv, writeAntigravitySettings } from "../../helpers/agent_files.ts";
import { envSnapshot, isolateAgentHomes } from "../../helpers/env.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";

const DIRECT_URL = `${DEFAULT_COPILOT_API_BASE}/chat/completions#`;

const WORK = parseProfileName("work");

test("the live start is a launch only through a wired profile: a rendering alone, or the gateway key alone, is refused by name and nothing is spawned", () => {
  const restoreEnv = envSnapshot();
  const homes = isolateAgentHomes("copilot-agy-live-");
  try {
    const seam = antigravityHarness().health;
    const home = antigravityHome(homes.dir);
    expect(seam.home()).toBe(home);

    writeAntigravityEnv(null, {
      route: { mode: "direct", baseUrl: DEFAULT_COPILOT_API_BASE, integrationId: null },
      token: "gho_x",
      models: ["claude-haiku-5.5"],
    });
    const renderingOnly = seam.liveStart(home, null);
    expect(renderingOnly).toEqual({
      kind: "refused",
      detail:
        "agy is not wired for this profile (none): the prompt would answer through agy's own provider",
    });

    writeAntigravitySettings(home);
    const both = seam.liveStart(home, null);
    expect(both.kind).toBe("launch");
    if (both.kind === "launch") expect(both.launch.env[GATEWAY_URL_ENV]).toBe(DIRECT_URL);

    // The shared key alone: a named profile with no rendering of its own is refused too.
    expect(seam.liveStart(home, WORK).kind).toBe("refused");

    // A wired profile whose picker is empty is refused by the same rule the `ag` start applies:
    // the probe would hand agy a rendering it fails the first prompt on.
    writeAntigravityEnv(WORK, {
      route: { mode: "direct", baseUrl: DEFAULT_COPILOT_API_BASE, integrationId: null },
      token: "gho_x",
      models: [],
    });
    const emptyPicker = seam.liveStart(home, WORK);
    expect(emptyPicker.kind).toBe("refused");
    if (emptyPicker.kind === "refused") {
      expect(emptyPicker.detail).toContain("picker is empty");
      expect(emptyPicker.detail).toContain("agent profile work sync --antigravity");
    }

    // The seam's spawn skips an absent agy as not installed before any wiring is read.
    const deps = agentProbeDepsFor(() => ({ kind: "absent" })).antigravity;
    return deps.live(null).then((facts) => {
      expect(facts).toEqual({ kind: "skipped", reason: "not-installed" });
    });
  } finally {
    restoreEnv();
    removeDir(homes.dir);
  }
});

// An empty picker cannot serve a prompt (agy discovers and fails), so the setup row is red with the
// fetch that fills it, on Direct and on the proxy alike; a filled one with the same facts is green.
test("the wiring row fails, never warns, on an empty picker, naming the profile's sync", () => {
  const env = renderGatewayEnv({
    route: { mode: "direct", baseUrl: DEFAULT_COPILOT_API_BASE, integrationId: null },
    token: "gho_x",
    models: [],
  });
  const facts = {
    providerMode: "direct",
    settingsExists: true,
    wired: true,
    otherReason: null,
    credential: "static",
    baseUrl: DIRECT_URL,
    baseUrlMatches: true,
    models: [],
    env,
    settingsPath: "/h/.gemini/antigravity-cli/settings.json",
    envPath: "/h/copilot-env/antigravity/work.env.json",
    directAuth: { kind: "absent", command: null },
    directUsesToken: true,
    bakedCredential: "fresh",
  } satisfies AntigravityFacts;
  const empty = checkAntigravity(facts, WORK);
  expect(empty.status).toBe("fail");
  expect(empty.fix).toBe("agent profile work sync --antigravity");
  expect(empty.detail).toContain("model not recognized");
  // The row reads the picker off the rendering (pickerReadiness), the one place that decides it.
  const filledEnv = { ...env, AGY_LLM_GATEWAY_MODELS: "claude-haiku-5.5" };
  const filled = checkAntigravity({ ...facts, models: ["claude-haiku-5.5"], env: filledEnv }, WORK);
  expect(filled.status).toBe("ok");
  const proxy = checkAntigravity(
    { ...facts, providerMode: "proxy", baseUrl: "http://127.0.0.1:4141" },
    null,
  );
  expect(proxy.status).toBe("fail");
  expect(proxy.fix).toBe("agent profile sync --antigravity");
  // Mode drift beside the empty picker keeps the row red (drift alone warns): the re-add the
  // drift names renders the picker afresh, so it is the one fix, and the detail says both.
  const drifted = checkAntigravity({ ...facts, expectedMode: "proxy" }, WORK);
  expect(drifted.status).toBe("fail");
  expect(drifted.fix).toBe("agent profile work add");
  expect(drifted.detail).toContain("out of step with the store slot");
  expect(drifted.detail).toContain("model not recognized");
  const driftedFilled = checkAntigravity(
    { ...facts, expectedMode: "proxy", models: ["claude-haiku-5.5"], env: filledEnv },
    WORK,
  );
  expect(driftedFilled.status).toBe("warn");
});

// The one failure the `#` form can produce once agy parses its URL: a 404 through a Direct rendering.
test("nameDirectQuirkFailure names a 404 through a Direct rendering as the quirk breaking, and leaves every other outcome alone", () => {
  const failed: LiveProbeFacts = {
    kind: "failed",
    cli: "/bin/agy",
    detail: 'request failed (code 404): {"error":"not found"}',
  };
  const named = nameDirectQuirkFailure(failed, DIRECT_URL);
  expect(named.kind).toBe("failed");
  if (named.kind !== "failed") throw new Error("unreachable");
  expect(named.detail).toContain(
    `this agy appears to parse the URL and POST ${DEFAULT_COPILOT_API_BASE}/v1/chat/completions`,
  );
  expect(named.detail.endsWith(failed.detail)).toBe(true);

  expect(nameDirectQuirkFailure(failed, "http://127.0.0.1:4141")).toEqual(failed);
  expect(nameDirectQuirkFailure(failed, null)).toEqual(failed);
  const denied: LiveProbeFacts = { ...failed, detail: "request failed (code 401): unauthorized" };
  expect(nameDirectQuirkFailure(denied, DIRECT_URL)).toEqual(denied);
  const ok: LiveProbeFacts = { kind: "ok", cli: "/bin/agy" };
  expect(nameDirectQuirkFailure(ok, DIRECT_URL)).toEqual(ok);
});
