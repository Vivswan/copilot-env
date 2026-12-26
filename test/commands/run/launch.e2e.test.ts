import { afterEach } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { constants } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { poll } from "@std/async";
import {
  type LaunchAction,
  type LaunchFlags,
  parseLaunchAction,
  prepareLaunch,
  runLaunch,
} from "../../../src/commands/run/launch.ts";
import {
  resetIntegrationIdentityCache,
  setIntegrationProbeFetch,
} from "../../../src/copilot/integration_identity.ts";
import { renderGatewayEnv } from "../../../src/harness/antigravity/env.ts";
import { directHelperCommand, proxyHelperCommand } from "../../../src/harness/claude/config.ts";
import { settingsPathFor } from "../../../src/harness/claude/paths.ts";
import { staleCodexHomeExportLine } from "../../../src/harness/codex/home.ts";
import { codexConfigPath } from "../../../src/harness/codex/paths.ts";
import type { LaunchPlan } from "../../../src/harness/harness.ts";
import { wireManagedAgents } from "../../../src/harness/wiring/named.ts";
import type { FileChange } from "../../../src/lib/fs/dry_run.ts";
import { forgetReported } from "../../../src/lib/fs/report_write.ts";
import { getSanitizedHostname } from "../../../src/lib/os/hostname.ts";
import { pidLiveness } from "../../../src/lib/os/pid.ts";
import { renderModelAliases } from "../../../src/proxy/model_aliases.ts";
import { CopilotEnvConfig } from "../../../src/store/env_config.ts";
import { CopilotEnvState } from "../../../src/store/env_state.ts";
import { CopilotApiPaths } from "../../../src/store/paths.ts";
import { parseProfileName } from "../../../src/store/profile.ts";
import {
  stageGrokBinary,
  writeClaudeSettings,
  writeCodexConfigToml,
  writeGrokWiring,
  writeRunState,
} from "../../helpers/agent_files.ts";
import { dryRunChanges } from "../../helpers/dry_run.ts";
import {
  type AgentHomes,
  agentHomeEnv,
  envSnapshot,
  isolateAgentHomes,
} from "../../helpers/env.ts";
import { spawnDaemonShapedChild } from "../../helpers/fakes/daemon.ts";
import { freePort, portState } from "../../helpers/net.ts";
import { captureChannels } from "../../helpers/output.ts";
import { bunRunArgs, CLI_ENTRY, runCli, spawnChild } from "../../helpers/run.ts";
import { expect, tempDir, test } from "../../helpers/testing.ts";

const WORK = parseProfileName("work");

const skipWin = test.skipIf(process.platform === "win32");

const restoreEnv = envSnapshot(["PATH", "GROK_BIN_DIR", "GROK_DEFAULT_MODEL"]);
let roots: string[] = [];
afterEach(() => {
  setIntegrationProbeFetch(null);
  resetIntegrationIdentityCache();
  restoreEnv();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots = [];
});
function e2eRoot(): string {
  const root = tempDir("copilot-launch-");
  roots.push(root);
  return root;
}

/** The homes the in-process plans read and, on the overlay, write. */
function scratchState(): AgentHomes {
  const homes = isolateAgentHomes("copilot-launch-state-");
  roots.push(homes.dir);
  return homes;
}

// --- the alias table ------------------------------------------------------------

test("renderModelAliases wraps a long alias list inside its own column at width 80", () => {
  const targets = { sonnet: "claude-sonnet-4.5", gpt: "gpt-5" };
  const mappings: Record<string, string> = {
    "claude-3-5-sonnet-20241022": targets.sonnet,
    "claude-3-7-sonnet-20250219": targets.sonnet,
    "claude-sonnet-4-20250514": targets.sonnet,
    "claude-sonnet-4-5-20250929": targets.sonnet,
    "gpt-4o": targets.gpt,
    "gpt-4.1": targets.gpt,
  };
  const [title, ...rows] = renderModelAliases(mappings, 80, false).split("\n");
  expect(title).toBe("Model aliases (6 -> 2 models):");
  expect(rows.length).toBeGreaterThan(2);
  for (const row of rows) {
    expect(row.length).toBeLessThanOrEqual(80);
    // A continuation line sits under the alias column, never under the target column.
    if (!row.startsWith("   claude-sonnet-4.5  <-") && !row.startsWith("   gpt-5  ")) {
      expect(row).toMatch(/^ {26}\S/);
    }
  }
  // Wrapping drops no alias and moves none to another target's row.
  const text = rows.join(" ").replace(/\s+/g, " ");
  for (const target of Object.values(targets)) {
    const sources = Object.keys(mappings)
      .filter((s) => mappings[s] === target)
      .sort();
    expect(text).toContain(`${target} <- ${sources.join(", ")}`);
  }
  expect(renderModelAliases(mappings, null, false).split("\n")).toHaveLength(3);
});

// --- parseLaunchAction ----------------------------------------------------------

// What would drift silently: `agent profile launch grok` (and so `gk`) wiring and starting an
// agent `grok.enabled` switched off.
test("parseLaunchAction refuses a harness that is off, naming the switch; a managed one parses", () => {
  scratchState();
  new CopilotEnvConfig().set({ "grok.enabled": false });
  const off = () => parseLaunchAction({ cli: "grok", args: [] });
  expect(off).toThrow("Grok is off");
  expect(off).toThrow("agent config set grok.enabled true");
  expect(parseLaunchAction({ cli: "codex", args: [] })).toMatchObject({ kind: "codex" });
});

// One flag shape per row. The shell rc launcher (`cl --profile work --resume`) hands the whole tail
// through as args, so a LEADING pair is hoisted; a non-leading pair, or one after an explicit flag,
// is the agent CLI's own business, and copilot never hoists.
test("parseLaunchAction: each flag shape parses to its action or is rejected naming the rule", () => {
  const rows: Array<{ flags: LaunchFlags } & ({ action: LaunchAction } | { throws: string })> = [
    {
      flags: { cli: "claude", args: ["--profile", "work", "--resume"] },
      action: { kind: "claude", profile: WORK, relaxed: false, args: ["--resume"] },
    },
    {
      flags: { cli: "codex", args: ["--profile", "work"] },
      action: { kind: "codex", profile: WORK, relaxed: false, args: [] },
    },
    {
      flags: { cli: "claude", args: ["--resume", "--profile", "work"] },
      action: {
        kind: "claude",
        profile: null,
        relaxed: false,
        args: ["--resume", "--profile", "work"],
      },
    },
    {
      flags: { cli: "copilot", args: ["--profile", "work"] },
      action: { kind: "copilot", relaxed: false, args: ["--profile", "work"] },
    },
    // The explicit flag wins; the pair then rides through.
    {
      flags: { cli: "claude", profile: "work", args: ["--profile", "other"] },
      action: { kind: "claude", profile: WORK, relaxed: false, args: ["--profile", "other"] },
    },
    {
      flags: { cli: "copilot", profile: "work", args: [] },
      throws: "copilot takes no profile",
    },
    { flags: { cli: "claude", profile: "", args: [] }, throws: "invalid profile name" },
    // A hoisted name goes through the same smart constructor as the flag.
    { flags: { cli: "codex", args: ["--profile", "NOT VALID"] }, throws: "invalid profile name" },
    // `--profile` with an EMPTY next arg is not a pair (the rc `-n "$2"` guard): both tokens pass.
    {
      flags: { cli: "claude", args: ["--profile", ""] },
      action: { kind: "claude", profile: null, relaxed: false, args: ["--profile", ""] },
    },
  ];
  for (const row of rows) {
    const parsed = (): { action: LaunchAction } | { throws: string } => {
      try {
        return { action: parseLaunchAction(row.flags) };
      } catch (e) {
        return { throws: (e as Error).message };
      }
    };
    const got = parsed();
    if ("throws" in row) {
      const message = "throws" in got ? got.throws : `parsed: ${JSON.stringify(got.action)}`;
      expect({ flags: row.flags, message }).toEqual({
        flags: row.flags,
        message: expect.stringContaining(row.throws),
      });
    } else {
      expect({ flags: row.flags, ...got }).toEqual({ flags: row.flags, action: row.action });
    }
  }
});

// --- prepareLaunch over a scratch state ------------------------------------------------

const CLAUDE_FLAGS = ["--permission-mode", "auto", "--enable-auto-mode"];

/** A Direct profile whose wiring hook re-renders from a probed pair: the probe it runs for a slot
 *  without a stored pair is stubbed to accept. */
function seedDirectProfile(): void {
  new CopilotEnvState().commitProfile(WORK, {
    credential: { kind: "stored", provider: "gh-token", token: "tok" },
    mode: "direct",
  });
  setIntegrationProbeFetch(() =>
    Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 })),
  );
}

// A named profile by slot state: a partial slot hard-fails with the repair line rather than
// falling back to the default credential; a complete Direct slot never touches the proxy, its
// hook re-renders both agents from the slot (the writes are the plan), Claude gets the profile's
// settings file with the shell's base URL scrubbed unconditionally, and Codex is pinned to the
// home the sync resolved.
test("--profile: a partial slot hard-fails naming its gap; a Direct slot syncs both agents and launches without the proxy", async () => {
  const homes = scratchState();
  await expect(
    prepareLaunch({ kind: "codex", profile: WORK, relaxed: false, args: [] }),
  ).rejects.toThrow(
    "profile 'work' does not exist - create it with `agent profile work add --direct|--proxy`",
  );
  const state = new CopilotEnvState();
  state.commitProfile(WORK, {
    credential: { kind: "stored", provider: "gh-token", token: "tok" },
    mode: "proxy",
  });
  state.clearCredential(WORK);
  await expect(
    prepareLaunch({ kind: "claude", profile: WORK, relaxed: false, args: [] }),
  ).rejects.toThrow(
    "profile 'work' has no credential - repair it with `agent profile work auth` or `agent profile work add`",
  );
  seedDirectProfile();
  const settings = settingsPathFor(homes.claudeHome, WORK);
  const codexConfig = codexConfigPath(homes.codexHome);
  const rows: Array<{ action: LaunchAction; plan: LaunchPlan }> = [
    {
      action: { kind: "claude", profile: WORK, relaxed: false, args: ["--resume"] },
      plan: {
        command: "claude",
        args: ["--settings", settings, ...CLAUDE_FLAGS, "--resume"],
        env: { CLAUDE_CODE_NO_FLICKER: "1" },
        scrub: ["ANTHROPIC_BASE_URL"],
      },
    },
    {
      action: { kind: "codex", profile: WORK, relaxed: true, args: ["--resume"] },
      plan: {
        command: "codex",
        args: [
          "--profile",
          "work",
          "--dangerously-bypass-approvals-and-sandbox",
          "--dangerously-bypass-hook-trust",
          "--resume",
        ],
        env: { CODEX_HOME: homes.codexHome },
        scrub: ["CODEX_HOME"],
      },
    },
  ];
  for (const row of rows) {
    // Each launch on its own overlay: its hook alone must re-render BOTH agents from the slot, in
    // the slot's mode (a Direct base URL in each file, never the proxy's).
    const { changes, result } = await dryRunChanges(() => prepareLaunch(row.action));
    expect(result).toEqual(row.plan);
    const baseUrlOf = (path: string, key: string): unknown =>
      changes.find((c) => c.path === path)?.attributes.find((attr) => attr.key === key)?.next;
    expect(baseUrlOf(settings, "env.ANTHROPIC_BASE_URL"), row.action.kind).toBe(DIRECT_BASE);
    expect(
      baseUrlOf(codexConfig, "model_providers.copilot-env-work.base_url"),
      row.action.kind,
    ).toBe(DIRECT_BASE);
  }
});

// The Codex profile launch is where a stale wiring is felt, so a failed refresh must not block it:
// the failure is said and the existing config is launched.
test("codex --profile: a failed wiring refresh warns and launches with the existing config", async () => {
  const homes = scratchState();
  seedDirectProfile();
  // A plain file where the Claude home should be: the settings write (mkdir over a file) fails for
  // any uid, and the hook's wiring fails with it.
  writeFileSync(homes.claudeHome, "");
  let plan: LaunchPlan | null = null;
  const { stderr } = await captureChannels(async () => {
    ({ result: plan } = await dryRunChanges(() =>
      prepareLaunch({ kind: "codex", profile: WORK, relaxed: false, args: [] }),
    ));
  });
  expect(stderr).toContain(
    "agent profile launch: could not refresh the profile wiring; launching with the existing config (",
  );
  expect(plan).toEqual({
    command: "codex",
    args: ["--profile", "work"],
    env: { CODEX_HOME: homes.codexHome },
    scrub: ["CODEX_HOME"],
  });
});

// What would drift silently: the named launch's re-render no longer restoring a managed field a
// hand edit changed (the default's token pasted into settings-<name>.json would answer for the
// profile, the fallback a named profile never takes), or an untouched file said as `rewritten` on
// every start (the seat run of 2026-12-11: a byte-identical settings-<name>.json read as
// rewritten after the prompt).
test("--profile on a Direct slot: the re-render heals a hand-edited settings file and says rewritten; an untouched file is unchanged, and the dry run plans no write for it", async () => {
  const homes = scratchState();
  seedDirectProfile();
  await captureChannels(() => wireManagedAgents(WORK, "direct", false, "probe"));
  const settings = settingsPathFor(homes.claudeHome, WORK);
  const readEnv = (): Record<string, unknown> =>
    (JSON.parse(readFileSync(settings, "utf8")) as { env: Record<string, unknown> }).env;
  // A real start's wiring step, its ledger lines captured (the path's earlier epoch in this
  // process forgotten first, so the line prints again).
  const launch = async (): Promise<string> => {
    forgetReported(settings);
    const { stderr } = await captureChannels(
      async () => {
        const plan = await prepareLaunch({
          kind: "claude",
          profile: WORK,
          relaxed: false,
          args: [],
        });
        expect(plan?.command).toBe("claude");
      },
      { writeReports: true },
    );
    return stderr;
  };

  // The default's token pasted over the blank override: the start restores the blank and starts.
  writeFileSync(
    settings,
    `${JSON.stringify({ env: { ...readEnv(), ANTHROPIC_AUTH_TOKEN: "ghu_pasted" } }, null, 2)}\n`,
  );
  expect(await launch()).toContain(`rewritten -> ${settings}`);
  expect(readEnv().ANTHROPIC_AUTH_TOKEN).toBe("");

  // Untouched: the same bytes land again, said as unchanged, never rewritten.
  const again = await launch();
  expect(again).toContain(`unchanged -> ${settings}`);
  expect(again).not.toContain("rewritten ->");

  // The dry run's record of the same start: every file already holds its bytes, so no row is a
  // write; the settings file's row reads unchanged, as the ledger's line did.
  const { changes } = await dryRunChanges(() =>
    prepareLaunch({ kind: "claude", profile: WORK, relaxed: false, args: [] }),
  );
  expect(changes.filter((change) => change.verdict !== "same")).toEqual([]);
  expect(changes.find((change) => change.path === settings)?.verdict).toBe("same");
});

function seedDefault(mode: "direct" | "proxy"): void {
  const state = new CopilotEnvState();
  state.setCredential(null, { kind: "stored", provider: "gh-token", token: "tok" });
  state.recordDefaultMode(mode);
  setIntegrationProbeFetch(() =>
    Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 })),
  );
}

function plannedValue(changes: FileChange[], path: string, key: string): unknown {
  return changes.find((c) => c.path === path)?.attributes.find((row) => row.key === key)?.next;
}

// A cold start may move the port, so the default proxy launch ensures the daemon FIRST and wires
// after it: the config the wire bakes carries the port the start took, never the stale record.
test("codex default proxy: the daemon is ensured before the wiring, which bakes the port the start took", async () => {
  const homes = scratchState();
  seedDefault("proxy");
  new CopilotEnvConfig().set({ "daemon.auto-start": true });
  // A port left by a daemon that is gone: the start does not honor it for the default profile.
  writeRunState({ port: 9999 });
  const { changes, result } = await dryRunChanges(() =>
    prepareLaunch({ kind: "codex", profile: null, relaxed: false, args: [] }),
  );
  expect(result).toEqual({
    command: "codex",
    args: [],
    env: { CODEX_HOME: homes.codexHome },
    scrub: ["CODEX_HOME"],
  });
  const started = plannedValue(changes, new CopilotApiPaths().stateFile, "port");
  expect(typeof started).toBe("number");
  expect(started).not.toBe(9999);
  expect(
    plannedValue(changes, codexConfigPath(homes.codexHome), "model_providers.copilot-env.base_url"),
  ).toBe(`http://127.0.0.1:${started}/v1`);
});

// Codex parses `model_catalog_json` at startup, so a direct default launch refreshes the catalog
// while preparing and the plan is returned only once the refresh is through: the attempt is
// recorded as it starts, and the reference sync that follows the generation (here: stripping the
// reference to an unusable file) is in the plan too. The catalog is Codex's, so Claude's launch
// touches neither.
test("codex default direct: the catalog refresh runs to completion inside the preparation; claude's launch never runs it", async () => {
  const homes = scratchState();
  seedDefault("direct");
  new CopilotEnvConfig().set({ "codex.model-catalog": true });
  const paths = new CopilotApiPaths();
  mkdirSync(homes.proxyHome, { recursive: true });
  writeFileSync(paths.codexModelCatalogFile, "not a catalog\n");
  writeCodexConfigToml(homes.codexHome, { baseUrl: DIRECT_BASE });
  const config = codexConfigPath(homes.codexHome);
  // Top level, ahead of the provider table the fixture ends with.
  writeFileSync(
    config,
    `model_catalog_json = ${JSON.stringify(paths.codexModelCatalogFile)}\n${readFileSync(
      config,
      "utf8",
    )}`,
  );
  const rowsOf = async (kind: "codex" | "claude"): Promise<[unknown, unknown]> => {
    const { changes } = await dryRunChanges(() =>
      prepareLaunch({ kind, profile: null, relaxed: false, args: [] }),
    );
    return [
      plannedValue(changes, paths.stateStoreFile, "global.codexCatalogLastAttemptMs"),
      changes
        .find((c) => c.path === config)
        ?.attributes.find((row) => row.key === "model_catalog_json")?.status,
    ];
  };
  const [attempt, reference] = await rowsOf("codex");
  expect(typeof attempt).toBe("number");
  expect(reference).toBe("remove");
  expect(await rowsOf("claude")).toEqual([undefined, undefined]);
});

test("copilot: the managed flag set verbatim, client telemetry off among it, --relaxed adds --allow-all", async () => {
  expect(await prepareLaunch({ kind: "copilot", relaxed: false, args: ["hey"] })).toEqual({
    command: "copilot",
    args: [
      "--autopilot",
      "--enable-reasoning-summaries",
      "--experimental",
      "--disable-client-telemetry",
      "hey",
    ],
    env: {},
    scrub: [],
  });
  expect(await prepareLaunch({ kind: "copilot", relaxed: true, args: [] })).toEqual({
    command: "copilot",
    args: [
      "--autopilot",
      "--enable-reasoning-summaries",
      "--experimental",
      "--disable-client-telemetry",
      "--allow-all",
    ],
    env: {},
    scrub: [],
  });
});

// --- the grok CLI at its install dir -------------------------------------------------

// The Grok installer links grok into ~/.grok/bin (GROK_BIN_DIR moves it) and puts ~/.grok/bin on
// PATH through the rc file $SHELL names, so a shell $SHELL does not name (zsh under a bash $SHELL)
// can have the binary and not the PATH entry: `gk` said grok was not installed and sent the user
// to `agent shell clis`. The launch looks where the installer put it once PATH has nothing,
// GROK_BIN_DIR first, and spawns what it found; with nothing there the message stands.
test("grok: a PATH without grok resolves the binary at its install dir, GROK_BIN_DIR first; with nothing there the launch refuses as not installed", async () => {
  const homes = scratchState();
  seedDefault("direct");
  writeGrokWiring(
    homes.grokHome,
    null,
    { mode: "direct", baseUrl: DIRECT_BASE, integrationId: null },
    ["claude-haiku-5.5"],
    "tok",
  );
  const emptyBin = join(homes.dir, "empty-bin");
  mkdirSync(emptyBin);
  process.env.PATH = emptyBin;
  // The runner's own grok knobs would move the install dir or pick a model outside the fixture.
  delete process.env.GROK_BIN_DIR;
  delete process.env.GROK_DEFAULT_MODEL;
  const action: LaunchAction = { kind: "grok", profile: null, relaxed: false, args: ["--version"] };
  const dryRunLine = async (): Promise<string> =>
    (await captureChannels(() => runLaunch(action, true))).stderr;

  await expect(captureChannels(() => runLaunch(action, true))).rejects.toThrow(
    "'grok' is not installed. Run 'agent shell clis' to install the agent CLIs.",
  );

  const installed = stageGrokBinary(join(homes.dir, ".grok", "bin"));
  expect(await dryRunLine()).toContain(`Would launch grok (${installed}) --version with `);

  const moved = stageGrokBinary(join(homes.dir, "grok-bin"));
  process.env.GROK_BIN_DIR = dirname(moved);
  expect(await dryRunLine()).toContain(`Would launch grok (${moved}) --version with `);
});

// --- POSIX end-to-end against fake agent CLIs -------------------------------------

function fakeCliBin(root: string, command: string, exitCode = 0): string {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const relayProbe = command === "agy" ? [relayProbeLine("RELAY_HTTP")] : [];
  // One indexed line per argv element, so word boundaries are pinned exactly
  // (a joined "$*" could not tell one "x y" argument from two).
  const script = [
    "#!/bin/sh",
    'echo "ARGS=$*"',
    'i=0; for a in "$@"; do i=$((i+1)); echo "ARG$i=[$a]"; done',
    // biome-ignore-start lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansions in the fake agent's script
    'echo "BASE=${ANTHROPIC_BASE_URL-unset}"',
    'echo "FLICKER=${CLAUDE_CODE_NO_FLICKER-unset}"',
    'echo "SANDBOX=${IS_SANDBOX-unset}"',
    'echo "CODEX_HOME=${CODEX_HOME-unset}"',
    'echo "GATEWAY=${AGY_LLM_GATEWAY_URL-unset}"',
    'echo "PROXY=${AGY_LLM_GATEWAY_PROXY_URL-unset}"',
    // biome-ignore-end lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansions in the fake agent's script
    ...relayProbe,
    `exit ${exitCode}`,
    "",
  ].join("\n");
  writeFileSync(join(bin, command), script);
  chmodSync(join(bin, command), 0o755);
  return bin;
}

/** A fake agy asks its gateway over HTTP and prints `<marker>=<status>`: a relay the launcher hosts
 *  answers while the fake runs (any status is the relay's own answer, a 502 for the unreachable host
 *  the rendering names). */
function relayProbeLine(marker: string): string {
  return `"$FAKE_BUN" -e 'try { const r = await fetch(process.env.AGY_LLM_GATEWAY_URL + "/v1/models"); console.log("${marker}=" + r.status); } catch { console.log("${marker}=none"); }'`;
}

/** The default profile's Direct rendering for agy, naming `host` as Copilot. */
function writeDirectGateway(root: string, host: string): void {
  const envPath = join(root, "api-home", "antigravity", "default.env.json");
  mkdirSync(dirname(envPath), { recursive: true });
  writeFileSync(
    envPath,
    JSON.stringify(
      renderGatewayEnv({
        route: { mode: "direct", baseUrl: host, integrationId: null },
        token: "gho_example",
        models: ["claude-haiku-5.5"],
      }),
    ),
  );
}

function launchEnv(
  root: string,
  bin: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  // IS_SANDBOX is what the direct launch under test decides; a harness that set it
  // for THIS process (Claude Code's sandbox does) must not leak into the assertions.
  const { IS_SANDBOX: _sandbox, ...inherited } = process.env;
  // A gateway the runner's shell exported for agy would reach the fake agy of a launch that does
  // not scrub it, and a runner's proxy would carry the fake agy's loopback request or the relay's
  // upstream one away; the launch under test sets its own.
  for (const key of Object.keys(inherited)) {
    if (/^(AGY_LLM_GATEWAY_|(HTTPS?|ALL|NO)_PROXY$)/i.test(key)) delete inherited[key];
  }
  return {
    ...inherited,
    CONSOLA_LEVEL: "5",
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    // The fake agy's relay probe runs under the suite's own bun; both NO_PROXY spellings, since Bun reads the lowercase one first.
    FAKE_BUN: process.execPath,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    ...agentHomeEnv(root, { proxyHome: join(root, "api-home") }),
    ...extra,
  };
}

const DIRECT_BASE = "https://api.githubcopilot.com";

function recordedMode(root: string): string | undefined {
  const statePath = join(root, "api-home", "state.json");
  if (!existsSync(statePath)) return undefined;
  const state = JSON.parse(readFileSync(statePath, "utf8")) as {
    profiles?: { default?: { mode?: string } };
  };
  return state.profiles?.default?.mode;
}

/** What the wiring command records: the launcher reads the default slot's mode, never settings.json. */
function recordDefault(root: string, mode: "direct" | "proxy"): void {
  mkdirSync(join(root, "api-home"), { recursive: true });
  writeFileSync(
    join(root, "api-home", "state.json"),
    `${JSON.stringify({ profiles: { default: { mode } } })}\n`,
  );
}

skipWin("e2e: a direct Claude launch composes flags and scrubs a stale local URL", () => {
  const root = e2eRoot();
  const bin = fakeCliBin(root, "claude", 7);
  recordDefault(root, "direct");
  writeClaudeSettings(join(root, ".claude"), {
    apiKeyHelper: directHelperCommand(),
    baseUrl: DIRECT_BASE,
  });
  const res = runCli(["profile", "launch", "claude", "--", "--resume", "x y"], {
    env: { ...launchEnv(root, bin), ANTHROPIC_BASE_URL: "http://127.0.0.1:4141" },
  });
  expect(res.stdout).toContain("ARGS=--permission-mode auto --enable-auto-mode --resume x y");
  expect(res.stdout).toContain("ARG4=[--resume]");
  expect(res.stdout).toContain("ARG5=[x y]");
  expect(res.stdout).not.toContain("ARG6=");
  expect(res.stdout).toContain("BASE=unset");
  expect(res.stdout).toContain("FLICKER=1");
  expect(res.stdout).toContain("SANDBOX=unset");
  expect(res.exitCode).toBe(7); // the agent's own exit code passes through
});

skipWin("e2e: %VAR% / $VAR user args arrive literally (no shell between us and the CLI)", () => {
  // The vars are DEFINED so an expansion would be visible: any shell hop between `agent profile launch`
  // and the CLI would substitute these.
  const root = e2eRoot();
  const bin = fakeCliBin(root, "claude");
  recordDefault(root, "direct");
  writeClaudeSettings(join(root, ".claude"), {
    apiKeyHelper: directHelperCommand(),
    baseUrl: DIRECT_BASE,
  });
  const res = runCli(["profile", "launch", "claude", "--", "%USERPROFILE%", "$HOME", "`whoami`"], {
    env: launchEnv(root, bin),
  });
  expect(res.stdout).toContain("ARG4=[%USERPROFILE%]");
  expect(res.stdout).toContain("ARG5=[$HOME]");
  expect(res.stdout).toContain("ARG6=[`whoami`]");
  expect(res.exitCode).toBe(0);
});

// agy on Direct speaks to Copilot itself, and Copilot drops its system message shape for the
// Claude models, so the launcher puts a loopback relay between the two for exactly the child's
// lifetime: the child's gateway variable names the relay while the rendering keeps the host's
// URL, the relay answers the child's requests while it runs, and the port is closed once the
// child is gone. agy's own gateway proxy leaves the child and rides on the relay's Copilot hop,
// where a proxy stand-in that refuses every connection it counts makes that hop fail fast and the
// relay's own 502 is the answer the fake sees. The rendering names a host under the reserved
// `.invalid` TLD, so no real host is ever asked. The stand-in is a child of its own: runCli blocks
// this process, so a listener here could never answer the relay.
skipWin(
  "e2e: a direct agy launch hands the child a loopback relay in place of the rendering's URL, serving while it runs and closed once it exits, takes agy's gateway proxy for its own hop, and names both in a dry run",
  async () => {
    const root = e2eRoot();
    const bin = fakeCliBin(root, "agy", 5);
    recordDefault(root, "direct");
    const host = "https://copilot.invalid";
    const proxyPort = await freePort();
    const proxy = `http://127.0.0.1:${proxyPort}`;
    const hitsFile = join(root, "proxy-hits.txt");
    const standIn = join(root, "proxy_stand_in.ts");
    writeFileSync(
      standIn,
      [
        'import { appendFileSync } from "node:fs";',
        'import { createServer } from "node:http";',
        "const [port, hits] = process.argv.slice(2);",
        "const server = createServer((_req, res) => { res.writeHead(502); res.end(); });",
        // The relay's hop to an https host is a CONNECT naming it; a bare TCP connect (the readiness
        // probe below) records nothing. A refusal the relay's fetch reads at once.
        'server.on("connect", (req, socket) => {',
        '  appendFileSync(hits, String(req.url) + "\\n");',
        '  socket.end("HTTP/1.1 502 Bad Gateway\\r\\nConnection: close\\r\\nContent-Length: 0\\r\\n\\r\\n");',
        "});",
        'server.listen(Number(port), "127.0.0.1");',
        "",
      ].join("\n"),
    );
    const proxyChild = spawnChild(process.execPath, {
      args: [...bunRunArgs(), standIn, String(proxyPort), hitsFile],
    });
    try {
      await poll(
        () => portState(proxyPort),
        (state) => state === "listening",
        { interval: 50 },
      );
      writeDirectGateway(root, host);
      const env = launchEnv(root, bin, { AGY_LLM_GATEWAY_PROXY_URL: proxy });
      const res = runCli(["profile", "launch", "agy", "--", "--version"], { env });
      const gateway = /GATEWAY=(http:\/\/127\.0\.0\.1:\d+)$/m.exec(res.stdout)?.[1];
      expect(gateway, res.stdout + res.stderr).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(res.stdout).toContain("PROXY=unset");
      expect(res.stdout).toMatch(/RELAY_HTTP=\d{3}$/m);
      // The relay's Copilot hop went to agy's proxy: the CONNECT names the rendering's host.
      expect(existsSync(hitsFile) ? readFileSync(hitsFile, "utf8") : "").toContain(
        "copilot.invalid:443",
      );
      expect(res.stdout).toContain("ARGS=--version");
      expect(res.exitCode).toBe(5); // the agent's own exit code passes through
      expect(await portState(Number(new URL(gateway ?? "").port))).toBe("refused");

      const dry = runCli(["profile", "launch", "agy", "--dry-run", "--", "--version"], { env });
      expect(dry.stderr).toContain(
        `AGY_LLM_GATEWAY_URL on a loopback relay to ${host} through ${proxy}/.`,
      );
      expect(dry.stdout).not.toContain("ARGS=");
      expect(dry.exitCode).toBe(0);
    } finally {
      proxyChild.kill();
      await proxyChild.exited;
    }
  },
);

/** The real launcher over a fake agy (`script`) in Direct mode, with its stdout as lines. Leaving
 *  the loop early does not cancel the pipe. */
function launchFakeAgy(
  script: string,
  extra: Record<string, string> = {},
): { launcher: Bun.Subprocess<"ignore", "pipe", "inherit">; lines: AsyncIterable<string> } {
  const root = e2eRoot();
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "agy"), script);
  chmodSync(join(bin, "agy"), 0o755);
  recordDefault(root, "direct");
  writeDirectGateway(root, "https://copilot.invalid");
  const launcher = spawnChild(process.execPath, {
    args: [...bunRunArgs(), CLI_ENTRY, "profile", "launch", "agy", "--", "--version"],
    env: launchEnv(root, bin, extra),
    clearEnv: true,
  });
  // Bun types its pipe as the web stream alone; Node's `fromWeb` wants its own spelling of the same object.
  const stdout = launcher.stdout as unknown as Parameters<typeof Readable.fromWeb>[0];
  return { launcher, lines: createInterface({ input: Readable.fromWeb(stdout) }) };
}

/** The fake agy's pid, from its `AGY_PID=<pid>` line; a whole line, so the pid is complete. */
function agyPidOf(line: string): number | undefined {
  const pid = /^AGY_PID=(\d+)$/.exec(line)?.[1];
  return pid === undefined ? undefined : Number(pid);
}

// A Ctrl-C in a foreground session reaches agy and the launcher alike. agy handles it as a turn
// cancel and lives on, so the launcher must too: the relay goes with it. The fake traps SIGINT, and
// both processes get the signal as a terminal would deliver it; the relay must still answer after.
skipWin(
  "e2e: a SIGINT the child handles leaves the launcher and its relay serving until the child exits, whose exit code still passes through",
  async () => {
    const script = [
      "#!/bin/sh",
      'trap "echo TRAPPED" INT',
      'echo "AGY_PID=$$"',
      // The trap runs between two sleeps and the loop carries on, as a TUI carries on after a cancel.
      "i=0; while [ $i -lt 20 ]; do sleep 0.1; i=$((i+1)); done",
      relayProbeLine("RELAY_HTTP_AFTER"),
      "exit 7",
      "",
    ].join("\n");
    // A proxy port nothing listens on: the relay's Copilot hop is refused at once, no DNS asked.
    const { launcher, lines } = launchFakeAgy(script, {
      AGY_LLM_GATEWAY_PROXY_URL: `http://127.0.0.1:${await freePort()}`,
    });
    // One iteration to the end collects what the fake prints after the signal.
    const output: string[] = [];
    for await (const line of lines) {
      output.push(line);
      const agyPid = agyPidOf(line);
      if (agyPid === undefined) continue;
      // The terminal's delivery: the foreground group, child and launcher both.
      process.kill(agyPid, "SIGINT");
      process.kill(launcher.pid, "SIGINT");
    }
    const code = await launcher.exited;
    expect(output, `exit ${code}`).toContain("TRAPPED");
    expect(output, `exit ${code}`).toContainEqual(
      expect.stringMatching(/^RELAY_HTTP_AFTER=\d{3}$/),
    );
    expect(code).toBe(7);
  },
);

// A signal aimed at the launcher alone, as `timeout -f` or a supervisor sends it, must not leave
// the agent running with its relay gone: the launcher hands it to the child and reports the child's
// end. The probe runs the moment the launcher is gone, not once the agent's stdout has closed, so an
// agent left behind is seen alive.
skipWin(
  "e2e: a SIGTERM aimed at the launcher alone reaches the child, and the launcher reports 128 + the signal",
  async () => {
    const { launcher, lines } = launchFakeAgy('#!/bin/sh\necho "AGY_PID=$$"\nexec sleep 20\n');
    let agyPid: number | undefined;
    for await (const line of lines) {
      agyPid = agyPidOf(line);
      if (agyPid !== undefined) break;
    }
    process.kill(launcher.pid, "SIGTERM");
    expect(await launcher.exited).toBe(128 + constants.signals.SIGTERM);
    // The `exec` made the sleep the child itself, reaped by the launcher before it exited.
    expect(agyPid !== undefined && pidLiveness(agyPid)).toBe("dead");
  },
);

// An npm-installed CLI on Windows is a `.cmd` shim only cmd.exe runs; a direct spawn is a bare
// EINVAL.
test.skipIf(process.platform !== "win32")(
  "e2e (Windows): an npm .cmd shim on PATH is refused by name, never spawned",
  () => {
    const root = e2eRoot();
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "claude.cmd"), "@echo off\r\necho ARGS=ran\r\nexit 99\r\n");
    recordDefault(root, "direct");
    writeClaudeSettings(join(root, ".claude"), {
      apiKeyHelper: directHelperCommand(),
      baseUrl: DIRECT_BASE,
    });
    const winEnv = { ...launchEnv(root, bin), PATH: `${bin};${process.env.PATH ?? ""}` };
    const res = runCli(["profile", "launch", "claude", "--"], { env: winEnv });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("is an npm-installed copy of claude this build cannot run");
    expect(res.stderr).toContain(
      "npm uninstall -g @anthropic-ai/claude-code, then agent shell clis",
    );
    expect(res.stdout).not.toContain("ARGS=ran");
  },
);

skipWin("e2e: --relaxed exports IS_SANDBOX and never scrubs a foreign base URL", () => {
  const root = e2eRoot();
  const bin = fakeCliBin(root, "claude");
  recordDefault(root, "direct");
  writeClaudeSettings(join(root, ".claude"), {
    apiKeyHelper: directHelperCommand(),
    baseUrl: DIRECT_BASE,
  });
  const res = runCli(["profile", "launch", "claude", "--relaxed", "--"], {
    env: { ...launchEnv(root, bin), ANTHROPIC_BASE_URL: "https://my-gateway.example" },
  });
  expect(res.exitCode).toBe(0);
  expect(res.stdout).toContain("SANDBOX=1");
  expect(res.stdout).toContain("--dangerously-skip-permissions");
  expect(res.stdout).toContain("BASE=https://my-gateway.example");
});

skipWin("e2e: a proxy-wired Claude launch aborts (exit 1) when the start offer is declined", () => {
  const root = e2eRoot();
  const bin = fakeCliBin(root, "claude");
  recordDefault(root, "proxy");
  writeClaudeSettings(join(root, ".claude"), {
    apiKeyHelper: proxyHelperCommand(),
    baseUrl: "http://127.0.0.1:4199",
  });
  const res = runCli(["profile", "launch", "claude", "--"], {
    env: launchEnv(root, bin),
    input: "n\n",
  });
  expect(res.exitCode).toBe(1);
  expect(res.stderr).toContain("copilot proxy not running. Start it now?");
  expect(res.stderr).toContain("Continuing without the proxy");
  expect(res.stdout).not.toContain("ARGS="); // claude was never launched
  expect(recordedMode(root)).toBe("proxy"); // aborted before the wire: only the fixture's record
});

skipWin(
  "e2e: with the proxy up, the wire re-syncs Claude and only success records",
  async () => {
    const root = e2eRoot();
    const bin = fakeCliBin(root, "claude");
    // With no daemon lock (this decoy holds none), proxyStatus falls back to pid classification: the
    // tracked pid must be a bun process running a copilot-api-named entry with the `start`
    // subcommand, and the recorded loopback port must really listen. proxy_token.e2e.test.ts stages
    // the same.
    // Set BEFORE the decoy spawns: its root-home mark (the preload file under the proxy home) and
    // writeRunState's store both resolve from the env, and the launched CLI reads the same home.
    const previousHome = process.env.COPILOT_API_HOME;
    process.env.COPILOT_API_HOME = join(root, "api-home");
    const decoy = join(root, "copilot-api-decoy.mjs");
    writeFileSync(decoy, "setTimeout(() => {}, 30_000);\n");
    const daemon = spawnDaemonShapedChild(decoy);
    const { server, port } = await new Promise<{ server: Server; port: number }>(
      (resolve, reject) => {
        const srv = createServer();
        srv.once("error", reject);
        srv.listen(0, "127.0.0.1", () => {
          const address = srv.address();
          if (address === null || typeof address === "string") {
            reject(new Error("expected an AddressInfo"));
            return;
          }
          resolve({ server: srv, port: address.port });
        });
      },
    );
    try {
      writeRunState({ pid: daemon.pid, port });
      // Codex already wired to the live proxy: once the auto-wire re-syncs Claude,
      // the pair agrees, so the launch must record the default mode as proxy.
      writeCodexConfigToml(join(root, ".codex"), {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        envKey: "OPENAI_API_KEY",
      });

      // Success-only: a FAILED wire records nothing. The launcher reads the default slot's recorded
      // mode (none yet: the wire IS attempted), never settings.json.
      //   plain file where the Claude home should be -> the settings write (mkdir over a file) fails
      //                                                  for any uid
      writeFileSync(join(root, ".claude"), "");
      const failed = runCli(["profile", "launch", "claude", "--"], { env: launchEnv(root, bin) });
      expect(failed.exitCode).not.toBe(0);
      expect(failed.stdout).not.toContain("ARGS="); // claude was never launched
      expect(recordedMode(root)).toBeUndefined(); // nothing landed: no record

      rmSync(join(root, ".claude"), { force: true });
      writeClaudeSettings(join(root, ".claude"), {
        apiKeyHelper: proxyHelperCommand(),
        baseUrl: "http://127.0.0.1:1", // stale port; the launch must re-sync it
      });
      const res = runCli(["profile", "launch", "claude", "--"], { env: launchEnv(root, bin) });
      expect(res.stderr).not.toContain("Start it now?"); // up: nothing to offer
      expect(res.stdout).toContain(`BASE=http://127.0.0.1:${port}`);
      const settings = readFileSync(join(root, ".claude", "settings.json"), "utf8");
      expect(settings).toContain(`http://127.0.0.1:${port}`);
      expect(res.exitCode).toBe(0);
      expect(recordedMode(root)).toBe("proxy");
    } finally {
      process.env.COPILOT_API_HOME = previousHome;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        daemon.kill("SIGKILL");
      } catch {
        // already gone
      }
      await daemon.exited;
    }
  },
  60_000,
);

/** codex-host on with the farm's config in place (a direct one, so the launch probes no proxy);
 *  the preference store lives under root/api-home, where the launched CLI reads. */
function stageFarm(root: string): string {
  const farm = join(root, ".codex", "hosts", getSanitizedHostname());
  writeCodexConfigToml(farm, { baseUrl: DIRECT_BASE });
  const previousHome = process.env.COPILOT_API_HOME;
  process.env.COPILOT_API_HOME = join(root, "api-home"); // the store resolves from env
  try {
    new CopilotEnvConfig().set({ "codex.host": true });
  } finally {
    process.env.COPILOT_API_HOME = previousHome;
  }
  return farm;
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

skipWin(
  "e2e: codex-host off, a direct Codex launch passes args through untouched and pins CODEX_HOME to the shell's export, which is the home",
  () => {
    const root = e2eRoot();
    recordDefault(root, "direct");
    const bin = fakeCliBin(root, "codex", 3);
    // Codex's own convention: the export is where the config lives, so it is what the child gets.
    const exported = join(root, "my-own-codex");
    writeCodexConfigToml(exported, { baseUrl: DIRECT_BASE });
    const res = runCli(["profile", "launch", "codex", "--", "exec", "--json", "ls"], {
      env: { ...launchEnv(root, bin), CODEX_HOME: exported },
    });
    expect(res.stdout).toContain("ARGS=exec --json ls");
    expect(res.stdout).toContain(`CODEX_HOME=${exported}`);
    expect(res.stderr).not.toContain("Ignoring the shell's CODEX_HOME");
    expect(res.exitCode).toBe(3);
  },
);

skipWin(
  "e2e: codex-host on, the child is pinned to the farm and a differing shell export is named exactly once",
  () => {
    const root = e2eRoot();
    recordDefault(root, "direct");
    const bin = fakeCliBin(root, "codex", 3);
    const farm = stageFarm(root);
    const staleExport = join(root, "old-farm");
    const line = staleCodexHomeExportLine({ home: farm, by: "farm", staleExport });
    if (line === null) throw new Error("a differing export must produce the note");
    const stale = runCli(["profile", "launch", "codex", "--", "exec", "ls"], {
      env: { ...launchEnv(root, bin), CODEX_HOME: staleExport },
    });
    expect(stale.stdout).toContain(`CODEX_HOME=${farm}`);
    expect(occurrences(stale.stderr, line)).toBe(1);
    expect(stale.exitCode).toBe(3);
    // The shell agreeing (what the wrapper's `agent profile env` refresh leaves behind): nothing to say.
    const agreed = runCli(["profile", "launch", "codex", "--", "exec", "ls"], {
      env: { ...launchEnv(root, bin), CODEX_HOME: farm },
    });
    expect(agreed.stdout).toContain(`CODEX_HOME=${farm}`);
    expect(agreed.stderr).not.toContain("Ignoring the shell's CODEX_HOME");
  },
);
