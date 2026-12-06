// The `ag` start composes its child from the stored rendering alone, and refuses, naming the
// re-render, when none is stored; the live launch is the same start minus interactivity, judged
// by agy's JSON status.
import { DEFAULT_COPILOT_API_BASE } from "../../../src/copilot/integration_identity.ts";
import {
  GATEWAY_ENV_NAMES,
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

const restoreEnv = envSnapshot();
let dir = "";

const WORK = parseProfileName("work");

const DIRECT = renderGatewayEnv({
  route: { mode: "direct", baseUrl: DEFAULT_COPILOT_API_BASE, integrationId: null },
  token: "gho_x",
  models: ["claude-haiku-5.5"],
});

test("the plan lays the profile's rendering over the child and scrubs every inherited spelling; `agx` adds agy's own skip-permissions flag; no rendering, or an empty picker, refuses with the re-render", () => {
  dir = isolateProxyHome("copilot-agy-launch-");
  try {
    writeGatewayEnv(WORK, DIRECT);
    expect(
      antigravityLaunch.plan({ profile: WORK, mode: "direct", relaxed: false, args: ["--resume"] }),
    ).toEqual({ command: "agy", args: ["--resume"], env: DIRECT, scrub: [...GATEWAY_ENV_NAMES] });
    expect(
      antigravityLaunch.plan({ profile: WORK, mode: "direct", relaxed: true, args: [] }).args,
    ).toEqual(["--dangerously-skip-permissions"]);
    let message = "";
    try {
      launchGatewayEnv(null);
    } catch (e) {
      message = errMessage(e);
    }
    expect(message).toContain("the default profile has no Antigravity rendering yet.");
    expect(message).toContain("agent profile sync --antigravity");
    // A rendering whose picker is empty is refused too: agy would fail the first prompt itself.
    writeGatewayEnv(WORK, { ...DIRECT, AGY_LLM_GATEWAY_MODELS: " " });
    let empty = "";
    try {
      antigravityLaunch.plan({ profile: WORK, mode: "direct", relaxed: false, args: [] });
    } catch (e) {
      empty = errMessage(e);
    }
    expect(empty).toContain("profile 'work''s Antigravity picker is empty.");
    expect(empty).toContain("agent profile work sync --antigravity");
    expect(empty).toContain("antigravity.models");
  } finally {
    restoreEnv();
    dir = removeDir(dir);
  }
});

// agy's `--output-format json` prints one object; `status` is SUCCESS once a turn answered and ERROR
// with the failure text otherwise (agy 1.5.25).
test("the live launch is answered by agy's SUCCESS status alone, never by an ERROR object or silence", () => {
  const live = antigravityLiveLaunch(DIRECT);
  expect(live.answered('{"conversation_id":"c","status":"SUCCESS","response":"OK\\n"}\n')).toBe(
    true,
  );
  expect(
    live.answered('{"conversation_id":"c","status":"ERROR","error":"request failed (code 404)"}\n'),
  ).toBe(false);
  expect(live.answered("")).toBe(false);
});
