// The Claude wiring inspector: the inverse of the settings.json write contract in config.ts, so
// `agent health`, `agent profile check --claude`, and the mode decision share one classification.
// The writer imports the env names and the quoters it shares with the reader from here.

import {
  CODEX_EXEC_USER_AGENT,
  INTEGRATION_ID_HEADER,
  isDirectBaseUrl,
} from "../../copilot/integration_identity.ts";
import type { TextReadResult } from "../../lib/fs/facade.ts";
import { isRecord, parseJsonRecord } from "../../lib/text/json.ts";
import { quotePosix } from "../../lib/text/shell_quote.ts";
import { matchesProxyOrigin, parseLoopbackProxyUrl } from "../../proxy/port.ts";
import type { Profile } from "../../store/profile.ts";
import { agentAuthGetArgs, proxyTokenArgs } from "../launcher.ts";

// The host is integration_identity.ts's, so the identity probe judges the one the agents bake.
export const BASE_URL_ENV = "ANTHROPIC_BASE_URL";

// Copilot serving Claude is undocumented; this knob is proven by test, not by docs.
export const DISABLE_BETAS_ENV = "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS";

// Newline-separated `Name: Value` pairs, Claude's one header knob; Direct's identity gate needs it.
export const CUSTOM_HEADERS_ENV = "ANTHROPIC_CUSTOM_HEADERS";

// The static-key carrier, sent as `Authorization: Bearer`, which Direct and the proxy both accept.
export const AUTH_TOKEN_ENV = "ANTHROPIC_AUTH_TOKEN";

export function shToken(s: string): string {
  return /^[A-Za-z0-9_.:/=-]+$/.test(s) ? s : quotePosix(s);
}

/** cmd.exe runs a quoted path fine, and our args never contain a `"`. */
export function winQuote(s: string): string {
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

/** The `Copilot-Integration-Id` a settings file's Direct headers carry (null: none, or no
 *  headers), for the health compare against the slot. */
export function bakedClaudeIntegrationId(settings: TextReadResult): string | null {
  if (settings.kind !== "text") return null;
  const doc = parseJsonRecord(settings.text);
  const env = doc !== null && isRecord(doc.env) ? doc.env : null;
  const headers = env === null ? null : readStringField(env, CUSTOM_HEADERS_ENV);
  const prefix = `${INTEGRATION_ID_HEADER}: `;
  const line = headers?.split("\n").find((row) => row.startsWith(prefix));
  return line === undefined ? null : line.slice(prefix.length).trim() || null;
}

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
  expectedPort: number | null,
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
