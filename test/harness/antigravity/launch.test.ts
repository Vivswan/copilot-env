// The `ag` start composes its child from the stored rendering alone, and refuses, naming the
// re-render, when none is stored; a Direct rendering's start asks the launcher for the relay to
// its Copilot host, carrying the proxy and CA the shell set for agy's gateway hop (the daemon
// heals a proxy rendering's route itself); the live launch is the same start minus interactivity,
// judged by agy's JSON status.
import { DEFAULT_COPILOT_API_BASE } from "../../../src/copilot/integration_identity.ts";
import {
  GATEWAY_CA_CERT_ENV,
  GATEWAY_ENV_NAMES,
  GATEWAY_PROXY_URL_ENV,
  GATEWAY_URL_ENV,
  renderGatewayEnv,
  writeGatewayEnv,
} from "../../../src/harness/antigravity/env.ts";
import {
  antigravityLaunch,
  antigravityLiveLaunch,
  launchGatewayEnv,
} from "../../../src/harness/antigravity/launch.ts";
import { errMessage } from "../../../src/lib/errors/error.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import { envSnapshot, isolateProxyHome } from "../../helpers/env.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";

const restoreEnv = envSnapshot([GATEWAY_PROXY_URL_ENV, GATEWAY_CA_CERT_ENV]);
let dir = "";

/** The named profile the cases render for. */
const WORK = parseProfileName("work");

/** A Direct rendering under the generic host. */
const DIRECT = renderGatewayEnv({
  route: { mode: "direct", baseUrl: DEFAULT_COPILOT_API_BASE, integrationId: null },
  token: "gho_x",
  models: ["claude-haiku-5.5"],
});

/** A proxy rendering at the default port. */
const PROXY = renderGatewayEnv({
  route: { mode: "proxy", port: "4141" },
  token: "proxy-key",
  models: ["claude-haiku-5.5"],
});

/** What a Direct rendering's start asks of the launcher: the gateway variable on a relay to its host. */
const RELAY = { upstream: DEFAULT_COPILOT_API_BASE, variable: GATEWAY_URL_ENV };

/** Taken off every start: the rendering's variables (a shell's Direct headers never reach a proxy child), the proxy, the CA. */
const TAKEN_OFF = expect.arrayContaining([
  ...GATEWAY_ENV_NAMES,
  GATEWAY_PROXY_URL_ENV,
  GATEWAY_CA_CERT_ENV,
]);

test("the plan lays the rendering over the child and scrubs every inherited spelling, a Direct one under the relay; `agx` adds agy's skip-permissions flag; no rendering or an empty picker refuses with the re-render", () => {
  dir = isolateProxyHome("copilot-agy-launch-");
  try {
    delete process.env[GATEWAY_PROXY_URL_ENV];
    delete process.env[GATEWAY_CA_CERT_ENV];
    writeGatewayEnv(WORK, DIRECT);
    expect(
      antigravityLaunch.plan({ profile: WORK, mode: "direct", relaxed: false, args: ["--resume"] }),
    ).toEqual({
      command: "agy",
      args: ["--resume"],
      env: DIRECT,
      scrub: TAKEN_OFF,
      relay: RELAY,
    });
    expect(
      antigravityLaunch.plan({ profile: WORK, mode: "direct", relaxed: true, args: [] }).args,
    ).toEqual(["--dangerously-skip-permissions"]);
    writeGatewayEnv(WORK, PROXY);
    expect(
      antigravityLaunch.plan({ profile: WORK, mode: "proxy", relaxed: false, args: [] }),
    ).toEqual({ command: "agy", args: [], env: PROXY, scrub: TAKEN_OFF });
    let message = "";
    try {
      launchGatewayEnv(null);
    } catch (e) {
      message = errMessage(e);
    }
    expect(message).toContain("the default profile has no Antigravity rendering yet.");
    expect(message).toContain("agent profile sync");
    // A rendering whose picker is empty is refused too: agy would fail the first prompt itself.
    writeGatewayEnv(WORK, { ...DIRECT, AGY_LLM_GATEWAY_MODELS: " " });
    let empty = "";
    try {
      antigravityLaunch.plan({ profile: WORK, mode: "direct", relaxed: false, args: [] });
    } catch (e) {
      empty = errMessage(e);
    }
    expect(empty).toContain("profile 'work''s Antigravity picker is empty.");
    expect(empty).toContain("agent profile work sync");
    expect(empty).toContain("antigravity.models");
  } finally {
    restoreEnv();
    dir = removeDir(dir);
  }
});

// agy 1.6.4 sends a gateway request through AGY_LLM_GATEWAY_PROXY_URL even for a loopback
// gateway (the HTTP_PROXY family exempts loopback; this variable does not), and trusts
// AGY_LLM_GATEWAY_CA_CERT on that hop: both move to the relay's Copilot hop, where they belong.
test("the shell's gateway proxy and CA for agy ride on the relay, and a blank value is none", () => {
  dir = isolateProxyHome("copilot-agy-launch-proxy-");
  try {
    writeGatewayEnv(WORK, DIRECT);
    process.env[GATEWAY_PROXY_URL_ENV] = "http://proxy.example:3128";
    process.env[GATEWAY_CA_CERT_ENV] = "/etc/ssl/corp.pem";
    const plan = antigravityLaunch.plan({
      profile: WORK,
      mode: "direct",
      relaxed: false,
      args: [],
    });
    expect(plan.relay).toEqual({
      ...RELAY,
      proxy: "http://proxy.example:3128",
      caFile: "/etc/ssl/corp.pem",
    });
    expect(antigravityLiveLaunch(DIRECT).relay).toEqual(plan.relay);
    process.env[GATEWAY_PROXY_URL_ENV] = " ";
    delete process.env[GATEWAY_CA_CERT_ENV];
    expect(antigravityLiveLaunch(DIRECT).relay).toEqual(RELAY);
  } finally {
    restoreEnv();
    dir = removeDir(dir);
  }
});

// agy's `--output-format json` prints one object; `status` is SUCCESS once a turn answered and ERROR
// with the failure text otherwise (agy 1.5.25).
test("the live launch runs a Direct rendering under the relay and a proxy one as it is, and is answered by agy's SUCCESS status alone, never by an ERROR object or silence", () => {
  delete process.env[GATEWAY_PROXY_URL_ENV];
  delete process.env[GATEWAY_CA_CERT_ENV];
  try {
    const live = antigravityLiveLaunch(DIRECT);
    expect(live.relay).toEqual(RELAY);
    expect(live.omitEnv).toEqual(TAKEN_OFF);
    expect(antigravityLiveLaunch(PROXY).relay).toBeUndefined();
    expect(live.answered('{"conversation_id":"c","status":"SUCCESS","response":"OK\\n"}\n')).toBe(
      true,
    );
    expect(
      live.answered(
        '{"conversation_id":"c","status":"ERROR","error":"request failed (code 404)"}\n',
      ),
    ).toBe(false);
    expect(live.answered("")).toBe(false);
  } finally {
    restoreEnv();
  }
});
