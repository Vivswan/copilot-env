import { afterEach } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import * as v from "valibot";
import { refuseKeyOfOtherFace, runConfig } from "../../src/commands/settings/config.ts";
import {
  type ConfigView,
  configTable,
  configTableOutput,
} from "../../src/commands/settings/config_table.ts";
import {
  type AvailableModel,
  type CatalogView,
  RESPONSES_ENDPOINT,
} from "../../src/copilot/models/models.ts";
import { colorEnabled } from "../../src/lib/terminal/ansi.ts";
import { anyTrackedDaemonAlive, trackedDaemonAlive } from "../../src/proxy/daemon.ts";
import { type ProjectedProxyEntry, projectedProxyConfig } from "../../src/proxy/proxy_config.ts";
import {
  CONFIG_GROUPS,
  CONFIG_REGISTRY,
  type ConfigKey,
  type ConfigKeyDef,
  type ConfigScope,
  type ConfigValueTypes,
  codexHomePrefsFor,
  configDefaultNumber,
  configDefaultValue,
  configGroup,
  configKeyDef,
  isProxyProjected,
  OPENROUTER_MODELS_URL,
  PROFILE_DEFAULT_CONSUMERS,
  type ProfileDefaultGroup,
  profileDefaultGroups,
  registryEntry,
} from "../../src/store/config_registry.ts";
import {
  CONFIG_SCHEMA,
  CopilotEnvConfig,
  type CopilotEnvConfigData,
  formatConfigValue,
} from "../../src/store/env_config.ts";
import { CopilotEnvState } from "../../src/store/env_state.ts";
import { CopilotApiPaths } from "../../src/store/paths.ts";
import { type Profile, parseProfileName } from "../../src/store/profile.ts";
import { envSnapshot, isolateProxyHome } from "../helpers/env.ts";
import { captureChannelsSync } from "../helpers/output.ts";
import { expect, removeDir, test } from "../helpers/testing.ts";

// CopilotEnvConfig reads/writes the SHARED prefs store under COPILOT_API_HOME, so each test isolates a temp home.
const restoreEnv = envSnapshot(["COLUMNS"]);

let dir = "";

afterEach(() => {
  restoreEnv();
});

function tmpHome(): void {
  dir = isolateProxyHome("copilot-envconfig-");
}

const WORK = parseProfileName("work");

/** A named profile's verbs refuse a profile the credential store does not know, so tests that
 *  address one commit it first. */
function createWorkProfile(): void {
  new CopilotEnvState().commitProfile(WORK, {
    credential: { kind: "stored", provider: "gh-token", token: "ghp_work" },
    mode: "direct",
  });
}

const CONFIG: ConfigView = { kind: "config" };

test("a profile key under `agent config` is refused with its three profile verbs as a table, at 80 columns", () => {
  process.env.COLUMNS = "80";
  expect(() => refuseKeyOfOtherFace("identity", "config")).toThrow(
    [
      "'identity' is a profile preference, not a machine key.",
      "  bound to the credential",
      "  a named profile's verb: `agent profile <name> ...`",
      "Pick one:",
      "  agent profile get identity          read it",
      "  agent profile set identity <value>  set it",
      "  agent profile unset identity        unset it",
    ].join("\n"),
  );
});

test("a projected key's set names the restart as steps: every daemon for the machine's map, the profile's own for its section", () => {
  tmpHome();
  createWorkProfile();
  const set = (view: ConfigView): string =>
    captureChannelsSync(() =>
      runConfig({
        kind: "set",
        key: "proxy.small-model",
        value: "gpt-5-mini",
        view,
        dryRun: false,
      }),
    ).all;
  expect(set(CONFIG)).toContain(
    [
      "Applies on the next proxy start.",
      "Then:",
      "  agent stop --all            stop every daemon",
      "  agent start                 start the default's again",
      "  agent profile <name> start  start a profile's again",
    ].join("\n"),
  );
  expect(set({ kind: "profile", profile: WORK })).toContain(
    [
      "Applies on the next proxy start.",
      "Then:",
      "  agent profile work stop   stop the running daemon",
      "  agent profile work start  start it again",
    ].join("\n"),
  );
});

/** The face the CLI routes a key to: a named profile, or a profile key, is `agent profile`'s;
 *  a machine key or a shared default with no name is `agent config`'s. */
function face(key: string | undefined, profile: Profile = null): ConfigView {
  if (profile === null && (key === undefined || configKeyDef(key)?.scope !== "profile")) {
    return CONFIG;
  }
  return { kind: "profile", profile };
}

/** `agent config set` or `agent profile [<name>] set`, through the command on the key's face. */
function setKey(key: string, value: string, profile: Profile = null): void {
  runConfig({ kind: "set", key, value, view: face(key, profile), dryRun: false });
}

/** The matching `unset`. */
function unsetKey(key: string, profile: Profile = null): void {
  runConfig({ kind: "unset", key, view: face(key, profile), dryRun: false });
}

/** Every key a view lists: the config view drops the profile keys, a profile's view the machine's. */
const MACHINE_AND_SHARED_KEYS = CONFIG_REGISTRY.filter((d) => d.scope !== "profile").length;

/** The shape read() returns. */
function stored(
  global: CopilotEnvConfigData["global"],
  profiles: CopilotEnvConfigData["profiles"] = {},
): CopilotEnvConfigData {
  return { global, profiles };
}

function projectedEntry(
  entries: readonly ProjectedProxyEntry[],
  path: readonly string[],
): ProjectedProxyEntry | undefined {
  return entries.find(
    (e) => e.path.length === path.length && e.path.every((k, i) => k === path[i]),
  );
}

function projectedValue(
  entries: readonly ProjectedProxyEntry[],
  path: readonly string[],
): boolean | number | string | undefined {
  return projectedEntry(entries, path)?.value;
}

function stdoutOf(run: () => void): string {
  return captureChannelsSync(run).stdout;
}

interface AccessorCase {
  /** The key `set` and `unset` address. */
  key: ConfigKey;

  /** The value as typed on the command line. */
  raw: string;

  /** What the store holds once `set` lands `raw`. */
  stored: unknown;

  /** What the accessor answers with nothing stored: the built-in default. */
  unset: unknown;

  /** The typed accessor under test. */
  read: (c: CopilotEnvConfig) => unknown;
}

// One accessor per opinionated key: the built-in default when unset, the stored value once
// `set` lands it (wire-mcp and claude.desktop are opt-OUT: unset reads enabled), the default
// again after `unset`, which leaves the key absent.

const ACCESSOR_CASES: AccessorCase[] = [
  {
    key: "daemon.auto-start",
    raw: "true",
    stored: true,
    unset: false,
    read: (c) => c.autoStartEnabled(),
  },
  {
    key: "codex.model-catalog",
    raw: "true",
    stored: true,
    unset: false,
    read: (c) => c.codexModelCatalogEnabled(),
  },
  {
    key: "claude.wire-mcp",
    raw: "false",
    stored: false,
    unset: true,
    read: (c) => c.wireMcpEnabled("claude.wire-mcp"),
  },
  {
    key: "claude.desktop",
    raw: "false",
    stored: false,
    unset: true,
    read: (c) => c.claudeDesktopEnabled(),
  },
  {
    key: "claude.desktop-effort",
    raw: "medium",
    stored: "medium",
    unset: "high",
    read: (c) => c.claudeDesktopEffort(),
  },
  {
    key: "daemon.logs",
    raw: "true",
    stored: true,
    unset: false,
    read: (c) => c.proxyLogsEnabled(),
  },
  {
    key: "update.auto",
    raw: "on", // the boolean alias spelling
    stored: true,
    unset: false,
    read: (c) => c.autoUpdateEnabled(),
  },
  {
    key: "cost.pricing-url",
    raw: "https://pricing.example/models",
    stored: "https://pricing.example/models",
    unset: OPENROUTER_MODELS_URL,
    read: (c) => c.pricingUrl(),
  },
  {
    key: "daemon.idle-timeout",
    raw: "45",
    stored: 45,
    unset: 3600,
    read: (c) => c.idleTimeoutSeconds(),
  },
];

test("the typed store: read() starts empty, each accessor answers stored else built-in default and del() reverts it, a whole patch lands beside a profile section", () => {
  tmpHome();
  const cfg = new CopilotEnvConfig();
  expect(cfg.read()).toEqual(stored({}));
  const global = (): Record<string, unknown> => cfg.read().global;

  for (const a of ACCESSOR_CASES) {
    expect(a.read(cfg), a.key).toBe(a.unset);
    runConfig({ kind: "set", key: a.key, value: a.raw, view: face(a.key), dryRun: false });
    expect(global()[a.key], a.key).toBe(a.stored);
    expect(a.read(cfg), a.key).toBe(a.stored);
    runConfig({ kind: "unset", key: a.key, view: face(a.key), dryRun: false });
    expect(global()[a.key], a.key).toBeUndefined();
    expect(a.read(cfg), a.key).toBe(a.unset);
  }
  // A key the registry does not carry is refused on set and unset alike.
  expect(() =>
    runConfig({
      kind: "set",
      key: "bogus-key",
      value: "1",
      view: face("bogus-key"),
      dryRun: false,
    }),
  ).toThrow(/unknown config key/);
  expect(() =>
    runConfig({ kind: "unset", key: "bogus-key", view: face("bogus-key"), dryRun: false }),
  ).toThrow(/unknown config key/);

  // A whole patch lands as given beside a profile section; deleting one key leaves the others
  // intact, and a section emptied by its last delete is removed, not left as `{}`.
  const patch = {
    "daemon.auto-start": true,
    "daemon.idle-timeout": 120,
    "daemon.logs": false,
    "proxy.small-model": "gpt-5-mini",
    "proxy.responses.websocket": false,
    "proxy.responses.websearch": false,
    "proxy.messages-api": false,
    "proxy.responses.context-management": false,
    "proxy.message-websearch-model": "gpt-5-mini",
    "proxy.alpha-search.codex-priority": false,
    "proxy.alpha-search.model": "gpt-5",
    "proxy.claude-auto-model": "claude-haiku-4.5",
    "proxy.claude-token-multiplier": 1.15,
    "daemon.port": 4242,
    "cost.pricing-url": "https://pricing.example/models",
    "daemon.min-port": 2000,
    "daemon.max-port": 60000,
    "daemon.strict-port": true,
    "daemon.version": "1.2.3",
    "daemon.release-cooldown": 86400,
    "update.cooldown": 7,
    "codex.model-catalog": true,
    "claude.wire-mcp": false,
  } as const;
  cfg.set(patch);
  cfg.setProfile(null, { passthrough: "on" });
  expect(cfg.read()).toEqual(stored(patch, { default: { passthrough: "on" } }));
  expect(cfg.passthroughOverride(null)).toBe(true);
  cfg.del("daemon.auto-start");
  expect(global()["daemon.auto-start"]).toBeUndefined();
  expect(global()["daemon.port"]).toBe(4242);
  cfg.delProfile(null, "passthrough");
  expect(cfg.read().profiles).toEqual({});
  expect(cfg.passthroughOverride(null)).toBeUndefined();
});

test("the registry parsers accept valid input and reject bad input with a clear message", () => {
  expect(configKeyDef("daemon.auto-start")?.parse("true")).toBe(true);
  expect(configKeyDef("daemon.auto-start")?.parse("off")).toBe(false);
  expect(configKeyDef("passthrough")?.parse("AUTO")).toBe("auto");
  expect(configKeyDef("daemon.idle-timeout")?.parse("300")).toBe(300);
  expect(configKeyDef("daemon.logs")?.parse("false")).toBe(false);
  expect(configKeyDef("daemon.port")?.parse("4141")).toBe(4141);
  expect(configKeyDef("codex.model-catalog")?.parse("yes")).toBe(true);
  expect(configKeyDef("proxy.alpha-search.codex-priority")?.parse("false")).toBe(false);
  expect(configKeyDef("proxy.alpha-search.model")?.parse(" gpt-5 ")).toBe("gpt-5");
  expect(configKeyDef("proxy.claude-auto-model")?.parse("claude-haiku-4.5")).toBe(
    "claude-haiku-4.5",
  );
  const multiplier = registryEntry("proxy.claude-token-multiplier");
  expect(multiplier.parse("1.15")).toBe(1.15);
  expect(multiplier.parse("2")).toBe(2);
  expect(multiplier.parse(" 1.5 ")).toBe(1.5);
  const pricingUrl = registryEntry("cost.pricing-url");
  expect(pricingUrl.parse(" https://pricing.example/models?x=1 ")).toBe(
    "https://pricing.example/models?x=1",
  );
  // Canonical spelling: the fetch's https check and the cache digest see one form.
  expect(pricingUrl.parse("HTTPS://Pricing.Example/Models")).toBe("https://pricing.example/Models");

  expect(() => configKeyDef("daemon.auto-start")?.parse("maybe")).toThrow();
  expect(() => configKeyDef("passthrough")?.parse("sometimes")).toThrow();
  // The rejection echoes the ORIGINAL raw input, not the trimmed/lowercased coercion.
  expect(() => configKeyDef("passthrough")?.parse(" BAD ")).toThrow(
    "expected one of auto|on|off, got ' BAD '",
  );
  // The boolean spelling the key had before it became a scope is refused with the four values.
  expect(() => configKeyDef("static-key")?.parse("true")).toThrow(
    "expected one of none|claude|codex|all, got 'true'",
  );
  // Desktop's documented effort levels, exactly: a level the app does not define is refused with
  // the five it does (the entry would otherwise carry a value the app ignores).
  const effort = registryEntry("claude.desktop-effort");
  expect(["low", "medium", "high", "xhigh", "max"].map((l) => effort.parse(l))).toEqual([
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  expect(effort.parse(" XHigh ")).toBe("xhigh");
  expect(() => effort.parse("ultra")).toThrow(
    "expected one of low|medium|high|xhigh|max, got 'ultra'",
  );
  expect(() => configKeyDef("daemon.idle-timeout")?.parse("-5")).toThrow();
  expect(() => configKeyDef("daemon.port")?.parse("70000")).toThrow(); // out of range
  expect(() => configKeyDef("codex.model-catalog")?.parse("bogus")).toThrow();
  expect(() => configKeyDef("proxy.alpha-search.model")?.parse("  ")).toThrow();
  expect(() => multiplier.parse("0")).toThrow(/greater than 0/);
  for (const bad of ["-1.5", "1.2.3", "fast", "1e2", "NaN", "Infinity"]) {
    expect(() => multiplier.parse(bad), bad).toThrow(/positive decimal/);
  }
  expect(() => multiplier.parse("1001")).toThrow(/at most 1000/);
  // Overflow-sized digit strings coerce to Infinity; the schema's own integer/finite
  // actions still answer with the range wording, not a bare valibot default.
  expect(() => configKeyDef("daemon.port")?.parse("9".repeat(400))).toThrow(
    /between 1 and 65535, got Infinity/,
  );
  expect(() => multiplier.parse("9".repeat(400))).toThrow(/at most 1000, got Infinity/);
  // Only https parses; the rejection is fixed text (a price-list URL may carry credentials).
  for (const bad of [
    "http://user:secret@pricing.example/models",
    "pricing.example",
    "",
    "ftp://x",
  ]) {
    expect(() => pricingUrl.parse(bad)).toThrow(/^expected an https:\/\/ URL$/);
  }
  // Userinfo is rejected up front: fetch refuses such a URL, so storing it could only fail at
  // run time. The rejection names the alternative without echoing the value.
  for (const bad of [
    "https://user:secret@pricing.example/models",
    "https://token@pricing.example/",
    "https://:secret@pricing.example/",
  ]) {
    expect(() => pricingUrl.parse(bad)).toThrow(
      /^expected an https:\/\/ URL without user:password@ credentials \(put a token in the query instead\)$/,
    );
  }
  expect(configKeyDef("nope")).toBeUndefined();
});

test("resolve: flag > profile > global > default, each layer only where the key's scope admits it", () => {
  tmpHome();
  const cfg = new CopilotEnvConfig();
  const at = <K extends ConfigKey>(key: K, profile: Profile, flag?: ConfigValueTypes[K]) =>
    cfg.resolve(key, { profile, flag });

  // A profile-default key: the built-in default, then the global value, then the profile's own
  // override, then the flag; another profile's override never leaks into the default's answer.
  expect(at("proxy.small-model", WORK)).toEqual({ value: "gpt-small", source: "default" });
  cfg.set({ "proxy.small-model": "gpt-5" });
  expect(at("proxy.small-model", WORK)).toEqual({ value: "gpt-5", source: "global" });
  cfg.setProfile(WORK, { "proxy.small-model": "gpt-5-codex" });
  expect(at("proxy.small-model", WORK)).toEqual({ value: "gpt-5-codex", source: "profile" });
  expect(at("proxy.small-model", null)).toEqual({ value: "gpt-5", source: "global" });
  expect(at("proxy.small-model", WORK, "gpt-4.1")).toEqual({ value: "gpt-4.1", source: "flag" });

  // A profile key: the profile's own section or the default; the default profile's pin is not
  // another profile's, and the global map never holds it.
  cfg.setProfile(null, { identity: "copilot-developer-cli" });
  expect(at("identity", null)).toEqual({ value: "copilot-developer-cli", source: "profile" });
  expect(at("identity", WORK)).toEqual({ value: "auto", source: "default" });
  expect(cfg.read().global).not.toHaveProperty("identity");

  // A global key asked with a profile resolves from the global map, never from a section: a
  // hand-mangled section carrying one is stripped by the read schema.
  cfg.set({ "daemon.port": 4242 });
  expect(at("daemon.port", WORK)).toEqual({ value: 4242, source: "global" });
  writeFileSync(
    new CopilotApiPaths().stateStoreFile,
    JSON.stringify({ global: {}, profiles: { work: { "daemon.port": 9999 } } }),
  );
  expect(at("daemon.port", WORK)).toEqual({ value: 4141, source: "default" });
  expect(cfg.read().profiles).not.toHaveProperty("work"); // stripped of every setting: no section
});

test("a named profile's set: a profile key lands in that profile's section, never the global map; a global key refuses a named profile by scope", () => {
  tmpHome();
  createWorkProfile();
  setKey("identity", "copilot-developer-cli", WORK);
  const data = new CopilotEnvConfig().read();
  expect(data.profiles).toEqual({ work: { identity: "copilot-developer-cli" } });
  expect(data.global).not.toHaveProperty("identity");
  expect(new CopilotEnvConfig().pinnedIntegrationId(WORK)).toBe("copilot-developer-cli");
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBeNull();
  expect(
    stdoutOf(() => runConfig({ kind: "get", key: "identity", view: face("identity", WORK) })),
  ).toBe("copilot-developer-cli\n");
  expect(stdoutOf(() => runConfig({ kind: "get", key: "identity", view: face("identity") }))).toBe(
    "auto\n",
  );

  // With no name a profile key targets the default profile's section.
  setKey("identity", "copilot-developer-sandbox");
  expect(new CopilotEnvConfig().read().profiles.default).toEqual({
    identity: "copilot-developer-sandbox",
  });

  // A global key has no per-profile value: refused naming the scope, and nothing is written.
  expect(() => setKey("daemon.port", "4242", WORK)).toThrow(
    "'daemon.port' is a global setting (scope global)",
  );
  expect(() => unsetKey("daemon.port", WORK)).toThrow(/scope global/);
  expect(new CopilotEnvConfig().read().global).not.toHaveProperty("daemon.port");

  // A profile-default key: the global map with no name, the profile's own section with one, and
  // unset reverts the same way.
  setKey("proxy.small-model", "gpt-5");
  setKey("proxy.small-model", "gpt-5-codex", WORK);
  expect(new CopilotEnvConfig().read().global["proxy.small-model"]).toBe("gpt-5");
  expect(new CopilotEnvConfig().read().profiles.work?.["proxy.small-model"]).toBe("gpt-5-codex");
  unsetKey("proxy.small-model", WORK);
  expect(new CopilotEnvConfig().read().profiles.work).toEqual({
    identity: "copilot-developer-cli",
  });
  expect(new CopilotEnvConfig().read().global["proxy.small-model"]).toBe("gpt-5");

  // A profile the credential store does not know is refused before anything is written.
  expect(() => setKey("identity", "auto", parseProfileName("other"))).toThrow();
  expect(new CopilotEnvConfig().read().profiles).not.toHaveProperty("other");
});

interface BadValueCase {
  /** The key under test. */
  key: ConfigKey;

  /** A value `set` must refuse. */
  bad: string;

  /** The fragment of the refusal that names why. */
  reason: string;

  /** The credential-shaped fragment of `bad` the rejection must not echo. */
  leak?: string;

  /** A value `set` accepts. */
  valid: string;

  /** What `valid` parses to in the store. */
  parsed: unknown;

  /** Values the typed store can hold but the read schema refuses. */
  junk: unknown[];

  /** Lands a junk value through the typed store. */
  store: (c: CopilotEnvConfig, value: unknown) => void;

  /** The raw stored value. */
  stored: (c: CopilotEnvConfig) => unknown;

  /** The accessor a read site uses. */
  reads: (c: CopilotEnvConfig) => unknown;

  /** What `reads` answers over junk: the built-in default. */
  defaultReads: unknown;
}

// identity lands in HTTP headers (a header-splitting value is refused); cost.pricing-url may
// carry a token in its query (https only, no userinfo). Junk pasted at either may be a token,
// so the rejection never echoes it, and a hand-mangled STORED value degrades to unset (probe
// per credential / the built-in URL), never a baked header or a bad fetch. A machine key's
// stored junk (out of range, non-positive) degrades to its built-in default the same way.

const BAD_VALUE_CASES: BadValueCase[] = [
  {
    key: "identity",
    bad: "evil\nX-Injected: 1",
    reason: "header-safe",
    leak: "evil",
    valid: "copilot-developer-cli",
    parsed: "copilot-developer-cli",
    junk: ["evil\nX-Injected: 1"],
    store: (c, value) => c.setProfile(null, { identity: value as string }),
    stored: (c) => c.read().profiles.default?.identity,
    reads: (c) => c.pinnedIntegrationId(null),
    defaultReads: null,
  },
  {
    key: "cost.pricing-url",
    bad: "http://user:secret@pricing.example/models",
    reason: "https://",
    leak: "secret",
    valid: "https://pricing.example/models",
    parsed: "https://pricing.example/models",
    junk: ["not a url"],
    store: (c, value) => c.set({ "cost.pricing-url": value as string }),
    stored: (c) => c.read().global["cost.pricing-url"],
    reads: (c) => c.pricingUrl(),
    defaultReads: OPENROUTER_MODELS_URL,
  },
  {
    key: "daemon.port",
    bad: "notanumber",
    reason: "expected a whole number",
    valid: "4250",
    parsed: 4250,
    junk: [70000], // out of range
    store: (c, value) => c.set({ "daemon.port": value as number }),
    stored: (c) => c.read().global["daemon.port"],
    reads: (c) => c.defaultPort(),
    defaultReads: 4141,
  },
  {
    key: "proxy.claude-token-multiplier",
    bad: "0",
    reason: "greater than 0",
    valid: "2",
    parsed: 2,
    junk: [0, -1.5, 5000], // non-positive or over the ceiling
    store: (c, value) => c.set({ "proxy.claude-token-multiplier": value as number }),
    stored: (c) => c.read().global["proxy.claude-token-multiplier"],
    reads: (c) => c.resolve("proxy.claude-token-multiplier", { profile: null }).value,
    defaultReads: 1.15,
  },
];

test("set refuses a bad value naming the key and the reason (never echoing a credential-shaped one), a valid value lands and reads back, and stored junk reads as unset, never a throw", () => {
  for (const c of BAD_VALUE_CASES) {
    dir = removeDir(dir);
    tmpHome();
    let message = "";
    try {
      setKey(c.key, c.bad);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message, c.key).toContain(`invalid value for '${c.key}'`);
    expect(message, c.key).toContain(c.reason);
    if (c.leak !== undefined) expect(message, c.key).not.toContain(c.leak);
    expect(new CopilotEnvConfig().read(), c.key).toEqual(stored({})); // nothing written
    setKey(c.key, c.valid);
    expect(c.stored(new CopilotEnvConfig()), c.key).toBe(c.parsed);
    expect(c.reads(new CopilotEnvConfig()), c.key).toBe(c.parsed);
    for (const value of c.junk) {
      c.store(new CopilotEnvConfig(), value);
      expect(c.stored(new CopilotEnvConfig()), `${c.key} <- ${String(value)}`).toBeUndefined();
      expect(c.reads(new CopilotEnvConfig()), `${c.key} <- ${String(value)}`).toBe(c.defaultReads);
    }
  }
  // identity alone: the probe sentinel parses, and `codex` is refused keeping the previous pin
  // (it is the ABSENCE of the header, so a pin, always sent as the header's value, cannot mean it).
  setKey("identity", "auto");
  expect(new CopilotEnvConfig().read().profiles.default?.identity).toBe("auto");
  setKey("identity", "copilot-developer-cli");
  expect(() => setKey("identity", "codex")).toThrow(/cannot be pinned/);
  expect(new CopilotEnvConfig().pinnedIntegrationId(null)).toBe("copilot-developer-cli");
});

test("get <key> prints the value alone on stdout (script-friendly) and where it came from on stderr", () => {
  tmpHome();
  createWorkProfile();
  const get = (key: string, view: ConfigView): { stdout: string; stderr: string } => {
    const { stdout, stderr } = captureChannelsSync(() => runConfig({ kind: "get", key, view }));
    return { stdout, stderr };
  };
  // The built-in default, then the shared default once `agent config set` lands it (the default
  // profile's own get reads the same), then work's own value once it overrides.
  expect(get("proxy.small-model", CONFIG)).toEqual({
    stdout: "gpt-small\n",
    stderr: "proxy.small-model: built-in default\n",
  });
  new CopilotEnvConfig().set({ "proxy.small-model": "gpt-5" });
  const shared = { stdout: "gpt-5\n", stderr: "proxy.small-model: the shared default\n" };
  expect(get("proxy.small-model", CONFIG)).toEqual(shared);
  expect(get("proxy.small-model", { kind: "profile", profile: null })).toEqual(shared);
  expect(get("proxy.small-model", { kind: "profile", profile: WORK })).toEqual(shared);
  new CopilotEnvConfig().setProfile(WORK, { "proxy.small-model": "gpt-5-codex" });
  expect(get("proxy.small-model", { kind: "profile", profile: WORK })).toEqual({
    stdout: "gpt-5-codex\n",
    stderr: "proxy.small-model: stored for profile 'work'\n",
  });
  // A machine key is `stored`, never `shared`; a profile key of the default is stored for it.
  new CopilotEnvConfig().set({ "daemon.port": 4242 });
  expect(get("daemon.port", CONFIG).stderr).toBe("daemon.port: stored\n");
  new CopilotEnvConfig().setProfile(null, { identity: "copilot-developer-cli" });
  expect(get("identity", { kind: "profile", profile: null }).stderr).toBe(
    "identity: stored for default\n",
  );
  // Unset with no built-in default: a blank line.
  expect(get("proxy.claude-auto-model", CONFIG).stdout).toBe("\n");
});

// Fully qualified on every platform: on Windows this carries the drive the domain requires.
const ABS_CODEX_HOME = resolve("/srv/codex");

// One valid `set` string per registry key; typed over ConfigKey, so a key without an entry here is a compile error.
const ROUND_TRIP_RAW: Record<ConfigKey, string> = {
  "antigravity.enabled": "false",
  "claude.enabled": "false",
  "codex.enabled": "false",
  "grok.enabled": "false",
  "opencode.enabled": "false",
  "antigravity.models": "gpt-4.1,gpt-4o-mini",
  "grok.models": "gpt-4.1,gpt-4o-mini",
  "opencode.models": "gpt-4.1,gpt-4o-mini",
  "claude.desktop": "false",
  "claude.desktop-effort": "medium",
  "claude.wire-mcp": "false",
  "antigravity.wire-mcp": "false",
  "codex.wire-mcp": "false",
  "grok.wire-mcp": "false",
  "opencode.wire-mcp": "false",
  "codex.home": ABS_CODEX_HOME,
  "codex.host": "true",
  "codex.model-catalog": "true",
  "cost.credits-target": "8000000",
  "cost.github-pricing-url": "https://rates.example/models-and-pricing.yml",
  "cost.pricing-url": "https://pricing.example/models",
  "daemon.auto-start": "true",
  "daemon.idle-timeout": "120",
  "daemon.logs": "false",
  "daemon.max-port": "60000",
  "daemon.min-port": "2000",
  "daemon.port": "4242",
  "daemon.release-cooldown": "86400",
  "daemon.strict-port": "true",
  "daemon.version": "1.2.3",
  host: "https://copilot.example",
  identity: "copilot-developer-cli",
  passthrough: "on",
  "probe.claude-model": "claude-sonnet-5",
  "probe.codex-model": "gpt-6",
  "proxy.alpha-search.codex-priority": "false",
  "proxy.alpha-search.model": "gpt-5",
  "proxy.claude-auto-model": "claude-haiku-4.5",
  "proxy.claude-token-multiplier": "1.3",
  "proxy.message-websearch-model": "gpt-5",
  "proxy.messages-api": "false",
  "proxy.responses.context-management": "true",
  "proxy.responses.websearch": "false",
  "proxy.responses.websocket": "false",
  "proxy.small-model": "gpt-5-mini",
  "shell.launchers": "true",
  "static-key": "all",
  "update.auto": "true",
  "update.cooldown": "7",
  "update.verify-provenance": "false",
};

test("every registry key round-trips: a CLI-set value survives read() and reaches the projection", () => {
  tmpHome();
  // The registry is total over ConfigKey and holds each key once: configKeyDef() is a find(), so
  // a duplicate would silently resolve to the first entry, and the schema fold is fromEntries.
  expect(CONFIG_REGISTRY.map((d) => d.key).sort()).toEqual(Object.keys(ROUND_TRIP_RAW).sort());
  for (const def of CONFIG_REGISTRY) {
    // Set as on Linux: the POSIX-only keys refuse `set` on Windows (own test below).
    runConfig(
      {
        kind: "set",
        key: def.key,
        value: ROUND_TRIP_RAW[def.key],
        view: face(def.key),
        dryRun: false,
      },
      "linux",
    );
  }
  const cfg = new CopilotEnvConfig();
  const data = cfg.read();
  const projected = projectedProxyConfig(null, cfg);
  for (const def of CONFIG_REGISTRY) {
    const expected = def.parse(ROUND_TRIP_RAW[def.key]);
    // The read schema is folded from the registry, so a registry key can never be write-only:
    // the resolution returns the stored value, never the stripped-back default; a profile key
    // sits in the default profile's section and nowhere else.
    expect(cfg.resolve(def.key, { profile: null })).toEqual({
      value: expected,
      source: def.scope === "profile" ? "profile" : "global",
    });
    if (def.scope === "profile") expect(data.global).not.toHaveProperty(def.key);
    // ... and the projection reads through the same schema, so a projected key sees it.
    if (isProxyProjected(def)) {
      expect(projectedValue(projected, def.proxyPath)).toBe(expected);
    }
  }
});

test("codex.home: an absolute path as typed or `auto`; `~` and relative paths are refused with the reason", () => {
  tmpHome();
  const def = registryEntry("codex.home");
  // Trimmed, never expanded or normalized: the export and the write use the exact spelling.
  expect(def.parse(`  ${ABS_CODEX_HOME}  `)).toBe(ABS_CODEX_HOME);
  expect(def.parse("AUTO")).toBe("AUTO");
  for (const bad of ["~/.codex", "relative/dir", "", "  "]) {
    expect(() => def.parse(bad), bad).toThrow("expected an absolute path or `auto`");
  }
  // Rooted but driveless: path.isAbsolute says yes, the drive it lands on says otherwise.
  if (process.platform === "win32") {
    expect(() => def.parse("\\Codex")).toThrow("on Windows the drive is required");
    expect(def.parse("C:\\Codex")).toBe("C:\\Codex");
  }
  expect(() =>
    runConfig({
      kind: "set",
      key: "codex.home",
      value: "~/.codex",
      view: face("codex.home"),
      dryRun: false,
    }),
  ).toThrow(/invalid value for 'codex.home'/);
  expect(new CopilotEnvConfig().read().global["codex.home"]).toBeUndefined();
  // The fold the derivation reads: `auto` and unset are no path; a path leaves the farm key alone
  // (the farm then roots under the path), and Windows still has no farm.
  expect(codexHomePrefsFor({}, "linux")).toEqual({ explicit: null, hostFarm: false });
  expect(codexHomePrefsFor({ "codex.home": "Auto", "codex.host": true }, "linux")).toEqual({
    explicit: null,
    hostFarm: true,
  });
  expect(codexHomePrefsFor({ "codex.home": ABS_CODEX_HOME, "codex.host": true }, "linux")).toEqual({
    explicit: ABS_CODEX_HOME,
    hostFarm: true,
  });
  expect(codexHomePrefsFor({ "codex.home": ABS_CODEX_HOME, "codex.host": true }, "win32")).toEqual({
    explicit: ABS_CODEX_HOME,
    hostFarm: false,
  });
  // A hand-edited relative value reads as unset: the derivation falls back rather than writing
  // under the cwd.
  runConfig(
    {
      kind: "set",
      key: "codex.home",
      value: ABS_CODEX_HOME,
      view: face("codex.home"),
      dryRun: false,
    },
    "win32",
  );
  expect(new CopilotEnvConfig().codexHomePrefs("win32").explicit).toBe(ABS_CODEX_HOME);
  // The surviving sibling proves the fallback is per field, not the whole global map.
  expect(
    v.parse(CONFIG_SCHEMA, { global: { "codex.home": "relative/dir", "codex.host": true } }).global,
  ).toEqual({ "codex.host": true });
});

test("codex.host: stored else default, POSIX-only set, and Windows always reads off", () => {
  tmpHome();
  const cfg = new CopilotEnvConfig();
  // The one platform rule the accessor and the settings-import plan share.
  expect(codexHomePrefsFor({}, "linux").hostFarm).toBe(false);
  expect(codexHomePrefsFor({ "codex.host": true }, "darwin").hostFarm).toBe(true);
  expect(codexHomePrefsFor({ "codex.host": true }, "win32").hostFarm).toBe(false);
  expect(cfg.codexHostEnabled("linux")).toBe(false);
  runConfig(
    {
      kind: "set",
      key: "codex.host",
      value: "true",
      view: face("codex.host"),
      dryRun: false,
    },
    "darwin",
  );
  expect(cfg.codexHostEnabled("linux")).toBe(true);
  // Windows has no farm: the stored true (e.g. from an imported bundle) reads as off there.
  expect(cfg.codexHostEnabled("win32")).toBe(false);
  // `set` on Windows is refused with a platform message, and writes nothing.
  runConfig({ kind: "unset", key: "codex.host", view: face("codex.host"), dryRun: false });
  expect(() =>
    runConfig(
      {
        kind: "set",
        key: "codex.host",
        value: "true",
        view: face("codex.host"),
        dryRun: false,
      },
      "win32",
    ),
  ).toThrow(
    "'codex.host' is only supported on Linux and macOS (this is win32); it cannot be set here.",
  );
  expect(cfg.read().global["codex.host"]).toBeUndefined();
  // A plain (not POSIX-only) key is unaffected by the platform.
  runConfig(
    {
      kind: "set",
      key: "daemon.auto-start",
      value: "true",
      view: face("daemon.auto-start"),
      dryRun: false,
    },
    "win32",
  );
  expect(cfg.autoStartEnabled()).toBe(true);
  // A stored true (an imported bundle) is INERT on Windows: the keyed read answers with
  // the built-in default and the table names the inert value instead of hiding it.
  cfg.set({ "codex.host": true });
  expect(
    stdoutOf(() =>
      runConfig({ kind: "get", key: "codex.host", view: face("codex.host") }, "linux"),
    ),
  ).toBe("true\n");
  expect(
    stdoutOf(() =>
      runConfig({ kind: "get", key: "codex.host", view: face("codex.host") }, "win32"),
    ),
  ).toBe("false\n");
  // The table is stdout too, and the command hands the renderer the same platform.
  expect(stdoutOf(() => runConfig({ kind: "get", view: face(undefined) }, "win32"))).toBe(
    `${configTableOutput("win32")}\n`,
  );
});

test("configTableOutput() takes the terminal's width from the one table seam: COLUMNS when set, unbounded off a TTY", () => {
  tmpHome();
  const tableAt = (width: number): string =>
    configTable(new CopilotEnvConfig().read(), {
      platform: "linux",
      width,
      view: CONFIG,
      daemonUp: anyTrackedDaemonAlive(),
      profileDaemonUp: trackedDaemonAlive(null),
      color: colorEnabled(),
    });
  const stdout = process.stdout as unknown as Record<string, unknown>;
  const orig = {
    isTTY: Object.getOwnPropertyDescriptor(stdout, "isTTY"),
    env: process.env.COLUMNS,
  };
  Object.defineProperty(stdout, "isTTY", { value: false, configurable: true, writable: true });
  try {
    delete process.env.COLUMNS;
    expect(tableAt(Number.POSITIVE_INFINITY)).not.toBe(tableAt(80));
    expect(configTableOutput("linux")).toBe(tableAt(Number.POSITIVE_INFINITY));
    process.env.COLUMNS = "80";
    expect(configTableOutput("linux")).toBe(tableAt(80));
  } finally {
    if (orig.isTTY === undefined) Reflect.deleteProperty(stdout, "isTTY");
    else Object.defineProperty(stdout, "isTTY", orig.isTTY);
    if (orig.env === undefined) delete process.env.COLUMNS;
    else process.env.COLUMNS = orig.env;
  }
});

/** The base render: the config view at 80 columns on linux, no daemon up, no color. */
const PLAIN_TABLE = {
  platform: "linux",
  width: 80,
  view: CONFIG,
  daemonUp: false,
  profileDaemonUp: false,
  color: false,
} as const;

/** A key=value row of a rendered table: its star cell and key. */
const ROW_RE = /^ *([* ]) (\S+)=/;

/** The key a rendered row names; undefined for a heading, a blank, or a continuation line. */
function rowKey(line: string): string | undefined {
  return ROW_RE.exec(line)?.[2];
}

/** The line index of `key`'s row; a missing row throws naming it. */
function rowIndex(lines: readonly string[], key: string): number {
  const at = lines.findIndex((l) => rowKey(l) === key);
  if (at < 0) throw new Error(`no row for '${key}'`);
  return at;
}

/** Under GLOBAL the group headings come in CONFIG_GROUPS order, each over its keys in registry
 *  order; parsing the rows back pins the grouping, not just presence. */
function expectGlobalGrouping(lines: readonly string[]): void {
  const globalAt = lines.findIndex((l) => l.startsWith("GLOBAL"));
  const groupRe = /^ {2}(\S+):/;
  const headings = lines.slice(globalAt).flatMap((l) => groupRe.exec(l)?.[1] ?? []);
  expect(headings).toEqual(
    CONFIG_GROUPS.filter((g) =>
      CONFIG_REGISTRY.some((d) => configGroup(d.key) === g && d.scope === "global"),
    ),
  );
  const keysUnder = (group: string): string[] => {
    const from = lines.findIndex((l, i) => i >= globalAt && groupRe.exec(l)?.[1] === group) + 1;
    const to = lines.findIndex((l, i) => i >= from && groupRe.test(l));
    return lines.slice(from, to < 0 ? undefined : to).flatMap((l) => rowKey(l) ?? []);
  };
  for (const group of headings) {
    expect(keysUnder(group)).toEqual(
      CONFIG_REGISTRY.filter((d) => configGroup(d.key) === group && d.scope === "global").map(
        (d) => d.key,
      ),
    );
  }
}

/** The description cells under `key`'s row: the right-column lines starting exactly at `column`,
 *  the `[type]` line dropped. */
function describeLinesUnder(lines: readonly string[], column: number, key: string): string[] {
  const out: string[] = [];
  for (const l of lines.slice(rowIndex(lines, key) + 1)) {
    if (l.startsWith(" ".repeat(column)) && !l.startsWith(" ".repeat(column + 1))) {
      out.push(l.slice(column));
      continue;
    }
    if (out.length === 0 && /^ {6}\S/.test(l)) continue;
    break;
  }
  // The right column's `[type]` line sits on the row line, or below it for an overflowing
  // key=value; either way the description is what remains.
  return out.filter((l) => !l.startsWith("["));
}

/** Whether the restart line sits under `key`'s row. The right column's cells may wrap before the
 *  restart line, so it is looked for anywhere under the row; a table without the wide stored value
 *  has a narrower column, so the indent is not pinned here. */
function restartUnder(out: readonly string[], key: string): boolean {
  const at = out.findIndex((l) => rowKey(l) === key);
  const under = out.slice(at + 1).findIndex((l) => ROW_RE.test(l) || l === "");
  return out.slice(at + 1, at + 1 + under).some((l) => l.trim() === "restart the proxy to apply");
}

// Stored: a plain flag, a key applied without the daemon, a POSIX-only key on Windows (inert
// there), the key whose default is a URL too long to share a line with its type, and a model id
// long enough to push the right column to its 30-column floor.

const WIDE_GLOBAL = {
  "daemon.strict-port": true,
  "shell.launchers": true,
  "codex.host": true,
  "cost.pricing-url": "https://prices.example/api/v1/models/latest",
  "proxy.alpha-search.model": "gpt-5.6-sol-preview",
};

test("configTable() renders the header, the groups, and key=value rows with type, default, and description in one 80-column layout", () => {
  const rendered = configTable(stored(WIDE_GLOBAL), { ...PLAIN_TABLE, platform: "win32" });
  const lines = rendered.split("\n");
  // The header's halves pack to the width like words; at 80 the count and the set syntax share
  // the first line, the rest the second.
  expect(lines.slice(0, 4)).toEqual([
    `5 of ${MACHINE_AND_SHARED_KEYS} keys set (*).  |  agent config set <key> <value> (or <key>=<value>)`,
    "agent config unset <key> reverts",
    "a profile's own keys: agent profile [<name>] set|unset|get",
    "",
  ]);
  expectGlobalGrouping(lines);
  const row = (key: string): string => lines[rowIndex(lines, key)] ?? "";
  // The right column starts where the stored row's `[type]` does, and every type cell in the
  // table shares that column; nothing runs past the width.
  const column = row("daemon.strict-port").indexOf("[");
  expect(column).toBeGreaterThan(2);
  for (const def of CONFIG_REGISTRY.filter((d) => d.scope !== "profile")) {
    const typeLine =
      lines.slice(rowIndex(lines, def.key)).find((l) => l.includes(`[${def.type}]`)) ?? "";
    expect(typeLine.indexOf("[")).toBe(column);
  }
  // Right-column cells pack to the width like words; nothing runs past the cap.
  expect(lines.filter((l) => l.length > PLAIN_TABLE.width)).toEqual([]);
  // A stored key: the star, the stored value, its type, and its bare default.
  expect(row("daemon.strict-port")).toBe(
    `${"  * daemon.strict-port=true".padEnd(column)}[bool] default false`,
  );
  // An unset key shows its built-in default as the value, no star, no `default` cell.
  expect(row("daemon.port")).toBe(`${"    daemon.port=4141".padEnd(column)}[1-65535]`);
  // No stored value and no built-in default: `<unset>`.
  expect(row("proxy.claude-auto-model")).toBe(
    `${"    proxy.claude-auto-model=<unset>".padEnd(column)}[model id]`,
  );
  // A key=value too long for the column keeps its own line; its right column starts below,
  // and a cell that will not fit beside the type moves down again, the URL split at the edge
  // under its `default` label.
  const url = rowIndex(lines, "cost.pricing-url");
  expect(lines[url]).toBe(`  * cost.pricing-url=${WIDE_GLOBAL["cost.pricing-url"]}`);
  expect(lines[url + 1]).toBe(`${" ".repeat(column)}[url]`);
  expect(lines[url + 2]).toBe(`${" ".repeat(column)}default`);
  const urlLines = lines.slice(url + 3, url + 5);
  expect(urlLines.every((l) => l.startsWith(" ".repeat(column + 2)))).toBe(true);
  expect(urlLines.map((l) => l.trim()).join("")).toBe(OPENROUTER_MODELS_URL);
  // A stored POSIX-only value on Windows is still starred (it IS stored) and named inert, the
  // note packed onto the next line where it does not fit beside the type and default.
  expect(row("codex.host")).toBe(`${"  * codex.host=true".padEnd(column)}[bool] default false`);
  expect(lines[rowIndex(lines, "codex.host") + 1]).toBe(
    `${" ".repeat(column)}(inert on this platform)`,
  );
  // The description follows the type line at the column. The stored model id above has pushed the
  // right column down to its 30-column floor, and every registry describe still takes ONE line
  // there, so `agent config` never wraps a description at 80 columns whatever value is stored.
  expect(column).toBe(PLAIN_TABLE.width - 30);
  // Among the UNSTORED keys, whose right column is the type line and the description only.
  const unstored = CONFIG_REGISTRY.filter((d) => d.scope !== "profile" && !(d.key in WIDE_GLOBAL));
  for (const def of unstored) {
    expect(describeLinesUnder(lines, column, def.key), def.key).toEqual([def.describe]);
  }
});

test("configTable() prints the restart line under a stored key only when a daemon that read it at launch is up", () => {
  const data = stored(WIDE_GLOBAL);
  // With no daemon the restart line never prints; with one, only a stored key the daemon read
  // at launch (projected or restartToApply) gets it -- not a stored key applied another way.
  expect(configTable(data, { ...PLAIN_TABLE, platform: "win32" })).not.toContain(
    "restart the proxy to apply",
  );
  const live = configTable(data, { ...PLAIN_TABLE, platform: "win32", daemonUp: true }).split("\n");
  expect(restartUnder(live, "daemon.strict-port")).toBe(true);
  expect(restartUnder(live, "shell.launchers")).toBe(false);
  // A value from the selected profile's section is read by THAT daemon: another daemon being up
  // earns it no restart line, its own does; a global-map value still follows any daemon.
  const overridden = stored(
    { ...WIDE_GLOBAL, "proxy.alpha-search.model": "gpt-5" },
    { work: { "proxy.small-model": "gpt-5-codex" } },
  );
  const lineFor = (profileDaemonUp: boolean, key: string): boolean => {
    const out = configTable(overridden, {
      ...PLAIN_TABLE,
      view: { kind: "profile", profile: WORK },
      daemonUp: true,
      profileDaemonUp,
    }).split("\n");
    return restartUnder(out, key);
  };
  expect(lineFor(false, "proxy.small-model")).toBe(false);
  expect(lineFor(true, "proxy.small-model")).toBe(true);
  expect(lineFor(false, "proxy.alpha-search.model")).toBe(true);
});

/** The first registry key of `scope`; a profile-default one must carry a built-in default. */
function firstKeyOf(scope: ConfigScope): ConfigKeyDef {
  const def = CONFIG_REGISTRY.find(
    (d) =>
      d.scope === scope && (scope !== "profile-default" || configDefaultValue(d) !== undefined),
  );
  if (def === undefined) throw new Error(`no ${scope} key with a default in the registry`);
  return def;
}

/** The keys a listing's rows name, in order. */
function keysIn(lines: readonly string[]): string[] {
  return lines.flatMap((l) => rowKey(l) ?? []);
}

/** `key`'s row with the two lines under it, where its cells may have wrapped. */
function rowOf(lines: readonly string[], key: string): string {
  return lines
    .slice(lines.findIndex((l) => rowKey(l) === key))
    .slice(0, 3)
    .join("\n");
}

/** The keyless get's stdout, by line. */
function listing(view: ConfigView): string[] {
  return stdoutOf(() => runConfig({ kind: "get", view })).split("\n");
}

/** A profile's listing from its PROFILE banner on; it carries no GLOBAL or SHARED DEFAULTS section. */
function profileView(profile: Profile): string[] {
  const lines = listing({ kind: "profile", profile });
  const profileAt = lines.findIndex((l) => l.startsWith("PROFILE "));
  expect(profileAt).toBeGreaterThan(0);
  expect(lines.filter((l) => l.startsWith("GLOBAL") || l.startsWith("SHARED DEFAULTS"))).toEqual(
    [],
  );
  return lines.slice(profileAt);
}

/** The config listing's SHARED DEFAULTS and GLOBAL sections; it carries no PROFILE banner. */
function configView(): { shared: string[]; global: string[] } {
  const lines = listing(CONFIG);
  const sharedAt = lines.findIndex((l) => l.startsWith("SHARED DEFAULTS"));
  const globalAt = lines.findIndex((l) => l.startsWith("GLOBAL"));
  expect(sharedAt).toBeGreaterThan(0);
  expect(globalAt).toBeGreaterThan(sharedAt);
  expect(lines.filter((l) => l.startsWith("PROFILE "))).toEqual([]);
  return { shared: lines.slice(sharedAt, globalAt), global: lines.slice(globalAt) };
}

/** The registry's keys of `scope`, group by group in CONFIG_GROUPS order. */
function keysByGroup(scope: ConfigScope): string[] {
  return CONFIG_GROUPS.flatMap((g) =>
    CONFIG_REGISTRY.filter((d) => configGroup(d.key) === g && d.scope === scope).map((d) => d.key),
  );
}

// A profile's view lists its own keys, then each profile-default group under a heading; the
// config view lists the profile-default groups, then the global keys group by group.

/** The shared defaults, as the config view's SHARED DEFAULTS section lists them. */
const SHARED_DEFAULT_KEYS = keysByGroup("profile-default");

/** A profile's own keys, then the shared defaults. */
const PROFILE_VIEW_KEYS = [
  ...CONFIG_REGISTRY.filter((d) => d.scope === "profile").map((d) => d.key),
  ...SHARED_DEFAULT_KEYS,
];

/** The config view's GLOBAL section. */
const GLOBAL_VIEW_KEYS = keysByGroup("global");

/** Every group a profile-default key belongs to. */
const PROFILE_DEFAULT_GROUPS = profileDefaultGroups();

/** Each profile-default group's PROFILE heading names what reads the value for the profile: the
 *  registry's consumer note (PROFILE_DEFAULT_CONSUMERS), so the heading and the registry cannot
 *  drift apart. */
function headingRe(group: ProfileDefaultGroup): RegExp {
  return new RegExp(
    `^  ${group}: +\\(${RegExp.escape(PROFILE_DEFAULT_CONSUMERS[group])}; the shared default is agent config's\\)$`,
    "m",
  );
}

test("the keyless get lists one view: PROFILE holds the profile keys and the profile-default groups as this profile resolves them; the config view holds SHARED DEFAULTS and GLOBAL", () => {
  tmpHome();
  createWorkProfile();
  const own = firstKeyOf("profile");
  const machine = firstKeyOf("global");
  const shared = firstKeyOf("profile-default");
  const sharedDefault = formatConfigValue(configDefaultValue(shared) ?? "");
  // The command takes the terminal's width; a wide one keeps every heading on one line.
  process.env.COLUMNS = "200";

  // Nothing stored: each view lists its keys and none of the other's; the shared key sits under
  // PROFILE unstarred, with no origin cell.
  const empty = profileView(null);
  expect(keysIn(empty)).toEqual(PROFILE_VIEW_KEYS);
  for (const group of PROFILE_DEFAULT_GROUPS) {
    expect(empty.join("\n"), group).toMatch(headingRe(group));
  }
  expect(rowOf(empty, shared.key).startsWith(`    ${shared.key}=`)).toBe(true);
  expect(rowOf(empty, shared.key)).not.toContain("(shared default)");
  expect(keysIn(empty)).toContain(own.key);
  const emptyConfig = configView();
  expect(keysIn(emptyConfig.shared)).toEqual(SHARED_DEFAULT_KEYS);
  expect(keysIn(emptyConfig.global)).toEqual(GLOBAL_VIEW_KEYS);
  expect(keysIn(emptyConfig.global)).toContain(machine.key);

  // Set through `agent config` (the shared default): every profile inherits it, starred and
  // marked (shared default); under SHARED DEFAULTS it is the starred row itself, no origin cell,
  // and the key has no row under GLOBAL.
  runConfig({ kind: "set", key: shared.key, value: sharedDefault, view: CONFIG, dryRun: false });
  for (const profile of [null, WORK]) {
    const v = profileView(profile);
    expect(v[0]?.startsWith(`PROFILE ${profile ?? "default"}`)).toBe(true);
    expect(rowOf(v, shared.key)).toContain(`  * ${shared.key}=${sharedDefault}`);
    expect(rowOf(v, shared.key)).toContain("(shared default)");
  }
  const sharedRow = rowOf(configView().shared, shared.key);
  expect(sharedRow).toContain(`  * ${shared.key}=${sharedDefault}`);
  expect(sharedRow).not.toContain("(shared default)");
  expect(keysIn(configView().global)).not.toContain(shared.key);
  expect(listing(CONFIG)[0]).toMatch(new RegExp(`^1 of ${MACHINE_AND_SHARED_KEYS} keys set`));

  // Set on work too: work's row is its own value and names the shared default it hides;
  // default's row is unchanged. A key set at both levels is one row, so the count stays 1.
  runConfig({
    kind: "set",
    key: shared.key,
    value: sharedDefault,
    view: { kind: "profile", profile: WORK },
    dryRun: false,
  });
  const work = profileView(WORK);
  expect(rowOf(work, shared.key)).toContain(`  * ${shared.key}=${sharedDefault}`);
  expect(rowOf(work, shared.key)).toContain(`(overrides the shared default ${sharedDefault})`);
  expect(rowOf(work, shared.key)).not.toContain("(shared default)");
  expect(rowOf(profileView(null), shared.key)).toContain("(shared default)");
  expect(listing({ kind: "profile", profile: WORK })[0]).toMatch(
    new RegExp(`^1 of ${PROFILE_VIEW_KEYS.length} keys set`),
  );

  // With the shared default gone the override hides the built-in default, named once: no
  // `default` cell beside it.
  runConfig({ kind: "unset", key: shared.key, view: CONFIG, dryRun: false });
  const overrideRow = rowOf(profileView(WORK), shared.key);
  expect(overrideRow).toContain(`  * ${shared.key}=${sharedDefault}`);
  expect(overrideRow).toContain(`(overrides the built-in default ${sharedDefault})`);
  expect(overrideRow).not.toContain(`default ${sharedDefault} `);
});

test("configTable() narrows with the width: the header packs to it, the right column stacks under the key row at 40, and nothing runs past it: a lead wider than the terminal splits at the edge", () => {
  const at = (width: number): string[] =>
    configTable(stored({ "daemon.strict-port": true }), { ...PLAIN_TABLE, width }).split("\n");
  const headers: [number, string[]][] = [
    [
      60,
      [
        `1 of ${MACHINE_AND_SHARED_KEYS} keys set (*).`,
        "agent config set <key> <value> (or <key>=<value>)",
        "agent config unset <key> reverts",
        "a profile's own keys: agent profile [<name>] set|unset|get",
        "",
      ],
    ],
    [
      40,
      [
        `1 of ${MACHINE_AND_SHARED_KEYS} keys set (*).`,
        "agent config set <key> <value> (or",
        "<key>=<value>)",
        "agent config unset <key> reverts",
        "a profile's own keys: agent profile",
        "[<name>] set|unset|get",
        "",
      ],
    ],
  ];
  for (const [width, header] of headers) {
    expect(at(width).slice(0, header.length), String(width)).toEqual(header);
  }
  // Nothing runs past the width at either: a key=value lead wider than the terminal splits at
  // the edge, with its remainder on the next line.
  expect(at(60).filter((l) => l.length > 60)).toEqual([]);
  const out = at(40);
  expect(out.filter((l) => l.length > 40)).toEqual([]);
  const urlLead = out.indexOf("    cost.pricing-url=https://openrouter.");
  expect(urlLead).toBeGreaterThan(0);
  expect(out[urlLead + 1]).toBe("      ai/api/v1/models");
  // The right column stacks under each key row at a six-space indent.
  const strict = out.indexOf("  * daemon.strict-port=true");
  expect(strict).toBeGreaterThan(0);
  expect(out[strict + 1]).toBe("      [bool] default false");
  const strictDescribe = CONFIG_REGISTRY.find((d) => d.key === "daemon.strict-port")?.describe;
  expect(out[strict + 2]).toBe(`      ${strictDescribe}`);
  // A banner whose title leaves the note too little room stacks it under the title instead of
  // running past the width: the longest profile name fills the width on its own.
  const longName = parseProfileName("a".repeat(32));
  const long = configTable(stored({}, { [longName]: {} }), {
    ...PLAIN_TABLE,
    width: 40,
    view: { kind: "profile", profile: longName },
  }).split("\n");
  const bannerAt = long.findIndex((l) => l.startsWith("PROFILE "));
  expect(long[bannerAt]).toBe(`PROFILE ${longName}`);
  expect(long[bannerAt + 1]?.startsWith("      (this profile's keys;")).toBe(true);
  expect(long.slice(bannerAt, bannerAt + 4).filter((l) => l.length > 40)).toEqual([]);
});

test("projectedProxyConfig(): force keys always project (built-in default or stored), opt-in keys and catalog defaults project a stored value and clear their path otherwise, per profile, along the registry's paths; internal keys never leak", () => {
  tmpHome();
  // Empty store: the force-projected keys resolve to their built-in defaults; every opt-in key is
  // an entry WITHOUT a value, the clear that lets the proxy's own default stand.
  const empty = projectedProxyConfig(null);
  // The three model keys are catalog defaults: before launch no catalog is known, so their paths
  // are cleared too (the proxy's own defaults stand until the post-launch pass lands the alias's
  // target), under the proxy's per-provider small model key.
  const modelKeys: [ConfigKey, string[]][] = [
    ["proxy.alpha-search.model", ["alphaSearchModel"]],
    ["proxy.message-websearch-model", ["messageApiWebSearchModel"]],
    ["proxy.small-model", ["smallModels", "copilot"]],
  ];
  for (const [key, path] of modelKeys) {
    expect(projectedEntry(empty, path)).toEqual({ key, path, value: undefined });
  }
  expect(projectedValue(empty, ["useResponsesApiWebSocket"])).toBe(true);
  expect(projectedValue(empty, ["useResponsesApiWebSearch"])).toBe(true);
  expect(projectedValue(empty, ["useMessagesApi"])).toBe(true);
  expect(empty.filter((e) => e.value !== undefined)).toHaveLength(3);
  const optIn: [ConfigKey, string[]][] = [
    ["proxy.alpha-search.codex-priority", ["alphaSearchCodexPriority"]],
    ["proxy.claude-auto-model", ["claudeAutoModel"]],
    ["proxy.claude-token-multiplier", ["claudeTokenMultiplier"]],
    ["proxy.responses.context-management", ["contextManagement", "responses"]],
  ];
  for (const [key, path] of optIn) {
    expect(projectedEntry(empty, path)).toEqual({ key, path, value: undefined });
  }
  expect(empty).toHaveLength(10);
  // A stored override on a force key is honored; a stored opt-in key now appears too, each under
  // the proxy's own key (the paths are the proxy's contract): the nested one under
  // contextManagement.responses (the pre-1.14 flat key is never projected).
  const cfg = new CopilotEnvConfig();
  cfg.set({
    "proxy.responses.websocket": true,
    "proxy.message-websearch-model": "gpt-5",
    "proxy.responses.context-management": true,
    "proxy.alpha-search.codex-priority": false,
    "proxy.alpha-search.model": "gpt-5",
    "proxy.claude-auto-model": "claude-haiku-4.5",
  });
  const projected = projectedProxyConfig(null);
  expect(projectedValue(projected, ["useResponsesApiWebSocket"])).toBe(true);
  expect(projectedValue(projected, ["messageApiWebSearchModel"])).toBe("gpt-5");
  expect(projectedValue(projected, ["alphaSearchCodexPriority"])).toBe(false);
  expect(projectedValue(projected, ["alphaSearchModel"])).toBe("gpt-5");
  expect(projectedValue(projected, ["claudeAutoModel"])).toBe("claude-haiku-4.5");
  expect(projectedValue(projected, ["contextManagement", "responses"])).toBe(true);
  expect(projectedValue(projected, ["useResponsesApiContextManagement"])).toBeUndefined();
  // Copilot-env-internal keys never leak into the proxy projection.
  cfg.set({ "daemon.auto-start": true, "claude.desktop": false });
  expect(projectedProxyConfig(null)).toEqual(projected);
  expect(projectedValue(projected, ["autoStart"])).toBeUndefined();
  // A profile's daemon projects the profile's own override over the global value, and a knob set
  // for that profile alone; the default profile's projection is unchanged by either.
  cfg.setProfile(WORK, { "proxy.small-model": "gpt-5-codex", "proxy.claude-token-multiplier": 2 });
  const work = projectedProxyConfig(WORK);
  expect(projectedValue(work, ["smallModels", "copilot"])).toBe("gpt-5-codex");
  expect(projectedValue(work, ["claudeTokenMultiplier"])).toBe(2);
  expect(projectedValue(work, ["messageApiWebSearchModel"])).toBe("gpt-5");
  expect(projectedProxyConfig(null)).toEqual(projected);
  // No two projected entries (force or opt-in) may share a path: the later entry's set or clear
  // would silently undo the earlier one's on every start.
  const allProjectedPaths = CONFIG_REGISTRY.filter(isProxyProjected).map((d) =>
    JSON.stringify(d.proxyPath),
  );
  expect(new Set(allProjectedPaths).size).toBe(allProjectedPaths.length);
});

/** The daemon's catalog at the post-launch pass: a lightweight Responses GPT, a powerful one, and a lightweight Claude model off the Responses wire. */
const DAEMON_MODELS: AvailableModel[] = [
  { id: "claude-haiku-5.5", category: "lightweight", endpoints: ["/v1/messages"] },
  { id: "gpt-6-sol", category: "powerful", endpoints: [RESPONSES_ENDPOINT] },
  { id: "gpt-6-luna", category: "lightweight", endpoints: [RESPONSES_ENDPOINT] },
];

/** That catalog as the landing reads it: the luna is gpt-small, the sol gpt-latest, the haiku claude-small. */
const DAEMON_CATALOG: CatalogView = {
  models: DAEMON_MODELS,
  aliases: {
    "gpt-small": "gpt-6-luna",
    "gpt-latest": "gpt-6-sol",
    "claude-small": "claude-haiku-5.5",
  },
};

/** The proxy's config.json path for proxy.small-model. */
const SMALL_PATH = ["smallModels", "copilot"];

// The post-launch pass renders the same projection with the daemon's own catalog view, so a model
// key lands what its alias resolves to and the alias itself never reaches the daemon.
test("projectedProxyConfig() with a catalog: a model default lands its alias's target when that serves the key's wire, else the cheapest serving it, else clears the path, each said in the entry", () => {
  tmpHome();
  const projected = projectedProxyConfig(null, new CopilotEnvConfig(), DAEMON_CATALOG);
  // The alias's target serves every wire here, so all three land it as an alias resolution.
  const landed = { alias: "gpt-small", source: "alias" };
  expect(projectedEntry(projected, ["alphaSearchModel"])).toEqual({
    key: "proxy.alpha-search.model",
    path: ["alphaSearchModel"],
    value: "gpt-6-luna",
    landing: landed,
  });
  expect(projectedEntry(projected, ["messageApiWebSearchModel"])).toEqual({
    key: "proxy.message-websearch-model",
    path: ["messageApiWebSearchModel"],
    value: "gpt-6-luna",
    landing: landed,
  });
  expect(projectedEntry(projected, SMALL_PATH)).toEqual({
    key: "proxy.small-model",
    path: SMALL_PATH,
    value: "gpt-6-luna",
    landing: landed,
  });
  // Nothing else moves against the catalog-free render.
  const resolved = projected.filter((e) => e.landing !== undefined).map((e) => e.key);
  expect(resolved).toEqual([
    "proxy.alpha-search.model",
    "proxy.message-websearch-model",
    "proxy.small-model",
  ]);
  expect(projected.filter((e) => e.landing === undefined)).toEqual(
    projectedProxyConfig(null).filter((e) => !resolved.includes(e.key)),
  );

  // No lightweight GPT listed: the two search keys fall to the cheapest Responses model (the
  // powerful sol), the small model to the first lightweight listed (the haiku), each said so.
  const noSmall: CatalogView = {
    models: DAEMON_MODELS.filter((m) => m.id !== "gpt-6-luna"),
    aliases: { "gpt-latest": "gpt-6-sol", "claude-small": "claude-haiku-5.5" },
  };
  const fallen = projectedProxyConfig(null, new CopilotEnvConfig(), noSmall);
  expect(projectedEntry(fallen, ["alphaSearchModel"])).toEqual({
    key: "proxy.alpha-search.model",
    path: ["alphaSearchModel"],
    value: "gpt-6-sol",
    landing: { alias: "gpt-small", source: "fallback" },
  });
  expect(projectedEntry(fallen, SMALL_PATH)).toEqual({
    key: "proxy.small-model",
    path: SMALL_PATH,
    value: "claude-haiku-5.5",
    landing: { alias: "gpt-small", source: "fallback" },
  });

  // A catalog with nothing a key can use (Claude only: no Responses model) clears that key's path
  // and says so; the small model, which takes any chat model, still lands the haiku.
  const claudeOnly: CatalogView = {
    models: DAEMON_MODELS.slice(0, 1),
    aliases: { "claude-small": "claude-haiku-5.5" },
  };
  const cleared = projectedProxyConfig(null, new CopilotEnvConfig(), claudeOnly);
  expect(projectedEntry(cleared, ["alphaSearchModel"])).toEqual({
    key: "proxy.alpha-search.model",
    path: ["alphaSearchModel"],
    value: undefined,
    landing: { alias: "gpt-small", source: "none" },
  });
  expect(projectedEntry(cleared, SMALL_PATH)?.value).toBe("claude-haiku-5.5");
});

// The proxy maps `alphaSearchModel` and the Messages route's `claudeAutoModel` through its model
// mappings and sends the other paths raw, so a stored alias on any projected model key must land
// its target from here or the word reaches Copilot.
test("projectedProxyConfig() with a catalog: a stored id lands as stored, a stored alias on a projected model key lands its target once the catalog is known and rides raw before launch", () => {
  tmpHome();
  const cfg = new CopilotEnvConfig();
  cfg.set({ "proxy.small-model": "gpt-5-mini" });
  expect(projectedEntry(projectedProxyConfig(null, cfg, DAEMON_CATALOG), SMALL_PATH)).toEqual({
    key: "proxy.small-model",
    path: SMALL_PATH,
    value: "gpt-5-mini",
  });

  cfg.set({ "proxy.small-model": "gpt-latest", "proxy.claude-auto-model": "claude-small" });
  const resolved = projectedProxyConfig(null, cfg, DAEMON_CATALOG);
  expect(projectedEntry(resolved, SMALL_PATH)).toEqual({
    key: "proxy.small-model",
    path: SMALL_PATH,
    value: "gpt-6-sol",
    landing: { alias: "gpt-latest", source: "alias" },
  });
  expect(projectedEntry(resolved, ["claudeAutoModel"])).toEqual({
    key: "proxy.claude-auto-model",
    path: ["claudeAutoModel"],
    value: "claude-haiku-5.5",
    landing: { alias: "claude-small", source: "alias" },
  });
  const raw = projectedProxyConfig(null, cfg);
  expect(projectedValue(raw, SMALL_PATH)).toBe("gpt-latest");
  expect(projectedValue(raw, ["claudeAutoModel"])).toBe("claude-small");

  // With nothing stored, no catalog renders the same as the pre-launch pass: cleared.
  cfg.del("proxy.small-model");
  cfg.del("proxy.claude-auto-model");
  expect(projectedProxyConfig(null, cfg, null)).toEqual(projectedProxyConfig(null, cfg));
});

test("unset IS the default where the read sites layer their own", () => {
  // A disabled override, a floating pin, and the update cooldown (whose two read sites apply
  // different defaults: none for `agent update`, 7 days for autoupdate).
  for (const key of ["proxy.claude-auto-model", "daemon.version", "update.cooldown"] as const) {
    expect(configDefaultValue(registryEntry(key))).toBeUndefined();
  }
});

// One unreadable prefs file, two contracts. POSIX non-root only: root bypasses file modes.
//   read(), wiring, the float pin, the port knobs  -> throw; never decide on an unproven "no preference"
//   the in-daemon watchdog's tick gates and the update preflight -> built-in defaults; a throw there
//   would kill the serving daemon, and the preflight must never act on an unproven on
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "an unreadable prefs store: read() throws; the watchdog gates and the update preflight degrade to defaults",
  () => {
    tmpHome();
    const cfg = new CopilotEnvConfig();
    cfg.set({
      "daemon.auto-start": true,
      "daemon.idle-timeout": 30,
      "daemon.port": 5555,
      "update.auto": true,
    });
    const file = new CopilotApiPaths().stateStoreFile;
    chmodSync(file, 0o000);
    try {
      expect(() => cfg.read()).toThrow("refusing to treat an unreadable store as empty");
      expect(() => cfg.defaultPort()).toThrow(file);
      expect(() => cfg.wireMcpEnabled("claude.wire-mcp")).toThrow(file);
      // The watchdog-reachable gates and the preflight must NOT throw; they answer the defaults.
      expect(cfg.autoStartEnabled()).toBe(false);
      expect(cfg.idleTimeoutSeconds()).toBe(configDefaultNumber("daemon.idle-timeout"));
      expect(cfg.autoUpdateEnabled()).toBe(false);
    } finally {
      chmodSync(file, 0o600);
    }
    // Control: readable again, every reader answers the stored values.
    expect(cfg.autoStartEnabled()).toBe(true);
    expect(cfg.idleTimeoutSeconds()).toBe(30);
    expect(cfg.defaultPort()).toBe(5555);
    expect(cfg.autoUpdateEnabled()).toBe(true);
  },
);

test("configTable colors through the ungated palette: `color: true` paints even where the environment says no color", () => {
  const esc = String.fromCharCode(27);
  const out = configTable(stored({ "daemon.strict-port": true }), { ...PLAIN_TABLE, color: true });
  expect(out).toContain(`${esc}[36mdaemon.strict-port${esc}[39m`);
  expect(configTable(stored({}), PLAIN_TABLE)).not.toContain(esc);
});
