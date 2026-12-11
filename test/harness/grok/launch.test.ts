// The `gk` start composes its child from the profile's home and rendering alone and refuses,
// naming the repair, when the wiring is not one it can vouch for: the table judged is the one
// grok will run (a `-m`, the shell's GROK_DEFAULT_MODEL, else `[models] default`), held to the
// profile's recorded mode and route. The live launch is the same start minus interactivity,
// pinned to the judged selection, judged by grok's JSON result.
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  grokLaunch,
  grokLiveLaunch,
  type LaunchChoice,
  launchGrokEnv,
} from "../../../src/harness/grok/launch.ts";
import {
  GROK_HOME_ENV,
  grokConfigPath,
  grokEnvPath,
  grokProfileHome,
} from "../../../src/harness/grok/paths.ts";
import { errMessage } from "../../../src/lib/errors/error.ts";
import { type Profile, parseProfileName } from "../../../src/store/profile.ts";
import { envSnapshot, isolateProxyHome } from "../../helpers/env.ts";
import { expect, outcomeOf, removeDir, test } from "../../helpers/testing.ts";

const restoreEnv = envSnapshot(["GROK_DEFAULT_MODEL"]);
let dir = "";

const WORK = parseProfileName("work");

const PLAIN: LaunchChoice = { args: [], shellOverride: null, recordedMode: null };

/** The wiring the writer lands, by hand: one Direct table per id on the generic host (the slot
 *  holds no pair in these homes, so any Copilot host is this profile's route), the roles on the
 *  first, and the rendering. */
function stage(home: string, profile: Profile, models: string[], token: string): void {
  const tables = models
    .map(
      (id) =>
        `[model."${id}"]\nmodel = "${id}"\nbase_url = "https://api.githubcopilot.com"\napi_backend = "chat_completions"\nenv_key = "COPILOT_ENV_GROK_API_KEY"\n`,
    )
    .join("\n");
  const first = models[0];
  const roles =
    first === undefined ? "" : `\n[models]\ndefault = "${first}"\nsession_summary = "${first}"\n`;
  mkdirSync(home, { recursive: true });
  writeFileSync(grokConfigPath(home), tables + roles);
  const envPath = grokEnvPath(profile);
  mkdirSync(join(envPath, ".."), { recursive: true });
  writeFileSync(envPath, `${JSON.stringify({ COPILOT_ENV_GROK_API_KEY: token })}\n`);
}

/** The refusal's text, or a throw when the start took the wiring. */
function refusal(profile: Profile, choice: LaunchChoice = PLAIN): string {
  const seen = outcomeOf(() => launchGrokEnv(profile, choice));
  if ("error" in seen) return errMessage(seen.error);
  throw new Error("expected a refusal");
}

// What would drift silently: a `gk` start with grok's auto-updater on, which re-links `agent`
// (copilot-env's own command) in grok's bin dir on 1.0.106; `agent shell clis --cooldown` is the
// version policy for the CLIs copilot-env installs.
test("the plan pins the profile's home, lays its rendered credential over the child, and turns grok's auto-updater off; the default's home is grok's own under HOME even when the shell's GROK_HOME names a home of ours", () => {
  dir = isolateProxyHome("copilot-grok-launch-");
  delete process.env[GROK_HOME_ENV];
  delete process.env.GROK_DEFAULT_MODEL;
  try {
    const home = grokProfileHome(WORK);
    stage(home, WORK, ["claude-haiku-5.5"], "gho_w");
    const plan = grokLaunch.plan({
      profile: WORK,
      mode: "direct",
      relaxed: false,
      args: ["--resume"],
    });
    expect(plan.command).toBe("grok");
    expect(plan.args).toEqual(["--resume"]);
    expect(plan.env).toEqual({
      [GROK_HOME_ENV]: home,
      COPILOT_ENV_GROK_API_KEY: "gho_w",
      GROK_DISABLE_AUTOUPDATER: "1",
    });
    // The scrub covers the two names the plan sets, so a shell export never outranks them.
    expect(plan.scrub).toContain(GROK_HOME_ENV);
    expect(plan.scrub).toContain("COPILOT_ENV_GROK_API_KEY");
    expect(
      grokLaunch.plan({ profile: WORK, mode: "direct", relaxed: true, args: [] }).args,
    ).toEqual(["--always-approve"]);
    // The default's home: `.grok` under the suite's HOME (independently known), never the named
    // home a shell export names.
    const plain = join(process.env.HOME ?? "", ".grok");
    process.env[GROK_HOME_ENV] = home;
    stage(plain, null, ["claude-haiku-5.5"], "gho_d");
    expect(launchGrokEnv(null, PLAIN).env).toEqual({
      [GROK_HOME_ENV]: plain,
      COPILOT_ENV_GROK_API_KEY: "gho_d",
    });
  } finally {
    restoreEnv();
    dir = removeDir(dir);
  }
});

test("a start refuses by name: no wiring, an empty picker, a wired config with its rendering gone, a selection that is not ours, a file the readers refuse, each naming the repair", () => {
  dir = isolateProxyHome("copilot-grok-launch-");
  delete process.env[GROK_HOME_ENV];
  delete process.env.GROK_DEFAULT_MODEL;
  try {
    const home = grokProfileHome(WORK);
    const sync = "agent profile work sync --grok";
    let message = refusal(WORK);
    expect(message).toContain("profile 'work' has no Grok wiring yet.");
    expect(message).toContain(sync);

    // A rendering beside no table: the empty picker, with the key as the alternative.
    stage(home, WORK, [], "gho_w");
    message = refusal(WORK);
    expect(message).toContain("profile 'work''s Grok picker is empty.");
    expect(message).toContain(sync);
    expect(message).toContain("grok.models");

    // A config wired to Copilot whose rendering is gone: grok would send no credential.
    stage(home, WORK, ["claude-haiku-5.5"], "gho_w");
    rmSync(grokEnvPath(WORK));
    message = refusal(WORK);
    expect(message).toContain("profile 'work''s Grok rendering is missing.");
    expect(message).toContain(grokEnvPath(WORK));

    // The user's own selection: grok would answer through their provider and pass for Copilot.
    stage(home, WORK, ["claude-haiku-5.5"], "gho_w");
    appendFileSync(grokConfigPath(home), '\n[model.mine]\nmodel = "mine"\napi_key = "k"\n');
    writeFileSync(
      grokConfigPath(home),
      readFileSync(grokConfigPath(home), "utf8").replace(
        'default = "claude-haiku-5.5"',
        'default = "mine"',
      ),
    );
    message = refusal(WORK);
    expect(message).toContain("profile 'work''s Grok selection is not copilot-env's.");
    expect(message).toContain("names a model copilot-env does not manage");
    expect(message).toContain(sync);

    // A file the readers refuse says so, and claims nothing about where grok would answer.
    writeFileSync(grokConfigPath(home), "[model.x\nbroken");
    message = refusal(WORK);
    expect(message).toContain("profile 'work''s Grok wiring cannot be read.");
    expect(message).toContain("not valid TOML");
    expect(message).not.toContain("own provider");
  } finally {
    restoreEnv();
    dir = removeDir(dir);
  }
});

// grok runs `-m`, else GROK_DEFAULT_MODEL, else `[models] default` (1.0.106): the credential goes
// to THAT table, so that table is judged. What would drift silently: a `-m` passed through with
// the credential, an override judged by id while its table was re-pointed, or a Direct table
// launched under a profile whose slot moved to the proxy.
test("the start judges the model grok will run: a -m or --model (attached forms included) wins, then the shell's GROK_DEFAULT_MODEL, each refused by its source outside the picker; the plan reads the shell", () => {
  dir = isolateProxyHome("copilot-grok-launch-");
  delete process.env[GROK_HOME_ENV];
  delete process.env.GROK_DEFAULT_MODEL;
  try {
    const home = grokProfileHome(WORK);
    stage(home, WORK, ["claude-haiku-5.5", "gpt-4o-mini"], "gho_w");

    // The flag, in each spelling, picks the table; outside the picker it is refused by name.
    expect(launchGrokEnv(WORK, PLAIN).model).toBe("claude-haiku-5.5");
    expect(launchGrokEnv(WORK, { ...PLAIN, args: ["-m", "gpt-4o-mini"] }).model).toBe(
      "gpt-4o-mini",
    );
    expect(launchGrokEnv(WORK, { ...PLAIN, args: ["--model=gpt-4o-mini"] }).model).toBe(
      "gpt-4o-mini",
    );
    // clap's attached short forms select the table too.
    expect(launchGrokEnv(WORK, { ...PLAIN, args: ["-mgpt-4o-mini"] }).model).toBe("gpt-4o-mini");
    expect(launchGrokEnv(WORK, { ...PLAIN, args: ["-m=gpt-4o-mini"] }).model).toBe("gpt-4o-mini");
    expect(refusal(WORK, { ...PLAIN, args: ["-mgrok-4.6"] })).toContain(
      "`-m grok-4.6` names no table of ours",
    );
    // A `--` ends the flags: what follows is grok's own text, so neither spelling after it is a model.
    expect(launchGrokEnv(WORK, { ...PLAIN, args: ["--", "-mgpt-4o-mini"] }).model).toBe(
      "claude-haiku-5.5",
    );
    expect(launchGrokEnv(WORK, { ...PLAIN, args: ["--", "-mgrok-4.6"] }).model).toBe(
      "claude-haiku-5.5",
    );
    expect(
      launchGrokEnv(WORK, { ...PLAIN, args: ["-m", "gpt-4o-mini"], shellOverride: "grok-4.6" })
        .model,
    ).toBe("gpt-4o-mini");
    let message = refusal(WORK, { ...PLAIN, args: ["--resume", "-m", "grok-4.6"] });
    expect(message).toContain("would answer through grok-4.6, not Copilot.");
    expect(message).toContain("`-m grok-4.6` names no table of ours");

    // The shell's override: the same judgment, named as the variable; the plan reads the shell.
    message = refusal(WORK, { ...PLAIN, shellOverride: "grok-4.6" });
    expect(message).toContain("GROK_DEFAULT_MODEL=grok-4.6 names no table of ours");
    expect(message).toContain("unset GROK_DEFAULT_MODEL");
    process.env.GROK_DEFAULT_MODEL = "grok-4.6";
    expect(() =>
      grokLaunch.plan({ profile: WORK, mode: "direct", relaxed: false, args: [] }),
    ).toThrow("would answer through grok-4.6");
    delete process.env.GROK_DEFAULT_MODEL;
  } finally {
    restoreEnv();
    dir = removeDir(dir);
  }
});

// What would drift silently: an override judged by its id while its table was re-pointed, a sound
// `-m` refused for a broken default beside it, or a Direct table launched under a slot that moved
// to the proxy.
test("the chosen table is the one judged: an override whose table posts elsewhere is refused by that table while the default still launches, a broken default never refuses a sound -m, and a table off the recorded mode is refused with the sync", () => {
  dir = isolateProxyHome("copilot-grok-launch-");
  delete process.env[GROK_HOME_ENV];
  delete process.env.GROK_DEFAULT_MODEL;
  try {
    const home = grokProfileHome(WORK);
    stage(home, WORK, ["claude-haiku-5.5", "gpt-4o-mini"], "gho_w");
    const configPath = grokConfigPath(home);
    let message: string;

    // An override naming a managed table that was re-pointed elsewhere (a gateway's base, which
    // is neither a Copilot host nor the daemon): judged by ITS table, not by its id, while the
    // default's table still launches.
    writeFileSync(
      configPath,
      readFileSync(configPath, "utf8").replace(
        '[model."gpt-4o-mini"]\nmodel = "gpt-4o-mini"\nbase_url = "https://api.githubcopilot.com"',
        '[model."gpt-4o-mini"]\nmodel = "gpt-4o-mini"\nbase_url = "https://gateway.example/v1"',
      ),
    );
    expect(launchGrokEnv(WORK, PLAIN).model).toBe("claude-haiku-5.5");
    message = refusal(WORK, { ...PLAIN, shellOverride: "gpt-4o-mini" });
    expect(message).toContain("profile 'work''s Grok selection is not copilot-env's.");
    expect(message).toContain(
      "[model.gpt-4o-mini] base_url is neither a Copilot host nor the daemon",
    );

    // A broken `[models] default` (the user's own model) does not refuse a sound explicit choice:
    // the table grok will run is the one judged.
    writeFileSync(
      configPath,
      readFileSync(configPath, "utf8").replace('default = "claude-haiku-5.5"', 'default = "mine"'),
    );
    expect(refusal(WORK, PLAIN)).toContain("names a model copilot-env does not manage");
    expect(launchGrokEnv(WORK, { ...PLAIN, args: ["-m", "claude-haiku-5.5"] }).model).toBe(
      "claude-haiku-5.5",
    );
    // No `[models] default` at all: a `-m` naming a managed table still launches; a bare start
    // is the unfinished wiring.
    writeFileSync(
      configPath,
      readFileSync(configPath, "utf8").replace(/\n\[models\][\s\S]*$/, "\n"),
    );
    expect(refusal(WORK, PLAIN)).toContain("has no selection");
    expect(launchGrokEnv(WORK, { ...PLAIN, args: ["-m", "claude-haiku-5.5"] }).model).toBe(
      "claude-haiku-5.5",
    );
    appendFileSync(
      configPath,
      '\n[models]\ndefault = "claude-haiku-5.5"\nsession_summary = "claude-haiku-5.5"\n',
    );

    // Direct tables under a slot that records the proxy: an interrupted move, refused with the sync.
    message = refusal(WORK, { ...PLAIN, recordedMode: "proxy" });
    expect(message).toContain(
      "profile 'work''s Grok wiring is out of step with its recorded mode.",
    );
    expect(message).toContain("the selected table posts direct, the profile records proxy");
    expect(message).toContain("agent profile work sync --grok");
    expect(launchGrokEnv(WORK, { ...PLAIN, recordedMode: "direct" }).model).toBe(
      "claude-haiku-5.5",
    );
  } finally {
    restoreEnv();
    dir = removeDir(dir);
  }
});

// grok 1.0.106's `--output-format json` prints one object with `type` result, `subtype` success,
// `is_error` false (the probe); xAI's documented record shows `text` and `stopReason` without
// them; a failure is `type` error with exit 1.
test("the live launch pins the managed default, drops the shell's GROK_DEFAULT_MODEL, and is answered by either success shape, never by an error object or silence", () => {
  const live = grokLiveLaunch({
    env: { [GROK_HOME_ENV]: "/home/user/.grok", COPILOT_ENV_GROK_API_KEY: "gho_x" },
    model: "claude-haiku-5.5",
  });
  expect(live.args).toEqual([
    "-p",
    "Reply with the single word OK.",
    "-m",
    "claude-haiku-5.5",
    "--output-format",
    "json",
  ]);
  expect(live.env).toEqual({
    [GROK_HOME_ENV]: "/home/user/.grok",
    COPILOT_ENV_GROK_API_KEY: "gho_x",
    GROK_DISABLE_AUTOUPDATER: "1",
  });
  expect(live.omitEnv).toContain("GROK_DEFAULT_MODEL");
  expect(live.omitEnv).toContain("XAI_API_KEY");
  expect(
    live.answered(
      '{"text":"OK","type":"result","subtype":"success","is_error":false,"result":"OK"}\n',
    ),
  ).toBe(true);
  expect(live.answered('{"text":"OK","stopReason":"end_turn","num_turns":1}\n')).toBe(true);
  expect(live.answered('{"type":"result","subtype":"success","is_error":true}\n')).toBe(false);
  expect(live.answered('{"text":"","stopReason":"end_turn"}\n')).toBe(false);
  expect(
    live.answered('{"type":"error","message":"Internal error: Unauthorized (401)","cwd":"/x"}\n'),
  ).toBe(false);
  expect(live.answered("")).toBe(false);
});
