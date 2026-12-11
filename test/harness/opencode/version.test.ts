// The Direct User-Agent OpenCode's wiring resolves its identity under: OpenCode 2.5.1 sends
// `opencode/<channel>/<version>/<client>` (`opencode/latest/2.5.1/cli` on the release build,
// observed on the wire 2026-12-10), and Copilot keys its catalog on that header. What would drift
// silently: the probe and the picker running under another family than the one OpenCode's own
// requests carry, so the entry lists models OpenCode is refused for.
import { OPENCODE_USER_AGENT } from "../../../src/harness/opencode/version.ts";
import {
  harnessUserAgent,
  userAgentFamily,
} from "../../../src/harness/wiring/direct_user_agent.ts";
import { expect, test } from "../../helpers/testing.ts";

test("the identity probe runs under OpenCode's release User-Agent: the product token, the channel, a version, the cli client", () => {
  // The suite's live-lookup seam is on, so the version is the fallback build's.
  const agent = harnessUserAgent("opencode");
  expect(agent).toMatch(/^opencode\/latest\/\d+\.\d+\.\d+\/cli$/);
  expect(agent.startsWith(`${OPENCODE_USER_AGENT}/`)).toBe(true);
  expect(userAgentFamily(agent)).toBe("opencode/latest");
});
