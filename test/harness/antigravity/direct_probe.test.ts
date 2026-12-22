// agy's arm of the Direct probe: the start it runs under a throwaway home carries the Direct
// rendering in its environment (no file holds it), the picker pinned to the one model under test,
// the identity resolved under agy's own User-Agent. Pinned here against the engine's seams.
import {
  COPILOT_CLI_INTEGRATION_ID,
  DEFAULT_COPILOT_API_BASE,
} from "../../../src/copilot/integration_identity.ts";
import { detectAntigravityDirect } from "../../../src/harness/antigravity/direct_probe.ts";
import { GATEWAY_URL_ENV } from "../../../src/harness/antigravity/env.ts";
import { PROBE_PROMPT } from "../../../src/harness/live_probe.ts";
import { directWiring } from "../../../src/harness/wiring/direct.ts";
import { CHAT_COMPLETIONS_SMOKE } from "../../../src/harness/wiring/picker.ts";
import type { CommandLook } from "../../../src/lib/os/command.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import { captureChannels } from "../../helpers/output.ts";
import { expect, test } from "../../helpers/testing.ts";

/** A named subject: its token baked, its own rendering kept if any. */
const NAMED = parseProfileName("named");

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
  expect(CHAT_COMPLETIONS_SMOKE.pickModel(CATALOG)).toBe("claude-haiku-5.5");
  expect(
    CHAT_COMPLETIONS_SMOKE.pickModel({
      data: [pickerEntry("gpt-6-luna", "lightweight", ["/responses"])],
    }),
  ).toBeNull();
});

// The rendering carries the identity resolved under agy's own User-Agent (the first header-formed
// id the catalog host accepts: copilot-developer-cli here, whatever the slot names), so the start
// probes what the write would bake.
test("detectAntigravityDirect runs agy inside an empty throwaway home with the rendering laid over the child under agy's own identity; the named profile's baked token wins over the default's", async () => {
  const runs: { args: string[]; env: Record<string, string>; cwd: string }[] = [];
  const fetchImpl = (): Promise<Response> => Promise.resolve(Response.json(CATALOG));
  const found = (c: string): CommandLook => ({ kind: "found", path: `/bin/${c}` });
  const verdict = await detectAntigravityDirect(
    DIRECT,
    "gho_default",
    { kind: "static", token: "gho_named" },
    NAMED,
    {
      findCommand: found,
      fetchImpl,
      runProbe: (_cli, args, env, cwd) => {
        runs.push({ args, env, cwd });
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
    "Copilot-Integration-Id": COPILOT_CLI_INTEGRATION_ID,
  });
  expect(run.env.AGY_LLM_GATEWAY_API_KEY).toBe("gho_named");
  expect(run.env[GATEWAY_URL_ENV]).toBe(`${DEFAULT_COPILOT_API_BASE}/chat/completions#`);
  expect(run.env.AGY_LLM_GATEWAY_MODELS).toBe("claude-haiku-5.5");
  // The home agy reads (HOME, or USERPROFILE on Windows) is the throwaway one it ran from.
  expect(run.env[process.platform === "win32" ? "USERPROFILE" : "HOME"]).toBe(run.cwd);

  // The default's command shape has no token of its own: the resolved credential stands in.
  runs.length = 0;
  await detectAntigravityDirect(DIRECT, "gho_default", { kind: "command" }, null, {
    findCommand: found,
    fetchImpl,
    runProbe: (_c, args, env, cwd) => {
      runs.push({ args, env, cwd });
      return { ok: true };
    },
  });
  expect(runs[0]?.env.AGY_LLM_GATEWAY_API_KEY).toBe("gho_default");
});

// What would drift silently: a probe with nothing to probe with asking Copilot or starting agy,
// or a credential no identity accepts under agy's User-Agent reaching the smoke or the start.
test("detectAntigravityDirect with nothing resolved runs nothing and asks nothing; with no header-formed id accepted under agy's User-Agent it is the proxy verdict, the reason said, no run and no smoke", async () => {
  const runs: string[][] = [];
  const found = (c: string): CommandLook => ({ kind: "found", path: `/bin/${c}` });
  let fetches = 0;
  const counting = (): Promise<Response> => {
    fetches++;
    return Promise.resolve(Response.json(CATALOG));
  };
  const deps = (fetchImpl: () => Promise<Response>) => ({
    findCommand: found,
    fetchImpl,
    runProbe: (_cli: string, args: string[]) => {
      runs.push(args);
      return { ok: true };
    },
  });
  expect(
    await detectAntigravityDirect(DIRECT, null, { kind: "command" }, null, deps(counting)),
  ).toBe(false);
  expect(runs).toEqual([]);
  expect(fetches).toBe(0);

  const refusing = (): Promise<Response> =>
    Promise.resolve(new Response("bad request", { status: 400 }));
  const { stderr } = await captureChannels(async () => {
    const verdict = await detectAntigravityDirect(
      DIRECT,
      "gho_default",
      { kind: "command" },
      null,
      deps(refusing),
    );
    expect(verdict).toBe(false);
  });
  expect(runs).toEqual([]);
  expect(stderr).toContain("no identity accepted under its User-Agent → using the local proxy");
});
