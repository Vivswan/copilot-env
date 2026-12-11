// The rendering carries the one variable grok's tables name, and the directives `agent profile
// env` prints decide what reaches grok from a shell: the stored value under a wiring the start
// would take, every other steering variable cleared; nothing of ours, said on stderr, over an
// empty picker; a clear of our own variable and of a GROK_HOME naming one of our homes otherwise.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readGrokEnv } from "../../../src/harness/grok/env.ts";
import { grokHarness } from "../../../src/harness/grok/harness.ts";
import {
  GROK_HOME_ENV,
  grokConfigPath,
  grokEnvPath,
  grokProfileHome,
} from "../../../src/harness/grok/paths.ts";
import { type Profile, parseProfileName } from "../../../src/store/profile.ts";
import { envSnapshot, isolateProxyHome } from "../../helpers/env.ts";
import { captureChannels } from "../../helpers/output.ts";
import { expect, removeDir, test } from "../../helpers/testing.ts";

const restoreEnv = envSnapshot(["XAI_API_KEY", "GROK_CONFIG_PATH", "GROK_DEFAULT_MODEL"]);
let dir = "";

const WORK = parseProfileName("work");

/** The rendering file as the writer stores it, by hand. */
function writeEnvFile(profile: Profile, content: string): void {
  const path = grokEnvPath(profile);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

/** One Direct table per id with the roles on the first, by hand, in `home`. */
function writeConfig(home: string, models: string[]): void {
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
}

test("the rendering reads back three-way: absent, a rendering, malformed (an empty value or foreign JSON), unreadable", () => {
  dir = isolateProxyHome("copilot-grok-env-");
  try {
    expect(readGrokEnv(null)).toEqual({ kind: "absent" });
    writeEnvFile(null, '{"COPILOT_ENV_GROK_API_KEY": "gho_example"}\n');
    expect(readGrokEnv(null)).toEqual({
      kind: "env",
      env: { COPILOT_ENV_GROK_API_KEY: "gho_example" },
    });
    writeEnvFile(null, '{"COPILOT_ENV_GROK_API_KEY": ""}\n');
    expect(readGrokEnv(null)).toEqual({ kind: "malformed" });
    writeEnvFile(null, '{"other": 1}\n');
    expect(readGrokEnv(null)).toEqual({ kind: "malformed" });
    writeEnvFile(null, "{broken");
    expect(readGrokEnv(null)).toEqual({ kind: "malformed" });
    mkdirSync(grokEnvPath(WORK), { recursive: true });
    expect(readGrokEnv(WORK)).toEqual({ kind: "unreadable" });
  } finally {
    restoreEnv();
    dir = removeDir(dir);
  }
});

// What would drift silently: a wired shell's own grok start (an editor's `grok agent stdio`) with
// grok's auto-updater on, which re-links `agent` over copilot-env's own command on 1.0.106.
test("the directives: a wired profile exports its value, turns grok's auto-updater off, and clears every other steering variable; an empty picker or a refused override exports nothing of ours; unwired, ours are cleared quietly", async () => {
  dir = isolateProxyHome("copilot-grok-env-");
  delete process.env[GROK_HOME_ENV];
  delete process.env.COPILOT_ENV_GROK_API_KEY;
  delete process.env.GROK_DEFAULT_MODEL;
  try {
    const env = grokHarness().env;
    expect(env(null)).toEqual({ [GROK_HOME_ENV]: null, COPILOT_ENV_GROK_API_KEY: null });
    // A shell carrying one of our named homes (a `./` spelling included), or our variable, is
    // cleared; another GROK_HOME is the user's.
    process.env[GROK_HOME_ENV] = join(grokProfileHome(WORK), "..", ".", "work");
    process.env.COPILOT_ENV_GROK_API_KEY = "stale";
    expect(env(null)).toEqual({
      [GROK_HOME_ENV]: { unset: true },
      COPILOT_ENV_GROK_API_KEY: { unset: true },
    });
    process.env[GROK_HOME_ENV] = join(dir, "elsewhere");
    expect(env(null)[GROK_HOME_ENV]).toBeNull();
    delete process.env[GROK_HOME_ENV];
    delete process.env.COPILOT_ENV_GROK_API_KEY;

    // Wired: the value, and every variable the start scrubs cleared, so a bare `grok` after the
    // eval runs what `gk` runs; the default exports no home of its own.
    const plain = join(process.env.HOME ?? "", ".grok");
    writeConfig(plain, ["claude-haiku-5.5"]);
    writeEnvFile(null, '{"COPILOT_ENV_GROK_API_KEY": "gho_x"}\n');
    const wired = env(null);
    expect(wired[GROK_HOME_ENV]).toBeNull();
    expect(wired.COPILOT_ENV_GROK_API_KEY).toEqual({ value: "gho_x" });
    expect(wired.XAI_API_KEY).toEqual({ unset: true });
    expect(wired.GROK_CONFIG_PATH).toEqual({ unset: true });
    expect(wired.GROK_DISABLE_AUTOUPDATER).toEqual({ value: "1" });
    // The shell's GROK_DEFAULT_MODEL is judged as the start judges it: outside the picker, nothing
    // of ours is handed out (grok would answer through its own sign-in with our credential beside
    // it), and the start's reason is said on stderr.
    process.env.GROK_DEFAULT_MODEL = "grok-4.6";
    let refused: Record<string, unknown> = {};
    const why = await captureChannels(() => {
      refused = env(null);
    });
    expect(refused).toEqual({ [GROK_HOME_ENV]: null, COPILOT_ENV_GROK_API_KEY: null });
    expect(why.stderr).toContain("would answer through grok-4.6, not Copilot.");
    expect(why.stdout).toBe("");
    process.env.GROK_DEFAULT_MODEL = "claude-haiku-5.5";
    expect(env(null).COPILOT_ENV_GROK_API_KEY).toEqual({ value: "gho_x" });
    delete process.env.GROK_DEFAULT_MODEL;
    // A named profile exports its home with the value.
    writeConfig(grokProfileHome(WORK), ["claude-haiku-5.5"]);
    writeEnvFile(WORK, '{"COPILOT_ENV_GROK_API_KEY": "gho_w"}\n');
    expect(env(WORK)).toMatchObject({
      [GROK_HOME_ENV]: { value: grokProfileHome(WORK) },
      COPILOT_ENV_GROK_API_KEY: { value: "gho_w" },
      GROK_DISABLE_AUTOUPDATER: { value: "1" },
    });

    // An empty picker (a rendering beside no table) exports nothing and says so on stderr.
    writeConfig(plain, []);
    let directives: Record<string, unknown> = {};
    const said = await captureChannels(() => {
      directives = env(null);
    });
    expect(directives).toEqual({ [GROK_HOME_ENV]: null, COPILOT_ENV_GROK_API_KEY: null });
    expect(said.stderr).toContain("the Grok picker is empty");
    expect(said.stderr).toContain("agent profile sync --grok");
    expect(said.stdout).toBe("");
  } finally {
    restoreEnv();
    dir = removeDir(dir);
  }
});

// What would drift silently: a base_url's raw text (a credential in its query) in the check
// report, or a config the readers refuse clearing the shell silently.
test("the check report shows a base_url by host and path alone, and a config the readers refuse says the launch's reason while handing out nothing of ours", async () => {
  dir = isolateProxyHome("copilot-grok-env-");
  delete process.env[GROK_HOME_ENV];
  delete process.env.COPILOT_ENV_GROK_API_KEY;
  delete process.env.GROK_DEFAULT_MODEL;
  try {
    const env = grokHarness().env;
    const plain = join(process.env.HOME ?? "", ".grok");
    writeConfig(plain, ["claude-haiku-5.5"]);
    writeEnvFile(null, '{"COPILOT_ENV_GROK_API_KEY": "gho_x"}\n');
    let refused: Record<string, unknown> = {};
    // The check report prints a base_url by host and path alone: a credential in its query never
    // reaches the line (the report's one URL printer).
    writeFileSync(
      grokConfigPath(plain),
      readFileSync(grokConfigPath(plain), "utf8").replace(
        'base_url = "https://api.githubcopilot.com"',
        'base_url = "http://127.0.0.1:4141/v1?api-key=SECRET-VALUE"',
      ),
    );
    const report = await captureChannels(() => grokHarness().adapter.check());
    // The check leaves its provider-mode exit code on the process; the runner must not inherit it.
    process.exitCode = 0;
    expect(report.stdout).toContain("base_url: http://127.0.0.1:4141/v1");
    expect(report.all).not.toContain("SECRET-VALUE");
    // A config the readers refuse: the launch's reason is said here too, nothing of ours handed out.
    writeFileSync(grokConfigPath(plain), "[model.x\nbroken");
    const unreadable = await captureChannels(() => {
      refused = env(null);
    });
    expect(refused).toEqual({ [GROK_HOME_ENV]: null, COPILOT_ENV_GROK_API_KEY: null });
    expect(unreadable.stderr).toContain("Grok wiring cannot be read.");
    writeConfig(plain, ["claude-haiku-5.5"]);
  } finally {
    restoreEnv();
    dir = removeDir(dir);
  }
});
