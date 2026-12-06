// agy's arm of the Direct probe: the start it runs under a throwaway home carries the Direct
// rendering in its environment (no file holds it), the picker pinned to the one model under test,
// and the settings key agy reads from its file alone. Pinned here against the engine's seams.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_COPILOT_API_BASE } from "../../../src/copilot/integration_identity.ts";
import {
  ANTIGRAVITY_ENDPOINT_SMOKE,
  detectAntigravityDirect,
} from "../../../src/harness/antigravity/direct_probe.ts";
import { GATEWAY_URL_ENV } from "../../../src/harness/antigravity/env.ts";
import { PROBE_PROMPT } from "../../../src/harness/live_probe.ts";
import { directWiring } from "../../../src/harness/wiring/direct.ts";
import type { CommandLook } from "../../../src/lib/os/command.ts";
import { expect, test } from "../../helpers/testing.ts";

const DIRECT = directWiring("vscode-chat", DEFAULT_COPILOT_API_BASE);

function pickerEntry(id: string, category: string, endpoints: string[]): Record<string, unknown> {
  return {
    id,
    model_picker_enabled: true,
    model_picker_category: category,
    policy: { state: "enabled", terms: "" },
    capabilities: { type: "chat" },
    supported_endpoints: endpoints,
  };
}

const CATALOG = {
  data: [
    pickerEntry("claude-opus-5.5", "powerful", ["/v1/messages", "/chat/completions"]),
    pickerEntry("gpt-6-luna", "lightweight", ["/responses"]),
    pickerEntry("claude-haiku-5.5", "lightweight", ["/v1/messages", "/chat/completions"]),
  ],
};

test("the endpoint smoke picks the cheapest chat-completions model, never a responses-only one", () => {
  expect(ANTIGRAVITY_ENDPOINT_SMOKE.pickModel(CATALOG)).toBe("claude-haiku-5.5");
  expect(
    ANTIGRAVITY_ENDPOINT_SMOKE.pickModel({
      data: [pickerEntry("gpt-6-luna", "lightweight", ["/responses"])],
    }),
  ).toBeNull();
});

test("detectAntigravityDirect runs agy inside a throwaway home holding the gateway key, with the rendering laid over the child; the named profile's baked token wins over the default's", async () => {
  const runs: { args: string[]; env: Record<string, string>; cwd: string }[] = [];
  const fetchImpl = (): Promise<Response> => Promise.resolve(Response.json(CATALOG));
  const found = (c: string): CommandLook => ({ kind: "found", path: `/bin/${c}` });
  const verdict = await detectAntigravityDirect(
    DIRECT,
    "gho_default",
    { kind: "static", token: "gho_named" },
    {
      findCommand: found,
      fetchImpl,
      runProbe: (_cli, args, env, cwd) => {
        runs.push({ args, env, cwd });
        const settings = join(cwd, ".gemini", "antigravity-cli", "settings.json");
        expect(existsSync(settings)).toBe(true);
        expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({ modelProvider: "gateway" });
        return { ok: true };
      },
    },
  );
  expect(verdict).toBe(true);
  expect(runs).toHaveLength(1);
  const [run] = runs;
  if (run === undefined) throw new Error("the probe did not run");
  expect(run.args).toEqual([
    "--model",
    "claude-haiku-5.5",
    "--output-format",
    "json",
    "-p",
    PROBE_PROMPT,
  ]);
  expect(run.env.AGY_LLM_GATEWAY_WIRE_PROTOCOL).toBe("openai");
  expect(JSON.parse(run.env.AGY_LLM_GATEWAY_HEADERS ?? "{}")).toEqual({
    "Openai-Intent": "conversation-edits",
    "Copilot-Integration-Id": "vscode-chat",
  });
  expect(run.env.AGY_LLM_GATEWAY_API_KEY).toBe("gho_named");
  expect(run.env[GATEWAY_URL_ENV]).toBe(`${DEFAULT_COPILOT_API_BASE}/chat/completions#`);
  expect(run.env.AGY_LLM_GATEWAY_MODELS).toBe("claude-haiku-5.5");
  // The home agy reads (HOME, or USERPROFILE on Windows) is the throwaway one it ran from.
  expect(run.env[process.platform === "win32" ? "USERPROFILE" : "HOME"]).toBe(run.cwd);

  // The default's command shape has no token of its own: the resolved credential stands in.
  runs.length = 0;
  await detectAntigravityDirect(
    DIRECT,
    "gho_default",
    { kind: "command" },
    {
      findCommand: found,
      fetchImpl,
      runProbe: (_c, args, env, cwd) => {
        runs.push({ args, env, cwd });
        return { ok: true };
      },
    },
  );
  expect(runs[0]?.env.AGY_LLM_GATEWAY_API_KEY).toBe("gho_default");

  // Nothing resolves: the proxy, with no run and no request.
  runs.length = 0;
  expect(
    await detectAntigravityDirect(
      DIRECT,
      null,
      { kind: "command" },
      { findCommand: found, fetchImpl },
    ),
  ).toBe(false);
  expect(runs).toEqual([]);
});
