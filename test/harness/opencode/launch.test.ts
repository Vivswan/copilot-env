// The `oc` start composes its child from the profile's home alone and refuses, naming the repair,
// when the wiring is not one it can vouch for: the model judged is the one OpenCode will run (a
// `-m copilot-env/<id>`, else the file's `model`), held to the profile's recorded mode and route;
// `--standalone` is on every start (the shared background service keeps its first start's
// environment and config). The live launch is the same start minus interactivity, pinned to the
// judged selection, judged by OpenCode's JSON events.

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type LaunchChoice,
  launchOpencodeEnv,
  opencodeLaunch,
  opencodeLiveLaunch,
} from "../../../src/harness/opencode/launch.ts";
import {
  OPENCODE_CONFIG_DIR_ENV,
  OPENCODE_DB_ENV,
  opencodeConfigDir,
  opencodeConfigPath,
  opencodeDbPath,
  opencodeKeyPath,
  opencodeProfileHome,
} from "../../../src/harness/opencode/paths.ts";
import { errMessage } from "../../../src/lib/errors/error.ts";
import { childEnv } from "../../../src/lib/os/command.ts";
import { type Profile, parseProfileName } from "../../../src/store/profile.ts";
import { writeOpencodeWiring } from "../../helpers/agent_files.ts";
import { envSnapshot, isolateProxyHome } from "../../helpers/env.ts";
import { expect, outcomeOf, removeDir, test } from "../../helpers/testing.ts";

const restoreEnv = envSnapshot();
let dir = "";

/** The named profile whose home the cases start in. */
const WORK = parseProfileName("work");

/** A bare `oc`: no args, no recorded mode. */
const PLAIN: LaunchChoice = { args: [], recordedMode: null };

/** A Direct route on the generic host: the slot holds no pair in these homes, so any Copilot host is this profile's route. */
const DIRECT = {
  mode: "direct",
  baseUrl: "https://api.githubcopilot.com",
  integrationId: null,
} as const;

/** The wiring the writer lands, by hand, for `profile` in `home`. */
function stage(home: string, profile: Profile, models: string[], token: string): void {
  writeOpencodeWiring(home, profile, DIRECT, models, token);
}

/** The refusal's text, or a throw when the start took the wiring. */
function refusal(profile: Profile, choice: LaunchChoice = PLAIN): string {
  const seen = outcomeOf(() => launchOpencodeEnv(profile, choice));
  if ("error" in seen) return errMessage(seen.error);
  throw new Error("expected a refusal");
}

/** The file's `model` replaced in place. */
function setModel(home: string, value: unknown): void {
  const path = opencodeConfigPath(home);
  const doc = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  if (value === undefined) delete doc.model;
  else doc.model = value;
  writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`);
}

test("the plan runs opencode --standalone with the user's args, pins a named profile's home and database over the scrubbed shell; the default keeps the shell's own exports and drops one naming a home of ours", () => {
  dir = isolateProxyHome("copilot-opencode-launch-");
  delete process.env[OPENCODE_CONFIG_DIR_ENV];
  delete process.env[OPENCODE_DB_ENV];
  try {
    const home = opencodeProfileHome(WORK);
    stage(home, WORK, ["claude-haiku-5.5"], "gho_w");
    const plan = opencodeLaunch.plan({
      profile: WORK,
      mode: "direct",
      relaxed: false,
      args: ["run", "hi"],
    });
    expect(plan.command).toBe("opencode");
    expect(plan.args).toEqual(["--standalone", "run", "hi"]);
    expect(plan.env).toEqual({
      [OPENCODE_CONFIG_DIR_ENV]: home,
      [OPENCODE_DB_ENV]: opencodeDbPath(WORK),
    });
    // The child the launcher composes (childEnv over the plan's env and scrub) carries none of the
    // shell's OpenCode overrides: a config override, a client override (which would move the
    // User-Agent off the `/cli` the identity was resolved under), a home of the shell's own.
    process.env.OPENCODE_CONFIG = "/elsewhere/opencode.json";
    process.env.OPENCODE_CLIENT = "desktop";
    process.env[OPENCODE_CONFIG_DIR_ENV] = "/elsewhere";
    const child = childEnv({ extra: plan.env, omit: (key) => plan.scrub.includes(key) });
    expect(child.OPENCODE_CONFIG).toBeUndefined();
    expect(child.OPENCODE_CLIENT).toBeUndefined();
    expect(child[OPENCODE_CONFIG_DIR_ENV]).toBe(home);
    delete process.env.OPENCODE_CONFIG;
    delete process.env.OPENCODE_CLIENT;
    delete process.env[OPENCODE_CONFIG_DIR_ENV];
    expect(
      opencodeLaunch.plan({ profile: WORK, mode: "direct", relaxed: true, args: [] }).args,
    ).toEqual(["--standalone", "--auto"]);

    // The default: its own config dir (the suite's), nothing set when the shell exports nothing;
    // the shell's own exports re-set after the scrub; one naming a named home of ours dropped.
    stage(opencodeConfigDir(null), null, ["claude-haiku-5.5"], "gho_d");
    expect(launchOpencodeEnv(null, PLAIN).env).toEqual({});
    process.env[OPENCODE_CONFIG_DIR_ENV] = opencodeConfigDir(null);
    process.env[OPENCODE_DB_ENV] = join(dir, "mine.db");
    expect(launchOpencodeEnv(null, PLAIN).env).toEqual({
      [OPENCODE_CONFIG_DIR_ENV]: opencodeConfigDir(null),
      [OPENCODE_DB_ENV]: join(dir, "mine.db"),
    });
    process.env[OPENCODE_CONFIG_DIR_ENV] = home;
    process.env[OPENCODE_DB_ENV] = opencodeDbPath(WORK);
    expect(launchOpencodeEnv(null, PLAIN).env).toEqual({});
  } finally {
    restoreEnv();
    dir = removeDir(dir);
  }
});

test("a start refuses by name: no wiring, an empty picker, a wired config with its key file gone, a selection that is not ours, a -m outside the entry or on another provider, a file the readers refuse, each naming the repair", () => {
  dir = isolateProxyHome("copilot-opencode-launch-");
  delete process.env[OPENCODE_CONFIG_DIR_ENV];
  delete process.env[OPENCODE_DB_ENV];
  try {
    const home = opencodeProfileHome(WORK);
    const sync = "agent profile work sync --opencode";
    let message = refusal(WORK);
    expect(message).toContain("profile 'work' has no OpenCode wiring yet.");
    expect(message).toContain(sync);

    // A key file beside no model: the empty picker, with the key as the alternative.
    stage(home, WORK, [], "gho_w");
    message = refusal(WORK);
    expect(message).toContain("profile 'work''s OpenCode picker is empty.");
    expect(message).toContain(sync);
    expect(message).toContain("opencode.models");

    // A config wired to Copilot whose key file is gone: OpenCode would send no credential.
    stage(home, WORK, ["claude-haiku-5.5"], "gho_w");
    rmSync(opencodeKeyPath(WORK));
    message = refusal(WORK);
    expect(message).toContain("profile 'work''s OpenCode key file is missing.");
    expect(message).toContain(opencodeKeyPath(WORK));

    // The user's own selection: OpenCode would answer through their provider and pass for Copilot.
    stage(home, WORK, ["claude-haiku-5.5"], "gho_w");
    setModel(home, "anthropic/claude-x");
    message = refusal(WORK);
    expect(message).toContain("profile 'work''s OpenCode selection is not copilot-env's.");
    expect(message).toContain("names a provider copilot-env does not manage");
    expect(message).toContain(sync);
    // A `model` of another shape is the user's and starts through the entry's first model.
    setModel(home, { providerID: "anthropic", model: "claude-x" });
    expect(launchOpencodeEnv(WORK, PLAIN).model).toBe("claude-haiku-5.5");
    setModel(home, "copilot-env/claude-haiku-5.5");

    // A -m on another provider is refused before the file is read; one naming an id the entry
    // does not list, by the entry; one the entry lists wins over the file's selection.
    message = refusal(WORK, { ...PLAIN, args: ["run", "-m", "anthropic/claude-x", "hi"] });
    expect(message).toContain("would answer through anthropic/claude-x, not Copilot.");
    message = refusal(WORK, { ...PLAIN, args: ["--model=copilot-env/gone"] });
    expect(message).toContain("`-m copilot-env/gone` names no model of the managed entry");
    stage(home, WORK, ["claude-haiku-5.5", "gpt-4o-mini"], "gho_w");
    expect(
      launchOpencodeEnv(WORK, { ...PLAIN, args: ["-m", "copilot-env/gpt-4o-mini"] }).model,
    ).toBe("gpt-4o-mini");
    expect(
      launchOpencodeEnv(WORK, {
        ...PLAIN,
        args: ["-m", "copilot-env/gpt-4o-mini", "--model", "copilot-env/gpt-4o-mini"],
      }).model,
    ).toBe("claude-haiku-5.5");
    // A `--` ends the flags: what follows is OpenCode's own text, never a model.
    expect(launchOpencodeEnv(WORK, { ...PLAIN, args: ["--", "-m", "anthropic/x"] }).model).toBe(
      "claude-haiku-5.5",
    );

    // A file the readers refuse says so, and claims nothing about where OpenCode would answer.
    writeFileSync(
      opencodeConfigPath(home),
      '{ // mine\n  "model": "copilot-env/claude-haiku-5.5" }',
    );
    message = refusal(WORK);
    expect(message).toContain("profile 'work''s OpenCode wiring cannot be read.");
    expect(message).toContain("not JSON");
    expect(message).not.toContain("another provider");
  } finally {
    restoreEnv();
    dir = removeDir(dir);
  }
});

// OpenCode 2.5.1's lexer (Effect CLI) is the contract the start reads the model flag by: a token
// split at its first `=`, a short group's last letter taking the value, `--` ending the flags, an
// empty value no override, a repeated flag or a missing value its own error after the launch. What
// would drift silently: the start approving a model OpenCode would not run, or refusing one it would.
test("the model flag is read as OpenCode's lexer reads it: every spelling names the model, an attachment never does, an empty value is no override, a repeated flag or a missing value approves nothing", () => {
  dir = isolateProxyHome("copilot-opencode-launch-flag-");
  delete process.env[OPENCODE_CONFIG_DIR_ENV];
  delete process.env[OPENCODE_DB_ENV];
  try {
    const home = opencodeProfileHome(WORK);
    stage(home, WORK, ["claude-haiku-5.5", "gpt-4o-mini"], "gho_w");
    const named = (args: string[]): string => launchOpencodeEnv(WORK, { ...PLAIN, args }).model;
    expect(named(["-m=copilot-env/gpt-4o-mini"])).toBe("gpt-4o-mini");
    expect(named(["--m", "copilot-env/gpt-4o-mini"])).toBe("gpt-4o-mini");
    expect(named(["run", "-cm=copilot-env/gpt-4o-mini", "hi"])).toBe("gpt-4o-mini");
    expect(named(["run", "-cm", "copilot-env/gpt-4o-mini", "hi"])).toBe("gpt-4o-mini");
    expect(named(["run", "-f=notes.md", "hi"])).toBe("claude-haiku-5.5");
    expect(named(["run", "hi", "-m"])).toBe("claude-haiku-5.5");
    expect(named(["run", "-m", "--", "hi"])).toBe("claude-haiku-5.5");
    // An empty value is no override (OpenCode takes it so): the configured default runs; a group
    // naming the model twice (`-mm=`) approves nothing, like a repeated flag.
    expect(named(["run", "--model=", "hi"])).toBe("claude-haiku-5.5");
    expect(named(["run", "-m", "", "hi"])).toBe("claude-haiku-5.5");
    expect(named(["run", "-mm=copilot-env/gpt-4o-mini", "hi"])).toBe("claude-haiku-5.5");
    // Occurrences are counted across every form before an empty value reads as no override: an
    // empty one beside a full one, or a `-mmc` group (m, m, c) beside a full one, approve nothing.
    expect(named(["run", "--model=", "-m", "copilot-env/gpt-4o-mini", "hi"])).toBe(
      "claude-haiku-5.5",
    );
    expect(named(["run", "-mmc", "-m", "copilot-env/gpt-4o-mini", "hi"])).toBe("claude-haiku-5.5");
  } finally {
    restoreEnv();
    dir = removeDir(dir);
  }
});

// What would drift silently: a Direct entry launched under a slot that moved to the proxy, or a
// model whose base left this profile's route started as if it were ours.
test("the chosen model is judged against the profile: a base off this profile's route is refused by that model, and an entry off the recorded mode is refused with the sync", () => {
  dir = isolateProxyHome("copilot-opencode-launch-");
  delete process.env[OPENCODE_CONFIG_DIR_ENV];
  delete process.env[OPENCODE_DB_ENV];
  try {
    const home = opencodeProfileHome(WORK);
    stage(home, WORK, ["claude-haiku-5.5", "gpt-4o-mini"], "gho_w");
    const configPath = opencodeConfigPath(home);
    // A model re-pointed at a gateway's base (neither a Copilot host nor the daemon): judged by
    // ITS base while the selection's model still launches.
    writeFileSync(
      configPath,
      readFileSync(configPath, "utf8").replace(
        '"gpt-4o-mini": {}',
        '"gpt-4o-mini": { "settings": { "baseURL": "https://gateway.example/api/v2" } }',
      ),
    );
    expect(launchOpencodeEnv(WORK, PLAIN).model).toBe("claude-haiku-5.5");
    let message = refusal(WORK, { ...PLAIN, args: ["-m", "copilot-env/gpt-4o-mini"] });
    expect(message).toContain("profile 'work''s OpenCode selection is not copilot-env's.");
    expect(message).toContain("settings.baseURL is neither a Copilot host nor the daemon");

    // Direct entries under a slot that records the proxy: an interrupted move, refused with the sync.
    message = refusal(WORK, { ...PLAIN, recordedMode: "proxy" });
    expect(message).toContain(
      "profile 'work''s OpenCode wiring is out of step with its recorded mode.",
    );
    expect(message).toContain("the managed entry posts direct, the profile records proxy");
    expect(message).toContain("agent profile work sync --opencode");
    expect(launchOpencodeEnv(WORK, { ...PLAIN, recordedMode: "direct" }).model).toBe(
      "claude-haiku-5.5",
    );
  } finally {
    restoreEnv();
    dir = removeDir(dir);
  }
});

// OpenCode 2.5.1's `run --format json` prints one event per line: `text` events carry the answer
// under part.text, an `error` event the failure (exit 1), as observed 2026-12-10.
test("the live launch pins the judged model through --standalone run --format json, leaves the project config out, and is answered by a text event alone, never by an error event or silence", () => {
  const live = opencodeLiveLaunch({
    env: { [OPENCODE_CONFIG_DIR_ENV]: "/home/user/.config/opencode" },
    model: "claude-haiku-5.5",
  });
  expect(live.args).toEqual([
    "--standalone",
    "run",
    "--format",
    "json",
    "-m",
    "copilot-env/claude-haiku-5.5",
    "Reply with the single word OK.",
  ]);
  expect(live.env).toEqual({
    [OPENCODE_CONFIG_DIR_ENV]: "/home/user/.config/opencode",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  });
  expect(live.omitEnv).toContain("OPENCODE_CONFIG");
  expect(live.omitEnv).toContain(OPENCODE_DB_ENV);
  const step = '{"type":"step_start","sessionID":"ses_x","part":{"type":"step-start"}}\n';
  const textEvent = '{"type":"text","sessionID":"ses_x","part":{"type":"text","text":"OK"}}\n';
  const empty = '{"type":"text","sessionID":"ses_x","part":{"type":"text","text":"  "}}\n';
  const error =
    '{"type":"error","sessionID":"ses_x","error":{"type":"provider.auth","status":401}}\n';
  expect(live.answered(step + textEvent)).toBe(true);
  expect(live.answered(step + empty)).toBe(false);
  expect(live.answered(step + error)).toBe(false);
  expect(live.answered(step + textEvent + error)).toBe(false);
  expect(live.answered("")).toBe(false);
});
