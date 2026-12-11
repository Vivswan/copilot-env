// End-to-end daemon lifecycle against the fake proxy (COPILOT_API_ENTRY -> test/helpers/fakes/copilot-api.mjs),
// so no Copilot auth is needed. It rewires agent configs in whatever HOME it sees, so it refuses
// to run outside a container or a CI runner. On a developer machine:
//   bun run test:docker --lifecycle
//
//   start -> health --scope runtime must pass -> stop -> health --scope runtime must FAIL
// start/stop and the probe verify each other, so neither can pass alone.
import { readFileSync, writeSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { GATEWAY_MODELS_ENV } from "../../src/harness/antigravity/env.ts";
import { GROK_API_KEY_ENV } from "../../src/harness/grok/env.ts";
import { GROK_UPDATER_OFF_ENV } from "../../src/harness/grok/launch.ts";
import { GROK_HOME_ENV, grokProfileHome } from "../../src/harness/grok/paths.ts";
import { HARNESS_IDS, type HarnessId } from "../../src/harness/harness.ts";
import { MODEL_KEY, PROVIDER_ID, PROVIDERS_KEY } from "../../src/harness/opencode/inspect.ts";
import { referencedFile } from "../../src/harness/opencode/key.ts";
import {
  opencodeConfigDir,
  opencodeConfigPath,
  opencodeKeyPath,
} from "../../src/harness/opencode/paths.ts";
import { pidLiveness } from "../../src/lib/os/pid.ts";
import { ProxyConfig } from "../../src/proxy/proxy_config.ts";
import { CopilotEnvRunState } from "../../src/proxy/run_state.ts";
import { type Profile, parseProfileName } from "../../src/store/profile.ts";
import {
  cli,
  cliOrExit,
  fail,
  redactFailuresWith,
  requireDisposableHome,
  runnerOs,
} from "./smoke-support.ts";

requireDisposableHome("lifecycle-smoke.ts", "mutates", "--lifecycle");
redactFailuresWith(withoutKeys);

/** The runner's label for the messages. */
const os = runnerOs();

/** The named profile the smoke lands beside the default. */
const PROFILE = parseProfileName("work");

/** agy's picker, two ids, so the rendering proves the list and not one id's special case. */
const AGY_MODELS = "claude-haiku-5.5,mai-code-2";

/** grok's picker, the same two ids: the tables render from the key, no catalog fetch. */
const GROK_MODELS = AGY_MODELS;

/** OpenCode's picker, the same two ids: the entry renders one model per id whatever the catalog answers. */
const OPENCODE_MODELS = AGY_MODELS;

function failOn(message: string): never {
  return fail(`${message} on ${os}`);
}

function readPid(): number | undefined {
  return new CopilotEnvRunState().read().pid;
}

function readProfilePid(): number | undefined {
  return CopilotEnvRunState.forProfile(PROFILE).read().pid;
}

function daemonAlive(pid: number): boolean {
  return pidLiveness(pid) === "alive";
}

/** The profile's `env` must export the picker exactly as the key named it (POSIX form on every
 *  OS: `env` renders posix without `--format`). */
function assertAgyPicker(profile: Profile): void {
  const args = profile === null ? ["profile", "env"] : ["profile", profile, "env"];
  const env = cliOrExit(args, { stdout: "piped" });
  const want = `export ${GATEWAY_MODELS_ENV}='${AGY_MODELS}'`;
  if (!env.split(/\r?\n/).includes(want)) {
    writeSync(1, withoutKeys(env));
    failOn(`${args.join(" ")} did not export the configured agy picker (${want})`);
  }
}

/** A diagnostic's copy of an env export with every `export <NAME>_API_KEY=...` line dropped,
 *  whatever its quoting: the smoke's keys are a fake daemon's, and a log is still no place for one. */
function withoutKeys(text: string): string {
  return text
    .split("\n")
    .filter((line) => !/^export [A-Za-z0-9_]*_API_KEY=/.test(line))
    .join("\n");
}

/** The profile's `env` must export grok's credential variable with the profile daemon's own key
 *  (compared, never printed: a failure names the variable and the line count alone), the knob
 *  that turns grok's auto-updater off beside it, and, for a named profile, its own GROK_HOME. */
function assertGrokExports(profile: Profile): void {
  const args = profile === null ? ["profile", "env"] : ["profile", profile, "env"];
  const lines = cliOrExit(args, { stdout: "piped" }).split(/\r?\n/);
  const expected = ProxyConfig.forProfile(profile).apiKey();
  const want = `export ${GROK_API_KEY_ENV}='${expected}'`;
  if (expected === null || !lines.includes(want)) {
    failOn(
      `${args.join(" ")} did not export ${GROK_API_KEY_ENV} with the daemon's key (${lines.length} lines printed)`,
    );
  }
  for (const [name, value] of Object.entries(GROK_UPDATER_OFF_ENV)) {
    const knob = `export ${name}='${value}'`;
    if (!lines.includes(knob)) {
      writeSync(1, withoutKeys(lines.join("\n")));
      failOn(`${args.join(" ")} did not export grok's auto-updater knob (${knob})`);
    }
  }
  if (profile === null) return;
  const home = `export ${GROK_HOME_ENV}='${grokProfileHome(profile)}'`;
  if (!lines.includes(home)) {
    writeSync(1, withoutKeys(lines.join("\n")));
    failOn(`${args.join(" ")} did not export the profile's home (${home})`);
  }
}

/** OpenCode reads the wiring from its own config file, so the profile's `env` exports nothing for
 *  it; the rendered entry must list exactly the picker's ids, select the first, and name by
 *  `settings.apiKey` the profile's own key file, which must hold the profile daemon's own key
 *  (compared, never printed). */
function assertOpencodeWiring(profile: Profile): void {
  const args = profile === null ? ["profile", "env"] : ["profile", profile, "env"];
  const lines = cliOrExit(args, { stdout: "piped" }).split(/\r?\n/);
  const exported = lines.filter((line) => line.startsWith("export OPENCODE_"));
  if (exported.length > 0) {
    writeSync(1, withoutKeys(lines.join("\n")));
    failOn(
      `${args.join(" ")} exported ${exported.length} OpenCode variable(s); OpenCode takes none`,
    );
  }
  const configPath = opencodeConfigPath(opencodeConfigDir(profile));
  const doc = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  const providers = (doc[PROVIDERS_KEY] ?? {}) as Record<
    string,
    { models?: Record<string, unknown>; settings?: Record<string, unknown> }
  >;
  const ids = Object.keys(providers[PROVIDER_ID]?.models ?? {}).join(",");
  if (ids !== OPENCODE_MODELS) {
    failOn(
      `${configPath} lists [${ids}] under ${PROVIDER_ID}, not the configured picker (${OPENCODE_MODELS})`,
    );
  }
  const selected = `${PROVIDER_ID}/${OPENCODE_MODELS.split(",")[0]}`;
  if (doc[MODEL_KEY] !== selected) {
    failOn(`${configPath} selects ${JSON.stringify(doc[MODEL_KEY])}, not ${selected}`);
  }
  // The writer spells the reference absolute (OpenCode resolves a relative one from the config
  // dir, so the read follows that rule all the same); it must name this profile's own key file.
  const named = referencedFile(providers[PROVIDER_ID]?.settings?.apiKey);
  if (named === null || !isAbsolute(named)) {
    failOn(
      `${configPath} names ${named ?? "no key file"} as settings.apiKey, not an absolute {file:} reference`,
    );
  }
  const target = resolve(dirname(configPath), named);
  const keyPath = opencodeKeyPath(profile);
  if (target !== resolve(keyPath))
    failOn(`${configPath} names ${target} as its key file, not ${keyPath}`);
  const expected = ProxyConfig.forProfile(profile).apiKey();
  if (expected === null || readFileSync(target, "utf8").trim() !== expected) {
    failOn(`${target} does not hold the profile daemon's key`);
  }
}

/** What the smoke proves per harness once a profile is wired, by id, so a new harness takes a case here or opts out by name: claude and codex read their own files and export nothing picker-shaped; the other three render a picker from the key. */
const WIRING_ASSERTIONS: Record<HarnessId, ((profile: Profile) => void) | null> = {
  claude: null,
  codex: null,
  antigravity: assertAgyPicker,
  grok: assertGrokExports,
  opencode: assertOpencodeWiring,
};

function assertWiring(profile: Profile): void {
  for (const id of HARNESS_IDS) WIRING_ASSERTIONS[id]?.(profile);
}

// `agent start` and every wiring command need a credential first; the fake proxy never reads the
// token, so any string satisfies the gate headless. A daemon launch with a credential selects its
// client identity and host by probing Copilot, which refuses a fake token; the pin and the literal
// are the two knobs that skip both probes (the token-label lookup at api.github.com still runs,
// best-effort).
cliOrExit(["profile", "set", "identity", "copilot-developer-cli"]);
cliOrExit(["profile", "set", "host", "https://copilot.invalid"]);
cliOrExit(["auth", "--set", "fake-default-token"]);

cliOrExit(["start"]);
cliOrExit(["health", "--scope", "runtime"]);

// Managed mode (auto-start on): a redundant `start` must keep the SAME pid, so it never
// disrupts a connected agent; `--force` relaunches. The gate is the "[start:noop]" machine
// marker, an external contract of src/commands/run/start.ts, so the human wording is free to change.
cliOrExit(["config", "set", "daemon.auto-start", "true"]);
const pidBefore = readPid();

const redundantStart = cliOrExit(["start"], { stdout: "piped" });
writeSync(1, redundantStart);
if (!redundantStart.includes("[start:noop]")) failOn("managed redundant start did not no-op");
const pidAfter = readPid();
if (pidBefore !== pidAfter) {
  failOn(`managed redundant start changed the pid (${pidBefore} -> ${pidAfter})`);
}
cliOrExit(["health", "--scope", "runtime"]);
cliOrExit(["start", "--force"]);
const pidForced = readPid();
if (pidAfter === pidForced) failOn("start --force did not relaunch a fresh daemon");
cliOrExit(["health", "--scope", "runtime"]);
cliOrExit(["config", "unset", "daemon.auto-start"]);

// agy's picker: the wiring would fetch Copilot's catalog, which `copilot.invalid` cannot serve, and
// an empty picker is a red setup check by design. The key names the list outright (no fetch), the
// global value is every profile's default, and the rendered export must be exactly what was set.
cliOrExit(["config", "set", "antigravity.models", AGY_MODELS]);
cliOrExit(["config", "set", "grok.models", GROK_MODELS]);
cliOrExit(["config", "set", "opencode.models", OPENCODE_MODELS]);
cliOrExit(["init", "--proxy"]);
cliOrExit(["health", "--scope", "setup"]);
assertWiring(null);
console.log(`health OK while running on ${os}`);

// Named-profile daemon BESIDE the default: `add` records the mode, `auth` lands the credential
// and wires BOTH agents; its daemon gets an isolated home and reserved port; stopping/deleting it
// must leave the default daemon untouched.
cliOrExit(["profile", PROFILE, "add", "--proxy", "--no-auth"]);
// The identity and host keys are per profile: the work daemon's launch needs its own pin and
// literal, or its fake token is probed like the default's would have been. Pinned before the
// credential lands, as the default's were: `set identity` probes a resolvable credential first,
// and the fake token would fail that probe.
cliOrExit(["profile", PROFILE, "set", "identity", "copilot-developer-cli"]);
cliOrExit(["profile", PROFILE, "set", "host", "https://copilot.invalid"]);
cliOrExit(["profile", PROFILE, "auth", "--set", "fake-profile-token"]);
assertWiring(PROFILE);
if (!cliOrExit(["list"], { stdout: "piped" }).includes(PROFILE)) {
  failOn("agent list did not report the work profile");
}
const checkCode = cli(["profile", PROFILE, "check"]).code;
if (checkCode !== 2) failOn(`profile work check should exit 2 (proxy), got ${checkCode}`);
cliOrExit(["profile", PROFILE, "start"]);
cliOrExit(["profile", PROFILE, "start", "--check"]);
cliOrExit(["start", "--check"]);
if (readPid() === readProfilePid()) failOn("profile daemon shares the default pid");
const workPid = readProfilePid() ?? failOn("profile daemon recorded no pid");
cliOrExit(["profile", PROFILE, "stop"]);
// `stop` clears the tracked pid, so `start --check` alone can't prove the PROCESS
// died -- assert on the saved pid directly (SIGTERM is async; allow a short grace).
for (let attempt = 0; attempt < 5 && daemonAlive(workPid); attempt++) {
  await sleep(1000);
}
if (daemonAlive(workPid)) failOn(`profile daemon (pid ${workPid}) survived profile stop`);
if (cli(["profile", PROFILE, "start", "--check"]).code === 0) {
  failOn("profile daemon still up after profile stop");
}
if (cli(["start", "--check"]).code !== 0) failOn("default daemon died with the profile daemon");
cliOrExit(["profile", PROFILE, "del", "--yes"]);
if (cli(["profile", PROFILE, "check"], { stdout: "null", stderr: "null" }).code === 0) {
  failOn("profile still exists after profile work del");
}
console.log(`profile daemon lifecycle OK on ${os}`);

cliOrExit(["stop"]);
if (cli(["health", "--scope", "runtime"]).code === 0) failOn("health reported healthy after stop");
console.log(`start/stop + health OK on ${os}`);
