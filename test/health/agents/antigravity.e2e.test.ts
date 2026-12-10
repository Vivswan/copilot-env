// Antigravity's rows: the decision to start agy at all (the registry's health seam), the identity
// the gatherer judges the rendering by, the wiring row's verdicts over hand-built facts, and the
// one failure the Direct `#` form can produce. The incident behind the first: a live prompt with
// no rendering answered through agy's own sign-in and passed for Copilot.
import {
  COPILOT_CLI_INTEGRATION_ID,
  DEFAULT_COPILOT_API_BASE,
  INTEGRATION_ID_HEADER,
  setIntegrationProbeFetch,
} from "../../../src/copilot/integration_identity.ts";
import { GATEWAY_URL_ENV, renderGatewayEnv } from "../../../src/harness/antigravity/env.ts";
import { antigravityHarness } from "../../../src/harness/antigravity/harness.ts";
import { antigravityHome } from "../../../src/harness/antigravity/paths.ts";
import { ANTIGRAVITY_USER_AGENT } from "../../../src/harness/wiring/direct_user_agent.ts";
import {
  type AntigravityFacts,
  checkAntigravity,
  nameDirectQuirkFailure,
} from "../../../src/health/agents/antigravity.ts";
import type { LiveProbeFacts } from "../../../src/health/facts.ts";
import { gatherFacts } from "../../../src/health/probe.ts";
import { agentProbeDepsFor } from "../../../src/health/probe_deps.ts";
import { CopilotEnvState } from "../../../src/store/env_state.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import { writeAntigravityEnv } from "../../helpers/agent_files.ts";
import { envSnapshot, isolateAgentHomes } from "../../helpers/env.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";
import { agentDeps } from "../probe_fixture.ts";

/** The default host under the `#` form, as a Direct rendering carries it. */
const DIRECT_URL = `${DEFAULT_COPILOT_API_BASE}/chat/completions#`;

/** The named profile the own-rendering cases use. */
const WORK = parseProfileName("work");

/** The identity refusal every report says when no id is accepted under agy's User-Agent. */
const REFUSAL = {
  kind: "identity",
  reason:
    "no Copilot identity accepts antigravity's User-Agent on this credential; the proxy route carries antigravity through the daemon's identity",
  fact: "no identity accepted under its User-Agent",
} as const;

/** The credential refusal every report says when Copilot refused the token itself under agy's User-Agent. */
const REVOKED = {
  kind: "credential",
  reason:
    "Copilot refused this credential under antigravity's User-Agent (401 bad credentials): the credential is the problem, not antigravity's identity",
  fact: "credential refused (401)",
} as const;

/** A wired Direct rendering with a filled picker; the rows below vary it. */
const WIRED = {
  providerMode: "direct",
  settings: { kind: "unmanaged" },
  wired: true,
  otherReason: null,
  credential: "static",
  baseUrl: DIRECT_URL,
  baseUrlMatches: true,
  models: ["claude-haiku-5.5"],
  env: renderGatewayEnv({
    route: { mode: "direct", baseUrl: DEFAULT_COPILOT_API_BASE, integrationId: null },
    token: "gho_x",
    models: ["claude-haiku-5.5"],
  }),
  settingsPath: "/h/.gemini/antigravity-cli/settings.json",
  envPath: "/h/copilot-env/antigravity/work.env.json",
  directAuth: { kind: "absent", command: null },
  directUsesToken: true,
  identity: { kind: "unjudged" },
  refusal: null,
  bakedCredential: "fresh",
} satisfies AntigravityFacts;

test("the live start is a launch only through a wired profile: no rendering is refused by name and nothing is spawned", () => {
  const restoreEnv = envSnapshot();
  const homes = isolateAgentHomes("copilot-agy-live-");
  try {
    const seam = antigravityHarness().health;
    const home = antigravityHome(homes.dir);
    expect(seam.home()).toBe(home);

    const unwired = seam.liveStart(home, null);
    expect(unwired).toEqual({
      kind: "refused",
      detail:
        "agy is not wired for this profile (none): the prompt would answer through agy's own provider",
    });

    // The rendering alone wires: nothing in agy's own home is read or needed.
    writeAntigravityEnv(null, {
      route: { mode: "direct", baseUrl: DEFAULT_COPILOT_API_BASE, integrationId: null },
      token: "gho_x",
      models: ["claude-haiku-5.5"],
    });
    const wired = seam.liveStart(home, null);
    expect(wired.kind).toBe("launch");
    if (wired.kind === "launch") expect(wired.launch.env[GATEWAY_URL_ENV]).toBe(DIRECT_URL);

    // A named profile with no rendering of its own is refused too.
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

// What would drift silently: health naming the slot's identity for agy (seen live: `identity:
// codex` and ok over a rendering every request answered 400 through), or a refused identity read
// as a picker to fetch again.
test("the gatherer judges the rendering's id against what a re-render resolves under agy's own User-Agent: the accepted id, the refusal's reason, or unverified when Copilot cannot be reached", async () => {
  const restoreEnv = envSnapshot();
  const homes = isolateAgentHomes("copilot-agy-gather-");
  try {
    new CopilotEnvState().commitProfile(WORK, {
      credential: { kind: "stored", provider: "gh-token", token: "ghp_w" },
      mode: "direct",
    });
    const deps = agentDeps({ antigravity: antigravityHome(homes.dir) });
    // No rendering: nothing to probe with.
    const unwired = await gatherFacts("antigravity", { profile: WORK }, deps);
    expect(unwired.antigravity).toMatchObject({
      providerMode: "none",
      identity: { kind: "unjudged" },
      refusal: null,
    });
    // A rendering beside a slot with no pair yet: nothing rendered to resolve on.
    writeAntigravityEnv(WORK, {
      route: { mode: "direct", baseUrl: "https://copilot.example", integrationId: null },
      token: "gho_w",
      models: ["claude-haiku-5.5"],
    });
    const unpaired = await gatherFacts("antigravity", { profile: WORK }, deps);
    expect(unpaired.antigravity).toMatchObject({
      providerMode: "direct",
      identity: { kind: "unjudged" },
      refusal: null,
    });

    // The slot's pair stored (the codex identity) beside a rendering sending no id: the
    // expectation is what a re-render resolves under agy's own User-Agent (the first header-formed
    // id the credential accepts there), never the slot's identity; with none accepted, the reason.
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
    const judged = await gatherFacts("antigravity", { profile: WORK }, deps);
    expect(judged.antigravity).toMatchObject({
      identity: { kind: "judged", baked: null, expected: COPILOT_CLI_INTEGRATION_ID },
      refusal: null,
    });
    expect(agents.length).toBeGreaterThan(0);
    expect(agents.every((agent) => agent === ANTIGRAVITY_USER_AGENT)).toBe(true);
    setIntegrationProbeFetch(() => Promise.resolve(new Response("refused", { status: 400 })));
    const refused = await gatherFacts("antigravity", { profile: WORK }, deps);
    expect(refused.antigravity).toMatchObject({
      identity: { kind: "unjudged" },
      refusal: REFUSAL,
    });
    // A revoked token (401 on the first candidate): the credential refused, no identity judged.
    setIntegrationProbeFetch(() =>
      Promise.resolve(new Response("bad credentials", { status: 401 })),
    );
    const revoked = await gatherFacts("antigravity", { profile: WORK }, deps);
    expect(revoked.antigravity).toMatchObject({
      identity: { kind: "unjudged" },
      refusal: REVOKED,
    });
    // Copilot unreachable: the baked id stands unverified, nothing prescribed.
    setIntegrationProbeFetch(() => Promise.resolve(new Response("", { status: 503 })));
    const unreachable = await gatherFacts("antigravity", { profile: WORK }, deps);
    expect(unreachable.antigravity).toMatchObject({
      identity: { kind: "unverified", baked: null },
      refusal: null,
    });
  } finally {
    setIntegrationProbeFetch(null);
    restoreEnv();
    removeDir(homes.dir);
  }
});

// What would drift silently: the identity row naming the slot's identity, a stale rendering
// reading green, a refused identity prescribing the sync that would refuse again, or a revoked
// token prescribing the proxy.
test("the wiring row: the identity line names the rendering's id, else the accepted one with the sync, or unverified; no identity is red with the proxy, a refused credential with the re-auth, or the sync alone once a newer credential is stored", () => {
  const same = checkAntigravity(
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
  const stale = checkAntigravity(
    { ...WIRED, identity: { kind: "judged", baked: null, expected: COPILOT_CLI_INTEGRATION_ID } },
    WORK,
  );
  expect(stale).toMatchObject({ status: "warn", fix: "agent profile work sync --antigravity" });
  expect(stale.detail).toContain(
    `identity: no integration id, the credential now accepts ${COPILOT_CLI_INTEGRATION_ID} under antigravity's User-Agent (stale rendering)`,
  );
  const unverified = checkAntigravity(
    { ...WIRED, identity: { kind: "unverified", baked: "vscode-chat" } },
    WORK,
  );
  expect(unverified.status).toBe("ok");
  expect(unverified.fix).toBeUndefined();
  expect(unverified.detail).toContain("identity: vscode-chat (not verified: Copilot unreachable)");

  // The refusal outranks the empty picker it leaves behind: the proxy, never the sync, is the remedy.
  const emptyEnv = { ...WIRED.env, AGY_LLM_GATEWAY_MODELS: "" };
  const refused = checkAntigravity({ ...WIRED, models: [], env: emptyEnv, refusal: REFUSAL }, WORK);
  expect(refused).toMatchObject({ status: "fail", fix: "agent profile work add --proxy" });
  expect(refused.detail).toContain(REFUSAL.reason);
  expect(checkAntigravity({ ...WIRED, refusal: REFUSAL }, null)).toMatchObject({
    status: "fail",
    fix: "agent init --proxy",
  });

  // A refused credential is the token's problem: red with the explicit credential landing (bare
  // `agent auth` would keep the revoked token) then the sync, the proxy nowhere in the row.
  const revoked = checkAntigravity({ ...WIRED, refusal: REVOKED }, WORK);
  expect(revoked).toMatchObject({
    status: "fail",
    fix: "agent profile work auth --provider <copilot|gh-cli|gh-token|gh-env>, then agent profile work sync --antigravity",
  });
  expect(revoked.detail).toContain(REVOKED.reason);
  expect(revoked.detail).not.toContain("proxy");
  expect(checkAntigravity({ ...WIRED, refusal: REVOKED }, null).fix).toBe(
    "agent auth --provider <copilot|gh-cli|gh-token|gh-env>, then agent profile sync --antigravity",
  );
  // The store already holds a newer credential (a landing since re-rendered another harness and
  // left this rendering with the old token): the harness's own sync alone re-renders it.
  const renewed = checkAntigravity({ ...WIRED, refusal: REVOKED, bakedCredential: "stale" }, WORK);
  expect(renewed).toMatchObject({ status: "fail", fix: "agent profile work sync --antigravity" });
  expect(renewed.detail).toContain(REVOKED.reason);

  // No gh verdict in the JSON: agy runs no command slot, so the static shape's unprobed row
  // (`authenticated: false`) would sit beside an ok status (seen live at b39c4434).
  expect(JSON.stringify(checkAntigravity(WIRED, WORK).value)).toContain('"directAuth":null');
});

// An empty picker cannot serve a prompt (agy discovers and fails), so the setup row is red with the
// fetch that fills it, on Direct and on the proxy alike; a filled one with the same facts is green.
test("the wiring row fails, never warns, on an empty picker, naming the profile's sync", () => {
  const env = renderGatewayEnv({
    route: { mode: "direct", baseUrl: DEFAULT_COPILOT_API_BASE, integrationId: null },
    token: "gho_x",
    models: [],
  });
  const facts = { ...WIRED, models: [], env } satisfies AntigravityFacts;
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
