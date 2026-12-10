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
import { harnessClientHeaders } from "../../../src/harness/wiring/direct_user_agent.ts";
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

/** A catalog host answering 2xx for the ids `accept` names and `status` for every other. */
function identityStub(
  seen: SeenRequest[],
  accept: (id: string | null) => boolean,
  status = 400,
): Fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers);
    const id = headers.get(INTEGRATION_ID_HEADER);
    seen.push({ url: requestUrl(input), userAgent: headers.get("user-agent") ?? "", id });
    return Promise.resolve(
      accept(id) ? Response.json({ data: [] }) : new Response("refused", { status }),
    );
  };
}

// What would drift silently: grok baking the slot's identity (seen live on a seat gating the
// catalog on the pair: the slot `codex`, grok's tables carrying `Openai-Intent` alone, every
// request answering 400), a pin probed and overridden, or Claude's view touched by the rule.
test("resolveHarnessDirectWiring: a slot or pinned harness sends its view with no request; grok probes the header-formed ids in order under its own User-Agent on the host: first accepted wins, none is the refusal, 503s keep the first", async () => {
  isolateProxyHome("copilot-harness-resolve-");
  const host = "https://copilot.example";
  const wiring = directWiring(null, host, { antigravity: PIN });
  const seen: SeenRequest[] = [];
  const refuseAll = identityStub(seen, () => false);

  // Claude's view is the slot's (the codex identity), with no request; so is a pinned grok's.
  const claude = await resolveHarnessDirectWiring(wiring, "claude", "gho_x", {
    fetchImpl: refuseAll,
  });
  expect(claude).toEqual({ kind: "wiring", wiring: harnessDirectWiring(wiring, "claude") });
  const pinnedGrok = directWiring(null, host, { grok: VSCODE_CHAT_INTEGRATION_ID });
  const pinned = await resolveHarnessDirectWiring(pinnedGrok, "grok", "gho_x", {
    fetchImpl: refuseAll,
  });
  expect(pinned).toMatchObject({
    kind: "wiring",
    wiring: { directIntegrationId: VSCODE_CHAT_INTEGRATION_ID },
  });
  expect(seen).toEqual([]);

  // grok: the CLI id refused, the sandbox id accepted; both asked under grok-shell on the
  // wiring's host, the vscode-chat id never reached.
  const sandbox = await resolveHarnessDirectWiring(wiring, "grok", "gho_x", {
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

  // Every id refused definitively: none, with the line every report says.
  seen.length = 0;
  expect(
    await resolveHarnessDirectWiring(wiring, "grok", "gho_x", { fetchImpl: refuseAll }),
  ).toEqual({
    kind: "none",
    reason:
      "no Copilot identity accepts grok's User-Agent on this credential; the proxy route carries grok through the daemon's identity",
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
      resolveHarnessDirectWiring(wiring, "grok", "gho_x"),
    ]);
    expect(kept.map((r) => (r.kind === "none" ? null : r.wiring.directIntegrationId))).toEqual([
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

  // Every id refused: the refusal is held for this process until the memos clear.
  setIntegrationProbeFetch(identityStub(seen, () => false));
  expect((await resolveHarnessDirectWiring(wiring, "grok", "gho_x")).kind).toBe("none");
  expect(heldDirectRefusal("grok")).toContain("no Copilot identity accepts grok's User-Agent");
  expect(heldDirectRefusal("claude")).toBeNull();
  resetIntegrationIdentityCache();
  expect(heldDirectRefusal("grok")).toBeNull();
});
