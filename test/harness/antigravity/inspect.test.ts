// The inspector is the inverse of the writer: `agent health`, `check --antigravity`, and the route
// decision share it, so each arm is pinned once over hand-written files. What would drift
// silently: a file we could not read classifying as "none" (which authorizes a strip), or a
// rendering whose URL names neither the daemon nor a Copilot host reading as wired.
import { DEFAULT_COPILOT_API_BASE } from "../../../src/copilot/integration_identity.ts";
import { renderGatewayEnv } from "../../../src/harness/antigravity/env.ts";
import {
  type AntigravityWiringStatus,
  inspectAntigravityWiring,
} from "../../../src/harness/antigravity/inspect.ts";
import type { TextReadResult } from "../../../src/lib/fs/facade.ts";
import { expect, test } from "../../helpers/testing.ts";

const text = (value: string): TextReadResult => ({ kind: "text", text: value });
const ABSENT: TextReadResult = { kind: "absent" };
const UNREADABLE: TextReadResult = { kind: "unreadable", error: "EACCES" };

const GATEWAY = text(JSON.stringify({ modelProvider: "gateway", theme: "dark" }));

const DIRECT = renderGatewayEnv({
  route: { mode: "direct", baseUrl: DEFAULT_COPILOT_API_BASE, integrationId: null },
  token: "gho_x",
  models: ["claude-haiku-5.5", "mai-code-2"],
});

const PROXY = renderGatewayEnv({
  route: { mode: "proxy", port: "4141" },
  token: "daemon-key",
  models: ["claude-haiku-5.5"],
});

interface Row {
  name: string;
  settings: TextReadResult;
  env: TextReadResult;
  expectedPort?: number;
  status: Partial<AntigravityWiringStatus>;
}

const ROWS: Row[] = [
  {
    name: "gateway key + Direct rendering = direct, the host shape judged",
    settings: GATEWAY,
    env: text(JSON.stringify(DIRECT)),
    status: {
      providerMode: "direct",
      wired: true,
      credential: "static",
      baseUrl: `${DEFAULT_COPILOT_API_BASE}/chat/completions#`,
      baseUrlMatches: true,
      models: ["claude-haiku-5.5", "mai-code-2"],
    },
  },
  {
    name: "gateway key + proxy rendering on the resolved port = proxy, matching",
    settings: GATEWAY,
    env: text(JSON.stringify(PROXY)),
    status: { providerMode: "proxy", wired: true, baseUrlMatches: true },
  },
  {
    name: "a proxy rendering on another port is still proxy, not matching",
    settings: GATEWAY,
    env: text(JSON.stringify(PROXY)),
    expectedPort: 4242,
    status: { providerMode: "proxy", wired: true, baseUrlMatches: false },
  },
  {
    name: "no settings file at all = none, nothing exists",
    settings: ABSENT,
    env: ABSENT,
    status: { providerMode: "none", settingsExists: false, wired: false, gateway: false },
  },
  {
    name: "the gateway key with no rendering = none, the key set",
    settings: GATEWAY,
    env: ABSENT,
    status: { providerMode: "none", settingsExists: true, wired: false, gateway: true },
  },
  {
    name: "a rendering with no gateway key = none, the key missing",
    settings: text(JSON.stringify({ theme: "dark" })),
    env: text(JSON.stringify(PROXY)),
    status: { providerMode: "none", settingsExists: true, gateway: false },
  },
  {
    name: "another provider in the settings is the user's: other/custom, whatever we rendered",
    settings: text(JSON.stringify({ modelProvider: "custom" })),
    env: text(JSON.stringify(DIRECT)),
    status: { providerMode: "other", otherReason: "custom", settingsProvider: "custom" },
  },
  {
    name: "a settings file that is not JSON is other/malformed, never none",
    settings: text("{broken"),
    env: ABSENT,
    status: { providerMode: "other", otherReason: "malformed" },
  },
  {
    name: "a settings file that cannot be read is other/read-error, never none",
    settings: UNREADABLE,
    env: text(JSON.stringify(DIRECT)),
    status: { providerMode: "other", otherReason: "read-error" },
  },
  {
    name: "a rendering file that is not ours is other/env-malformed",
    settings: GATEWAY,
    env: text("{broken"),
    status: { providerMode: "other", otherReason: "env-malformed" },
  },
  {
    name: "a rendering whose URL names neither the daemon nor a Copilot host is other/env-malformed",
    settings: GATEWAY,
    env: text(JSON.stringify({ ...DIRECT, AGY_LLM_GATEWAY_URL: "https://gateway.example/v1" })),
    status: {
      providerMode: "other",
      otherReason: "env-malformed",
      baseUrl: "https://gateway.example/v1",
    },
  },
  {
    name: "a rendering file that cannot be read is other/env-read-error",
    settings: GATEWAY,
    env: UNREADABLE,
    status: { providerMode: "other", otherReason: "env-read-error" },
  },
];

test("inspectAntigravityWiring: the settings key and the rendering decide the arm, a file that cannot be read is never none", () => {
  for (const row of ROWS) {
    const status = inspectAntigravityWiring(row.settings, row.env, row.expectedPort ?? 4141);
    expect(status, row.name).toMatchObject(row.status);
  }
});
