import { afterEach } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runEnv } from "../../../src/commands/run/env.ts";
import { directHelperCommand, proxyHelperCommand } from "../../../src/harness/claude/config.ts";
import { codexHostDriftLine, getHostLocalCodexHome } from "../../../src/harness/codex/host_farm.ts";
import { childEnv } from "../../../src/lib/os/command.ts";
import { CI_PS_DOCUMENTS_DIR_ENV, CI_RC_DIR_ENV } from "../../../src/shell/integration.ts";
import { CopilotEnvConfig } from "../../../src/store/env_config.ts";
import { CopilotEnvState } from "../../../src/store/env_state.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import {
  claudeSettingsJson,
  writeClaudeSettings,
  writeGrokWiring,
  writeRunState,
} from "../../helpers/agent_files.ts";
import { envSnapshot, MANAGED_SHELL_EXPORTS } from "../../helpers/env.ts";
import { captureChannelsSync } from "../../helpers/output.ts";
import {
  CHILD_VALUES,
  childValuesEnv,
  importSpecifier,
  ROOT,
  runCli,
  runSync,
} from "../../helpers/run.ts";
import { expect, removeDir, tempDir, test } from "../../helpers/testing.ts";

const restoreEnv = envSnapshot(["GROK_DEFAULT_MODEL"]);
let dir = "";

// The farm needs POSIX symlinks and the `codex.host` key always reads off on Windows, so the export tests skip there.
const skipWin = test.skipIf(process.platform === "win32");

afterEach(() => {
  restoreEnv();
});

/** Everything `run` writes to stderr (the one place `agent profile env` may talk). */
function stderrDuring(run: () => void): string {
  return captureChannelsSync(run).stderr;
}

function envLines(profile?: string, format: "posix" | "powershell" = "posix"): string[] {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    runEnv({ format, profile });
  } finally {
    console.log = orig;
  }
  return lines;
}

function isolate(): string {
  dir = removeDir(dir);
  dir = tempDir("copilot-env-cmd-");
  // Both spellings of the home: userHomeDir reads USERPROFILE on Windows, so grok's default home
  // (`~/.grok`) follows it there.
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  process.env.COPILOT_API_HOME = join(dir, "gw"); // empty state -> no host CODEX_HOME
  // `agent profile env` emits or clears the managed exports by their CURRENT values, so every one
  // starts unset, or the runner's own wiring (an agy gateway, a grok key) adds lines.
  for (const name of MANAGED_SHELL_EXPORTS) delete process.env[name];
  const claudeHome = join(dir, ".claude");
  mkdirSync(claudeHome, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = claudeHome;
  return claudeHome;
}

// In production `agent profile env` is always a fresh process spawned by the shell wrapper, so these cases
// run runEnv the same way: a child whose spawn environment carries the isolated homes.
function childEnvLines(env: Record<string, string>, profile?: string): string[] {
  const script = `import{runEnv}from${importSpecifier(
    join(ROOT, "src/commands/run/env.ts"),
  )};runEnv(${CHILD_VALUES});`;
  const result = runSync(process.execPath, ["-e", script], {
    env: { ...env, ...childValuesEnv({ format: "posix", profile: profile }) },
  });
  if (result.exitCode !== 0) throw new Error(`child env failed: ${result.stderr}`);
  return result.stdout.split("\n").filter((l) => l.length > 0);
}

/** A child's WHOLE env: this process's minus the managed exports, the isolated homes on top. */
function childBaseEnv(): Record<string, string> {
  const claudeHome = join(dir, ".claude");
  mkdirSync(claudeHome, { recursive: true });
  return childEnv({
    omit: (upper) => MANAGED_SHELL_EXPORTS.includes(upper),
    extra: {
      HOME: dir,
      USERPROFILE: dir,
      // The suite floor redirects rc lookups away from every real home; this child wants them under
      // ITS home, so both seams (POSIX rc and Windows PS-Documents) point there explicitly.
      [CI_RC_DIR_ENV]: dir,
      [CI_PS_DOCUMENTS_DIR_ENV]: join(dir, "Documents"),
      COPILOT_API_HOME: join(dir, "gw"),
      CLAUDE_CONFIG_DIR: claudeHome,
    },
  });
}

function writeClaude(home: string, apiKeyHelper: string, baseUrl: string): void {
  writeClaudeSettings(home, { apiKeyHelper, baseUrl });
  // The default slot's recorded mode is what `agent profile env` renders from; the file is an output.
  new CopilotEnvState().recordDefaultMode(
    apiKeyHelper === proxyHelperCommand() ? "proxy" : "direct",
  );
}

// --- ANTHROPIC_BASE_URL: the default Claude wiring against the shell's current export ---------

test("env exports the proxy URL for a proxy-wired Claude and clears a stale local one for a direct-wired Claude", () => {
  const cases: { name: string; mode: "proxy" | "direct"; current?: string; lines: string[] }[] = [
    {
      // The Claude writer emits http://127.0.0.1:<port>, not localhost, so the agent reaches the
      // IPv4 proxy on Windows; isLocalProxyUrl must accept the production shape.
      name: "proxy exports 127.0.0.1",
      mode: "proxy",
      lines: ["export ANTHROPIC_BASE_URL='http://127.0.0.1:4141'"],
    },
    {
      name: "direct clears a stale 127.0.0.1",
      mode: "direct",
      current: "http://127.0.0.1:4141",
      lines: ["unset ANTHROPIC_BASE_URL"],
    },
    {
      name: "direct clears a stale localhost",
      mode: "direct",
      current: "http://localhost:4141",
      lines: ["unset ANTHROPIC_BASE_URL"],
    },
  ];
  for (const c of cases) {
    const home = isolate();
    if (c.mode === "proxy") writeClaude(home, proxyHelperCommand(), "http://127.0.0.1:4141");
    else writeClaude(home, directHelperCommand(), "https://api.githubcopilot.com");
    if (c.current !== undefined) process.env.ANTHROPIC_BASE_URL = c.current;
    expect(envLines(), c.name).toEqual(c.lines);
  }
});

// What would drift silently: `agent profile env` exporting a variable, or defining a launcher,
// for an agent `<id>.enabled` switched off.
test("env leaves an agent that is off out: none of its directives and no launcher for it, both back once it is on", () => {
  const home = isolate();
  writeClaude(home, proxyHelperCommand(), "http://127.0.0.1:4141");
  const config = new CopilotEnvConfig();
  config.set({ "shell.launchers": true, "claude.enabled": false });
  const off = envLines();
  expect(off.some((line) => line.includes("ANTHROPIC_BASE_URL"))).toBe(false);
  expect(off.some((line) => line.includes("cl()"))).toBe(false);
  expect(off.some((line) => line.includes("cx()"))).toBe(true);
  config.set({ "claude.enabled": true });
  const on = envLines();
  expect(on).toContain("export ANTHROPIC_BASE_URL='http://127.0.0.1:4141'");
  expect(on.some((line) => line.includes("cl()"))).toBe(true);
});

// --- CODEX_HOME: the `codex-home` path and the `codex-host` farm ---------------------------

test("env exports a `codex-home` path on every platform, quietly, and never unsets a CODEX_HOME the user pointed elsewhere", () => {
  isolate();
  process.env.CODEX_HOME = join(dir, "my-own-codex"); // not the host farm path
  expect(envLines().some((l) => l.includes("CODEX_HOME"))).toBe(false);
  delete process.env.CODEX_HOME;
  const root = join(dir, "explicit-root");
  new CopilotEnvConfig().set({ "codex.home": root });
  expect(stderrDuring(() => expect(envLines()).toEqual([`export CODEX_HOME='${root}'`]))).toBe("");
});

/** The farm on disk: none, the directory alone, a blank config.toml, or a wired one. */
type Farm = "none" | "dir" | "empty" | "built";

function layFarm(hostHome: string, farm: Farm): void {
  if (farm === "none") return;
  mkdirSync(hostHome, { recursive: true });
  if (farm === "empty") writeFileSync(join(hostHome, "config.toml"), "");
  if (farm === "built") {
    writeFileSync(join(hostHome, "config.toml"), 'model_provider = "copilot-env"\n');
  }
}

/** The drift line for a farm the key names but which is missing, as consola renders it (the
 *  backticks dropped). */
function missingFarmLine(hostHome: string): string {
  return codexHostDriftLine({ kind: "missing", hostHome }).replaceAll("`", "");
}

function unrecordedFarmLine(hostHome: string): string {
  return `no completed wiring pass is recorded for the per-host CODEX_HOME farm at ${hostHome}`;
}

/** One farm scenario: the keys, the farm on disk, and what `agent profile env` says of it. */
interface FarmCase {
  /** The states of the key, the farm and the shell, as the assertion messages name the row. */
  name: string;

  /** The keys set before the run; `root` sets `codex.home` to an explicit root the farm sits under. */
  config: { "codex.host"?: boolean; root?: boolean };

  /** What layFarm leaves at the host home before the run. */
  farm: Farm;

  /** The run-state record is what a successful wiring pass leaves; without it the farm is not active. */
  recorded: boolean;

  /** Whether the shell already carries OUR export of CODEX_HOME. */
  exported: boolean;

  /** The export lines expected on stdout, per host home. */
  stdout: (hostHome: string) => string[];

  /** The drift line expected on stderr, per host home; null: silent. */
  stderr: ((hostHome: string) => string) | null;
}

const FARM_CASES: FarmCase[] = [
  // The key is the switch: unset exports nothing even for an activated farm and clears OUR
  // spelling at once.
  {
    name: "key unset, farm active",
    config: {},
    farm: "built",
    recorded: true,
    exported: false,
    stdout: () => [],
    stderr: null,
  },
  {
    name: "key unset, farm active, shell exports it",
    config: {},
    farm: "built",
    recorded: true,
    exported: true,
    stdout: () => ["unset CODEX_HOME"],
    stderr: null,
  },
  {
    name: "key false, no farm, shell exports it",
    config: { "codex.host": false },
    farm: "none",
    recorded: false,
    exported: true,
    stdout: () => ["unset CODEX_HOME"],
    stderr: null,
  },
  {
    name: "key on, farm wired",
    config: { "codex.host": true },
    farm: "built",
    recorded: true,
    exported: false,
    stdout: (h) => [`export CODEX_HOME='${h}'`],
    stderr: null,
  },
  // Wired but not recorded (no managed write succeeded there yet), half-built, or gone: still
  // the home the key names, so the export stays and the drift is warned about.
  {
    name: "key on, farm wired, no wiring pass recorded",
    config: { "codex.host": true },
    farm: "built",
    recorded: false,
    exported: false,
    stdout: (h) => [`export CODEX_HOME='${h}'`],
    stderr: unrecordedFarmLine,
  },
  {
    name: "key on, blank config.toml",
    config: { "codex.host": true },
    farm: "empty",
    recorded: true,
    exported: false,
    stdout: (h) => [`export CODEX_HOME='${h}'`],
    stderr: missingFarmLine,
  },
  {
    name: "key on, directory without config.toml",
    config: { "codex.host": true },
    farm: "dir",
    recorded: true,
    exported: false,
    stdout: (h) => [`export CODEX_HOME='${h}'`],
    stderr: missingFarmLine,
  },
  {
    name: "key on, no farm",
    config: { "codex.host": true },
    farm: "none",
    recorded: false,
    exported: false,
    stdout: (h) => [`export CODEX_HOME='${h}'`],
    stderr: missingFarmLine,
  },
  {
    name: "key on, no farm, shell exports it",
    config: { "codex.host": true },
    farm: "none",
    recorded: false,
    exported: true,
    stdout: (h) => [`export CODEX_HOME='${h}'`],
    stderr: missingFarmLine,
  },
  // With a codex-home path the farm under the path is the subject: exported all the same
  // before it is built (the next `agent profile sync` builds it), quiet once it is.
  {
    name: "key on under a codex-home root, not built",
    config: { "codex.host": true, root: true },
    farm: "none",
    recorded: false,
    exported: false,
    stdout: (h) => [`export CODEX_HOME='${h}'`],
    stderr: missingFarmLine,
  },
  {
    name: "key on under a codex-home root, wired",
    config: { "codex.host": true, root: true },
    farm: "built",
    recorded: true,
    exported: false,
    stdout: (h) => [`export CODEX_HOME='${h}'`],
    stderr: null,
  },
];

skipWin(
  "env and the per-host farm: the codex-host key is the switch, the farm is the export's subject, and any drift is named beside the export, never swallowed",
  () => {
    for (const c of FARM_CASES) {
      isolate();
      const root = join(dir, "explicit-root");
      const { root: underRoot, ...keys } = c.config;
      new CopilotEnvConfig().set(underRoot === true ? { ...keys, "codex.home": root } : keys);
      const hostHome = getHostLocalCodexHome();
      if (underRoot === true) expect(hostHome.startsWith(`${root}/`), c.name).toBe(true);
      layFarm(hostHome, c.farm);
      writeRunState({ codexHome: c.recorded ? hostHome : null });
      if (c.exported) process.env.CODEX_HOME = hostHome;
      const stderr = stderrDuring(() => expect(envLines(), c.name).toEqual(c.stdout(hostHome)));
      // consola drops the backticks when it renders inline code, so both sides are compared
      // without them.
      if (c.stderr === null) expect(stderr, c.name).toBe("");
      else expect(stderr.replaceAll("`", ""), c.name).toContain(c.stderr(hostHome));
    }
  },
);

skipWin(
  "cli env with codex-host on but no farm exits 0 with ONLY the export on stdout (the eval contract); the warning rides on stderr",
  () => {
    isolate();
    new CopilotEnvConfig().set({ "codex.host": true });
    const proc = runCli(["profile", "env"], { env: { ...childBaseEnv(), CONSOLA_LEVEL: "5" } });
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout).toBe(`export CODEX_HOME='${getHostLocalCodexHome()}'\n`);
    expect(proc.stderr).toContain("codex.host is on but the per-host CODEX_HOME farm is missing");
  },
);

test("env emits the launcher functions only when the launchers config key is on, in each shell's own spelling, the POSIX one over an alias of its name", () => {
  // The wrappers eval these lines verbatim (agents.ps1 line by line inside a function, hence
  // global:), so the spellings are external contracts. PowerShell quotes the `--` because a bare
  // `--` token would be eaten. The POSIX line unaliases the name and defines the function in an
  // eval of its own: oh-my-zsh's git plugin aliases `gk`, and an alias expands into a definition
  // parsed by the same eval.
  isolate();
  expect(envLines()).toEqual([]); // default: opt-in, so nothing is defined
  new CopilotEnvConfig().set({ "shell.launchers": true });
  expect(envLines()).toEqual([
    "unalias 'ag' 2>/dev/null || true; eval 'ag() { agent profile launch agy -- \"$@\"; }'",
    "unalias 'cl' 2>/dev/null || true; eval 'cl() { agent profile launch claude -- \"$@\"; }'",
    "unalias 'co' 2>/dev/null || true; eval 'co() { agent profile launch copilot -- \"$@\"; }'",
    "unalias 'cx' 2>/dev/null || true; eval 'cx() { agent profile launch codex -- \"$@\"; }'",
    "unalias 'gk' 2>/dev/null || true; eval 'gk() { agent profile launch grok -- \"$@\"; }'",
    "unalias 'oc' 2>/dev/null || true; eval 'oc() { agent profile launch opencode -- \"$@\"; }'",
    "unalias 'agx' 2>/dev/null || true; eval 'agx() { agent profile launch agy --relaxed -- \"$@\"; }'",
    "unalias 'clx' 2>/dev/null || true; eval 'clx() { agent profile launch claude --relaxed -- \"$@\"; }'",
    "unalias 'cox' 2>/dev/null || true; eval 'cox() { agent profile launch copilot --relaxed -- \"$@\"; }'",
    "unalias 'cxx' 2>/dev/null || true; eval 'cxx() { agent profile launch codex --relaxed -- \"$@\"; }'",
    "unalias 'gkx' 2>/dev/null || true; eval 'gkx() { agent profile launch grok --relaxed -- \"$@\"; }'",
    "unalias 'ocx' 2>/dev/null || true; eval 'ocx() { agent profile launch opencode --relaxed -- \"$@\"; }'",
  ]);
  expect(envLines(undefined, "powershell")).toEqual([
    "function global:ag { agent profile launch agy '--' @args }",
    "function global:cl { agent profile launch claude '--' @args }",
    "function global:co { agent profile launch copilot '--' @args }",
    "function global:cx { agent profile launch codex '--' @args }",
    "function global:gk { agent profile launch grok '--' @args }",
    "function global:oc { agent profile launch opencode '--' @args }",
    "function global:agx { agent profile launch agy --relaxed '--' @args }",
    "function global:clx { agent profile launch claude --relaxed '--' @args }",
    "function global:cox { agent profile launch copilot --relaxed '--' @args }",
    "function global:cxx { agent profile launch codex --relaxed '--' @args }",
    "function global:gkx { agent profile launch grok --relaxed '--' @args }",
    "function global:ocx { agent profile launch opencode --relaxed '--' @args }",
  ]);
  new CopilotEnvConfig().set({ "shell.launchers": false });
  expect(envLines()).toEqual([]); // stored false stays off, same as unset
});

// --- grok: the auto-updater knob beside the credential -----------------------------------------

/** A Direct grok route on a synthetic Copilot host; the slot holds no pair, so any host is the route. */
const DIRECT_GROK = {
  mode: "direct",
  baseUrl: "https://copilot.example",
  integrationId: null,
} as const;

// What would drift silently: the line the shell wrapper evals for grok's auto-updater knob, in
// either syntax (with the updater on, grok 1.0.106's `grok agent stdio` re-links `agent` over
// copilot-env's own command), or that line printed with nothing of grok's wired.
test("a wired grok's env exports the auto-updater knob beside its credential, in each shell's own syntax; unwired, no knob line", () => {
  isolate();
  // The runner's own model override would be judged against the fixture's picker.
  delete process.env.GROK_DEFAULT_MODEL;
  const bare = captureChannelsSync(() => runEnv({ format: "posix" }));
  expect(bare.all).not.toContain("GROK_DISABLE_AUTOUPDATER");
  writeGrokWiring(join(dir, ".grok"), null, DIRECT_GROK, ["claude-haiku-5.5"], "gho_x");
  const posix = captureChannelsSync(() => runEnv({ format: "posix" }));
  expect(posix.stderr).toBe("");
  expect(posix.stdout).toContain("export COPILOT_ENV_GROK_API_KEY='gho_x'\n");
  expect(posix.stdout).toContain("export GROK_DISABLE_AUTOUPDATER='1'\n");
  const powershell = captureChannelsSync(() => runEnv({ format: "powershell" }));
  expect(powershell.stderr).toBe("");
  expect(powershell.stdout).toContain("$env:COPILOT_ENV_GROK_API_KEY = 'gho_x'\n");
  expect(powershell.stdout).toContain("$env:GROK_DISABLE_AUTOUPDATER = '1'\n");
});

// --- a named profile -----------------------------------------------------------

function seedProfile(
  claudeHome: string,
  name: string,
  mode: "direct" | "proxy",
  port: number,
): void {
  const profile = parseProfileName(name);
  new CopilotEnvState().commitProfile(profile, {
    credential: { kind: "stored", provider: "gh-token", token: "ghp_seed" },
    mode,
  });
  writeRunState({ port }, profile);
  const helper = mode === "proxy" ? proxyHelperCommand(profile) : directHelperCommand(profile);
  const baseUrl = mode === "proxy" ? `http://127.0.0.1:${port}` : "https://api.githubcopilot.com";
  writeFileSync(
    join(claudeHome, `settings-${name}.json`),
    claudeSettingsJson({ apiKeyHelper: helper, baseUrl }),
  );
}

test("a named profile's env renders the profile's OWN settings file and port; with no name the default wiring, profiles present or not", () => {
  const cases: {
    name: string;
    seed: "proxy" | "direct" | null;
    profile?: string;
    current?: string;
    lines: string[];
  }[] = [
    // A child with an isolated HOME keeps the machine's own launcher wiring out of the scan.
    {
      name: "no flag, no profiles",
      seed: null,
      lines: ["export ANTHROPIC_BASE_URL='http://127.0.0.1:4141'"],
    },
    {
      name: "no flag, a profile present",
      seed: "proxy",
      lines: ["export ANTHROPIC_BASE_URL='http://127.0.0.1:4141'"],
    },
    // The default wiring sits on a DIFFERENT port, so the answer can only come from settings-work.json.
    {
      name: "a named proxy profile",
      seed: "proxy",
      profile: "work",
      lines: ["export ANTHROPIC_BASE_URL='http://127.0.0.1:4242'"],
    },
    // The default stays PROXY-wired: a direct profile must not inherit its export.
    {
      name: "a named direct profile clears its stale local URL",
      seed: "direct",
      profile: "work",
      current: "http://127.0.0.1:4242",
      lines: ["unset ANTHROPIC_BASE_URL"],
    },
  ];
  for (const c of cases) {
    const home = isolate();
    writeClaude(home, proxyHelperCommand(), "http://127.0.0.1:4141");
    if (c.seed !== null) seedProfile(home, "work", c.seed, 4242);
    const env =
      c.current === undefined
        ? childBaseEnv()
        : { ...childBaseEnv(), ANTHROPIC_BASE_URL: c.current };
    expect(childEnvLines(env, c.profile), c.name).toEqual(c.lines);
  }
});

test("profile env with an unknown name hard-fails naming the known profiles, and the CLI exits 1 with an EMPTY stdout (the eval contract)", () => {
  const home = isolate();
  expect(() => envLines("nope")).toThrow("no such profile 'nope'.\n  no profiles exist");
  const proc = runCli(["profile", "nope", "env"], {
    env: { ...childBaseEnv(), CONSOLA_LEVEL: "5" },
  });
  expect(proc.exitCode).toBe(1);
  // NOTHING may reach stdout: the shell wrapper evals it verbatim.
  expect(proc.stdout).toBe("");
  expect(proc.stderr).toContain("no such profile 'nope'");
  seedProfile(home, "work", "proxy", 4242);
  expect(() => envLines("nope")).toThrow("no such profile 'nope'.\n  known profiles: work");
});
