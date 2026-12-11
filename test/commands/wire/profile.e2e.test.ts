// `agent profile [<name>] <verb>` routes onto one function per verb, and the kept aliases
// (`agent init`, `agent auth`, `agent identity`, `agent sync`, `start`, `stop`, `models`) are
// the default profile's verbs. Pinned here: each spelling reaches its command with the right
// profile and flags (the exit code, the file or value the command owns), an alias is one code
// path with its verb live, in twin homes, the verbs are reserved names, refused at the CLI, a
// verb takes one agent flag or any number, and a profile's settings bundle is that profile alone.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import stringWidth from "string-width";
import {
  resetIntegrationIdentityCache,
  setIntegrationProbeFetch,
} from "../../../src/copilot/integration_identity.ts";
import { desktopEntryName, META_FILENAME } from "../../../src/harness/claude/desktop/library.ts";
import { HARNESS_IDS } from "../../../src/harness/harness.ts";
import { harnessFor } from "../../../src/harness/registry.ts";
import { rollbackCommand } from "../../../src/harness/settings_bundle/backup.ts";
import { wireManagedAgents } from "../../../src/harness/wiring/named.ts";
import { CopilotEnvConfig } from "../../../src/store/env_config.ts";
import { CopilotEnvState } from "../../../src/store/env_state.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import { changedPaths, plannedPaths } from "../../helpers/dry_run.ts";
import { envSnapshot, isolateAgentHomes } from "../../helpers/env.ts";
import { freePort } from "../../helpers/net.ts";
import { captureChannels } from "../../helpers/output.ts";
import { runCli } from "../../helpers/run.ts";
import { expect, test } from "../../helpers/testing.ts";
import {
  expectIdentical,
  observe,
  type ScratchHome,
  SEEDED_AGY_MODELS,
  SEEDED_GROK_MODELS,
  scratchHome as scratchHomeOf,
  seedProxyProfiles,
  treeContents,
} from "./scratch_home.ts";

/** This file's own daemon port: the files run as concurrent processes, so a shared literal would collide. */
const PORT = await freePort();

/** The named profile the in-process Direct landing commits. */
const WORK = parseProfileName("work");

/** The commands that take one agent flag, each with the operands its handler needs. */
const ONE_AGENT_COMMANDS: Record<string, string[]> = {
  identity: [],
  models: [],
  "profile identity": [],
  "profile models": [],
  "profile set": ["identity", "auto"],
};

/** Where several flags at once are proved accepted: `init` and `profile add` in the placement test, `profile sync` and `profile check` in the planned-paths and per-agent check tests. */
const ANY_AGENT_COMMANDS = ["init", "profile add", "profile sync", "profile check"];

/** A fresh data home and agent homes, pinned to PORT (test/commands/wire/scratch_home.ts). */
const scratchHome = () => scratchHomeOf("copilot-profile-", PORT);

/** The command paths whose own section of `agent --full-help` lists an agent flag; a section opens
 *  with the command's usage line. */
function commandsListingAgentFlags(fullHelp: string): string[] {
  // One whole flag of the row's one or two, split as Commander splits them: `--codex-path` is another option.
  const agentFlagRow = new RegExp(
    `^ {2}(?:-\\S*?[ ,|]+)?--(?:${HARNESS_IDS.join("|")})(?=[ ,|]|$)`,
    "m",
  );
  return fullHelp
    .split(/^Usage: agent/m)
    .filter((section) => agentFlagRow.test(section))
    .map((section) => (/^(?: [a-z-]+)+/.exec(section)?.[0] ?? "").trim());
}

test("the verbs are reserved words, a flag before the verb is refused, and `help <verb>` works", () => {
  const scratch = scratchHome();
  const refusals: [string[], string[]][] = [
    [["profile", "add", "sync"], ["'sync' is a reserved word"]],
    [
      ["profile", "list"],
      ["'list' is a reserved word", "agent list"],
    ],
    // A real name in the verb's argument slot is the old `--add <name>` habit, named as such.
    [
      ["profile", "add", "work"],
      ["the profile name goes before the verb", "agent profile work add"],
    ],
    // A flag before the verb belongs to no command, so nothing runs (`--dry-run` before `del`
    // could otherwise delete for real).
    [["profile", "work", "--dry-run", "del"], ["unknown option '--dry-run'"]],
    // A named spelling of a default-only alias is the verb's, never a flag's.
    [["auth", "--profile", "work", "--get"], ["unknown option '--profile'"]],
  ];
  for (const [args, needles] of refusals) {
    const proc = observe(args, scratch);
    expect(proc.exitCode, args.join(" ")).toBe(1);
    // The needles avoid the backticked spans: consola's CI reporter keeps the backticks, the
    // interactive one strips them.
    for (const needle of needles) expect(proc.stderr, args.join(" ")).toContain(needle);
  }
  const help = observe(["profile", "help", "add"], scratch);
  expect(help.exitCode).toBe(0);
  expect(help.stdout).toContain("Usage: agent profile add");
}, 90_000);

test("every command that lists an agent flag is placed as one-agent or any-number, and a one-agent verb has Commander refuse a second flag before its handler runs", () => {
  const scratch = scratchHome();
  const fullHelp = observe(["--full-help"], scratch);
  expect(commandsListingAgentFlags(fullHelp.stdout).sort()).toEqual(
    [...Object.keys(ONE_AGENT_COMMANDS), ...ANY_AGENT_COMMANDS].sort(),
  );

  const flags = HARNESS_IDS.map((id) => `--${id}`);
  // `profile sync` and `profile check` take several flags in the tests below.
  // On an unwired home this tail plans the mode alone, with no credential.
  for (const command of ["init", "profile add"]) {
    const argv = [...command.split(" "), ...flags, "--proxy", "--no-auth", "--dry-run"];
    expect(observe(argv, scratch).exitCode, command).toBe(0);
  }

  const pairs = flags.flatMap((first, at) =>
    flags.slice(at + 1).map((second) => [first, second] as const),
  );
  for (const [at, [command, operands]] of Object.entries(ONE_AGENT_COMMANDS).entries()) {
    const tried = at === 0 ? pairs : pairs.slice(0, 1);
    for (const [first, second] of tried) {
      const label = `${command} ${first} ${second}`;
      const refused = observe([...command.split(" "), ...operands, first, second], scratch);
      // Commander exits on its own line, at the parse: no handler ran to print one.
      expect(refused.stderr, label).toContain(
        `error: option '${first}' cannot be used with option '${second}'`,
      );
      expect(refused.stdout, label).toBe("");
      expect(refused.exitCode, label).toBe(1);
    }
  }
  // Ten cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 180_000);

test("no name is the default profile: bare `agent profile` lists, auth reads the default slot, show names it, del refuses", () => {
  const scratch = scratchHome();
  expect(observe(["profile", "auth", "--set", "ghu_test"], scratch).exitCode).toBe(0);
  // stdout is the token line alone: it is what a caller pipes.
  const token = observe(["profile", "auth", "--get"], scratch);
  expect(token.exitCode).toBe(0);
  expect(token.stdout).toBe("ghu_test\n");

  const show = observe(["profile", "show"], scratch);
  expect(show.exitCode).toBe(0);
  expect(show.stdout).toContain("default\n");
  expect(show.stdout).toContain("provider: gh-token");

  const del = observe(["profile", "del"], scratch);
  expect(del.exitCode).toBe(1);
  expect(del.stderr).toContain("the default profile cannot be deleted");

  // The default is a profile: with a credential stored it is the list's one row.
  const bare = observe(["profile"], scratch);
  expect(bare.exitCode).toBe(0);
  expect(bare.stdout + bare.stderr).toMatch(/default\s+incomplete\s+gh-token/);
  expect(observe(["list"], scratch).stdout).toBe(bare.stdout);

  // `set identity auto` is the pin's one spelling; `auto` stores without a probe.
  const identity = observe(["profile", "set", "identity", "auto"], scratch);
  expect(identity.exitCode).toBe(0);
  expect(identity.stdout + identity.stderr).toContain("identity = auto");
}, 120_000);

test("the kept aliases are one code path with their verbs: same exit code, output, and files in twin homes", () => {
  const fresh = [scratchHome(), scratchHome()] as const;
  const authed = expectIdentical(
    { args: ["auth", "--set", "ghu_test"], scratch: fresh[0] },
    { args: ["profile", "auth", "--set", "ghu_test"], scratch: fresh[1] },
  );
  expect(authed.exitCode).toBe(0);
  const wired = expectIdentical(
    { args: ["init", "--proxy"], scratch: fresh[0] },
    { args: ["profile", "add", "--proxy"], scratch: fresh[1] },
  );
  expect(wired.exitCode).toBe(0);
  expect(existsSync(join(fresh[1].home, ".codex", "config.toml"))).toBe(true);
  // No name on a profile-default key is `agent config`'s shared default: set, get, and unset
  // print the same and leave the same bytes (the default profile never carries an override).
  const shared = expectIdentical(
    { args: ["config", "set", "proxy.small-model", "gpt-x"], scratch: fresh[0] },
    { args: ["profile", "set", "proxy.small-model", "gpt-x"], scratch: fresh[1] },
  );
  expect(shared.exitCode).toBe(0);
  expect(readFileSync(join(fresh[1].home, "state.json"), "utf8")).toContain('"gpt-x"');
  const read = expectIdentical(
    { args: ["config", "get", "proxy.small-model"], scratch: fresh[0] },
    { args: ["profile", "get", "proxy.small-model"], scratch: fresh[1] },
  );
  expect(read.stdout).toBe("gpt-x\n");
  expect(read.stderr).toContain("proxy.small-model: the shared default");
  const dropped = expectIdentical(
    { args: ["config", "unset", "proxy.small-model"], scratch: fresh[0] },
    { args: ["profile", "unset", "proxy.small-model"], scratch: fresh[1] },
  );
  expect(dropped.exitCode).toBe(0);
  expect(readFileSync(join(fresh[1].home, "state.json"), "utf8")).not.toContain("gpt-x");
  // Ten cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 300_000);

test("`set <key>=<value>` is `set <key> <value>` on both faces: same output, same bytes; the split is at the first `=`; a value given twice or not at all is refused naming both forms", () => {
  const fresh = [scratchHome(), scratchHome()] as const;
  const machine = expectIdentical(
    { args: ["config", "set", "proxy.small-model", "gpt-x"], scratch: fresh[0] },
    { args: ["config", "set", "proxy.small-model=gpt-x"], scratch: fresh[1] },
  );
  expect(machine.exitCode).toBe(0);
  const profiled = expectIdentical(
    { args: ["profile", "set", "passthrough", "off"], scratch: fresh[0] },
    { args: ["profile", "set", "passthrough=off"], scratch: fresh[1] },
  );
  expect(profiled.exitCode).toBe(0);
  expect(readFileSync(join(fresh[1].home, "state.json"), "utf8")).toContain('"gpt-x"');
  // Only the first `=` splits: a URL value keeps its query string whole.
  const url = "https://prices.example/v1/models?tier=all&fmt=json";
  expect(observe(["config", "set", `cost.pricing-url=${url}`], fresh[1]).exitCode).toBe(0);
  expect(observe(["config", "get", "cost.pricing-url"], fresh[1]).stdout).toBe(`${url}\n`);
  const refusals: [string[], string[]][] = [
    [["config", "set", "proxy.small-model=gpt-x", "gpt-y"], ["the value is given twice"]],
    [
      ["config", "set", "proxy.small-model"],
      ["missing value", "agent config set <key> <value>", "agent config set <key>=<value>"],
    ],
    [
      ["profile", "work", "set", "passthrough"],
      ["agent profile work set <key> <value>", "agent profile work set <key>=<value>"],
    ],
  ];
  for (const [args, needles] of refusals) {
    const proc = observe(args, fresh[1]);
    expect(proc.exitCode, args.join(" ")).toBe(1);
    for (const needle of needles) expect(proc.stderr, args.join(" ")).toContain(needle);
  }
  // Nine cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 300_000);

/** Every file a wiring verb's plan may name under `home`, by harness and profile. */
function wiringFiles(home: string) {
  return {
    settings: join(home, ".claude", "settings.json"),
    workSettings: join(home, ".claude", "settings-work.json"),
    config: join(home, ".codex", "config.toml"),
    workConfig: join(home, ".codex", "work.config.toml"),
    store: join(home, "state.json"),
    rendering: join(home, "antigravity", "default.env.json"),
    workRendering: join(home, "antigravity", "work.env.json"),
    grokConfig: join(home, ".grok", "config.toml"),
    grokRendering: join(home, "grok", "default.env.json"),
    workGrokConfig: join(home, "grok", "work", "config.toml"),
    workGrokRendering: join(home, "grok", "work.env.json"),
    opencodeConfig: join(home, ".config", "opencode", "opencode.json"),
    opencodeKey: join(home, "opencode", "default.key"),
    workOpencodeConfig: join(home, "opencode", "work", "opencode.json"),
    workOpencodeKey: join(home, "opencode", "work.key"),
  };
}

/** The plan each verb and scope names: a named profile's codex wiring is its own toml AND its
 *  selection into config.toml; its Claude wiring is its own settings file alone; its Antigravity
 *  wiring is its own rendering; its Grok wiring is the config.toml of its own home and its
 *  rendering, the tables claimed in the store (every Grok pass records its claims, so the store is
 *  in every plan that has one); its OpenCode wiring is the opencode.json of its own home and its
 *  key file. */
function dryRunRows(f: ReturnType<typeof wiringFiles>): [string[], string[]][] {
  // One plan names each file once, however many passes claim the store.
  const scope = (...lists: string[][]): string[] => [...new Set(lists.flat())];
  const grokDefault = [f.grokConfig, f.grokRendering, f.store];
  const grokWork = [f.workGrokConfig, f.workGrokRendering, f.store];
  // An OpenCode re-render records no new claim, so its own plan names its two files alone.
  const opencodeDefault = [f.opencodeConfig, f.opencodeKey];
  const opencodeWork = [f.workOpencodeConfig, f.workOpencodeKey];
  const defaults = scope([f.settings, f.config, f.rendering], grokDefault, opencodeDefault);
  const work = scope(
    [f.workSettings, f.config, f.workConfig, f.workRendering],
    grokWork,
    opencodeWork,
  );
  return [
    [["profile", "sync", "--dry-run"], defaults],
    [["profile", "sync", "--claude", "--dry-run"], [f.settings]],
    [["profile", "sync", "--codex", "--dry-run"], [f.config]],
    [["profile", "sync", "--antigravity", "--dry-run"], [f.rendering]],
    [["profile", "sync", "--grok", "--dry-run"], grokDefault],
    [["profile", "sync", "--opencode", "--dry-run"], opencodeDefault],
    // Several flags select several, one family with `init`'s.
    [
      ["profile", "sync", "--claude", "--codex", "--dry-run"],
      [f.settings, f.config],
    ],
    [["profile", "work", "sync", "--dry-run"], work],
    [["sync", "--dry-run"], scope(defaults, work)],
    [["profile", "work", "add", "--proxy", "--dry-run"], work],
    [["profile", "add", "--proxy", "--dry-run"], defaults],
  ];
}

test("a wiring verb's dry run names the files its scope would touch and no other, and writes nothing: the agent flags, a name, and the default's two spellings", () => {
  const scratch = scratchHome();
  seedProxyProfiles(scratch);
  const rows = dryRunRows(wiringFiles(scratch.home));
  const before = treeContents(scratch.home);
  for (const [args, named] of rows) {
    const proc = observe(args, scratch);
    expect(proc.exitCode, args.join(" ")).toBe(0);
    // The whole plan, so a file planned outside the scope fails as surely as one missing from it.
    expect(plannedPaths(proc.stdout).sort(), args.join(" ")).toEqual([...named].sort());
  }
  // `agent init` is the default's add, --dry-run included: the same plan, both exiting 0.
  const init = observe(["init", "--proxy", "--dry-run"], scratch);
  expect(init.exitCode).toBe(0);
  expect(init.stdout).toBe(observe(["profile", "add", "--proxy", "--dry-run"], scratch).stdout);
  expect(treeContents(scratch.home)).toEqual(before);
  // Fourteen cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 260_000);

test("a named profile's verbs read that profile's slot and files, never the default's: check, auth, get, show, and the agent-flag sync", () => {
  const scratch = scratchHome();
  expect(observe(["auth", "--set", "ghu_test"], scratch).exitCode).toBe(0);
  expect(observe(["profile", "add", "--proxy"], scratch).exitCode).toBe(0);
  // The default's per-agent check reads the file the add just wrote: proxy, on the pinned
  // port, on the launcher's exit-code contract (proxy is 2).
  const claudeDefault = observe(["profile", "check", "--claude"], scratch);
  expect(claudeDefault.exitCode).toBe(2);
  expect(claudeDefault.stdout).toContain("Claude provider mode: proxy");
  expect(claudeDefault.stdout).toContain(`ANTHROPIC_BASE_URL: http://127.0.0.1:${PORT}`);
  const codexDefault = observe(["profile", "check", "--codex"], scratch);
  expect(codexDefault.exitCode).toBe(2);
  expect(codexDefault.stdout).toContain("Codex provider mode: proxy");
  expect(codexDefault.stdout).toContain(
    `config.toml: ${join(scratch.home, ".codex", "config.toml")}`,
  );
  // Several flags report each file in turn and exit with the code the files agree on.
  const pair = observe(["profile", "check", "--claude", "--codex"], scratch);
  expect(pair.exitCode).toBe(2);
  expect(pair.stdout).toContain("Claude provider mode: proxy");
  expect(pair.stdout).toContain("Codex provider mode: proxy");
  // The control: files that disagree are not one wiring and exit 1, in either order. Claude's
  // file is moved to Direct by hand (Codex's stays proxy), then put back.
  const settingsFile = join(scratch.home, ".claude", "settings.json");
  const proxySettings = readFileSync(settingsFile, "utf8");
  const settings = JSON.parse(proxySettings) as {
    env: Record<string, string>;
    apiKeyHelper: string;
  };
  settings.env.ANTHROPIC_BASE_URL = "https://api.githubcopilot.com";
  settings.apiKeyHelper = settings.apiKeyHelper.replace("profile proxy-token --yes", "auth --get");
  writeFileSync(settingsFile, JSON.stringify(settings));
  expect(observe(["profile", "check", "--claude"], scratch).exitCode).toBe(0);
  expect(observe(["profile", "check", "--claude", "--codex"], scratch).exitCode).toBe(1);
  expect(observe(["profile", "check", "--codex", "--claude"], scratch).exitCode).toBe(1);
  writeFileSync(settingsFile, proxySettings);
  // The other order in the result (the registry walks Claude first whatever the flags): Codex's
  // table moved to Direct by its base_url shape, Claude back on the proxy.
  const configFile = join(scratch.home, ".codex", "config.toml");
  const proxyConfig = readFileSync(configFile, "utf8");
  writeFileSync(
    configFile,
    proxyConfig.replace(`http://127.0.0.1:${PORT}/v1`, "https://api.githubcopilot.com"),
  );
  expect(observe(["profile", "check", "--codex"], scratch).exitCode).toBe(0);
  expect(observe(["profile", "check", "--claude", "--codex"], scratch).exitCode).toBe(1);
  writeFileSync(configFile, proxyConfig);
  // The old one-shot add is two commands now: the mode, then the credential that wires.
  expect(observe(["profile", "work", "add", "--proxy", "--no-auth"], scratch).exitCode).toBe(0);
  expect(observe(["profile", "work", "auth", "--set", "ghu_work"], scratch).exitCode).toBe(0);
  expect(existsSync(join(scratch.home, ".claude", "settings-work.json"))).toBe(true);
  // The slot check prints the recorded mode on the same exit-code contract.
  const slot = observe(["profile", "work", "check"], scratch);
  expect(slot.exitCode).toBe(2);
  expect(slot.stdout).toContain("profile 'work': proxy");
  // The agent flags on a named profile: one agent's file, read as the launcher reads it.
  const claude = observe(["profile", "work", "check", "--claude"], scratch);
  expect(claude.exitCode).toBe(2);
  expect(claude.stdout).toContain("Claude provider mode: proxy");
  expect(claude.stdout).toContain(
    `settings-work.json: ${join(scratch.home, ".claude", "settings-work.json")}`,
  );
  const codex = observe(["profile", "work", "check", "--codex"], scratch);
  expect(codex.exitCode).toBe(2);
  expect(codex.stdout).toContain("Codex provider mode: proxy");
  // A named sync with an agent flag re-renders that agent's files alone: each deleted file comes
  // back only under its own flag, and nothing else in the home moves.
  const claudeFile = join(scratch.home, ".claude", "settings-work.json");
  const codexFile = join(scratch.home, ".codex", "work.config.toml");
  rmSync(claudeFile);
  rmSync(codexFile);
  const bothGone = treeContents(scratch.home);
  const codexOnly = observe(["profile", "work", "sync", "--codex"], scratch);
  expect(codexOnly.exitCode).toBe(0);
  expect(codexOnly.stderr).toContain("Synced profile 'work' (Codex only).");
  const codexBack = treeContents(scratch.home);
  expect([...changedPaths(bothGone, codexBack)]).toEqual([relative(scratch.home, codexFile)]);
  expect(observe(["profile", "work", "sync", "--claude"], scratch).exitCode).toBe(0);
  expect([...changedPaths(codexBack, treeContents(scratch.home))]).toEqual([
    relative(scratch.home, claudeFile),
  ]);
  // Each named read is work's slot: its own token, and the identity nobody pinned reads as the
  // registry's default.
  const token = observe(["profile", "work", "auth", "--get"], scratch);
  expect(token.exitCode).toBe(0);
  expect(token.stdout).toBe("ghu_work\n");
  const identity = observe(["profile", "work", "get", "identity"], scratch);
  expect(identity.exitCode).toBe(0);
  expect(identity.stdout).toBe("auto\n");
  const show = observe(["profile", "work", "show"], scratch);
  expect(show.exitCode).toBe(0);
  for (const line of ["profile 'work'", "mode: proxy", "provider: gh-token", "daemon: down"]) {
    expect(show.stdout).toContain(line);
  }
  // A named profile's preference write previews through the verb untouched: the plan prints and
  // the store stays as it was.
  const before = treeContents(scratch.home);
  const planned = observe(["profile", "work", "set", "passthrough", "off", "--dry-run"], scratch);
  expect(planned.exitCode).toBe(0);
  expect(planned.stdout).toContain("DRY RUN: nothing was written");
  expect(treeContents(scratch.home)).toEqual(before);
  // Sixteen cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 240_000);

// What would drift silently: a named profile's per-agent check resolving a proxy port for a
// Direct slot. Named incident: on 2026-12-11, with `daemon.port`, `daemon.min-port`, and
// `daemon.max-port` on one value, `agent profile work check --<id>` of a Direct profile threw
// `no free port left in range` for every harness instead of reporting the mode, while the slot
// check reported `direct`. A Direct slot has no port and reserves none.
test("a Direct named profile's per-agent check asks for no proxy port: under a single-port range every harness reports direct", async () => {
  const restoreEnv = envSnapshot();
  const homes = isolateAgentHomes("copilot-profile-direct-", { mkdirs: true });
  try {
    // The pickers by key (no scratch home reaches Copilot's catalog), the slot committed, and the
    // identity probe stubbed to accept the first candidate, so the Direct landing runs offline.
    new CopilotEnvConfig().set({
      "daemon.port": PORT,
      "antigravity.models": SEEDED_AGY_MODELS,
      "grok.models": SEEDED_GROK_MODELS,
      "opencode.models": SEEDED_GROK_MODELS,
    });
    new CopilotEnvState().commitProfile(WORK, {
      credential: { kind: "stored", provider: "gh-token", token: "ghu_work" },
      mode: "direct",
    });
    setIntegrationProbeFetch(() =>
      Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 })),
    );
    await captureChannels(() => wireManagedAgents(WORK, "direct", false, "probe"));
    // The range narrowed to the one port after the landing: no candidate is left to scan.
    new CopilotEnvConfig().set({ "daemon.min-port": PORT, "daemon.max-port": PORT });
    const env = { ...process.env, NO_COLOR: "1", CONSOLA_LEVEL: "5" };
    for (const id of HARNESS_IDS) {
      const check = runCli(["profile", "work", "check", `--${id}`], { env });
      expect(check.exitCode, `--${id}: ${check.stderr}`).toBe(0);
      expect(check.stdout, id).toContain(`${harnessFor(id).label} provider mode: direct`);
    }
  } finally {
    setIntegrationProbeFetch(null);
    resetIntegrationIdentityCache();
    restoreEnv();
    rmSync(homes.dir, { recursive: true, force: true });
  }
  // Five cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 180_000);

test("add and del ask before a change: a script without --yes is refused, --yes answers, --dry-run never asks", () => {
  const scratch = scratchHome();
  expect(observe(["auth", "--set", "ghu_test"], scratch).exitCode).toBe(0);
  // A fresh profile and a same-mode re-add ask nothing.
  expect(observe(["profile", "work", "add", "--proxy", "--no-auth"], scratch).exitCode).toBe(0);
  expect(observe(["profile", "work", "auth", "--set", "ghu_work"], scratch).exitCode).toBe(0);
  // The same-mode re-add lands the profile again (the success line) and says what to launch and
  // how its daemon is managed (its own log-level message), in the scannable shape at 80 columns.
  const ready = observe(["profile", "work", "add", "--proxy"], {
    ...scratch,
    env: { ...scratch.env, COLUMNS: "80" },
  });
  expect(ready.exitCode).toBe(0);
  expect(ready.stderr).toContain("profile 'work' is ready.\n");
  expect(ready.stderr).toContain(
    [
      "Launch it with any agent.",
      "  its proxy daemon starts on demand",
      "Then:",
      "  ag --profile work         launch Antigravity",
      "  cl --profile work         launch Claude",
      "  cx --profile work         launch Codex",
      "  gk --profile work         launch Grok",
      "  oc --profile work         launch OpenCode",
      "  agent profile work start  start its proxy daemon by hand",
      "  agent profile work stop   stop it",
    ].join("\n"),
  );
  // A mode change asks; headless, that is the refusal.
  const change = observe(["profile", "work", "add", "--direct"], scratch);
  expect(change.exitCode).toBe(1);
  expect(change.stderr).toContain("pass --yes to switch the mode");
  // The dry run skips the question; its landing still probes the credential against Copilot (the
  // probe is a read, and no host override exists for a child), so the exit code is the live
  // answer for a fake token and is not this row's claim.
  const planned = observe(["profile", "work", "add", "--direct", "--dry-run"], scratch);
  expect(planned.stderr, planned.stderr).not.toContain("pass --yes to switch the mode");
  expect(planned.stdout + planned.stderr, planned.stderr).toContain(
    "Configuring profile 'work' for GitHub Copilot Direct",
  );
  // del always asks.
  const del = observe(["profile", "work", "del"], scratch);
  expect(del.exitCode).toBe(1);
  expect(del.stderr).toContain("pass --yes to delete the profile");
  expect(existsSync(join(scratch.home, ".claude", "settings-work.json"))).toBe(true);
  expect(observe(["profile", "work", "del", "--dry-run"], scratch).exitCode).toBe(0);
  expect(existsSync(join(scratch.home, ".claude", "settings-work.json"))).toBe(true);
  expect(observe(["profile", "work", "del", "--yes"], scratch).exitCode).toBe(0);
  expect(existsSync(join(scratch.home, ".claude", "settings-work.json"))).toBe(false);
  // Nine cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 240_000);

test("the identity verb's flags are the set/get/unset spellings, and `agent identity` is the default's verb: same store bytes, same output", () => {
  const pairs: [string[], string[]][] = [
    [
      ["profile", "set", "identity", "auto"],
      ["profile", "identity", "--set", "auto"],
    ],
    [
      ["profile", "get", "identity"],
      ["profile", "identity", "--get"],
    ],
    [
      ["profile", "unset", "identity"],
      ["profile", "identity", "--del"],
    ],
    // The top-level alias reaches the same pin arm and the same read.
    [
      ["profile", "identity", "--set", "auto"],
      ["identity", "--set", "auto"],
    ],
    [
      ["profile", "identity", "--get"],
      ["identity", "--get"],
    ],
  ];
  const twins = [scratchHome(), scratchHome()] as const;
  for (const s of twins) expect(observe(["auth", "--set", "ghu_test"], s).exitCode).toBe(0);
  for (const [verb, alias] of pairs) {
    const seen = expectIdentical(
      { args: verb, scratch: twins[0] },
      { args: alias, scratch: twins[1] },
    );
    expect(seen.exitCode, verb.join(" ")).toBe(0);
  }
  // The alias takes no name: a word after it never runs the default's verb; the refusal names it.
  const strayName = observe(["identity", "work"], twins[0]);
  expect(strayName.exitCode).toBe(1);
  expect(strayName.stdout).toBe("");
  expect(strayName.stderr).toContain("work");
  // Thirteen cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 300_000);

test("add runs the credential step on a profile without one: headless it refuses naming --no-auth, --no-auth records the mode and prints the step, --dry-run plans it, a credential is never asked again", () => {
  const scratch = scratchHome();
  const before = treeContents(scratch.home);
  // Headless, no credential, no flag: refused BEFORE the mode lands (named and default alike).
  // Each needle closes the command and its line: observe refuses color, so the basic reporter keeps
  // the backticks, and the command stands alone with no flag list after it.
  const named = observe(["profile", "work", "add", "--proxy"], scratch);
  expect(named.exitCode).toBe(1);
  expect(named.stderr).toContain("pass --no-auth to record the mode alone");
  expect(named.stderr).toContain("then `agent profile work auth`\n");
  const init = observe(["init", "--proxy"], scratch);
  expect(init.exitCode).toBe(1);
  expect(init.stderr).toContain("pass --no-auth to record the mode alone");
  expect(init.stderr).toContain("then `agent auth`\n");
  expect(treeContents(scratch.home)).toEqual(before);
  // --dry-run, headless: the bare sign-in would prompt, so the dry run refuses as the real run
  // does, before planning anything (a terminal's bare dry run names the step instead).
  const dry = observe(["profile", "work", "add", "--proxy", "--dry-run"], scratch);
  expect(dry.exitCode).toBe(1);
  expect(dry.stderr).toContain("pass --no-auth to record the mode alone");
  expect(dry.stdout).not.toContain("DRY RUN");
  expect(treeContents(scratch.home)).toEqual(before);
  // --no-auth: the mode lands, the step is printed.
  const noAuth = observe(["profile", "work", "add", "--proxy", "--no-auth"], scratch);
  expect(noAuth.exitCode).toBe(0);
  expect(noAuth.stderr).toContain("Next:  agent profile work auth\n");
  expect(observe(["profile", "work", "show"], scratch).stdout).toContain("provider: no credential");
  // The default's add records its mode like a named profile's: headless, a bare dry run refuses
  // as the real run does; --no-auth lands the record and prints the one next step.
  const afterNamed = treeContents(scratch.home);
  const initDry = observe(["init", "--proxy", "--dry-run"], scratch);
  expect(initDry.exitCode).toBe(1);
  expect(initDry.stderr).toContain("pass --no-auth to record the mode alone");
  expect(treeContents(scratch.home)).toEqual(afterNamed);
  const initNoAuth = observe(["init", "--proxy", "--no-auth"], scratch);
  expect(initNoAuth.exitCode).toBe(0);
  expect(initNoAuth.stderr).toContain("Next:  agent auth\n");
  expect(initNoAuth.stderr).not.toContain("then:");
  const store = JSON.parse(readFileSync(join(scratch.home, "state.json"), "utf8")) as {
    profiles?: { default?: { mode?: string } };
  };
  expect(store.profiles?.default?.mode).toBe("proxy");
  // With no mode to record, --no-auth has nothing to land and says which flag it needs.
  const bare = observe(["profile", "add", "--no-auth"], scratchHome());
  expect(bare.exitCode).toBe(1);
  expect(bare.stderr).toContain("pass --direct or --proxy");
  // With a credential, add never asks again: a headless re-add succeeds without the flag.
  expect(observe(["profile", "work", "auth", "--set", "ghu_work"], scratch).exitCode).toBe(0);
  const again = observe(["profile", "work", "add", "--proxy"], scratch);
  expect(again.exitCode).toBe(0);
  expect(again.stderr).not.toContain("--no-auth");
  // Eight cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 240_000);

test("`agent sync` re-renders the default profile too: a deleted settings.json comes back from the slot", () => {
  const scratch = scratchHome();
  expect(observe(["auth", "--set", "ghu_test"], scratch).exitCode).toBe(0);
  expect(observe(["init", "--proxy"], scratch).exitCode).toBe(0);
  const settings = join(scratch.home, ".claude", "settings.json");
  const before = readFileSync(settings, "utf8");
  rmSync(settings);
  const dry = observe(["sync", "--dry-run"], scratch);
  expect(dry.exitCode).toBe(0);
  expect(dry.stdout.split("DRY RUN:").length - 1).toBe(1);
  expect(existsSync(settings)).toBe(false);
  const sync = observe(["sync"], scratch);
  expect(sync.exitCode).toBe(0);
  expect(sync.stderr).toContain("Synced 1 profile (the default included)");
  expect(readFileSync(settings, "utf8")).toBe(before);
}, 120_000);

test("`agent sync` exits 1 when a named profile's re-render fails: a foreign settings-<name>.json is never overwritten, and the failure is the exit code", () => {
  const scratch = scratchHome();
  expect(observe(["auth", "--set", "ghu_test"], scratch).exitCode).toBe(0);
  expect(observe(["profile", "work", "add", "--proxy", "--no-auth"], scratch).exitCode).toBe(0);
  expect(observe(["profile", "work", "auth", "--set", "ghu_work"], scratch).exitCode).toBe(0);
  const foreign = JSON.stringify({ apiKeyHelper: "/opt/x/helper.sh" });
  writeFileSync(join(scratch.home, ".claude", "settings-work.json"), foreign);
  const sync = observe(["sync"], scratch);
  expect(sync.exitCode).toBe(1);
  expect(sync.stderr).toContain("could not sync profile 'work'");
  expect(readFileSync(join(scratch.home, ".claude", "settings-work.json"), "utf8")).toBe(foreign);
  // The default's failure never stops the named sweep: with the default's settings.json
  // unparseable and work's file removed, sync records the default's failure, re-renders work,
  // and exits 1 for the default.
  expect(observe(["init", "--proxy"], scratch).exitCode).toBe(0);
  rmSync(join(scratch.home, ".claude", "settings-work.json"));
  writeFileSync(join(scratch.home, ".claude", "settings.json"), "{ not json");
  const partial = observe(["sync"], scratch);
  expect(partial.exitCode).toBe(1);
  expect(partial.stderr).toContain("could not sync the default profile");
  expect(partial.stderr).toContain("Synced 1 profile.");
  expect(existsSync(join(scratch.home, ".claude", "settings-work.json"))).toBe(true);
  // Six cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 180_000);

// The specimen: at a 20-column stderr this command printed the refusal's recovery command as
// "agent profile" over "<other-name> add", the wiring collector having joined the Claude writer's
// thrown message into one string under its own sentence.
test("`agent profile <name> sync --claude` on a foreign settings-<name>.json lays the refusal out at stderr's width: at 20 columns only its command rows run wider, each one line", () => {
  const scratch = scratchHome();
  seedProxyProfiles(scratch);
  const foreign = JSON.stringify({ apiKeyHelper: "/opt/x/helper.sh" });
  writeFileSync(join(scratch.home, ".claude", "settings-work.json"), foreign);
  const sync = runCli(["profile", "work", "sync", "--claude"], {
    env: { ...scratch.env, COLUMNS: "20" },
  });
  expect(sync.exitCode).toBe(1);
  const lines = sync.stderr.split("\n");
  expect(lines.filter((line) => stringWidth(line) > 20)).toEqual([
    "    agent profile <other-name> add",
    "    remove the file first",
  ]);
  expect(sync.stderr.replaceAll(/\s+/g, " ")).toContain("could not wire profile 'work':");
  expect(readFileSync(join(scratch.home, ".claude", "settings-work.json"), "utf8")).toBe(foreign);
  // Five cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 150_000);

test("set identity: an unknown named profile is refused like every other key, and --dry-run plans the pin without writing", () => {
  const scratch = scratchHome();
  expect(observe(["auth", "--set", "ghu_test"], scratch).exitCode).toBe(0);
  const before = treeContents(scratch.home);
  for (const args of [
    ["profile", "ghost", "set", "identity", "auto"],
    ["profile", "ghost", "identity", "--set", "auto"],
  ]) {
    const ghost = observe(args, scratch);
    expect(ghost.exitCode, args.join(" ")).toBe(1);
    expect(ghost.stderr, args.join(" ")).toContain("no such profile 'ghost'");
  }
  expect(treeContents(scratch.home)).toEqual(before);
  const list = observe(["list"], scratch);
  expect(list.stdout + list.stderr).not.toContain("ghost");
  const dry = observe(["profile", "set", "identity", "auto", "--dry-run"], scratch);
  expect(dry.exitCode).toBe(0);
  expect(dry.stdout).toContain("DRY RUN: nothing was written");
  expect(dry.stdout).toContain("identity");
  expect(dry.stderr).not.toContain("identity = auto");
  expect(treeContents(scratch.home)).toEqual(before);
  // Five cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 180_000);

// What would drift silently: a flag-less dry-run init whose pinned gh account plans the credential
// narrates the probe it cannot plan in the scannable shape (a "Would" headline, two evidence lines).
// (A POSIX shell script stands in for gh; the Windows .cmd dispatch is covered by the launch tests.)
test.skipIf(process.platform === "win32")(
  "a flag-less dry-run init with a pinned gh account plans the credential and narrates the probe it cannot plan",
  () => {
    const scratch = scratchHome();
    const bin = join(scratch.home, "fake-bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "gh"),
      [
        "#!/bin/sh",
        'case "$*" in',
        '  "auth token --user work-bot --hostname github.com") echo gho_saved; exit 0;;',
        '  *) echo "unexpected gh call: $*" >&2; exit 2;;',
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const env = { ...scratch.env, PATH: `${bin}:/usr/bin:/bin`, COLUMNS: "80" };
    const dry = observe(["init", "--gh-user", "work-bot", "--dry-run"], { ...scratch, env });
    expect([dry.exitCode, dry.stderr]).toEqual([
      0,
      expect.stringContaining(
        [
          "  Would probe Direct vs the proxy, then wire every agent.",
          "    the probe runs as the landed credential",
          "    no verdict planned: the probe reads the store, not the plan",
        ].join("\n"),
      ),
    ]);
    expect(dry.stderr).not.toContain("unexpected gh call");
  },
);

interface HealthReport {
  profile: string | null;
  checks: {
    id: string;
    profile: string | null;
    status: string;
    fix?: string;
    value?: Record<string, unknown>;
  }[];
}

/** The directives a proxy profile's `env` prints: Claude's base URL and the Antigravity rendering.
 *  The rendering's key is the profile daemon's own, minted at the wiring, so its value is read
 *  back from the rendering and the shape is what is pinned. */
function proxyDirectives(
  scratch: ScratchHome,
  profileDir: string,
  port: number | string,
  format: "posix" | "powershell",
): string {
  const key = (
    JSON.parse(
      readFileSync(join(scratch.home, "antigravity", `${profileDir}.env.json`), "utf8"),
    ) as { AGY_LLM_GATEWAY_API_KEY: string }
  ).AGY_LLM_GATEWAY_API_KEY;
  const origin = `http://127.0.0.1:${port}`;
  const grokKey = (
    JSON.parse(readFileSync(join(scratch.home, "grok", `${profileDir}.env.json`), "utf8")) as {
      COPILOT_ENV_GROK_API_KEY: string;
    }
  ).COPILOT_ENV_GROK_API_KEY;
  const rows: [string, string | null][] = [
    ["ANTHROPIC_BASE_URL", origin],
    ["AGY_LLM_GATEWAY_URL", origin],
    ["AGY_LLM_GATEWAY_API_KEY", key],
    ["AGY_LLM_GATEWAY_WIRE_PROTOCOL", "openai"],
    ["AGY_LLM_GATEWAY_HEADERS", null],
    ["AGY_LLM_GATEWAY_MODELS", SEEDED_AGY_MODELS],
  ];
  // A named profile's start pins its own GROK_HOME; the default keeps grok's own home and exports none.
  if (profileDir !== "default") rows.push(["GROK_HOME", join(scratch.home, "grok", profileDir)]);
  rows.push(["COPILOT_ENV_GROK_API_KEY", grokKey]);
  // Every other grok credential or route override is unset, so the profile's wiring is the one grok reads.
  for (const name of [
    "XAI_API_KEY",
    "GROK_CODE_XAI_API_KEY",
    "GROK_CONFIG",
    "GROK_CONFIG_PATH",
    "GROK_MODELS_BASE_URL",
    "GROK_MODELS_LIST_URL",
    "GROK_AUTH_PROVIDER_COMMAND",
  ]) {
    rows.push([name, null]);
  }
  // A wired shell turns grok's auto-updater off: its starts cannot re-link `agent` over copilot-env's.
  rows.push(["GROK_DISABLE_AUTOUPDATER", "1"]);
  const line = ([name, value]: [string, string | null]): string => {
    if (format === "posix") return value === null ? `unset ${name}` : `export ${name}='${value}'`;
    return value === null
      ? `Remove-Item -LiteralPath Env:${name} -ErrorAction SilentlyContinue`
      : `$env:${name} = '${value}'`;
  };
  return `${rows.map(line).join("\n")}\n`;
}

test("each runtime verb reaches its command on the named profile: env on the port its health reports, the daemon verbs' down verdicts, the eval contracts' empty stdout, and the unknown-name refusal", () => {
  const scratch = scratchHome();
  seedProxyProfiles(scratch);
  // work's port is the one its daemon would bind, which its runtime health reports; the env
  // the shell evals points there, never at the default's pinned port.
  const runtime = observe(["profile", "work", "health", "--scope", "runtime", "--json"], scratch);
  expect(runtime.exitCode).toBe(1);
  const runtimeReport = JSON.parse(runtime.stdout) as HealthReport;
  expect(runtimeReport.profile).toBe("work");
  const portCheck = runtimeReport.checks.find((c) => c.id === "runtime.port");
  expect(portCheck).toMatchObject({ status: "fail", fix: "agent profile work start" });
  const port = portCheck?.value?.port;
  expect(port).not.toBe(PORT);
  const env = observe(["profile", "work", "env"], scratch);
  expect(env.exitCode).toBe(0);
  expect(env.stdout).toBe(proxyDirectives(scratch, "work", String(port), "posix"));
  const powershell = observe(["profile", "work", "env", "--format", "powershell"], scratch);
  expect(powershell.exitCode).toBe(0);
  expect(powershell.stdout).toBe(proxyDirectives(scratch, "work", String(port), "powershell"));
  expect(observe(["profile", "env"], scratch)).toMatchObject({
    exitCode: 0,
    stdout: proxyDirectives(scratch, "default", PORT, "posix"),
  });
  // The auth scope narrowed to work is its one credential check, passing on the stored token.
  const auth = observe(["profile", "work", "health", "--scope", "auth", "--json"], scratch);
  expect(auth.exitCode).toBe(0);
  const authReport = JSON.parse(auth.stdout) as HealthReport;
  expect(authReport.checks.map((c) => [c.id, c.profile, c.status])).toEqual([
    ["setup.auth", "work", "ok"],
  ]);
  expect(authReport.checks[0]?.value).toMatchObject({ mode: "proxy", storedToken: true });
  // The daemon verbs on a profile whose daemon never ran: the down verdict is exit 1, worded as
  // not running rather than as a refusal, and the dry-run stop plans work's own run state.
  const check = observe(["profile", "work", "start", "--check"], scratch);
  expect(check.exitCode).toBe(1);
  expect(check.stdout + check.stderr).toContain("not running");
  const stop = observe(["profile", "work", "stop"], scratch);
  expect(stop.exitCode).toBe(1);
  expect(stop.stdout + stop.stderr).toContain("nothing to stop");
  const dryStop = observe(["profile", "work", "stop", "--dry-run"], scratch);
  expect(dryStop.exitCode).toBe(1);
  expect(dryStop.stdout).toContain(join(scratch.home, "profiles", "work", ".run"));
  expect(dryStop.stdout).not.toContain(join(scratch.home, ".run"));
  // Stdout is what Codex auth.command, Claude apiKeyHelper, and the launchers eval: byte-empty
  // on every refusal. The headless refusal says nothing on stderr either, so the proof that the
  // spelling reached work's resolver (a flag Commander rejects also exits 1 with an empty stdout)
  // is the resolver's one side effect: the heartbeat on work's run state, and no other file moves.
  const workRunState = [...treeContents(scratch.home).keys()].find(
    (path) => path.startsWith(join("profiles", "work", ".run")) && path.endsWith(".state.json"),
  );
  if (workRunState === undefined) throw new Error("work has no run state to stamp");
  const beforeToken = treeContents(scratch.home);
  const askedAt = Date.now();
  const token = observe(["profile", "work", "proxy-token", "--yes"], scratch);
  expect(token.exitCode).toBe(1);
  expect(token.stdout).toBe("");
  const afterToken = treeContents(scratch.home);
  const touched = [...new Set([...beforeToken.keys(), ...afterToken.keys()])].filter(
    (path) => afterToken.get(path) !== beforeToken.get(path),
  );
  expect(touched).toEqual([workRunState]);
  const heartbeat = JSON.parse(afterToken.get(workRunState) ?? "{}") as { lastEnsureAt?: number };
  expect(heartbeat.lastEnsureAt).toBeGreaterThanOrEqual(askedAt);
  const models = observe(["profile", "work", "models", "--proxy"], scratch);
  expect(models.exitCode).toBe(1);
  expect(models.stdout).toBe("");
  expect(models.stderr).toContain("the local proxy for profile 'work' is not running");
  expect(models.stderr).toContain("agent profile work start");
  // The launch refuses before it spawns anything: the missing CLI when no claude is on PATH,
  // else the missing profile (test/commands/run/launch.e2e.test.ts pins that wording in-process). Either refusal
  // is the launch's own, so the spelling reached it rather than Commander.
  const launch = observe(["profile", "nope", "launch", "claude", "--", "x"], scratch);
  expect(launch.exitCode).toBe(1);
  expect(launch.stdout).toBe("");
  expect(launch.stderr).toMatch(/'claude' is not installed|profile 'nope' does not exist/);
  const credits = observe(["credits", "--target", "0"], scratch);
  expect(credits.exitCode).toBe(1);
  expect(credits.stderr).toContain("--target: must be between");
  // Sixteen cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 300_000);

test("the default-profile aliases are one code path with their verbs: start, stop, and models in twin homes", () => {
  const twins = [scratchHome(), scratchHome()] as const;
  for (const s of twins) {
    expect(observe(["auth", "--set", "ghu_test"], s).exitCode).toBe(0);
    expect(observe(["init", "--proxy"], s).exitCode).toBe(0);
  }
  const pairs: [string[], string[], number][] = [
    [["start", "--check"], ["profile", "start", "--check"], 1],
    [["stop"], ["profile", "stop"], 1],
    [["stop", "--dry-run"], ["profile", "stop", "--dry-run"], 1],
  ];
  for (const [alias, verb, exitCode] of pairs) {
    const seen = expectIdentical(
      { args: alias, scratch: twins[0] },
      { args: verb, scratch: twins[1] },
    );
    expect(seen.exitCode, alias.join(" ")).toBe(exitCode);
  }
  // The proxy catalog with no daemon names the daemon to start (auto would fall through to
  // Direct and the network, where the two would fail alike for the wrong reason).
  const models = expectIdentical(
    { args: ["models", "--proxy"], scratch: twins[0] },
    { args: ["profile", "models", "--proxy"], scratch: twins[1] },
  );
  expect(models.exitCode).toBe(1);
  expect(models.stderr).toContain("the local proxy is not running");
  // An alias takes no name: a word after it never runs the default's verb; the refusal names it.
  const strayName = observe(["models", "work"], twins[0]);
  expect(strayName.exitCode).toBe(1);
  expect(strayName.stdout).toBe("");
  expect(strayName.stderr).toContain("work");
  // --all is the nameless command's alone: the verb has no such flag, under any name.
  for (const args of [
    ["profile", "work", "stop", "--all"],
    ["profile", "stop", "--all"],
  ]) {
    const namedAll = observe(args, twins[0]);
    expect(namedAll.exitCode, args.join(" ")).toBe(1);
    expect(namedAll.stderr, args.join(" ")).toContain("unknown option '--all'");
  }
  // A named profile hard-fails on every arm: `--check` on a profile that does not exist is the
  // refusal, never "not running" for a daemon that never was.
  const ghost = observe(["profile", "ghost", "start", "--check"], twins[0]);
  expect(ghost.exitCode).toBe(1);
  expect(ghost.stdout).toBe("");
  expect(ghost.stderr).toContain("no such profile 'ghost'");
  // Seventeen cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 300_000);

interface Bundle {
  formatVersion: number;
  config: { global: Record<string, unknown>; profiles: Record<string, Record<string, unknown>> };
  credential: { githubToken: string | null; authProvider: string | null; ghUser: string | null };
  profiles: Record<
    string,
    { mode: string | null; authProvider: string | null; githubToken: string | null }
  >;
  modes: { codex: string; claude: string };
}

/** The three exports of one store: a named profile's bundle (its slot and section, nothing of
 *  the default's), the default's (its credential, modes, and the shared defaults, never the
 *  machine keys), and the whole store. Returns the whole store's bundle text. */
function expectScopedExports(scratch: ScratchHome): string {
  for (const args of [
    ["profile", "work", "set", "passthrough", "off"],
    ["config", "set", "proxy.small-model", "gpt-x"],
    ["config", "set", "daemon.strict-port", "true"],
  ]) {
    expect(observe(args, scratch).exitCode, args.join(" ")).toBe(0);
  }
  const named = JSON.parse(
    observe(["profile", "work", "settings", "export"], scratch).stdout,
  ) as Bundle;
  expect(named.config).toEqual({ global: {}, profiles: { work: { passthrough: "off" } } });
  expect(named.credential).toEqual({ githubToken: null, authProvider: null, ghUser: null });
  expect(Object.keys(named.profiles)).toEqual(["work"]);
  expect(named.profiles.work).toMatchObject({ mode: "proxy", authProvider: "gh-token" });
  expect(named.modes).toEqual({
    codex: "none",
    claude: "none",
    antigravity: "none",
    grok: "none",
    opencode: "none",
  });

  const byDefault = JSON.parse(
    observe(["profile", "settings", "export"], scratch).stdout,
  ) as Bundle;
  // The shared defaults (the seeded picker included) travel with the default profile; the
  // machine keys never do.
  expect(byDefault.config.global).toEqual({
    "antigravity.models": SEEDED_AGY_MODELS,
    "grok.models": SEEDED_GROK_MODELS,
    "proxy.small-model": "gpt-x",
  });
  expect(Object.keys(byDefault.config.profiles).filter((k) => k !== "default")).toEqual([]);
  expect(byDefault.credential).toMatchObject({ authProvider: "gh-token" });
  expect(byDefault.profiles).toEqual({});
  expect(byDefault.modes).toEqual({
    codex: "proxy",
    claude: "proxy",
    antigravity: "proxy",
    grok: "proxy",
    opencode: "proxy",
  });

  const whole = observe(["settings", "export"], scratch).stdout;
  const wholeBundle = JSON.parse(whole) as Bundle;
  expect(wholeBundle.config.global).toEqual({
    "antigravity.models": SEEDED_AGY_MODELS,
    "grok.models": SEEDED_GROK_MODELS,
    "daemon.port": PORT,
    "daemon.strict-port": true,
    "proxy.small-model": "gpt-x",
  });
  expect(Object.keys(wholeBundle.profiles)).toEqual(["work"]);
  return whole;
}

/** work's bundle lands work in a twin home and nothing else: the twin's own default credential
 *  and machine keys read back as they were. Returns the bundle file, for the imports below. */
function expectNamedImportLandsAlone(scratch: ScratchHome, twin: ScratchHome): string {
  expect(observe(["auth", "--set", "ghu_twin"], twin).exitCode).toBe(0);
  const bundleFile = join(twin.home, "work.json");
  writeFileSync(
    bundleFile,
    observe(["profile", "work", "settings", "export", "--with-credentials"], scratch).stdout,
  );
  const imported = observe(["profile", "work", "settings", "import", bundleFile, "--force"], twin);
  expect(imported.exitCode).toBe(0);
  expect(observe(["profile", "work", "show"], twin).stdout).toContain("provider: gh-token");
  const twinStore = JSON.parse(
    observe(["settings", "export", "--with-credentials"], twin).stdout,
  ) as Bundle;
  expect(twinStore.config).toEqual({
    global: { "daemon.port": PORT },
    profiles: { work: { passthrough: "off" } },
  });
  expect(twinStore.profiles.work).toMatchObject({
    mode: "proxy",
    authProvider: "gh-token",
    githubToken: "ghu_work",
  });
  expect(twinStore.credential).toMatchObject({
    authProvider: "gh-token",
    githubToken: "ghu_twin",
  });
  expect(twinStore.modes).toEqual({
    codex: "none",
    claude: "none",
    antigravity: "none",
    grok: "none",
    opencode: "none",
  });
  return bundleFile;
}

/** A named import reaches its profile alone: the default's Desktop entry, made stale by hand, is
 *  byte-identical after it, and a default write (`agent sync`) is what rewrites it. */
function expectNamedImportLeavesDefaultDesktopEntry(twin: ScratchHome, bundleFile: string): void {
  const desktop = join(twin.home, "claude-desktop");
  const library = join(desktop, "configLibrary");
  mkdirSync(library, { recursive: true });
  const withDesktop = {
    ...twin,
    env: { ...twin.env, COPILOT_ENV_CI_CLAUDE_DESKTOP_DIR: desktop },
  };
  expect(observe(["init", "--proxy"], withDesktop).exitCode).toBe(0);
  const meta = JSON.parse(readFileSync(join(library, META_FILENAME), "utf8")) as {
    entries: { id: string; name: string }[];
  };
  const defaultId = meta.entries.find((e) => e.name === desktopEntryName(null))?.id;
  expect(defaultId).toBeDefined();
  const defaultEntry = join(library, `${defaultId}.json`);
  const stale = readFileSync(defaultEntry, "utf8").replace(
    `http://127.0.0.1:${PORT}`,
    "http://127.0.0.1:4100",
  );
  expect(stale).not.toBe(readFileSync(defaultEntry, "utf8"));
  writeFileSync(defaultEntry, stale);
  const namedImport = observe(
    ["profile", "work", "settings", "import", bundleFile, "--force"],
    withDesktop,
  );
  expect(namedImport.exitCode).toBe(0);
  expect(readFileSync(defaultEntry, "utf8")).toBe(stale);
  expect(observe(["sync"], withDesktop).exitCode).toBe(0);
  expect(readFileSync(defaultEntry, "utf8")).not.toBe(stale);
}

/** The whole store is not one profile's bundle: refused, at 80 columns with the table stacked and
 *  the recovery command on one line however long the path; a preview's refusal keeps the preview
 *  (its recovery carries --dry-run too, and down a pipe with no COLUMNS nothing wraps). */
function expectWholeStoreRefused(twin: ScratchHome, whole: string): void {
  const wholeFile = join(twin.home, "all.json");
  writeFileSync(wholeFile, whole);
  const refused = observe(["profile", "work", "settings", "import", wholeFile, "--force"], {
    ...twin,
    env: { ...twin.env, COLUMNS: "80" },
  });
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr).toContain(
    [
      "Pick one:",
      `  ${rollbackCommand(wholeFile)} --force`,
      "    import the whole store",
      "",
      "  agent profile [<name>] settings export",
      "    export one profile's bundle",
    ].join("\n"),
  );
  const previewed = observe(
    ["profile", "work", "settings", "import", wholeFile, "--force", "--dry-run"],
    twin,
  );
  expect(previewed.exitCode).toBe(1);
  expect(previewed.stderr).toContain(`${wholeFile} is not a bundle of profile 'work' alone.`);
  expect(previewed.stderr).toContain(
    `\n  ${rollbackCommand(wholeFile)} --force --dry-run  import the whole store\n`,
  );
}

/** A daemon home with no store slot is not a profile an export can carry: refused with its
 *  repair, so no bundle exists that its own import would refuse. A fresh machine's empty
 *  whole-store export (no keys, no credential, no slot, no mode) carries no slot for work: read
 *  as work's bundle it would clear work's preferences and land nothing, so it is refused and the
 *  store is untouched. */
function expectSlotlessBundlesRefused(twin: ScratchHome): void {
  mkdirSync(join(twin.home, "profiles", "ghost"), { recursive: true });
  const eighty = { ...twin, env: { ...twin.env, COLUMNS: "80" } };
  const homeOnly = observe(["profile", "ghost", "settings", "export"], eighty);
  expect(homeOnly.exitCode).toBe(1);
  expect(homeOnly.stdout).toBe("");
  expect(homeOnly.stderr).toContain(
    [
      "profile 'ghost' has no store slot.",
      "  half-created: its daemon home exists",
      "Fix:",
      "  agent profile ghost add --direct|--proxy  re-create it",
    ].join("\n"),
  );
  const emptyFile = join(twin.home, "empty.json");
  writeFileSync(
    emptyFile,
    JSON.stringify({
      formatVersion: 2,
      config: { global: {}, profiles: {} },
      credential: { githubToken: null, authProvider: null, ghUser: null },
      profiles: {},
      modes: { codex: "none", claude: "none", antigravity: "none", grok: "none", opencode: "none" },
    }),
  );
  const beforeEmpty = observe(["settings", "export"], twin).stdout;
  const empty = observe(["profile", "work", "settings", "import", emptyFile, "--force"], twin);
  expect(empty.exitCode).toBe(1);
  expect(empty.stderr).toContain("carries no slot for profile 'work'");
  expect(observe(["settings", "export"], twin).stdout).toBe(beforeEmpty);
}

test("profile settings is one profile's bundle: a named profile's slot and section, the default's credential, modes, and shared defaults; its import lands that profile alone and refuses the whole store", () => {
  const scratch = scratchHome();
  seedProxyProfiles(scratch);
  const whole = expectScopedExports(scratch);
  const twin = scratchHome();
  const bundleFile = expectNamedImportLandsAlone(scratch, twin);
  expectNamedImportLeavesDefaultDesktopEntry(twin, bundleFile);
  expectWholeStoreRefused(twin, whole);
  expectSlotlessBundlesRefused(twin);
  // Sixteen cold CLI spawns; generous headroom for loaded Windows CI runners.
}, 300_000);
