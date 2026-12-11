import { EventEmitter } from "node:events";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { ghAuthVerdict, ghTokenFromEnv } from "../../src/copilot/auth/gh_cli.ts";
import type { DirectSmoke, SmokeModelOutcome } from "../../src/copilot/endpoint_smoke.ts";
import { CLAUDE_PROBE } from "../../src/harness/claude/direct_probe.ts";
import { CODEX_PROBE } from "../../src/harness/codex/direct_probe.ts";
import {
  CODEX_CATALOG_NOISE_RE,
  type ProbeDescriptor,
  type ProbeOutcome,
  probeChildOutcome,
  probeDirectWorks,
  summarizeProbeFailure,
} from "../../src/harness/live_probe.ts";
import type { CommandLook } from "../../src/lib/os/command.ts";
import { stageGrokBinary } from "../helpers/agent_files.ts";
import { envSnapshot, isolateAgentHomes } from "../helpers/env.ts";
import { captureAllWrites, captureChannels } from "../helpers/output.ts";
import { expect, removeDir, step, test } from "../helpers/testing.ts";

// The one catalog-noise filter shared by summarizeProbeFailure and formatLiveFailure
// (src/health/probe_deps.ts).
test("CODEX_CATALOG_NOISE_RE matches catalog dump lines and not real errors", () => {
  expect(CODEX_CATALOG_NOISE_RE.test('{"object": "model", "id": "gpt-5.5"}')).toBe(true);
  expect(CODEX_CATALOG_NOISE_RE.test('"capabilities": {"family": "gpt"}')).toBe(true);
  expect(CODEX_CATALOG_NOISE_RE.test('"model_picker_enabled": true')).toBe(true);
  expect(CODEX_CATALOG_NOISE_RE.test("ERROR: 401 Unauthorized")).toBe(false);
});

// --- probe args --------------------------------------------------------------

test("the probe descriptors carry each CLI's mandatory flags: codex --skip-git-repo-check, claude --bare with --settings", () => {
  // codex refuses to run outside a git repo / trusted dir, and the probe's throwaway home has no
  // trust list -- so the flag is mandatory.
  expect(CODEX_PROBE.args("hi", "/tmp/home", null)).toContain("--skip-git-repo-check");
  // --bare disables settings.json auto-discovery and reads auth ONLY via --settings, so without
  // the explicit path the managed apiKeyHelper never runs and the probe has no auth path.
  const args = CLAUDE_PROBE.args("hi", "/tmp/home", null);
  expect(args).toContain("--bare");
  const i = args.indexOf("--settings");
  expect(i).toBeGreaterThanOrEqual(0);
  expect(args[i + 1]).toMatch(/[\\/]tmp[\\/]home[\\/]settings\.json$/);
});

const FAKE_DESCRIPTOR: ProbeDescriptor = {
  cli: "claude",
  homeEnvVar: "CLAUDE_CONFIG_DIR",
  updateCommand: "claude update",
  args: (prompt, _home, model) => ["-p", prompt, ...(model === null ? [] : ["--model", model])],
};

type RunProbe = (cliPath: string, args: string[], env: Record<string, string>) => ProbeOutcome;

function passingDeps(runProbe: RunProbe) {
  return {
    findCommand: (c: string): CommandLook => ({ kind: "found", path: `/bin/${c}` }),
    runProbe,
  };
}

/** A bound Copilot smoke with a scripted pick and ping; `pings` counts the wire calls. `cli`
 *  scripts the CLI smoke's hops when they differ from the wire pick: `first` a catalog-free alias,
 *  `next` the second hop's outcome (null: none). */
function fakeSmoke(
  pick: { ok: true; model: string } | { ok: false; detail: string } = {
    ok: true,
    model: "claude-fable-5",
  },
  pingOk = true,
  cli: { first: string; next: SmokeModelOutcome | null } | null = null,
): DirectSmoke & { pings: number; fallbackAsks: number } {
  const smoke = {
    pings: 0,
    fallbackAsks: 0,
    pickModel: () => Promise.resolve(pick),
    cliModel: () => Promise.resolve(cli === null ? pick : { ok: true as const, model: cli.first }),
    cliFallbackModel: () => {
      smoke.fallbackAsks++;
      return Promise.resolve(cli === null ? null : cli.next);
    },
    ping: () => {
      smoke.pings++;
      return Promise.resolve(
        pingOk ? { ok: true as const } : { ok: false as const, detail: "401" },
      );
    },
  };
  return smoke;
}

// --- summarizeProbeFailure: the reason surfaced on fallback --------------------

/** A `--print --output-format stream-json` result event on a 400: the reason rides in `result`. */
const CLAUDE_API_ERROR_RESULT =
  '{"duration_api_ms":0,"stop_reason":"stop_sequence","session_id":"00000000-0000-4000-8000-000000000000","total_cost_usd":0,' +
  '"usage":{"output_tokens_details":{"thinking_tokens":0},"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,' +
  '"output_tokens":0,"server_tool_use":{"web_search_requests":0,"web_fetch_requests":0},"service_tier":"standard"},"modelUsage":{},' +
  '"permission_denials":[],"terminal_reason":"api_error","is_error":true,"num_turns":1,"subtype":"success","api_error_status":400,' +
  '"result":"API Error: 400 output_config.effort \\"high\\" was provided, but model claude-haiku-4.5 does not support reasoning effort",' +
  '"type":"result","duration_ms":126}';

/** The assistant event before that result: a bare code in `error`, the API's text as content. */
const CLAUDE_API_ERROR_ASSISTANT =
  '{"type":"assistant","message":{"model":"<synthetic>","role":"assistant","stop_reason":"stop_sequence",' +
  '"usage":{"input_tokens":0,"output_tokens":0},"content":[{"type":"text","text":"API Error: 429 rate limited"}]},' +
  '"parent_tool_use_id":null,"error":"rate_limit","is_api_error_message":true}';

test("summarizeProbeFailure: the reason per (status, signal, error, stdout, stderr), marker lines over raw exit, catalog noise skipped, oversized lines cut", () => {
  const noise = `{"id":"gpt-5.5","object":"model","capabilities":{"family":"gpt-5.5"}}`;
  const cases: {
    name: string;
    input: Parameters<typeof summarizeProbeFailure>;
    matches: RegExp;
    omits?: string;
    maxLength?: number;
  }[] = [
    {
      name: "a timeout from the spawn error",
      input: [null, "SIGTERM", "spawnSync ETIMEDOUT", "", ""],
      matches: /timed out after \d+s/,
    },
    {
      name: "a recognizable marker line over the raw exit",
      input: [
        1,
        null,
        undefined,
        '{"type":"turn.failed","error":{"message":"401 Unauthorized"}}',
        "",
      ],
      matches: /401 Unauthorized/,
    },
    {
      // Claude's result event is one long JSON line that opens with counters; the reason is its
      // `result` text, and the raw line's first 200 characters never reach it.
      name: "a claude json result's error text over its token counters",
      input: [1, null, undefined, CLAUDE_API_ERROR_RESULT, ""],
      matches: /^API Error: 400 output_config\.effort .* does not support reasoning effort$/,
      omits: "duration_api_ms",
    },
    {
      // A stream cut before the result event ends in the assistant event: its `error` is a bare
      // code, the API's text sits in the message content.
      name: "a claude assistant event's API error text over its bare error code",
      input: [1, null, undefined, CLAUDE_API_ERROR_ASSISTANT, ""],
      matches: /^API Error: 429 rate limited$/,
    },
    {
      name: "a result text with a newline stays one log line",
      input: [1, null, undefined, '{"is_error":true,"result":"first line\\nsecond line"}', ""],
      matches: /^first line second line$/,
    },
    {
      name: "codex's model-catalog noise skipped",
      input: [1, null, undefined, noise, "ERROR auth: token refresh failed"],
      matches: /token refresh failed/,
      omits: "capabilities",
    },
    {
      name: "a non-timeout spawn error message",
      input: [null, null, "spawn codex ENOENT", "", ""],
      matches: /ENOENT/,
    },
    {
      name: "the raw exit when nothing else is available",
      input: [7, null, undefined, "", ""],
      matches: /^exit 7$/,
    },
    {
      name: "an oversized reason line truncated",
      input: [1, null, undefined, `error: ${"x".repeat(500)}`, ""],
      matches: /^error: x+\.\.\.$/,
      maxLength: 203, // 200 chars + the "..." marker
    },
  ];
  for (const c of cases) {
    const reason = summarizeProbeFailure(...c.input);
    expect(reason, c.name).toMatch(c.matches);
    if (c.omits !== undefined) expect(reason, c.name).not.toContain(c.omits);
    if (c.maxLength !== undefined) expect(reason.length, c.name).toBeLessThanOrEqual(c.maxLength);
  }
});

// --- the gh-token env vars ------------------------------------------------------

test("ghTokenFromEnv: precedence COPILOT_GITHUB_TOKEN > GH_TOKEN > GITHUB_TOKEN, trims, null when unset", () => {
  const restoreEnv = envSnapshot();
  try {
    delete process.env.COPILOT_GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    expect(ghTokenFromEnv()).toBeNull();
    // A blank/whitespace value is treated as unset (falls through).
    expect(ghTokenFromEnv({ GH_TOKEN: "   " })).toBeNull();
    expect(ghTokenFromEnv({ GITHUB_TOKEN: "  ghu_g  " })).toBe("ghu_g");
    expect(ghTokenFromEnv({ COPILOT_GITHUB_TOKEN: "c", GH_TOKEN: "g", GITHUB_TOKEN: "gh" })).toBe(
      "c",
    );
    expect(ghTokenFromEnv({ GH_TOKEN: "g", GITHUB_TOKEN: "gh" })).toBe("g");
  } finally {
    restoreEnv();
  }
});

// --- gh verdicts (src/copilot/auth/gh_cli.ts) ------------------------------------

test("ghAuthVerdict: exit 0 proves auth, a completed nonzero disproves it, a dead spawn proves nothing", () => {
  expect(ghAuthVerdict({ status: 0 })).toBe(true);
  expect(ghAuthVerdict({ status: 1 })).toBe(false); // gh RAN and said "not authenticated"
  // A spawn that never completed checked nothing, so neither confident verdict may be minted.
  expect(ghAuthVerdict({ status: null, error: new Error("spawnSync ETIMEDOUT") })).toBe("unproven");
  expect(ghAuthVerdict({ status: null })).toBe("unproven");
});

// --- probeDirectWorks: a missing CLI -------------------------------------------

test("probeDirectWorks: with no CLI to run, the endpoint smoke's verdict decides, and no smoke means the proxy; the CLI probe never runs", async () => {
  const cases: { smoke: boolean | null; expected: boolean }[] = [
    { smoke: null, expected: false },
    { smoke: true, expected: true },
    { smoke: false, expected: false },
  ];
  for (const c of cases) {
    let probeCalls = 0;
    const verdict = await probeDirectWorks(
      FAKE_DESCRIPTOR,
      () => {},
      c.smoke === null ? null : fakeSmoke(undefined, c.smoke),
      {
        findCommand: () => ({ kind: "absent" }),
        runProbe: () => {
          probeCalls++;
          return { ok: true };
        },
      },
    );
    expect({ ...c, verdict, probeCalls }).toEqual({ ...c, verdict: c.expected, probeCalls: 0 });
  }
});

// On Windows an npm install leaves a `claude.cmd` shim, which a direct spawn turns into a bare
// EINVAL read as a failed probe.
test("probeDirectWorks: an npm .cmd shim on PATH takes the no-CLI arms with its note said, and the CLI probe never runs", async () => {
  const cases: { smoke: boolean | null; expected: boolean }[] = [
    { smoke: null, expected: false },
    { smoke: true, expected: true },
    { smoke: false, expected: false },
  ];
  for (const c of cases) {
    let probeCalls = 0;
    let verdict: boolean | null = null;
    const { all } = await captureChannels(async () => {
      verdict = await probeDirectWorks(
        FAKE_DESCRIPTOR,
        () => {},
        c.smoke === null ? null : fakeSmoke(undefined, c.smoke),
        {
          findCommand: () => ({ kind: "found", path: "C:\\npm\\claude.cmd" }),
          runProbe: () => {
            probeCalls++;
            return { ok: true };
          },
        },
      );
    });
    expect({ ...c, verdict, probeCalls }).toEqual({ ...c, verdict: c.expected, probeCalls: 0 });
    expect(all, JSON.stringify(c)).toContain(
      "C:\\npm\\claude.cmd is an npm-installed copy of claude this build cannot run; npm uninstall -g @anthropic-ai/claude-code, then agent shell clis",
    );
    expect(all, JSON.stringify(c)).not.toContain("CLI not found");
  }
});

test("probeDirectWorks: a CLI that ran and failed is final; the endpoint ping is never consulted", async () => {
  // An endpoint that answers cannot prove the CLI's own auth path, so falling to it here would
  // wire a Direct config the installed CLI just demonstrated it cannot use.
  const smoke = fakeSmoke();
  const ok = await probeDirectWorks(
    FAKE_DESCRIPTOR,
    () => {},
    smoke,
    passingDeps(() => ({ ok: false })),
  );
  expect([ok, smoke.pings]).toEqual([false, 0]);
});

test("probeDirectWorks: Copilot's too-old-CLI reply is no verdict: the probe throws the repair on either arm, and no second hop runs", async () => {
  // The reply names the model too, so without this arm it would read as a model rejection and
  // the second hop would fail the same way, leaving the user on the proxy with the real cause
  // buried in a narration line.
  const tooOld =
    "API Error: 400 Claude Code 2.1.181 does not support this model; version 2.1.251 or newer is required. Run 'claude update' to update.";
  const repair =
    "claude is too old for Copilot Direct (2.1.181 installed, 2.1.251 or newer required); run `claude update`, then retry (or pass --direct / --proxy to skip the probe)";
  // The CLI arm: the smoke prompt's failure carries the reply.
  const smoke = fakeSmoke(undefined, true, {
    first: "haiku",
    next: { ok: true, model: "claude-fable-5" },
  });
  let runs = 0;
  await expect(
    probeDirectWorks(
      FAKE_DESCRIPTOR,
      () => {},
      smoke,
      passingDeps(() => {
        runs++;
        return { ok: false, detail: tooOld };
      }),
    ),
  ).rejects.toThrow(repair);
  expect([runs, smoke.fallbackAsks]).toEqual([1, 0]);
  // The endpoint arm (no CLI on the machine): the ping's failure detail carries the same reply.
  const pinging: DirectSmoke = {
    ...fakeSmoke(),
    ping: () =>
      Promise.resolve({ ok: false, detail: `POST /v1/messages returned 400 (${tooOld})` }),
  };
  await expect(
    probeDirectWorks(FAKE_DESCRIPTOR, () => {}, pinging, {
      findCommand: () => ({ kind: "absent" }),
    }),
  ).rejects.toThrow(repair);
});

// --- probeDirectWorks: no drivable model means no CLI run ----------------------

test("probeDirectWorks: a catalog with no drivable model is the proxy before the CLI runs", async () => {
  // Spawning the CLI without a pin would hand the verdict back to the model it picks itself, the
  // exact fall this probe exists to avoid; the null-credential arm is pinned through detect*Direct.
  let probeCalls = 0;
  const verdict = await probeDirectWorks(
    FAKE_DESCRIPTOR,
    () => {},
    fakeSmoke({ ok: false, detail: "no model on the messages wire in the catalog" }),
    passingDeps(() => {
      probeCalls++;
      return { ok: true };
    }),
  );
  expect([verdict, probeCalls]).toEqual([false, 0]);
});

// --- probeDirectWorks: the model hops -----------------------------------------

test("probeDirectWorks walks the smoke's model hops on a MODEL rejection only: the next hop runs once, any other failure stops at the first", async () => {
  // External fact neither CLI enforces for us: a model the endpoint will not serve fails with
  // the model named in the reason, while an auth, network, 5xx, or timeout failure would fail
  // the next hop the same way, so only the former earns the second call, and nothing earns a
  // third. The catalog is consulted for the second hop alone.
  const cases: { name: string; details: string[]; ok: boolean; models: string[] }[] = [
    {
      name: "rejected on the alias, the newest passes",
      details: [
        'API Error: 400 output_config.effort "high" was provided, but model haiku does not support reasoning effort',
        "",
      ],
      ok: true,
      models: ["haiku", "claude-fable-5"],
    },
    {
      name: "a 5xx naming the model with the rejection phrasing is the endpoint's, not the model's",
      details: ["API Error: 503 model haiku does not support the request"],
      ok: false,
      models: ["haiku"],
    },
    {
      name: "rejected on both hops",
      details: ["404 model haiku not found", "404 model claude-fable-5 not found"],
      ok: false,
      models: ["haiku", "claude-fable-5"],
    },
    {
      // The claude CLI's own wording when the endpoint will not serve the alias's model.
      name: "the CLI's model-not-available wording on the alias, the newest passes",
      details: [
        "There's an issue with the selected model (claude-haiku-4-5-20251001). It may not exist or you may not have access to it.",
        "",
      ],
      ok: true,
      models: ["haiku", "claude-fable-5"],
    },
    {
      // Copilot's reply when the model is not on this client identity's list: a model rejection
      // like any other, so the next hop runs.
      name: "the integrator-list rejection on the alias, the newest passes",
      details: [
        'API Error: 400 The requested model is not available for integrator "x". Available models: [claude-fable-5]',
        "",
      ],
      ok: true,
      models: ["haiku", "claude-fable-5"],
    },
    {
      name: "auth failure on the alias",
      details: ["401 Unauthorized"],
      ok: false,
      models: ["haiku"],
    },
    {
      name: "timeout on the alias",
      details: ["timed out after 60s"],
      ok: false,
      models: ["haiku"],
    },
  ];
  for (const c of cases) {
    const models: string[] = [];
    // Each hop's prepareHop runs right before its own spawn (grok writes the hop's table there).
    const events: string[] = [];
    const smoke = fakeSmoke(undefined, true, {
      first: "haiku",
      next: { ok: true, model: "claude-fable-5" },
    });
    const ok = await probeDirectWorks(
      {
        ...FAKE_DESCRIPTOR,
        prepareHop: (_home, model) => {
          events.push(`prepare:${model}`);
        },
      },
      () => {},
      smoke,
      passingDeps((_cli, args) => {
        const model = args[args.indexOf("--model") + 1] ?? "";
        models.push(model);
        events.push(`spawn:${model}`);
        const detail = c.details[models.length - 1];
        return detail === "" ? { ok: true } : { ok: false, detail };
      }),
    );
    expect({ name: c.name, ok, models, events, fallbackAsks: smoke.fallbackAsks }).toEqual({
      name: c.name,
      ok: c.ok,
      models: c.models,
      events: c.models.flatMap((model) => [`prepare:${model}`, `spawn:${model}`]),
      fallbackAsks: c.models.length === 2 ? 1 : 0,
    });
  }
});

test("probeDirectWorks runs a catalog-free first hop whatever the catalog says: Direct on a pass, and a rejection whose fallback cannot be read stops with the rejection", async () => {
  // A GET /models that fails must not skip a hop that never needed it (the CLI resolves the alias
  // itself); once the alias is rejected, an unreadable catalog leaves no second hop.
  const unreadable = fakeSmoke({ ok: false, detail: "GET /models returned 503" }, true, {
    first: "haiku",
    next: { ok: false, detail: "GET /models returned 503" },
  });
  const models: string[] = [];
  const passes = await probeDirectWorks(
    FAKE_DESCRIPTOR,
    () => {},
    unreadable,
    passingDeps((_cli, args) => {
      models.push(args[args.indexOf("--model") + 1] ?? "");
      return { ok: true };
    }),
  );
  expect([passes, models, unreadable.fallbackAsks]).toEqual([true, ["haiku"], 0]);
  models.length = 0;
  let rejected: boolean | null = null;
  const narration = await captureAllWrites(async () => {
    rejected = await probeDirectWorks(
      FAKE_DESCRIPTOR,
      () => {},
      unreadable,
      passingDeps((_cli, args) => {
        models.push(args[args.indexOf("--model") + 1] ?? "");
        return { ok: false, detail: "404 model haiku not found" };
      }),
    );
  });
  expect([rejected, models, unreadable.fallbackAsks]).toEqual([false, ["haiku"], 1]);
  expect(narration).toContain("GET /models returned 503");
  expect(narration).toMatch(/did not succeed \(404 model haiku not found\)/);
});

// --- the child wait: never the close event ------------------------------------

test("probeChildOutcome settles on the child's exit and stream ends when its close event never comes (bun on macOS drops it, oven-sh/bun#41024)", async () => {
  // The cwd test below stalled to its deadline twice on the macOS runner with the child long
  // gone: node folds exit and the two stream closes into one `close` event, and a wait on that
  // alone has nothing to settle it when bun loses the notification. The verdict needs only the
  // exit code and the output read so far, so those three are what the probe waits for.
  const cases: { code: number; stderr: string; expected: ProbeOutcome }[] = [
    { code: 0, stderr: "", expected: { ok: true } },
    { code: 3, stderr: "error: nope\n", expected: { ok: false, detail: "error: nope" } },
  ];
  for (const c of cases) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdout, stderr, killed: false, unref() {} });
    step(`probeChildOutcome: exit ${c.code}, streams end, no close`);
    const settled = probeChildOutcome(child as unknown as Parameters<typeof probeChildOutcome>[0]);
    stderr.end(c.stderr);
    stdout.end();
    child.emit("exit", c.code, null);
    expect(await settled, `exit ${c.code}`).toEqual(c.expected);
  }
});

// A child whose exit the runtime lost may have printed anything before it died; reading that for a
// model hop or a too-old reply would change the Direct verdict (a second hop, or CliTooOldError)
// where the deadline arm it replaces always chose the proxy.
test("probeChildOutcome: a lost exit is the proxy with the lost reason, never a verdict read from the output left behind", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr,
    exitCode: null,
    signalCode: null,
    killed: false,
    unref() {},
  });
  step("probeChildOutcome: both pipes end on a too-old reply, no exit ever comes");
  const settled = probeChildOutcome(child as unknown as Parameters<typeof probeChildOutcome>[0]);
  stderr.end(
    "API Error: 400 Claude Code 2.1.181 does not support this model; version 2.1.251 or newer is required.\n",
  );
  stdout.end();
  expect(await settled).toEqual({
    ok: false,
    detail: "the child is gone and the runtime reported no exit for it",
  });
});

// --- probeDirectWorks: the child's working directory ------------------------

test("probeDirectWorks spawns the CLI from inside the throwaway home, never the caller's cwd", async () => {
  // Both CLIs read project-level config from the working directory (a repo's .claude/settings.json,
  // codex project trust), so a probe run from the caller's cwd would judge that project's wiring.
  // The "CLI" is bun itself, running a script the config writer dropped into the home. The home
  // goes in argv in both spellings the OS may answer process.cwd() with: macOS resolves the temp
  // dir's symlink, and the Windows temp dir can be an 8.3 short name that only realpathSync.native
  // expands. The child imports nothing: one importing node:fs stalled past the deadline twice on
  // the macOS runner.
  const script = "cwd_check.mts";
  // The look seam below answers this runtime for `claude`, so the descriptor's name stays typed.
  const descriptor: ProbeDescriptor = {
    cli: "claude",
    homeEnvVar: "CLAUDE_CONFIG_DIR",
    updateCommand: "claude update",
    args: (_prompt, home) => ["run", join(home, script), home, realpathSync.native(home)],
  };
  step("probeDirectWorks: find the CLI, pick the model, make the home");
  const ok = await probeDirectWorks(
    descriptor,
    (home) => {
      writeFileSync(
        join(home, script),
        "process.exit(process.argv.slice(2).includes(process.cwd()) ? 0 : 3);\n",
      );
      step("probeDirectWorks: the script is in the home; spawn bun on it");
    },
    fakeSmoke(),
    { findCommand: () => ({ kind: "found", path: process.execPath }) },
  );
  expect(ok).toBe(true);
});

// A relative PATH entry (`tools:`) answers a relative path on Windows (Bun.which leaves it as
// given there); spawned from inside the temp home that path is ENOENT and the verdict would fall
// to the proxy, so the probe anchors it to the caller's cwd first.
test("probeDirectWorks anchors a relative CLI path to the caller's cwd before the child leaves it", async () => {
  let seen: { cliPath: string; path: string[] } | null = null;
  const ok = await probeDirectWorks(FAKE_DESCRIPTOR, () => {}, fakeSmoke(), {
    findCommand: (c: string) => ({ kind: "found", path: join(".", "tools", c) }),
    runProbe: (cliPath, _args, env) => {
      seen = { cliPath, path: (env.PATH ?? "").split(delimiter) };
      return { ok: true };
    },
  });
  expect(ok).toBe(true);
  const got = seen as unknown as { cliPath: string; path: string[] };
  expect(got.cliPath).toBe(resolve("tools", "claude"));
  // Only the entry this probe ADDED (gh's anchored bin dir; the CLI itself is spawned by its
  // anchored path): the inherited PATH may itself carry "." or the like.
  const inherited = new Set((process.env.PATH ?? "").split(delimiter));
  expect(got.path.filter((p) => !inherited.has(p))).toEqual([resolve("tools")]);
});

// --- probeDirectWorks: env sanitization -------------------------------------

test("the real probe child never sees the probed harness's provider variable the parent shell exported", async () => {
  // The env the probe builds omits the probed harness's families (pinned by the test below), but
  // what the runtime's spawn hands the child is its own semantics: a shell ANTHROPIC_BASE_URL at a
  // running proxy would answer the Claude smoke prompt and mint a Direct verdict the proxy earned.
  // Only a REAL child can see that. Another harness's variable is not this probe's to drop.
  const restoreEnv = envSnapshot();
  process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:4141";
  process.env.OPENAI_BASE_URL = "http://127.0.0.1:4141/v1";
  const script = "env_check.mts";
  // The look seam below answers this runtime for `claude`, so the descriptor's name stays typed.
  const descriptor: ProbeDescriptor = {
    cli: "claude",
    homeEnvVar: "CLAUDE_CONFIG_DIR",
    updateCommand: "claude update",
    args: (_prompt, home) => ["run", join(home, script)],
  };
  try {
    const ok = await probeDirectWorks(
      descriptor,
      (home) =>
        writeFileSync(
          join(home, script),
          'process.exit("ANTHROPIC_BASE_URL" in process.env || !("OPENAI_BASE_URL" in process.env) ? 3 : 0);\n',
        ),
      fakeSmoke(),
      { findCommand: () => ({ kind: "found", path: process.execPath }) },
    );
    expect(ok).toBe(true);
  } finally {
    restoreEnv();
  }
});

test("probeDirectWorks strips the probed harness's own env families, leaves another harness's, and keeps gh auth", async () => {
  const restoreEnv = envSnapshot(["CODEX_API_KEY", "CLAUDE_CODE_FOO", "anthropic_org"]);
  process.env.ANTHROPIC_AUTH_TOKEN = "leaked-token";
  process.env.OPENAI_BASE_URL = "http://proxy.local"; // codex's family: not claude's probe to drop
  process.env.CODEX_API_KEY = "leaked-codex";
  process.env.CLAUDE_CODE_FOO = "leaked-claude";
  process.env.anthropic_org = "leaked-lowercase"; // case-insensitive match (Windows)
  process.env.CLAUDE_CONFIG_DIR = "leaked-home"; // the home var: temp must override it
  process.env.GH_TOKEN = "keep-me"; // a gh-cli credential resolves through gh -- must survive
  try {
    let seen: Record<string, string> | null = null;
    const ok = await probeDirectWorks(
      FAKE_DESCRIPTOR,
      () => {},
      fakeSmoke(),
      passingDeps((_cli, _args, env) => {
        seen = env;
        return { ok: true };
      }),
    );
    expect(ok).toBe(true);
    expect(seen).not.toBeNull();
    const env = seen as unknown as Record<string, string>;
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.CLAUDE_CODE_FOO).toBeUndefined();
    expect(env.anthropic_org).toBeUndefined();
    expect(env.OPENAI_BASE_URL).toBe("http://proxy.local");
    expect(env.CODEX_API_KEY).toBe("leaked-codex");
    expect(env.GH_TOKEN).toBe("keep-me");
    expect(env.CLAUDE_CONFIG_DIR).toBeTruthy();
    expect(env.CLAUDE_CONFIG_DIR).not.toBe("leaked-home");
    expect(env.PATH).toBeTruthy();
  } finally {
    restoreEnv();
  }
});

// --- the presence read: the launch's look -----------------------------------------

// The Grok installer puts ~/.grok/bin on PATH through the rc file $SHELL names, so a zsh under a
// bash $SHELL can have the binary and no PATH entry: the Direct detect read grok as not installed
// and asked the endpoint instead, while `gk` launched it. The presence read is the launch's look
// (resolveAgentCli: PATH, then the install dir), so the start runs the binary found there; with
// nothing at either the endpoint answers (its one ping). grok is the one CLI with an install-dir
// fallback, so only the descriptor's name differs from the claude fake.
test("probeDirectWorks starts a grok found at its install dir when PATH lacks it; with nothing there the endpoint answers and nothing starts", async () => {
  const restoreEnv = envSnapshot(["PATH", "GROK_BIN_DIR"]);
  const homes = isolateAgentHomes("copilot-probe-grok-off-path-");
  try {
    const emptyBin = join(homes.dir, "empty-bin");
    mkdirSync(emptyBin);
    process.env.PATH = emptyBin;
    // The runner's own knob would move the install dir outside the fixture.
    delete process.env.GROK_BIN_DIR;
    const grok: ProbeDescriptor = { ...FAKE_DESCRIPTOR, cli: "grok" };
    const smoke = fakeSmoke();
    const started: string[] = [];
    // No look is faked: PATH and the install dir decide, and the start is recorded, never run.
    const deps = {
      runProbe: (cliPath: string): ProbeOutcome => {
        started.push(cliPath);
        return { ok: true };
      },
    };
    const { stderr } = await captureChannels(async () => {
      expect(await probeDirectWorks(grok, () => {}, smoke, deps)).toBe(true);
    });
    expect(started).toEqual([]);
    expect(smoke.pings).toBe(1);
    expect(stderr).toContain("grok CLI not found");

    const installed = stageGrokBinary(join(homes.grokHome, "bin"));
    await captureChannels(async () => {
      expect(await probeDirectWorks(grok, () => {}, smoke, deps)).toBe(true);
    });
    expect(started).toEqual([installed]);
    // A CLI that ran is the verdict: the endpoint is not asked again.
    expect(smoke.pings).toBe(1);
  } finally {
    restoreEnv();
    removeDir(homes.dir);
  }
});
