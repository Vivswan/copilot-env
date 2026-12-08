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
import { Credential } from "../../copilot/auth/credential.ts";
import {
  DEFAULT_COPILOT_API_BASE,
  type IdentityAndHost,
} from "../../copilot/integration_identity.ts";
import type { TextReadResult } from "../../lib/fs/facade.ts";
import * as fs from "../../lib/fs/facade.ts";
import type { Fetch } from "../../lib/net/fetch.ts";
import { liveLookupsDisabled } from "../../lib/os/live_lookups.ts";
import { createStderrLogger } from "../../lib/terminal/logger.ts";
import { caught } from "../../lib/terminal/message.ts";
import { parseJsonRecord, stableStringify } from "../../lib/text/json.ts";
import { copilotApiResolvePort } from "../../proxy/port.ts";
import { modelListIds } from "../../store/config_registry.ts";
import { loadJsonForUpdate } from "../../store/json_store.ts";
import { type OwnedArtifact, OwnershipLedger } from "../../store/ownership.ts";
import { type Profile, profileLabel } from "../../store/profile.ts";
import type { AlwaysStaticPolicy, ManagedWriteFor } from "../adapter.ts";
import { reservePlannedPort } from "../wiring/credential.ts";
import { directWiringFor, renderDirectWiring } from "../wiring/direct.ts";
import {
  GATEWAY_MODELS_ENV,
  type GatewayEnv,
  type GatewayEnvRead,
  type GatewayRoute,
  pickerReadiness,
  readGatewayEnv,
  renderGatewayEnv,
  writeGatewayEnv,
} from "./env.ts";
import { configuredAntigravityModels, fetchAntigravityModels } from "./models.ts";
import { antigravityEnvPath, antigravitySettingsPath, antigravitySyncCommand } from "./paths.ts";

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

/** The credential and identity a catalog fetch runs under, resolved only when a fetch happens. */
type CatalogAccess = () => Promise<{ token: string; pair: IdentityAndHost }>;

/**
 * The picker, by one rule: the `antigravity.models` key outright; else, when the write is no
 * refresh (the launcher's hot path), the list the previous rendering carried, empty included (no
 * request there); else (a sync, an add, an import) Copilot's catalog under agy's identity, the
 * previous list standing in when the fetch fails (said on stderr). The live-lookup seam (the test
 * suite, CI) keeps the stored list: no test depends on the network. Whether the list is a picker
 * agy can serve is not decided here: the write owner runs the rendering through pickerReadiness.
 */
async function antigravityModelList(
  profile: Profile,
  previous: GatewayEnv | null,
  refresh: boolean,
  access: CatalogAccess,
  fetchImpl?: Fetch,
): Promise<string[]> {
  const configured = configuredAntigravityModels(profile);
  if (configured !== null) return configured;
  const stored = previous === null ? [] : modelListIds(previous[GATEWAY_MODELS_ENV]);
  // A reuse never fetches, an empty stored picker included: a start is not a refresh.
  if (!refresh) return stored;
  if (liveLookupsDisabled()) return stored;
  try {
    const { token, pair } = await access();
    return await fetchAntigravityModels(token, pair, fetchImpl);
  } catch (e) {
    logger.warn(
      caught(
        e,
        (message) =>
          `Could not refresh agy's picker from Copilot's catalog (${message}); the stored list ` +
          `stands until \`${antigravitySyncCommand(profile)}\`.`,
      ),
    );
    return stored;
  }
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

  /** Injection seam for tests: the catalog GET. */
  fetchImpl?: Fetch;
}

/** The GitHub credential a proxy rendering's catalog fetch runs under (its own token is the daemon
 *  key), and the slot's identity: the pair the daemon selects at its start, probed here when the
 *  slot holds none (never stored: a listing is not a landing). */
function proxyCatalogAccess(
  profile: Profile,
  directToken: string | null | undefined,
): CatalogAccess {
  return async () => {
    const token = directToken ?? new Credential(undefined, profile).resolve();
    if (token === null) {
      throw new Error(`no GitHub credential resolves for ${profileLabel(profile)}`);
    }
    const direct = renderDirectWiring(profile) ?? (await directWiringFor(profile, token, "probe"));
    return {
      token,
      pair: { integrationId: direct.directIntegrationId, apiBase: direct.directBaseUrl },
    };
  };
}

/** The rendering sits inside copilot-env's own home, which the write ledger keeps quiet, so the
 *  write owner names it: what the user asked to render (init, add, sync) is said, created or
 *  rewritten or unchanged, under the agent's heading. A dry run's plan names it instead, and the
 *  launcher's reuse of a stored rendering says nothing before the start it precedes. */
function reportRendering(
  profile: Profile,
  previous: GatewayEnvRead,
  env: GatewayEnv,
  mode: "direct" | "proxy",
): void {
  if (fs.dryRunActive()) return;
  let verdict = "rewritten";
  if (previous.kind === "absent") verdict = "created";
  else if (previous.kind === "env" && stableStringify(previous.env) === stableStringify(env)) {
    verdict = "unchanged";
  }
  logger.log(`  ${verdict} -> ${antigravityEnvPath(profile)} (Antigravity env, ${mode} mode)`);
}

/**
 * The write: the picker resolved first (a failed fetch renders it empty, said), then the settings
 * file brought to the table (nothing today), then the rendering. The credential is the value (agy
 * carries it in its env): the adapter's always-static policy types the request so, and resolves
 * it before any write.
 */
export async function configureAntigravityConfig(
  request: AntigravityWriteRequest,
  options: AntigravityWriteOptions,
): Promise<void> {
  const profile = request.profile ?? null;
  const token = request.credential.token;
  const previous = readGatewayEnv(profile);
  const previousEnv = previous.kind === "env" ? previous.env : null;

  let route: GatewayRoute;
  let access: CatalogAccess;
  let plannedPort: string | null = null;
  if (request.mode === "direct") {
    const pair: IdentityAndHost =
      request.direct === null
        ? { integrationId: null, apiBase: DEFAULT_COPILOT_API_BASE }
        : {
            integrationId: request.direct.directIntegrationId,
            apiBase: request.direct.directBaseUrl,
          };
    route = { mode: "direct", baseUrl: pair.apiBase, integrationId: pair.integrationId };
    access = () => Promise.resolve({ token, pair });
  } else {
    // PEEKED here, RESERVED right before the rendering lands (reservePlannedPort).
    plannedPort = copilotApiResolvePort(profile);
    route = { mode: "proxy", port: plannedPort };
    access = proxyCatalogAccess(profile, options.directToken);
  }
  const refresh = options.refresh ?? !options.quiet;
  const models = await antigravityModelList(
    profile,
    previousEnv,
    refresh,
    access,
    options.fetchImpl,
  );
  const env = renderGatewayEnv({ route, token, models });
  // The one classifier, said at every write that could have filled the picker (the fetch, the
  // live-lookup seam, a failed fetch with nothing stored alike); a reuse re-renders a picker said
  // at its own write, and the start that asked for it refuses with the same repair.
  const picker = pickerReadiness(env, profile);
  if (picker.kind === "empty" && refresh) logger.warn(`${picker.line}.`);

  reconcileAntigravitySettings();
  if (plannedPort !== null) reservePlannedPort(profile, plannedPort);
  writeGatewayEnv(profile, env);
  if (refresh) reportRendering(profile, previous, env, request.mode);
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
 *  the claims released after). A file we never wrote in is left alone. */
export function removeAntigravityDefaultWiring(
  settingsPath: string = antigravitySettingsPath(),
): void {
  removeAntigravityProfile(null);
  reconcileAntigravitySettings(settingsPath, {});
}
