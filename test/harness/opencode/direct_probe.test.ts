// OpenCode's arm of the Direct probe: the start it runs under a throwaway config dir carries the
// managed entry for the one model under test, written per hop (OpenCode's `-m` must name a model
// the entry lists), and the credential in a throwaway key file the entry names. Pinned here
// against the engine's seams.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { PROBE_PROMPT } from "../../../src/harness/live_probe.ts";
import { detectOpencodeDirect } from "../../../src/harness/opencode/direct_probe.ts";
import { opencodeConfigPath } from "../../../src/harness/opencode/paths.ts";
import { directWiring } from "../../../src/harness/wiring/direct.ts";
import type { CommandLook } from "../../../src/lib/os/command.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import { OPENCODE_PACKAGE_SPECIFIERS } from "../../helpers/agent_files.ts";
import { captureChannels } from "../../helpers/output.ts";
import { expect, removeDir, tempDir, test } from "../../helpers/testing.ts";

/** A named subject: its token baked, its own rendering kept if any. */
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
  key: string | null;
}

/** The engine's seams for one case: opencode found, the catalog host answering `fetchImpl`, and
 *  each spawn recorded into `runs` with the scratch files read while the home stands (the probe
 *  removes it after the run). */
function probeDeps(runs: Run[], fetchImpl: () => Promise<Response>) {
  const found = (c: string): CommandLook => ({ kind: "found", path: `/bin/${c}` });
  const record = (_cli: string, args: string[], env: Record<string, string>, cwd: string) => {
    const configPath = opencodeConfigPath(cwd);
    const config = existsSync(configPath)
      ? (JSON.parse(readFileSync(configPath, "utf8")) as unknown)
      : null;
    const keyPath = join(cwd, "probe.key");
    const key = existsSync(keyPath) ? readFileSync(keyPath, "utf8") : null;
    runs.push({ args, env, cwd, config, key });
    return { ok: true };
  };
  return { findCommand: found, fetchImpl, runProbe: record };
}

/** A catalog host serving CATALOG to every request. */
const serving = (): Promise<Response> => Promise.resolve(Response.json(CATALOG));

// The hop's entry carries the identity resolved under OpenCode's own User-Agent (the first
// header-formed id the catalog host accepts: copilot-developer-cli here, whatever the slot names),
// so the start probes what the write would bake; its model is the cheapest of OpenCode's picker
// among those listing the chat route the ping posts to (the lightweight messages-and-chat id here;
// the lightweight responses-only id lists no chat route), rendered as the write renders a messages
// model on Direct: the anthropic package, the `/v1` base, the bearer header naming the key file.
test("detectOpencodeDirect runs opencode --standalone in a throwaway home holding the hop's entry under OpenCode's own identity on the model's own wire, -m pinning it, the credential in a key file, every OpenCode root; the baked token wins", async () => {
  const runs: Run[] = [];
  const deps = probeDeps(runs, serving);
  const verdict = await detectOpencodeDirect(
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
    "--standalone",
    "run",
    "--format",
    "json",
    "-m",
    "copilot-env/claude-haiku-5.5",
    PROBE_PROMPT,
  ]);
  expect(run.key).toBe("gho_named\n");
  expect(run.env.OPENCODE_CONFIG_DIR).toBe(run.cwd);
  expect(run.env.OPENCODE_DB).toBe(join(run.cwd, "opencode.db"));
  // Every root OpenCode writes under sits in the throwaway home: nothing of the probe lands in the
  // user's log, cache, state, or temp dir.
  for (const root of [
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "TMPDIR",
    "TEMP",
    "TMP",
  ]) {
    expect(run.env[root]?.startsWith(run.cwd), root).toBe(true);
  }
  expect(run.env.OPENCODE_DISABLE_AUTOUPDATE).toBe("1");
  expect(run.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
  expect(run.env.OPENCODE_CONFIG_PROJECT_DISABLE).toBe("1");
  // The hop's entry lists the pick on the wire OpenCode's precedence gives it (the messages
  // package), under the id the probe accepted, selected by `model`.
  const keyRef = join(run.cwd, "probe.key").split(sep).join("/");
  expect(run.config).toEqual({
    providers: {
      "copilot-env": {
        name: "GitHub Copilot (copilot-env)",
        package: OPENCODE_PACKAGE_SPECIFIERS.chat,
        settings: { baseURL: HOST, apiKey: `{file:${keyRef}}` },
        headers: {
          "Openai-Intent": "conversation-edits",
          "Copilot-Integration-Id": "copilot-developer-cli",
        },
        models: {
          "claude-haiku-5.5": {
            package: OPENCODE_PACKAGE_SPECIFIERS.messages,
            settings: { baseURL: `${HOST}/v1` },
            headers: { Authorization: `Bearer {file:${keyRef}}` },
          },
        },
      },
    },
    model: "copilot-env/claude-haiku-5.5",
  });
  // The scratch home is gone once the probe answered.
  expect(existsSync(run.cwd)).toBe(false);

  // The default's command shape has no token of its own: the resolved credential stands in.
  runs.length = 0;
  await detectOpencodeDirect(DIRECT, "gho_default", { kind: "command" }, null, deps);
  expect(runs.map((r) => r.key)).toEqual(["gho_default\n"]);
});

// What would drift silently: a probe with nothing to probe with asking Copilot or starting
// opencode, or a credential no identity accepts under OpenCode's User-Agent reaching the smoke or
// the start.
test("detectOpencodeDirect with nothing resolved runs nothing and asks nothing; with no header-formed id accepted under OpenCode's User-Agent it is the proxy verdict, the reason said, no run and no smoke", async () => {
  const runs: Run[] = [];
  let fetches = 0;
  const counting = (): Promise<Response> => {
    fetches++;
    return serving();
  };
  expect(
    await detectOpencodeDirect(DIRECT, null, { kind: "command" }, null, probeDeps(runs, counting)),
  ).toBe(false);
  expect(runs).toEqual([]);
  expect(fetches).toBe(0);

  const refusing = (): Promise<Response> =>
    Promise.resolve(new Response("bad request", { status: 400 }));
  const { stderr } = await captureChannels(async () => {
    const verdict = await detectOpencodeDirect(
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

// The incident the reply predicate pins (observed on 2.5.1): `opencode run` can exit 0 having printed
// no text event (a step_finish alone), which the engine's exit-only verdict took as Direct working.
// Pinned through the real child runner with a #!/bin/sh child, so POSIX only; the runner's own
// process handling is live_probe.e2e's.
test.skipIf(process.platform === "win32")(
  "detectOpencodeDirect through the real child runner: a child exiting 0 on step_finish alone is no Direct verdict, the reason said; one printing a text event is",
  async () => {
    const dir = tempDir("copilot-opencode-probe-child-");
    try {
      const fakeCli = (name: string, lines: string[]): string => {
        const path = join(dir, name);
        const prints = lines.map((line) => `printf '%s\\n' '${line}'`).join("\n");
        writeFileSync(path, `#!/bin/sh\n${prints}\nexit 0\n`, { mode: 0o755 });
        return path;
      };
      const stepFinish = '{"type":"step_finish","sessionID":"ses_x","part":{"type":"step-finish"}}';
      const text = '{"type":"text","sessionID":"ses_x","part":{"type":"text","text":"pong"}}';
      const deps = (cliPath: string) => ({
        findCommand: (c: string): CommandLook =>
          c === "opencode" ? { kind: "found", path: cliPath } : { kind: "absent" },
        fetchImpl: serving,
      });
      const silent = await captureChannels(async () => {
        const verdict = await detectOpencodeDirect(
          DIRECT,
          "gho_default",
          { kind: "command" },
          null,
          deps(fakeCli("silent", [stepFinish])),
        );
        expect(verdict).toBe(false);
      });
      expect(silent.stderr).toContain("exit 0 without a reply");
      await captureChannels(async () => {
        const verdict = await detectOpencodeDirect(
          DIRECT,
          "gho_default",
          { kind: "command" },
          null,
          deps(fakeCli("replying", [stepFinish, text])),
        );
        expect(verdict).toBe(true);
      });
    } finally {
      removeDir(dir);
    }
  },
);
