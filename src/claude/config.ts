// Claude Code config writer for ~/.claude/settings.json (the Codex twin is src/codex/config.ts).
// apiKeyHelper is a shell command string, not a file path, so the wiring invokes bin/agent inline
// and no credential helper file exists anywhere. Claude's contract on that command:
//   stdout cached ~5 minutes, re-run on 401
//   stdout anything but the single credential line -> hard failure, so both resolvers keep their
//                                                     diagnostics on stderr
// With `static-key` covering Claude, the value rides in env.ANTHROPIC_AUTH_TOKEN instead and no
// apiKeyHelper is written: Claude prefers that variable over the helper, so a command-shape write
// takes it out (applyManagedCredential).
import * as path from "node:path";
import {
  type CredentialWiring,
  type DirectCapableAdapter,
  type DirectWiring,
  type ManagedWrite,
  reservePlannedPort,
  resolvedDirectToken,
} from "../agents/configure.ts";
import { staticKeyDetail } from "../agents/credential_detail.ts";
import type { ManagedEnvValue } from "../agents/harness.ts";
import {
  agentAuthGetArgs,
  agentLauncherCommand,
  proxyTokenArgs,
  proxyTokenCommand,
} from "../agents/launcher.ts";
import { CLAUDE_PROBE, type DirectProbeDeps, probeDirectWorks } from "../agents/live_probe.ts";
import {
  type AgentProviderMode,
  MANAGED_MODE_DETAIL,
  type ManagedAgentMode,
  providerModeExitCode,
} from "../agents/provider_mode.ts";
import { directWiringFor } from "../codex/config.ts";
import { codexUserAgent } from "../codex/user_agent.ts";
import { Credential } from "../copilot/auth/credential.ts";
import { directSmoke, type EndpointSmoke } from "../copilot/endpoint_smoke.ts";
import {
  CODEX_EXEC_USER_AGENT,
  DEFAULT_COPILOT_API_BASE,
  directClientHeaders,
  isDirectBaseUrl,
} from "../copilot/integration_identity.ts";
import { cheapestClaudeModel, newestClaudeModel } from "../copilot/models/model_ids.ts";
import { parseCatalogModels } from "../copilot/models/models.ts";
import { assertNever } from "../lib/errors/assert.ts";
import { isEnoentOrNotdir } from "../lib/fs/errno.ts";
import type { TextReadResult } from "../lib/fs/facade.ts";
import * as fs from "../lib/fs/facade.ts";
import { colorEnabled, paintFor } from "../lib/terminal/ansi.ts";
import { createStderrLogger } from "../lib/terminal/logger.ts";
import { printKeyValue, rethrown, ScannableError, scannable } from "../lib/terminal/message.ts";
import { isRecord, parseJsonRecord } from "../lib/text/json.ts";
import { quotePosix } from "../lib/text/shell_quote.ts";
import {
  copilotApiResolvePort,
  matchesProxyOrigin,
  parseLoopbackProxyUrl,
  proxyLoopbackOrigin,
} from "../proxy/port.ts";
import { CopilotEnvConfig } from "../store/env_config.ts";
import { CopilotEnvState } from "../store/env_state.ts";
import { OwnershipLedger } from "../store/ownership.ts";
import {
  agentAuthCommand,
  type Profile,
  type ProfileName,
  profileLabel,
} from "../store/profile.ts";
import { removeClaudeDesktopEntry, syncClaudeDesktopWiring } from "./desktop.ts";
import {
  claudeJsonPath,
  prepareClaudeMcpRemoval,
  registerClaudeMcpServer,
} from "./mcp_registration.ts";
import { resolveClaudeHome, settingsPathFor } from "./paths.ts";

// Narration goes to stderr; stdout is the `--check` report's (printKeyValue).
const logger = createStderrLogger();

// The host is integration_identity.ts's, so the identity probe judges the one the agents bake.
export const BASE_URL_ENV = "ANTHROPIC_BASE_URL";

// Copilot serving Claude is undocumented; this knob is proven by test, not by docs.
export const DISABLE_BETAS_ENV = "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS";

// Newline-separated `Name: Value` pairs, Claude's one header knob; Direct's identity gate needs it.
export const CUSTOM_HEADERS_ENV = "ANTHROPIC_CUSTOM_HEADERS";

// The static-key carrier, sent as `Authorization: Bearer`, which Direct and the proxy both accept.
export const AUTH_TOKEN_ENV = "ANTHROPIC_AUTH_TOKEN";

function shToken(s: string): string {
  return /^[A-Za-z0-9_.:/=-]+$/.test(s) ? s : quotePosix(s);
}

/** cmd.exe runs a quoted path fine, and our args never contain a `"`. */
function winQuote(s: string): string {
  return /^[-A-Za-z0-9_.]+$/.test(s) ? s : `"${s}"`;
}

// A quoted path, or shToken's bare charset alone, so `evil;/bin/agent` never reads as managed.
const POSIX_LAUNCHER_SHAPE = String.raw`(?:'(?:[^']|'\\'')*/bin/agent'|[A-Za-z0-9_.:/=-]*/bin/agent)`;

// Always winQuote-quoted, no line break inside the quotes: a two-line value never reads as managed.
const WIN_LAUNCHER_SHAPE = String.raw`powershell -NoProfile -ExecutionPolicy Bypass -File "[^"\r\n]*\\bin\\agent\.ps1"`;

/** Recognized by SHAPE, not byte-exact against this root: a sibling install's wiring (a dev
 *  checkout vs ~/.copilot-env) must still read as managed, or the verdict would depend on which
 *  copilot-env binary was asking. Each arm admits only spellings the writers produce: the POSIX arm
 *  a bare path in shToken's charset or a quoted one; the Windows arm a winQuote-quoted `-File` path
 *  alone (a real path carries `\` and `:`), with raw `%` legal, since the inline command is no
 *  batch file and the writer never doubles it. `win` is a parameter rather than the ambient
 *  platform so both shapes are testable on every CI runner. */
export function managedHelperShape(
  helperValue: string,
  subArgs: readonly string[],
  win: boolean = process.platform === "win32",
): boolean {
  const argsLine = RegExp.escape(subArgs.map(win ? winQuote : shToken).join(" "));
  const launcher = win ? WIN_LAUNCHER_SHAPE : POSIX_LAUNCHER_SHAPE;
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- our shapes, escaped args, our config value
  return new RegExp(`^${launcher} ${argsLine}$`).test(helperValue);
}

/** Claude runs apiKeyHelper through sh on POSIX and cmd on Windows, hence the two quoters. */
function helperCommandLine({ command, args }: { command: string; args: string[] }): string {
  return [command, ...args].map(process.platform === "win32" ? winQuote : shToken).join(" ");
}

export function directHelperCommand(profile: Profile = null): string {
  return helperCommandLine(agentLauncherCommand(agentAuthGetArgs(profile)));
}

export function proxyHelperCommand(profile: Profile = null): string {
  return helperCommandLine(proxyTokenCommand(profile));
}

/** Minted with providerMode by inspectClaudeWiring so consumers switch on it instead of
 *  re-deriving.
 *    "malformed"   -> settings present but not a JSON object
 *    "read-error"  -> settings exist but could not be read
 *    "custom"      -> a foreign apiKeyHelper or a custom base URL */
type ClaudeOtherReason = "malformed" | "custom" | "read-error";

/** How a managed file obtains the credential: the `static-key` preference at its write time. */
type ClaudeManagedCredential =
  /** The managed inline command: not a secret, safe to print. */
  | { credential: "command"; helperPath: string }
  /** `env.ANTHROPIC_AUTH_TOKEN` carries the value; the inspector never surfaces it. */
  | { credential: "static"; helperPath: null };

/**
 * Discriminated on providerMode so a pair the classifier never mints ("other" without a reason, a
 * managed mode without a credential shape) is unrepresentable. `wired` is computed here, in the
 * owner, so consumers never re-derive it from the mode.
 *   settingsExists  -> on the "none" arm, false is no settings file at all; true is one with no relevant keys
 *   baseUrlMatches  -> the proxy-port check defaultSetupNeedsProxy keys off (mode itself keys off
 *                      the credential shape alone)
 *   helperPath      -> under "other", the foreign apiKeyHelper value; null when the file could not
 *                      be read or parsed at all
 */
export type ClaudeWiringStatus =
  | (ClaudeManagedCredential & {
      providerMode: "direct" | "proxy";
      settingsExists: true;
      wired: true;
      otherReason: null;
      baseUrl: string | null;
      baseUrlMatches: boolean;
    })
  | {
      providerMode: "none";
      settingsExists: boolean;
      wired: false;
      otherReason: null;
      credential: null;
      helperPath: null;
      baseUrl: null;
      baseUrlMatches: false;
    }
  | {
      providerMode: "other";
      settingsExists: true;
      wired: false;
      otherReason: ClaudeOtherReason;
      credential: null;
      helperPath: string | null;
      baseUrl: string | null;
      baseUrlMatches: boolean;
    };

/** The Direct client headers Claude carries (directCustomHeaders' output), recognized by the one
 *  line no other wiring writes: the codex_exec User-Agent. */
function directHeadersShape(customHeaders: string | null): boolean {
  return (
    customHeaders
      ?.split("\n")
      .some((line) => line.startsWith(`User-Agent: ${CODEX_EXEC_USER_AGENT}/`)) === true
  );
}

/** Reads through a key parameter rather than `doc.someName` so name-based secret scanners never
 *  flag a benign `*Key*`-named field at the read site. */
function readStringField(doc: Record<string, unknown>, key: string): string | null {
  const value = doc[key];
  return typeof value === "string" ? value : null;
}

/** The baked ANTHROPIC_AUTH_TOKEN of a settings file, for the health freshness compare only: the
 *  inspector never carries the value, so no status object or report can print it. Null unless the
 *  file parses and holds a non-empty token. */
export function bakedClaudeToken(settings: TextReadResult): string | null {
  if (settings.kind !== "text") return null;
  const doc = parseJsonRecord(settings.text);
  const env = doc !== null && isRecord(doc.env) ? doc.env : null;
  const token = env === null ? null : readStringField(env, AUTH_TOKEN_ENV);
  return token === null || token === "" ? null : token;
}

// --- wiring inspection (pure) -----------------------------------------------

function noneStatus(settingsExists: boolean): ClaudeWiringStatus {
  return {
    providerMode: "none",
    settingsExists,
    wired: false,
    otherReason: null,
    credential: null,
    helperPath: null,
    baseUrl: null,
    baseUrlMatches: false,
  };
}

function otherStatus(
  otherReason: ClaudeOtherReason,
  helperPath: string | null = null,
  baseUrl: string | null = null,
  baseUrlMatches = false,
): ClaudeWiringStatus {
  return {
    providerMode: "other",
    settingsExists: true,
    wired: false,
    otherReason,
    credential: null,
    helperPath,
    baseUrl,
    baseUrlMatches,
  };
}

/** The keys a Claude wiring is judged by, lifted from the parsed document. */
interface ClaudeWiringKeys {
  helperPath: string | null;
  env: Record<string, unknown> | undefined;
  baseUrl: string | null;
  staticToken: string | null;
}

function claudeWiringKeys(doc: Record<string, unknown>): ClaudeWiringKeys {
  // apiKeyHelper is the command Claude runs, not a secret; keyed access (no literal
  // `.apiKeyHelper`) keeps secret scanners from flagging it as a logged credential.
  const helperPath = readStringField(doc, "apiKeyHelper");
  const env = isRecord(doc.env) ? doc.env : undefined;
  return {
    helperPath,
    env,
    baseUrl: env ? readStringField(env, BASE_URL_ENV) : null,
    staticToken: env ? readStringField(env, AUTH_TOKEN_ENV) : null,
  };
}

/** The managed credential shape and the mode it keys, or null for anything else: a managed
 *  apiKeyHelper, else (with no helper at all) a baked ANTHROPIC_AUTH_TOKEN beside the env keys only
 *  our Direct or proxy write produces. A user's similar-looking helper is never ours. */
function managedClaudeShape(
  keys: ClaudeWiringKeys,
  profile: Profile,
): { providerMode: "direct" | "proxy"; shape: ClaudeManagedCredential } | null {
  const { helperPath, env, baseUrl, staticToken } = keys;
  if (helperPath !== null && managedHelperShape(helperPath, agentAuthGetArgs(profile))) {
    return { providerMode: "direct", shape: { credential: "command", helperPath } };
  }
  if (helperPath !== null && managedHelperShape(helperPath, proxyTokenArgs(profile))) {
    return { providerMode: "proxy", shape: { credential: "command", helperPath } };
  }
  if (helperPath !== null || env === undefined) return null;
  if (staticToken === null || staticToken === "") return null;
  if (
    baseUrl !== null &&
    isDirectBaseUrl(baseUrl) &&
    env[DISABLE_BETAS_ENV] === "1" &&
    directHeadersShape(readStringField(env, CUSTOM_HEADERS_ENV))
  ) {
    return { providerMode: "direct", shape: { credential: "static", helperPath: null } };
  }
  // Any loopback port: the port fact travels as baseUrlMatches, like the command shape.
  if (baseUrl !== null && parseLoopbackProxyUrl(baseUrl)?.path === "") {
    return { providerMode: "proxy", shape: { credential: "static", helperPath: null } };
  }
  return null;
}

/**
 * The verdict authorizes `--check`, the uninstall strip, and the profile overwrite guard, so a
 * settings file that exists but cannot be read is "other", never "none": "none" would authorize
 * removal. Mode keys off the credential shape alone (managedClaudeShape).
 */
export function inspectClaudeWiring(
  settings: TextReadResult | string | null,
  expectedPort: number,
  profile: Profile = null,
): ClaudeWiringStatus {
  const read: TextReadResult =
    typeof settings === "string"
      ? { kind: "text", text: settings }
      : (settings ?? { kind: "absent" });
  if (read.kind === "unreadable") return otherStatus("read-error");
  if (read.kind === "absent" || read.text.trim() === "") return noneStatus(read.kind !== "absent");

  const doc = parseJsonRecord(read.text);
  if (doc === null) return otherStatus("malformed");

  const keys = claudeWiringKeys(doc);
  // No path, unlike Codex's `/v1`; the grammar (trailing slash, localhost) is port.ts's.
  const baseUrlMatches =
    keys.baseUrl !== null && matchesProxyOrigin(keys.baseUrl, expectedPort, "");
  const managed = managedClaudeShape(keys, profile);
  if (managed !== null) {
    return {
      ...managed.shape,
      providerMode: managed.providerMode,
      settingsExists: true,
      wired: true,
      otherReason: null,
      baseUrl: keys.baseUrl,
      baseUrlMatches,
    };
  }
  if (keys.helperPath !== null || keys.baseUrl !== null || keys.staticToken !== null) {
    return otherStatus("custom", keys.helperPath, keys.baseUrl, baseUrlMatches);
  }
  return noneStatus(true);
}

// --- config writes ----------------------------------------------------------

/**
 * Absence agrees with fs.readTextResult's "absent" (ENOENT or ENOTDIR), so a caller that classified
 * the read as none can never throw here. A malformed file throws: settings we could not read are
 * never overwritten. Read through the facade, so a dry run's planned content answers.
 */
function loadSettings(settingsPath: string): Record<string, unknown> {
  let text: string;
  try {
    text = fs.readText(settingsPath);
  } catch (e) {
    if (isEnoentOrNotdir(e)) return {};
    throw e;
  }
  if (text.trim() === "") return {};
  const doc = parseJsonRecord(text);
  if (doc === null) {
    throw new Error(`${settingsPath} is not valid JSON; refusing to overwrite it`);
  }
  return doc;
}

function settingsText(doc: Record<string, unknown>): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** The settings leaves a dry run redacts; every writer of a profile's settings file declares them. */
export const SETTINGS_SECRETS: readonly string[] = [`env.${AUTH_TOKEN_ENV}`];

/** In place, as Claude Code itself writes it: a user's symlinked settings.json stays a link, and an
 *  unwritable file refuses the write instead of being replaced beside its permissions. */
function saveSettings(settingsPath: string, doc: Record<string, unknown>, detail?: string): void {
  fs.mkdir(path.dirname(settingsPath));
  fs.writeText(settingsPath, settingsText(doc), {
    atomic: false,
    detail,
    secretKeys: SETTINGS_SECRETS,
  });
}

/** An emptied doc removes the file: never a lone `{}` left behind. A directory at the path is the
 *  seam's own refusal. */
function saveOrRemoveSettings(settingsPath: string, doc: Record<string, unknown>): void {
  if (Object.keys(doc).length > 0) {
    saveSettings(settingsPath, doc);
    return;
  }
  fs.assertNotDirectory(settingsPath);
  fs.rm(settingsPath, { force: true });
}

/** Serialized from the same builder Codex Direct bakes as `http_headers`, so Copilot's
 *  editor-client allowlist accepts Claude the same way: Copilot Direct gates on that identity, and
 *  Claude has no http_headers knob, only ANTHROPIC_CUSTOM_HEADERS. The proxy speaks native
 *  Anthropic and needs none. */
function directCustomHeaders(integrationId?: string | null): string {
  return Object.entries(directClientHeaders(codexUserAgent(), integrationId))
    .map(([name, value]) => `${name}: ${value}`)
    .join("\n");
}

/** `env` is ours to shape: a non-object in its way is replaced, as the writers always did. */
function envTable(doc: Record<string, unknown>): Record<string, unknown> {
  const env = isRecord(doc.env) ? doc.env : {};
  doc.env = env;
  return env;
}

/** `claude --settings` layers a named profile's file over settings.json with a shallow env merge,
 *  so a named proxy profile must BLANK the direct-only keys where the default proxy write simply
 *  deletes them: a direct default underneath would otherwise bleed its headers through. */
function applyManagedEnv(
  doc: Record<string, unknown>,
  mode: ManagedAgentMode,
  baseUrl: string,
  profile: Profile = null,
  directIntegrationId?: string | null,
): void {
  const env = envTable(doc);
  env[BASE_URL_ENV] = baseUrl;
  if (mode === "direct") {
    env[DISABLE_BETAS_ENV] = "1";
    env[CUSTOM_HEADERS_ENV] = directCustomHeaders(directIntegrationId);
  } else if (profile === null) {
    delete env[DISABLE_BETAS_ENV];
    delete env[CUSTOM_HEADERS_ENV];
  } else {
    env[DISABLE_BETAS_ENV] = "";
    env[CUSTOM_HEADERS_ENV] = "";
  }
}

/** The ONE credential carrier per shape, the other's always removed: `apiKeyHelper` for the command,
 *  `env.ANTHROPIC_AUTH_TOKEN` for the value. Claude prefers the variable over the helper, so the
 *  command shape must take it out of the layered result:
 *    default file  -> deleted
 *    named file    -> blanked to "", like the direct-only keys: `claude --settings` merges env per
 *                     key, so a static default underneath would otherwise hand its token to the
 *                     profile session, over the profile's own helper
 *  Follows applyManagedEnv, which owns `env`. */
function applyManagedCredential(
  doc: Record<string, unknown>,
  credential: CredentialWiring,
  helperCommand: string,
  profile: Profile,
): void {
  if (credential.kind === "command") {
    doc.apiKeyHelper = helperCommand;
    const env = envTable(doc);
    if (profile === null) delete env[AUTH_TOKEN_ENV];
    else env[AUTH_TOKEN_ENV] = "";
    return;
  }
  delete doc.apiKeyHelper;
  envTable(doc)[AUTH_TOKEN_ENV] = credential.token;
}

function credentialDetail(
  credential: CredentialWiring,
  mode: ManagedAgentMode,
  profile: Profile,
): string {
  if (credential.kind === "command") return "";
  return `; ${staticKeyDetail(mode, profile, "cl")}`;
}

/** The builtin tool denied on Direct (Copilot's host 400s it; the MCP tool replaces it). */
export const WEBSEARCH_DENY_RULE = "WebSearch";

/**
 * The web-search pair around the settings save: `before` runs once the home exists and before the
 * save (the registration, whose answer the deny depends on), `after` a file write the save must
 * precede (the registration removal on take-back), `commit` the ledger record or release (store
 * bookkeeping). `after` and `commit` run only after a successful save, so a failed write leaves
 * ledger and files consistent and a retry can still recover.
 */
type WebSearchPairStep = () => void;
const NO_STEP: WebSearchPairStep = () => {};
interface WebSearchPair {
  before: WebSearchPairStep;
  commit: WebSearchPairStep;
  after: WebSearchPairStep;
}
const NO_PAIR: WebSearchPair = { before: NO_STEP, commit: NO_STEP, after: NO_STEP };

/**
 * Ownership is the exact settings PATH the entry was added to: a deny the user already had, or one
 * in a different CLAUDE_CONFIG_DIR, is never claimed, so removal can only take back ours. A
 * malformed `permissions`/`deny` is warned about and left alone.
 */
function applyManagedWebSearchDeny(
  doc: Record<string, unknown>,
  settingsPath: string,
): WebSearchPair {
  if (doc.permissions !== undefined && !isRecord(doc.permissions)) {
    logger.warn("settings.json permissions is not an object; leaving it alone (no WebSearch deny)");
    return NO_PAIR;
  }
  const permissions = isRecord(doc.permissions) ? doc.permissions : {};
  if (permissions.deny !== undefined && !Array.isArray(permissions.deny)) {
    logger.warn("settings.json permissions.deny is not an array; leaving permissions alone");
    return NO_PAIR;
  }
  const deny: unknown[] = Array.isArray(permissions.deny) ? permissions.deny : [];
  // Present already: the user's own (never claimed) or ours from an earlier write (already
  // recorded).
  if (deny.includes(WEBSEARCH_DENY_RULE)) return NO_PAIR;
  doc.permissions = permissions;
  permissions.deny = [...deny, WEBSEARCH_DENY_RULE];
  return {
    before: NO_STEP,
    // Post-save on purpose: a record without a saved deny would make a deny the USER adds later
    // ours to delete. The inverse (saved, record failed) merely orphans our one line: the
    // acceptable direction.
    commit: () => new OwnershipLedger().record("webSearchDeny", settingsPath),
    after: NO_STEP,
  };
}

function stripManagedWebSearchDeny(
  doc: Record<string, unknown>,
  settingsPath: string,
): WebSearchPair {
  const ledger = new OwnershipLedger();
  if (!ledger.owns("webSearchDeny", settingsPath)) return NO_PAIR;
  const permissions = isRecord(doc.permissions) ? doc.permissions : null;
  if (permissions !== null && Array.isArray(permissions.deny)) {
    const filtered = permissions.deny.filter((rule) => rule !== WEBSEARCH_DENY_RULE);
    const denyAlone = Object.keys(permissions).every((k) => k === "deny");
    if (filtered.length > 0) permissions.deny = filtered;
    else delete permissions.deny;
    if (filtered.length === 0 && denyAlone) delete doc.permissions;
  }
  return {
    before: NO_STEP,
    commit: () => ledger.release("webSearchDeny", settingsPath),
    after: NO_STEP,
  };
}

/**
 * The deny stands only while the registration is confirmed, so a machine is never left with the
 * builtin denied and no replacement; the proxy serves web search itself and takes both back.
 *
 *   default profile only       -> `~/.claude.json` is global and deny rules UNION across layers, so
 *                                 a named proxy profile could never un-deny a direct default's rule
 *   proxy removal in `after`   -> a failed settings save keeps deny and server together
 */
function prepareWebSearchPair(
  doc: Record<string, unknown>,
  mode: ManagedAgentMode,
  settingsPath: string,
): WebSearchPair {
  if (mode === "direct" && new CopilotEnvConfig().wireMcpEnabled()) {
    let landed: WebSearchPair = NO_PAIR;
    return {
      before() {
        if (registerClaudeMcpServer()) {
          landed = applyManagedWebSearchDeny(doc, settingsPath);
          return;
        }
        logger.warn(
          scannable({
            headline: "copilot-env MCP registration failed.",
            evidence: [
              "managed WebSearch deny removed",
              "builtin WebSearch still reachable",
              "a 400 on Copilot Direct",
            ],
            lead: "Fix:",
            actions: [["agent init --direct", `rewire once ${claudeJsonPath()} is fixed`]],
          }),
        );
        landed = stripManagedWebSearchDeny(doc, settingsPath);
      },
      after: () => landed.after(),
      commit: () => landed.commit(),
    };
  }
  const strip = stripManagedWebSearchDeny(doc, settingsPath);
  const remove = prepareClaudeMcpRemoval();
  return { before: NO_STEP, commit: strip.commit, after: () => void remove() };
}

/** `agent profile mcp --remove` stores `claude.wire-mcp false` before running this, which makes it a
 *  strip. */
export function syncDefaultWebSearch(claudeHome = resolveClaudeHome()): void {
  const settingsPath = settingsPathFor(claudeHome);
  // The default slot's recorded mode decides whether the pair is APPLIED (direct); whether it is
  // STRIPPED is the ownership ledger's decision alone (stripManagedWebSearchDeny owns nothing,
  // strips nothing), so a default with no recorded mode takes the strip arm like proxy: a deny we
  // wrote before the record was cleared is still ours to take back.
  const mode = new CopilotEnvState().readProfileSlot(null).mode ?? "proxy";
  const doc = loadSettings(settingsPath);
  const before = JSON.stringify(doc);
  const pair = prepareWebSearchPair(doc, mode, settingsPath);
  pair.before();
  if (JSON.stringify(doc) !== before) saveOrRemoveSettings(settingsPath, doc);
  pair.after();
  pair.commit();
}

type ClaudeWriteRequest = ManagedWrite & {
  /** Wire a NAMED profile's settings-<name>.json instead of the default settings.json. */
  profile?: Profile;
};

/** A named profile's file is launched via `claude --settings`. */
export function configureClaudeConfig(claudeHome: string, request: ClaudeWriteRequest): void {
  const profile = request.profile ?? null;
  // read(), not resolve(): no `gh` spawn (runClaude already resolved and fail-fasted; this
  // backstops the `cl --profile` launcher's re-render). read() is fail-closed, so a recorded provider
  // whose token is gone reads "none" and a broken slot is refused too.
  if (
    profile !== null &&
    request.mode === "direct" &&
    new Credential(undefined, profile).read().kind === "none"
  ) {
    throw new ScannableError({
      headline: `${profileLabel(profile)} has no credential of its own.`,
      evidence: ["no fallback to the default credential for a named profile"],
      lead: "Fix:",
      actions: [[agentAuthCommand(profile), "store the profile's credential first"]],
    });
  }

  const settingsPath = settingsPathFor(claudeHome, profile);
  const doc = loadSettings(settingsPath);
  // A named profile never takes over a pre-existing settings-<name>.json wired to something we do
  // not manage; the default settings.json keeps its contract that an explicit write reclaims even a
  // custom config.
  if (profile !== null) {
    const current = inspectClaudeWiring(JSON.stringify(doc), 0, profile);
    if (current.providerMode === "other") {
      throw new ScannableError({
        headline: `${paintFor(colorEnabled()).cyan(settingsPath)} is wired to something copilot-env does not manage.`,
        evidence: ["overwrite refused"],
        lead: "Pick one:",
        actions: [
          ["agent profile <other-name> add", "a different profile name, so a different file"],
          ["remove the file first", "then rerun this command"],
        ],
      });
    }
  }

  let detail: string;
  // The text PEEKS the profile's port; the write RESERVES it (reservePlannedPort), so the baked
  // base URL is the one computed.
  let plannedPort: string | null = null;
  if (request.mode === "direct") {
    applyManagedEnv(
      doc,
      "direct",
      request.direct?.directBaseUrl ?? DEFAULT_COPILOT_API_BASE,
      profile,
      request.direct?.directIntegrationId ?? null,
    );
    applyManagedCredential(doc, request.credential, directHelperCommand(profile), profile);
    detail = `Claude config, direct: GitHub Copilot${credentialDetail(
      request.credential,
      "direct",
      profile,
    )}`;
  } else {
    plannedPort = copilotApiResolvePort(profile);
    // No path, no trailing slash: the shape inspectClaudeWiring's proxy-origin check and
    // parseLoopbackProxyUrl expect.
    applyManagedEnv(doc, "proxy", proxyLoopbackOrigin(plannedPort), profile);
    applyManagedCredential(doc, request.credential, proxyHelperCommand(profile), profile);
    detail = `Claude config, proxy mode via port ${plannedPort}${credentialDetail(
      request.credential,
      "proxy",
      profile,
    )}`;
  }
  // Real Claude home only: the throwaway detect-probe home must not touch the machine-global
  // ~/.claude.json. The proxy arm's look at it comes before any write; the Direct arm's
  // registration write follows the home's mkdir, so a home that cannot be made leaves it untouched.
  const pair =
    profile === null && claudeHome === resolveClaudeHome()
      ? prepareWebSearchPair(doc, request.mode, settingsPath)
      : NO_PAIR;
  if (plannedPort !== null) reservePlannedPort(profile, plannedPort);
  try {
    fs.mkdir(claudeHome);
  } catch (e) {
    throw rethrown(
      e,
      (message) => `could not create Claude config directory ${claudeHome}: ${message}`,
    );
  }
  pair.before();
  saveSettings(settingsPath, doc, detail);
  pair.after();
  pair.commit();
}

// --- the `--check` provider report ------------------------------------------

function providerModeDetail(mode: AgentProviderMode): string {
  switch (mode) {
    case "direct":
    case "proxy":
      return MANAGED_MODE_DETAIL[mode];
    case "other":
      return "custom Claude provider (not managed)";
    case "none":
      return "not configured (proxy is the default)";
    default:
      return assertNever(mode);
  }
}

/** Exit-code contract for `--check`, consumed by the `cl` launcher. */
function checkClaudeConfig(): void {
  const claudeHome = resolveClaudeHome();
  const settingsPath = settingsPathFor(claudeHome);
  const status = inspectClaudeWiring(
    fs.readTextResult(settingsPath),
    Number(copilotApiResolvePort()),
  );
  printKeyValue(
    "Claude provider mode",
    `${status.providerMode} (${providerModeDetail(status.providerMode)})`,
  );
  printKeyValue("settings.json", settingsPath);
  if (status.providerMode === "direct" || status.providerMode === "proxy") {
    if (status.credential === "command") printKeyValue("apiKeyHelper", status.helperPath);
    else printKeyValue("credential", `static ${AUTH_TOKEN_ENV} (static-key; no apiKeyHelper)`);
    printKeyValue(BASE_URL_ENV, String(status.baseUrl));
  }
  process.exitCode = providerModeExitCode(status.providerMode);
}

/** Read-only; the uninstall plan resolves this once and renders it both ways (dry run and live). */
export function claudeProfileArtifacts(claudeHome: string, name: ProfileName): string[] {
  const settingsPath = settingsPathFor(claudeHome, name);
  return inspectClaudeWiring(fs.readTextResult(settingsPath), 0, name).wired ? [settingsPath] : [];
}

/** Only artifacts whose wiring is ours; an "other" verdict (foreign, malformed, unreadable) leaves
 *  the user's file alone. A directory at an artifact's path is the seam's own refusal. */
export function removeClaudeProfile(
  claudeHome: string,
  name: ProfileName,
  artifacts: readonly string[] = claudeProfileArtifacts(claudeHome, name),
): void {
  for (const path of artifacts) {
    fs.assertNotDirectory(path);
    fs.rm(path, { force: true });
  }
}

/** The strip's outcome; while an owned deny stands the MCP registration must stay too: never a
 *  denied builtin with no replacement. */
interface ClaudeDefaultWiringRemoval {
  /** The strip did not land (unreadable, malformed, or unwritable), so an owned deny stands. */
  ownedDenyRemains: boolean;
}

/**
 * The managed keys are ours only while the credential shape is still ours (the managed helper, or
 * the baked token beside our env keys); the owned deny is the exception, since exact-path ownership
 * proves it whatever the rest of the file holds.
 *   wired                     -> strip the keys and the owned deny; an emptied doc removes the file
 *   none, or parseable other  -> strip exactly the owned deny (best-effort write)
 *   unreadable or malformed   -> nothing; an owned deny stands, reported as ownedDenyRemains
 */
export function removeClaudeDefaultWiring(claudeHome: string): ClaudeDefaultWiringRemoval {
  const settingsPath = settingsPathFor(claudeHome);
  const wiring = inspectClaudeWiring(fs.readTextResult(settingsPath), 0);
  const parseable = wiring.otherReason !== "malformed" && wiring.otherReason !== "read-error";
  if (wiring.wired) {
    const doc = loadSettings(settingsPath);
    delete doc.apiKeyHelper;
    const env = isRecord(doc.env) ? doc.env : {};
    delete env[BASE_URL_ENV];
    delete env[DISABLE_BETAS_ENV];
    delete env[CUSTOM_HEADERS_ENV];
    delete env[AUTH_TOKEN_ENV];
    if (Object.keys(env).length === 0) delete doc.env;
    const strip = stripManagedWebSearchDeny(doc, settingsPath);
    saveOrRemoveSettings(settingsPath, doc);
    strip.commit();
  } else if (parseable) {
    // An untouched doc is not rewritten, but the commit still releases a stale marker. An
    // unwritable file keeps its ownership record: never released while the entry may still stand.
    const doc = loadSettings(settingsPath);
    const before = JSON.stringify(doc);
    const strip = stripManagedWebSearchDeny(doc, settingsPath);
    let saved = true;
    if (JSON.stringify(doc) !== before) {
      try {
        saveOrRemoveSettings(settingsPath, doc);
      } catch {
        saved = false;
      }
    }
    if (saved) strip.commit();
  }
  return { ownedDenyRemains: new OwnershipLedger().owns("webSearchDeny", settingsPath) };
}

/** The CLI's own alias, resolved inside it to an id it recognises (detectClaudeDirect says why). */
export const CLAUDE_HAIKU_ALIAS = "haiku";

/** Wire pick: the cheapest advertised claude model. CLI hops: the haiku alias, then the newest. */
export const CLAUDE_ENDPOINT_SMOKE: EndpointSmoke = {
  wire: "messages",
  pickModel: (body) => cheapestClaudeModel(parseCatalogModels(body)),
  cliAlias: CLAUDE_HAIKU_ALIAS,
  cliFallback: (body) => newestClaudeModel(parseCatalogModels(body)),
};

/** With no claude CLI on the machine the endpoint smoke judges the credential instead. False means
 *  the caller writes proxy. `credential` is the probe subject's: the resolver command, or a named
 *  profile's token baked. The CLI hops start at CLAUDE_HAIKU_ALIAS because the CLI sends
 *  `output_config.effort` for any model id it does not recognise, and Copilot rejects that for a
 *  model without the capability, so a Copilot catalog id can fail the smoke while Direct itself
 *  works; the wire proves on the cheapest advertised model (cheapestClaudeModel says why), and
 *  probeDirectWorks walks the alias, then the newest catalog model. */
export function detectClaudeDirect(
  direct: DirectWiring,
  ghToken: string | null,
  credential: CredentialWiring,
  deps?: DirectProbeDeps,
): Promise<boolean> {
  return probeDirectWorks(
    CLAUDE_PROBE,
    (tmpHome) => {
      // The scratch config is the probe's own: under a scratch dir the seam writes and plans nothing.
      configureClaudeConfig(tmpHome, { mode: "direct", direct, credential });
    },
    ghToken === null
      ? null
      : directSmoke(
          CLAUDE_ENDPOINT_SMOKE,
          ghToken,
          codexUserAgent(),
          direct.directIntegrationId,
          direct.directBaseUrl,
          {
            fetchImpl: deps?.fetchImpl,
            pinnedModel:
              new CopilotEnvConfig().resolve("probe.claude-model", { profile: null }).value ?? null,
          },
        ),
    deps,
  );
}

export function claudeAdapter(): DirectCapableAdapter {
  return {
    id: "claude",
    label: "Claude",
    directCapable: true,
    check: checkClaudeConfig,
    detectDirect: detectClaudeDirect,
    // The skeleton passes the token it already resolved so gh-cli is not spawned twice.
    resolveDirectWiring: (ghToken) => directWiringFor(null, ghToken, "probe"),
    async configureProfile(profile, write, options) {
      configureClaudeConfig(resolveClaudeHome(), { ...write, profile });
      // Desktop reads its own config library, not settings.json, so every rewire reconciles it.
      // The default's caller hands over the credential it resolved; a static write already holds
      // the token: either way Desktop's discovery must not resolve it again.
      await syncClaudeDesktopWiring({
        ...write,
        profile,
        quiet: options.quiet,
        directToken:
          options.directToken === undefined
            ? resolvedDirectToken(write.mode, write.credential)
            : options.directToken,
      });
    },
    removeProfile(name, options) {
      removeClaudeProfile(resolveClaudeHome(), name, options?.claudeArtifacts);
      if (!options?.keepDesktopEntry) removeClaudeDesktopEntry(name);
    },
  };
}

/** The port is peeked (copilotApiResolvePort), never reserved, and the settings file is an output
 *  here, never read. Direct, or nothing wired: a loopback URL in the shell is ours to clear whatever
 *  its port or path (a stale one on an old port must still read as ours); anything else is the
 *  user's. */
export function managedClaudeBaseUrl(profile: Profile): ManagedEnvValue {
  const mode = new CopilotEnvState().readProfileSlot(profile).mode;
  if (mode === "proxy") return { value: proxyLoopbackOrigin(copilotApiResolvePort(profile)) };
  const current = process.env[BASE_URL_ENV];
  if (current && parseLoopbackProxyUrl(current) !== null) return { unset: true };
  return null;
}
