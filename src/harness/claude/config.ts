// Claude Code config writer for ~/.claude/settings.json (the Codex twin is ../codex/config.ts).
// apiKeyHelper is a shell command string, not a file path, so the wiring invokes bin/agent inline
// and no credential helper file exists anywhere. Claude's contract on that command:
//   stdout cached ~5 minutes, re-run on 401
//   stdout anything but the single credential line -> hard failure, so both resolvers keep their
//                                                     diagnostics on stderr
// With `static-key` covering Claude, the value rides in env.ANTHROPIC_AUTH_TOKEN instead and no
// apiKeyHelper is written: Claude prefers that variable over the helper, so a command-shape write
// takes it out (applyManagedCredential).
import * as path from "node:path";
import { Credential } from "../../copilot/auth/credential.ts";
import {
  DEFAULT_COPILOT_API_BASE,
  directClientHeaders,
} from "../../copilot/integration_identity.ts";
import * as fs from "../../lib/fs/facade.ts";
import { colorEnabled, paintFor } from "../../lib/terminal/ansi.ts";
import { rethrown, ScannableError } from "../../lib/terminal/message.ts";
import { isRecord } from "../../lib/text/json.ts";
import { copilotApiResolvePort, proxyLoopbackOrigin } from "../../proxy/port.ts";
import { CopilotEnvState, type ProfileMode } from "../../store/env_state.ts";
import { ensureDict, loadJsonForUpdate } from "../../store/json_store.ts";
import { OwnershipLedger } from "../../store/ownership.ts";
import {
  agentAuthCommand,
  type Profile,
  type ProfileName,
  profileLabel,
} from "../../store/profile.ts";
import type { ManagedWrite, PreferencePolicy } from "../adapter.ts";
import { staticKeyDetail } from "../credential_detail.ts";
import { agentAuthGetArgs, agentLauncherCommand, proxyTokenCommand } from "../launcher.ts";
import { type CredentialWiring, reservePlannedPort } from "../wiring/credential.ts";
import { type DirectWiring, harnessDirectWiring, renderDirectWiring } from "../wiring/direct.ts";
import { codexUserAgent } from "../wiring/direct_user_agent.ts";
import type { McpRemovalOutcome } from "../wiring/mcp_entry.ts";
import {
  AUTH_TOKEN_ENV,
  BASE_URL_ENV,
  CUSTOM_HEADERS_ENV,
  inspectClaudeWiring,
  shToken,
  winQuote,
} from "./inspect.ts";
import { resolveClaudeHome, settingsPathFor } from "./paths.ts";
import {
  hasWebSearchDeny,
  NO_PAIR,
  prepareWebSearchPair,
  stripManagedWebSearchDeny,
  WEB_SEARCH_DENY_CLAIM,
} from "./web_search.ts";

/** Claude has a command slot (apiKeyHelper), so the `static-key` scope decides its shape. */
export const CLAUDE_CREDENTIAL_POLICY: PreferencePolicy = { kind: "preference", agent: "claude" };

/** Each stream named beside the umbrella switch; "1" is off under both of Claude's value rules. */
const TELEMETRY_OFF_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
  DISABLE_FEEDBACK_COMMAND: "1",
  CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
};

/** WebFetch's per-hostname check against api.anthropic.com; no variable covers it. */
const SKIP_WEB_FETCH_PREFLIGHT_KEY = "skipWebFetchPreflight";

/** What a re-render bakes for Claude on `profile`: the slot's rendered pair under Claude's own
 *  identity pin, as planWrite hands the settings writer; the Desktop entry (a derived surface
 *  outside planWrite) takes the same. Null while the pair is unrendered. */
export function claudeDirectWiring(profile: Profile): DirectWiring | null {
  const rendered = renderDirectWiring(profile);
  return rendered === null ? null : harnessDirectWiring(rendered, "claude");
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

function settingsText(doc: Record<string, unknown>): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** The settings leaves a dry run redacts; every writer of a profile's settings file declares them. */
export const SETTINGS_SECRETS: readonly string[] = [`env.${AUTH_TOKEN_ENV}`];

/** In place, as Claude Code itself writes it: a user's symlinked settings.json stays a link, and an
 *  unwritable file refuses the write instead of being replaced beside its permissions. */
export function saveSettings(
  settingsPath: string,
  doc: Record<string, unknown>,
  detail?: string,
): void {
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

/** `claude --settings` layers a named profile's file over settings.json with per-variable precedence
 *  for `env`, so a named proxy profile must BLANK the direct-only key where the default proxy write
 *  simply deletes it: a direct default underneath would otherwise bleed its headers through. No betas
 *  knob rides along: set, CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS keeps Claude Code's MCP tool search
 *  off. */
function applyManagedEnv(
  doc: Record<string, unknown>,
  mode: ProfileMode,
  baseUrl: string,
  profile: Profile = null,
  directIntegrationId?: string | null,
): void {
  const env = ensureDict(doc, "env");
  env[BASE_URL_ENV] = baseUrl;
  if (mode === "direct") {
    env[CUSTOM_HEADERS_ENV] = directCustomHeaders(directIntegrationId);
  } else if (profile === null) {
    delete env[CUSTOM_HEADERS_ENV];
  } else {
    env[CUSTOM_HEADERS_ENV] = "";
  }
}

/** Every write: a named file's env merges per key over the default's, so it needs its own copy. */
function applyTelemetryOff(doc: Record<string, unknown>): void {
  Object.assign(ensureDict(doc, "env"), TELEMETRY_OFF_ENV);
  doc[SKIP_WEB_FETCH_PREFLIGHT_KEY] = true;
}

/** The ONE credential carrier per shape, the other's always removed: `apiKeyHelper` for the command,
 *  `env.ANTHROPIC_AUTH_TOKEN` for the value. Claude prefers the variable over the helper, so the
 *  command shape must take it out of the layered result:
 *    default file  -> deleted
 *    named file    -> blanked to "", like the direct-only key: `claude --settings` merges env per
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
    const env = ensureDict(doc, "env");
    if (profile === null) delete env[AUTH_TOKEN_ENV];
    else env[AUTH_TOKEN_ENV] = "";
    return;
  }
  delete doc.apiKeyHelper;
  ensureDict(doc, "env")[AUTH_TOKEN_ENV] = credential.token;
}

function credentialDetail(
  credential: CredentialWiring,
  mode: ProfileMode,
  profile: Profile,
): string {
  if (credential.kind === "command") return "";
  return `; ${staticKeyDetail(mode, profile, "cl")}`;
}

/** What the sync did: whether the WebSearch rule left the file (a released stale claim is no
 *  removal), and what the registration's take-back found (null when the pair applied instead). */
export interface WebSearchSync {
  denyRemoved: boolean;
  registration: McpRemovalOutcome | null;
}

/** `agent mcp --remove` stores `claude.wire-mcp false` before running this, which makes it a
 *  strip. */
export function syncDefaultWebSearch(claudeHome = resolveClaudeHome()): WebSearchSync {
  const settingsPath = settingsPathFor(claudeHome);
  // The default slot's recorded mode decides whether the pair is APPLIED (direct); whether it is
  // STRIPPED is the ownership ledger's decision alone (stripManagedWebSearchDeny owns nothing,
  // strips nothing), so a default with no recorded mode takes the strip arm like proxy: a deny we
  // wrote before the record was cleared is still ours to take back.
  const mode = new CopilotEnvState().readProfileSlot(null).mode ?? "proxy";
  const doc = loadJsonForUpdate(settingsPath);
  const before = JSON.stringify(doc);
  const denied = hasWebSearchDeny(doc);
  const pair = prepareWebSearchPair(doc, mode, settingsPath);
  pair.before();
  if (JSON.stringify(doc) !== before) saveOrRemoveSettings(settingsPath, doc);
  const registration = pair.after();
  pair.commit();
  return { denyRemoved: denied && !hasWebSearchDeny(doc), registration };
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
  const doc = loadJsonForUpdate(settingsPath);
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
  applyTelemetryOff(doc);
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

function stripManagedKeys(doc: Record<string, unknown>): void {
  delete doc.apiKeyHelper;
  const env = isRecord(doc.env) ? doc.env : {};
  delete env[BASE_URL_ENV];
  delete env[CUSTOM_HEADERS_ENV];
  delete env[AUTH_TOKEN_ENV];
  for (const name of Object.keys(TELEMETRY_OFF_ENV)) delete env[name];
  if (Object.keys(env).length === 0) delete doc.env;
  delete doc[SKIP_WEB_FETCH_PREFLIGHT_KEY];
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
    const doc = loadJsonForUpdate(settingsPath);
    stripManagedKeys(doc);
    const strip = stripManagedWebSearchDeny(doc, settingsPath);
    saveOrRemoveSettings(settingsPath, doc);
    strip.commit();
  } else if (parseable) {
    // An untouched doc is not rewritten, but the commit still releases a stale marker. An
    // unwritable file keeps its ownership record: never released while the entry may still stand.
    const doc = loadJsonForUpdate(settingsPath);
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
  return { ownedDenyRemains: new OwnershipLedger().owns(WEB_SEARCH_DENY_CLAIM, settingsPath) };
}
