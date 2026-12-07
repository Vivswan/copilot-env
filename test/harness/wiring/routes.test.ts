// The two predicates answer different questions, and the matrix pins the split:
//   defaultSetupNeedsProxy -> health's question; ignores profile homes (they run their own daemon)
//   proxyUnusedEverywhere  -> the float's question; counts them (a profile daemon uses the package)

import { afterEach, beforeEach, describe } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspectAntigravityWiring } from "../../../src/harness/antigravity/inspect.ts";
import {
  antigravityEnvPath,
  antigravityHome,
  antigravitySettingsPath,
} from "../../../src/harness/antigravity/paths.ts";
import { directHelperCommand, proxyHelperCommand } from "../../../src/harness/claude/config.ts";
import { inspectClaudeWiring } from "../../../src/harness/claude/inspect.ts";
import { resolveClaudeHome, settingsPathFor } from "../../../src/harness/claude/paths.ts";
import { getHostLocalCodexHome } from "../../../src/harness/codex/host_farm.ts";
import { inspectCodexWiring } from "../../../src/harness/codex/inspect.ts";
import { codexConfigPath } from "../../../src/harness/codex/paths.ts";
import {
  type AgentWiringOptions,
  defaultSetupNeedsProxy,
  proxyUnusedEverywhere,
} from "../../../src/harness/wiring/routes.ts";
import { readTextResult } from "../../../src/lib/fs/facade.ts";
import { copilotApiResolvePort } from "../../../src/proxy/port.ts";
import { CopilotEnvConfig } from "../../../src/store/env_config.ts";
import {
  writeAntigravityEnv,
  writeClaudeSettings,
  writeCodexConfigToml,
} from "../../helpers/agent_files.ts";
import { envSnapshot, isolateProxyHome } from "../../helpers/env.ts";
import { expect, test } from "../../helpers/testing.ts";

/** The default modes as the classifiers read them (a test-side view: src reads no agent file
 *  as truth, so this helper exists here alone). */
function readAgentModes(opts: AgentWiringOptions = {}) {
  const port = opts.expectedPort ?? Number(copilotApiResolvePort());
  const codexHome = opts.homes?.codex ?? getHostLocalCodexHome();
  const claudeHome = opts.homes?.claude ?? resolveClaudeHome();
  const agyHome = opts.homes?.antigravity ?? antigravityHome();
  const codex = inspectCodexWiring(readTextResult(codexConfigPath(codexHome)), null, port, false);
  const claude = inspectClaudeWiring(readTextResult(settingsPathFor(claudeHome)), port);
  const antigravity = inspectAntigravityWiring(
    readTextResult(antigravitySettingsPath(agyHome)),
    readTextResult(antigravityEnvPath(null)),
    port,
  );
  return {
    codex: codex.providerMode,
    claude: claude.providerMode,
    antigravity: antigravity.providerMode,
  };
}

const restoreEnv = envSnapshot();
let dir = "";

beforeEach(() => {
  dir = isolateProxyHome("copilot-wiring-");
});

afterEach(() => {
  restoreEnv();
});

const DIRECT_BASE = "https://api.githubcopilot.com";
const PROXY_CODEX_BASE = "http://127.0.0.1:4141/v1";
const PROXY_CLAUDE_BASE = "http://127.0.0.1:4141";

type WiredMode = "direct" | "proxy" | "none";

function makeCodexHome(mode: WiredMode): string {
  const home = join(dir, "codex-home");
  mkdirSync(home, { recursive: true });
  if (mode === "direct") writeCodexConfigToml(home, { baseUrl: DIRECT_BASE });
  if (mode === "proxy") {
    writeCodexConfigToml(home, { baseUrl: PROXY_CODEX_BASE, envKey: "OPENAI_API_KEY" });
  }
  return home;
}

function makeClaudeHome(mode: WiredMode): string {
  const home = join(dir, "claude-home");
  mkdirSync(home, { recursive: true });
  if (mode === "direct") {
    writeClaudeSettings(home, {
      apiKeyHelper: directHelperCommand(),
      baseUrl: DIRECT_BASE,
    });
  }
  if (mode === "proxy") {
    writeClaudeSettings(home, {
      apiKeyHelper: proxyHelperCommand(),
      baseUrl: PROXY_CLAUDE_BASE,
    });
  }
  return home;
}

/** agy's own home, empty (nothing of the wiring lives there), and the default's rendering where
 *  the writer stores it (the isolated copilot-api home); `none` leaves the rendering out. */
function makeAntigravityHome(mode: WiredMode): string {
  const home = join(dir, "agy-home");
  mkdirSync(home, { recursive: true });
  if (mode === "none") return home;
  writeAntigravityEnv(null, {
    route:
      mode === "direct"
        ? { mode: "direct", baseUrl: DIRECT_BASE, integrationId: null }
        : { mode: "proxy", port: "4141" },
    token: "x",
    models: ["gpt-4o-mini"],
  });
  return home;
}

/** Only proxy wiring or `agent profile <name> start` creates a profile's daemon home, so its presence
 *  means a local proxy is in use. */
function addProfileHome(): void {
  mkdirSync(join(dir, "profiles", "work"), { recursive: true });
}

describe("mode matrix: codex x claude x antigravity x profile home", () => {
  // Health once misdiagnosed the direct/direct/profileHome=true row: the DEFAULT setup needs no
  // proxy, yet the profile's own daemon still runs on the package, so the float must keep floating.
  const MODES: WiredMode[] = ["direct", "proxy", "none"];
  for (const codex of MODES) {
    for (const claude of MODES) {
      for (const antigravity of MODES) {
        for (const profilePresent of [false, true]) {
          const allDirect = codex === "direct" && claude === "direct" && antigravity === "direct";
          test(`codex=${codex} claude=${claude} antigravity=${antigravity} profileHome=${profilePresent}`, () => {
            const opts = {
              homes: {
                codex: makeCodexHome(codex),
                claude: makeClaudeHome(claude),
                antigravity: makeAntigravityHome(antigravity),
              },
            };
            if (profilePresent) addProfileHome();
            expect(readAgentModes(opts)).toEqual({ codex, claude, antigravity });
            expect(defaultSetupNeedsProxy(opts)).toBe(!allDirect);
            expect(proxyUnusedEverywhere(opts)).toBe(allDirect && !profilePresent);
          });
        }
      }
    }
  }
});

// Claude's mode keys off apiKeyHelper alone, so the base URL decides whether a mode-direct Claude
// still routes to OUR daemon. A daemon that is not in the path can neither fix nor break the
// agent, so health must not demand it; the float skips only for a Direct-shaped https host (the
// generic one or a `host` literal), never a loopback or missing URL. (The mixed shape's
// needsProxy once said false: the bug health inherited.)

const CLAUDE_ROUTE_CASES: {
  name: string;
  codex: WiredMode;
  helper: "direct" | "proxy";
  baseUrl?: string;
  claudeMode: "direct" | "proxy";
  needsProxy: boolean;
  unused: boolean;
}[] = [
  {
    name: "the local proxy origin (mixed: direct helper, proxy URL)",
    codex: "direct",
    helper: "direct",
    baseUrl: PROXY_CLAUDE_BASE,
    claudeMode: "direct",
    needsProxy: true,
    unused: false,
  },
  {
    name: "the local proxy origin, localhost spelling",
    codex: "direct",
    helper: "direct",
    baseUrl: "http://localhost:4141",
    claudeMode: "direct",
    needsProxy: true,
    unused: false,
  },
  {
    name: "the local proxy origin, trailing slash",
    codex: "direct",
    helper: "direct",
    baseUrl: "http://127.0.0.1:4141/",
    claudeMode: "direct",
    needsProxy: true,
    unused: false,
  },
  {
    name: "a foreign https gateway (routes elsewhere: Direct on another host)",
    codex: "direct",
    helper: "direct",
    baseUrl: "https://some-gateway.example",
    claudeMode: "direct",
    needsProxy: false,
    unused: true,
  },
  {
    name: "a loopback service on a DIFFERENT port (not our daemon)",
    codex: "direct",
    helper: "direct",
    baseUrl: "http://127.0.0.1:5000",
    claudeMode: "direct",
    needsProxy: false,
    unused: false,
  },
  {
    name: "the managed Direct URL",
    codex: "direct",
    helper: "direct",
    baseUrl: DIRECT_BASE,
    claudeMode: "direct",
    needsProxy: false,
    unused: true,
  },
  {
    name: "no base URL at all (partially managed config)",
    codex: "direct",
    helper: "direct",
    claudeMode: "direct",
    needsProxy: false,
    unused: false,
  },
  {
    name: "the reverse mixed shape (proxy helper, direct base URL) stays true via the mode",
    codex: "direct",
    helper: "proxy",
    baseUrl: DIRECT_BASE,
    claudeMode: "proxy",
    needsProxy: true,
    unused: false,
  },
  {
    name: "codex proxy + claude direct stays true regardless of Claude's base URL",
    codex: "proxy",
    helper: "direct",
    baseUrl: DIRECT_BASE,
    claudeMode: "direct",
    needsProxy: true,
    unused: false,
  },
];

describe("Claude's base URL against its helper: the route decides, not the mode alone", () => {
  for (const c of CLAUDE_ROUTE_CASES) {
    test(`${c.name} => needsProxy ${c.needsProxy}, unused ${c.unused}`, () => {
      const codexHome = makeCodexHome(c.codex);
      const claudeHome = join(dir, "claude-home");
      writeClaudeSettings(claudeHome, {
        apiKeyHelper: c.helper === "direct" ? directHelperCommand() : proxyHelperCommand(),
        ...(c.baseUrl === undefined ? {} : { baseUrl: c.baseUrl }),
      });
      const opts = {
        homes: { codex: codexHome, claude: claudeHome, antigravity: makeAntigravityHome("direct") },
      };
      expect(readAgentModes(opts)).toEqual({
        codex: c.codex,
        claude: c.claudeMode,
        antigravity: "direct",
      });
      expect(defaultSetupNeedsProxy(opts)).toBe(c.needsProxy);
      expect(proxyUnusedEverywhere(opts)).toBe(c.unused);
    });
  }
});

describe("a config that cannot be read as ours reads 'other', never unconfigured 'none'", () => {
  // The classifier mints the not-ours verdict itself (other/malformed or read-error), so a
  // best-effort caller never mistakes a broken config for an unwired one: uncertain wiring floats
  // normally and health keeps asking for the proxy. A directory at the config path is the
  // portable stand-in for a permission failure (a non-ENOENT error everywhere).
  type Broken = "unparseable" | "unreadable";
  const breakCodex = (how: Broken): string => {
    const home = join(dir, "codex-home");
    if (how === "unreadable") mkdirSync(join(home, "config.toml"), { recursive: true });
    else {
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "config.toml"), "model_provider = [broken");
    }
    return home;
  };
  const breakClaude = (how: Broken): string => {
    const home = join(dir, "claude-home");
    if (how === "unreadable") mkdirSync(join(home, "settings.json"), { recursive: true });
    else {
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "settings.json"), "{broken");
    }
    return home;
  };
  const cases: { codex: Broken | "direct"; claude: Broken | "direct" }[] = [
    { codex: "unparseable", claude: "direct" },
    { codex: "unreadable", claude: "direct" },
    { codex: "direct", claude: "unparseable" },
    { codex: "unreadable", claude: "unreadable" },
  ];
  for (const c of cases) {
    test(`codex=${c.codex} claude=${c.claude}`, () => {
      const opts = {
        homes: {
          codex: c.codex === "direct" ? makeCodexHome("direct") : breakCodex(c.codex),
          claude: c.claude === "direct" ? makeClaudeHome("direct") : breakClaude(c.claude),
          antigravity: makeAntigravityHome("direct"),
        },
      };
      expect(readAgentModes(opts)).toEqual({
        codex: c.codex === "direct" ? "direct" : "other",
        claude: c.claude === "direct" ? "direct" : "other",
        antigravity: "direct",
      });
      expect(defaultSetupNeedsProxy(opts)).toBe(true);
      expect(proxyUnusedEverywhere(opts)).toBe(false);
    });
  }
});

describe("default home resolution", () => {
  // The farm is POSIX-only: the `codex-host` key always reads off on Windows.
  test.skipIf(process.platform === "win32")(
    "codex follows the farm the keys derive; claude follows $CLAUDE_CONFIG_DIR",
    () => {
      // HOME stays real here, so the farm is rooted under the fixture through `codex-home`.
      new CopilotEnvConfig().set({ "codex.home": join(dir, "codex-root"), "codex.host": true });
      const farmHome = getHostLocalCodexHome();
      expect(farmHome.startsWith(dir)).toBe(true);
      writeCodexConfigToml(farmHome, { baseUrl: DIRECT_BASE });
      process.env.CODEX_HOME = join(dir, "empty-codex"); // must lose to the keys

      const claudeHome = join(dir, "claude-env-home");
      writeClaudeSettings(claudeHome, {
        apiKeyHelper: directHelperCommand(),
        baseUrl: DIRECT_BASE,
      });
      process.env.CLAUDE_CONFIG_DIR = claudeHome;
      // agy's wiring is its rendering in copilot-env's home alone; its own home (under the suite's
      // scratch HOME) stays empty.
      mkdirSync(antigravityHome(), { recursive: true });
      writeAntigravityEnv(null, {
        route: { mode: "direct", baseUrl: DIRECT_BASE, integrationId: null },
        token: "x",
        models: ["gpt-4o-mini"],
      });

      expect(readAgentModes()).toEqual({
        codex: "direct",
        claude: "direct",
        antigravity: "direct",
      });
      expect(defaultSetupNeedsProxy()).toBe(false);
      expect(proxyUnusedEverywhere()).toBe(true);
    },
  );
});
