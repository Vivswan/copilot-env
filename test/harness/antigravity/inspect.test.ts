// The inspector is the inverse of the writer: `agent health`, `check --antigravity`, the route
// decision, and the live start share it, so each arm is pinned once over hand-written files. What
// would drift silently: a file we could not read classifying as "none" (which lets a live prompt
// answer through agy's own sign-in), a rendering whose URL names neither the daemon nor a Copilot
// host reading as wired, or the settings file deciding anything while the table manages no key.
// MANAGED is a test-only table: the real one is empty, and its rows pin the arms a future key
// would meet.
import { DEFAULT_COPILOT_API_BASE } from "../../../src/copilot/integration_identity.ts";
import { renderGatewayEnv } from "../../../src/harness/antigravity/env.ts";
import {
  type AntigravityWiringStatus,
  inspectAntigravitySettings,
  inspectAntigravityWiring,
} from "../../../src/harness/antigravity/inspect.ts";
import type { TextReadResult } from "../../../src/lib/fs/facade.ts";
import { expect, test } from "../../helpers/testing.ts";

const text = (value: string): TextReadResult => ({ kind: "text", text: value });
const ABSENT: TextReadResult = { kind: "absent" };
const UNREADABLE: TextReadResult = { kind: "unreadable", error: "EACCES" };

const MANAGED = { probeKey: { on: true } };
const OURS = text(JSON.stringify({ theme: "dark", probeKey: { on: true } }));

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

/** The shipped table is empty: whatever the settings file holds, the rendering alone decides. */
const ENV_ROWS: Row[] = [
  {
    name: "a Direct rendering = direct, the host shape judged; the settings file is unmanaged",
    settings: text(JSON.stringify({ modelProvider: "custom" })),
    env: text(JSON.stringify(DIRECT)),
    status: {
      providerMode: "direct",
      settings: { kind: "unmanaged" },
      wired: true,
      credential: "static",
      baseUrl: `${DEFAULT_COPILOT_API_BASE}/chat/completions#`,
      baseUrlMatches: true,
      models: ["claude-haiku-5.5", "mai-code-2"],
    },
  },
  {
    name: "a proxy rendering on the resolved port = proxy, matching, an unreadable settings file notwithstanding",
    settings: UNREADABLE,
    env: text(JSON.stringify(PROXY)),
    status: { providerMode: "proxy", wired: true, baseUrlMatches: true },
  },
  {
    name: "a proxy rendering on another port is still proxy, not matching",
    settings: ABSENT,
    env: text(JSON.stringify(PROXY)),
    expectedPort: 4242,
    status: { providerMode: "proxy", wired: true, baseUrlMatches: false },
  },
  {
    name: "no rendering = none",
    settings: ABSENT,
    env: ABSENT,
    status: { providerMode: "none", wired: false, baseUrl: null },
  },
  {
    name: "a rendering file that is not ours is other/env-malformed",
    settings: ABSENT,
    env: text("{broken"),
    status: { providerMode: "other", otherReason: "env-malformed" },
  },
  {
    name: "a rendering whose URL names neither the daemon nor a Copilot host is other/env-malformed",
    settings: ABSENT,
    env: text(JSON.stringify({ ...DIRECT, AGY_LLM_GATEWAY_URL: "https://gateway.example/v1" })),
    status: {
      providerMode: "other",
      otherReason: "env-malformed",
      baseUrl: "https://gateway.example/v1",
    },
  },
  {
    name: "a rendering file that cannot be read is other/env-read-error",
    settings: ABSENT,
    env: UNREADABLE,
    status: { providerMode: "other", otherReason: "env-read-error" },
  },
];

/** A managed key (the seam's table): the settings half decides first. */
const SETTINGS_ROWS: Row[] = [
  {
    name: "our value + a Direct rendering = direct, the settings ours",
    settings: OURS,
    env: text(JSON.stringify(DIRECT)),
    status: { providerMode: "direct", wired: true, settings: { kind: "ours" } },
  },
  {
    name: "the key absent + a rendering = none, the gap named",
    settings: text(JSON.stringify({ theme: "dark" })),
    env: text(JSON.stringify(PROXY)),
    status: {
      providerMode: "none",
      wired: false,
      settings: { kind: "none", missing: ["probeKey"] },
    },
  },
  {
    name: "no settings file at all = none, the key named missing",
    settings: ABSENT,
    env: text(JSON.stringify(PROXY)),
    status: { providerMode: "none", settings: { kind: "none", missing: ["probeKey"] } },
  },
  {
    name: "another value under the key is the user's: other/custom, whatever we rendered",
    settings: text(JSON.stringify({ probeKey: { on: false } })),
    env: text(JSON.stringify(DIRECT)),
    status: {
      providerMode: "other",
      otherReason: "custom",
      settings: { kind: "other", otherReason: "custom", key: "probeKey" },
    },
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
];

test("inspectAntigravityWiring: with the table empty the rendering alone decides the arm, a file that cannot be read is never none", () => {
  for (const row of ENV_ROWS) {
    const status = inspectAntigravityWiring(row.settings, row.env, row.expectedPort ?? 4141);
    expect(status, row.name).toMatchObject(row.status);
  }
  expect(inspectAntigravitySettings(text("{broken"))).toEqual({ kind: "unmanaged" });
});

test("inspectAntigravityWiring: a managed key makes the settings half decide first, a file that cannot be read is never none", () => {
  for (const row of SETTINGS_ROWS) {
    const status = inspectAntigravityWiring(row.settings, row.env, 4141, MANAGED);
    expect(status, row.name).toMatchObject(row.status);
  }
});
