// What the float is told: the version bounds in copilot-env.config, the default cooldown in
// bunfig.toml, the env and config pins, and the seams a run resolves once (FloatContext). Both
// files are embedded in the binary beside the code, so an installed root has no copy.
import "../../lib/self/dotenv.ts";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { parse } from "@std/dotenv/parse";
import { createConsola } from "consola";
import * as fs from "../../lib/fs/facade.ts";
import type { Fetch } from "../../lib/net/fetch.ts";
import { ASSET_ROOT } from "../../lib/self/root.ts";
import { type ConsolaCreateOptions, wrapToTerminal } from "../../lib/terminal/logger.ts";
import { type SemverString, toSemverString, versionLessThan } from "../../lib/text/semver.ts";
import { isTomlTable, parseToml } from "../../lib/text/toml.ts";
import { SECONDS_PER_DAY } from "../../lib/time/time.ts";
import { CopilotEnvConfig } from "../../store/env_config.ts";
import { resolveRootHome } from "../../store/paths.ts";

const PROJECT_CONFIG_FILE = "copilot-env.config";

const CONFIG_KEYS = ["PROXY_MIN_VERSION", "PROXY_MAX_VERSION"] as const;

const BUNFIG_FILE = "bunfig.toml";

export const PROXY_VERSION_ENV = "COPILOT_API_VERSION";

const MIN_RELEASE_AGE_ENV = "COPILOT_API_MIN_RELEASE_AGE";

const loggerOptions: ConsolaCreateOptions = {
  stdout: process.stderr,
  stderr: process.stderr,
  fancy: false,
  formatOptions: { date: false },
};
export const logger = wrapToTerminal(createConsola(loggerOptions));

type ProjectConfigKey = (typeof CONFIG_KEYS)[number];

export type ProjectConfig = {
  readonly proxyMinVersion: SemverString;
  readonly proxyMaxVersion: SemverString | null;
};

interface InstallRunResult {
  status: number;
  stderr: string;
}

/** Runs the bun CLI the running binary carries (`BUN_BE_BUN=1` makes a compiled binary one;
 *  a checkout's execPath is bun already). `env` is an OVERLAY the runner merges over the
 *  process env. */
export type InstallRunner = (
  args: string[],
  options: { cwd: string; env: Record<string, string> },
) => InstallRunResult;

export interface FloatContext {
  rootHome: string;
  config: ProjectConfig;
  fetchLike: Fetch;
  runner: InstallRunner;
  nowMs: number;
}

export interface ProxyFloatDeps {
  /** Defaults to the resolved root home; a test points it at a scratch one. */
  rootHome?: string;

  /** Defaults to the checkout's own project config (readProjectConfig). */
  config?: ProjectConfig;

  /** Seconds; unset defers to env > config > built-in default. */
  cooldownSeconds?: number;

  /** Defaults to the global fetch; a test answers the registry document from a stub. */
  fetchLike?: Fetch;

  /** Defaults to the real `bun install` runner; a test records the calls instead. */
  runner?: InstallRunner;

  /** The float's clock; defaults to Date.now(). */
  nowMs?: number;
}

function isProjectConfigKey(key: string): key is ProjectConfigKey {
  return (CONFIG_KEYS as readonly string[]).includes(key);
}

function optionalValue(value: string | undefined): string | null {
  if (value === undefined || value === "" || value === "null") return null;
  return value;
}

function requiredValue(
  raw: Partial<Record<ProjectConfigKey, string>>,
  key: ProjectConfigKey,
  source: string,
): string {
  const value = raw[key];
  if (value === undefined || value === "") {
    throw new Error(`${source}: ${key} is required`);
  }
  return value;
}

// versionLessThan reads an unparseable side as "not less-than", so a garbage bound would silently
// disable every downstream range check: the floor would fail open. Parsing here makes that state
// unrepresentable.
function semverValue(key: ProjectConfigKey, value: string, source: string): SemverString {
  const parsed = toSemverString(value);
  if (parsed === null) {
    throw new Error(`${source}: ${key} is not a semver version: "${value}"`);
  }
  return parsed;
}

function knownKeys(content: string): Partial<Record<ProjectConfigKey, string>> {
  const raw: Partial<Record<ProjectConfigKey, string>> = {};
  for (const [key, value] of Object.entries(parse(content))) {
    if (isProjectConfigKey(key)) raw[key] = value;
  }
  return raw;
}

export function parseProjectConfig(content: string, source = PROJECT_CONFIG_FILE): ProjectConfig {
  const raw = knownKeys(content);

  const proxyMinVersion = semverValue(
    "PROXY_MIN_VERSION",
    requiredValue(raw, "PROXY_MIN_VERSION", source),
    source,
  );
  const rawMaxVersion = optionalValue(raw.PROXY_MAX_VERSION);
  const proxyMaxVersion =
    rawMaxVersion === null ? null : semverValue("PROXY_MAX_VERSION", rawMaxVersion, source);
  // This parser is the only production producer of a ProjectConfig, so consumers never see floor >
  // ceiling.
  if (proxyMaxVersion !== null && versionLessThan(proxyMaxVersion, proxyMinVersion)) {
    throw new Error(
      `PROXY_MAX_VERSION (${proxyMaxVersion}) is below PROXY_MIN_VERSION (${proxyMinVersion})`,
    );
  }

  return { proxyMinVersion, proxyMaxVersion };
}

/** ASSET_ROOT, not the install root: the file is embedded in the compiled binary and never
 *  materialized, so an installed root has no copy. `root` is for test fixtures. */
export function readProjectConfig(root: string = ASSET_ROOT): ProjectConfig {
  const path = join(root, PROJECT_CONFIG_FILE);
  return parseProjectConfig(fs.readText(path), path);
}

/** bunfig.toml's `[install] minimumReleaseAge`, the one source of the float's default cooldown, so
 *  the proxy a float selects is never younger than what `bun install` itself would take. `root`
 *  is for test fixtures. */
export function readInstallMinimumReleaseAge(root: string = ASSET_ROOT): number {
  const path = join(root, BUNFIG_FILE);
  const install = parseToml(fs.readText(path)).install;
  const age = isTomlTable(install) ? install.minimumReleaseAge : undefined;
  if (typeof age !== "number" || !Number.isInteger(age) || age < 0) {
    throw new Error(
      `${path}: [install] minimumReleaseAge must be a whole number of seconds, got ${JSON.stringify(
        age,
      )}`,
    );
  }
  return age;
}

/** One published version, spelled canonically: what a record holds and what an exact pin is. A
 *  `v` prefix or a ragged core is a tag or a typo, never silently normalized into a version. */
export function isExactVersion(value: string): boolean {
  return toSemverString(value) === value;
}

/** The config read is the store's STRICT one: an unreadable prefs store throws rather than read as
 *  "no pin", because floating past a supply-chain pin on an unproven empty is exactly what the pin
 *  exists to prevent. An env pin short-circuits before the store is consulted, so it keeps working
 *  even then. */
export function resolveProxyVersionOverride(): string | undefined {
  return process.env[PROXY_VERSION_ENV]?.trim() || new CopilotEnvConfig().proxyVersionPin();
}

/** The single source the float, the verify status, and health all read; 0 disables. */
export function resolveMinimumReleaseAgeSeconds(): number {
  const raw = process.env[MIN_RELEASE_AGE_ENV]?.trim();
  if (raw) {
    if (!/^\d+$/.test(raw)) {
      throw new Error(`${MIN_RELEASE_AGE_ENV} must be a whole number of seconds (got '${raw}')`);
    }
    return Number.parseInt(raw, 10);
  }
  // Strict config read, like the version pin: a stored cooldown must not be shortened to the
  // default by an unreadable store. The default is bunfig.toml's `[install] minimumReleaseAge`,
  // the floor `bun install` itself applies, so the float never selects a proxy younger than the
  // checkout's own dependencies may be.
  return new CopilotEnvConfig().storedReleaseCooldownSeconds() ?? readInstallMinimumReleaseAge();
}

export function formatReleaseAge(seconds: number): string {
  if (seconds % SECONDS_PER_DAY === 0) return `${seconds / SECONDS_PER_DAY} days old`;
  return `${seconds} seconds old`;
}

function defaultInstallRunner(
  args: string[],
  options: { cwd: string; env: Record<string, string> },
): InstallRunResult {
  // biome-ignore lint/plugin/no_unbounded_child_spawn: the proxy package install runs for the user
  const result = spawnSync(process.execPath, args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { status: result.status ?? 1, stderr: result.stderr?.toString() ?? "" };
}

export function floatContext(deps: ProxyFloatDeps): FloatContext {
  return {
    rootHome: deps.rootHome ?? resolveRootHome(),
    config: deps.config ?? readProjectConfig(),
    fetchLike: deps.fetchLike ?? fetch,
    runner: deps.runner ?? defaultInstallRunner,
    nowMs: deps.nowMs ?? Date.now(),
  };
}
