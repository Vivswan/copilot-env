import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { directHelperCommand, proxyHelperCommand } from "../../src/harness/claude/config.ts";
import { must } from "../../src/lib/errors/assert.ts";
import type { Fetch } from "../../src/lib/net/fetch.ts";
import { getSanitizedHostname } from "../../src/lib/os/hostname.ts";
import {
  CI_PS_DOCUMENTS_DIR_ENV,
  CI_RC_DIR_ENV,
  MARKER as SHELL_MARKER,
} from "../../src/shell/integration.ts";
import { CONFIG_REGISTRY } from "../../src/store/config_registry.ts";
import { USAGE_INDEX_DIR_NAME } from "../../src/store/paths.ts";
import { PROFILE_VERBS } from "../../src/store/profile.ts";
import type { CostRuntime } from "../../src/usage/cost.ts";
import { loadPricing } from "../../src/usage/pricing.ts";
import { writeClaudeSettings, writeCodexConfigToml } from "../helpers/agent_files.ts";
import { agentHomeEnv } from "../helpers/env.ts";
import { runCli } from "../helpers/run.ts";
import { expect, tempDir, test } from "../helpers/testing.ts";

// HOME/USERPROFILE are isolated too: the codex host-farm and shell probes resolve through the home
// directory, so a developer machine with a built farm or a wired rc file would leak into the
// reports. The port pin (4199) keeps a real proxy on 4141 out of the picture.
function isolatedEnv(extra: Record<string, string> = {}): Record<string, string> {
  const home = tempDir("copilot-health-");
  writeFileSync(join(home, "state.json"), JSON.stringify({ global: { "daemon.port": 4199 } }));
  // Every agent home pointed at THIS home: the suite-wide sandbox always sets them, so
  // inheriting would send the child's agent state outside the home built for it.
  return { ...process.env, CONSOLA_LEVEL: "5", ...agentHomeEnv(home), ...extra };
}

function isolatedProxyEnv(extra: Record<string, string> = {}): {
  env: Record<string, string>;
  codexHome: string;
} {
  const root = tempDir("copilot-health-proxy-");
  const codexHome = join(root, ".codex");
  // The writer emits 127.0.0.1 (not localhost) so the agent reaches the IPv4 proxy on Windows; the
  // matcher accepts both spellings (the codex --check case below uses localhost).
  writeCodexConfigToml(codexHome, {
    baseUrl: "http://127.0.0.1:4199/v1",
    envKey: "OPENAI_API_KEY",
  });
  writeFileSync(join(codexHome, ".env"), "OPENAI_API_KEY=test-key\n");
  return { env: isolatedEnv({ CODEX_HOME: codexHome, ...extra }), codexHome };
}

// Help screens are read-only and deterministic and a cold spawn is expensive, so each argv is spawned once and shared.
const HELP_CACHE = new Map<string, { exitCode: number | null; stdout: string; output: string }>();

// What would drift silently: a command registration that reads the preference store strictly, so
// an unreadable state.json kills every command before parsing (seen twice while the launcher list
// moved into the store: `agent --help` exited 1 with the store's read error).
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "`agent --help` and `agent --version` run with an unreadable state.json: registration reads no store",
  () => {
    const home = tempDir("copilot-help-unreadable-");
    const stateFile = join(home, "state.json");
    writeFileSync(stateFile, "{}");
    const env = { ...process.env, CONSOLA_LEVEL: "5", ...agentHomeEnv(home) };
    chmodSync(stateFile, 0o000);
    try {
      for (const args of [["--help"], ["--version"]]) {
        const proc = runCli(args, { env });
        expect([proc.exitCode, proc.stderr], args.join(" ")).toEqual([0, ""]);
      }
      expect(runCli(["--help"], { env }).stdout).toContain("Usage: agent");
    } finally {
      chmodSync(stateFile, 0o600);
    }
  },
);

function helpScreen(...args: string[]): {
  exitCode: number | null;
  stdout: string;
  output: string;
} {
  const key = args.join(" ");
  const cached = HELP_CACHE.get(key);
  if (cached) return cached;
  const proc = runCli([...args], { env: { ...process.env, CONSOLA_LEVEL: "5" } });
  const stdout = proc.stdout;
  const entry = { exitCode: proc.exitCode, stdout, output: stdout + proc.stderr };
  HELP_CACHE.set(key, entry);
  return entry;
}

// The whole import graph must load and print help without a daemon or auth. CONSOLA_LEVEL is forced
// because consola silences itself in a detected "test" environment; Commander prints help to stdout
// itself.
test("`cli.ts --help` loads the CLI and exits 0", () => {
  const { exitCode, output } = helpScreen("--help");

  expect(exitCode).toBe(0);
  expect(output).toContain("start");
  expect(output).toContain("shell");
  expect(output).toContain("uninstall");
  // No hidden commands: the migration runner is documented surface.
  expect(output).toContain("migrate");
  // `profile` is the headline command and appears first in the COMMANDS list.
  expect(output).toContain("profile");
  expect(output.indexOf("profile")).toBeLessThan(output.indexOf("start"));
  expect(output).toContain("--version");
});

// Down a pipe Commander wraps help at 80 columns, the narrowest terminal in common use. A row that
// wraps continues on a line indented past the name column; a row that fits never does.
test("the command listings fit 80 columns one row each, and the root help lists the seven groups in order and every profile verb", () => {
  const root = helpScreen("--help");
  const profile = helpScreen("profile", "--help");
  for (const [label, screen] of [
    ["agent", root],
    ["agent profile", profile],
  ] as const) {
    expect(screen.exitCode, label).toBe(0);
    const lines = screen.stdout.split("\n");
    expect(
      lines.filter((line) => line.length > 80),
      label,
    ).toEqual([]);
    expect(
      lines.filter((line) => /^ {3,}\S/.test(line)),
      label,
    ).toEqual([]);
  }
  // The seven groups, in the order the folders of src/commands list them, each heading once.
  const groups = ["Wire:", "Auth:", "Run:", "Look:", "Settings:", "Agents:", "Maintain:"];
  const headingAt = groups.map((group) => root.stdout.search(new RegExp(`^${group}$`, "m")));
  expect(
    headingAt.every((at) => at > -1),
    groups.join(" "),
  ).toBe(true);
  expect([...headingAt].sort((a, b) => a - b)).toEqual(headingAt);
  for (const verb of PROFILE_VERBS) {
    expect(root.stdout, verb).toMatch(new RegExp(`^  profile \\[<name>\\] ${verb} +\\S`, "m"));
  }
  // The default profile's `identity` and `models` are rows of their own, right after `auth`.
  const rowAt = (name: string) => root.stdout.search(new RegExp(`^  ${name} \\[options\\] `, "m"));
  expect(rowAt("auth")).toBeGreaterThan(-1);
  expect(rowAt("identity")).toBeGreaterThan(rowAt("auth"));
  expect(rowAt("models")).toBeGreaterThan(rowAt("identity"));
  // The verb rows are a rendering of the root help alone: a verb with no top-level command of its
  // own, typed as one, is unknown with no suggestion, as on a plain Commander program.
  const stray = runCli(["env"], { env: { ...process.env, CONSOLA_LEVEL: "5" } });
  expect(stray.exitCode).toBe(1);
  expect(stray.stderr).toContain("unknown command 'env'");
  expect(stray.stderr).not.toContain("Did you mean");
});

test("profile mcp is the server alone (--serve required, no --remove); agent mcp owns the registrations", () => {
  const serve = helpScreen("profile", "mcp", "--help");
  expect(serve.exitCode).toBe(0);
  expect(serve.output).toContain("--serve");
  expect(serve.output).toContain("--model");
  expect(serve.output).not.toContain("--remove");
  const wiring = helpScreen("mcp", "--help");
  expect(wiring.exitCode).toBe(0);
  expect(wiring.output).toContain("--remove");
  // The description names the server's command; the flag is not an option of this screen.
  expect(wiring.output).not.toMatch(/^ {2}--serve/m);

  // The registration is machine-wide, so the verb has no --remove under any name (--serve rides
  // along so the required-option check is not what refuses; the parse fails before any server).
  for (const args of [
    ["profile", "work", "mcp", "--serve", "--remove"],
    ["profile", "mcp", "--serve", "--remove"],
  ]) {
    const gone = runCli(args, { env: { ...process.env, CONSOLA_LEVEL: "5" } });
    expect(gone.exitCode, args.join(" ")).not.toBe(0);
    expect(gone.stderr, args.join(" ")).toContain("unknown option '--remove'");
  }

  // A model or a name without --serve runs nothing: the verb never prints the status.
  for (const args of [
    ["profile", "mcp", "--model", "x"],
    ["profile", "work", "mcp"],
  ]) {
    const status = runCli(args, { env: { ...process.env, CONSOLA_LEVEL: "5" } });
    expect(status.exitCode, args.join(" ")).not.toBe(0);
    expect(status.stderr, args.join(" ")).toContain("required option '--serve' not specified");
  }
});

test("cli.ts config set writes only inside the data home, so it names no file", () => {
  // The preference store is copilot-env's own bookkeeping: written, never reported.
  const home = tempDir("copilot-report-");
  const env = isolatedEnv({ COPILOT_API_HOME: home, HOME: home, USERPROFILE: home });
  const store = join(home, "state.json");

  const set = runCli(["config", "set", "daemon.port", "4199"], { env });
  expect(set.exitCode).toBe(0);
  expect(existsSync(store)).toBe(true);
  expect(set.stderr).not.toContain(" -> ");
  expect(set.stdout).not.toContain(" -> ");
});

test("cli.ts routes each key to its face: a profile key is refused under `agent config` and a machine key under `agent profile set`, each naming the other's verb", () => {
  const env = isolatedEnv();
  const configIdentity = runCli(["config", "set", "identity", "copilot-developer-cli"], { env });
  expect(configIdentity.exitCode).not.toBe(0);
  expect(configIdentity.stderr).toContain("agent profile set identity <value>");
  const profilePort = runCli(["profile", "set", "daemon.port", "4199"], { env });
  expect(profilePort.exitCode).not.toBe(0);
  expect(profilePort.stderr).toContain("agent config set daemon.port <value>");
});

test("cli.ts config --help renders the store's CURRENT values: the rules once, then the same listing bare config and `config get` print", () => {
  const env = isolatedEnv({ NO_COLOR: "1", COLUMNS: "200" });
  expect(runCli(["config", "set", "daemon.strict-port", "true"], { env }).exitCode).toBe(0);
  const table = runCli(["config"], { env });
  const get = runCli(["config", "get"], { env });
  const help = runCli(["config", "--help"], { env });
  expect(table.exitCode).toBe(0);
  expect(help.exitCode).toBe(0);
  expect(table.stdout).toMatch(
    /^ {2}\* daemon\.strict-port +true \(default false\) +bool +Busy port fails \(default only\)$/m,
  );
  expect(get.stdout).toBe(table.stdout);
  expect(help.stdout.slice(-table.stdout.length)).toBe(table.stdout);
  // The rules name a key as a shared default exactly when its scope says so: a whole group as
  // `<group>.*`, a lone shared key by name beside its global siblings (`grok.models`, not `grok.*`).
  const shared = /^ {2}Shared defaults {2}(.+?): every profile's default;/m.exec(help.stdout);
  const names = (shared?.[1] ?? "").split(", ");
  expect(names.length).toBeGreaterThan(1);
  for (const def of CONFIG_REGISTRY) {
    const named = names.includes(def.key) || names.includes(`${def.key.split(".")[0]}.*`);
    expect(named, def.key).toBe(def.scope === "profile-default");
  }
  expect(help.stdout).toContain("  Profile keys     host, identity, passthrough, static-key: ");
});

// What would drift silently: the status leaving an agent out, or listing one that is off.
test("cli.ts mcp (bare) prints one block per managed agent, its file and its key, leaves an agent that is off out, and exits 0", () => {
  const claudeDir = tempDir("copilot-mcp-status-");
  const env = isolatedEnv({ CLAUDE_CONFIG_DIR: claudeDir });
  const status = runCli(["mcp"], { env });
  const output = status.stderr;
  expect(status.exitCode).toBe(0);
  for (const [label, key] of [
    ["Claude", "claude.wire-mcp"],
    ["Codex", "codex.wire-mcp"],
    ["Antigravity", "antigravity.wire-mcp"],
    ["Grok", "grok.wire-mcp"],
    ["OpenCode", "opencode.wire-mcp"],
  ]) {
    expect(output, label).toContain(`${label} registration: not registered`);
    expect(output, label).toContain(`${key}: true (default)`);
  }
  expect(output).toContain("--serve");
  // Read-only: the status must not create .claude.json.
  expect(existsSync(join(claudeDir, ".claude.json"))).toBe(false);

  // An agent that is off has no row: its file is never read.
  expect(runCli(["config", "set", "grok.enabled", "false"], { env }).exitCode).toBe(0);
  const narrowed = runCli(["mcp"], { env });
  expect(narrowed.exitCode).toBe(0);
  expect(narrowed.stderr).not.toContain("Grok registration");
  expect(narrowed.stderr).toContain("OpenCode registration: not registered");
});

// Commander folds --verify/--no-verify into ONE optional boolean, proven at the CLI boundary: each
// spelling must reach the parse as a SET flag, which the report flags' conflict exposes without any
// network. Which value wins when both are given needs the apply path, so it is not asserted.
test("cli.ts update folds --verify/--no-verify into the verify flag, refused beside a report flag", () => {
  for (const args of [
    ["update", "--check", "--no-verify"],
    ["update", "--verify", "--auto-status"],
  ]) {
    const run = runCli(args, { env: { ...process.env, CONSOLA_LEVEL: "5" } });
    expect(run.exitCode, args.join(" ")).not.toBe(0);
    expect(run.stderr, args.join(" ")).toContain("cannot be used with option");
  }
});

// One help-surface case per command; `absent` pins a flag of another command (or of none) off this screen.
const HELP_SURFACES: { cmd: string; needles: string[]; absent?: string[] }[] = [
  {
    // shell does not configure agents, and credentials belong to `agent auth`, so it carries no
    // --gh-token; the CLI-install knobs are `shell clis`'s; every remaining writer previews with
    // --dry-run, shell included.
    cmd: "shell",
    needles: ["clis", "--all-hosts", "--remove", "--dry-run"],
    absent: ["--gh-token", "--clis", "--cooldown", "--no-sudo", "--no-prereqs", "--no-rc"],
  },
  {
    cmd: "shell clis",
    needles: ["--cooldown", "--no-sudo", "--no-prereqs", "--no-rc", "--all-hosts", "--dry-run"],
  },
  {
    // init keeps the agent-config flags; the CLI-install flag lives on shell, not init.
    cmd: "init",
    needles: ["--direct", "--proxy", "--dry-run"],
    absent: ["--clis"],
  },
  { cmd: "health", needles: ["--scope", "--json"] },
  { cmd: "start", needles: ["--dry-run", "--port", "--check", "--force"] },
  {
    // "--verify " keeps its trailing space so it matches the padded option entry only; bare "--verify"
    // would also match a mention of the flag inside another option's description.
    cmd: "update",
    needles: ["--auto-status", "--check", "--force", "--verify ", "--no-verify"],
  },
  { cmd: "profile models", needles: ["--proxy", "--json", "--antigravity"] },
  { cmd: "settings export", needles: ["[file]", "--with-credentials", "--dry-run"] },
  { cmd: "settings import", needles: ["<file>", "--force", "--no-backup", "--dry-run"] },
  { cmd: "profile settings export", needles: ["[file]", "--with-credentials"] },
  { cmd: "profile settings import", needles: ["<file>", "--force"] },
  { cmd: "mcp", needles: ["--remove", "--dry-run"] },
  { cmd: "codex mobile", needles: ["phone"] },
];

// Flags turned config keys or subcommands, and `codex-mobile`, have no twin left on their old screen.
const REMOVED_FLAGS: { cmd: string[]; flags: string[] }[] = [
  // "--auto " keeps its trailing space: bare "--auto" is a substring of the surviving --auto-status.
  { cmd: ["update"], flags: ["--auto ", "--no-auto"] },
  { cmd: ["shell"], flags: ["--launchers", "--clis"] },
  { cmd: ["start"], flags: ["--record-event"] },
  { cmd: ["settings"], flags: ["--export", "--import"] },
  { cmd: ["profile", "mcp"], flags: ["--remove"] },
  { cmd: [], flags: ["codex-mobile"] },
];

test("the flags that became config keys or subcommands are gone from the help screens", () => {
  for (const { cmd, flags } of REMOVED_FLAGS) {
    const screen = helpScreen(...cmd, "--help");
    expect(screen.exitCode).toBe(0);
    for (const flag of flags) expect(screen.output, `${cmd.join(" ")} ${flag}`).not.toContain(flag);
  }
});

// Each pair the tree forbids, and each value outside a choice list, is refused at the boundary:
// Commander's own refusal at the parse for the pairs it can declare (so a wording there is the
// library's), the action's for the one pair across two levels (`shell --remove clis`).

const BOUNDARY_REFUSALS: { argv: string[]; needle: string }[] = [
  { argv: ["auth", "--get", "--del"], needle: "option '--get' cannot be used with option '--del'" },
  {
    argv: ["auth", "--check", "--provider", "copilot"],
    needle: "cannot be used with option '--provider",
  },
  { argv: ["auth", "--set", "ghu_x", "--get"], needle: "cannot be used with option '--set" },
  { argv: ["auth", "--gh-user", "x", "--del"], needle: "cannot be used with option '--gh-user" },
  { argv: ["auth", "--get", "--dry-run"], needle: "cannot be used with option '--dry-run'" },
  { argv: ["identity", "--set", "x", "--get"], needle: "cannot be used with option '--get'" },
  { argv: ["profile", "identity", "--get", "--del"], needle: "cannot be used with option '--del'" },
  {
    argv: ["start", "--check", "--force"],
    needle: "option '--check' cannot be used with option '--force'",
  },
  {
    argv: ["profile", "start", "--check", "--dry-run"],
    needle: "cannot be used with option '--dry-run'",
  },
  {
    argv: ["update", "--check", "--auto-status"],
    needle: "cannot be used with option '--auto-status'",
  },
  { argv: ["update", "--auto-status", "--force"], needle: "cannot be used with option '--force'" },
  {
    argv: ["shell", "clis", "--no-sudo", "--no-prereqs"],
    needle: "option '--no-sudo' cannot be used with option '--no-prereqs'",
  },
  {
    argv: ["shell", "clis", "--cooldown", "1.5"],
    needle: "--cooldown expects a non-negative whole number of days (got '1.5')",
  },
  {
    argv: ["profile", "env", "--format", "pwsh"],
    needle: "argument 'pwsh' is invalid. Allowed choices are posix, powershell",
  },
  { argv: ["profile", "work", "stop", "--all"], needle: "unknown option '--all'" },
  {
    argv: ["shell", "--remove", "clis"],
    needle: "`agent shell --remove` takes the block out; `agent shell clis` installs: pass one",
  },
  { argv: ["update", "--check", "--dry-run"], needle: "cannot be used with option '--dry-run'" },
  {
    argv: ["update", "--auto-status", "--dry-run"],
    needle: "cannot be used with option '--dry-run'",
  },
  // The profile verb's children refuse a second operand as the top-level subcommands do.
  {
    argv: ["profile", "work", "settings", "import", "first.json", "second.json", "--force"],
    needle: "too many arguments for 'import'",
  },
  { argv: ["settings", "export", "a.json", "b.json"], needle: "too many arguments for 'export'" },
  {
    argv: ["cost", "--no-index", "--reindex"],
    needle: "option '--reindex' cannot be used with option '--no-index'",
  },
  {
    argv: ["cost", "--reindex", "--days", "1"],
    needle: "option '--reindex' cannot be used with option '--days <days>'",
  },
  { argv: ["cost", "--reindex", "--month"], needle: "cannot be used with option '--month'" },
];

test("the flag pairs the tree forbids are refused at the boundary, before any action runs", () => {
  for (const { argv, needle } of BOUNDARY_REFUSALS) {
    const refused = runCli([...argv], { env: isolatedEnv() });
    expect(refused.exitCode, argv.join(" ")).toBe(1);
    expect(refused.stderr, argv.join(" ")).toContain(needle);
  }
  // Twenty-four cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 400_000);

test("each command's --help exits 0 and surfaces its flags", () => {
  // Commands whose help test carries extra rejection runs stay separate from this table.
  for (const { cmd, needles, absent = [] } of HELP_SURFACES) {
    const help = helpScreen(...cmd.split(" "), "--help");
    expect(help.exitCode, cmd).toBe(0);
    expect(help.output, cmd).toContain(`Usage: agent ${cmd}`);
    for (const needle of needles) {
      expect(help.output, `${cmd} --help must surface ${needle}`).toContain(needle);
    }
    for (const flag of absent) {
      expect(help.output, `${cmd} --help must not carry ${flag}`).not.toContain(flag);
    }
  }
});

/** One option's entry in a help screen's list, its wrapped lines joined: from the flag's row to
 *  the next option's. Empty when the list has no such row. */
function optionEntry(help: string, flag: string): string {
  const lines = help.split("\n");
  const at = lines.findIndex((line) => line.startsWith(`  ${flag} `));
  if (at === -1) return "";

  const next = lines.findIndex((line, i) => i > at && line.startsWith("  --"));
  const entry = lines.slice(at, next === -1 ? lines.length : next);
  return entry.join(" ").replace(/\s+/g, " ").trim();
}

// What would drift silently: `--set` going back to a required value, or its entry no longer saying
// what leaving the value out does, while the command's own description still names both.
test("the identity verb's --set entry shows its value as optional and names the menu, as `agent identity` and as `agent profile identity`", () => {
  for (const cmd of ["identity", "profile identity"]) {
    const help = helpScreen(...cmd.split(" "), "--help");
    expect(help.exitCode, cmd).toBe(0);
    expect(help.output, cmd).toContain(`Usage: agent ${cmd}`);
    expect(optionEntry(help.output, "--set"), cmd).toMatch(/^--set \[id\|auto\] .*\bmenu\b/);
  }
});

test("codex exposes and runs check mode", () => {
  const root = tempDir("copilot-codex-check-");
  const codexHome = join(root, ".codex");
  const directHome = join(root, "direct-codex");
  const otherHome = join(root, "other-codex");
  const noneHome = join(root, "none-codex");
  const unsetHome = join(root, "unset-codex");
  mkdirSync(noneHome, { recursive: true });
  mkdirSync(otherHome, { recursive: true });
  mkdirSync(unsetHome, { recursive: true });
  writeCodexConfigToml(codexHome, {
    baseUrl: "http://localhost:4199/v1",
    envKey: "OPENAI_API_KEY",
  });
  writeCodexConfigToml(directHome, { baseUrl: "https://api.githubcopilot.com" });
  writeFileSync(join(otherHome, "config.toml"), 'model_provider = "openai"\n');
  writeFileSync(join(unsetHome, "config.toml"), "[analytics]\nenabled = false\n");

  const helpOut = helpScreen("profile", "check", "--help").output;
  expect(helpOut).toContain("--codex");
  expect(helpOut).toContain("--claude");

  const runCheck = (home: string) =>
    runCli(["profile", "check", "--codex"], { env: isolatedEnv({ CODEX_HOME: home }) });

  const proxy = runCheck(codexHome);
  expect(proxy.exitCode).toBe(2);
  expect(proxy.stdout).toContain("Codex provider mode: proxy");
  expect(proxy.stdout).toContain("local copilot-api proxy");
  expect(proxy.stdout).toContain(`config.toml: ${join(codexHome, "config.toml")}`);

  const direct = runCheck(directHome);
  expect(direct.exitCode).toBe(0);
  expect(direct.stdout).toContain("Codex provider mode: direct");
  expect(direct.stdout).toContain("GitHub Copilot Direct");
  expect(direct.stdout).toContain(`config.toml: ${join(directHome, "config.toml")}`);

  const other = runCheck(otherHome);
  expect(other.exitCode).toBe(1);
  expect(other.stdout).toContain("Codex provider mode: other");
  expect(other.stdout).toContain(`config.toml: ${join(otherHome, "config.toml")}`);

  // No config.toml is "none": still exit 2 (the proxy is the default), matching Claude.
  const missing = runCheck(noneHome);
  expect(missing.exitCode).toBe(2);
  expect(missing.stdout).toContain("Codex provider mode: none");
  expect(missing.stdout).toContain("no config.toml found");

  const unset = runCheck(unsetHome);
  expect(unset.exitCode).toBe(2);
  expect(unset.stdout).toContain("Codex provider mode: none");
  expect(unset.stdout).toContain("no model_provider configured");

  const conflicting = runCli(["profile", "add", "--proxy", "--direct"], {
    env: isolatedEnv({ CODEX_HOME: codexHome }),
  });
  expect(conflicting.exitCode).toBe(1);
  expect(conflicting.stderr).toContain("option '--direct' cannot be used with option '--proxy'");
});

test("claude exposes and runs check mode", () => {
  const root = tempDir("copilot-claude-check-");
  const directHome = join(root, "direct");
  const proxyHome = join(root, "proxy");
  const otherHome = join(root, "other");
  const noneHome = join(root, "none"); // no settings.json at all
  mkdirSync(noneHome, { recursive: true });
  writeClaudeSettings(directHome, { apiKeyHelper: directHelperCommand() });
  writeClaudeSettings(proxyHome, { apiKeyHelper: proxyHelperCommand() });
  writeClaudeSettings(otherHome, { apiKeyHelper: "/opt/x/helper.sh" });

  const runCheck = (home: string) =>
    runCli(["profile", "check", "--claude"], { env: isolatedEnv({ CLAUDE_CONFIG_DIR: home }) });

  const direct = runCheck(directHome);
  expect(direct.exitCode).toBe(0);
  expect(direct.stdout).toContain("Claude provider mode: direct");
  expect(direct.stdout).toContain(`settings.json: ${join(directHome, "settings.json")}`);

  const proxy = runCheck(proxyHome);
  expect(proxy.exitCode).toBe(2);
  expect(proxy.stdout).toContain("Claude provider mode: proxy");

  // No settings.json at all is "none" -- still exit 2 (the proxy is the default).
  const none = runCheck(noneHome);
  expect(none.exitCode).toBe(2);
  expect(none.stdout).toContain("Claude provider mode: none");

  const other = runCheck(otherHome);
  expect(other.exitCode).toBe(1);
  expect(other.stdout).toContain("Claude provider mode: other");

  const conflicting = runCli(["profile", "add", "--proxy", "--direct"], {
    env: isolatedEnv({ CLAUDE_CONFIG_DIR: proxyHome }),
  });
  expect(conflicting.exitCode).toBe(1);
  expect(conflicting.stderr).toContain("option '--direct' cannot be used with option '--proxy'");
});

test("launch --help documents the contract; bad invocations are boundary rejections", () => {
  const help = helpScreen("profile", "launch", "--help");
  expect(help.exitCode).toBe(0);
  for (const needle of ["claude | codex | agy | grok | opencode | copilot", "--relaxed"]) {
    expect(help.output).toContain(needle);
  }

  const unknown = runCli(["profile", "launch", "cursor"], { env: isolatedEnv() });
  expect(unknown.exitCode).toBe(1);
  expect(unknown.stderr).toContain(
    "unknown agent CLI 'cursor' (expected claude | codex | agy | grok | opencode | copilot)",
  );

  const copilotProfile = runCli(["profile", "work", "launch", "copilot"], {
    env: isolatedEnv(),
  });
  expect(copilotProfile.exitCode).toBe(1);
  expect(copilotProfile.stderr).toContain("copilot takes no profile");

  // Agent-CLI flags belong AFTER `--`; before it they are Commander's to reject,
  // so a typo'd launch flag is never silently forwarded to the agent.
  const beforeDashes = runCli(["profile", "launch", "claude", "--resume"], { env: isolatedEnv() });
  expect(beforeDashes.exitCode).toBe(1);
  expect(beforeDashes.stderr).toContain("unknown option");
  // Four cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 90_000);

test("profile add reconciles the Desktop library after its write; --check reports drift", () => {
  const env = isolatedEnv();
  const apiHome = must(
    env.COPILOT_API_HOME,
    "isolatedEnv() points the copilot-api home at a temp dir",
  );
  const dataDir = join(apiHome, "claude-desktop");
  const library = join(dataDir, "configLibrary");
  mkdirSync(library, { recursive: true });
  env.COPILOT_ENV_CI_CLAUDE_DESKTOP_DIR = dataDir;
  // An owned entry no profile promises (an orphan), in the child's own ledger.
  writeFileSync(join(library, "old.json"), '{"inferenceGatewayBaseUrl":"x"}\n');
  writeFileSync(
    join(library, "_meta.json"),
    `${JSON.stringify({ entries: [{ id: "old", name: "copilot-env: old" }] })}\n`,
  );
  writeFileSync(
    join(apiHome, "state.json"),
    `${JSON.stringify({
      global: { "daemon.port": 4199 },
      ownership: { claudeDesktopPaths: [join(library, "old.json")] },
    })}\n`,
  );

  // Before any wiring: --check names the leftover as drift, on the proxy/none exit code.
  const check = runCli(["profile", "check", "--claude"], { env });
  expect(check.exitCode).toBe(2);
  expect(check.stdout).toContain("Claude provider mode: none");
  expect(check.stdout).toContain(`"copilot-env: old" orphaned at ${join(library, "old.json")}`);
  expect(check.stdout).toContain("fix: agent profile sync");

  // The wiring write logs in first; a stored token satisfies the gate headless.
  expect(runCli(["profile", "auth", "--set", "ghu_test"], { env }).exitCode).toBe(0);
  const wire = runCli(["profile", "add", "--proxy"], { env });
  expect(wire.exitCode).toBe(0);
  const meta = JSON.parse(readFileSync(join(library, "_meta.json"), "utf8")) as {
    entries: { name: string }[];
  };
  expect(meta.entries.map((e) => e.name)).toEqual(["copilot-env"]);
  expect(existsSync(join(library, "old.json"))).toBe(false);
  const after = runCli(["profile", "check", "--claude"], { env });
  expect(after.exitCode).toBe(2);
  expect(after.stdout).toMatch(/Claude Desktop: "copilot-env" \(proxy\) wired at /);
}, 60_000);

test("init configures both agents, probes with no flag exactly as with --auto, and rejects a mode-flag pair", () => {
  const help = helpScreen("init", "--help");
  expect(help.exitCode).toBe(0);
  expect(help.output).toContain("--direct");
  expect(help.output).toContain("--proxy");
  expect(help.output).toContain("--auto");

  // --proxy forces BOTH agents to the proxy (no probe). Every wiring write logs in first, so
  // the headless run needs a stored credential.
  const root = tempDir("copilot-init-");
  const env = isolatedEnv({
    CODEX_HOME: join(root, ".codex"),
    CLAUDE_CONFIG_DIR: join(root, ".claude"),
  });
  // No flag and --auto are one path: with nothing to probe with (no credential, --no-auth), both
  // refuse with the same line, before any mode is recorded.
  const probing = ["--no-auth", "--auto --no-auth"].map((flags) =>
    runCli(["init", ...flags.split(" ")], { env }),
  );
  for (const refused of probing) {
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(
      "no credential to probe with; pass --direct or --proxy, or run without --no-auth",
    );
  }
  expect(runCli(["profile", "auth", "--set", "ghu_test"], { env }).exitCode).toBe(0);
  const proc = runCli(["init", "--proxy"], { env });
  expect(proc.exitCode).toBe(0);
  const out = proc.stdout + proc.stderr;
  expect(out).toContain("local proxy");
  expect(existsSync(join(root, ".codex", "config.toml"))).toBe(true);
  expect(existsSync(join(root, ".claude", "settings.json"))).toBe(true);

  // A NAMED profile with no flag stays sticky: a fresh one names its three choices (headless, so
  // --no-auth keeps the credential step out of the way), and --auto without a credential has
  // nothing to probe with.
  const fresh = runCli(["profile", "work", "add", "--no-auth"], { env });
  expect(fresh.exitCode).toBe(1);
  expect(fresh.stderr).toContain("pass --direct, --proxy, or --auto: profile 'work'");
  const freshAuto = runCli(["profile", "work", "add", "--auto", "--no-auth"], { env });
  expect(freshAuto.exitCode).toBe(1);
  expect(freshAuto.stderr).toContain("no credential to probe with");

  const conflict = runCli(["init", "--auto", "--proxy"], { env: isolatedEnv() });
  expect(conflict.exitCode).toBe(1);
  expect(conflict.stderr).toContain("option '--proxy' cannot be used with option '--auto'");
});

test("the mode conflict is rejected at the boundary on every command that takes the pair", () => {
  // Boundary parse runs before any per-command logic, so even an invocation whose command would
  // error later (a fresh default with no credential) rejects the pair first.
  const rows: { argv: string[]; needle: string }[] = [
    // init and add declare the pair to Commander (a profile has ONE mode), so the refusal is its.
    {
      argv: ["init", "--direct", "--proxy"],
      needle: "option '--direct' cannot be used with option '--proxy'",
    },
    {
      argv: ["profile", "add", "--direct", "--proxy"],
      needle: "option '--direct' cannot be used with option '--proxy'",
    },
    {
      argv: ["profile", "work", "add", "--direct", "--proxy"],
      needle: "option '--direct' cannot be used with option '--proxy'",
    },
  ];
  for (const { argv, needle } of rows) {
    const conflict = runCli([...argv], { env: isolatedEnv() });
    expect(conflict.exitCode, argv.join(" ")).toBe(1);
    expect(conflict.stderr, argv.join(" ")).toContain(needle);
  }
  // Four cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 90_000);

test("codex mobile refuses to run (non-TTY, or unsupported platform)", () => {
  // Without a TTY the pairing flow must bail instead of hanging on a prompt. On macOS/Windows that
  // is the TTY guard ("interactive"); on Linux the platform gate fires first (no Codex app there).
  const proc = runCli(["codex", "mobile"], { env: isolatedEnv() });
  expect(proc.exitCode).toBe(1);
  const err = proc.stderr;
  if (process.platform === "darwin" || process.platform === "win32") {
    expect(err).toContain("interactive");
  } else {
    expect(err).toContain("macOS/Windows only");
  }
});

test("uninstall: help surfaces the flags; a non-TTY run without --yes refuses", () => {
  const help = helpScreen("uninstall", "--help");
  expect(help.exitCode).toBe(0);
  for (const flag of ["--yes", "--dry-run", "--force"]) {
    expect(help.output).toContain(flag);
  }

  // Spawned without a TTY and without --yes: the confirmation guard must bail
  // with a clear pointer to --yes (exit 1) instead of hanging on a prompt.
  const refused = runCli(["uninstall"], { env: isolatedEnv() });
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr).toContain("--yes");
});

test("install --help surfaces the wiring flags; unknown flags are rejected", () => {
  const help = helpScreen("install", "--help");
  expect(help.exitCode).toBe(0);
  for (const flag of ["--no-shell-integration", "--all-hosts", "--assets-only"]) {
    expect(help.output).toContain(flag);
  }

  // Commander's declaration is the argv boundary: a flag from another command
  // (--cooldown lives on `shell clis`) must be rejected, never absorbed into an install.
  const unknown = runCli(["install", "--cooldown"], { env: isolatedEnv() });
  expect(unknown.exitCode).toBe(1);
  expect(unknown.stderr).toContain("unknown option");
  expect(unknown.stderr).toContain("--cooldown");
}, 30_000);

// In a checkout `install` builds the in-place plan (the checkout's own files are never rewritten),
// so the flags observably steer only the shell wiring and the epilogue. Both rc seams point at a
// throwaway root.
test("bare install defaults to shell wiring; the negated and assets-only flags map through", () => {
  const root = tempDir("copilot-install-smoke-");
  const documents = join(root, "Documents");
  const wired = runCli(["install"], {
    env: isolatedEnv({
      HOME: root,
      SHELL: "/bin/bash",
      [CI_PS_DOCUMENTS_DIR_ENV]: documents,
      [CI_RC_DIR_ENV]: root,
    }),
  });
  expect({ exitCode: wired.exitCode, stderr: wired.stderr }).toMatchObject({ exitCode: 0 });
  expect(wired.stdout).toContain("Next steps:");
  const rcTargets =
    process.platform === "win32"
      ? ["WindowsPowerShell", "PowerShell"].map((edition) =>
          join(documents, edition, "Microsoft.PowerShell_profile.ps1"),
        )
      : [join(root, ".bashrc")];
  for (const file of rcTargets) {
    expect(readFileSync(file, "utf-8")).toContain(SHELL_MARKER);
  }

  // --no-shell-integration: Commander's negated flag (opts.shellIntegration ===
  // false) must reach the runner as a skip, announced as such.
  const skipped = runCli(["install", "--no-shell-integration"], { env: isolatedEnv() });
  expect(skipped.exitCode).toBe(0);
  expect(skipped.stdout + skipped.stderr).toContain("Skipping shell integration");

  // --assets-only parses and stays machine-quiet: it is the step `agent update`
  // drives after the swap, so its stdout carries nothing for humans.
  const assetsOnly = runCli(["install", "--assets-only"], { env: isolatedEnv() });
  expect(assetsOnly.exitCode).toBe(0);
  expect(assetsOnly.stdout).toBe("");
  // Three cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 90_000);

// The Windows lookup asks the OS where Documents is, so no HOME override can move it:
// COPILOT_ENV_CI_PS_DOCUMENTS_DIR is the seam. Both targets are throwaway, so the wiring runs for
// real on every OS.
test("shell clis --no-prereqs verifies only and wires this platform's startup file", () => {
  const root = tempDir("copilot-shell-clis-");
  const documents = join(root, "Documents");
  // The homedir()/$HOME fallback is covered in shell_integration.e2e.test.ts.
  const ok = runCli(["shell", "clis", "--no-prereqs"], {
    env: isolatedEnv({
      HOME: root,
      SHELL: "/bin/bash",
      [CI_PS_DOCUMENTS_DIR_ENV]: documents,
      [CI_RC_DIR_ENV]: root,
    }),
  });
  // Exit code asserted together with stderr, so a failure reports the child's real error
  // instead of a bare "expected 0".
  expect({ exitCode: ok.exitCode, stderr: ok.stderr }).toMatchObject({ exitCode: 0 });

  // Marker AND payload: a block that lost its `agents.*` path would still carry a marker.
  const windows = process.platform === "win32";
  const wired = windows
    ? ["WindowsPowerShell", "PowerShell"].map((edition) =>
        join(documents, edition, "Microsoft.PowerShell_profile.ps1"),
      )
    : [join(root, ".bashrc")];
  const payload = windows ? "agents.ps1" : "agents.bashrc";
  for (const file of wired) {
    const content = readFileSync(file, "utf-8");
    expect(content).toContain(SHELL_MARKER);
    expect(content).toContain(payload);
  }
}, 30_000);

// The control is the test above: the same run without --no-rc wires the startup file.
test("shell clis --no-prereqs --no-rc writes no startup file on this platform and says so", () => {
  const root = tempDir("copilot-shell-clis-");
  const documents = join(root, "Documents");
  const proc = runCli(["shell", "clis", "--no-prereqs", "--no-rc"], {
    env: isolatedEnv({
      HOME: root,
      SHELL: "/bin/bash",
      [CI_PS_DOCUMENTS_DIR_ENV]: documents,
      [CI_RC_DIR_ENV]: root,
    }),
  });
  expect({ exitCode: proc.exitCode, stderr: proc.stderr }).toMatchObject({ exitCode: 0 });
  expect(proc.stdout + proc.stderr).toContain("Shell block: not written (--no-rc)");
  const untouched =
    process.platform === "win32"
      ? ["WindowsPowerShell", "PowerShell"].map((edition) =>
          join(documents, edition, "Microsoft.PowerShell_profile.ps1"),
        )
      : [join(root, ".bashrc"), join(root, ".zshrc")];
  for (const file of untouched) expect(existsSync(file), file).toBe(false);
}, 30_000);

test("shell clis --no-prereqs rejects --cooldown, never drops it", () => {
  // A cooldown has nothing to steer when nothing installs, so the boundary rejects the pair
  // (Commander's conflicts). The optional-valued flag still PARSES in every spelling: the failure
  // is the conflict, not a parse error.
  const root = tempDir("copilot-shell-clis-");
  for (const args of [["--cooldown"], ["--cooldown=0"], ["--cooldown", "14"]] as const) {
    const proc = runCli(["shell", "clis", "--no-prereqs", ...args], {
      env: isolatedEnv({ HOME: root, SHELL: "/bin/bash" }),
    });
    expect(proc.exitCode).toBe(1);
    expect(proc.stderr).toContain(
      "option '--cooldown [days]' cannot be used with option '--no-prereqs'",
    );
  }
  // Three cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 90_000);

test("the merged commands are gone; the agent commands hold their subcommands; --gh-token is off the wiring commands", () => {
  const rootOut = helpScreen("--help").output;
  // The cached root help is the reintroduction guard for the folded-in commands (the CLI has a
  // no-hidden-commands rule): the setup-* trio and the hyphenated pairing. A command row starts
  // its line; the same words inside a description do not count.
  for (const stale of ["setup-clis", "setup-shell", "setup-launchers", "codex-mobile"]) {
    expect(rootOut, stale).not.toMatch(new RegExp(`^\\s{2}${stale}\\s`, "m"));
  }
  // `codex` is the agent's own command, a tree of what copilot-env manages machine-wide for that
  // app: its row is on the root help and its subcommand on its own; `mcp` is every agent's, a
  // root command of its own.
  expect(rootOut, "codex").toMatch(/^\s{2}codex\s/m);
  const codexHelp = helpScreen("codex", "--help");
  expect(codexHelp.exitCode, "codex").toBe(0);
  expect(codexHelp.output, "codex").toMatch(/^\s{2}mobile\s/m);
  expect(rootOut, "mcp").toMatch(/^\s{2}mcp\s/m);

  for (const args of [["init"], ["profile", "add"], ["profile", "sync"]]) {
    const help = helpScreen(...args, "--help");
    expect(help.exitCode, args.join(" ")).toBe(0);
    expect(help.output, args.join(" ")).not.toContain("--gh-token");
  }
}, 60_000);

test("--full-help prints the overview plus every subcommand's help, the profile verbs included", () => {
  const proc = helpScreen("--full-help");
  expect(proc.exitCode).toBe(0);
  for (const needle of [
    "agent init",
    "agent identity\n",
    "agent models\n",
    "agent profile add",
    "agent profile check",
    "agent profile settings export\n",
    "agent codex mobile\n",
    "agent mcp\n",
    "agent shell\n",
    "agent shell clis\n",
    "agent start",
  ]) {
    expect(proc.stdout).toContain(needle);
  }
});

test("health --scope runtime exits 1 naming the failed checks when no proxy is running", () => {
  // Proxy-wired Codex (not both-direct) so a down proxy is a genuine failure;
  // the default port has nothing listening + isolated state => probe always fails.
  const proc = runCli(["health", "--scope", "runtime"], { env: isolatedProxyEnv().env });
  expect(proc.exitCode).toBe(1);
  // The report must NAME a failed check: a bare exit 1 could come from any
  // crash in the child. The pid verdict is the deterministic one (the isolated
  // home tracks no pid; the port probe's wording could vary if something
  // unrelated happened to listen on the pinned 4199).
  const out = proc.stdout + proc.stderr;
  expect(out).toContain("no tracked copilot-api pid");
  expect(out).toContain("fix: agent start");
});

test("health --scope bogus exits 1 with a helpful message", () => {
  const proc = runCli(["health", "--scope", "bogus"], { env: isolatedEnv() });
  const out = proc.stdout + proc.stderr;
  expect(proc.exitCode).toBe(1);
  expect(out).toContain("argument 'bogus' is invalid. Allowed choices are");
});

// --- profile-aware health ------------------------------------------------------

/** A store with the named proxy profiles `names` (the first on the reserved port 4555, the rest
 *  on the ports after it), each with a recorded run state so its daemon is probed. */
function seededProfileEnv(names: readonly string[] = ["p"]): Record<string, string> {
  const root = tempDir("copilot-health-profile-");
  const home = join(root, "api-home");
  mkdirSync(home, { recursive: true });
  const slot = { githubToken: "fake-profile-token", authProvider: "gh-token", mode: "proxy" };
  writeFileSync(
    join(home, "state.json"),
    JSON.stringify({
      global: { "daemon.port": 4199 },
      profiles: Object.fromEntries(names.map((name) => [name, slot])),
    }),
  );
  names.forEach((name, index) => {
    const runDir = join(home, "profiles", name, ".run", getSanitizedHostname());
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, ".state.json"), JSON.stringify({ port: 4555 + index }));
  });
  return {
    ...process.env,
    CONSOLA_LEVEL: "5",
    COPILOT_API_HOME: home,
    CODEX_HOME: join(root, ".codex"),
    CLAUDE_CONFIG_DIR: join(root, ".claude"),
  };
}

interface ProfiledCheck {
  id: string;
  profile: string | null;
  status: string;
  detail: string;
  fix?: string;
}

test("health sweeps every profile: the seeded proxy profile is its own runtime target, and its narrowed checks fold in", () => {
  const env = seededProfileEnv();
  const proc = runCli(["health", "--json"], { env });
  const json = JSON.parse(proc.stdout) as {
    profile: string | null;
    exitCode: number;
    checks: ProfiledCheck[];
  };
  expect(json.profile).toBeNull();
  const consistency = json.checks.filter((c) => c.id === "profile.consistency");
  expect(consistency.map((c) => c.profile)).toEqual(["p"]);
  expect(consistency[0]?.status).toBe("ok");
  const ports = json.checks.filter((c) => c.id === "runtime.port");
  expect(ports.map((c) => c.profile)).toEqual([null, "p"]);
  // Nothing listens on p's reserved 4555 and auto-start is off: the profile's
  // rows fail with the profile-addressed fix, and the exit code reflects it.
  const profilePort = ports.find((c) => c.profile === "p");
  expect(profilePort?.status).toBe("fail");
  expect(profilePort?.detail).toContain("4555");
  expect(profilePort?.fix).toBe("agent profile p start");
  // The default profile's own run is its daemon alone: p's stopped daemon is p's business.
  const own = runCli(["profile", "health", "--json"], { env });
  const ownJson = JSON.parse(own.stdout) as { checks: ProfiledCheck[] };
  expect(ownJson.checks.map((c) => c.profile)).toEqual(ownJson.checks.map(() => null));
  expect(ownJson.checks.some((c) => c.id === "runtime.port")).toBe(true);
  // The profile's own credential line and per-agent wiring ride along, once each.
  expect(json.checks.filter((c) => c.id === "setup.auth").map((c) => c.profile)).toEqual([
    null,
    "p",
  ]);
  expect(json.checks.filter((c) => c.id === "setup.codex").map((c) => c.profile)).toEqual([
    null,
    "p",
  ]);
  expect(json.exitCode).toBe(1);
  expect(proc.exitCode).toBe(1);
  // The default profile's fast probe stays the default daemon alone; the every-profile probe
  // adds each profile daemon's rows.
  const fast = runCli(["profile", "health", "--scope", "runtime", "--json"], { env });
  const fastJson = JSON.parse(fast.stdout) as { checks: ProfiledCheck[] };
  expect(fastJson.checks.map((c) => `${c.id}@${c.profile}`)).toEqual([
    "runtime.port@null",
    "runtime.pid@null",
  ]);
  const every = runCli(["health", "--scope", "runtime", "--json"], { env });
  const everyJson = JSON.parse(every.stdout) as { checks: ProfiledCheck[] };
  expect(everyJson.checks.map((c) => `${c.id}@${c.profile}`)).toEqual([
    "runtime.port@null",
    "runtime.pid@null",
    "profile.consistency@p",
    "runtime.port@p",
    "runtime.pid@p",
  ]);
  // The named profiles are gathered at once and folded in name order, whatever order the store
  // lists them in.
  const two = runCli(["health", "--scope", "runtime", "--json"], {
    env: seededProfileEnv(["p", "a"]),
  });
  const twoJson = JSON.parse(two.stdout) as { checks: ProfiledCheck[] };
  expect(twoJson.checks.map((c) => c.profile)).toEqual([null, null, "a", "a", "a", "p", "p", "p"]);
}, 90_000);

test("profile health narrows the run to the named profile and excludes account-wide checks", () => {
  const env = seededProfileEnv();
  const proc = runCli(["profile", "p", "health", "--json"], { env });
  const json = JSON.parse(proc.stdout) as {
    profile: string | null;
    exitCode: number;
    checks: ProfiledCheck[];
  };
  expect(json.profile).toBe("p");
  const ids = json.checks.map((c) => c.id);
  for (const id of [
    "profile.consistency",
    "runtime.port",
    "setup.auth",
    "setup.codex",
    "setup.claude",
  ]) {
    expect(ids).toContain(id);
  }
  for (const id of [
    "bootstrap.version",
    "bootstrap.runtime",
    "bootstrap.nodeModules",
    "proxy.package",
    "setup.shell",
    "setup.launchers",
    "setup.codex-host",
    "setup.autoupdate",
  ]) {
    expect(ids).not.toContain(id);
  }
  for (const c of json.checks) expect(c.profile).toBe("p");
  // The unwired agent homes read as interrupted profile wiring (warn), and the
  // down daemon fails -- both fixes address the profile.
  expect(json.checks.find((c) => c.id === "setup.codex")?.fix).toBe("agent profile p add");
  expect(json.checks.find((c) => c.id === "runtime.port")?.fix).toBe("agent profile p start");
  expect(json.exitCode).toBe(1);

  const narrowed = runCli(["profile", "p", "health", "--scope", "runtime", "--json"], { env });
  const narrowedJson = JSON.parse(narrowed.stdout) as {
    profile: string | null;
    checks: ProfiledCheck[];
  };
  expect(narrowedJson.profile).toBe("p");
  expect(narrowedJson.checks.map((c) => c.id)).toEqual([
    "profile.consistency",
    "runtime.port",
    "runtime.pid",
  ]);
}, 30_000);

// The REAL `agent health` exercises the whole import graph plus the live probes, cross-validating
// the codebase the way unit tests cannot. An isolated COPILOT_API_HOME and a dead port make the
// runtime checks deterministic.
function runHealthJson(
  scope: string,
  extra: Record<string, string> = {},
): { exitCode: number | null; json: HealthJson; codexHome: string } {
  const { env, codexHome } = isolatedProxyEnv(extra);
  const proc = runCli(["health", "--scope", scope, "--json"], { env });
  return { exitCode: proc.exitCode, json: JSON.parse(proc.stdout) as HealthJson, codexHome };
}

interface HealthJson {
  scope: string;
  ok: boolean;
  exitCode: number;
  checks: {
    id: string;
    group: string;
    status: string;
    detail: string;
    value?: Record<string, unknown>;
  }[];
}

test("health --scope full runs every group end-to-end and fails on a dead proxy", () => {
  const { exitCode, json, codexHome } = runHealthJson("full");
  const ids = json.checks.map((c) => c.id);
  expect(json.scope).toBe("full");
  for (const id of [
    "bootstrap.runtime",
    "proxy.package",
    "runtime.port",
    "setup.shell",
    "setup.codex",
    "setup.codex-host",
  ]) {
    expect(ids).toContain(id);
  }
  expect(json.exitCode).toBe(1);
  expect(json.ok).toBe(false);
  expect(exitCode).toBe(1);
  // The HealthJson cast is not a check: child-process JSON is untyped, so a check that lost its
  // id, status, or detail would still satisfy every assertion above. `--json` consumers key on
  // the id and switch on the CheckStatus set, so each is pinned here against the live output.
  for (const c of json.checks) {
    const why = `check ${JSON.stringify(c.id)} in the child's --json output`;
    expect(typeof c.id === "string" && c.id !== "", `${why}: id`).toBe(true);
    expect(["ok", "warn", "fail"], `${why}: status`).toContain(c.status);
    expect(typeof c.detail, `${why}: detail`).toBe("string");
  }
  const codex = json.checks.find((c) => c.id === "setup.codex");
  expect(codex?.value?.providerMode).toBe("proxy");
  expect(codex?.value?.configFile).toBe(join(codexHome, "config.toml"));
  expect(codex?.detail).toContain("provider: proxy");
  expect(codex?.detail).toContain("config.toml:");
}, 15_000);

// Each narrowed scope: the ids it must carry and keep out, and the exit code its checks reach on the isolated home.
const SCOPE_ROWS: {
  scope: string;
  env?: () => Record<string, string>;
  present: string[];
  exactly?: true;
  absent?: string[];
  exitCode: number;
  detail?: (json: HealthJson) => void;
}[] = [
  {
    scope: "proxy",
    present: ["proxy.package", "runtime.port"],
    absent: ["setup.shell"],
    exitCode: 1, // runtime unreachable
  },
  {
    // Setup-only: no runtime/bootstrap checks can drag the exit code to 1, and wiring
    // findings are warnings, never failures.
    scope: "setup",
    present: ["setup.shell", "setup.codex", "setup.codex-host"],
    absent: ["runtime.port", "bootstrap.runtime"],
    exitCode: 0,
    detail: (json) => {
      const codexHost = json.checks.find((c) => c.id === "setup.codex-host");
      // Unbuilt farm: optional on Linux/macOS (POSIX symlinks), unsupported on Windows.
      const expectedHostDetail =
        process.platform === "win32"
          ? "not built (unsupported on Windows)"
          : "not built (optional)";
      expect(codexHost?.detail).toBe(expectedHostDetail);
      expect(codexHost?.detail).not.toContain(String(codexHost?.value?.hostHome));
      expect(codexHost?.detail).not.toContain("config.toml:");
      expect(json.checks.every((c) => c.status !== "fail")).toBe(true);
    },
  },
  {
    scope: "codex",
    present: ["setup.codex"],
    // `exactly` makes the present list the whole report.
    exactly: true,
    exitCode: 0,
    detail: (json) => expect(json.checks[0]?.value?.providerMode).toBe("proxy"),
  },
  {
    // Claude Code + Desktop. Proxy wiring: the proxy is Claude's default, and CI has no gh/direct.
    scope: "claude",
    env: () => {
      const home = tempDir("copilot-claude-scope-");
      writeClaudeSettings(home, { apiKeyHelper: proxyHelperCommand() });
      return { CLAUDE_CONFIG_DIR: home };
    },
    present: ["setup.claude", "setup.claude-desktop"],
    exactly: true,
    exitCode: 0,
    detail: (json) => {
      expect(json.checks[0]?.value?.providerMode).toBe("proxy");
      // The suite floor's Desktop seam points at a dir that never exists: no app, no drift.
      expect(json.checks[1]?.status).toBe("ok");
      expect(json.checks[1]?.detail).toContain("not detected");
    },
  },
];

test("each narrowed health scope carries exactly its own groups and reaches its own exit code", () => {
  for (const row of SCOPE_ROWS) {
    const { exitCode, json } = runHealthJson(row.scope, row.env?.());
    const ids = json.checks.map((c) => c.id);
    expect({
      scope: row.scope,
      reported: json.scope,
      exitCode,
      jsonExitCode: json.exitCode,
      ids: row.exactly ? ids : row.present.filter((id) => ids.includes(id)),
      leaked: (row.absent ?? []).filter((id) => ids.includes(id)),
    }).toEqual({
      scope: row.scope,
      reported: row.scope,
      exitCode: row.exitCode,
      jsonExitCode: row.exitCode,
      ids: row.present,
      leaked: [],
    });
    row.detail?.(json);
  }
  // Four cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 90_000);

// --- autoupdate management flags --------------------------------------------

test("update --auto-status reports the auto-update key honestly, on and off (offline, read-only)", () => {
  // The key half of the line is exact per stored value; the last-check half comes from
  // the install root's own throttle state, which a child cannot be pointed away from.
  for (const [autoUpdate, word] of [
    [true, "enabled"],
    [false, "disabled"],
  ] as const) {
    const home = tempDir("copilot-autostatus-");
    writeFileSync(
      join(home, "state.json"),
      JSON.stringify({ global: { "update.auto": autoUpdate, "update.cooldown": 3 } }),
    );
    const proc = runCli(["update", "--auto-status"], {
      env: isolatedEnv({ COPILOT_API_HOME: home }),
    });
    expect(proc.exitCode, word).toBe(0);
    expect(proc.stdout + proc.stderr, word).toContain(
      `Autoupdate: ${word} (the update.auto config key) | cooldown 3d | last check `,
    );
  }
});

// `--no-index` is a Commander negated flag (stored as `index: false`) and `--reindex` a plain
// one; only a real parse proves their mapping onto runCost's index mode (the refused pairs are
// BOUNDARY_REFUSALS rows). Both price sources point at a closed local port so the run prices
// nothing and never leaves the machine.
test("cli.ts cost: a bare run reuses the usage index, --reindex rewrites every row, --no-index never opens it", () => {
  const env = isolatedEnv();
  writeFileSync(
    join(env.COPILOT_API_HOME ?? "", "state.json"),
    JSON.stringify({
      global: { "daemon.port": 4199, "cost.github-pricing-url": "https://127.0.0.1:9/rate-card" },
    }),
  );
  const projects = join(env.CLAUDE_CONFIG_DIR ?? "", "projects", "-Users-x-proj");
  mkdirSync(projects, { recursive: true });
  writeFileSync(
    join(projects, "aaa.jsonl"),
    `${JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-01T10:00:00.000Z",
      message: {
        id: "msg_1",
        model: "claude-opus-4-8",
        role: "assistant",
        usage: { input_tokens: 10, output_tokens: 20 },
      },
    })}\n`,
  );
  const runtimeOf = (...flags: string[]) => {
    const proc = runCli(
      ["cost", "--json", "--pricing-url", "https://127.0.0.1:9/models", ...flags],
      { env },
    );
    expect(proc.exitCode).toBe(0);
    const { indexed, index } = JSON.parse(proc.stdout).runtime as CostRuntime;
    return [indexed, index.filesParsedWhole, index.filesReused];
  };
  expect(runtimeOf()).toEqual([true, 1, 0]);
  expect(runtimeOf()).toEqual([true, 0, 1]);
  // The row is there and current; only the flag makes the run drop it, parse the log again, and
  // save the fresh row the next bare run reuses.
  expect(runtimeOf("--reindex")).toEqual([true, 1, 0]);
  expect(runtimeOf()).toEqual([true, 0, 1]);
  expect(runtimeOf("--no-index")).toEqual([false, 1, 0]);
  // Commander wraps option text to the terminal width, so the clause is matched unwrapped.
  const help = helpScreen("cost", "--help").output.replace(/\s+/g, " ");
  expect(help).toContain("--no-index");
  expect(help).toContain("--reindex");
});

// `--pricing-url` has no Commander default on purpose: an omitted flag must fall through
// to the stored `pricing-url` key, and a given flag must reach the run. Only the price
// CACHE tells the two URLs apart from outside (warnings never name a URL): each URL's
// same-day memo carries a different rate, so the total says which one priced the run.
test("cli.ts cost prices at the stored pricing-url when the flag is omitted and at the flag's URL when given", async () => {
  const env = isolatedEnv();
  const projects = join(env.CLAUDE_CONFIG_DIR ?? "", "projects", "-Users-x-proj");
  mkdirSync(projects, { recursive: true });
  writeFileSync(
    join(projects, "aaa.jsonl"),
    `${JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-01T10:00:00.000Z",
      message: {
        id: "msg_1",
        model: "claude-opus-4-8",
        role: "assistant",
        usage: { input_tokens: 10, output_tokens: 20 },
      },
    })}\n`,
  );
  const storedUrl = "https://127.0.0.1:9/stored/models";
  const flagUrl = "https://127.0.0.1:9/flag/models";
  const home = env.COPILOT_API_HOME ?? "";
  // GitHub's rate card is pointed at the same dead port: a reachable card prices Copilot models at
  // GitHub's own rates over the seeded OpenRouter list, which is not what this test measures.
  writeFileSync(
    join(home, "state.json"),
    JSON.stringify({
      global: {
        "daemon.port": 4199,
        "cost.pricing-url": storedUrl,
        "cost.github-pricing-url": "https://127.0.0.1:9/rate-card",
      },
    }),
  );
  // Stamped now: today's memo answers without the network (a dead port would otherwise leave
  // the run unpriced); the two URLs carry different prompt rates.
  const priced = (prompt: string): Fetch =>
    (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              {
                id: "anthropic/claude-opus-4.8",
                pricing: { prompt, completion: "0.000075" },
              },
            ],
          }),
          { status: 200 },
        ),
      )) as Fetch;
  const seed = {
    cacheDir: join(home, USAGE_INDEX_DIR_NAME),
    nowMs: Date.now(),
  };
  await loadPricing(storedUrl, { ...seed, fetchImpl: priced("0.000015") });
  await loadPricing(flagUrl, { ...seed, fetchImpl: priced("0.000115") });

  // The total, with what the child said and the cache files that exist after its run as the
  // failure message: a wrong total alone names nothing.
  const expectTotalUsd = (expected: number, ...flags: string[]): void => {
    const proc = runCli(["cost", "--json", "--no-index", ...flags], { env });
    const said = `stdout: ${proc.stdout}\nstderr: ${proc.stderr}\ncache files: ${readdirSync(
      seed.cacheDir,
    )
      .sort()
      .join(", ")}`;
    expect(proc.exitCode, said).toBe(0);
    let payload: { claudeSessions: { totalUsd: number } };
    try {
      payload = JSON.parse(proc.stdout);
    } catch (cause) {
      throw new Error(`cost --json printed no JSON (${String(cause)})\n${said}`);
    }
    expect(payload.claudeSessions.totalUsd, said).toBe(expected);
  };
  // 10 in at $15/M + 20 out at $75/M from the stored URL's cache ...
  expectTotalUsd(0.0017);
  // ... and 10 in at $115/M + the same output from the flag's.
  expectTotalUsd(0.0027, "--pricing-url", flagUrl);
});
