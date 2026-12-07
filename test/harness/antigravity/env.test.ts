// The rendering is what every reader of agy's wiring consumes (`agent profile env`, the `ag`
// start, health), so its external shape is pinned here once: the five variable names agy 1.5.25
// reads, the Direct URL's `#` form (the one undocumented fact the whole Direct arm rests on), the
// headers agy takes verbatim, and the clear-by-shape rule of the directives.
import { DEFAULT_COPILOT_API_BASE } from "../../../src/copilot/integration_identity.ts";
import {
  GATEWAY_API_KEY_ENV,
  GATEWAY_HEADERS_ENV,
  GATEWAY_MODELS_ENV,
  GATEWAY_URL_ENV,
  GATEWAY_WIRE_PROTOCOL_ENV,
  managedAntigravityEnv,
  readGatewayEnv,
  renderGatewayEnv,
  writeGatewayEnv,
} from "../../../src/harness/antigravity/env.ts";
import { envSnapshot, isolateProxyHome } from "../../helpers/env.ts";
import { captureChannels } from "../../helpers/output.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";

const restoreEnv = envSnapshot();
let dir = "";

/** A Direct rendering under the generic host with VS Code Chat's identity. */
const DIRECT = renderGatewayEnv({
  route: { mode: "direct", baseUrl: DEFAULT_COPILOT_API_BASE, integrationId: "vscode-chat" },
  token: "gho_example",
  models: ["claude-haiku-5.5", "mai-code-2-flash"],
});

/** A proxy rendering on the default port. */
const PROXY = renderGatewayEnv({
  route: { mode: "proxy", port: "4141" },
  token: "daemon-key",
  models: ["claude-haiku-5.5"],
});

// The vendor's spellings, as agy 1.5.25 reads them from its environment: the five names, the
// `openai` wire value, and the `#` form of the Direct URL (agy string-appends `/v1/chat/completions`
// to the base, and the Copilot host serves /chat/completions alone: the capture shows POST
// /v1/chat/completions without the `#` and POST /chat/completions with it). The constants carry
// them into the code, so this is the one place they are spelled as the vendor spells them.
test("a Direct rendering is the five variables agy reads, spelled as agy spells them: the host under /chat/completions#, the credential value, the openai wire, the headers verbatim, and the picker", () => {
  expect(DIRECT).toEqual({
    AGY_LLM_GATEWAY_URL: "https://api.githubcopilot.com/chat/completions#",
    AGY_LLM_GATEWAY_API_KEY: "gho_example",
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: "openai",
    AGY_LLM_GATEWAY_MODELS: "claude-haiku-5.5,mai-code-2-flash",
    AGY_LLM_GATEWAY_HEADERS:
      '{"Openai-Intent":"conversation-edits","Copilot-Integration-Id":"vscode-chat"}',
  });
});

test("the directives: a stored rendering sets its values and clears an absent header; an empty picker exports nothing of ours and is said on stderr; none stored clears the five when the shell's URL is ours by shape, else touches nothing", async () => {
  dir = isolateProxyHome("copilot-agy-env-");
  try {
    delete process.env[GATEWAY_URL_ENV];
    expect(managedAntigravityEnv(null)).toEqual({
      AGY_LLM_GATEWAY_URL: null,
      AGY_LLM_GATEWAY_API_KEY: null,
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: null,
      AGY_LLM_GATEWAY_HEADERS: null,
      AGY_LLM_GATEWAY_MODELS: null,
    });
    for (const ours of ["http://127.0.0.1:4141", `${DEFAULT_COPILOT_API_BASE}/chat/completions#`]) {
      process.env[GATEWAY_URL_ENV] = ours;
      expect(managedAntigravityEnv(null), ours).toEqual({
        AGY_LLM_GATEWAY_URL: { unset: true },
        AGY_LLM_GATEWAY_API_KEY: { unset: true },
        AGY_LLM_GATEWAY_WIRE_PROTOCOL: { unset: true },
        AGY_LLM_GATEWAY_HEADERS: { unset: true },
        AGY_LLM_GATEWAY_MODELS: { unset: true },
      });
    }
    process.env[GATEWAY_URL_ENV] = "https://gateway.example/v1";
    expect(managedAntigravityEnv(null)[GATEWAY_URL_ENV]).toBeNull();

    // An empty picker exports nothing of the rendering (the shell wrappers eval stdout with stderr
    // silenced at startup, so the value would reach agy unsaid) and is said on stderr; a shell
    // carrying ours by shape is cleared, as with no rendering at all.
    writeGatewayEnv(null, { ...PROXY, AGY_LLM_GATEWAY_MODELS: "" });
    let directives: Record<string, unknown> = {};
    const said = await captureChannels(() => {
      directives = managedAntigravityEnv(null);
    });
    expect(directives).toEqual({
      AGY_LLM_GATEWAY_URL: null,
      AGY_LLM_GATEWAY_API_KEY: null,
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: null,
      AGY_LLM_GATEWAY_HEADERS: null,
      AGY_LLM_GATEWAY_MODELS: null,
    });
    expect(said.stderr).toContain("the Antigravity picker is empty");
    expect(said.stderr).toContain("agent profile sync --antigravity");
    expect(said.stdout).toBe("");
    process.env[GATEWAY_URL_ENV] = "http://127.0.0.1:4141";
    expect(managedAntigravityEnv(null)[GATEWAY_MODELS_ENV]).toEqual({ unset: true });
    delete process.env[GATEWAY_URL_ENV];

    writeGatewayEnv(null, PROXY);
    expect(readGatewayEnv(null)).toEqual({ kind: "env", env: PROXY });
    expect(managedAntigravityEnv(null)).toEqual({
      [GATEWAY_URL_ENV]: { value: "http://127.0.0.1:4141" },
      [GATEWAY_API_KEY_ENV]: { value: "daemon-key" },
      [GATEWAY_WIRE_PROTOCOL_ENV]: { value: "openai" },
      [GATEWAY_HEADERS_ENV]: { unset: true },
      [GATEWAY_MODELS_ENV]: { value: "claude-haiku-5.5" },
    });
  } finally {
    restoreEnv();
    dir = removeDir(dir);
  }
});
