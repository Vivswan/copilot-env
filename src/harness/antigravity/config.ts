// The Antigravity (`agy`) config writer, the twin of ../claude/config.ts: the keys copilot-env
// manages in agy's shared settings file, reconciled from one table, and the environment the
// profile's start carries, rendered here once (env.ts) and read everywhere else. agy 1.5.25 reads
// its gateway wiring from that environment alone, so the table is empty today: a provider key
// planted in the settings file stops agy's interactive start.
//
//   ~/.gemini/antigravity-cli/settings.json        MANAGED_SETTINGS merged in, each key claimed;
//                                                  written only while the table names a key
//   <copilot-env home>/antigravity/<name>.env.json  the gateway variables (env.ts), the credential
//                                                   value among them: agy has no command slot
import * as path from "node:path";
import {
  DEFAULT_COPILOT_API_BASE,
  type IdentityAndHost,
} from "../../copilot/integration_identity.ts";
import type { TextReadResult } from "../../lib/fs/facade.ts";
import * as fs from "../../lib/fs/facade.ts";
import type { Fetch } from "../../lib/net/fetch.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { parseJsonRecord, stableStringify } from "../../lib/text/json.ts";
import { copilotApiResolvePort } from "../../proxy/port.ts";
import { modelListIds } from "../../store/config_registry.ts";
import { CopilotEnvConfig } from "../../store/env_config.ts";
import { loadJsonForUpdate } from "../../store/json_store.ts";
import { type OwnedArtifact, OwnershipLedger } from "../../store/ownership.ts";
import { agentProfileVerbCommand, type Profile } from "../../store/profile.ts";
import type { AlwaysStaticPolicy, ManagedWriteFor } from "../adapter.ts";
import { reservePlannedPort } from "../wiring/credential.ts";
import {
  type DirectIdentityRefusal,
  type DirectWriteIdentity,
  directWriteIdentity,
} from "../wiring/direct.ts";
import { registerMcpJsonServer, removeMcpJsonRegistration } from "../wiring/mcp_json_file.ts";
import {
  type CatalogAccess,
  configuredPicker,
  pickerOfIds,
  proxyCatalogAccess,
  resolvePicker,
} from "../wiring/picker.ts";
import { reportRendering, unfilledPickerLine } from "../wiring/rendering.ts";
import {
  GATEWAY_MODELS_ENV,
  type GatewayEnv,
  type GatewayRoute,
  gatewayIntegrationId,
  pickerReadiness,
  readGatewayEnv,
  renderGatewayEnv,
  writeGatewayEnv,
} from "./env.ts";
import { ANTIGRAVITY_MCP_FILE } from "./mcp_registration.ts";
import { antigravityEnvPath, antigravitySettingsPath } from "./paths.ts";

// Narration goes to stderr; stdout is the `--check` report's.
const logger = createStderrLogger();

/** The keys copilot-env sets in agy's settings file; empty, since agy's schema admits no gateway provider there (`modelProvider` is `""` or `gemini`) and the env carries the wiring. */
export const MANAGED_SETTINGS: Readonly<Record<string, unknown>> = {};

/** The ledger kind of one managed key: which settings files WE set it in (the stored spelling
 *  `antigravitySettings.<key>`, an external contract once a key ships). */
export function antigravitySettingsClaim(key: string): OwnedArtifact {
  return { key: `antigravitySettings.${key}` };
}

// The file claim is the one claim a pass can ask about without knowing a key, so under an empty
// table it is the gate on the file.
//   held      -> the file is read, for the take-back
//   not held  -> a user's file is never opened

/** The files WE set any managed key in (the ledger's JSON key: never rename). */
export const ANTIGRAVITY_SETTINGS_CLAIM: OwnedArtifact = { key: "antigravitySettingsPaths" };

/** Whether a pass has business in the settings file: a key to set, or a key of ours to take
 *  back. Without either the file is the user's and is not read. */
function settingsManaged(
  settingsPath: string,
  managed: Readonly<Record<string, unknown>>,
  ledger: OwnershipLedger,
): boolean {
  return Object.keys(managed).length > 0 || ledger.owns(ANTIGRAVITY_SETTINGS_CLAIM, settingsPath);
}

/** The settings file for the inspectors (health, `--check`, the route, the live start): read
 *  three-way only when a pass has business there, else null, which the inspector reads as
 *  unmanaged. `managed` is the test seam. */
export function readAntigravitySettings(
  settingsPath: string,
  managed: Readonly<Record<string, unknown>> = MANAGED_SETTINGS,
): TextReadResult | null {
  if (!settingsManaged(settingsPath, managed, new OwnershipLedger())) return null;
  return fs.readTextResult(settingsPath);
}

/** In place, as agy itself rewrites the file: a user's symlinked settings.json stays a link. */
function saveSettings(settingsPath: string, doc: Record<string, unknown>, detail: string): void {
  fs.mkdir(path.dirname(settingsPath));
  fs.writeText(settingsPath, `${JSON.stringify(doc, null, 2)}\n`, { atomic: false, detail });
}

/** The settings file as a take-back pass (the table empty, the file claimed) reads it: an absent
 *  file is the take-back done (nothing of ours is left there); one that is not JSON or cannot be
 *  read is named and left, the claim with it, so the next pass tries again. The table non-empty,
 *  a file we cannot read or parse refuses the write instead (loadJsonForUpdate). */
function loadSettingsForReconcile(
  settingsPath: string,
  managed: Readonly<Record<string, unknown>>,
): { kind: "doc"; doc: Record<string, unknown> } | { kind: "absent" } | { kind: "refused" } {
  if (Object.keys(managed).length > 0) return { kind: "doc", doc: loadJsonForUpdate(settingsPath) };
  const read = fs.readTextResult(settingsPath);
  if (read.kind === "absent") return { kind: "absent" };
  const doc = read.kind === "text" ? parseJsonRecord(read.text) : null;
  if (doc !== null) return { kind: "doc", doc };
  logger.warn(
    `  could not read ${settingsPath} as JSON; the Antigravity key copilot-env set there stays until the file is repaired`,
  );
  return { kind: "refused" };
}

/**
 * The settings file brought to the table: every managed key set to its value and claimed after the
 * write (a file already holding the value is the user's and is neither written nor claimed, the
 * ledger's doctrine), every key the ledger says WE set that the table no longer lists removed and
 * its claim released after, the file deleted when nothing else is in it. The file claim rides
 * with the keys: recorded with the first key written, released once no key of ours is left, and
 * a pass with neither a key to set nor a claim never opens the file. Each key written or removed
 * is named in the write ledger's line. `managed` is the test seam; the writers pass the table. The
 * one strip `agent uninstall` runs is this reconcile over an empty table.
 */
export function reconcileAntigravitySettings(
  settingsPath: string = antigravitySettingsPath(),
  managed: Readonly<Record<string, unknown>> = MANAGED_SETTINGS,
): void {
  const ledger = new OwnershipLedger();
  if (!settingsManaged(settingsPath, managed, ledger)) return;
  const loaded = loadSettingsForReconcile(settingsPath, managed);
  if (loaded.kind === "refused") return;
  if (loaded.kind === "absent") {
    ledger.release(ANTIGRAVITY_SETTINGS_CLAIM, settingsPath);
    return;
  }
  const { doc } = loaded;

  const removed = Object.keys(doc).filter(
    (key) => !(key in managed) && ledger.owns(antigravitySettingsClaim(key), settingsPath),
  );
  for (const key of removed) delete doc[key];

  const written: string[] = [];
  for (const [key, value] of Object.entries(managed)) {
    if (key in doc && stableStringify(doc[key]) === stableStringify(value)) continue;
    doc[key] = value;
    written.push(key);
  }
  // Judged before the writes, over the file as it will stand: a key the user removed themselves
  // leaves nothing of ours behind even when this pass changes nothing.
  const stillOurs = Object.keys(doc).some(
    (key) => written.includes(key) || ledger.owns(antigravitySettingsClaim(key), settingsPath),
  );
  if (removed.length === 0 && written.length === 0) {
    if (!stillOurs) ledger.release(ANTIGRAVITY_SETTINGS_CLAIM, settingsPath);
    return;
  }

  const detail = [
    written.length === 0 ? "" : `set ${written.join(", ")}`,
    removed.length === 0 ? "" : `removed ${removed.join(", ")}`,
  ]
    .filter((part) => part !== "")
    .join("; ");
  if (Object.keys(doc).length === 0) {
    fs.assertNotDirectory(settingsPath);
    fs.rm(settingsPath, {
      force: true,
      detail: `Antigravity settings: ${detail}, nothing else in it`,
    });
  } else {
    saveSettings(settingsPath, doc, `Antigravity settings: ${detail}`);
  }
  for (const key of written) ledger.record(antigravitySettingsClaim(key), settingsPath);
  if (written.length > 0) ledger.record(ANTIGRAVITY_SETTINGS_CLAIM, settingsPath);
  for (const key of removed) ledger.release(antigravitySettingsClaim(key), settingsPath);
  if (!stillOurs) ledger.release(ANTIGRAVITY_SETTINGS_CLAIM, settingsPath);
  // Said here too: the write ledger names a path once per process, and a key taken back is the
  // one change a user must hear of whichever pass of the run met the file first.
  if (removed.length > 0) {
    logger.info(`  removed ${removed.join(", ")} from ${settingsPath} (no longer managed)`);
  }
}

/** The picker the previous rendering holds; none with no rendering. */
function storedPicker(previous: GatewayEnv | null): string[] {
  return previous === null ? [] : modelListIds(previous[GATEWAY_MODELS_ENV]);
}

/** The picker agy shows (AGY_LLM_GATEWAY_MODELS) for one pass: none; the previous rendering's
 *  list exactly as it is (a refused credential: nothing to fetch with, and the `antigravity.models`
 *  preference lands on the next pass Copilot answers); else the shared rule (resolvePicker): the
 *  key, else the previous list, else Copilot's catalog under agy's identity on a refresh; ids
 *  alone, since the rendering carries no metadata. Rendered at all because agy 1.5.25, given no
 *  list, GETs <base>/v1/models, which under the Direct URL's `#` form lands on /chat/completions
 *  (a 405) and ends the turn with "model not recognized". */
async function antigravityModelList(
  pass: DirectWriteIdentity["picker"],
  profile: Profile,
  previous: GatewayEnv | null,
  refresh: boolean,
  access: CatalogAccess,
  fetchImpl?: Fetch,
): Promise<string[]> {
  if (pass === "none") return [];
  if (pass === "stored") return storedPicker(previous);
  const models = await resolvePicker({
    configured: configuredPicker("antigravity.models", profile),
    stored: pickerOfIds(storedPicker(previous)),
    refresh,
    access,
    fetchImpl,
    onFailure: (message) =>
      logger.warn(
        `Could not refresh agy's picker from Copilot's catalog (${message}); the stored list ` +
          `stands until \`${agentProfileVerbCommand(profile, "sync")}\`.`,
      ),
  });
  return models.map((model) => model.id);
}

/** An always-static write (the adapter's policy), so the credential is the value by type. */
type AntigravityWriteRequest = ManagedWriteFor<AlwaysStaticPolicy> & {
  /** Render a NAMED profile's env file instead of the default's. */
  profile?: Profile;
};

/** The knobs of one write beside the ManagedWrite. */
export interface AntigravityWriteOptions {
  /** The launcher hot path: the previous rendering's picker stands, no request. */
  quiet: boolean;

  /** An explicit sync's refetch; absent, `!quiet` decides (AgentProfileWriteOptions.refresh). */
  refresh?: boolean;

  /** The default writers' already-resolved GitHub credential, so gh-cli is never spawned twice. */
  directToken?: string | null;

  /** Injection seam for tests: the catalog GET and, on Direct, agy's identity probe. */
  fetchImpl?: Fetch;
}

/** What a write's mode decides. */
interface WriteRoute {
  /** Where the rendering sends agy. */
  route: GatewayRoute;

  /** The credential, identity, and client the picker fetch runs as. */
  access: CatalogAccess;

  /** A proxy write's port, PEEKED here and reserved right before the rendering lands (reservePlannedPort). */
  plannedPort: string | null;

  /** The picker this pass renders (directWriteIdentity): the shared rule, the rendering's list as it is, or none. */
  picker: DirectWriteIdentity["picker"];

  /** Direct, and no identity for this credential under agy's own User-Agent: said in place of the picker's line. */
  refusal: DirectIdentityRefusal | null;
}

/** What a route needs beside the request: whether this pass is an explicit refresh or the quiet
 *  reuse, the rendering the reuse reads its id from, and the write's options. */
interface RouteOptions extends Pick<AntigravityWriteOptions, "directToken" | "fetchImpl"> {
  refresh: boolean;
  previous: GatewayEnv | null;
}

/** The Direct route as agy sends it: the slot's host under the id this pass resolves under agy's
 *  own User-Agent (directWriteIdentity: resolved on an explicit pass, the rendering's on the quiet
 *  reuse, none when nothing is accepted), the pair the picker fetch and the headers then share. */
async function directRoute(
  request: AntigravityWriteRequest & { mode: "direct" },
  options: RouteOptions,
): Promise<WriteRoute> {
  const token = request.credential.token;
  const apiBase = request.direct?.directBaseUrl ?? DEFAULT_COPILOT_API_BASE;
  const identity = await directWriteIdentity("antigravity", request.direct, token, {
    refresh: options.refresh,
    rendered: options.previous === null ? null : gatewayIntegrationId(options.previous),
    empty: storedPicker(options.previous).length === 0,
    fetchImpl: options.fetchImpl,
  });
  const pair: IdentityAndHost = { integrationId: identity.integrationId, apiBase };
  return {
    route: { mode: "direct", baseUrl: apiBase, integrationId: identity.integrationId },
    access: () => Promise.resolve({ token, pair, client: "antigravity" }),
    plannedPort: null,
    picker: identity.picker,
    refusal: identity.refusal,
  };
}

function routeOf(
  request: AntigravityWriteRequest,
  profile: Profile,
  options: RouteOptions,
): Promise<WriteRoute> {
  if (request.mode === "direct") return directRoute(request, options);
  const plannedPort = copilotApiResolvePort(profile);
  return Promise.resolve({
    route: { mode: "proxy", port: plannedPort },
    access: proxyCatalogAccess(profile, options.directToken),
    plannedPort,
    picker: "picker",
    refusal: null,
  });
}

/**
 * The write: the route (on Direct, agy's identity) and the picker resolved first (a failed fetch
 * renders the stored list, said), then the settings file brought to the table (nothing today),
 * then the rendering. The credential is the value (agy carries it in its env): the adapter's
 * always-static policy types the request so, and resolves it before any write.
 */
export async function configureAntigravityConfig(
  request: AntigravityWriteRequest,
  options: AntigravityWriteOptions,
): Promise<void> {
  const profile = request.profile ?? null;
  const token = request.credential.token;
  const previous = readGatewayEnv(profile);
  const previousEnv = previous.kind === "env" ? previous.env : null;
  const refresh = options.refresh ?? !options.quiet;
  const {
    route,
    access,
    plannedPort,
    picker: pass,
    refusal,
  } = await routeOf(request, profile, {
    refresh,
    previous: previousEnv,
    directToken: options.directToken,
    fetchImpl: options.fetchImpl,
  });
  const models = await antigravityModelList(
    pass,
    profile,
    previousEnv,
    refresh,
    access,
    options.fetchImpl,
  );
  const env = renderGatewayEnv({ route, token, models });
  // The one classifier, said at every write that could have filled the picker (the fetch, the
  // live-lookup seam, a failed fetch with nothing stored alike); the start that asked for it
  // refuses with the same repair.
  const picker = pickerReadiness(env, profile);
  const unfilled = unfilledPickerLine(picker, {
    refresh,
    refusal,
    profile,
    harness: "antigravity",
  });
  if (unfilled !== null) logger.warn(unfilled);
  // A credential Copilot refused writes nothing on this pass: the rendering stands, its token
  // included, and the line above names the credential landing.
  if (refusal?.kind === "credential") return;

  reconcileAntigravitySettings();
  // The web-search MCP server is the Direct default's alone: the proxy serves web search itself.
  if (profile === null) {
    const wire =
      request.mode === "direct" && new CopilotEnvConfig().wireMcpEnabled("antigravity.wire-mcp");
    if (wire) registerMcpJsonServer(ANTIGRAVITY_MCP_FILE);
    else removeMcpJsonRegistration(ANTIGRAVITY_MCP_FILE);
  }
  if (plannedPort !== null) reservePlannedPort(profile, plannedPort);
  writeGatewayEnv(profile, env);
  if (refresh) {
    reportRendering(previous, env, {
      path: antigravityEnvPath(profile),
      label: "Antigravity",
      mode: request.mode,
    });
  }
}

/** Read-only; the uninstall plan resolves this once and renders it both ways (dry run and live). */
export function antigravityProfileArtifacts(profile: Profile): string[] {
  const envPath = antigravityEnvPath(profile);
  return fs.exists(envPath) ? [envPath] : [];
}

/** The rendering is the profile's own; the settings file is shared and stays. A directory at the
 *  path is the seam's own refusal. */
export function removeAntigravityProfile(
  profile: Profile,
  artifacts: readonly string[] = antigravityProfileArtifacts(profile),
): void {
  for (const artifact of artifacts) {
    fs.assertNotDirectory(artifact);
    fs.rm(artifact, { force: true });
  }
}

/** The strip `agent uninstall` runs: the default's rendering, then every key WE set out of the
 *  settings file (the reconcile over an empty table: the file gone when nothing else is in it,
 *  the claims released after), then our MCP server out of agy's mcp_config.json, which stays
 *  (reported) when that file refused the read or the write. A file we never wrote in is left alone. */
export function removeAntigravityDefaultWiring(settingsPath: string = antigravitySettingsPath()): {
  mcpRegistrationRemains: boolean;
} {
  removeAntigravityProfile(null);
  reconcileAntigravitySettings(settingsPath, {});
  return { mcpRegistrationRemains: removeMcpJsonRegistration(ANTIGRAVITY_MCP_FILE) === "failed" };
}
