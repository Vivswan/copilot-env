import { afterEach } from "bun:test";
import {
  DEFAULT_COPILOT_API_BASE,
  setIntegrationProbeFetch,
} from "../../../src/copilot/integration_identity.ts";
import {
  directPairIncomplete,
  directWiringFor,
  harnessDirectWiring,
  resolveDirectWiring,
} from "../../../src/harness/wiring/direct.ts";
import { CopilotEnvConfig } from "../../../src/store/env_config.ts";
import { CopilotEnvState } from "../../../src/store/env_state.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import { envSnapshot, isolateProxyHome } from "../../helpers/env.ts";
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
