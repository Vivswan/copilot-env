import { afterEach } from "bun:test";
import {
  COPILOT_CLI_INTEGRATION_ID,
  COPILOT_SANDBOX_INTEGRATION_ID,
  DEFAULT_COPILOT_API_BASE,
  INTEGRATION_ID_HEADER,
  resetIntegrationIdentityCache,
  setIntegrationProbeFetch,
  VSCODE_CHAT_INTEGRATION_ID,
} from "../../../src/copilot/integration_identity.ts";
import {
  directPairIncomplete,
  directWiring,
  directWiringFor,
  harnessDirectWiring,
  heldDirectRefusal,
  resolveDirectWiring,
  resolveHarnessDirectWiring,
} from "../../../src/harness/wiring/direct.ts";
import {
  ANTIGRAVITY_USER_AGENT,
  harnessClientHeaders,
} from "../../../src/harness/wiring/direct_user_agent.ts";
import type { Fetch } from "../../../src/lib/net/fetch.ts";
import { CopilotEnvConfig } from "../../../src/store/env_config.ts";
import { CopilotEnvState } from "../../../src/store/env_state.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import { envSnapshot, isolateProxyHome } from "../../helpers/env.ts";
import { requestUrl } from "../../helpers/fetch_input.ts";
import { captureChannels } from "../../helpers/output.ts";
import { expect, test } from "../../helpers/testing.ts";

const WORK = parseProfileName("work");

const PIN = "copilot-developer-cli";

const restoreEnv = envSnapshot();

afterEach(() => {
  setIntegrationProbeFetch(null);
  restoreEnv();
});

test("a pinned half is never a gap: the landing probes the other half once, and every re-render after it makes zero requests", async () => {
  isolateProxyHome("copilot-profile-wiring-");
  new CopilotEnvConfig().setProfile(WORK, { identity: PIN });
  // Fresh slot under a pin: the identity half is covered, the host half is not, so this IS a landing.
  expect(directPairIncomplete(WORK)).toBe(true);
  let probes = 0;
  setIntegrationProbeFetch(() => {
    probes++;
    return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }));
  });
  const landed = await directWiringFor(WORK, "ghp_work", "land");
  expect(probes).toBeGreaterThan(0);
  expect(landed.directIntegrationId).toBe(PIN);
  // Only the probed half is stored; the pin stays an overlay.
  expect(new CopilotEnvState().readProfileDirectPair(WORK)).toEqual({
    host: DEFAULT_COPILOT_API_BASE,
  });

  // The re-render: stored host + pinned identity is a complete pair, so nothing is probed even
  // with the network gone.
  let offlineCalls = 0;
  setIntegrationProbeFetch(() => {
    offlineCalls++;
    return Promise.reject(new Error("offline"));
  });
  expect(directPairIncomplete(WORK)).toBe(false);
  const rendered = await resolveDirectWiring(WORK, "ghp_work");
  expect(rendered).toEqual(landed);
  expect(offlineCalls).toBe(0);
});

// What would drift silently: a landing storing one harness's pin as the profile's probed identity
// (every harness would then replay it), or a harness baking the profile's identity under a pin of
// its own (agy on an id-bearing identity for Gemini while Claude and Codex keep `codex`).
test("a harness pin is the harness's own view: directWiring keys every harness, harnessDirectWiring hands one its pin over the profile's, and a landing stores the profile's identity, never the pin", async () => {
  isolateProxyHome("copilot-harness-pin-");
  const state = new CopilotEnvState();
  state.commitProfile(WORK, {
    credential: { kind: "stored", provider: "gh-token", token: "ghp_work" },
    mode: "direct",
  });
  state.setHarnessIdentity(WORK, "antigravity", PIN);
  setIntegrationProbeFetch(() =>
    Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 })),
  );
  // The codex identity (no header) is accepted first, so that is the profile's.
  const landed = await directWiringFor(WORK, "ghp_work", "land");
  expect(landed.directIntegrationId).toBeNull();
  expect(landed.directIdentities).toEqual({
    claude: null,
    codex: null,
    antigravity: PIN,
    grok: null,
    opencode: null,
  });
  expect(new CopilotEnvState().readProfileDirectPair(WORK)).toEqual({
    integrationId: null,
    host: DEFAULT_COPILOT_API_BASE,
  });
  expect(harnessDirectWiring(landed, "antigravity")).toMatchObject({
    directIntegrationId: PIN,
    directBaseUrl: DEFAULT_COPILOT_API_BASE,
  });
  expect(harnessDirectWiring(landed, "claude").directIntegrationId).toBeNull();
  // The re-render reads the same pin.
  expect((await resolveDirectWiring(WORK, "ghp_work")).directIdentities).toEqual(
    landed.directIdentities,
  );
});

/** One GET /models as a stub saw it. */
interface SeenRequest {
  url: string;
  userAgent: string;
  id: string | null;
}

/** A catalog host answering 2xx for the (id, User-Agent) pairs `accept` names and `status` for every other. */
function identityStub(
  seen: SeenRequest[],
  accept: (id: string | null, userAgent: string) => boolean,
  status = 400,
): Fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers);
    const id = headers.get(INTEGRATION_ID_HEADER);
    const userAgent = headers.get("user-agent") ?? "";
    seen.push({ url: requestUrl(input), userAgent, id });
    return Promise.resolve(
      accept(id, userAgent) ? Response.json({ data: [] }) : new Response("refused", { status }),
    );
  };
}

// What would drift silently: a slot harness probed, or a pin probed and overridden, by the rule
// that forms agy's and grok's identities.
test("resolveHarnessDirectWiring: a slot or pinned harness sends its view with no request", async () => {
  isolateProxyHome("copilot-harness-resolve-");
  const host = "https://copilot.example";
  const wiring = directWiring(null, host);
  const seen: SeenRequest[] = [];
  const refuseAll = identityStub(seen, () => false);

  // Claude's view is the slot's (the codex identity), with no request; so is a pinned agy's or grok's.
  const claude = await resolveHarnessDirectWiring(wiring, "claude", "gho_x", {
    keeps: null,
    fetchImpl: refuseAll,
  });
  expect(claude).toEqual({ kind: "wiring", wiring: harnessDirectWiring(wiring, "claude") });
  const pins = directWiring(null, host, { antigravity: PIN, grok: VSCODE_CHAT_INTEGRATION_ID });
  for (const [harness, id] of [
    ["antigravity", PIN],
    ["grok", VSCODE_CHAT_INTEGRATION_ID],
  ] as const) {
    const pinned = await resolveHarnessDirectWiring(pins, harness, "gho_x", {
      keeps: null,
      fetchImpl: refuseAll,
    });
    expect(pinned).toMatchObject({ kind: "wiring", wiring: { directIntegrationId: id } });
  }
  expect(seen).toEqual([]);
});

// What would drift silently: agy or grok baking the slot's identity (seen live on a seat gating
// the catalog on the pair: the slot `codex`, the harness's headers carrying `Openai-Intent` alone,
// every request answering 400).
test("resolveHarnessDirectWiring: an own-User-Agent harness probes the header-formed ids in order under its own User-Agent on the host, the first accepted winning: agy's CLI id at once, grok's sandbox id once the CLI id was refused", async () => {
  isolateProxyHome("copilot-harness-own-");
  const host = "https://copilot.example";
  const wiring = directWiring(null, host);
  const seen: SeenRequest[] = [];

  // agy: the CLI id accepted at once under antigravity/cli on the wiring's host, where the slot's
  // codex_exec probe had no id accepted (the seat the rule exists for): one request, that pair.
  const agy = await resolveHarnessDirectWiring(wiring, "antigravity", "gho_x", {
    keeps: null,
    fetchImpl: identityStub(
      seen,
      (id, userAgent) => userAgent === ANTIGRAVITY_USER_AGENT && id === COPILOT_CLI_INTEGRATION_ID,
    ),
  });
  if (agy.kind !== "wiring") throw new Error("expected a wiring");
  expect(agy.wiring.directIntegrationId).toBe(COPILOT_CLI_INTEGRATION_ID);
  expect(agy.wiring.directHeaders).toEqual(
    harnessClientHeaders("antigravity", COPILOT_CLI_INTEGRATION_ID),
  );
  expect(seen).toEqual([
    { url: `${host}/models`, userAgent: ANTIGRAVITY_USER_AGENT, id: COPILOT_CLI_INTEGRATION_ID },
  ]);

  seen.length = 0;

  // grok: the CLI id refused, the sandbox id accepted; both asked under grok-shell on the
  // wiring's host, the vscode-chat id never reached.
  const sandbox = await resolveHarnessDirectWiring(wiring, "grok", "gho_x", {
    keeps: null,
    fetchImpl: identityStub(seen, (id) => id === COPILOT_SANDBOX_INTEGRATION_ID),
  });
  if (sandbox.kind !== "wiring") throw new Error("expected a wiring");
  expect(sandbox.wiring.directIntegrationId).toBe(COPILOT_SANDBOX_INTEGRATION_ID);
  expect(sandbox.wiring.directHeaders).toEqual(
    harnessClientHeaders("grok", COPILOT_SANDBOX_INTEGRATION_ID),
  );
  expect(sandbox.wiring.directBaseUrl).toBe(host);
  expect(seen.map((r) => r.id)).toEqual([
    COPILOT_CLI_INTEGRATION_ID,
    COPILOT_SANDBOX_INTEGRATION_ID,
  ]);
  expect(seen.every((r) => r.userAgent.startsWith("grok-shell/"))).toBe(true);
  expect(seen.every((r) => r.url === `${host}/models`)).toBe(true);
});

// What would drift silently: a refused chain read as a fallback, or a 503 chain dropping the id the
// caller's file sends for the first candidate.
test("resolveHarnessDirectWiring: every id refused definitively is the identity refusal; a chain of 503s keeps the id the caller sends, as a fallback, said", async () => {
  isolateProxyHome("copilot-harness-refusal-");
  const wiring = directWiring(null, "https://copilot.example");
  const seen: SeenRequest[] = [];
  const refuseAll = identityStub(seen, () => false);

  // Every id refused definitively: the identity refusal, with the line every report says.
  expect(
    await resolveHarnessDirectWiring(wiring, "grok", "gho_x", {
      keeps: null,
      fetchImpl: refuseAll,
    }),
  ).toEqual({
    kind: "refused",
    refusal: {
      kind: "identity",
      reason:
        "no Copilot identity accepts grok's User-Agent on this credential; the proxy route carries grok through the daemon's identity",
      fact: "no identity accepted under its User-Agent",
    },
  });
  expect(seen.map((r) => r.id)).toEqual([
    COPILOT_CLI_INTEGRATION_ID,
    COPILOT_SANDBOX_INTEGRATION_ID,
    VSCODE_CHAT_INTEGRATION_ID,
  ]);

  // A chain no id answered definitively (a 503 on each): the id the caller keeps, as a fallback, said.
  const { stderr } = await captureChannels(async () => {
    const kept = await resolveHarnessDirectWiring(wiring, "grok", "gho_x", {
      fetchImpl: identityStub(seen, () => false, 503),
      keeps: VSCODE_CHAT_INTEGRATION_ID,
    });
    expect(kept).toMatchObject({
      kind: "fallback",
      wiring: { directIntegrationId: VSCODE_CHAT_INTEGRATION_ID },
    });
  });
  expect(stderr).toContain(
    `Could not verify the Copilot integration identity for grok (503 refused); keeping ${VSCODE_CHAT_INTEGRATION_ID}, unverified.`,
  );
});

// What would drift silently: a revoked or rotated token (401 for every candidate) read as "no
// identity accepts the User-Agent", with the proxy prescribed for a credential problem.
test("resolveHarnessDirectWiring: a 401 or 403 on the first candidate is the credential refused, whatever follows: no identity judged, the kept id and the proxy both out of the line; an id accepted later still wins", async () => {
  isolateProxyHome("copilot-harness-credential-");
  const wiring = directWiring(null, "https://copilot.example");
  const seen: SeenRequest[] = [];
  for (const status of [401, 403]) {
    const revoked = await resolveHarnessDirectWiring(wiring, "antigravity", "gho_x", {
      keeps: VSCODE_CHAT_INTEGRATION_ID,
      fetchImpl: identityStub(seen, () => false, status),
    });
    expect(revoked).toEqual({
      kind: "refused",
      refusal: {
        kind: "credential",
        reason: `Copilot refused this credential under antigravity's User-Agent (${status} refused): the credential is the problem, not antigravity's identity`,
        fact: `credential refused (${status})`,
      },
    });
  }
  const second = await resolveHarnessDirectWiring(wiring, "grok", "gho_x", {
    keeps: null,
    fetchImpl: identityStub(seen, (id) => id === COPILOT_SANDBOX_INTEGRATION_ID, 401),
  });
  expect(second).toMatchObject({
    kind: "wiring",
    wiring: { directIntegrationId: COPILOT_SANDBOX_INTEGRATION_ID },
  });
});

// What would drift silently: the fallback warning said at every pass of one command (the default
// sync passes the grok writer twice), or a resolution outliving a swapped probe fetch.
test("resolveHarnessDirectWiring through the module's probe fetch probes once per (harness, token, host): one chain and one warning for three callers, each keeping its own id; heldDirectRefusal holds a none until the memos clear", async () => {
  isolateProxyHome("copilot-harness-memo-");
  const wiring = directWiring(null, "https://copilot.example");
  const seen: SeenRequest[] = [];
  setIntegrationProbeFetch(identityStub(seen, () => false, 503));
  // Three callers on one key, each with its own file's id (two profiles on one token is
  // ordinary): one chain, one warning, and each result keeps its own id, the default for none.
  const { stderr } = await captureChannels(async () => {
    const kept = await Promise.all([
      resolveHarnessDirectWiring(wiring, "grok", "gho_x", { keeps: VSCODE_CHAT_INTEGRATION_ID }),
      resolveHarnessDirectWiring(wiring, "grok", "gho_x", {
        keeps: COPILOT_SANDBOX_INTEGRATION_ID,
      }),
      resolveHarnessDirectWiring(wiring, "grok", "gho_x", { keeps: null }),
    ]);
    expect(kept.map((r) => (r.kind === "refused" ? null : r.wiring.directIntegrationId))).toEqual([
      VSCODE_CHAT_INTEGRATION_ID,
      COPILOT_SANDBOX_INTEGRATION_ID,
      COPILOT_CLI_INTEGRATION_ID,
    ]);
    expect(kept.every((r) => r.kind === "fallback")).toBe(true);
  });
  expect(
    stderr.split("Could not verify the Copilot integration identity for grok").length - 1,
  ).toBe(1);
  expect(stderr).toContain(`keeping ${VSCODE_CHAT_INTEGRATION_ID}, unverified`);
  expect(seen).toHaveLength(3);
  expect(heldDirectRefusal("grok")).toBeNull();

  // Every id refused: the identity refusal is held for this process until the memos clear.
  setIntegrationProbeFetch(identityStub(seen, () => false));
  const none = await resolveHarnessDirectWiring(wiring, "grok", "gho_x", { keeps: null });
  expect(none).toMatchObject({ kind: "refused", refusal: { kind: "identity" } });
  expect(heldDirectRefusal("grok")).toBe("no identity accepted under its User-Agent");
  expect(heldDirectRefusal("claude")).toBeNull();
  resetIntegrationIdentityCache();
  expect(heldDirectRefusal("grok")).toBeNull();

  // A refused credential is no identity refusal: nothing is held for the init box, whose slot
  // landing refused the credential before any write.
  setIntegrationProbeFetch(identityStub(seen, () => false, 401));
  const revoked = await resolveHarnessDirectWiring(wiring, "grok", "gho_x", { keeps: null });
  expect(revoked).toMatchObject({ kind: "refused", refusal: { kind: "credential" } });
  expect(heldDirectRefusal("grok")).toBeNull();
});
