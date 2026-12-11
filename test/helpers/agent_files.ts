// Not a test file (the `test` task collects only test/**/*.test.ts), so importing it registers
// nothing. The agent files and run state a test stages by hand, and the offline GitHub login
// lookup every token acquisition asks.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GITHUB_GRAPHQL_URL, setGithubLoginFetch } from "../../src/copilot/auth/github_login.ts";
import { type GatewayEnvInput, renderGatewayEnv } from "../../src/harness/antigravity/env.ts";
import { antigravityEnvPath } from "../../src/harness/antigravity/paths.ts";
import { type GrokRoute, managedGrokTable } from "../../src/harness/grok/config.ts";
import { renderGrokEnv } from "../../src/harness/grok/env.ts";
import { MODEL_TABLES_KEY, MODELS_KEY, MODELS_ROLES } from "../../src/harness/grok/inspect.ts";
import { grokConfigPath, grokEnvPath } from "../../src/harness/grok/paths.ts";
import { managedOpencodeEntry, type OpencodeRoute } from "../../src/harness/opencode/config.ts";
import {
  MODEL_KEY,
  PROVIDER_ID,
  PROVIDERS_KEY,
  selectionText,
} from "../../src/harness/opencode/inspect.ts";
import { opencodeConfigPath, opencodeKeyPath } from "../../src/harness/opencode/paths.ts";
import { pickerOfIds } from "../../src/harness/wiring/picker.ts";
import { stringifyToml } from "../../src/lib/text/toml.ts";
import { CopilotEnvRunState } from "../../src/proxy/run_state.ts";
import type { Profile, ProfileName } from "../../src/store/profile.ts";

/** Every token acquisition asks GitHub whose token it is; this answers offline from `logins`
 *  (token -> login), 401 for any other token. Reset with `setGithubLoginFetch(null)`. */
export function stubGithubLogins(logins: Record<string, string>): void {
  setGithubLoginFetch((input, init) => {
    if (input !== GITHUB_GRAPHQL_URL) throw new Error(`unexpected fetch of ${input}`);
    const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
    const login = logins[token];
    return Promise.resolve(
      login === undefined
        ? new Response('{"message":"Bad credentials"}', { status: 401 })
        : new Response(JSON.stringify({ data: { viewer: { login } } }), { status: 200 }),
    );
  });
}

/** The knobs of a stand-in [model_providers.copilot-env] table; `auth` is the inline table the
 *  managed proxy shape fills with proxyTokenCommand(). */
export interface CodexConfigTomlOptions {
  baseUrl: string;
  envKey?: string;
  wireApi?: string;
  auth?: { command: string; args: readonly string[] };
}

/** A minimal stand-in for the writers' [model_providers.copilot-env] table. The optional fields are
 *  fixture knobs, not a mode's shape: both managed shapes (src/harness/codex/config.ts) emit
 *  wire_api and an auth command, and neither emits env_key. Every reader parses it, so the
 *  serializer's own layout (auth as a sub-table) is the fixture's. */
export function codexConfigToml(opts: CodexConfigTomlOptions): string {
  const table: Record<string, unknown> = { base_url: opts.baseUrl };
  if (opts.envKey !== undefined) table.env_key = opts.envKey;
  if (opts.wireApi !== undefined) table.wire_api = opts.wireApi;
  if (opts.auth !== undefined) {
    table.auth = { command: opts.auth.command, args: [...opts.auth.args] };
  }
  return stringifyToml({
    model_provider: "copilot-env",
    model_providers: { "copilot-env": table },
  });
}

export function writeCodexConfigToml(codexHome: string, opts: CodexConfigTomlOptions): string {
  mkdirSync(codexHome, { recursive: true });
  const configPath = join(codexHome, "config.toml");
  writeFileSync(configPath, codexConfigToml(opts));
  return configPath;
}

export interface ClaudeSettingsOptions {
  /** The helper command, where the managed shape writes proxyTokenCommand(); any string serves a fixture. */
  apiKeyHelper: string;

  /** Lands as `env.ANTHROPIC_BASE_URL`; omitted, this writer adds no `env` table (`extra` still may). */
  baseUrl?: string;

  /** Top-level keys merged last, so one can override `apiKeyHelper` or `env`. */
  extra?: Record<string, unknown>;

  /** The shape our writer emits (2-space indent, trailing newline); off = one compact line. */
  pretty?: boolean;
}

export function claudeSettingsJson(opts: ClaudeSettingsOptions): string {
  const doc: Record<string, unknown> = { apiKeyHelper: opts.apiKeyHelper };
  if (opts.baseUrl !== undefined) doc.env = { ANTHROPIC_BASE_URL: opts.baseUrl };
  Object.assign(doc, opts.extra);
  return opts.pretty ? `${JSON.stringify(doc, null, 2)}\n` : JSON.stringify(doc);
}

export function writeClaudeSettings(claudeHome: string, opts: ClaudeSettingsOptions): string {
  mkdirSync(claudeHome, { recursive: true });
  const settingsPath = join(claudeHome, "settings.json");
  writeFileSync(settingsPath, claudeSettingsJson(opts));
  return settingsPath;
}

/** The rendering copilot-env's writer stores for `profile`, as renderGatewayEnv shapes it. */
export function writeAntigravityEnv(profile: Profile, input: GatewayEnvInput): string {
  const envPath = antigravityEnvPath(profile);
  mkdirSync(dirname(envPath), { recursive: true });
  writeFileSync(envPath, `${JSON.stringify(renderGatewayEnv(input), null, 2)}\n`);
  return envPath;
}

/** The grok wiring copilot-env's writer lands for `profile`: one managed table per model in
 *  `home`'s config.toml (byte-identical to the writer's, managedGrokTable), the `[models]` roles
 *  on the first, and the rendering with `token`. Returns the config path. */
export function writeGrokWiring(
  home: string,
  profile: Profile,
  route: GrokRoute,
  models: readonly string[],
  token: string,
): string {
  const tables = Object.fromEntries(
    pickerOfIds(models).map((model) => [model.id, managedGrokTable(model, route)]),
  );
  const doc: Record<string, unknown> = { [MODEL_TABLES_KEY]: tables };
  const first = models[0];
  if (first !== undefined) {
    doc[MODELS_KEY] = Object.fromEntries(MODELS_ROLES.map((role) => [role, first]));
  }
  mkdirSync(home, { recursive: true });
  const configPath = grokConfigPath(home);
  writeFileSync(configPath, stringifyToml(doc));
  const envPath = grokEnvPath(profile);
  mkdirSync(dirname(envPath), { recursive: true });
  writeFileSync(envPath, `${JSON.stringify(renderGrokEnv(token), null, 2)}\n`);
  return configPath;
}

/** OpenCode's provider packages by Copilot wire, as OpenCode 2.5.1 publishes them (the `@opencode/ai` package's exports): what a written config must name, pinned apart from the source's mapping. */
export const OPENCODE_PACKAGE_SPECIFIERS = {
  chat: "@opencode/ai/providers/openai-compatible",
  responses: "@opencode/ai/providers/openai-compatible/responses",
  messages: "@opencode/ai/providers/anthropic",
} as const;

/** The OpenCode wiring copilot-env's writer lands for `profile`: the managed entry with one model
 *  per id in `configDir`'s opencode.json (byte-identical to the writer's, managedOpencodeEntry),
 *  `model` on the first, and the key file with `token`. Returns the config path. */
export function writeOpencodeWiring(
  configDir: string,
  profile: Profile,
  route: OpencodeRoute,
  models: readonly string[],
  token: string,
): string {
  const keyPath = opencodeKeyPath(profile);
  const doc: Record<string, unknown> = {
    [PROVIDERS_KEY]: { [PROVIDER_ID]: managedOpencodeEntry(pickerOfIds(models), route, keyPath) },
  };
  const first = models[0];
  if (first !== undefined) doc[MODEL_KEY] = selectionText(first);
  mkdirSync(configDir, { recursive: true });
  const configPath = opencodeConfigPath(configDir);
  writeFileSync(configPath, `${JSON.stringify(doc, null, 2)}\n`);
  mkdirSync(dirname(keyPath), { recursive: true });
  writeFileSync(keyPath, `${token}\n`, { mode: 0o600 });
  return configPath;
}

/** An empty executable named as an installer names `command` inside `dir`; a test that stages one
 *  spawns nothing. Returns its path. */
function stageBinary(dir: string, command: string): string {
  const binary = join(dir, process.platform === "win32" ? `${command}.exe` : command);
  mkdirSync(dir, { recursive: true });
  writeFileSync(binary, "", { mode: 0o755 });
  return binary;
}

/** Where a grok install would be (`~/.grok/bin`, the installer's dir). */
export function stageGrokBinary(dir: string): string {
  return stageBinary(dir, "grok");
}

/** Where an OpenCode install would be (`~/.opencode/bin`, the installer's dir). */
export function stageOpencodeBinary(dir: string): string {
  return stageBinary(dir, "opencode");
}

export function writeRunState(
  patch: Parameters<CopilotEnvRunState["set"]>[0],
  profile?: ProfileName,
): void {
  const state = profile ? CopilotEnvRunState.forProfile(profile) : new CopilotEnvRunState();
  state.set(patch);
}
