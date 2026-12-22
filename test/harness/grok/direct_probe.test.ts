// grok's arm of the Direct probe: the start it runs under a throwaway home carries the Direct
// table for the one model under test, written per hop (grok's `-m` must name a table), and the
// credential value in its environment. Pinned here against the engine's seams.
import { existsSync, readFileSync } from "node:fs";
import { detectGrokDirect } from "../../../src/harness/grok/direct_probe.ts";
import { grokConfigPath } from "../../../src/harness/grok/paths.ts";
import { PROBE_PROMPT } from "../../../src/harness/live_probe.ts";
import { directWiring } from "../../../src/harness/wiring/direct.ts";
import type { CommandLook } from "../../../src/lib/os/command.ts";
import { parseToml } from "../../../src/lib/text/toml.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import { captureChannels } from "../../helpers/output.ts";
import { expect, test } from "../../helpers/testing.ts";

const NAMED = parseProfileName("named");

const HOST = "https://copilot.example";

const DIRECT = directWiring("vscode-chat", HOST);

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

interface Run {
  args: string[];
  env: Record<string, string>;
  cwd: string;
  config: unknown;
}

/** The engine's seams for one case: grok found, the catalog host answering `fetchImpl`, and
 *  each spawn recorded into `runs` with the scratch config read while the home stands (the probe
 *  removes it after the run). */
function probeDeps(runs: Run[], fetchImpl: () => Promise<Response>) {
  const found = (c: string): CommandLook => ({ kind: "found", path: `/bin/${c}` });
  const record = (_cli: string, args: string[], env: Record<string, string>, cwd: string) => {
    const configPath = grokConfigPath(cwd);
    const config = existsSync(configPath) ? parseToml(readFileSync(configPath, "utf8")) : null;
    runs.push({ args, env, cwd, config });
    return { ok: true };
  };
  return { findCommand: found, fetchImpl, runProbe: record };
}

/** A catalog host serving CATALOG to every request. */
const serving = (): Promise<Response> => Promise.resolve(Response.json(CATALOG));

// The hop's table carries the identity resolved under grok's own User-Agent (the first
// header-formed id the catalog host accepts: copilot-developer-cli here, whatever the slot
// names), so the start probes what the write would bake.
test("detectGrokDirect runs grok in a throwaway home (HOME too) with the hop's table under grok's own identity, -m pinning the model, the credential in the env; the baked token wins over the default's", async () => {
  const runs: Run[] = [];
  const deps = probeDeps(runs, serving);
  const verdict = await detectGrokDirect(
    DIRECT,
    "gho_default",
    { kind: "static", token: "gho_named" },
    NAMED,
    deps,
  );
  expect(verdict).toBe(true);
  expect(runs).toHaveLength(1);
  const [run] = runs;
  if (run === undefined) throw new Error("the probe did not run");
  expect(run.args).toEqual([
    "-p",
    PROBE_PROMPT,
    "-m",
    "claude-haiku-5.5",
    "--output-format",
    "json",
  ]);
  expect(run.env.COPILOT_ENV_GROK_API_KEY).toBe("gho_named");
  expect(run.env.GROK_DISABLE_AUTOUPDATER).toBe("1");
  // The home grok reads is the throwaway one it ran from, and its config holds the hop's table
  // as the real writer would render it, selected for every role. The user's home is replaced too
  // (both spellings), so grok finds no `~/.claude.json` and runs none of Claude Code's hooks.
  expect(run.env.GROK_HOME).toBe(run.cwd);
  expect(run.env.HOME).toBe(run.cwd);
  expect(run.env.USERPROFILE).toBe(run.cwd);
  expect(run.config).toEqual({
    model: {
      "claude-haiku-5.5": {
        model: "claude-haiku-5.5",
        base_url: HOST,
        api_backend: "chat_completions",
        env_key: "COPILOT_ENV_GROK_API_KEY",
        extra_headers: {
          "Openai-Intent": "conversation-edits",
          "Copilot-Integration-Id": "copilot-developer-cli",
        },
      },
    },
    models: { default: "claude-haiku-5.5", session_summary: "claude-haiku-5.5" },
    // The switches ride in the hop's config too, so the probe run sends nothing else.
    features: { telemetry: false, feedback: false },
    diagnostics: { error_reporting: false },
    telemetry: { mixpanel_enabled: false, trace_upload: false },
  });
  // The scratch home is gone once the probe answered.
  expect(existsSync(run.cwd)).toBe(false);

  // The default's command shape has no token of its own: the resolved credential stands in.
  runs.length = 0;
  await detectGrokDirect(DIRECT, "gho_default", { kind: "command" }, null, deps);
  expect(runs.map((r) => r.env.COPILOT_ENV_GROK_API_KEY)).toEqual(["gho_default"]);
});

// What would drift silently: a probe with nothing to probe with asking Copilot or starting grok,
// or a credential no identity accepts under grok's User-Agent reaching the smoke or the start.
test("detectGrokDirect with nothing resolved runs nothing and asks nothing; with no header-formed id accepted under grok's User-Agent it is the proxy verdict, the reason said, no run and no smoke", async () => {
  const runs: Run[] = [];
  let fetches = 0;
  const counting = (): Promise<Response> => {
    fetches++;
    return serving();
  };
  expect(
    await detectGrokDirect(DIRECT, null, { kind: "command" }, null, probeDeps(runs, counting)),
  ).toBe(false);
  expect(runs).toEqual([]);
  expect(fetches).toBe(0);

  const refusing = (): Promise<Response> =>
    Promise.resolve(new Response("bad request", { status: 400 }));
  const { stderr } = await captureChannels(async () => {
    const verdict = await detectGrokDirect(
      DIRECT,
      "gho_default",
      { kind: "command" },
      null,
      probeDeps(runs, refusing),
    );
    expect(verdict).toBe(false);
  });
  expect(runs).toEqual([]);
  expect(stderr).toContain("no identity accepted under its User-Agent → using the local proxy");
});
